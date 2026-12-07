import { present, fixture } from './helpers.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { specsHandler } from '../api/specs.ts';
import { createSpecStore, remoteWritesEnabled, SAVE_BUDGET } from '../server/lib/spec-store.ts';
import { createRateLimiter } from '../server/lib/ratelimit.ts';
import { PRESETS } from '../shared/presets/index.ts';
import { runGate } from '../shared/gate.ts';
import { checkVacuity } from '../shared/solver.ts';
import { FORMALIZE_EXAMPLE } from '../server/lib/prompts.ts';
import { generateShowcaseSpec } from '../scripts/generate-showcase-specs.ts';
import { normalizeIR, WIRE_SCHEMA, DIAGRAM_SCHEMA } from '../shared/ir.ts';

const exampleDiagram = {
  entities: [
    { id: 'card', label: 'Gift card', vars: ['balance'] },
    { id: 'merchant', label: 'Merchant', vars: ['purchases', 'refunds'] },
  ],
  edges: [
    { action: 'purchase', from: 'card', to: 'merchant', label: 'spend' },
    { action: 'refund', from: 'merchant', to: 'card', label: 'refund' },
  ],
};
const ir = normalizeIR({ ...FORMALIZE_EXAMPLE.ir, diagram: exampleDiagram });
const record = { id: 'card', title: ir.title, domain: 'payments', provenance: { kind: 'reference_fixture' }, ir };

const BUILT_IN_IDS = PRESETS.map((p) => p.id);

