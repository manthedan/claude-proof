import { present, checked } from './helpers.ts';
// Unit tests for the DOM-free parts of the front end: who is blamed for a
// violation, the words a verdict is given, the upload rules, and the handoff
// banner. The browser modules import `../shared/…` relative to public/, so the
// same remap as in state.test.ts applies.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('../shared/') && context.parentURL?.includes('/public/src/')) {
      return { url: pathToFileURL(path.join(ROOT, 'shared', specifier.slice('../shared/'.length))).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { S, activeResult, activeIR, loadSpec, loadIRJson } = await import('../public/src/state.ts');
const { blame, blameStep } = await import('../public/src/blame.ts');
const { verdictWord, previewContext, auditSummary } = await import('../public/src/words.ts');
const { readSpecFile } = await import('../public/src/upload.ts');
const { nextStep } = await import('../public/src/overlays.ts');
const { problemLines } = await import('../public/src/problems.ts');
const { formalizeGapSummary, phaseText } = await import('../public/src/view-compose.ts');
const { statusOf, specFromHash, hashForSpec, shortName, listSpecs, isListed } = await import('../public/src/shell.ts');
const { passLabel } = await import('../public/src/view-audit.ts');
const { getPreset } = await import('../shared/presets/index.ts');
const { normalizeIR, renderClause, hasTrailingUnit } = await import('../shared/ir.ts');
const { tallyOpenProblems } = await import('../shared/codegen.ts');

beforeEach(() => { S.custom = []; loadSpec('iam'); });

const names = (set: Iterable<string>) => [...set].sort();
const step = (state: Record<string, import('../shared/types.ts').Value>, actionId: string | null = null) => ({ state, actionId, violated: [] });

// --- blame -----------------------------------------------------------------------------

test('IAM: the contractor\'s expiry is the trigger, the agent still being active is the offence', () => {
  const inv = present(activeResult().invariants.find((v) => v.id === 'expiry_ends_downstream'));
  assert.ok(inv.counterexample, 'the preset violates it');
  const steps = inv.counterexample.steps;
  const last = present(steps.at(-1));
  const prev = present(steps.at(-2)).state;
  assert.equal(prev.contractor, 'active');
  assert.equal(last.state.contractor, 'expired');
  assert.equal(last.state.agent, 'active');
  const b = blame(present(activeIR().invariants.find((v) => v.id === inv.id)), last, prev, inv.counterexample.assign);
  assert.deepEqual(names(b.offending), ['agent'], 'only the agent is marked as the violation');
  assert.ok(b.through.has('contractor') && b.through.has('agent'), 'the contractor is still part of how it fails');
  assert.ok(!b.offending.has('contractor'));
  // The whole step agrees with the single guarantee.
  assert.deepEqual(names(blameStep({ ...last, violated: [inv.id] }, prev, inv.counterexample.assign).offending), ['agent']);
});

test('symmetric conditions keep both operands as offending; only a real implication has a trigger', () => {
  const vars: import('../shared/types.ts').VarDef[] = [
    { name: 'locked', label: 'locked', type: 'bool', init: false }, { name: 'paid', label: 'paid', type: 'bool', init: false },
    { name: 'status', label: 'status', type: 'enum', values: ['open', 'terminated'], init: 'open' }, { name: 'fm_active', label: 'fm_active', type: 'bool', init: false },
    { name: 'fee', label: 'fee', type: 'int', min: 0, max: 5, init: 0 }, { name: 'a', label: 'a', type: 'int', min: -5, max: 5, init: 0 }, { name: 'b', label: 'b', type: 'int', min: -5, max: 5, init: 0 },
  ];
  S.ir = { ...activeIR(), vars, params: [], assumptions: [] };
  const state = { locked: false, paid: false, status: 'terminated', fm_active: true, fee: 3, a: -1, b: -2 };
  const at = (expr: string, s = state) => blame({ expr }, step(s), null, {});
  const both = (expr: string, expected: string[], s = state) => {
    const r = at(expr, s);
    assert.deepEqual(names(r.offending), expected, expr);
    assert.deepEqual(names(r.through), expected, expr);
  };

  // `a || b`: no side is the occasion. Before, only the right-hand operand was blamed.
  both('locked || paid', ['locked', 'paid']);
  both('paid || locked', ['locked', 'paid']);
  both('a >= 0 || b >= 0', ['a', 'b']);
  both('fee == 0 || status == \'open\'', ['fee', 'status']);
  // "Never both": written as two negatives, or as one negated conjunction. Still symmetric.
  both('status != \'terminated\' || !fm_active', ['fm_active', 'status']);
  both('!(status == \'terminated\' && fm_active)', ['fm_active', 'status']);
  both('!(locked && paid)', ['locked', 'paid'], { ...state, locked: true, paid: true });
  // `a && b`: every part that failed offends, and a part that held does not.
  both('a >= 0 && b >= 0', ['a', 'b']);
  assert.deepEqual(names(at('a >= 0 && b >= 0', { ...state, b: 2 }).offending), ['a']);

  // An implication keeps trigger and offender apart, whichever side it is written on.
  const implied = (expr: string, trigger: string | string[], offender: string) => {
    const r = at(expr);
    assert.deepEqual(names(r.offending), [offender], expr);
    assert.deepEqual(names(r.through), [offender, ...[trigger].flat()].sort(), expr);
  };
  implied('status != \'terminated\' || fee == 0', 'status', 'fee');
  implied('fee == 0 || status != \'terminated\'', 'status', 'fee');
  implied('!fm_active || a >= 0', 'fm_active', 'a');
  implied('a >= 0 || !fm_active', 'fm_active', 'a');
  implied('!(fm_active && !(fee == 0))', 'fm_active', 'fee');
  implied('!(status == \'terminated\' && fm_active) || a >= 0', ['fm_active', 'status'], 'a');
});

// --- words -----------------------------------------------------------------------------

test('bounded is its own word and never reads as ambiguous or proven', () => {
  assert.equal(verdictWord('bounded'), 'bounded');
  assert.equal(verdictWord('broken'), 'broken');
  assert.equal(verdictWord('ambiguous'), 'open question');
  assert.equal(verdictWord('proven'), 'proven');
});

test('an ambiguity preview names the other open questions it holds fixed', () => {
  const assumptions = [{ id: 'stacking', label: 'Promo stacking allowed?' }, { id: 'grace', label: 'Grace period' }, { id: 'x', label: '' }];
  assert.equal(previewContext({}, assumptions), null);
  assert.equal(previewContext(undefined, assumptions), null);
  const one = present(previewContext({ stacking: false }, assumptions));
  assert.equal(one.text, 'with Promo stacking allowed = No');
  assert.match(one.title, /locks only this question; the other stays open/);
  const many = present(previewContext({ stacking: false, grace: true, x: true }, assumptions));
  assert.equal(many.text, 'with Promo stacking allowed = No, Grace period = Yes +1 more');
  assert.match(many.title, /x = Yes/);
});

test('an audit with open findings is summarised as a warning, a clean one is not', () => {
  assert.equal(auditSummary(null).warning, null);
  const clean = auditSummary({ ran: true, candidates: 2, unresolved: [], unresolvedCount: 0 });
  assert.equal(clean.warning, null);
  assert.equal(clean.status, 'reviewed 2 candidates');
  const open = auditSummary({ ran: true, candidates: 3, unresolvedCount: 2, truncated: true, unresolved: [
    { reason: 'unverified_quote', guard: 'x > 0', actionId: 'pay' },
    { reason: 'conversion_rejected', detail: 'gate_failed', guard: 'y', actionId: 'ship' },
  ] });
  assert.equal(open.unresolved, 2);
  assert.equal(open.warning, 'audit: 2 unresolved, probe cut short');
  assert.match(open.details[0], /guard "x > 0" on pay: supporting quote is not in the spec/);
  assert.match(open.details[1], /could not be added to the model \(gate_failed\)/);
  // Records written before `unresolved` existed still count what they recorded.
  const legacy = auditSummary({ ran: true, candidates: 2, unverifiedQuotes: [{ guard: 'g' }], rejected: [{ guard: 'h', reason: 'gate_failed' }] });
  assert.equal(legacy.unresolved, 2);
  assert.equal(legacy.warning, 'audit: 2 unresolved');
  assert.equal(auditSummary({ skipped: 'audit_call_failed', candidates: 1 }).warning, 'audit: failed');
});

// --- upload ----------------------------------------------------------------------------

test('an uploaded spec must be clean, non-blank UTF-8 text', async () => {
  const file = (name: string, parts: BlobPart[]) => new File(parts, name);
  assert.equal(await readSpecFile(file('rules.md', ['Refunds never exceed the charge — ever. ✓']), 100), 'Refunds never exceed the charge — ever. ✓');
  assert.equal(await readSpecFile(file('RULES.TXT', [new Uint8Array([0xEF, 0xBB, 0xBF]), 'A rule.']), 100), 'A rule.', 'a UTF-8 byte-order mark is not content');

  await assert.rejects(readSpecFile(file('rules.pdf', ['A rule.']), 100), /Choose a \.md or \.txt file/);
  // Latin-1 "é" (0xE9) and a UTF-16 file are not UTF-8: refused, never loaded with replacement characters.
  await assert.rejects(readSpecFile(file('latin1.txt', [new Uint8Array([0x52, 0xE9, 0x66, 0x75, 0x6E, 0x64])]), 100), /latin1\.txt is not UTF-8 text/);
  await assert.rejects(readSpecFile(file('utf16.txt', [new Uint8Array([0xFF, 0xFE, 0x41, 0x00, 0x42, 0x00])]), 100), /not UTF-8 text/);
  await assert.rejects(readSpecFile(file('cut.md', [new Uint8Array([0x41, 0xE2, 0x82])]), 100), /not UTF-8 text/, 'a truncated multi-byte sequence');
  await assert.rejects(readSpecFile(file('binary.txt', ['A rule.\0\0more']), 100), /binary\.txt contains binary data/);
  for (const blank of ['', '   \n\t \r\n', '﻿']) await assert.rejects(readSpecFile(file('blank.md', [blank]), 100), /blank\.md is empty/);
  await assert.rejects(readSpecFile(file('long.md', ['x'.repeat(101)]), 100), /at most 100 characters/);
  await assert.rejects(readSpecFile(file('huge.md', ['x'.repeat(401)]), 100), /at most 100 characters/);
});

// --- handoff banner --------------------------------------------------------------------

test('every screen words one open-problem tally the same way, with untested guarantees kept out of the count', () => {
  const tally = (over: object) => ({ broken: 0, ambiguous: 0, unproven: 0, vacuous: 0, caveats: 0, total: 0, untested: 0, ...over });
  assert.deepEqual(problemLines(tally({ broken: 2, ambiguous: 1, total: 3 })), { open: '3 open problems: 2 guarantees can be broken, 1 guarantee depends on an open question.', untested: '' });
  assert.deepEqual(problemLines(tally({ ambiguous: 2, caveats: 1, total: 3, untested: 4 })),
    { open: '3 open problems: 2 guarantees depend on an open question, 1 audit finding is unresolved.', untested: '4 guarantees were not stress-tested (not blocking).' });
  assert.deepEqual(problemLines(tally({ vacuous: 3, total: 3 })), { open: '3 open problems: 3 guarantees hold only because nothing tests them.', untested: '' });
  assert.deepEqual(problemLines(tally({ untested: 1 })), { open: '', untested: '1 guarantee was not stress-tested.' });
  assert.match(nextStep({ depth: 5, counts: {} }, tally({ vacuous: 1, total: 1 })), /so every guarantee is actually exercised/);
  assert.match(nextStep({ depth: 5, counts: {} }, tally({ caveats: 1, total: 1 })), /Review the audit findings/);
  assert.match(nextStep({ depth: 5, counts: { bounded: 2 } }), /Checked to 5 steps only, not proven/);
  assert.equal(nextStep({ depth: 5, counts: { bounded: 2, broken: 1 } }), 'Fix the spec before handing off.');
});

test('a depth-bounded model is summarised as bounded, not as "0 guarantees ambiguous"', () => {
  const ir = normalizeIR({
    id: 'counter', title: 'Counter', depth: 5,
    sourceClauses: [{ id: 'c1', text: 'The counter goes up one at a time and stays in range.' }],
    vars: [{ name: 'n', type: 'int', min: 0, max: 40, init: 0, clauseId: 'c1' }],
    actions: [{ id: 'inc', label: 'increment', guardExpr: 'n < 40', effects: [{ var: 'n', expr: 'n + 1' }], clauseId: 'c1' }],
    invariants: [{ id: 'in_range', name: 'In range', expr: 'n <= 40', clauseId: 'c1' }],
  });
  const result = checked(ir);
  assert.equal(result.invariants[0].status, 'bounded');
  assert.equal(result.counts.bounded, 1);
  assert.equal(result.counts.ambiguous ?? 0, 0);
  loadIRJson(JSON.stringify(ir));
  assert.equal(activeResult().verdict, 'bounded');
  assert.equal(problemLines(tallyOpenProblems(activeIR(), activeResult())).open, '1 open problem: 1 guarantee is not fully checked.');
  assert.ok(getPreset('iam'));
});

test('formalizeGapSummary groups blocking errors and warnings by plain-English category', () => {
  assert.equal(formalizeGapSummary([]), null);
  assert.equal(formalizeGapSummary(null), null);

  const mixed = present(formalizeGapSummary([
    { code: 'unknown_identifier', path: 'invariants[0].expr', message: 'unknown x', blocking: true },
    { code: 'parse', path: 'actions[0].guardExpr', message: 'bad syntax', blocking: true },
    { code: 'dead_model', path: '', message: 'single state', blocking: true },
    { code: 'unaccounted_clause', path: 'sourceClauses.c3', message: 'not modeled', blocking: false },
  ]));
  assert.equal(mixed.blocking, 3);
  assert.equal(mixed.warnings, 1);
  assert.equal(mixed.text, 'Blocked by expression or type errors (2) and vacuity or reachability issues (1); also noted unmodeled or missing rules (1).');

  const warningsOnly = present(formalizeGapSummary([
    { code: 'dropped_sentence', path: 'sourceClauses', message: 'missing', blocking: false },
    { code: 'state_limit', path: 'vars', message: 'too big', blocking: false },
  ]));
  assert.equal(warningsOnly.blocking, 0);
  assert.equal(warningsOnly.text, 'Could not complete cleanly: unmodeled or missing rules (1) and state-space or range limits (1).');

  const missingReq = present(formalizeGapSummary([
    { code: 'missing_requirement_invariant', path: 'invariants', message: 'missing req', blocking: true },
  ]));
  assert.equal(missingReq.blocking, 1);
  assert.equal(missingReq.text, 'Blocked by unmodeled or missing rules (1).');
});

test('Audit passLabel maps every repairLog pass kind cleanly without mislabeling faithfulness or roundtrip_repair', () => {
  assert.equal(passLabel('formalize'), 'First draft');
  assert.equal(passLabel('repair'), 'Repair pass');
  assert.equal(passLabel('roundtrip_repair'), 'Round-trip revision');
  assert.equal(passLabel('faithfulness'), 'Faithfulness check');
  assert.equal(passLabel('skipped'), 'Skipped');
  assert.equal(passLabel('unknown_kind'), 'Skipped');
});

test('hasTrailingUnit drops a unit the prose already names in another form (singular, one adjective away, or "times")', () => {
  for (const [unit, next] of [['tokens', ' service token that can read'], ['retries', ' times using its token'], ['samples', ' repeat samples'], ['visits', ' covered visits per member'], ['entries', ' ledger entry'], ['days', ' calendar days.']]) {
    assert.equal(hasTrailingUnit(unit, next), true, `${unit} |${next}`);
  }
  for (const [unit, next] of [['days', ' of the delivery day'], ['days', ' per day'], ['days', ' after the first missed day'], ['days', ', and days'], ['days', ' timesheet'], ['hours', ' to respond within hours'], ['days', ' days/year']]) {
    assert.equal(hasTrailingUnit(unit, next), false, `${unit} |${next}`);
  }
  const ir = { params: [{ name: 'max_tokens', value: 1, unit: 'tokens' }, { name: 'max_retries', value: 3, unit: 'retries' }, { name: 'min_repeats', value: 3, unit: 'samples' }] };
  assert.equal(renderClause(ir, 'may mint up to {max_tokens} service token.'), 'may mint up to 1 service token.');
  assert.equal(renderClause(ir, 'retries failed reads up to {max_retries} times.'), 'retries failed reads up to 3 times.');
  assert.equal(renderClause(ir, 'fewer than {min_repeats} repeat samples; at most {max_retries}.'), 'fewer than 3 repeat samples; at most 3 retries.');
});

test('hasTrailingUnit & renderClause deduplicate trailing parameter unit words (fixing "2 times times")', () => {
  assert.equal(hasTrailingUnit('times', ' times.'), true);
  assert.equal(hasTrailingUnit('visits', ' visits per member'), true);
  assert.equal(hasTrailingUnit('days', '.'), false);
  assert.equal(hasTrailingUnit('$', ' dollars'), false);
  const ir = {
    params: [
      { name: 'max_notices', value: 2, unit: 'times' },
      { name: 'cure_days', value: 3, unit: 'days' },
      { name: 'price', value: 100, unit: '$' },
    ],
  };
  assert.equal(renderClause(ir, 'Deliver up to {max_notices} times.'), 'Deliver up to 2 times.');
  assert.equal(renderClause(ir, 'Cure within {cure_days}.'), 'Cure within 3 days.');
  assert.equal(renderClause(ir, 'Order costs {price}.'), 'Order costs $100.');
});

test('status dots: red for broken or disagreeing, amber for undecided or partly checked, green only when every guarantee holds', () => {
  const broken = checked(getPreset('payments'));
  assert.deepEqual(statusOf(broken), { tone: 'bad', label: `${broken.counts.broken} broken` });
  assert.deepEqual(statusOf(null), { tone: 'none', label: 'Not checked yet' });
  assert.deepEqual(statusOf({ ok: false, errors: [] } as never), { tone: 'bad', label: 'Needs attention' });
  assert.deepEqual(statusOf(broken, 'ambiguous'), { tone: 'warn', label: 'Open question' });
  assert.deepEqual(statusOf(broken, 'bounded'), { tone: 'warn', label: 'Partly checked' });
  assert.deepEqual(statusOf(broken, 'incomplete'), { tone: 'warn', label: 'Partly checked' });
  assert.deepEqual(statusOf(broken, 'disagreement'), { tone: 'bad', label: 'Checks disagree' });
  assert.deepEqual(statusOf(broken, 'proven'), { tone: 'ok', label: 'All hold' });
  // A bounded result is never shown as green on its own.
  const bounded = { ...broken, verdict: 'bounded', exhaustive: false, counts: { ...broken.counts, broken: 0, ambiguous: 0, bounded: 1 }, invariants: broken.invariants.slice(0, 1).map((v) => ({ ...v, status: 'bounded' })) };
  assert.equal(statusOf(bounded as never).tone, 'warn');
});

test('deep links and drafting phases: #spec=<id> round-trips, and each streamed phase has a plain label', () => {
  assert.equal(hashForSpec('payments'), '#spec=payments');
  assert.equal(hashForSpec(null), '');
  assert.equal(specFromHash('#spec=payments'), 'payments');
  assert.equal(specFromHash(hashForSpec('custom_a b')), 'custom_a b');
  for (const bad of ['', '#', '#spec=', '#other=1', '#spec=%E0%A4%A', 'spec=payments']) assert.equal(specFromHash(bad), null, bad);
  assert.deepEqual(['formalize', 'abstain', 'faithfulness_probe', 'faithfulness_audit'].map((p) => phaseText(p)),
    ['Compiling rules', 'Checking coverage', 'Testing unstated assumptions', 'Auditing translation']);
  assert.equal(phaseText('repair', 2), 'Refining rules (pass 2)');
  assert.equal(phaseText('something_new'), 'Checking rules');
});

test('sidebar listing: real-world and example groups, short names with acronyms, secondary examples listed only while open', () => {
  assert.deepEqual([['medicaid', 'T'], ['aws-iam', 'T'], ['epa-water', 'T'], ['iam', 'T'], [undefined, 'Full title'], ['a-b-c', 'Full title']].map(([d, t]) => shortName(d, t!)),
    ['Medicaid', 'AWS IAM', 'EPA Water', 'IAM', 'Full title', 'Full title']);
  const rec = (id: string, domain = id) => ({ id, title: `${id} title`, domain, ir: getPreset('iam') });
  const catalog = [rec('medicaid-ex-parte', 'medicaid'), rec('payments'), rec('aws-iam'), rec('iam'), rec('accounting'), rec('contract'), rec('custom_saved')];
  const listed = listSpecs([rec('custom_mine')], catalog);
  assert.deepEqual(listed.map((sp) => [sp.id, sp.origin, sp.group]), [
    ['custom_mine', 'custom', null], ['medicaid-ex-parte', 'preset', 'real'], ['payments', 'preset', 'example'], ['aws-iam', 'preset', 'real'],
    ['iam', 'preset', 'example'], ['custom_saved', 'saved', null],
  ]);
  assert.deepEqual(listSpecs([], catalog, 'contract').filter((sp) => sp.group === 'example').map((sp) => sp.id), ['payments', 'iam', 'contract']);
  assert.ok(isListed('payments') && !isListed('accounting') && isListed('accounting', 'accounting'));
});

test('MCP bridge sends exact decisions, contract digest and a teardown response', async t => {
  const { connectWorkbench, hostZ3 } = await import('../public/src/mcp-app-bridge.ts');
  const messages: Record<string, any>[] = [];
  const events = new EventTarget();
  const parent = { postMessage(message: Record<string, any>) { messages.push(message); } };
  const deliver = (data: object) => events.dispatchEvent(Object.assign(new Event('message'), {
    source: parent, origin: 'https://claude.ai', data: { jsonrpc: '2.0', ...data },
  }));
  Object.assign(globalThis, {
    window: Object.assign(events, { parent }), document: { documentElement: { dataset: {} }, body: {} },
    ResizeObserver: class { observe() {} disconnect() {} },
  });
  t.after(() => { for (const key of ['window', 'document', 'ResizeObserver']) Reflect.deleteProperty(globalThis, key); });
  const ir = getPreset('payments');
  ir.params[0].id = 'host_parameter_id';
  ir.assumptions[0].defaultState = 'yes';
  ir.assumptions[0].yesLabel = 'Refund cash.';
  let changed = () => {};
  const { useHostTransport, setHostAvailability, getStatus } = await import('../public/src/api.ts');
  useHostTransport(hostZ3);
  assert.equal((await getStatus()).z3Available, false);
  const connected = connectWorkbench(() => {}, fn => { changed = fn; return () => { changed = () => {}; }; }, () => ({ ir, verdict: 'ambiguous', id: ir.id }), () => 'a'.repeat(64), setHostAvailability);
  deliver({ id: messages[0].id, result: {} });
  await connected;
  deliver({ method: 'ui/notifications/tool-result', params: { structuredContent: { z3Available: true } } });
  assert.equal((await getStatus()).z3Available, true);
  const failed = hostZ3({});
  deliver({ id: messages.at(-1)!.id, result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ message: 'Z3 queue full' }) }] } });
  assert.match((await failed).message!, /Z3 queue full/);
  changed();
  await new Promise(resolve => setTimeout(resolve, 200));
  const ctx = messages.find(m => m.method === 'ui/update-model-context')!;
  assert.deepEqual(ctx.params.structuredContent, {
    assumptions: Object.fromEntries(ir.assumptions.map(a => [a.id, a.defaultState])),
    params: Object.fromEntries(ir.params.map(p => [p.id, p.value])), contractDigest: 'a'.repeat(64),
  });
  assert.doesNotMatch(ctx.params.content[0].text, /\.\./);
  deliver({ id: ctx.id, result: {} });
  deliver({ id: 'teardown', method: 'ui/resource-teardown' });
  assert.deepEqual(messages.at(-1), { jsonrpc: '2.0', id: 'teardown', result: {} });
});
