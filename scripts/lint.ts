#!/usr/bin/env node
// Zero-dependency static architecture & hygiene linter for Claude Proof.
//
// Enforces dependency-graph boundaries, pure state-machine isolation, view
// state-mutation discipline, unsafe-API bans, and codebase hygiene across
// shared/, server/, api/, and public/src/.
//
// Every violation prints:
//   [rule-id] path:line
//     Why: ...
//     Fix: ...

import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

interface Token {
  t: 'id' | 'str' | 'tpl' | 'num' | 'regex' | 'punct';
  v: string;
  line: number;
  col: number;
}
interface SourceComment { kind: 'line' | 'block'; text: string; line: number; endLine: number }
type Violation = ReturnType<typeof makeViolation>;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_DIRS = ['shared', 'server', 'api', 'public/src'];

const FSM_PURE_FILES = new Set([
  'shared/fsm.ts',
  'public/src/machines.ts',
  'server/lib/formalize-machine.ts',
]);

const FSM_FORBIDDEN_GLOBALS = new Set([
  'document', 'window', 'fetch', 'localStorage', 'sessionStorage',
  'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval',
  'requestAnimationFrame', 'cancelAnimationFrame', 'AbortController', 'XMLHttpRequest',
]);

const ASSIGN_OPS = new Set([
  '=', '+=', '-=', '*=', '/=', '%=', '**=', '&&=', '||=', '??=',
  '&=', '|=', '^=', '<<=', '>>=', '>>>=',
]);

const MUTATING_METHODS = new Set([
  'push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill',
  'copyWithin', 'set', 'add', 'delete', 'clear',
]);

const HTML_INJECTION_PROPS = new Set(['innerHTML', 'outerHTML', 'insertAdjacentHTML']);
const DOC_WRITE_METHODS = new Set(['write', 'writeln']);

// Constructed dynamically so codebase-wide eval/Function greps do not match this linter.
const EVAL_IDENT = 'ev' + 'al';
const FUNC_IDENT = 'Func' + 'tion';

const DRIFT_MARKER_RE = /\b(?:TODO|FIXME|HACK|XXX)\b|@ts-(?:ignore|nocheck)\b|eslint-disable\b/;

const REGEX_PREV_KEYWORDS = new Set([
  'return', 'throw', 'case', 'typeof', 'void', 'delete', 'in', 'instanceof',
  'of', 'new', 'else', 'do', 'yield', 'await',
]);
const REGEX_PREV_PUNCT = new Set([
  '(', '[', '{', ',', ';', ':', '?', '=', '+=', '-=', '*=', '/=', '%=',
  '==', '===', '!=', '!==', '<', '<=', '>', '>=', '&&', '||', '??', '!',
  '&', '|', '^', '~', '+', '-', '*', '/', '%', '=>', '...',
]);

