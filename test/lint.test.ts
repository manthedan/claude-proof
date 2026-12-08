// Verification suite for scripts/lint.ts: ensures the real repository passes
// cleanly AND every lint rule catches synthetic violations with actionable messages.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RULES, lintFile, lintProject, formatViolations } from '../scripts/lint.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function assertCatches(ruleId: keyof typeof RULES, relPath: string, source: string, minCount = 1) {
  const hits = lintFile(relPath, source).filter((v) => v.rule === ruleId);
  assert.ok(hits.length >= minCount, `expected ${ruleId} on ${relPath}, got: ${JSON.stringify(lintFile(relPath, source))}`);
  const formatted = formatViolations(hits);
  assert.match(formatted, new RegExp(`\\[${ruleId.replace('/', '\\/')}\\] ${relPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\\d+`));
  assert.match(formatted, /Why:\s+\S+/);
  assert.match(formatted, /Fix:\s+\S+/);
  return hits;
}

function assertClean(relPath: string, source: string) {
  const hits = lintFile(relPath, source);
  assert.deepEqual(hits, [], `expected 0 violations on ${relPath}, got:\n${formatViolations(hits)}`);
}

test('the repository passes scripts/lint.ts cleanly via API and CLI', () => {
  const res = lintProject(ROOT);
  assert.equal(res.ok, true, formatViolations(res.violations));
  assert.ok(res.filesScanned >= 40, `expected >= 40 files scanned, got ${res.filesScanned}`);

  const cli = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'lint.ts')], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr || cli.stdout);
  assert.match(cli.stdout, /Lint passed: 0 violations/);
});

test('every declared rule has both Why and Fix instructions', () => {
  for (const [id, meta] of Object.entries(RULES)) {
    assert.ok(meta.why && meta.why.length > 15, `${id} needs a clear Why explanation`);
    assert.ok(meta.fix && meta.fix.length > 15, `${id} needs a concrete Fix instruction`);
  }
});

test('boundary/shared-pure blocks server, api, public, node:*, and bare imports in shared/', () => {
  assertCatches('boundary/shared-pure', 'shared/solver.ts', "import { callClaude } from '../server/lib/claude.ts';\n");
  assertCatches('boundary/shared-pure', 'shared/solver.ts', "import status from '../api/status.ts';\n");
  assertCatches('boundary/shared-pure', 'shared/solver.ts', "import { h } from '../public/src/dom.ts';\n");
  assertCatches('boundary/shared-pure', 'shared/ir.ts', "import fs from 'node:fs';\n");
  assertCatches('boundary/shared-pure', 'shared/ir.ts', "import sdk from '@anthropic-ai/sdk';\n");
  assertCatches('boundary/shared-pure', 'shared/ir.ts', "const mod = await import('node:path');\n");
  assertCatches('boundary/shared-pure', 'shared/ir.ts', "import type { IncomingMessage } from 'node:http';");
  assertClean('shared/ir.ts', "import type { IR } from './types.ts';");
  assertClean('shared/presets/custom.ts', "import { normalizeIR } from '../ir.ts';\nexport default normalizeIR({});\n");
});

test('boundary/public-no-server blocks server, api, node:*, and bare imports in public/src/', () => {
  assertCatches('boundary/public-no-server', 'public/src/app.ts', "import { callClaude } from '../../server/lib/claude.ts';\n");
  assertCatches('boundary/public-no-server', 'public/src/api.ts', "import handler from '../../api/status.ts';\n");
  assertCatches('boundary/public-no-server', 'public/src/state.ts', "import crypto from 'node:crypto';\n");
  assertCatches('boundary/public-no-server', 'public/src/state.ts', "import Anthropic from '@anthropic-ai/sdk';\n");
  assertClean('public/src/view-top.ts', "import { h } from './dom.ts';\nimport { formatValue } from '../shared/ir.ts';\nexport const x = [h, formatValue];\n");
});

