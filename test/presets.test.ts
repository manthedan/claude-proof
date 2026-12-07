import { present, checked } from './helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PRESETS, getPreset, fixedOverrides, PRESET_GROUPS } from '../shared/presets/index.ts';
import { findDistinguishingQuestion, checkVacuity, proposeFix, replay, applyEdits } from '../shared/solver.ts';

const status = (r: ReturnType<typeof checked>) => Object.fromEntries(r.invariants.map((v) => [v.id, v.status]));
const cx = (r: ReturnType<typeof checked>, id: string) => present(present(r.invariants.find(v => v.id === id)).counterexample);
function numeric(value: unknown): number {
  assert.ok(typeof value === 'number');
  return value;
}
const actionsOf = (trace: import('../shared/types.ts').Trace | null) => present(trace).steps.slice(1).map(s => present(s.actionId));

test('presets are grouped primary / secondary', () => {
  assert.deepEqual(PRESET_GROUPS, { primary: ['payments', 'iam', 'benefits'], secondary: ['accounting', 'contract'] });
});

for (const preset of PRESETS) {
  test(`${preset.id}: starts broken with a multi-step counterexample and an open question`, () => {
    const r = checked(preset);
    assert.equal(r.ok, true);
    assert.equal(r.exhaustive, true, 'the whole bounded state space fits inside the depth bound');
    assert.equal(r.truncated, false);
    assert.ok(r.counts.broken >= 1, 'at least one invariant is broken outright');
    assert.ok(r.counts.ambiguous >= 1, 'at least one invariant hinges on the open assumption');
    for (const inv of r.invariants.filter((v) => v.status !== 'proven')) {
      assert.ok(present(inv.counterexample).steps.length >= 3, `${inv.id}: counterexample has at least two actions`);
      const rep = replay(preset, {}, present(inv.counterexample).assign, actionsOf(inv.counterexample));
      assert.equal(rep.blockedAt, null, `${inv.id}: counterexample replays`);
      assert.ok(rep.violations.includes(inv.id), `${inv.id}: replay reproduces the violation`);
    }
    assert.deepEqual(checkVacuity(preset).issues.filter((i) => i.severity !== 'info'), []);
  });

  test(`${preset.id}: one sharp question pins the ambiguity to a concrete trace`, () => {
    const q = findDistinguishingQuestion(preset);
    assert.ok(q, 'a question exists');
    assert.equal(q.assumption.defaultState, 'unknown');
    assert.ok(q.trace.steps.length >= 3);
    assert.deepEqual(q.answers.map((a) => a.verdict).sort(), ['holds', 'violated']);
    assert.ok(q.narrative.every((line) => typeof line.title === 'string' && line.title.length));
    for (const a of q.answers) {
      const after = checked(preset, { assumptions: { [q.assumptionId]: a.value } });
      const inv: import('../shared/types.ts').InvariantVerdict = present(after.invariants.find((v) => v.id === q.invariantId));
      assert.equal(inv.status, a.verdict === 'holds' ? 'proven' : 'broken', `answering "${a.value}"`);
    }
  });

  test(`${preset.id}: the suggested fix proves every invariant, exhaustively`, () => {
    const r = checked(preset, fixedOverrides(preset));
    assert.equal(r.verdict, 'proven', JSON.stringify(status(r)));
    assert.equal(r.exhaustive, true);
    assert.ok(r.maxBranchStates > 3, 'the fixed model still does something');
    assert.equal(findDistinguishingQuestion(preset, fixedOverrides(preset)), null);
    assert.equal(checkVacuity(preset, fixedOverrides(preset)).issues.filter((i) => i.code === 'vacuous_invariant').length, 0);
  });

  test(`${preset.id}: proposeFix finds the documented repair with the real solver`, () => {
    const fx = proposeFix(preset);
    assert.equal(fx.found, true);
    assert.equal(fx.fix.label, present(preset.suggestedFixes)[0].label);
    assert.equal(checked(applyEdits(preset, fx.fix.edits)).verdict, 'proven');
    assert.ok(fx.fix.changes.length === fx.fix.edits.length && fx.fix.changes.every((c) => c.english && c.path));
  });
}