export const RULES = Object.freeze({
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

const TWO_THREE_CHAR_OPS = [
  '>>>=', '===', '!==', '>>>', '<<=', '>>=', '&&=', '||=', '??=', '**=', '...',
  '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '=>', '++', '--', '**',
  '<<', '>>', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
];

const isIdStart = (c: string) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_' || c === '$';
const isIdPart = (c: string) => isIdStart(c) || (c >= '0' && c <= '9');

function canStartRegex(prev: Token | undefined) {
  if (!prev) return true;
  if (prev.t === 'id') return REGEX_PREV_KEYWORDS.has(prev.v);
  if (prev.t === 'punct') return REGEX_PREV_PUNCT.has(prev.v);
  return false;
}

/**
 * Lightweight JS/ESM lexer returning:
 *   tokens    code tokens with { t: 'id'|'str'|'tpl'|'num'|'regex'|'punct', v, line, col }
 *   comments  comments with { kind: 'line'|'block', text, line, endLine }
 *
 * Correctly skips string literals, nested template literals, and regex literals
 * so rules never false-positive on text inside strings or comments.
 */
export function scanJS(src: string) {
  const tokens: Token[] = [];
  const comments: SourceComment[] = [];
  const n = src.length;
  let i = 0;
  let line = 1;
  let col = 1;
  const tplBraceStack: number[] = [];

  const advance = () => {
    const ch = src[i++];
    if (ch === '\n') { line++; col = 1; } else col++;
    return ch;
  };

  const readTemplateChunk = (startLine: number, startCol: number) => {
    let raw = '';
    while (i < n) {
      const ch = src[i];
      if (ch === '\\') {
        raw += advance();
        if (i < n) raw += advance();
        continue;
      }
      if (ch === '`') {
        advance();
        tokens.push({ t: 'tpl', v: raw, line: startLine, col: startCol });
        return;
      }
      if (ch === '$' && src[i + 1] === '{') {
        advance();
        advance();
        tokens.push({ t: 'tpl', v: raw, line: startLine, col: startCol });
        tplBraceStack.push(0);
        return;
      }
      raw += advance();
    }
    tokens.push({ t: 'tpl', v: raw, line: startLine, col: startCol });
  };

  while (i < n) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') { advance(); continue; }

    // Shebang on line 1
    if (i === 0 && ch === '#' && src[1] === '!') {
      while (i < n && src[i] !== '\n') advance();
      continue;
    }

    // Single-line comment
    if (ch === '/' && src[i + 1] === '/') {
      const startLine = line;
      advance(); advance();
      let text = '';
      while (i < n && src[i] !== '\n') text += advance();
      comments.push({ kind: 'line', text, line: startLine, endLine: startLine });
      continue;
    }

    // Block comment
    if (ch === '/' && src[i + 1] === '*') {
      const startLine = line;
      advance(); advance();
      let text = '';
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) text += advance();
      if (i < n) { advance(); advance(); }
      comments.push({ kind: 'block', text, line: startLine, endLine: line });
      continue;
    }

    // String literal
    if (ch === "'" || ch === '"') {
      const startLine = line;
      const startCol = col;
      const quote = advance();
      let value = '';
      while (i < n && src[i] !== quote) {
        if (src[i] === '\\') {
          advance();
          if (i < n) value += advance();
        } else {
          value += advance();
        }
      }
      if (i < n) advance();
      tokens.push({ t: 'str', v: value, line: startLine, col: startCol });
      continue;
    }

    // Template literal start
    if (ch === '`') {
      const startLine = line;
      const startCol = col;
      advance();
      readTemplateChunk(startLine, startCol);
      continue;
    }

    // Template expression closing brace
    if (ch === '}' && tplBraceStack.length > 0 && tplBraceStack[tplBraceStack.length - 1] === 0) {
      const startLine = line;
      const startCol = col;
      tplBraceStack.pop();
      advance();
      readTemplateChunk(startLine, startCol);
      continue;
    }

    // Regex literal vs division operator
    if (ch === '/' && canStartRegex(tokens[tokens.length - 1])) {
      const startLine = line;
      const startCol = col;
      let raw = advance();
      let inClass = false;
      while (i < n && src[i] !== '\n') {
        const c = advance();
        raw += c;
        if (c === '\\' && i < n) { raw += advance(); continue; }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) break;
      }
      while (i < n && isIdPart(src[i])) raw += advance();
      tokens.push({ t: 'regex', v: raw, line: startLine, col: startCol });
      continue;
    }

    // Identifier / keyword
    if (isIdStart(ch)) {
      const startLine = line;
      const startCol = col;
      let word = '';
      while (i < n && isIdPart(src[i])) word += advance();
      tokens.push({ t: 'id', v: word, line: startLine, col: startCol });
      continue;
    }

    // Number literal
    if (ch >= '0' && ch <= '9') {
      const startLine = line;
      const startCol = col;
      let raw = '';
      while (i < n && (isIdPart(src[i]) || src[i] === '.')) raw += advance();
      tokens.push({ t: 'num', v: raw, line: startLine, col: startCol });
      continue;
    }

    // Track nested braces inside template expressions
    if (ch === '{' && tplBraceStack.length > 0) tplBraceStack[tplBraceStack.length - 1]++;
    else if (ch === '}' && tplBraceStack.length > 0) tplBraceStack[tplBraceStack.length - 1]--;

    // Multi-char punctuation
    const startLine = line;
    const startCol = col;
    let matched = null;
    for (const op of TWO_THREE_CHAR_OPS) {
      if (src.startsWith(op, i)) { matched = op; break; }
    }
    if (matched) {
      for (let k = 0; k < matched.length; k++) advance();
      tokens.push({ t: 'punct', v: matched, line: startLine, col: startCol });
      continue;
    }

    tokens.push({ t: 'punct', v: advance(), line: startLine, col: startCol });
  }

  return { tokens, comments };
}

