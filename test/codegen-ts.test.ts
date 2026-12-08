import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateHandoff, sha256Hex } from '../shared/codegen.ts';
import type { IR } from '../shared/types.ts';
import { normalizeIR } from '../shared/ir.ts';
import { verifyContractDigest, handleRpc } from '../scripts/mcp-server.ts';
import { parseToolPayload } from './mcp-test-helpers.ts';

function bundle(model: unknown) {
  return generateHandoff(normalizeIR(model) as IR, { language: 'typescript' });
}

function execute(handoff: ReturnType<typeof bundle>, adapter?: string) {
  const cwd = mkdtempSync(join(tmpdir(), 'node-contract-'));
  try {
    for (const { name, content } of handoff.files) writeFileSync(join(cwd, name), content);
    if (adapter) writeFileSync(join(cwd, 'sut_adapter.ts'), adapter);
    const { NODE_TEST_CONTEXT: _parentRunner, ...env } = process.env;
    const run = spawnSync(process.execPath, ['--test', 'test_model.test.ts'], { cwd, env, encoding: 'utf8', timeout: 15_000 });
    assert.ifError(run.error);
    assert.equal(existsSync(join(cwd, 'injected')), false);
    return { status: run.status, log: run.stdout + run.stderr };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const hostile = '"; process.getBuiltinModule(\'fs\').writeFileSync(\'injected\',\'1\'); //';
const arithmetic = {
  title: hostile, vars: [{ name: 'x', type: 'int', min: -2, max: 1, init: 0 }],
  actions: [{ id: 'advance', label: hostile, guardExpr: 'x == 0',
    effects: [{ var: 'x', expr: 'min(ceil(-1/3), max(-2, floor(-1/3)))' }] }],
  invariants: [
    { id: 'exact', kind: 'state', expr: '0.1 + 0.2 == 0.3 && abs(-1/3) * 3 == 1 && -5 % 3 == 1 && 5 % -3 == -1' },
    { id: 'step_ok', kind: 'step', expr: "action == 'advance' && next_x == prev_x - 1" },
    { id: 'terminal_ok', kind: 'terminal', expr: 'if(x < 0, true, false)' },
    { id: 'broken_at_rest', kind: 'terminal', expr: 'x == 0' },
    { id: 'hostile', kind: 'state', expr: '"${process.exit(1)}" != "literal"' },
  ],
};

test('Node contract replays terminal violation, exercises exact expressions and safely quotes source', () => {
  const h = bundle(arithmetic);
  assert.equal(h.result.counts.broken, 1);
  const run = execute(h);
  assert.equal(run.status, 0, run.log);
  assert.match(run.log, /counterexample 0: broken_at_rest/);
});

test('MCP TypeScript handoff locks the entire test and Markdown with short or full pins', async () => {
  const call = (name: string, args: object) => handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name, arguments: args } }).then(parseToolPayload);
  const h = await call('generate_handoff', { ir: arithmetic, language: 'typescript' });
  assert.deepEqual(Object.keys(h.files), ['SPEC.md', 'model_z3.py', 'test_model.test.ts', 'sut_adapter.ts']);
  const md = h.files['SPEC.md'], ts = h.files['test_model.test.ts'];
  for (const key of ['testModelTs', 'testModel']) {
    const checked = await call('verify_contract_digest', { specMd: md, [key]: ts, expectedDigest: h.contractDigest });
    assert.equal(checked.valid, true, JSON.stringify(checked.reasons));
  }
  assert.equal(verifyContractDigest(md, ts, h.contractDigestShort).valid, true);
  assert.equal(verifyContractDigest(md, ts + ' ').valid, false);
  assert.equal(verifyContractDigest(md + ' ', ts).valid, false);
  assert.equal(verifyContractDigest(md, ts, 'a'.repeat(64)).valid, false);
});