// `remoteWrites` stands in for CLAUDE_PROOF_WRITABLE_SPECS=1; most tests exercise the opted-in server.
async function setup(t: import('node:test').TestContext, { io = fs, remoteWrites = (): boolean => true, limiter = createRateLimiter({ limit: 1000 }) } = {}) {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'spec-store-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = createSpecStore({ dir, io, remoteWrites });
  const server = createServer(specsHandler(store, { limiter }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port + '/api/specs';
  const post = (body: unknown) => fetch(url, { method: 'POST', body: JSON.stringify(body) });
  return { dir, store, url, post };
}

test('wire schema omits diagram; separate diagram schema maps named actions to canonical canvas edges', () => {
  assert.ok(!Object.hasOwn(WIRE_SCHEMA.properties, 'diagram'));
  assert.ok(!WIRE_SCHEMA.required.includes('diagram'));
  const { entities, edges } = DIAGRAM_SCHEMA.properties;
  assert.deepEqual(DIAGRAM_SCHEMA.required, ['entities', 'edges']);
  assert.deepEqual(entities.items.required, ['id', 'label', 'vars']);
  assert.deepEqual(edges.items.required, ['action', 'from', 'to', 'label']);
  assert.deepEqual(present(ir.diagram).edges.map((e) => e.actionId), ['purchase', 'refund']);
});

test('built-ins are always served; saved records merge in by id and never hide the other examples', async (t) => {
  const { dir, url, post } = await setup(t);
  await fs.writeFile(path.join(dir, 'broken.json'), 'broken');
  const list = async (query = ''): Promise<{ specs: import('../shared/types.ts').SpecRecord[]; writable: boolean }> => (await fetch(url + query)).json();
  const fallback = await list();
  assert.equal(fallback.writable, true);
  assert.equal(fallback.specs.length, 5);
  assert.ok(fallback.specs.every((s) => s.provenance.kind === 'reference_fixture'));
  for (const [id, order, generatedAt] of [['card', 1, '2025'], ['other', 0, '2024'], ['newer', 1, '2026']]) {
    const res = await post({ ...record, id, order, provenance: { ...record.provenance, generatedAt } });
    assert.equal((await res.json()).persisted, 'disk');
    assert.equal(JSON.parse(await fs.readFile(path.join(dir, id + '.json'), 'utf8')).id, id);
  }
  // Three saved records, and all five built-ins are still there, each in its own slot.
  const merged = (await list()).specs;
  assert.deepEqual(merged.map((s) => s.id), ['other', 'payments', 'newer', 'card', 'iam', 'benefits', 'accounting', 'contract']);
  assert.deepEqual(merged.filter((s) => s.provenance.kind === 'reference_fixture' && BUILT_IN_IDS.includes(s.id)).map((s) => s.id), BUILT_IN_IDS);
  assert.equal((await list('?id=card')).specs.length, 1);
  assert.equal((await list('?id=iam')).specs.length, 1);
  // A record whose id matches a built-in replaces exactly that one, in the same position.
  const override = await post({ ...record, id: 'iam', title: 'Saved IAM', provenance: { kind: 'live_generated', model: 'unit-test' } });
  assert.equal((await override.json()).persisted, 'disk');
  const after = (await list()).specs;
  assert.equal(after.length, merged.length);
  assert.deepEqual(after.map((s) => s.id), merged.map((s) => s.id));
  assert.equal(present(after.find((s) => s.id === 'iam')).title, 'Saved IAM');
  assert.equal(present(after.find((s) => s.id === 'payments')).provenance.kind, 'reference_fixture');
  for (const id of ['../escape', '/absolute', 'a/b', 'card.json', '']) assert.equal((await post({ ...record, id })).status, 400);
  assert.equal((await fetch(url + '?id=..%2Fescape')).status, 400);
  assert.equal((await post({ ...record, ir: {} })).status, 400);
  assert.equal((await post({ ...record, ir: { ...ir, actions: ir.actions.map((a) => ({ ...a, guardExpr: 'false' })) } })).status, 400);
  assert.equal((await post({ ...record, title: 'x'.repeat(262145) })).status, 413);
});

test('read-only writes return a client-only record and clean up the temporary file', async (t) => {
  const fail = () => { throw Object.assign(new Error('read-only'), { code: 'EROFS' }); };
  const { dir, url, post } = await setup(t, { io: { ...fs, access: fail, link: fail, rename: fail } });
  assert.equal((await (await fetch(url)).json()).writable, false);
  const response = await post(record);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.persisted, 'client_only');
  assert.equal(data.spec.id, record.id);
  assert.deepEqual(await fs.readdir(dir), []);
});

test('generator writes real pipeline provenance and rejects a missing diagram', async (t) => {
  const { dir, store } = await setup(t);
  const prompt = { id: 'payments', domain: 'payments', order: 0, prompt: FORMALIZE_EXAMPLE.spec };
  const wire = structuredClone(FORMALIZE_EXAMPLE.ir);
  let diagramReply: unknown = exampleDiagram;
  const callModel = async (req: { schema?: unknown }) => ({
    json: req.schema === DIAGRAM_SCHEMA ? diagramReply : wire,
    model: 'unit-test',
    usage: { input: 10, output: 5 },
  });
  const spec = await generateShowcaseSpec(prompt, { callModel, store });
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, 'payments.json'), 'utf8')), spec);
  const p = spec.provenance;
  assert.equal(p.kind, 'live_generated');
  assert.equal(p.prompt, prompt.prompt);
  assert.equal(p.model, 'unit-test');
  assert.ok(p.generatedAt && p.passes && p.faithfulnessAudit && p.specTeeth);
  assert.deepEqual(p.usage, { input: 20, output: 10 });
  // Regenerating a showcase is the one deliberate overwrite, and it needs no HTTP opt-in.
  wire.title = 'Regenerated';
  const again = await generateShowcaseSpec(prompt, { callModel, store });
  assert.equal(again.ir.title, 'Regenerated');
  assert.equal(JSON.parse(await fs.readFile(path.join(dir, 'payments.json'), 'utf8')).ir.title, 'Regenerated');
  diagramReply = { entities: [], edges: [] };
  await assert.rejects(generateShowcaseSpec(prompt, { callModel, store }), /diagram/);
});