function makeViolation(rule: keyof typeof RULES, file: string, line: number, detail: string) {
  const meta = RULES[rule];
  return { rule, file, line, detail, why: meta.why, fix: meta.fix };
}

/** Extract static and dynamic module specifiers from token stream. */
function extractImports(tokens: Token[]) {
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.t === 'id' && (tok.v === 'import' || tok.v === 'export')) {
      const next = tokens[i + 1];
      // import 'side-effect'
      if (tok.v === 'import' && next?.t === 'str') {
        out.push({ specifier: next.v, line: next.line });
        continue;
      }
      // import('dynamic')
      if (tok.v === 'import' && next?.t === 'punct' && next.v === '(' && tokens[i + 2]?.t === 'str') {
        out.push({ specifier: tokens[i + 2].v, line: tokens[i + 2].line });
        continue;
      }
      // import ... from 'spec' | export ... from 'spec'
      let depth = 0;
      for (let j = i + 1; j < tokens.length && j < i + 200; j++) {
        const cur = tokens[j];
        if (cur.t === 'punct' && (cur.v === '{' || cur.v === '(')) depth++;
        else if (cur.t === 'punct' && (cur.v === '}' || cur.v === ')')) depth = Math.max(0, depth - 1);
        else if (depth === 0 && cur.t === 'punct' && cur.v === ';') break;
        else if (depth === 0 && cur.t === 'id' && cur.v === 'from' && tokens[j + 1]?.t === 'str') {
          out.push({ specifier: tokens[j + 1].v, line: tokens[j + 1].line });
          i = j + 1;
          break;
        }
      }
    }
    // require('spec')
    if (tok.t === 'id' && tok.v === 'require' && tokens[i - 1]?.v !== '.' && tokens[i + 1]?.v === '(' && tokens[i + 2]?.t === 'str') {
      out.push({ specifier: tokens[i + 2].v, line: tokens[i + 2].line });
    }
  }
  return out;
}

function checkBoundaries(relPath: string, tokens: Token[], violations: Violation[]) {
  const isShared = relPath.startsWith('shared/');
  const isPublicJs = relPath.startsWith('public/src/');
  if (!isShared && !isPublicJs) return;

  for (const imp of extractImports(tokens)) {
    const spec = imp.specifier;
    if (isShared) {
      if (spec.startsWith('node:') || (!spec.startsWith('./') && !spec.startsWith('../'))) {
        violations.push(makeViolation('boundary/shared-pure', relPath, imp.line, `Imports non-isomorphic module "${spec}" inside shared/.`));
        continue;
      }
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(relPath), spec));
      if (!resolved.startsWith('shared/')) {
        violations.push(makeViolation('boundary/shared-pure', relPath, imp.line, `Imports "${spec}" (resolves to "${resolved}"), crossing out of shared/.`));
      }
    } else if (isPublicJs) {
      if (spec.startsWith('node:') || (!spec.startsWith('./') && !spec.startsWith('../'))) {
        violations.push(makeViolation('boundary/public-no-server', relPath, imp.line, `Browser module imports non-relative specifier "${spec}".`));
        continue;
      }
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(relPath), spec));
      const allowed = resolved.startsWith('public/src/') || resolved.startsWith('public/shared/') || resolved.startsWith('shared/');
      if (!allowed) {
        violations.push(makeViolation('boundary/public-no-server', relPath, imp.line, `Browser module imports "${spec}" (resolves to "${resolved}"), which is outside public/src/ and shared/.`));
      }
    }
  }
}