test('generated Node contract conforms to real createRateLimiter and detects a wrong quota', () => {
  const h = bundle({ title: 'Two requests per time window', vars: [
    { name: 'remaining', type: 'int', min: 0, max: 2, init: 2 }, { name: 'accepted', type: 'bool', init: true },
  ], actions: [
    { id: 'request', effects: [{ var: 'remaining', expr: 'max(0, remaining - 1)' }, { var: 'accepted', expr: 'remaining > 0' }] },
    { id: 'expire', effects: [{ var: 'remaining', expr: '2' }] },
  ], invariants: [{ id: 'quota', kind: 'step', expr: "action != 'request' || next_accepted == (prev_remaining > 0)" }] });
  const adapter = `import { createRateLimiter } from ${JSON.stringify(new URL('../server/lib/ratelimit.ts', import.meta.url).href)};
export class SystemUnderTest {
  now = 0;
  accepted = true;
  limiter = createRateLimiter({ limit: 2, windowMs: 100, now: () => this.now });
  reset() { this.limiter.reset(); this.now = 0; this.accepted = true; }
  isEnabled() { return true; }
  step(id: string) {
    if (id === 'expire') this.now += 100;
    else this.accepted = this.limiter.check('key').ok;
  }
  readState() { return { remaining: this.limiter.check('key', 0).remaining, accepted: this.accepted }; }
}`;
  const good = execute(h, adapter);
  assert.equal(good.status, 0, good.log);
  const bad = execute(h, adapter.replace('this.now += 100', 'this.now += 99'));
  assert.equal(bad.status, 1, bad.log);
  assert.match(bad.log, /Failed walk/);
});

function counterHandoff() {
  return bundle({ title: 'Counter', depth: 36, vars: [{ name: 'x', type: 'int', min: 0, max: 35, init: 0 }],
    actions: [{ id: 'increment', guardExpr: 'x < 35', effects: [{ var: 'x', expr: 'x + 1' }] }],
    invariants: [{ id: 'within_limit', kind: 'state', expr: 'x <= 35' }] });
}

test('seeded walks catch an adapter that stops incrementing after 25 steps', () => {
  const h = counterHandoff();
  assert.equal(h.result.verdict, 'proven');
  const adapter = h.files.find(f => f.name === 'sut_adapter.ts')!.content;
  const run = execute(h, adapter.replace('this.model.step("increment")', 'if (Number(this.readState().x) < 25) this.model.step("increment")'));
  assert.equal(run.status, 1, run.log);
  assert.match(run.log, /state after increment/);
});

test('seeded walks detect a no-op reset after the constructor initialized the counter', () => {
  const h = counterHandoff();
  const adapter = h.files.find(f => f.name === 'sut_adapter.ts')!.content;
  const run = execute(h, adapter.replace('this.model.reset();', ''));
  assert.equal(run.status, 1, run.log);
  assert.match(run.log, /state after reset/);
});

test('refreshed digests cannot hide executable declarations that disagree with the statement lock', () => {
  const h = counterHandoff();
  const ts = h.files.find(f => f.name === 'test_model.test.ts')!.content;
  const md = h.files.find(f => f.name === 'SPEC.md')!.content;
  const original = ts.slice(ts.indexOf('\n') + 1);
  for (const [from, to] of [['{"x":0}', '{"x":1}'], ['"max":35', '"max":34'], ['const params = {}', 'const params = { forged: true }'],
    ['env => op("<",', 'env => op(">",'], ['"within_limit", "state"', '"within_limit", "step"']]) {
    const changed = original.replace(from, to);
    assert.notEqual(changed, original);
    for (const body of [changed, changed + '\n/*\n' + original + '\n*/\n']) {
      const hash = sha256Hex(body);
      const check = verifyContractDigest(md.replace(h.contractDigestShort, hash.slice(0, 16)), '// CONTRACT_SHA256: ' + hash + '\n' + body);
      assert.equal(check.valid, false);
      assert.deepEqual(check.reasons, ['TypeScript declarations differ from CONTRACT_STATEMENTS_B64.']);
    }
  }
});
