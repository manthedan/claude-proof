#!/usr/bin/env node
// Static architecture & hygiene linter for Claude Proof (powered by the TypeScript compiler AST).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

type RuleId = keyof typeof RULES;
type Violation = ReturnType<typeof makeViolation>;
type Report = (rule: RuleId, line: number, detail: string) => void;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_DIRS = ['shared', 'server', 'api', 'public/src', 'scripts', 'evals'];
const MAX_FILE_LINES = 750;
const FSM_PURE_FILES = new Set(['shared/fsm.ts', 'public/src/machines.ts', 'server/lib/formalize-machine.ts']);
const FSM_FORBIDDEN_GLOBALS = new Set([
  'document', 'window', 'fetch', 'localStorage', 'sessionStorage', 'setTimeout', 'setInterval',
  'clearTimeout', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame', 'AbortController', 'XMLHttpRequest',
]);
const MUTATING_METHODS = new Set(['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill', 'copyWithin', 'set', 'add', 'delete', 'clear']);
const HTML_INJECTION_PROPS = new Set(['innerHTML', 'outerHTML', 'insertAdjacentHTML']);
const DOC_WRITE_METHODS = new Set(['write', 'writeln']);
const EVAL_IDENT = 'ev' + 'al';
const FUNC_IDENT = 'Func' + 'tion';
const DRIFT_MARKER_RE = /\b(?:TODO|FIXME|HACK|XXX)\b|@ts-(?:ignore|nocheck)\b|eslint-disable\b/;
const isAssign = (k: ts.SyntaxKind) => k >= ts.SyntaxKind.FirstAssignment && k <= ts.SyntaxKind.LastAssignment;

export const RULES = Object.freeze({
  'hygiene/max-file-lines': {
    why: 'Large source files make engine and workflow boundaries difficult to review.',
    fix: 'Move a cohesive responsibility into a sibling module.',
  },
  'boundary/shared-pure': {
    why: '`shared/` must stay pure and isomorphic so the browser, Node server, and Z3 codegen share one engine.',
    fix: 'Only import relative modules inside `shared/`. Move Node/server/DOM I/O to `server/lib/` or `public/src/`, or pass callbacks/data as arguments.',
  },
  'boundary/public-no-server': {
    why: '`public/src/` runs directly in the browser as native ES modules and must never couple to server or Node-only code.',
    fix: 'Only import sibling modules in `public/src/` or isomorphic modules from `../shared/`. Call server endpoints via `public/src/api.ts`.',
  },
  'boundary/fsm-pure': {
    why: 'State-machine modules must remain pure `(state, event) => { state, effects }` transitions free of browser, network, or timer side effects.',
    fix: 'Return a declarative effect descriptor in `{ state, effects }` and execute DOM/network/timer effects in `public/src/state.ts` or `server/lib/formalize.ts`.',
  },
  'boundary/view-no-state-mutation': {
    why: 'View modules must treat `S` as read-only so every state change stays auditable, re-runs verification, and passes through the explicit state machines.',
    fix: 'Export a named action function from `public/src/state.ts` (dispatching into `public/src/machines.ts` where applicable) and call it from the view.',
  },
  'safety/no-html-injection': {
    why: 'Parsing strings as HTML violates the strict CSP and introduces XSS risk from model outputs or user-authored specs.',
    fix: 'Build DOM nodes with `h()`, `s()`, and `fill()` from `public/src/dom.ts` (`createElement` / `textContent`).',
  },
  'safety/no-dynamic-code': {
    why: 'Dynamic JS evaluation bypasses sandboxing and violates the strict CSP.',
    fix: 'Parse, type-check, and interpret expressions via `shared/expr.ts` instead of executing JS strings.',
  },
  'hygiene/no-console-log': {
    why: 'Raw `console.log` statements pollute the browser console and leak debug noise from the shared solver engine.',
    fix: 'Remove `console.log`. Surface user-facing messages via `toast()` in `public/src/dom.ts` or return structured diagnostics from `shared/`.',
  },
  'hygiene/no-empty-catch': {
    why: 'Empty `catch` blocks and empty `.catch(() => {})` handlers silently swallow runtime failures and mask real bugs.',
    fix: 'Handle the expected error explicitly (e.g. `if (!(err instanceof ExprError)) throw err;`, return an explicit fallback value, or surface the failure state).',
  },
  'hygiene/no-drift-markers': {
    why: 'Drift markers (`TODO`, `FIXME`, `HACK`, `XXX`, `@ts-ignore`, `eslint-disable`) accumulate stale debt and train agents to copy shortcuts.',
    fix: 'Resolve the underlying issue now or move open follow-ups out of source comments.',
  },
  'hygiene/no-commented-out-code': {
    why: 'Blocks of commented-out code rot quickly, obscure intent, and clutter agent context.',
    fix: 'Delete dead commented-out code; git history preserves prior versions if needed.',
  },
});