function checkFsmPure(relPath: string, tokens: Token[], violations: Violation[]) {
  if (!FSM_PURE_FILES.has(relPath)) return;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.t !== 'id' || !FSM_FORBIDDEN_GLOBALS.has(tok.v)) continue;
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    // Allow property names on non-global objects (e.g. `obj.window`), but catch `globalThis.fetch` / `self.window`.
    if (prev?.t === 'punct' && (prev.v === '.' || prev.v === '?.')) {
      const receiver = tokens[i - 2];
      if (!(receiver?.t === 'id' && (receiver.v === 'globalThis' || receiver.v === 'self'))) continue;
    }
    // Allow plain object literal keys `{ fetch: ... }`.
    if (next?.t === 'punct' && next.v === ':' && prev?.t === 'punct' && (prev.v === '{' || prev.v === ',')) continue;
    violations.push(makeViolation('boundary/fsm-pure', relPath, tok.line, `Pure state-machine module references "${tok.v}".`));
  }
}

function isViewModule(relPath: string) {
  return relPath === 'public/src/overlays.ts' || /^public\/src\/view-[^/]+\.ts$/.test(relPath);
}

/** Walk a property access chain starting at `S` (index `start`), returning the last token index of the chain. */
function walkMemberChain(tokens: Token[], start: number) {
  let j = start;
  while (j + 1 < tokens.length) {
    const op = tokens[j + 1];
    if (op.t === 'punct' && (op.v === '.' || op.v === '?.') && tokens[j + 2]?.t === 'id') {
      j += 2;
      continue;
    }
    if (op.t === 'punct' && op.v === '[') {
      let depth = 1;
      let k = j + 2;
      while (k < tokens.length && depth > 0) {
        if (tokens[k].t === 'punct' && tokens[k].v === '[') depth++;
        else if (tokens[k].t === 'punct' && tokens[k].v === ']') depth--;
        k++;
      }
      if (depth === 0) { j = k - 1; continue; }
    }
    break;
  }
  return j;
}

function checkViewNoStateMutation(relPath: string, tokens: Token[], violations: Violation[]) {
  if (!isViewModule(relPath)) return;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    // Object.assign(S, ...) / Object.defineProperty(S, ...)
    if (
      tok.t === 'id' && tok.v === 'Object'
      && tokens[i + 1]?.v === '.'
      && tokens[i + 2]?.t === 'id' && (tokens[i + 2].v === 'assign' || tokens[i + 2].v === 'defineProperty')
      && tokens[i + 3]?.v === '('
      && tokens[i + 4]?.t === 'id' && tokens[i + 4].v === 'S'
    ) {
      violations.push(makeViolation('boundary/view-no-state-mutation', relPath, tok.line, `Direct mutation of S via Object.${tokens[i + 2].v}(S, ...).`));
      continue;
    }

    if (tok.t !== 'id' || tok.v !== 'S') continue;
    const prev = tokens[i - 1];
    if (prev?.t === 'punct' && (prev.v === '.' || prev.v === '?.')) continue;
    if (tokens[i + 1]?.t === 'punct' && tokens[i + 1].v === ':' && prev?.t === 'punct' && (prev.v === '{' || prev.v === ',')) continue;

    const end = walkMemberChain(tokens, i);
    if (end === i) continue; // bare `S` read

    const after = tokens[end + 1];
    // `delete S.foo` or `++S.foo` / `--S.foo`
    if (prev?.t === 'id' && prev.v === 'delete') {
      violations.push(makeViolation('boundary/view-no-state-mutation', relPath, tok.line, 'Direct `delete` on application state `S`.'));
      continue;
    }
    if (prev?.t === 'punct' && (prev.v === '++' || prev.v === '--')) {
      violations.push(makeViolation('boundary/view-no-state-mutation', relPath, tok.line, `Direct prefix \`${prev.v}\` mutation on \`S\`.`));
      continue;
    }
    // `S.foo = ...`, `S.foo.bar += ...`, `S.foo++`
    if (after?.t === 'punct' && (ASSIGN_OPS.has(after.v) || after.v === '++' || after.v === '--')) {
      const target = tokens.slice(i, end + 1).map((t) => t.v).join('');
      violations.push(makeViolation('boundary/view-no-state-mutation', relPath, tok.line, `Direct mutation \`${target} ${after.v} ...\` in view module.`));
      continue;
    }
    // Mutating collection method call directly on `S.foo.push(...)`
    if (
      after?.t === 'punct' && after.v === '('
      && tokens[end]?.t === 'id' && MUTATING_METHODS.has(tokens[end].v)
      && tokens[end - 1]?.t === 'punct' && tokens[end - 1].v === '.'
    ) {
      const target = tokens.slice(i, end + 1).map((t) => t.v).join('');
      violations.push(makeViolation('boundary/view-no-state-mutation', relPath, tok.line, `In-place mutating call \`${target}(...)\` on application state \`S\`.`));
    }
  }
}