test('boundary/fsm-pure blocks browser, network, and timer side effects in pure machine modules', () => {
  for (const file of ['shared/fsm.ts', 'public/src/machines.ts', 'server/lib/formalize-machine.ts']) {
    assertCatches('boundary/fsm-pure', file, 'export const bad = () => fetch("/api");\n');
    assertCatches('boundary/fsm-pure', file, 'export const bad = () => document.getElementById("x");\n');
    assertCatches('boundary/fsm-pure', file, 'export const bad = () => window.addEventListener("resize", () => {});\n');
    assertCatches('boundary/fsm-pure', file, 'export const bad = () => localStorage.getItem("k");\n');
    assertCatches('boundary/fsm-pure', file, 'export const bad = () => setTimeout(() => {}, 10);\n');
    assertCatches('boundary/fsm-pure', file, 'export const bad = () => setInterval(() => {}, 10);\n');
    assertCatches('boundary/fsm-pure', file, 'export const bad = () => globalThis.fetch("/x");\n');
  }
  assertClean('public/src/machines.ts', 'export const ok = (obj) => ({ fetch: obj.window, step: 1 });\n');
});

test('boundary/view-no-state-mutation blocks direct S.* mutations in view modules and overlays', () => {
  assertCatches('boundary/view-no-state-mutation', 'public/src/view-top.ts', 'export function f() { S.specId = "iam"; }\n');
  assertCatches('boundary/view-no-state-mutation', 'public/src/view-spec.ts', 'export function f() { S.ir.depth = 5; }\n');
  assertCatches('boundary/view-no-state-mutation', 'public/src/view-checks.ts', 'export function f() { S.ir.depth += 1; }\n');
  assertCatches('boundary/view-no-state-mutation', 'public/src/view-canvas.ts', 'export function f() { S.view.step++; }\n');
  assertCatches('boundary/view-no-state-mutation', 'public/src/overlays.ts', 'export function f() { delete S.receipt; }\n');
  assertCatches('boundary/view-no-state-mutation', 'public/src/view-spec.ts', 'export function f() { S.notes.push({ text: "x" }); }\n');
  assertCatches('boundary/view-no-state-mutation', 'public/src/overlays.ts', 'export function f() { Object.assign(S, { overlay: null }); }\n');
  assertClean('public/src/view-top.ts', 'export const ok = () => S.specId === "iam" && S.ir.depth <= 10 && [...S.notes].sort().length;\n');
});

test('safety/no-html-injection and safety/no-dynamic-code catch dangerous APIs while ignoring strings/comments', () => {
  assertCatches('safety/no-html-injection', 'public/src/view-top.ts', 'export function f(el, s) { el.innerHTML = s; }\n');
  assertCatches('safety/no-html-injection', 'public/src/overlays.ts', 'export function f(el, s) { el.outerHTML = s; }\n');
  assertCatches('safety/no-html-injection', 'public/src/dom.ts', 'export function f(el, s) { el.insertAdjacentHTML("beforeend", s); }\n');
  assertCatches('safety/no-html-injection', 'public/src/app.ts', 'export function f(s) { document.write(s); }\n');
  assertCatches('safety/no-html-injection', 'public/src/dom.ts', 'export function f(el, s) { el["innerHTML"] = s; }\n');

  const evalCall = `${'ev'}al("1+1")`;
  const newFn = `new ${'Func'}tion("return 1")`;
  const bareFn = `${'Func'}tion("return 1")`;
  assertCatches('safety/no-dynamic-code', 'shared/expr.ts', `export const x = ${evalCall};\n`);
  assertCatches('safety/no-dynamic-code', 'server/lib/prompts.ts', `export const x = ${newFn};\n`);
  assertCatches('safety/no-dynamic-code', 'api/status.ts', `export const x = ${bareFn};\n`);

  assertClean('shared/expr.ts', `// Never touches ${evalCall} or ${newFn} or innerHTML.\nexport const msg = "no innerHTML";\n`);
});

test('hygiene/no-console-log bans console.log in public/src and shared but permits server startup logs', () => {
  assertCatches('hygiene/no-console-log', 'public/src/state.ts', 'export function f(x) { console.log(x); }\n');
  assertCatches('hygiene/no-console-log', 'shared/solver.ts', 'export function f(x) { console.log(x); }\n');
  assertClean('server/server.ts', 'export function f(x) { console.log(x); }\n');
  assertClean('public/src/state.ts', 'export function f(x) { console.error(x); }\n');
});