test('payments: double refund drives the card negative; idempotency + clawback prove it', () => {
  const p = getPreset('payments');
  const r = checked(p);
  assert.deepEqual(status(r), { card_never_negative: 'broken', refund_applied_once: 'broken', single_refund_within_capture: 'ambiguous' });
  const trace = cx(r, 'card_never_negative');
  assert.deepEqual(actionsOf(trace), ['pay', 'request_refund', 'webhook_refund_succeeded', 'webhook_redelivered']);
  assert.equal(present(trace.steps.at(-1)).state.card_net, -60);
  assert.equal(present(trace.steps.at(-1)).state.refunds_applied, 2);

  const deduped = checked(p, { params: { dedupe_webhooks: true } });
  assert.deepEqual(status(deduped), { card_never_negative: 'ambiguous', refund_applied_once: 'proven', single_refund_within_capture: 'ambiguous' });
  assert.deepEqual(deduped.invariants[0].hinges.map((h) => [h.id, h.breaksIf]), [['promo_clawback', 'no']]);
  assert.equal(present(findDistinguishingQuestion(p, { params: { dedupe_webhooks: true } })).hinges, 2);

  const noClawback = checked(p, { params: { dedupe_webhooks: true }, assumptions: { promo_clawback: 'no' } });
  assert.equal(present(cx(noClawback, 'card_never_negative').steps.at(-1)).state.card_net, -10, 'promo credit cashed out to the card');
  assert.equal(checked(p, { params: { dedupe_webhooks: true }, assumptions: { promo_clawback: 'yes' } }).verdict, 'proven');

  // Stripping all effects on refunds_applied from payments-fixed must FAIL verification (zero refunds applied violates c7).
  const noRefundBook = structuredClone(p);
  for (const act of noRefundBook.actions) {
    act.effects = act.effects.filter((e) => e.var !== 'refunds_applied');
  }
  const stripped = checked(noRefundBook, fixedOverrides(p));
  assert.equal(stripped.verdict, 'broken', 'a handler that never records a refund must fail verification');
  assert.equal(status(stripped).refund_applied_once, 'broken');
  assert.deepEqual(actionsOf(cx(stripped, 'refund_applied_once')), ['pay', 'request_refund', 'webhook_refund_succeeded']);
});

test('iam: transitive escalation, then expiry stays ambiguous until answered', () => {
  const p = getPreset('iam');
  const r = checked(p);
  assert.deepEqual(status(r), { revocation_is_transitive: 'broken', expiry_ends_downstream: 'ambiguous', depth_cap: 'broken' });
  assert.deepEqual(actionsOf(cx(r, 'depth_cap')), ['employee_delegates', 'contractor_delegates', 'agent_delegates']);
  assert.deepEqual(actionsOf(cx(r, 'revocation_is_transitive')), ['employee_delegates', 'contractor_delegates', 'employee_revokes']);
  assert.equal(present(cx(r, 'revocation_is_transitive').steps.at(-1)).state.agent, 'active');

  const capped = checked(p, { params: { max_delegation_depth: 2, cascade_on_revoke: true } });
  assert.deepEqual(status(capped), { revocation_is_transitive: 'proven', expiry_ends_downstream: 'ambiguous', depth_cap: 'proven' });
  assert.deepEqual(capped.invariants[1].hinges, [{ id: 'expiry_cascades', breaksIf: 'no', pairs: 1 }]);
  assert.equal(checked(p, { params: { max_delegation_depth: 2, cascade_on_revoke: true }, assumptions: { expiry_cascades: 'no' } }).verdict, 'broken');
});