function checkSafetyAPIs(relPath: string, tokens: Token[], violations: Violation[]) {
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const prev = tokens[i - 1];
    const next = tokens[i + 1];

    // innerHTML / outerHTML / insertAdjacentHTML (dot or bracket access)
    if (tok.t === 'id' && HTML_INJECTION_PROPS.has(tok.v) && prev?.t === 'punct' && (prev.v === '.' || prev.v === '?.')) {
      violations.push(makeViolation('safety/no-html-injection', relPath, tok.line, `Forbidden HTML-injection property ".${tok.v}".`));
      continue;
    }
    if (tok.t === 'str' && HTML_INJECTION_PROPS.has(tok.v) && prev?.t === 'punct' && prev.v === '[' && next?.t === 'punct' && next.v === ']') {
      violations.push(makeViolation('safety/no-html-injection', relPath, tok.line, `Forbidden HTML-injection property ["${tok.v}"].`));
      continue;
    }

    // document.write( / document.writeln(
    if (
      tok.t === 'id' && tok.v === 'document'
      && next?.t === 'punct' && (next.v === '.' || next.v === '?.')
      && tokens[i + 2]?.t === 'id' && DOC_WRITE_METHODS.has(tokens[i + 2].v)
      && tokens[i + 3]?.t === 'punct' && tokens[i + 3].v === '('
    ) {
      violations.push(makeViolation('safety/no-html-injection', relPath, tok.line, `Forbidden call "document.${tokens[i + 2].v}()".`));
      continue;
    }

    // eval(...)
    if (tok.t === 'id' && tok.v === EVAL_IDENT && next?.t === 'punct' && next.v === '(') {
      const dotGlobal = prev?.t === 'punct' && prev.v === '.'
        ? (tokens[i - 2]?.t === 'id' && (tokens[i - 2].v === 'globalThis' || tokens[i - 2].v === 'window'))
        : prev?.v !== '.';
      if (dotGlobal) {
        violations.push(makeViolation('safety/no-dynamic-code', relPath, tok.line, `Forbidden dynamic code execution "${EVAL_IDENT}()".`));
        continue;
      }
    }

    // new Function(...) or Function(...)
    if (tok.t === 'id' && tok.v === FUNC_IDENT && next?.t === 'punct' && next.v === '(') {
      const isNew = prev?.t === 'id' && prev.v === 'new';
      const isBareOrGlobal = !prev || prev.v !== '.' || (tokens[i - 2]?.t === 'id' && (tokens[i - 2].v === 'globalThis' || tokens[i - 2].v === 'window'));
      if (isNew || isBareOrGlobal) {
        violations.push(makeViolation('safety/no-dynamic-code', relPath, tok.line, `Forbidden dynamic code constructor "${isNew ? 'new ' : ''}${FUNC_IDENT}()".`));
      }
    }
  }
}

function checkConsoleLog(relPath: string, tokens: Token[], violations: Violation[]) {
  if (!relPath.startsWith('public/src/') && !relPath.startsWith('shared/')) return;
  for (let i = 0; i < tokens.length - 2; i++) {
    if (
      tokens[i].t === 'id' && tokens[i].v === 'console'
      && tokens[i - 1]?.v !== '.'
      && tokens[i + 1].t === 'punct' && (tokens[i + 1].v === '.' || tokens[i + 1].v === '?.')
      && tokens[i + 2].t === 'id' && tokens[i + 2].v === 'log'
    ) {
      violations.push(makeViolation('hygiene/no-console-log', relPath, tokens[i].line, 'Raw `console.log` left in browser/shared module.'));
    }
  }
}