test('hygiene/no-empty-catch catches empty catch blocks and empty promise .catch handlers', () => {
  assertCatches('hygiene/no-empty-catch', 'shared/solver.ts', 'export function f(g) { try { g(); } catch {} }\n');
  assertCatches('hygiene/no-empty-catch', 'public/src/api.ts', 'export function f(g) { try { g(); } catch (e) {} }\n');
  assertCatches('hygiene/no-empty-catch', 'server/server.ts', 'export function f(g) { try { g(); } catch { /* ignore */ } }\n');
  assertCatches('hygiene/no-empty-catch', 'server/lib/spec-store.ts', 'export const f = (p) => p.catch(() => {});\n');
  assertCatches('hygiene/no-empty-catch', 'api/specs.ts', 'export const f = (p) => p.catch(err => {});\n');
  assertCatches('hygiene/no-empty-catch', 'api/specs.ts', 'export const f = (p) => p.catch(function () {});\n');
  assertClean('shared/solver.ts', 'export function f(g) { try { return g(); } catch (e) { if (!(e instanceof TypeError)) throw e; return null; } }\n');
});

test('hygiene/no-drift-markers flags drift markers and linter suppressions in comments', () => {
  for (const marker of ['TODO: fix', 'FIXME later', 'HACK workaround', 'XXX', '@ts-ignore', 'eslint-disable-next-line']) {
    assertCatches('hygiene/no-drift-markers', 'public/src/state.ts', `// ${marker}\nexport const x = 1;\n`);
  }
  assertCatches('hygiene/no-drift-markers', 'server/lib/http.ts', '/* FIXME: handle edge case */\nexport const x = 1;\n');
  assertClean('server/lib/prompts.ts', 'export const prompt = "Return TODO items";\n');
});

test('hygiene/no-commented-out-code flags blocks of >= 3 commented code lines while allowing prose docs', () => {
  assertCatches('hygiene/no-commented-out-code', 'public/src/view-top.ts', [
    '// const old = compute(x);',
    '// if (old > 0) {',
    '//   renderOld(old);',
    '// }',
    'export const ok = 1;',
  ].join('\n'));
  assertCatches('hygiene/no-commented-out-code', 'server/lib/http.ts', [
    '/*',
    'const old = req.body;',
    'if (old) {',
    '  sendJson(res, 200, old);',
    '}',
    '*/',
    'export const ok = 1;',
  ].join('\n'));
  assertClean('shared/expr.ts', [
    '// Grammar (lowest to highest precedence):',
    '//   or  := and (|| and)*',
    '//   and := not (&& not)*',
    '//   not := ! not | primary',
    'export const ok = 1;',
  ].join('\n'));
});

test('comment checks reach trivia inside empty delimiters', () => {
  for (const form of ['() => { MARK }', '({ MARK })', '[ MARK ]', '( MARK ) => 1', 'foo( MARK )']) {
    assertCatches('hygiene/no-drift-markers', 'shared/example.ts', form.replace('MARK', '/* FIXME */'));
    assertCatches('hygiene/no-commented-out-code', 'shared/example.ts', form.replace('MARK', '\n// a();\n// b();\n// c();\n'));
  }
  assertClean('shared/example.ts', 'const msg = `before ${1} /* TODO */ after`;');
});

test('boundary checks cover TypeScript module references and nested state targets', () => {
  for (const source of ["export type F = import('node:fs').Stats", "import fs = require('node:fs')"]) {
    assertCatches('boundary/shared-pure', 'shared/example.ts', source);
  }
  for (const target of ['S', 'S.ui', 'S.a.b']) {
    for (const method of ['assign', 'defineProperty']) {
      assertCatches('boundary/view-no-state-mutation', 'public/src/view-spec.ts', `Object.${method}(${target}, x, y)`);
    }
  }
});

test('document writers are forbidden on all global receivers', () => {
  for (const prefix of ['', 'window.', 'self.', 'globalThis.']) {
    for (const method of ['write', 'writeln']) {
      assertCatches('safety/no-html-injection', 'public/src/dom.ts', `${prefix}document.${method}(s)`);
    }
  }
});

test('source files including scripts and evals allow 750 physical lines', () => {
  for (const dir of ['shared', 'server', 'api', 'public/src', 'scripts', 'evals']) {
    const file = `${dir}/example.ts`;
    assertClean(file, '\n'.repeat(750));
    assertCatches('hygiene/max-file-lines', file, '\n'.repeat(750) + '// final line');
  }
  assertClean('test/example.test.ts', '\n'.repeat(751));
});