test('benefits: hard cliff, gradual phase-out fixes it, stacking breaks it again', () => {
  const p = getPreset('benefits');
  const r = checked(p);
  assert.deepEqual(status(r), { raise_never_hurts: 'broken', food_never_rises: 'ambiguous', benefits_non_negative: 'proven' });
  const trace = cx(r, 'raise_never_hurts');
  const before = present(trace.steps.at(-2)).state;
  const after = present(trace.steps.at(-1)).state;
  assert.ok(numeric(after.income) > numeric(before.income), 'earnings went up');
  assert.ok(numeric(after.net) < numeric(before.net), 'total resources went down');
  const marginalLoss = (numeric(before.net) - numeric(after.net)) / (numeric(after.income) - numeric(before.income));
  assert.ok(marginalLoss > 0, `cliff: each extra dollar cost ${marginalLoss.toFixed(2)} dollars net (marginal rate > 100%)`);
  assert.equal(before.childcare, 600);
  assert.equal(after.childcare, 0);

  const gradual = { params: { gradual_phaseout: true } };
  assert.equal(checked(p, gradual).verdict, 'proven');

  const steep = { params: { gradual_phaseout: true, childcare_rate: 80 } };
  const stacked = checked(p, steep);
  assert.equal(stacked.invariants[0].status, 'ambiguous', 'whether stacking bites depends on the open assumption');
  assert.deepEqual(stacked.invariants[0].hinges.map((h) => [h.id, h.breaksIf]), [['childcare_counts_as_income', 'no']]);
  const stackedNo = checked(p, { ...steep, assumptions: { childcare_counts_as_income: 'no' } });
  assert.equal(stackedNo.invariants[0].status, 'broken', '80% + 30% phase-outs stack past 100%');
  const s = cx(stackedNo, 'raise_never_hurts').steps;
  assert.ok(numeric(present(s.at(-1)).state.childcare) > 0 && numeric(present(s.at(-1)).state.food) > 0, 'both benefits are mid phase-out: this is stacking, not a cliff');
  assert.ok(present(s.at(-1)).state.net < present(s.at(-2)).state.net);
});

test('accounting: imbalance and cross-period double booking; atomic + lock prove conservation', () => {
  const p = getPreset('accounting');
  const r = checked(p);
  assert.deepEqual(status(r), { ledger_balances: 'broken', closed_period_frozen: 'broken', no_double_recognition: 'ambiguous', revenue_conserved: 'proven' });
  const imbalance = present(cx(r, 'ledger_balances').steps.at(-1)).state;
  assert.notEqual(imbalance.debits, imbalance.credits);
  const dbl = checked(p, { assumptions: { reverse_before_invoice: 'no' } });
  const booked = present(cx(dbl, 'no_double_recognition').steps.at(-1)).state;
  assert.equal(booked.rev_p1, 200, 'accrual and invoice both booked into period 1 after the close');
  assert.equal(booked.p1_closed, true);

  const atomicOnly = checked(p, { params: { atomic_reversal: true } });
  assert.equal(status(atomicOnly).ledger_balances, 'proven');
  assert.equal(status(atomicOnly).closed_period_frozen, 'broken');
  const fixed = checked(p, fixedOverrides(p));
  assert.equal(fixed.verdict, 'proven');
  assert.ok(fixed.branches[0].terminals > 0, 'the terminal conservation invariant was actually evaluated');
});

test('contract: overlapping cure and force-majeure clauses trigger an unintended fee', () => {
  const p = getPreset('contract');
  const r = checked(p);
  assert.deepEqual(status(r), { full_cure_window: 'broken', no_termination_during_fm: 'ambiguous', fee_only_on_termination: 'proven' });
  const end = present(cx(r, 'full_cure_window').steps.at(-1)).state;
  assert.equal(end.status, 'terminated');
  assert.equal(end.fee_owed, 25000);
  assert.ok(numeric(end.workable) < 3, 'terminated without a full workable cure window');
  assert.equal(end.fm_used, true);

  const tolled = checked(p, { params: { fm_tolls_cure: true } });
  assert.deepEqual(status(tolled), { full_cure_window: 'proven', no_termination_during_fm: 'ambiguous', fee_only_on_termination: 'proven' });
  assert.equal(checked(p, { params: { fm_tolls_cure: true }, assumptions: { fm_bars_termination: 'yes' } }).verdict, 'proven');
  assert.equal(checked(p, { params: { fm_tolls_cure: true }, assumptions: { fm_bars_termination: 'no' } }).verdict, 'broken');
});