function checkEmptyCatch(relPath: string, tokens: Token[], violations: Violation[]) {
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.t !== 'id' || tok.v !== 'catch') continue;

    // Promise `.catch(() => {})` or `.catch(function () {})`
    if (tokens[i - 1]?.t === 'punct' && (tokens[i - 1].v === '.' || tokens[i - 1].v === '?.') && tokens[i + 1]?.v === '(') {
      let j = i + 2;
      // Arrow function: () => {} or (e) => {} or e => {}
      if (tokens[j]?.v === '(') {
        let depth = 1;
        j++;
        while (j < tokens.length && depth > 0) {
          if (tokens[j].v === '(') depth++;
          else if (tokens[j].v === ')') depth--;
          j++;
        }
        if (tokens[j]?.v === '=>' && tokens[j + 1]?.v === '{' && tokens[j + 2]?.v === '}') {
          violations.push(makeViolation('hygiene/no-empty-catch', relPath, tok.line, 'Silent empty `.catch(() => {})` handler swallows rejections.'));
          continue;
        }
      } else if (tokens[j]?.t === 'id' && tokens[j + 1]?.v === '=>' && tokens[j + 2]?.v === '{' && tokens[j + 3]?.v === '}') {
        violations.push(makeViolation('hygiene/no-empty-catch', relPath, tok.line, 'Silent empty `.catch(e => {})` handler swallows rejections.'));
        continue;
      } else if (tokens[j]?.t === 'id' && tokens[j].v === 'function') {
        j++;
        if (tokens[j]?.t === 'id') j++;
        if (tokens[j]?.v === '(') {
          let depth = 1;
          j++;
          while (j < tokens.length && depth > 0) {
            if (tokens[j].v === '(') depth++;
            else if (tokens[j].v === ')') depth--;
            j++;
          }
          if (tokens[j]?.v === '{' && tokens[j + 1]?.v === '}') {
            violations.push(makeViolation('hygiene/no-empty-catch', relPath, tok.line, 'Silent empty `.catch(function() {})` handler swallows rejections.'));
            continue;
          }
        }
      }
      continue;
    }

    // Statement `try { ... } catch { }` or `catch (e) { }`
    let j = i + 1;
    if (tokens[j]?.v === '(') {
      let depth = 1;
      j++;
      while (j < tokens.length && depth > 0) {
        if (tokens[j].v === '(') depth++;
        else if (tokens[j].v === ')') depth--;
        j++;
      }
    }
    if (tokens[j]?.v === '{' && tokens[j + 1]?.v === '}') {
      violations.push(makeViolation('hygiene/no-empty-catch', relPath, tok.line, 'Empty `catch` block silently swallows errors.'));
    }
  }
}