const makeViolation = (rule: RuleId, file: string, line: number, detail: string) => ({
  rule, file, line, detail, why: RULES[rule].why, fix: RULES[rule].fix,
});
const isGlobalObj = (expr: ts.Expression, names: string[]) => ts.isIdentifier(expr) && names.includes(expr.text);
const globalRefName = (expr: ts.Expression, names: string[]) => {
  if (ts.isIdentifier(expr) && names.includes(expr.text)) return expr.text;
  if (ts.isPropertyAccessExpression(expr) && isGlobalObj(expr.expression, ['globalThis', 'window', 'self']) && names.includes(expr.name.text)) {
    return expr.name.text;
  }
  return null;
};

function isRootedInS(expr: ts.Expression): boolean {
  let cur = expr;
  while (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) {
    cur = cur.expression;
  }
  return ts.isIdentifier(cur) && cur.text === 'S';
}

const CODE_LINE_RE = [
  /^(?:export\s+)?(?:const|let|var)\s+[A-Za-z_${[][\w$,\s{}[\]]*\s*=/,
  /^(?:export\s+)?(?:async\s+)?function\s+[A-Za-z_$][\w$]*\s*\(/,
  /^(?:import|export)\s+(?:\*|\{|[A-Za-z_$][\w$]*\s+from\b)/,
  /^(?:if|for|while|switch|catch)\s*\([^)]*\)\s*(?:\{|[A-Za-z_$])/,
  /^return\b.*;\s*$/, /^throw\s+new\s+[A-Za-z_$][\w$]*\s*\(/, /^console\.\w+\s*\(/,
  /^[A-Za-z_$][\w$.]*\s*\([^)]*\)\s*;\s*$/, /^[A-Za-z_$][\w$.[\]]*\s*(?:\+=|-=|\*=|\/=|=)\s*[^=>].*;\s*$/,
  /^\}\s*(?:else\b|catch\b|finally\b)/, /^\}\)?;?\s*$/,
];
const looksLikeCode = (raw: string) => {
  const s = raw.trim();
  return Boolean(s) && !s.startsWith('@') && !/^[-=*_]{3,}/.test(s) && CODE_LINE_RE.some((re) => re.test(s));
};

function checkComments(sf: ts.SourceFile, source: string, report: Report) {
  const comments: { pos: number; end: number; kind: ts.SyntaxKind }[] = [];
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, source);
  // Scan trivia before each parsed token. The parser already resolved template tails and regex literals.
  function walk(node: ts.Node) {
    if (ts.isToken(node)) {
      scanner.resetTokenState(node.pos);
      const start = node.getStart(sf);
      while (scanner.getTextPos() < start) {
        const kind = scanner.scan();
        if (kind === ts.SyntaxKind.SingleLineCommentTrivia || kind === ts.SyntaxKind.MultiLineCommentTrivia) {
          comments.push({ pos: scanner.getTokenStart(), end: scanner.getTextPos(), kind });
        }
      }
    } else if (!ts.isJSDoc(node)) {
      for (const child of node.getChildren(sf)) walk(child);
    }
  }
  walk(sf);
  let runStart: number | null = null, runEnd: number | null = null, codeCount = 0;
  const flush = () => {
    if (codeCount >= 3 && runStart !== null) {
      report('hygiene/no-commented-out-code', runStart, `Block of ${codeCount} commented-out code lines (lines ${runStart}–${runEnd}).`);
    }
    runStart = runEnd = null;
    codeCount = 0;
  };
  for (const r of comments) {
    const line = sf.getLineAndCharacterOfPosition(r.pos).line + 1;
    const isLine = r.kind === ts.SyntaxKind.SingleLineCommentTrivia;
    const text = isLine ? source.slice(r.pos + 2, r.end) : source.slice(r.pos + 2, r.end - 2);
    let blockCode = 0, firstCode: number | null = null;
    text.split('\n').forEach((ln, k) => {
      const m = DRIFT_MARKER_RE.exec(ln);
      if (m) report('hygiene/no-drift-markers', line + k, `Drift marker "${m[0]}" found in comment.`);
      if (!isLine && !text.startsWith('*') && looksLikeCode(ln.replace(/^\s*\*\s?/, ''))) {
        firstCode ??= line + k;
        blockCode++;
      }
    });
    if (blockCode >= 3 && firstCode !== null) {
      report('hygiene/no-commented-out-code', firstCode, `Multi-line block comment contains ${blockCode} lines of commented-out code.`);
    }
    if (isLine && looksLikeCode(text)) {
      if (runStart === null || runEnd === null || line > runEnd + 1) {
        flush();
        runStart = line;
      }
      runEnd = line;
      codeCount++;
    } else if (isLine) flush();
  }
  flush();
}

export function lintFile(relPath: string, source: string) {
  const norm = relPath.split(path.sep).join('/');
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true);
  const violations: Violation[] = [];
  const report: Report = (rule, line, detail) => violations.push(makeViolation(rule, norm, line, detail));
  if (SOURCE_DIRS.some((dir) => norm.startsWith(dir + '/')) && !norm.endsWith('.test.ts')) {
    const lines = sf.getLineStarts().length - Number(!source || /[\r\n]$/.test(source));
    if (lines > MAX_FILE_LINES) report('hygiene/max-file-lines', MAX_FILE_LINES + 1, `File has ${lines} lines (maximum ${MAX_FILE_LINES}).`);
  }
  // Tooling and eval harnesses share the size budget. Architecture rules target product modules.
  if (norm.startsWith('scripts/') || norm.startsWith('evals/')) return violations;
  const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;

  const boundary = norm.startsWith('shared/')
    ? { rule: 'boundary/shared-pure' as const, allowed: ['shared/'], label: 'shared/' }
    : norm.startsWith('public/src/')
      ? { rule: 'boundary/public-no-server' as const, allowed: ['public/src/', 'public/shared/', 'shared/'], label: 'public/src/ and shared/' }
      : null;
  const checkFsm = FSM_PURE_FILES.has(norm);
  const checkView = norm === 'public/src/overlays.ts' || /^public\/src\/view-[^/]+\.ts$/.test(norm);
  const checkLog = norm.startsWith('public/src/') || norm.startsWith('shared/');

  const checkImport = (spec: string, node: ts.Node) => {
    if (!boundary) return;
    if (spec.startsWith('node:') || (!spec.startsWith('./') && !spec.startsWith('../'))) {
      return report(boundary.rule, lineOf(node), `Imports non-relative module "${spec}".`);
    }
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(norm), spec));
    if (!boundary.allowed.some((p) => resolved.startsWith(p))) {
      report(boundary.rule, lineOf(node), `Imports "${spec}" (resolves to "${resolved}"), outside ${boundary.label}.`);
    }
  };

  const visit = (n: ts.Node) => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) {
      checkImport(n.moduleSpecifier.text, n.moduleSpecifier);
    }
    if (ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument) && ts.isStringLiteral(n.argument.literal)) {
      checkImport(n.argument.literal.text, n.argument.literal);
    }
    if (ts.isExternalModuleReference(n) && ts.isStringLiteral(n.expression)) checkImport(n.expression.text, n.expression);
    if (ts.isCallExpression(n)) {
      const { expression: expr, arguments: [arg0] } = n;
      if ((expr.kind === ts.SyntaxKind.ImportKeyword || isGlobalObj(expr, ['require'])) && arg0 && ts.isStringLiteral(arg0)) {
        checkImport(arg0.text, arg0);
      }
      const dyn = globalRefName(expr, [EVAL_IDENT, FUNC_IDENT]);
      if (dyn) report('safety/no-dynamic-code', lineOf(n), `Forbidden dynamic code execution "${dyn}()".`);
      if (ts.isPropertyAccessExpression(expr)) {
        const name = expr.name.text;
        if (checkView && isGlobalObj(expr.expression, ['Object']) && (name === 'assign' || name === 'defineProperty') && arg0 && isRootedInS(arg0)) {
          report('boundary/view-no-state-mutation', lineOf(n), `Direct mutation of S via Object.${name}(S, ...).`);
        }
        if (checkView && MUTATING_METHODS.has(name) && isRootedInS(expr)) {
          report('boundary/view-no-state-mutation', lineOf(n), `In-place mutating call \`${expr.getText(sf)}(...)\` on application state \`S\`.`);
        }
        if (globalRefName(expr.expression, ['document']) && DOC_WRITE_METHODS.has(name)) {
          report('safety/no-html-injection', lineOf(n), `Forbidden call "document.${name}()".`);
        }
        if (name === 'catch' && arg0 && (ts.isArrowFunction(arg0) || ts.isFunctionExpression(arg0)) && ts.isBlock(arg0.body) && !arg0.body.statements.length) {
          report('hygiene/no-empty-catch', lineOf(expr.name), 'Silent empty `.catch(...)` handler swallows rejections.');
        }
      }
    }
    if (ts.isNewExpression(n) && globalRefName(n.expression, [FUNC_IDENT])) {
      report('safety/no-dynamic-code', lineOf(n), `Forbidden dynamic code constructor "new ${FUNC_IDENT}()".`);
    }
    if (ts.isPropertyAccessExpression(n)) {
      if (HTML_INJECTION_PROPS.has(n.name.text)) report('safety/no-html-injection', lineOf(n.name), `Forbidden HTML-injection property ".${n.name.text}".`);
      if (checkLog && isGlobalObj(n.expression, ['console']) && n.name.text === 'log') {
        report('hygiene/no-console-log', lineOf(n), 'Raw `console.log` left in browser/shared module.');
      }
    }
    if (ts.isElementAccessExpression(n) && ts.isStringLiteral(n.argumentExpression) && HTML_INJECTION_PROPS.has(n.argumentExpression.text)) {
      report('safety/no-html-injection', lineOf(n.argumentExpression), `Forbidden HTML-injection property ["${n.argumentExpression.text}"].`);
    }
    if (ts.isCatchClause(n) && !n.block.statements.length) report('hygiene/no-empty-catch', lineOf(n), 'Empty `catch` block silently swallows errors.');
    if (checkView) {
      if (ts.isBinaryExpression(n) && isAssign(n.operatorToken.kind) && isRootedInS(n.left)) {
        report('boundary/view-no-state-mutation', lineOf(n), `Direct mutation \`${n.left.getText(sf)} ${n.operatorToken.getText(sf)} ...\` in view module.`);
      } else if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n))
        && (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken) && isRootedInS(n.operand)) {
        report('boundary/view-no-state-mutation', lineOf(n), `Direct unary mutation on \`${n.operand.getText(sf)}\`.`);
      } else if (ts.isDeleteExpression(n) && isRootedInS(n.expression)) {
        report('boundary/view-no-state-mutation', lineOf(n), 'Direct `delete` on application state `S`.');
      }
    }
    if (checkFsm && ts.isIdentifier(n) && FSM_FORBIDDEN_GLOBALS.has(n.text)) {
      const p = n.parent;
      const isKey = (ts.isPropertyAssignment(p) || ts.isPropertySignature(p) || ts.isMethodDeclaration(p) || ts.isParameter(p)) && p.name === n;
      const isProp = ts.isPropertyAccessExpression(p) && p.name === n && !isGlobalObj(p.expression, ['globalThis', 'self']);
      if (!isKey && !isProp) report('boundary/fsm-pure', lineOf(n), `Pure state-machine module references "${n.text}".`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  checkComments(sf, source, report);
  return violations;
}

export function lintProject(rootDir = ROOT) {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      if (name.startsWith('.')) continue;
      if (statSync(full).isDirectory()) walk(full);
      else if (name.endsWith('.ts')) files.push(full);
    }
  };
  for (const rel of SOURCE_DIRS) {
    try {
      const full = path.join(rootDir, rel);
      if (statSync(full).isDirectory()) walk(full);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
  }
  const violations = files.flatMap((full) => lintFile(path.relative(rootDir, full).split(path.sep).join('/'), readFileSync(full, 'utf8')));
  return { ok: violations.length === 0, filesScanned: files.length, violations };
}

export const formatViolations = (violations: Violation[]) =>
  violations.map((v) => `[${v.rule}] ${v.file}:${v.line}\n  Found: ${v.detail}\n  Why:   ${v.why}\n  Fix:   ${v.fix}`).join('\n\n');

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const res = lintProject(ROOT);
  if (!res.ok) {
    console.error(`${formatViolations(res.violations)}\n\nLint failed: ${res.violations.length} violation${res.violations.length === 1 ? '' : 's'} across ${res.filesScanned} files.`);
    process.exit(1);
  }
  console.log(`Lint passed: 0 violations across ${res.filesScanned} files (${Object.keys(RULES).length} rules).`);
}
