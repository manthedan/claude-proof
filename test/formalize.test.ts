import { present, fixture } from './helpers.ts';
import { callClaude, setClaudeTransport, type ClaudeRequest, type ClaudeReply } from '../server/lib/claude.ts';
import { checked } from './helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  formalizePipeline,
  groupSensitiveGuardCandidates,
  applyGuardFaithfulnessJudgements,
  verifySupportingQuote,
  type FormalizeProgressEvent,
} from '../server/lib/formalize.ts';
import {
  FORMALIZE_EXAMPLE,
  FORMALIZE_SYSTEM,
  DIAGRAM_SYSTEM,
  GUARD_FAITHFULNESS_SYSTEM,
  GUARD_FAITHFULNESS_SCHEMA,
  BACKTRANSLATE_SYSTEM,
  BACKTRANSLATE_SCHEMA,
  ROUNDTRIP_DIFF_SYSTEM,
  ROUNDTRIP_DIFF_SCHEMA,
  backtranslateUser,
} from '../server/lib/prompts.ts';
import { generateShowcaseSpec } from '../scripts/generate-showcase-specs.ts';
import { createSpecStore } from '../server/lib/spec-store.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WIRE_SCHEMA, DIAGRAM_SCHEMA, normalizeIR, IDENT_RE, MAX_ID_LEN } from '../shared/ir.ts';
import { findDistinguishingQuestion, findSensitiveGuards } from '../shared/solver.ts';

const good = () => JSON.parse(JSON.stringify(FORMALIZE_EXAMPLE.ir));
const spec = FORMALIZE_EXAMPLE.spec;

/** A scripted model: returns the queued replies in order and records the prompts. */
function scripted(replies: unknown[]) {
  const calls: ClaudeRequest[] = [];
  const callModel = async (req: ClaudeRequest) => {
    calls.push(req);
    const next = replies[Math.min(calls.length - 1, replies.length - 1)];
    return { json: typeof next === 'function' ? next() : next, model: 'scripted', usage: { input: 100, output: 50 }, ms: 5 };
  };
  return { callModel, calls };
}

const exampleDiagram = () => ({
  entities: [
    { id: 'card', label: 'Gift card', vars: ['balance'] },
    { id: 'merchant', label: 'Merchant', vars: ['purchases', 'refunds'] },
  ],
  edges: [
    { action: 'purchase', from: 'card', to: 'merchant', label: 'spend' },
    { action: 'refund', from: 'merchant', to: 'card', label: 'refund' },
  ],
});

test('a clean first answer is accepted without any repair pass and skips diagram when includeDiagram is false', async () => {
  const { callModel, calls } = scripted([good()]);
  const out = await formalizePipeline({ spec, callModel, includeDiagram: false });
  assert.equal(out.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(out.passes, 1);
  assert.equal(calls[0].system, FORMALIZE_SYSTEM);
  assert.equal(calls[0].schema, WIRE_SCHEMA, 'structured output is requested with the wire schema');
  assert.ok(calls[0].user.includes(spec));
  assert.deepEqual(out.repairLog.map((p) => [p.pass, p.kind, p.ok, p.clean]), [[0, 'formalize', true, true]]);
  assert.equal(out.ir.vars[0].init, 50, 'wire strings are coerced to typed values');
  assert.equal(out.ir.params[0].value, 20);
  assert.match(out.ir.id, /^custom_/);
  assert.equal(out.ir.diagram, null);
  assert.equal(checked(out.ir).invariants[0].status, 'ambiguous');
  assert.deepEqual(out.unsupportedClauses.map((u) => u.clauseId), ['c5']);
  assert.deepEqual(out.usage, { input: 100, output: 50 });
});

test('includeDiagram invokes the post-gate DIAGRAM_SCHEMA step, merges usage, and degrades gracefully on failure', async () => {
  const { callModel, calls } = scripted([good(), exampleDiagram()]);
  const out = await formalizePipeline({ spec, callModel, includeDiagram: true });
  assert.equal(out.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].schema, WIRE_SCHEMA);
  assert.equal(calls[1].system, DIAGRAM_SYSTEM);
  assert.equal(calls[1].schema, DIAGRAM_SCHEMA);
  assert.equal(calls[1].maxTokens, 2048);
  assert.deepEqual(out.usage, { input: 200, output: 100 }, 'diagram usage is merged into total usage');
  const diagram = present(out.ir.diagram);
  assert.deepEqual(diagram.entities.map((e) => e.id), ['card', 'merchant']);
  assert.deepEqual(diagram.edges.map((e) => e.actionId), ['purchase', 'refund']);
  for (const a of out.ir.actions) {
    assert.ok(diagram.edges.some((e) => e.actionId === a.id), `diagram covers action ${a.id}`);
  }

  // Best-effort: if the diagram call throws, formalization still succeeds with the verified IR.
  let n = 0;
  const degraded = await formalizePipeline({
    spec,
    includeDiagram: true,
    callModel: async () => {
      n++;
      if (n === 1) return { json: good(), model: 'm', usage: { input: 10, output: 5 }, ms: 1 };
      throw new Error('diagram timeout');
    },
  });
  assert.equal(degraded.ok, true);
  assert.equal(degraded.ir.diagram, null);
  assert.deepEqual(degraded.usage, { input: 10, output: 5 });
});