test('POST is refused before any validation unless the operator opted in', async (t) => {
  const { dir, store, url, post } = await setup(t, { remoteWrites: remoteWritesEnabled });
  const saved = process.env.CLAUDE_PROOF_WRITABLE_SPECS;
  t.after(() => { if (saved === undefined) delete process.env.CLAUDE_PROOF_WRITABLE_SPECS; else process.env.CLAUDE_PROOF_WRITABLE_SPECS = saved; });
  let saves = 0;
  const realSave = store.save;
  store.save = (...args) => { saves++; return realSave(...args); };

  for (const value of [undefined, '', '0', 'true', 'yes']) {
    if (value === undefined) delete process.env.CLAUDE_PROOF_WRITABLE_SPECS; else process.env.CLAUDE_PROOF_WRITABLE_SPECS = value;
    const listed = await (await fetch(url)).json();
    assert.equal(listed.writable, false, `writable must be false for ${JSON.stringify(value)}`);
    assert.equal(listed.specs.length, 5, 'reading the catalog stays public');
    const res = await post(record);
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.equal(body.error, 'specs_read_only');
    assert.equal(body.persisted, 'client_only');
  }
  // Refused before the body is parsed or checked: garbage, an invalid IR and an oversized body all get the same 403.
  assert.equal((await fetch(url, { method: 'POST', body: 'not json' })).status, 403);
  assert.equal((await post({ ...record, ir: {} })).status, 403);
  assert.equal((await post({ ...record, title: 'x'.repeat(262145) })).status, 403);
  assert.equal(saves, 0, 'no validation or model checking ran');
  assert.deepEqual(await fs.readdir(dir), []);

  process.env.CLAUDE_PROOF_WRITABLE_SPECS = '1';
  assert.equal((await (await fetch(url)).json()).writable, true);
  assert.equal((await post(record)).status, 200);
  assert.equal(saves, 1);
  assert.deepEqual(await fs.readdir(dir), ['card.json']);
});

test('an HTTP save is create-if-absent: a taken id answers 409 and the stored spec is untouched', async (t) => {
  const { dir, post } = await setup(t);
  assert.equal((await post({ ...record, title: 'First' })).status, 200);
  const before = await fs.readFile(path.join(dir, 'card.json'), 'utf8');
  const clash = await post({ ...record, title: 'Second writer' });
  assert.equal(clash.status, 409);
  assert.equal((await clash.json()).error, 'spec_exists');
  assert.equal(await fs.readFile(path.join(dir, 'card.json'), 'utf8'), before);
  assert.deepEqual(await fs.readdir(dir), ['card.json'], 'no temporary file is left behind');
  // Two writers racing for one id: exactly one wins.
  const race = await Promise.all([post({ ...record, id: 'raced', title: 'A' }), post({ ...record, id: 'raced', title: 'B' })]);
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 409]);
});

test('saves are rate limited per client before validation runs', async (t) => {
  const { store, post } = await setup(t, { limiter: createRateLimiter({ limit: 2, windowMs: 60_000 }) });
  let saves = 0;
  const realSave = store.save;
  store.save = (...args) => { saves++; return realSave(...args); };
  // Invalid submissions spend the budget too: the limiter sits in front of everything.
  assert.equal((await post({ ...record, ir: {} })).status, 400);
  const second = await post(record);
  assert.equal(second.status, 200);
  assert.equal(second.headers.get('x-ratelimit-remaining'), '0');
  const third = await post({ ...record, id: 'another' });
  assert.equal(third.status, 429);
  assert.ok(Number(third.headers.get('retry-after')) > 0);
  assert.equal((await third.json()).error, 'rate_limited');
  assert.equal(saves, 2, 'the refused request never reached validation or the model checker');
});