const CODE_LINE_PATTERNS = [
  /^(?:export\s+)?(?:const|let|var)\s+[A-Za-z_${[][\w$,\s{}[\]]*\s*=/,
  /^(?:export\s+)?(?:async\s+)?function\s+[A-Za-z_$][\w$]*\s*\(/,
  /^(?:import|export)\s+(?:\*|\{|[A-Za-z_$][\w$]*\s+from\b)/,
  /^(?:if|for|while|switch|catch)\s*\([^)]*\)\s*(?:\{|[A-Za-z_$])/,
  /^return\b.*;\s*$/,
  /^throw\s+new\s+[A-Za-z_$][\w$]*\s*\(/,
  /^console\.\w+\s*\(/,
  /^[A-Za-z_$][\w$.]*\s*\([^)]*\)\s*;\s*$/,
  /^[A-Za-z_$][\w$.[\]]*\s*(?:\+=|-=|\*=|\/=|=)\s*[^=>].*;\s*$/,
  /^\}\s*(?:else\b|catch\b|finally\b)/,
  /^\}\)?;?\s*$/,
];

function looksLikeCodeLine(raw: string) {
  const s = raw.trim();
  if (!s) return false;
  // Ignore JSDoc tags and divider banners.
  if (s.startsWith('@') || /^[-=*_]{3,}/.test(s)) return false;
  return CODE_LINE_PATTERNS.some((re) => re.test(s));
}

function checkComments(relPath: string, comments: SourceComment[], violations: Violation[]) {
  // 1. Drift markers in any comment
  for (const c of comments) {
    const lines = c.text.split('\n');
    for (let k = 0; k < lines.length; k++) {
      const m = DRIFT_MARKER_RE.exec(lines[k]);
      if (m) {
        violations.push(makeViolation('hygiene/no-drift-markers', relPath, c.line + k, `Drift marker "${m[0]}" found in comment.`));
      }
    }
  }

  // 2. Large blocks (>= 3 consecutive lines) of commented-out JS code
  const lineComments = comments.filter((c) => c.kind === 'line');
  let runStart: number | null = null;
  let runEnd: number | null = null;
  let codeCount = 0;

  const flushRun = () => {
    if (codeCount >= 3 && runStart !== null) {
      violations.push(makeViolation('hygiene/no-commented-out-code', relPath, runStart, `Block of ${codeCount} commented-out code lines (lines ${runStart}–${runEnd}).`));
    }
    runStart = null;
    runEnd = null;
    codeCount = 0;
  };

  for (const c of lineComments) {
    if (looksLikeCodeLine(c.text)) {
      if (runStart === null || runEnd === null || c.line > runEnd + 1) {
        flushRun();
        runStart = c.line;
      }
      runEnd = c.line;
      codeCount++;
    } else {
      flushRun();
    }
  }
  flushRun();

  // Also check non-JSDoc multi-line /* ... */ block comments
  for (const c of comments) {
    if (c.kind !== 'block' || c.text.startsWith('*')) continue;
    const lines = c.text.split('\n');
    let blockCode = 0;
    let firstCodeLine = null;
    for (let k = 0; k < lines.length; k++) {
      const cleaned = lines[k].replace(/^\s*\*\s?/, '');
      if (looksLikeCodeLine(cleaned)) {
        if (firstCodeLine === null) firstCodeLine = c.line + k;
        blockCode++;
      }
    }
    if (blockCode >= 3 && firstCodeLine !== null) {
      violations.push(makeViolation('hygiene/no-commented-out-code', relPath, firstCodeLine, `Multi-line block comment contains ${blockCode} lines of commented-out code.`));
    }
  }
}

/** Lint a single virtual or real file given its repo-relative POSIX path and source string. */
export function lintFile(relPath: string, source: string) {
  const norm = relPath.split(path.sep).join('/');
  const { tokens, comments } = scanJS(source);
  const violations: Violation[] = [];
  checkBoundaries(norm, tokens, violations);
  checkFsmPure(norm, tokens, violations);
  checkViewNoStateMutation(norm, tokens, violations);
  checkSafetyAPIs(norm, tokens, violations);
  checkConsoleLog(norm, tokens, violations);
  checkEmptyCatch(norm, tokens, violations);
  checkComments(norm, comments, violations);
  return violations;
}

function collectFiles(rootDir: string) {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (/\.ts$/.test(name)) files.push(full);
    }
  };
  for (const rel of SOURCE_DIRS) {
    const full = path.join(rootDir, rel);
    try {
      if (statSync(full).isDirectory()) walk(full);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
  }
  return files;
}

/** Lint every JS/MJS source file under `shared/`, `server/`, `api/`, and `public/src/`. */
export function lintProject(rootDir = ROOT) {
  const files = collectFiles(rootDir);
  const violations: Violation[] = [];
  for (const full of files) {
    const rel = path.relative(rootDir, full).split(path.sep).join('/');
    violations.push(...lintFile(rel, readFileSync(full, 'utf8')));
  }
  return { ok: violations.length === 0, filesScanned: files.length, violations };
}

export function formatViolations(violations: Violation[]) {
  return violations
    .map((v) => `[${v.rule}] ${v.file}:${v.line}\n  Found: ${v.detail}\n  Why:   ${v.why}\n  Fix:   ${v.fix}`)
    .join('\n\n');
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const res = lintProject(ROOT);
  if (!res.ok) {
    console.error(formatViolations(res.violations));
    console.error(`\nLint failed: ${res.violations.length} violation${res.violations.length === 1 ? '' : 's'} across ${res.filesScanned} files.`);
    process.exit(1);
  }
  console.log(`Lint passed: 0 violations across ${res.filesScanned} files (${Object.keys(RULES).length} rules).`);
}