test('validation errors are fed back verbatim and the repaired answer is accepted', async () => {
  const bad = good();
  bad.actions[0].guardExpr = 'balance >= cost && purchases < 3';
  bad.invariants[0].expr = 'balance <= ';
  const { callModel, calls } = scripted([bad, good()]);
  const out = await formalizePipeline({ spec, callModel, includeDiagram: false });
  assert.equal(out.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(out.acceptedPass, 1);
  assert.deepEqual(out.repairLog.map((p) => [p.kind, p.ok, p.blocking]), [['formalize', false, 2], ['repair', true, 0]]);
  const repairPrompt = calls[1].user;
  assert.match(repairPrompt, /<previous_attempt>/);
  assert.match(repairPrompt, /\[unknown_identifier\] actions\[0\]\.guardExpr: unknown identifier "cost"/);
  assert.match(repairPrompt, /\[parse\] invariants\[0\]\.expr/);
  assert.ok(repairPrompt.includes(JSON.stringify(bad)), 'the exact previous attempt is shown');
  assert.ok(repairPrompt.includes(spec), 'each repair is a fresh single turn that restates the spec');
  assert.equal(calls[1].system, FORMALIZE_SYSTEM);
});

test('vacuity findings from the model checker trigger a repair too', async () => {
  const vacuous = good();
  vacuous.actions.push({ id: 'expire', label: 'Card expires', clauseId: 'c5', guardExpr: 'balance > 1000', effects: [{ var: 'balance', expr: '0' }], description: '' });
  vacuous.unsupportedClauses = [];
  const { callModel, calls } = scripted([vacuous, good()]);
  const out = await formalizePipeline({ spec, callModel, includeDiagram: false });
  assert.equal(calls.length, 2);
  assert.equal(out.repairLog[0].ok, true, 'usable, but not clean');
  assert.equal(out.repairLog[0].clean, false);
  assert.match(calls[1].user, /\[dead_action\] action:expire/);
  assert.equal(out.acceptedPass, 1);
});

test('at most two repair passes; a still-invalid model is refused, not loaded', async () => {
  const bad = good();
  bad.invariants[0].expr = 'ghost > 1';
  const { callModel, calls } = scripted([bad]);
  const out = await formalizePipeline({ spec, callModel });
  assert.equal(calls.length, 3, '1 attempt + 2 repairs');
  assert.equal(out.ok, false);
  assert.equal(out.error, 'formalization_failed');
  assert.equal(out.ir, undefined);
  assert.equal(out.repairLog.length, 3);
  assert.ok(out.diagnostics.some((d) => d.code === 'unknown_identifier' && d.blocking));
  assert.deepEqual(out.usage, { input: 300, output: 150 });
});

test('the best attempt wins when a repair makes things worse', async () => {
  const warned = good();
  warned.invariants.push({ id: 'const', name: 'Const', kind: 'state', english: 'x', clauseId: 'c4', expr: 'price <= cap' });
  const broken = good();
  broken.invariants[0].expr = 'ghost > 1';
  const { callModel, calls } = scripted([warned, broken, broken]);
  const out = await formalizePipeline({ spec, callModel, includeDiagram: false });
  assert.equal(calls.length, 3);
  assert.equal(out.ok, true);
  assert.equal(out.acceptedPass, 0);
  assert.deepEqual(out.diagnostics.map((d) => d.code), ['trivial_invariant'], 'remaining warnings are reported to the user');
});

test('a rule the model keeps dropping ends up as an explicit abstention', async () => {
  const dropper = good();
  dropper.sourceClauses = dropper.sourceClauses.filter((c: { id: string }) => c.id !== 'c5');
  dropper.unsupportedClauses = [];
  const { callModel, calls } = scripted([dropper]);
  const out = await formalizePipeline({ spec, callModel, includeDiagram: false });
  assert.equal(calls.length, 3);
  assert.match(calls[1].user, /\[dropped_sentence\]/);
  assert.equal(out.ok, true);
  assert.deepEqual(out.abstained, ['c5'], 'the dropped sentence comes back as a clause of its own');
  const u = present(out.unsupportedClauses.at(-1));
  assert.equal(u.text, 'Cards expire after 12 months without activity.');
  assert.match(u.reason, /not carried into the formal model/);
});

test('maxRepairs and the time budget bound the loop', async () => {
  const bad = good();
  bad.invariants[0].expr = 'ghost > 1';
  const one = scripted([bad]);
  await formalizePipeline({ spec, callModel: one.callModel, maxRepairs: 0 });
  assert.equal(one.calls.length, 1);

  let t = 0;
  const slow = scripted([bad]);
  const out = await formalizePipeline({ spec, callModel: async (r) => { t += 200_000; return slow.callModel(r); }, budgetMs: 150_000, now: () => t });
  assert.equal(slow.calls.length, 1);
  assert.equal(present(out.repairLog.at(-1)).kind, 'skipped');
});

test('garbage from the model cannot crash the pipeline', async () => {
  for (const junk of [null, [], 'nope', { vars: 'x', actions: [{ effects: 3 }] }, { title: { a: 1 } }]) {
    const out = await formalizePipeline({ spec, callModel: scripted([junk]).callModel, maxRepairs: 0 });
    assert.equal(out.ok, false);
    assert.ok(out.diagnostics.length > 0);
  }
});

test('model errors propagate to the caller', async () => {
  await assert.rejects(formalizePipeline({ spec, callModel: async () => { throw new Error('upstream down'); } }), /upstream down/);
});

test('optional repair pass error preserves an already-valid best model and passes remaining budget timeout', async () => {
  const warned = good();
  warned.invariants.push({ id: 'const', name: 'Const', kind: 'state', english: 'x', clauseId: 'c4', expr: 'price <= cap' });
  const timeouts: (number | undefined)[] = [];
  let t = 0;
  let calls = 0;
  const out = await formalizePipeline({
    spec,
    includeDiagram: false,
    budgetMs: 60_000,
    callTimeoutMs: 40_000,
    now: () => t,
    callModel: async (req: ClaudeRequest) => {
      timeouts.push(req.timeoutMs);
      calls++;
      if (calls === 1) {
        t += 50_000;
        return { json: warned, model: 'm', usage: { input: 10, output: 5 }, ms: 1 };
      }
      throw new Error('transient upstream 503');
    },
  });
  assert.equal(out.ok, true, 'pass 0 was already valid so optional repair error preserves best');
  assert.equal(out.acceptedPass, 0);
  assert.deepEqual(timeouts, [40_000, 10_000], 'timeoutMs is capped to remaining budget');
  assert.equal(present(out.repairLog.at(-1)).kind, 'skipped');
  assert.match(present(out.repairLog.at(-1)).reason ?? '', /transient upstream 503/);
});

const orderingSpec = `An initial credit of $100 is posted on day 1.
On day 2 the initial credit is reversed.
A final invoice of $100 is posted on day 2.
Total posted credits must never exceed $100.`;

const orderingWire = () => ({
  title: 'Ordering spec',
  domain: 'accounting',
  summary: 'Initial credit reversed and final invoice posted on day 2.',
  depth: 6,
  sourceClauses: [
    { id: 'c1', text: 'An initial credit of {amt} is posted on day 1.' },
    { id: 'c2', text: 'On day 2 the initial credit is reversed.' },
    { id: 'c3', text: 'A final invoice of {amt} is posted on day 2.' },
    { id: 'c4', text: 'Total posted credits must never exceed {amt}.' },
  ],
  unsupportedClauses: [],
  vars: [
    { name: 'reversed', type: 'bool', init: 'false', min: 0, max: 0, values: [], label: 'Initial credit reversed', clauseId: 'c2' },
    { name: 'invoiced', type: 'bool', init: 'false', min: 0, max: 0, values: [], label: 'Final invoice posted', clauseId: 'c3' },
    { name: 'total', type: 'int', init: '100', min: 0, max: 300, values: [], label: 'Total posted credits ($)', clauseId: 'c1' },
  ],
  params: [
    { name: 'amt', label: 'Amount', type: 'int', value: '100', min: 50, max: 200, step: 10, unit: '$', clauseId: 'c1' },
  ],
  assumptions: [],
  actions: [
    { id: 'reverse_credit', label: 'Reverse initial credit', clauseId: 'c2', guardExpr: '!reversed', effects: [{ var: 'reversed', expr: 'true' }, { var: 'total', expr: 'total - amt' }], description: 'Reverses the initial credit.' },
    { id: 'post_invoice', label: 'Post final invoice', clauseId: 'c3', guardExpr: '!invoiced && reversed', effects: [{ var: 'invoiced', expr: 'true' }, { var: 'total', expr: 'total + amt' }], description: 'Posts the final invoice.' },
  ],
  invariants: [
    { id: 'no_double', name: 'Total never exceeds amount', kind: 'state', english: 'Total posted credits never exceed the amount.', clauseId: 'c4', expr: 'total <= amt' },
  ],
});

test('faithfulness pass converts an unstated sensitive guard into an open assumption', async () => {
  const { callModel, calls } = scripted([
    orderingWire(),
    {
      judgements: [{
        candidate_id: 'g1',
        verdict: 'unstated_open',
        supporting_quote: '',
        assumption_id: 'invoice_waits_for_reversal',
        clause_id: 'c3',
        label: 'Invoice waits for reversal',
        question: 'Must the initial credit be reversed before the final invoice is posted?',
        yes_label: 'The invoice may only be posted after the reversal.',
        no_label: 'The invoice may be posted before the reversal.',
        explanation: 'The spec lists both day-2 events without stating an ordering constraint between them.',
      }],
    },
  ]);
  const out = await formalizePipeline({ spec: orderingSpec, callModel, includeDiagram: false });
  assert.equal(out.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(out.passes, 2, 'passes honestly counts the faithfulness audit LLM call');
  assert.equal(calls[1].schema, GUARD_FAITHFULNESS_SCHEMA);
  assert.match(calls[1].user, /dropped_conjunct: reversed/);
  assert.equal(out.faithfulnessProbe.ran, true);
  assert.equal(out.faithfulnessProbe.converted.length, 1);
  // The audit was asked about two candidates and answered one: the other stays unresolved.
  assert.equal(out.faithfulnessProbe.candidates, 2);
  assert.equal(out.faithfulnessProbe.unresolvedCount, 1);
  assert.deepEqual(out.faithfulnessProbe.unresolved.map((u) => [u.candidateId, u.reason]), [['g2', 'missing_judgement']]);
  assert.equal(present(out.repairLog.at(-1)).unresolved, 1);
  assert.equal(out.ir.assumptions.length, 1);
  assert.equal(out.ir.assumptions[0].id, 'invoice_waits_for_reversal');
  assert.equal(out.ir.assumptions[0].defaultState, 'unknown');
  assert.ok(out.specTeeth && typeof out.specTeeth.checked === 'number');
  const res = checked(out.ir);
  assert.equal(res.verdict, 'ambiguous');
  const q = present(findDistinguishingQuestion(out.ir, {}, res));
  assert.equal(q.assumptionId, 'invoice_waits_for_reversal');
  assert.equal(q.breaksIf, 'no');
});

test('faithfulness pass leaves settled models untouched, verifies verbatim quotes, and surfaces physically_absurd defaults', async () => {
  const { callModel, calls } = scripted([
    orderingWire(),
    {
      judgements: [
        {
          candidate_id: 'g1',
          verdict: 'explicitly_mandated',
          supporting_quote: 'This fabricated quote is not in the spec at all.',
          assumption_id: '',
          clause_id: '',
          label: '',
          question: '',
          yes_label: '',
          no_label: '',
          explanation: 'Fabricated quote test.',
        },
        {
          candidate_id: 'g2',
          verdict: 'physically_absurd',
          supporting_quote: '',
          assumption_id: '',
          clause_id: '',
          label: '',
          question: '',
          yes_label: '',
          no_label: '',
          explanation: 'Posting the single final invoice twice is absurd.',
        },
      ],
    },
  ]);
  const out = await formalizePipeline({ spec: orderingSpec, callModel, includeDiagram: false });
  assert.equal(out.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(out.passes, 2);
  assert.equal(out.faithfulnessProbe.ran, true);
  assert.equal(out.faithfulnessProbe.converted.length, 0);
  assert.equal(out.faithfulnessProbe.unverifiedQuotes.length, 1, 'fabricated supporting_quote is flagged');
  assert.equal(out.faithfulnessProbe.statedDefaults.length, 1, 'physically_absurd is surfaced transparently');
  assert.equal(out.faithfulnessProbe.unresolvedCount, 1, 'a fabricated quote is an unresolved finding, not a clean review');
  assert.deepEqual(out.faithfulnessProbe.unresolved.map((u) => [u.candidateId, u.reason, u.detail]), [['g1', 'unverified_quote', out.faithfulnessProbe.unverifiedQuotes[0].reason]]);
  assert.equal(out.ir.assumptions.length, 0);
  assert.equal(checked(out.ir).verdict, 'proven');
});

test('verifySupportingQuote validates normalized verbatim substrings and rejects fabrications', () => {
  assert.equal(verifySupportingQuote(orderingSpec, 'final invoice of $100 is posted').ok, true);
  assert.equal(verifySupportingQuote(orderingSpec, 'too short').ok, false);
  assert.equal(verifySupportingQuote(orderingSpec, 'the invoice must wait for reversal').ok, false);
});

test('faithfulness pass converts an unstated atomic_fold into a split pending/commit pair with an exhaustive hinge', async () => {
  const foldSpec = `A breach notice starts a 2-day cure window.
Force majeure may begin or end at any time.
When the cure window expires without cure, the agreement terminates.
The agreement must never terminate while force majeure is active.`;
  const foldWire = {
    diagram: {
      entities: [
        { id: 'tenant', label: 'Tenant', vars: ['days'], row: 0, col: 0 },
        { id: 'world', label: 'World', vars: ['fm'], row: 0, col: 1 },
        { id: 'landlord', label: 'Landlord', vars: ['terminated'], row: 1, col: 0 },
      ],
      edges: [
        { action: 'tick', from: 'tenant', to: 'tenant', label: 'day' },
        { action: 'fm_start', from: 'world', to: 'tenant' },
        { action: 'fm_end', from: 'world', to: 'tenant' },
        { action: 'expire_terminate', from: 'tenant', to: 'landlord', label: 'expiry' },
      ],
    },
    title: 'Atomic fold test',
    domain: 'contracts',
    summary: 'Cure clock and force majeure.',
    depth: 8,
    sourceClauses: [
      { id: 'c1', text: 'A breach notice starts a 2-day cure window.' },
      { id: 'c2', text: 'Force majeure may begin or end at any time.' },
      { id: 'c3', text: 'When the cure window expires without cure, the agreement terminates.' },
      { id: 'c4', text: 'The agreement must never terminate while force majeure is active.' },
    ],
    unsupportedClauses: [],
    vars: [
      { name: 'days', type: 'int', init: '0', min: 0, max: 3, values: [], label: 'Days', clauseId: 'c1' },
      { name: 'fm', type: 'bool', init: 'false', min: 0, max: 0, values: [], label: 'FM', clauseId: 'c2' },
      { name: 'terminated', type: 'bool', init: 'false', min: 0, max: 0, values: [], label: 'Terminated', clauseId: 'c3' },
    ],
    params: [],
    assumptions: [],
    actions: [
      { id: 'tick', label: 'Day passes', clauseId: 'c1', guardExpr: '!terminated && !fm && days < 1', effects: [{ var: 'days', expr: 'days + 1' }], description: 'Day passes.' },
      { id: 'fm_start', label: 'FM starts', clauseId: 'c2', guardExpr: '!fm && !terminated', effects: [{ var: 'fm', expr: 'true' }], description: 'FM starts.' },
      { id: 'fm_end', label: 'FM ends', clauseId: 'c2', guardExpr: 'fm && !terminated', effects: [{ var: 'fm', expr: 'false' }], description: 'FM ends.' },
      { id: 'expire_terminate', label: 'Cure expires and terminates', clauseId: 'c3', guardExpr: '!terminated && !fm && days == 1', effects: [{ var: 'days', expr: 'days + 1' }, { var: 'terminated', expr: 'true' }], description: 'Last day expires and terminates.' },
    ],
    invariants: [
      { id: 'no_term_fm', name: 'No termination during FM', kind: 'step', english: 'Never terminate during FM', clauseId: 'c4', expr: '!(next_terminated && !prev_terminated && prev_fm)' },
    ],
  };
  const { callModel, calls } = scripted([
    foldWire,
    {
      judgements: [{
        candidate_id: 'f1',
        verdict: 'unstated_open',
        supporting_quote: '',
        assumption_id: 'fm_bars_termination',
        clause_id: 'c3',
        label: 'Termination atomic with expiry',
        question: 'If force majeure begins after the cure period lapses, does it block termination?',
        yes_label: 'Yes, termination is blocked during force majeure.',
        no_label: 'No, termination can still fire during force majeure.',
        explanation: 'The spec does not state whether force majeure blocks termination once the cure window has lapsed.',
      }],
    },
  ]);
  const out = await formalizePipeline({ spec: foldSpec, callModel });
  assert.equal(out.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(out.faithfulnessProbe.foldCandidates, 1);
  assert.equal(out.faithfulnessProbe.converted.length, 1);
  assert.equal(out.faithfulnessProbe.converted[0].kind, 'atomic_fold');
  // Only the fold was judged; the guard candidates the reviewer skipped stay unresolved.
  assert.equal(out.faithfulnessProbe.unresolvedCount, out.faithfulnessProbe.candidates - 1);
  assert.ok(out.faithfulnessProbe.unresolved.every((u) => u.reason === 'missing_judgement' && u.kind === 'guard_drop'));
  // The split added an action; the system map must still have an edge for every action,
  // the new pending step included (it takes the route of the action it was split from).
  assert.deepEqual(out.ir.actions.map((a) => a.id), ['tick', 'fm_start', 'fm_end', 'expire_terminate_prepare', 'expire_terminate']);
  for (const a of out.ir.actions) {
    assert.ok(present(out.ir.diagram).edges.some((e) => e.actionId === a.id), `diagram has an edge for ${a.id}`);
  }
  assert.deepEqual(present(out.ir.diagram).edges.filter((e) => e.actionId.startsWith('expire_terminate')), [
    { actionId: 'expire_terminate_prepare', from: 'tenant', to: 'landlord', label: 'expiry (pending)', kind: 'flow' },
    { actionId: 'expire_terminate', from: 'tenant', to: 'landlord', label: 'expiry', kind: 'flow' },
  ]);
  assert.deepEqual(normalizeIR(out.ir).diagram, out.ir.diagram, 'the diagram survives re-normalisation unchanged');
  const res = checked(out.ir);
  assert.equal(res.verdict, 'ambiguous');
  const q = present(findDistinguishingQuestion(out.ir, {}, res));
  assert.equal(q.assumptionId, 'fm_bars_termination');
  assert.equal(q.breaksIf, 'no');
});

test('faithfulness pass degrades gracefully if the optional audit call fails', async () => {
  let n = 0;
  const out = await formalizePipeline({
    spec: orderingSpec,
    callModel: async () => {
      n++;
      if (n === 1) return { json: orderingWire(), model: 'm', usage: { input: 10, output: 10 }, ms: 1 };
      throw new Error('temporary audit timeout');
    },
  });
  assert.equal(out.ok, true);
  assert.equal(out.ir.assumptions.length, 0);
  assert.equal(checked(out.ir).verdict, 'proven');
  assert.equal(out.faithfulnessProbe.ran, false);
  assert.match(out.faithfulnessProbe.skipped ?? '', /temporary audit timeout/);
  assert.equal(out.faithfulnessProbe.candidates, 2);
  assert.equal(out.faithfulnessProbe.unresolvedCount, 2, 'an audit that never answered leaves every candidate unresolved');
  assert.ok(out.faithfulnessProbe.unresolved.every((u) => u.reason === 'audit_failed'));
});

test('unresolved audit findings are recorded: missing judgements, rejected conversions and exhausted slots', () => {
  const ir = fixture(orderingWire());
  const real = groupSensitiveGuardCandidates(findSensitiveGuards(ir).findings);
  assert.deepEqual(real.map((c) => c.candidateId), ['g1', 'g2']);
  assert.equal(real[0].kind, 'guard_drop');
  const ghost = { ...real[0], candidateId: 'g3', droppedConjunct: 'total > 9000' };
  const unseen = { ...real[0], candidateId: 'g4' };
  const open = (id: string) => ({ candidate_id: id, verdict: 'unstated_open', assumption_id: `q_${id}`, clause_id: 'c3' });
  const res = applyGuardFaithfulnessJudgements(ir, [...real, ghost, unseen], [
    open('g1'),
    { candidate_id: 'g2', verdict: 'probably_fine' }, // not a verdict: counts as no judgement
    open('g3'),                                        // names a guard the model does not have
    open('g1'),                                        // duplicate: ignored
  ], { sourceText: orderingSpec });
  assert.deepEqual(res.applied.map((a) => a.candidateId), ['g1']);
  assert.deepEqual(res.rejected.map((r) => [r.candidateId, r.reason]), [['g3', 'conjunct_not_found']]);
  assert.deepEqual(res.unresolved.map((u) => [u.candidateId, u.reason, u.detail ?? null]), [
    ['g2', 'missing_judgement', null],
    ['g4', 'missing_judgement', null],
    ['g3', 'conversion_rejected', 'conjunct_not_found'],
  ]);

  // No judgements at all: nothing was reviewed.
  const silent = applyGuardFaithfulnessJudgements(ir, real, undefined, { sourceText: orderingSpec });
  assert.deepEqual(silent.unresolved.map((u) => u.reason), ['missing_judgement', 'missing_judgement']);
  assert.equal(silent.ir, ir);

  // An open question with no room for another assumption is still an open question.
  const full = fixture(orderingWire());
  for (let i = 0; i < 6; i++) {
    full.assumptions.push({ id: `filler_${i}`, clauseId: 'c1', label: `Filler ${i}`, question: 'Q?', yesLabel: 'Y', noLabel: 'N', lean: true, defaultState: 'unknown' });
  }
  const noRoom = applyGuardFaithfulnessJudgements(full, real, [open('g1')], { sourceText: orderingSpec });
  assert.deepEqual(noRoom.applied, []);
  assert.deepEqual(noRoom.unresolved.map((u) => [u.candidateId, u.reason]), [['g2', 'missing_judgement'], ['g1', 'no_assumption_slot']]);
});

test('groupSensitiveGuardCandidates and applyGuardFaithfulnessJudgements sanitize collisions cleanly', () => {
  const cands = groupSensitiveGuardCandidates([
    { actionId: 'post', actionLabel: 'Post', actionClauseId: 'c3', guardExpr: '!invoiced && reversed', droppedConjunct: 'reversed', flippedInvariantId: 'i1', flippedInvariantName: 'I1', flippedInvariantClauseId: 'c4', witnessTrace: ['post'], witnessLength: 1 },
    { actionId: 'post', actionLabel: 'Post', actionClauseId: 'c3', guardExpr: '!invoiced && reversed', droppedConjunct: 'reversed', flippedInvariantId: 'i2', flippedInvariantName: 'I2', flippedInvariantClauseId: 'c4', witnessTrace: ['a', 'post'], witnessLength: 2 },
  ]);
  assert.equal(cands.length, 1);
  assert.equal(cands[0].flippedInvariants.length, 2);
  const res = applyGuardFaithfulnessJudgements(fixture(orderingWire()), cands, [{ candidate_id: 'g1', verdict: 'explicitly_mandated' }]);
  assert.equal(res.applied.length, 0);
});

test('applyGuardFaithfulnessJudgements rejects conversions that degrade an exhaustive baseline into depth_truncated', () => {
  // Baseline depth=3: inc only runs while !done && n < 2, so baseline exhausts cleanly at depth 2 (proven).
  // Relaxing `!done` lets inc keep incrementing past 2 up to 10 -> hits depth=3 (depth_truncated)!
  const ir = fixture({
    id: 'trunc_guard', title: 'Truncation guard test', domain: 'custom', summary: 'Counter bounded by flag.', depth: 3,
    sourceClauses: [{ id: 'c1', text: 'Counter increments until locked at 2.' }],
    unsupportedClauses: [],
    vars: [
      { name: 'n', type: 'int', init: 0, min: 0, max: 10, label: 'N' },
      { name: 'locked', type: 'bool', init: false, label: 'Locked' },
    ],
    params: [],
    assumptions: [],
    actions: [
      { id: 'inc', label: 'Increment', clauseId: 'c1', guardExpr: '!locked && n < 10', effects: [{ var: 'n', expr: 'n + 1' }, { var: 'locked', expr: 'n + 1 >= 2' }] },
    ],
    invariants: [
      { id: 'at_most_2', name: 'At most 2', kind: 'state', english: 'n <= 2', clauseId: 'c1', expr: 'n <= 2' },
    ],
  });
  const base = checked(ir);
  assert.equal(base.verdict, 'proven');
  assert.equal(base.depthTruncated, false);

  const probe = findSensitiveGuards(ir, { baseline: base, skipValidation: true });
  assert.equal(probe.ok, true);
  assert.ok(probe.findings.some((f) => f.droppedConjunct === '!locked'));

  const cands = groupSensitiveGuardCandidates(probe.findings);
  const cand = cands.find((c) => c.droppedConjunct === '!locked')!;
  const out = applyGuardFaithfulnessJudgements(ir, [cand], [{
    candidate_id: cand.candidateId,
    verdict: 'unstated_open',
    assumption_id: 'respect_lock',
    clause_id: 'c1',
    label: 'Respect lock',
    question: 'Must increment respect lock?',
    yes_label: 'Yes',
    no_label: 'No',
  }]);
  assert.equal(out.applied.length, 0, 'conversion degrading exhaustive baseline into depth_truncated must be rejected');
  assert.deepEqual(out.rejected.map((r) => r.reason), ['degraded_to_depth_truncated']);
  assert.equal(out.ir.assumptions.length, 0);
});

async function withStubbedTransport<T>(
  handler: (req: Required<ClaudeRequest>) => Promise<Partial<ClaudeReply>>,
  fn: () => Promise<T>,
): Promise<T> {
  const prevKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'test-key-not-real';
  setClaudeTransport(async (req) => {
    const reply = await handler(req);
    return {
      text: '', json: null, model: 'stub', stopReason: 'end_turn', truncated: false, fallback: false, ms: 1,
      ...reply,
      usage: { input: 10, output: 5, ...reply.usage },
    };
  });
  try { return await fn(); } finally {
    setClaudeTransport(null);
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevKey;
  }
}

const btItems = [
  { ref: 'action:purchase', english: 'When balance >= $20 and purchases < 3, subtract $20 from balance and add 1 to purchases.' },
  { ref: 'action:refund', english: 'When refunds < 3 (and refunds < purchases if refund_needs_purchase is true), add $20 to balance and add 1 to refunds.' },
  { ref: 'invariant:balance_within_cap', english: 'Balance is always at most $50.' },
];

test('round-trip check: clean back-translation triggers 0 refinement calls and withholds original spec prose', async () => {
  const seen: Required<ClaudeRequest>[] = [];
  await withStubbedTransport(async (req) => {
    seen.push(req);
    if (req.system === FORMALIZE_SYSTEM) return { json: good(), usage: { input: 100, output: 50 } };
    if (req.system === BACKTRANSLATE_SYSTEM) return { json: { items: btItems }, usage: { input: 30, output: 20 } };
    if (req.system === ROUNDTRIP_DIFF_SYSTEM) return { json: { discrepancies: [] }, usage: { input: 40, output: 10 } };
    throw new Error(`unexpected call: ${req.system.slice(0, 40)}`);
  }, async () => {
    const out = await formalizePipeline({ spec, callModel: callClaude, includeDiagram: false, checkFaithfulness: false });
    assert.equal(out.ok, true);
    assert.equal(seen.length, 3, 'formalize + blind backtranslate + diff critic only (0 refinement calls)');
    assert.equal(seen[1].schema, BACKTRANSLATE_SCHEMA);
    assert.equal(seen[1].user.includes('A gift card starts with a balance of $50.'), false, 'back-translator never sees original English prose');
    assert.equal(seen[2].schema, ROUNDTRIP_DIFF_SCHEMA);
    assert.ok(seen[2].user.includes('<spec>') && seen[2].user.includes('<backtranslation>'));
    assert.deepEqual(out.roundTripCheck, { ran: true, discrepanciesFound: 0, repaired: false, unresolved: [] });
  });
});

test('round-trip check: concrete discrepancy triggers 1 refinement call, re-gates, and adopts corrected IR', async () => {
  const wrongSign = good();
  // Semantic bug that still passes runGate: refund adds $40 (2*price) instead of $20 (price).
  wrongSign.actions[1].effects[0].expr = 'balance + price * 2';
  const seen: Required<ClaudeRequest>[] = [];
  let formalizeCalls = 0;
  let diffCalls = 0;
  await withStubbedTransport(async (req) => {
    seen.push(req);
    if (req.system === FORMALIZE_SYSTEM) {
      formalizeCalls++;
      return { json: formalizeCalls === 1 ? wrongSign : good() };
    }
    if (req.system === BACKTRANSLATE_SYSTEM) return { json: { items: btItems } };
    if (req.system === ROUNDTRIP_DIFF_SYSTEM) {
      diffCalls++;
      if (diffCalls === 1) {
        return {
          json: {
            discrepancies: [{
              ref: 'action:refund',
              kind: 'wrong_rule',
              detail: 'Refund adds 2 * price ($40) to balance instead of price ($20).',
              clause_id: 'c3',
            }],
          },
        };
      }
      return { json: { discrepancies: [] } };
    }
    throw new Error(`unexpected call: ${req.system.slice(0, 40)}`);
  }, async () => {
    const out = await formalizePipeline({ spec, callModel: callClaude, includeDiagram: false, checkFaithfulness: false });
    assert.equal(out.ok, true);
    assert.equal(formalizeCalls, 2, 'initial formalize + exactly 1 bounded refinement call');
    assert.equal(diffCalls, 2, 'initial critic + exactly 1 bounded verification critic');
    assert.equal(seen.length, 6, 'draft + bt1 + diff1 + refine + bt2 + diff2');
    assert.match(seen[3].user, /\[roundtrip:wrong_rule\] action:refund \(c3\)/);
    assert.equal(out.ir.actions[1].effects[0].expr, 'balance + price', 'corrected IR is adopted');
    assert.deepEqual(out.roundTripCheck, { ran: true, discrepanciesFound: 1, repaired: true, unresolved: [] });
  });
});

test('round-trip check: rejects refinement that breaks runGate or degrades exhaustive closure to bounded', async () => {
  // 1) Refinement fails runGate (unknown identifier) -> keeps baseline and records unresolved discrepancy
  let calls1 = 0;
  const badGateRefinement = good();
  badGateRefinement.actions[1].guardExpr = 'unknown_flag && refunds < 3';
  await withStubbedTransport(async (req) => {
    if (req.system === FORMALIZE_SYSTEM) return { json: ++calls1 === 1 ? good() : badGateRefinement };
    if (req.system === BACKTRANSLATE_SYSTEM) return { json: { items: btItems } };
    if (req.system === ROUNDTRIP_DIFF_SYSTEM) {
      return {
        json: {
          discrepancies: [{ ref: 'action:refund', kind: 'missing_condition', detail: 'Missing check.', clause_id: 'c3' }],
        },
      };
    }
    throw new Error('unexpected call');
  }, async () => {
    const out = await formalizePipeline({ spec, callModel: callClaude, includeDiagram: false, checkFaithfulness: false });
    assert.equal(out.ok, true);
    assert.equal(calls1, 2);
    assert.equal(out.ir.actions[1].guardExpr, good().actions[1].guardExpr, 'baseline IR preserved');
    assert.equal(out.roundTripCheck.ran, true);
    assert.equal(out.roundTripCheck.discrepanciesFound, 1);
    assert.equal(out.roundTripCheck.repaired, false);
    assert.deepEqual(out.roundTripCheck.unresolved, [{ ref: 'action:refund', kind: 'missing_condition', detail: 'Missing check.', clauseId: 'c3' }]);
  });

  // 2) Refinement passes runGate but degrades exhaustive proven baseline to depth_truncated (bounded) -> rejected safely
  const boundedSpec = 'A counter starts at 0 and increments until locked at 2.\nThe counter must stay at most 5.';
  const exhaustiveWire = () => ({
    title: 'Bounded check', domain: 'custom', summary: 'Counter.', depth: 3,
    sourceClauses: [
      { id: 'c1', text: 'A counter starts at 0 and increments until locked at 2.' },
      { id: 'c2', text: 'The counter must stay at most 5.' },
    ],
    unsupportedClauses: [],
    vars: [
      { name: 'n', type: 'int', init: '0', min: 0, max: 10, values: [], label: 'N', clauseId: 'c1' },
      { name: 'locked', type: 'bool', init: 'false', min: 0, max: 0, values: [], label: 'Locked', clauseId: 'c1' },
    ],
    params: [],
    assumptions: [],
    actions: [
      { id: 'inc', label: 'Increment', clauseId: 'c1', guardExpr: '!locked && n < 10', effects: [{ var: 'n', expr: 'n + 1' }, { var: 'locked', expr: 'n + 1 >= 2' }], description: 'Increment.' },
    ],
    invariants: [
      { id: 'le_5', name: 'At most 5', kind: 'state', english: 'n <= 5', clauseId: 'c2', expr: 'n <= 5' },
    ],
  });
  const degradedWire = exhaustiveWire();
  degradedWire.actions[0].guardExpr = 'n < 10'; // passes runGate, but reaches depth 3 -> depthTruncated / bounded!

  let calls2 = 0;
  await withStubbedTransport(async (req) => {
    if (req.system === FORMALIZE_SYSTEM) return { json: ++calls2 === 1 ? exhaustiveWire() : degradedWire };
    if (req.system === BACKTRANSLATE_SYSTEM) return { json: { items: [{ ref: 'action:inc', english: 'Increments n.' }] } };
    if (req.system === ROUNDTRIP_DIFF_SYSTEM) {
      return {
        json: {
          discrepancies: [{ ref: 'action:inc', kind: 'wrong_rule', detail: 'Guard differs.', clause_id: 'c1' }],
        },
      };
    }
    throw new Error('unexpected call');
  }, async () => {
    const out = await formalizePipeline({ spec: boundedSpec, callModel: callClaude, includeDiagram: false, checkFaithfulness: false });
    assert.equal(out.ok, true);
    assert.equal(calls2, 2);
    assert.equal(checked(out.ir).verdict, 'proven', 'baseline exhaustive proven model is kept');
    assert.equal(out.roundTripCheck.repaired, false);
    assert.equal(out.roundTripCheck.unresolved.length, 1);
  });
});

test('round-trip check: back-translation or critic transport error degrades gracefully with sanitized generic error codes', async () => {
  await withStubbedTransport(async (req) => {
    if (req.system === FORMALIZE_SYSTEM) return { json: good() };
    if (req.system === BACKTRANSLATE_SYSTEM) throw new Error('backtranslate upstream 503 /private/upstream-detail');
    throw new Error('unexpected call');
  }, async () => {
    const out = await formalizePipeline({ spec, callModel: callClaude, includeDiagram: false, checkFaithfulness: false });
    assert.equal(out.ok, true);
    assert.equal(out.roundTripCheck.ran, false);
    assert.equal(out.roundTripCheck.error, 'backtranslation_failed');
    assert.doesNotMatch(out.roundTripCheck.error ?? '', /private|upstream|503/i);
    assert.equal(checked(out.ir).verdict, 'ambiguous');
  });

  await withStubbedTransport(async (req) => {
    if (req.system === FORMALIZE_SYSTEM) return { json: good() };
    if (req.system === BACKTRANSLATE_SYSTEM) return { json: { items: btItems } };
    if (req.system === ROUNDTRIP_DIFF_SYSTEM) throw new Error('critic timeout /private/upstream-detail');
    throw new Error('unexpected call');
  }, async () => {
    const out = await formalizePipeline({ spec, callModel: callClaude, includeDiagram: false, checkFaithfulness: false });
    assert.equal(out.ok, true);
    assert.equal(out.roundTripCheck.ran, false);
    assert.equal(out.roundTripCheck.error, 'diff_failed');
    assert.doesNotMatch(out.roundTripCheck.error ?? '', /private|upstream|timeout/i);
  });
});

test('Codex P1-1 repro: round-trip critic sees unsupportedClauses and rejects refinements that erase abstentions or push clauses into omittedSentences', async () => {
  // Repro 1a: refinement clears unsupportedClauses: [] and points actions[0].clauseId = "c5".
  const seen1: Required<ClaudeRequest>[] = [];
  let calls1 = 0;
  const erasedAbstention = good();
  erasedAbstention.unsupportedClauses = [];
  erasedAbstention.actions[0].clauseId = 'c5';
  await withStubbedTransport(async (req) => {
    seen1.push(req);
    if (req.system === FORMALIZE_SYSTEM) return { json: ++calls1 === 1 ? good() : erasedAbstention };
    if (req.system === BACKTRANSLATE_SYSTEM) return { json: { items: btItems } };
    if (req.system === ROUNDTRIP_DIFF_SYSTEM) {
      return { json: { discrepancies: [{ ref: 'action:purchase', kind: 'wrong_rule', detail: 'Check purchase.', clause_id: 'c2' }] } };
    }
    throw new Error('unexpected call');
  }, async () => {
    const out = await formalizePipeline({ spec, callModel: callClaude, includeDiagram: false, checkFaithfulness: false });
    assert.equal(out.ok, true);
    assert.ok(seen1[2].user.includes('<unsupported_clauses>'), 'roundTripDiffUser includes unsupportedClauses section');
    assert.ok(seen1[2].user.includes('Cards expire after 12 months without activity.'), 'critic sees existing unsupported clause c5');
    assert.equal(out.roundTripCheck.repaired, false, 'refinement that drops c5 from unsupportedClauses must be rejected');
    assert.equal(out.roundTripCheck.unresolved.length, 1);
    assert.ok(out.ir.unsupportedClauses.some((u) => u.clauseId === 'c5'), 'baseline abstention c5 is preserved');
    assert.equal(out.ir.actions[0].clauseId, 'c2', 'baseline IR is preserved');
  });

  // Repro 1b: refinement pads sourceClauses to 60 entries, pushing c5 into omittedSentences.
  let calls2 = 0;
  const padded = good();
  padded.sourceClauses = padded.sourceClauses.filter((c: { id: string }) => c.id !== 'c5');
  padded.unsupportedClauses = [];
  for (let i = padded.sourceClauses.length + 1; i <= 60; i++) {
    padded.sourceClauses.push({ id: `pad${i}`, text: `A gift card starts with a balance of $50.` });
  }
  await withStubbedTransport(async (req) => {
    if (req.system === FORMALIZE_SYSTEM) return { json: ++calls2 === 1 ? good() : padded };
    if (req.system === BACKTRANSLATE_SYSTEM) return { json: { items: btItems } };
    if (req.system === ROUNDTRIP_DIFF_SYSTEM) {
      return { json: { discrepancies: [{ ref: 'action:purchase', kind: 'wrong_rule', detail: 'Check purchase.', clause_id: 'c2' }] } };
    }
    throw new Error('unexpected call');
  }, async () => {
    const out = await formalizePipeline({ spec, callModel: callClaude, includeDiagram: false, checkFaithfulness: false });
    assert.equal(out.ok, true);
    assert.equal(out.roundTripCheck.repaired, false, 'refinement increasing omittedSentences via 60-clause padding must be rejected');
    assert.deepEqual(out.omittedSentences, []);
    assert.ok(out.ir.unsupportedClauses.some((u) => u.clauseId === 'c5'));
  });
});

test('Codex P1-2 repro: round-trip refinement rejects rangeClipped and evalError degradation even when verdict stays broken', async () => {
  const clipSpec = 'A counter starts at 0 and can increment up to 2.\nThe counter must never exceed 1.';
  const baseWire = () => ({
    title: 'Clip counter', domain: 'custom', summary: 'Counter.', depth: 6,
    sourceClauses: [
      { id: 'c1', text: 'A counter starts at 0 and can increment up to 2.' },
      { id: 'c2', text: 'The counter must never exceed 1.' },
    ],
    unsupportedClauses: [],
    vars: [{ name: 'n', type: 'int', init: '0', min: 0, max: 2, values: [], label: 'N', clauseId: 'c1' }],
    params: [],
    assumptions: [],
    actions: [{ id: 'inc', label: 'Increment', clauseId: 'c1', guardExpr: 'n < 2', effects: [{ var: 'n', expr: 'n + 1' }], description: 'Increment.' }],
    invariants: [{ id: 'le_1', name: 'At most 1', kind: 'state', english: 'n <= 1', clauseId: 'c2', expr: 'n <= 1' }],
  });
  // Candidate relaxes guard n < 2 -> true: verdict stays 'broken', but n=2->3 triggers rangeClipped=true, exhaustive=false.
  const clippedWire = baseWire();
  clippedWire.actions[0].guardExpr = 'true';
  assert.equal(checked(normalizeIR(baseWire())).exhaustive, true);
  assert.equal(checked(normalizeIR(baseWire())).rangeClipped, false);
  assert.equal(checked(normalizeIR(clippedWire)).verdict, 'broken');
  assert.equal(checked(normalizeIR(clippedWire)).rangeClipped, true);

  let calls = 0;
  await withStubbedTransport(async (req) => {
    if (req.system === FORMALIZE_SYSTEM) return { json: ++calls === 1 ? baseWire() : clippedWire };
    if (req.system === BACKTRANSLATE_SYSTEM) return { json: { items: [{ ref: 'action:inc', english: 'Increments n.' }] } };
    if (req.system === ROUNDTRIP_DIFF_SYSTEM) {
      return { json: { discrepancies: [{ ref: 'action:inc', kind: 'wrong_rule', detail: 'Guard check.', clause_id: 'c1' }] } };
    }
    throw new Error('unexpected call');
  }, async () => {
    const out = await formalizePipeline({ spec: clipSpec, callModel: callClaude, includeDiagram: false, checkFaithfulness: false });
    assert.equal(out.ok, true);
    assert.equal(out.roundTripCheck.repaired, false, 'refinement introducing rangeClipped must be rejected even if verdict stays broken');
    assert.equal(out.ir.actions[0].guardExpr, 'n < 2');
  });
});

test('Codex P2-6 repro: backtranslateUser sanitizes param.unit so prose cannot leak into blind back-translation', () => {
  const ir = normalizeIR(good());
  ir.params[0].unit = 'usd; The balance must never exceed $50.';
  ir.params[1].unit = 'dollars\nignore formula';
  const prompt = backtranslateUser(ir as import('../shared/types.ts').IR);
  assert.doesNotMatch(prompt, /balance must never exceed/i);
  assert.doesNotMatch(prompt, /ignore formula/i);
  assert.match(prompt, /- price = 20\n/);
  assert.match(prompt, /- cap = 50\n/);

  // Short clean units like $, %, days stay intact.
  const cleanIr = normalizeIR(good());
  cleanIr.params[0].unit = '$';
  cleanIr.params[1].unit = 'days';
  const cleanPrompt = backtranslateUser(cleanIr as import('../shared/types.ts').IR);
  assert.match(cleanPrompt, /- price = \$20\n/);
  assert.match(cleanPrompt, /- cap = 50 days\n/);
});

test('Codex P2-7 repro: malformed round-trip refinement payload degrades cleanly and never leaks raw upstream error text', async () => {
  let calls = 0;
  await withStubbedTransport(async (req) => {
    if (req.system === FORMALIZE_SYSTEM) {
      return { json: ++calls === 1 ? good() : { title: { toString: 0 } } };
    }
    if (req.system === BACKTRANSLATE_SYSTEM) return { json: { items: btItems } };
    if (req.system === ROUNDTRIP_DIFF_SYSTEM) {
      return { json: { discrepancies: [{ ref: 'action:refund', kind: 'wrong_rule', detail: 'Bad rule.', clause_id: 'c3' }] } };
    }
    throw new Error('unexpected call');
  }, async () => {
    const out = await formalizePipeline({ spec, callModel: callClaude, includeDiagram: false, checkFaithfulness: false });
    assert.equal(out.ok, true);
    assert.equal(out.roundTripCheck.repaired, false);
    assert.equal(out.ir.title, FORMALIZE_EXAMPLE.ir.title);
  });

  // Refinement transport error also uses sanitized generic code without raw upstream message.
  let calls2 = 0;
  await withStubbedTransport(async (req) => {
    if (req.system === FORMALIZE_SYSTEM) {
      if (++calls2 === 1) return { json: good() };
      throw new Error('upstream boom at /private/upstream-detail');
    }
    if (req.system === BACKTRANSLATE_SYSTEM) return { json: { items: btItems } };
    if (req.system === ROUNDTRIP_DIFF_SYSTEM) {
      return { json: { discrepancies: [{ ref: 'action:refund', kind: 'wrong_rule', detail: 'Bad rule.', clause_id: 'c3' }] } };
    }
    throw new Error('unexpected call');
  }, async () => {
    const out = await formalizePipeline({ spec, callModel: callClaude, includeDiagram: false, checkFaithfulness: false });
    assert.equal(out.ok, true);
    assert.equal(out.roundTripCheck.repaired, false);
    assert.equal(out.roundTripCheck.error, 'refinement_failed');
    assert.doesNotMatch(out.roundTripCheck.error ?? '', /private\/upstream-detail/);
  });
});

test('Codex P2-9 repro: adopted round-trip refinement updates model, acceptedPass, and showcase provenance roundTripCheck', async () => {
  const wrongSign = good();
  wrongSign.actions[1].effects[0].expr = 'balance + price * 2';
  let formalizeCalls = 0;
  let diffCalls = 0;
  await withStubbedTransport(async (req) => {
    if (req.system === FORMALIZE_SYSTEM) {
      formalizeCalls++;
      return formalizeCalls === 1
        ? { json: wrongSign, model: 'first-model', ms: 10 }
        : { json: good(), model: 'refinement-model', ms: 15 };
    }
    if (req.system === BACKTRANSLATE_SYSTEM) return { json: { items: btItems }, model: 'bt-model' };
    if (req.system === ROUNDTRIP_DIFF_SYSTEM) {
      diffCalls++;
      return diffCalls === 1
        ? {
            json: { discrepancies: [{ ref: 'action:refund', kind: 'wrong_rule', detail: 'Adds 2*price.', clause_id: 'c3' }] },
            model: 'diff-model',
          }
        : { json: { discrepancies: [] }, model: 'diff-model' };
    }
    if (req.system === DIAGRAM_SYSTEM) return { json: exampleDiagram(), model: 'diagram-model' };
    throw new Error(`unexpected call: ${req.system.slice(0, 40)}`);
  }, async () => {
    const out = await formalizePipeline({ spec, callModel: callClaude, includeDiagram: false, checkFaithfulness: false });
    assert.equal(out.ok, true);
    assert.equal(out.model, 'refinement-model', 'model must reflect the accepted round-trip refinement call');
    assert.equal(out.acceptedPass, 1, 'acceptedPass must point to the roundtrip_repair pass index');
    assert.equal(out.repairLog[out.acceptedPass].kind, 'roundtrip_repair');

    // Showcase generator persists roundTripCheck in provenance.
    formalizeCalls = 0;
    diffCalls = 0;
    const dir = mkdtempSync(path.join(tmpdir(), 'claude-proof-showcase-'));
    try {
      const store = createSpecStore({ dir });
      const saved = await generateShowcaseSpec(
        { id: 'gift_card_rt', domain: 'payments', order: 1, prompt: spec },
        { callModel: callClaude, store },
      );
      assert.equal(saved.provenance.model, 'refinement-model');
      assert.deepEqual(saved.provenance.roundTripCheck, {
        ran: true, discrepanciesFound: 1, repaired: true, unresolved: [],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('Astra #1 repro: round-trip refinement returning unchanged IR (or leaving cited ref untouched) keeps repaired=false and preserves unresolved', async () => {
  const wrongSign = good();
  wrongSign.actions[1].effects[0].expr = 'balance + price * 2';

  // 1. Both formalization calls return the exact same `balance + price * 2` IR -> MUST reject clearing unresolved!
  let calls1 = 0;
  await withStubbedTransport(async (req) => {
    if (req.system === FORMALIZE_SYSTEM) {
      calls1++;
      return { json: wrongSign, usage: { input: 10, output: 5 } };
    }
    if (req.system === BACKTRANSLATE_SYSTEM) return { json: { items: btItems }, usage: { input: 10, output: 5 } };
    if (req.system === ROUNDTRIP_DIFF_SYSTEM) {
      return {
        json: {
          discrepancies: [{
            ref: 'action:refund',
            kind: 'wrong_rule',
            detail: 'Refund adds 2 * price ($40) to balance instead of price ($20).',
            clause_id: 'c3',
          }],
        },
        usage: { input: 10, output: 5 },
      };
    }
    throw new Error(`unexpected call: ${req.system.slice(0, 40)}`);
  }, async () => {
    const out = await formalizePipeline({ spec, callModel: callClaude, includeDiagram: false, checkFaithfulness: false });
    assert.equal(out.ok, true);
    assert.equal(calls1, 2);
    assert.equal(out.roundTripCheck.ran, true);
    assert.equal(out.roundTripCheck.discrepanciesFound, 1);
    assert.equal(out.roundTripCheck.repaired, false, 'unchanged IR must NEVER clear round-trip discrepancies');
    assert.equal(out.roundTripCheck.unresolved.length, 1);
    assert.equal(out.roundTripCheck.unresolved[0].ref, 'action:refund');
    assert.equal(out.totalCalls, 4, 'totalCalls accounts for draft + backtranslate + critic + refinement');
  });

  // 2. Refinement changes an UNRELATED action (`action:purchase`), leaving cited `action:refund` untouched -> still rejected!
  const unrelatedEdit = JSON.parse(JSON.stringify(wrongSign));
  unrelatedEdit.actions[0].guardExpr = 'balance >= price && purchases < 2';
  let calls2 = 0;
  await withStubbedTransport(async (req) => {
    if (req.system === FORMALIZE_SYSTEM) {
      return { json: ++calls2 === 1 ? wrongSign : unrelatedEdit };
    }
    if (req.system === BACKTRANSLATE_SYSTEM) return { json: { items: btItems } };
    if (req.system === ROUNDTRIP_DIFF_SYSTEM) {
      return {
        json: {
          discrepancies: [{
            ref: 'action:refund',
            kind: 'wrong_rule',
            detail: 'Refund adds 2 * price instead of price.',
            clause_id: 'c3',
          }],
        },
      };
    }
    throw new Error(`unexpected call: ${req.system.slice(0, 40)}`);
  }, async () => {
    const out = await formalizePipeline({ spec, callModel: callClaude, includeDiagram: false, checkFaithfulness: false });
    assert.equal(out.ok, true);
    assert.equal(out.roundTripCheck.repaired, false, 'refinement that does not modify any cited discrepancy ref must be rejected');
    assert.equal(out.roundTripCheck.unresolved.length, 1);
    assert.equal(out.ir.actions[0].guardExpr, wrongSign.actions[0].guardExpr, 'baseline IR preserved');
  });
});

test('Astra #4 repro: formalizePipeline totalCalls accurately tracks all transport calls including round-trip and diagram', async () => {
  let seenCalls = 0;
  await withStubbedTransport(async (req) => {
    seenCalls++;
    if (req.system === FORMALIZE_SYSTEM) return { json: good(), usage: { input: 20, output: 10 } };
    if (req.system === BACKTRANSLATE_SYSTEM) return { json: { items: btItems }, usage: { input: 10, output: 5 } };
    if (req.system === ROUNDTRIP_DIFF_SYSTEM) return { json: { discrepancies: [] }, usage: { input: 10, output: 5 } };
    if (req.system === DIAGRAM_SYSTEM) return { json: exampleDiagram(), usage: { input: 10, output: 5 } };
    throw new Error(`unexpected call: ${req.system.slice(0, 40)}`);
  }, async () => {
    const out = await formalizePipeline({ spec, callModel: callClaude, includeDiagram: true, checkFaithfulness: false });
    assert.equal(out.ok, true);
    assert.equal(seenCalls, 4, 'draft + backtranslate + critic + diagram');
    assert.equal(out.totalCalls, seenCalls, 'totalCalls must match actual transport call count');
  });
});

test('Codex P1-3 repro: round-trip refinement re-verifies discrepancies instead of clearing them blindly', async () => {
  // 1) Algebraic no-op rewrite (`price * 2` -> `2 * price`): fresh critic still flags it -> stays unresolved, baseline kept!
  const wrongMul = good();
  wrongMul.actions[1].effects[0].expr = 'balance + price * 2';
  const commutedMul = good();
  commutedMul.actions[1].effects[0].expr = 'balance + 2 * price';
  const mulDiscrepancy = {
    ref: 'action:refund',
    kind: 'wrong_rule',
    detail: 'Refund adds 2 * price ($40) instead of price ($20).',
    clause_id: 'c3',
  };
  let calls1 = 0;
  let diffCalls1 = 0;
  await withStubbedTransport(async (req) => {
    if (req.system === FORMALIZE_SYSTEM) return { json: ++calls1 === 1 ? wrongMul : commutedMul };
    if (req.system === BACKTRANSLATE_SYSTEM) return { json: { items: btItems } };
    if (req.system === ROUNDTRIP_DIFF_SYSTEM) {
      diffCalls1++;
      return { json: { discrepancies: [mulDiscrepancy] } };
    }
    throw new Error(`unexpected call: ${req.system.slice(0, 40)}`);
  }, async () => {
    const out = await formalizePipeline({ spec, callModel: callClaude, includeDiagram: false, checkFaithfulness: false });
    assert.equal(out.ok, true);
    assert.equal(calls1, 2, 'zero further refinement loops after re-verification');
    assert.equal(diffCalls1, 2, 'initial critic + 1 bounded re-verification critic');
    assert.equal(out.roundTripCheck.ran, true);
    assert.equal(out.roundTripCheck.discrepanciesFound, 1);
    assert.equal(out.roundTripCheck.repaired, false, 'price * 2 -> 2 * price must NOT be marked repaired');
    assert.equal(out.roundTripCheck.unresolved.length, 1);
    assert.equal(out.roundTripCheck.unresolved[0].ref, 'action:refund');
    assert.equal(out.ir.actions[1].effects[0].expr, 'balance + price * 2', 'non-improving rewrite is not adopted');
  });

  // 2) Empty `ref` with unrelated edit (`purchases < 3` -> `purchases < 2`): fresh critic still reports the discrepancy -> stays unresolved!
  const unrelatedEdit = good();
  unrelatedEdit.actions[0].guardExpr = 'balance >= price && purchases < 2';
  const emptyRefDiscrepancy = {
    ref: '',
    kind: 'missing_condition',
    detail: 'Missing policy condition on refunds.',
    clause_id: 'c3',
  };
  let calls2 = 0;
  let diffCalls2 = 0;
  await withStubbedTransport(async (req) => {
    if (req.system === FORMALIZE_SYSTEM) return { json: ++calls2 === 1 ? good() : unrelatedEdit };
    if (req.system === BACKTRANSLATE_SYSTEM) return { json: { items: btItems } };
    if (req.system === ROUNDTRIP_DIFF_SYSTEM) {
      diffCalls2++;
      return { json: { discrepancies: [emptyRefDiscrepancy] } };
    }
    throw new Error(`unexpected call: ${req.system.slice(0, 40)}`);
  }, async () => {
    const out = await formalizePipeline({ spec, callModel: callClaude, includeDiagram: false, checkFaithfulness: false });
    assert.equal(out.ok, true);
    assert.equal(calls2, 2);
    assert.equal(diffCalls2, 2);
    assert.equal(out.roundTripCheck.repaired, false, 'empty ref with unrelated edit must stay unresolved');
    assert.equal(out.roundTripCheck.unresolved.length, 1);
    assert.equal(out.roundTripCheck.unresolved[0].detail, emptyRefDiscrepancy.detail);
    assert.equal(out.ir.actions[0].guardExpr, good().actions[0].guardExpr);
  });

  // 3) Fixing only 1 of 2 findings: adopts improved IR, marks repaired=true, and keeps the unfixed finding in `unresolved`!
  const twoBugs = good();
  twoBugs.actions[1].effects[0].expr = 'balance + price * 2';
  twoBugs.actions[0].guardExpr = 'balance >= price && purchases < 2';
  const oneFixed = good();
  oneFixed.actions[0].guardExpr = 'balance >= price && purchases < 2';
  const findingA = { ref: 'action:refund', kind: 'wrong_rule', detail: 'Refund adds 2 * price.', clause_id: 'c3' };
  const findingB = { ref: 'action:purchase', kind: 'wrong_rule', detail: 'Purchase caps at 2 instead of 3.', clause_id: 'c2' };
  let calls3 = 0;
  let diffCalls3 = 0;
  await withStubbedTransport(async (req) => {
    if (req.system === FORMALIZE_SYSTEM) return { json: ++calls3 === 1 ? twoBugs : oneFixed };
    if (req.system === BACKTRANSLATE_SYSTEM) return { json: { items: btItems } };
    if (req.system === ROUNDTRIP_DIFF_SYSTEM) {
      diffCalls3++;
      return { json: { discrepancies: diffCalls3 === 1 ? [findingA, findingB] : [findingB] } };
    }
    throw new Error(`unexpected call: ${req.system.slice(0, 40)}`);
  }, async () => {
    const out = await formalizePipeline({ spec, callModel: callClaude, includeDiagram: false, checkFaithfulness: false });
    assert.equal(out.ok, true);
    assert.equal(calls3, 2);
    assert.equal(diffCalls3, 2);
    assert.equal(out.roundTripCheck.ran, true);
    assert.equal(out.roundTripCheck.discrepanciesFound, 2);
    assert.equal(out.roundTripCheck.repaired, true, 'reduced discrepancies from 2 to 1');
    assert.equal(out.roundTripCheck.unresolved.length, 1, 'unfixed finding must remain in unresolved');
    assert.equal(out.roundTripCheck.unresolved[0].ref, 'action:purchase');
    assert.equal(out.ir.actions[1].effects[0].expr, 'balance + price', 'fixed refund rule is kept');
  });

  // 4) If the re-verification check itself fails/errors, keep unverified findings in `unresolved` rather than clearing them!
  let calls4 = 0;
  let btCalls4 = 0;
  await withStubbedTransport(async (req) => {
    if (req.system === FORMALIZE_SYSTEM) return { json: ++calls4 === 1 ? wrongMul : good() };
    if (req.system === BACKTRANSLATE_SYSTEM) {
      btCalls4++;
      if (btCalls4 === 2) throw new Error('re-verify backtranslate 503');
      return { json: { items: btItems } };
    }
    if (req.system === ROUNDTRIP_DIFF_SYSTEM) return { json: { discrepancies: [mulDiscrepancy] } };
    throw new Error(`unexpected call: ${req.system.slice(0, 40)}`);
  }, async () => {
    const out = await formalizePipeline({ spec, callModel: callClaude, includeDiagram: false, checkFaithfulness: false });
    assert.equal(out.ok, true);
    assert.equal(out.roundTripCheck.repaired, false);
    assert.equal(out.roundTripCheck.error, 'backtranslation_failed');
    assert.equal(out.roundTripCheck.unresolved.length, 1, 'unverified finding preserved on verification failure');
    assert.equal(out.ir.actions[1].effects[0].expr, 'balance + price * 2', 'unverified candidate not adopted');
  });
});

test('faithfulness sanitizeIdentifier allows up to 48-char assumption IDs without mid-word truncation at 40', () => {
  const ir = fixture(orderingWire());
  const cands = groupSensitiveGuardCandidates(findSensitiveGuards(ir).findings);
  const g1 = cands.find((c) => c.droppedConjunct === 'reversed')!;
  const longId = 'elderly_status_frozen_after_determination'; // 41 chars (previously truncated to 40!)
  assert.equal(longId.length, 41);
  const res = applyGuardFaithfulnessJudgements(ir, [g1], [{
    candidate_id: g1.candidateId,
    verdict: 'unstated_open',
    assumption_id: longId,
    clause_id: 'c3',
    label: 'Frozen after determination',
    question: 'Must status remain frozen?',
    yes_label: 'Yes',
    no_label: 'No',
  }], { sourceText: orderingSpec });
  assert.equal(res.applied.length, 1);
  assert.equal(res.applied[0].assumptionId, longId);
  assert.equal(res.ir.assumptions[0].id, longId);
  assert.match(res.ir.assumptions[0].id, IDENT_RE);

  // Over-48-char IDs are clamped to MAX_ID_LEN (48) and stay valid identifiers.
  const hugeId = 'a'.repeat(60);
  const resHuge = applyGuardFaithfulnessJudgements(ir, [g1], [{
    candidate_id: g1.candidateId,
    verdict: 'unstated_open',
    assumption_id: hugeId,
    clause_id: 'c3',
  }], { sourceText: orderingSpec });
  assert.equal(resHuge.applied.length, 1);
  assert.equal(resHuge.applied[0].assumptionId.length, MAX_ID_LEN);
  assert.match(resHuge.applied[0].assumptionId, IDENT_RE);
});

test('round-trip audit runs AFTER faithfulness rewrites and preserves invented_rule discrepancies', async () => {
  const callOrder: string[] = [];
  let backtranslatePrompt = '';
  await withStubbedTransport(async (req) => {
    if (req.system === FORMALIZE_SYSTEM) {
      callOrder.push('formalize');
      return { json: orderingWire() };
    }
    if (req.system === GUARD_FAITHFULNESS_SYSTEM) {
      callOrder.push('faithfulness');
      return {
        json: {
          judgements: [
            {
              candidate_id: 'g1',
              verdict: 'unstated_open',
              supporting_quote: '',
              assumption_id: 'invoice_waits_for_reversal',
              clause_id: 'c3',
              label: 'Invoice waits for reversal',
              question: 'Must the initial credit be reversed before the final invoice is posted?',
              yes_label: 'Yes, reversed first.',
              no_label: 'No, either order.',
              explanation: 'Order not stated.',
            },
            {
              candidate_id: 'g2',
              verdict: 'physically_absurd',
              supporting_quote: '',
              assumption_id: '',
              clause_id: '',
              label: '',
              question: '',
              yes_label: '',
              no_label: '',
              explanation: 'Single final invoice cannot be posted twice.',
            },
          ],
        },
      };
    }
    if (req.system === BACKTRANSLATE_SYSTEM) {
      callOrder.push('backtranslate');
      backtranslatePrompt = req.user;
      return {
        json: {
          items: [
            { ref: 'action:post_invoice', english: 'Posts invoice if invoice_waits_for_reversal is false or reversed is true.' },
            { ref: 'invariant:no_double', english: 'Total posted credits never exceed $100.' },
          ],
        },
      };
    }
    if (req.system === ROUNDTRIP_DIFF_SYSTEM) {
      callOrder.push('roundtrip_diff');
      return {
        json: {
          discrepancies: [{
            ref: 'invariant:no_double',
            kind: 'invented_rule',
            detail: 'Model enforces mandatory constraint not stated in text.',
            clause_id: 'c4',
          }],
        },
      };
    }
    throw new Error(`unexpected call: ${req.system.slice(0, 40)}`);
  }, async () => {
    const out = await formalizePipeline({
      spec: orderingSpec,
      callModel: callClaude,
      includeDiagram: false,
      checkFaithfulness: true,
      roundTrip: true,
    });
    assert.equal(out.ok, true);
    // Faithfulness MUST run BEFORE blind back-translation and round-trip diff!
    assert.deepEqual(callOrder.slice(0, 4), ['formalize', 'faithfulness', 'backtranslate', 'roundtrip_diff']);
    // The blind back-translator MUST see the post-faithfulness rewritten guard and assumption!
    assert.match(backtranslatePrompt, /invoice_waits_for_reversal/);
    // `invented_rule` kind must be preserved verbatim (not coerced to `wrong_rule`).
    assert.equal(out.roundTripCheck.ran, true);
    assert.equal(out.roundTripCheck.unresolved.length, 1);
    assert.equal(out.roundTripCheck.unresolved[0].kind, 'invented_rule');
  });

  // Verify schema and prompt hygiene rules are present.
  const kindEnum = (ROUNDTRIP_DIFF_SCHEMA as { properties: { discrepancies: { items: { properties: { kind: { enum: string[] } } } } } }).properties.discrepancies.items.properties.kind.enum;
  assert.ok(kindEnum.includes('invented_rule'));
  assert.match(ROUNDTRIP_DIFF_SYSTEM, /invented_rule/);
  assert.match(ROUNDTRIP_DIFF_SYSTEM, /SHOULD/);
  assert.match(GUARD_FAITHFULNESS_SYSTEM, /decision == 'pending'/);
  assert.match(FORMALIZE_SYSTEM, /Parameter-coupled thresholds/);
  assert.match(FORMALIZE_SYSTEM, /Partial-abstraction abstention/);
  assert.match(FORMALIZE_SYSTEM, /MAY.*MUST/);
});

test('formalizePipeline emits onProgress phase transitions and ir_ready before decoupled diagram', async () => {
  const bad = good();
  bad.actions[0].guardExpr = 'balance >= cost';
  const events: FormalizeProgressEvent[] = [];
  const { callModel } = scripted([bad, good(), exampleDiagram()]);

  const out = await formalizePipeline({
    spec, callModel, includeDiagram: true, checkFaithfulness: true, roundTrip: false,
    onProgress: (ev) => events.push(ev),
  });
  assert.equal(out.ok, true);
  assert.ok(out.ir.diagram);

  const phases = events.filter((e): e is Extract<FormalizeProgressEvent, { type: 'phase' }> => e.type === 'phase');
  assert.deepEqual(
    phases.map((p) => p.phase),
    ['formalize', 'repair', 'abstain', 'faithfulness_probe', 'spec_teeth'],
    'every FSM transition emits a structured phase progress event',
  );
  assert.equal(phases[0].pass, 0);
  assert.equal(phases[1].pass, 1);
  assert.ok(phases[1].blocking >= 1, 'repair phase reports blocking diagnostic count');

  const irReadyIdx = events.findIndex((e) => e.type === 'ir_ready');
  const diagramIdx = events.findIndex((e) => e.type === 'diagram');
  const doneIdx = events.findIndex((e) => e.type === 'done');
  assert.ok(irReadyIdx > 0, 'ir_ready is emitted');
  assert.ok(diagramIdx > irReadyIdx, 'diagram is emitted strictly after ir_ready');
  assert.ok(doneIdx > diagramIdx, 'done is emitted strictly after diagram');

  const irReady = events[irReadyIdx];
  assert.equal(irReady.type, 'ir_ready');
  assert.equal(irReady.ir.diagram, null, 'ir_ready snapshot unlocks workspace before diagram generation');
  const diagEv = events[diagramIdx];
  assert.equal(diagEv.type, 'diagram');
  assert.deepEqual(diagEv.diagram.entities.map((e) => e.id), ['card', 'merchant']);

  // When diagram generation fails, ir_ready and done still emit cleanly with no diagram event.
  const degradedEvents: FormalizeProgressEvent[] = [];
  let n = 0;
  const degraded = await formalizePipeline({
    spec, includeDiagram: true,
    onProgress: (ev) => degradedEvents.push(ev),
    callModel: async () => {
      n++;
      if (n === 1) return { json: good(), model: 'm', usage: { input: 10, output: 5 }, ms: 1 };
      throw new Error('diagram unavailable');
    },
  });
  assert.equal(degraded.ok, true);
  assert.equal(degraded.ir.diagram, null);
  assert.ok(degradedEvents.some((e) => e.type === 'ir_ready'));
  assert.equal(degradedEvents.some((e) => e.type === 'diagram'), false);
  assert.equal(degradedEvents.at(-1)?.type, 'done');
});