test('re-checking a submitted spec runs under a bounded state budget', async (t) => {
  // Four counters that may each climb to 40: about 135,000 states within 40 steps, more than a save may spend.
  const counters = ['a', 'b', 'c', 'd'];
  const big = normalizeIR({
    id: 'big', title: 'Three counters', domain: 'payments', depth: 40,
    sourceClauses: [{ id: 'c1', text: 'Each counter can go up.' }],
    vars: counters.map((name) => ({ name, type: 'int', min: 0, max: 40, init: 0, clauseId: 'c1' })),
    actions: counters.map((name) => ({ id: `inc_${name}`, label: `inc ${name}`, guardExpr: `${name} < 40`, effects: [{ var: name, expr: `${name} + 1` }], clauseId: 'c1' })),
    invariants: [{ id: 'bounded_sum', label: 'sum bounded', expr: 'a + b + c + d <= 160', clauseId: 'c1' }],
  });
  assert.ok(SAVE_BUDGET.maxTotalStates <= 100_000 && SAVE_BUDGET.maxStates <= SAVE_BUDGET.maxTotalStates && SAVE_BUDGET.probeBudget <= 16);
  const full = runGate(big);
  assert.ok(full.ok, JSON.stringify(full.diagnostics));
  assert.ok(present(full.result).statesExplored > SAVE_BUDGET.maxTotalStates, 'the fixture really is larger than the budget');
  const capped = runGate(big, SAVE_BUDGET);
  assert.ok(capped.ok, 'a capped check is not a rejection');
  assert.ok(present(capped.result).statesExplored <= SAVE_BUDGET.maxTotalStates, `explored ${present(capped.result).statesExplored}`);
  assert.ok(present(capped.result).truncated);

  // Dead, parameter-gated actions each trigger extra probe runs; those are budgeted too.
  const gated = fixture({
    ...structuredClone(big), id: 'gated',
    params: [{ name: 'on', label: 'on', type: 'bool', value: false, clauseId: 'c1' }],
    actions: [...big.actions, ...Array.from({ length: 12 }, (_, i) => ({ id: `gated_${i}`, label: `gated ${i}`, guardExpr: 'on && a < 40', effects: [{ var: 'a', expr: 'a + 1' }], clauseId: 'c1' }))],
  });
  const unbudgeted = checkVacuity(gated, { maxStates: 200, maxTotalStates: 200 }).issues.filter((i) => i.code === 'parameter_gated_action').length;
  const budgeted = checkVacuity(gated, { maxStates: 200, maxTotalStates: 200, probeBudget: 3 }).issues;
  assert.equal(unbudgeted, 12);
  assert.equal(budgeted.filter((i) => i.code === 'parameter_gated_action').length, 3, 'only three probe runs were spent');
  assert.equal(budgeted.filter((i) => i.code === 'dead_action').length, 9, 'the rest are reported, not probed');

  // A capped re-check is still a successful save.
  const { store } = await setup(t);
  const saved = await store.save({ id: 'big', title: big.title, domain: 'payments', provenance: { kind: 'live_generated' }, ir: big });
  assert.equal(saved.persisted, 'disk');
});

test('CLI refuses to generate without an API key', () => {
  const cli = fileURLToPath(new URL('../scripts/generate-showcase-specs.ts', import.meta.url));
  const run = spawnSync(process.execPath, [cli, '--only', 'iam'], { cwd: tmpdir(), env: { ...process.env, ANTHROPIC_API_KEY: '' }, encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /ANTHROPIC_API_KEY/);
});

test('committed data/specs showcase specs all pass runGate with zero blocking errors', async () => {
  const dir = fileURLToPath(new URL('../data/specs', import.meta.url));
  const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.json')).sort();
  assert.ok(files.length >= 5, 'expected at least 5 showcase specs');
  for (const file of files) {
    const raw = JSON.parse(await fs.readFile(path.join(dir, file), 'utf8'));
    const g = runGate(raw.ir, { sourceText: raw.provenance?.prompt ?? '' });
    const errs = g.diagnostics.filter((d) => d.blocking);
    assert.equal(g.ok, true, file + ' failed runGate: ' + JSON.stringify(errs));
    assert.equal(errs.length, 0, file + ' had blocking errors: ' + JSON.stringify(errs));
  }
});
