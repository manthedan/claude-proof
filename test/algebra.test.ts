import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { IR } from '../shared/types.ts';
import { cloneIR, normalizeIR } from '../shared/ir.ts';
import { verify } from '../shared/solver.ts';
import { generateZ3 } from '../shared/codegen.ts';
import { diffIR, mustReach, reconcile, type BackendResult, type ReconcileVerdict, type TraceStep } from '../shared/algebra.ts';
import { getCase } from '../evals/cases.ts';
import { getStressCase } from '../evals/stress-cases.ts';
import { findPython, runPython } from '../scripts/python-env.ts';
import { present } from './helpers.ts';

const py = findPython();
const SKIP_Z3 = !(py && py.z3) ? 'z3-solver not installed' : false;

const DUMMY_WITNESS: TraceStep[] = [
  { index: 0, actionId: null, actionLabel: null, state: { x: 0 }, changed: [] },
  { index: 1, actionId: 'step', actionLabel: 'Step', state: { x: 1 }, changed: ['x'] },
];

// ---------------------------------------------------------------------------
// 1. reconcile() — exhaustive pairwise lattice + soundness edges
// ---------------------------------------------------------------------------

test('reconcile() satisfies the full 5x5 pairwise verdict matrix and soundness basis rules', () => {
  const canonical: Record<ReconcileVerdict, BackendResult> = {
    proven: { backend: 'z3-kinduction', verdict: 'proven', basis: 'inductive' },
    broken: { backend: 'js-bfs', verdict: 'broken', basis: 'exhaustive', witness: DUMMY_WITNESS },
    ambiguous: { backend: 'js-bfs', verdict: 'ambiguous', basis: 'exhaustive' },
    bounded: { backend: 'js-bfs', verdict: 'bounded', basis: 'bounded' },
    incomplete: { backend: 'python-hypothesis', verdict: 'incomplete', basis: 'sampled' },
  };
  const expected: Record<ReconcileVerdict, Record<ReconcileVerdict, ReconcileVerdict | 'disagreement'>> = {
    proven:     { proven: 'proven',       broken: 'disagreement', ambiguous: 'disagreement', bounded: 'proven',    incomplete: 'proven' },
    broken:     { proven: 'disagreement', broken: 'broken',       ambiguous: 'disagreement', bounded: 'broken',    incomplete: 'broken' },
    ambiguous:  { proven: 'disagreement', broken: 'disagreement', ambiguous: 'ambiguous',    bounded: 'ambiguous', incomplete: 'ambiguous' },
    bounded:    { proven: 'proven',       broken: 'broken',       ambiguous: 'ambiguous',    bounded: 'bounded',   incomplete: 'bounded' },
    incomplete: { proven: 'proven',       broken: 'broken',       ambiguous: 'ambiguous',    bounded: 'bounded',   incomplete: 'incomplete' },
  };

  const verdicts = Object.keys(canonical) as ReconcileVerdict[];
  for (const a of verdicts) {
    for (const b of verdicts) {
      const out = reconcile([canonical[a], canonical[b]]);
      assert.equal(out.verdict, expected[a][b], `pair (${a}, ${b})`);
      assert.equal(out.results.length, 2);
      assert.ok(out.reason.length > 0);
    }
  }

  // Concrete sound counterexample contradicts ANY proven result (even non-inductive/bounded proven).
  const contra = reconcile([
    { backend: 'python-hypothesis', verdict: 'broken', basis: 'sampled', witness: DUMMY_WITNESS },
    { backend: 'z3-bmc', verdict: 'proven', basis: 'bounded' },
  ]);
  assert.equal(contra.verdict, 'disagreement');
  assert.deepEqual(contra.witness, DUMMY_WITNESS);

  // js-bfs bounded + z3-kinduction proven (inductive) cleanly reconciles to proven.
  const upgraded = reconcile([
    { backend: 'js-bfs', verdict: 'bounded', basis: 'bounded' },
    { backend: 'z3-kinduction', verdict: 'proven', basis: 'inductive' },
  ]);
  assert.equal(upgraded.verdict, 'proven');

  // bounded + sampled NEVER upgrades to proven, even if a misconfigured backend claims proven with bounded/sampled basis.
  assert.equal(reconcile([
    { backend: 'js-bfs', verdict: 'bounded', basis: 'bounded' },
    { backend: 'python-hypothesis', verdict: 'incomplete', basis: 'sampled' },
  ]).verdict, 'bounded');
  assert.equal(reconcile([
    { backend: 'z3-bmc', verdict: 'proven', basis: 'bounded' },
    { backend: 'python-hypothesis', verdict: 'proven', basis: 'sampled' },
  ]).verdict, 'bounded');
  assert.equal(reconcile([
    { backend: 'python-hypothesis', verdict: 'proven', basis: 'sampled' },
  ]).verdict, 'incomplete');

  // Empty result list returns incomplete.
  assert.equal(reconcile([]).verdict, 'incomplete');
});

// ---------------------------------------------------------------------------
// 2. mustReach() — reachable, unreachable, inconclusive, and real fixed models
// ---------------------------------------------------------------------------

test('mustReach() handles reachable, unreachable, and inconclusive outcomes soundly', () => {
  const counterIr = normalizeIR({
    id: 'reach_counter', title: 'Reach counter', depth: 5,
    sourceClauses: [{ id: 'c1', text: 'Counter counts up from 0 to 4.' }],
    vars: [{ name: 'n', type: 'int', init: 0, min: 0, max: 4, label: 'Count' }],
    actions: [{ id: 'inc', label: 'Inc', clauseId: 'c1', guardExpr: 'n < 4', effects: [{ var: 'n', expr: 'n + 1' }] }],
    invariants: [{ id: 'ok', name: 'Ok', kind: 'state', clauseId: 'c1', english: 'n <= 4', expr: 'n <= 4' }],
  }) as IR;

  // Reachable within depth.
  const r1 = mustReach(counterIr, 'n == 3');
  assert.equal(r1.status, 'reachable');
  assert.deepEqual(r1.witness.steps.slice(1).map((s) => s.actionId), ['inc', 'inc', 'inc']);
  assert.equal(r1.witness.steps.at(-1)?.state.n, 3);

  // Unreachable exhaustively (closed state space, zero errors/clipping).
  const r2 = mustReach(counterIr, 'n == 5');
  assert.equal(r2.status, 'unreachable');

  // Inconclusive due to depth cutoff before goal can be reached.
  const r3 = mustReach(counterIr, 'n == 4', { depth: 2 });
  assert.equal(r3.status, 'inconclusive');
  assert.match(r3.reason, /Depth bound/i);

  // Inconclusive due to range clipping hiding deeper states.
  const clippedIr = normalizeIR({
    id: 'clipped_reach', title: 'Clipped', depth: 6,
    sourceClauses: [{ id: 'c1', text: 'Increment without guard.' }],
    vars: [{ name: 'n', type: 'int', init: 0, min: 0, max: 2, label: 'N' }],
    actions: [{ id: 'inc', label: 'Inc', clauseId: 'c1', guardExpr: 'true', effects: [{ var: 'n', expr: 'n + 1' }] }],
    invariants: [{ id: 'ok', name: 'Ok', kind: 'state', clauseId: 'c1', english: 'n <= 2', expr: 'n <= 2' }],
  }) as IR;
  const r4 = mustReach(clippedIr, 'n == 5');
  assert.equal(r4.status, 'inconclusive');
  assert.match(r4.reason, /domain|range/i);

  // Inconclusive due to runtime evaluation error (division by zero).
  const r5 = mustReach(counterIr, '1 / n == 1');
  assert.equal(r5.status, 'inconclusive');

  // Inconclusive on malformed expression.
  const r6 = mustReach(counterIr, 'nonexistent_var == 1');
  assert.equal(r6.status, 'inconclusive');

  // Codex P2-6 repro: invalid original input IR (e.g. unknown_name in original invariant) must be rejected as inconclusive, never reachable.
  const invalidOrig = cloneIR(counterIr);
  invalidOrig.invariants[0].expr = 'unknown_name > 0';
  const r7 = mustReach(invalidOrig, 'n == 3');
  assert.equal(r7.status, 'inconclusive');
  assert.equal(r7.statesExplored, 0);
  assert.match(r7.reason, /Invalid input IR|unknown_name/i);
});

test('mustReach() confirms core goal states on benefits-fixed, payments-fixed, lease-fixed, and fixed benefits-fairness', () => {
  const benefitsFixed = present(getCase('benefits-fixed')).ir;
  const bGoal = mustReach(benefitsFixed, 'assessed && wage == max_wage && hours == 200');
  assert.equal(bGoal.status, 'reachable');
  assert.ok(bGoal.witness.steps.length > 1);

  const paymentsFixed = present(getCase('payments-fixed')).ir;
  const pGoal = mustReach(paymentsFixed, "status == 'refunded' && refunds_applied == 1");
  assert.equal(pGoal.status, 'reachable');
  assert.deepEqual(pGoal.witness.steps.slice(1).map((s) => s.actionId), ['pay', 'request_refund', 'webhook_refund_succeeded']);

  const leaseFixed = present(getStressCase('lease-fixed')).ir;
  const lGoal = mustReach(leaseFixed, 'storage_epoch == 2');
  assert.equal(lGoal.status, 'reachable');

  // Fixed version of benefits-fairness-broken: appeal verification reopens interp_dec for re-adjudication.
  const fairnessFixed = cloneIR(present(getStressCase('benefits-fairness-broken')).ir);
  const appealAct = present(fairnessFixed.actions.find((a) => a.id === 'verify_interp_on_appeal'));
  appealAct.effects.push({ var: 'interp_dec', expr: "'open'" });
  const checkedFair = verify(fairnessFixed);
  assert.equal(checkedFair.ok, true);
  assert.equal(checkedFair.verdict, 'proven');
  const fGoal = mustReach(fairnessFixed, "appeal_closed && en_dec == 'grant' && interp_dec == 'grant'");
  assert.equal(fGoal.status, 'reachable');
  assert.equal(fGoal.witness.steps.at(-1)?.state.appeal_closed, true);
  assert.equal(fGoal.witness.steps.at(-1)?.state.en_dec, 'grant');
  assert.equal(fGoal.witness.steps.at(-1)?.state.interp_dec, 'grant');
});

// ---------------------------------------------------------------------------
// 3. diffIR() — equivalence, minimal state/guard divergence, incompatibility
// ---------------------------------------------------------------------------

test('diffIR() finds minimal divergence on lease-misfix vs lease-fixed and agent-approval-misfix vs fixed, and proves a vs a equivalent', () => {
  const leaseMisfix = present(getStressCase('lease-misfix')).ir;
  const leaseFixed = present(getStressCase('lease-fixed')).ir;
  const leaseDiff = diffIR(leaseMisfix, leaseFixed);
  assert.equal(leaseDiff.status, 'diverges');
  assert.equal(leaseDiff.divergenceKind, 'state');
  // Diverges on step 1 (acquire_a/acquire_b): storage_epoch stays 0 in misfix vs 1 in fixed.
  assert.equal(leaseDiff.witness.steps.length, 2);
  const lastLease = leaseDiff.witness.steps.at(-1)!.state;
  assert.equal(lastLease.a_storage_epoch, 0);
  assert.equal(lastLease.b_storage_epoch, 1);

  const agentMisfix = present(getStressCase('agent-approval-misfix')).ir;
  const agentFixed = present(getStressCase('agent-approval-fixed')).ir;
  const agentDiff = diffIR(agentMisfix, agentFixed);
  assert.equal(agentDiff.status, 'diverges');
  assert.equal(agentDiff.divergenceKind, 'state');
  // Shortest divergence: request_approval -> revise_target (approval stays 'requested' vs reset to 'none').
  assert.deepEqual(agentDiff.witness.steps.slice(1).map((s) => s.actionId), ['request_approval', 'revise_target']);
  const lastAgent = agentDiff.witness.steps.at(-1)!.state;
  assert.equal(lastAgent.a_approval, 'requested');
  assert.equal(lastAgent.b_approval, 'none');

  // Identical IRs are exhaustively equivalent.
  const sameAgent = diffIR(agentFixed, agentFixed);
  assert.equal(sameAgent.status, 'equivalent');
  assert.ok(sameAgent.statesExplored > 1);

  const sameLease = diffIR(leaseFixed, leaseFixed);
  assert.equal(sameLease.status, 'equivalent');
  assert.ok(sameLease.statesExplored > 1);
});

test('diffIR() detects guard divergence, colliding params, bounded horizon, and too_large / incompatible specs', () => {
  const base = normalizeIR({
    id: 'g_a', title: 'Guard A', depth: 6,
    sourceClauses: [{ id: 'c1', text: 'Counter increments up to limit.' }],
    vars: [{ name: 'x', type: 'int', init: 0, min: 0, max: 5, label: 'X' }],
    params: [{ name: 'limit', label: 'Limit', type: 'int', value: 2, min: 1, max: 5, step: 1, clauseId: 'c1' }],
    actions: [{ id: 'inc', label: 'Inc', clauseId: 'c1', guardExpr: 'x < limit', effects: [{ var: 'x', expr: 'x + 1' }] }],
    invariants: [{ id: 'ok', name: 'Ok', kind: 'state', clauseId: 'c1', english: 'x <= 5', expr: 'x <= 5' }],
  }) as IR;
  const higherLimit = cloneIR(base);
  higherLimit.id = 'g_b';
  higherLimit.params[0].value = 3;

  // Colliding param `limit` (2 vs 3) is prefixed cleanly and triggers guard divergence at x == 2!
  const guardDiff = diffIR(base, higherLimit);
  assert.equal(guardDiff.status, 'diverges');
  assert.equal(guardDiff.divergenceKind, 'guard');
  assert.deepEqual(guardDiff.witness.steps.slice(1).map((s) => s.actionId), ['inc', 'inc']);
  assert.equal(guardDiff.witness.steps.at(-1)?.state.a_x, 2);
  assert.equal(guardDiff.witness.steps.at(-1)?.state.b_x, 2);

  // Codex P2-4 repro: guard disagreement is caught as a state invariant even when side A's effect clips!
  const clipA = normalizeIR({
    id: 'clip_guard_a', title: 'Clip A', depth: 4,
    sourceClauses: [{ id: 'c1', text: 'Go sets x to 9 (clips on [0,8]).' }],
    vars: [{ name: 'x', type: 'int', init: 0, min: 0, max: 8, label: 'X' }],
    actions: [{ id: 'go', label: 'Go', clauseId: 'c1', guardExpr: 'true', effects: [{ var: 'x', expr: '9' }] }],
    invariants: [{ id: 'ok', name: 'Ok', kind: 'state', clauseId: 'c1', english: 'x <= 8', expr: 'x <= 8' }],
  }) as IR;
  const clipB = normalizeIR({
    id: 'clip_guard_b', title: 'Clip B', depth: 4,
    sourceClauses: [{ id: 'c1', text: 'Go is disabled.' }],
    vars: [{ name: 'x', type: 'int', init: 0, min: 0, max: 8, label: 'X' }],
    actions: [{ id: 'go', label: 'Go', clauseId: 'c1', guardExpr: 'false', effects: [] }],
    invariants: [{ id: 'ok', name: 'Ok', kind: 'state', clauseId: 'c1', english: 'x <= 8', expr: 'x <= 8' }],
  }) as IR;
  const clipGuardDiff = diffIR(clipA, clipB);
  assert.equal(clipGuardDiff.status, 'diverges');
  assert.equal(clipGuardDiff.divergenceKind, 'guard');
  assert.equal(clipGuardDiff.witness.steps.length, 1);

  // Codex P2-5a repro: colliding param chains (pa_a_p, a_a_p, a_p, p) allocate guaranteed-unique names cleanly.
  const chainA = normalizeIR({
    id: 'chain_a', title: 'Chain A', depth: 4,
    sourceClauses: [{ id: 'c1', text: 'Colliding param chain.' }],
    vars: [{ name: 'x', type: 'int', init: 0, min: 0, max: 10, label: 'X' }],
    params: [
      { name: 'pa_a_p', label: 'P1', type: 'int', value: 1, min: 0, max: 10, step: 1, clauseId: 'c1' },
      { name: 'a_a_p', label: 'P2', type: 'int', value: 2, min: 0, max: 10, step: 1, clauseId: 'c1' },
      { name: 'a_p', label: 'P3', type: 'int', value: 3, min: 0, max: 10, step: 1, clauseId: 'c1' },
      { name: 'p', label: 'P4', type: 'int', value: 4, min: 0, max: 10, step: 1, clauseId: 'c1' },
    ],
    actions: [{ id: 'inc', label: 'Inc', clauseId: 'c1', guardExpr: 'x < p && pa_a_p >= 0 && a_a_p >= 0 && a_p >= 0', effects: [{ var: 'x', expr: 'x + 1' }] }],
    invariants: [{ id: 'ok', name: 'Ok', kind: 'state', clauseId: 'c1', english: 'x <= 10', expr: 'x <= 10' }],
  }) as IR;
  const chainB = cloneIR(chainA);
  chainB.id = 'chain_b';
  chainB.params[3].value = 5;
  const chainDiff = diffIR(chainA, chainB);
  assert.equal(chainDiff.status, 'diverges');
  assert.equal(chainDiff.divergenceKind, 'guard');

  // Codex P2-5b repro: synthesized product expression exceeding MAX_EXPR_LENGTH returns `too_large` instead of `invalid`.
  const longGuard = Array.from({ length: 300 }, () => '(x >= 0)').join(' && '); // ~3300 chars (< 4000 alone, > 4000 when combined)
  const longA = normalizeIR({
    id: 'long_a', title: 'Long A', depth: 3,
    sourceClauses: [{ id: 'c1', text: 'Long guard.' }],
    vars: [{ name: 'x', type: 'int', init: 0, min: 0, max: 2, label: 'X' }],
    actions: [{ id: 'go', label: 'Go', clauseId: 'c1', guardExpr: longGuard, effects: [{ var: 'x', expr: 'x < 2 ? x + 1 : 2' }] }],
    invariants: [{ id: 'ok', name: 'Ok', kind: 'state', clauseId: 'c1', english: 'x <= 2', expr: 'x <= 2' }],
  }) as IR;
  const longDiff = diffIR(longA, longA);
  assert.equal(longDiff.status, 'incompatible');
  assert.equal(longDiff.code, 'too_large');

  // Bounded diff when depth stops before closure.
  const gateIr = present(getStressCase('deployment-gate-k-inductive')).ir;
  const boundedDiff = diffIR(gateIr, gateIr, { depth: 4 });
  assert.equal(boundedDiff.status, 'bounded');

  // Too many combined variables (> 16) returns structured incompatible / too_large without crashing.
  const nineVars = (id: string) => normalizeIR({
    id, title: id, depth: 3,
    sourceClauses: [{ id: 'c1', text: 'Nine flags.' }],
    vars: Array.from({ length: 9 }, (_, i) => ({ name: `v${i}`, type: 'bool', init: false, label: `V${i}` })),
    actions: [{ id: 'flip', label: 'Flip', clauseId: 'c1', guardExpr: '!v0', effects: [{ var: 'v0', expr: 'true' }] }],
    invariants: [{ id: 'ok', name: 'Ok', kind: 'state', clauseId: 'c1', english: 'ok', expr: 'v0 || !v0' }],
  }) as IR;
  const tooLarge = diffIR(nineVars('big_a'), nineVars('big_b'));
  assert.equal(tooLarge.status, 'incompatible');
  assert.equal(tooLarge.code, 'too_large');

  // Disjoint action IDs returns incompatible / mismatch.
  const otherAct = cloneIR(base);
  otherAct.actions[0].id = 'different_action';
  const disjoint = diffIR(base, otherAct);
  assert.equal(disjoint.status, 'incompatible');
  assert.equal(disjoint.code, 'mismatch');
});

test('Astra repro: diffIR() detects weakened/modified invariants, added/removed invariants, and kind changes', () => {
  const base = normalizeIR({
    id: 'inv_a', title: 'Inv A', depth: 6,
    sourceClauses: [{ id: 'c1', text: 'Submit sets x; x must stay false.' }],
    vars: [{ name: 'x', type: 'bool', init: false, label: 'X' }],
    actions: [{ id: 'submit', label: 'Submit', clauseId: 'c1', guardExpr: '!x', effects: [{ var: 'x', expr: 'true' }] }],
    invariants: [{ id: 'no_x', name: 'No X', kind: 'state', clauseId: 'c1', english: 'x stays false', expr: '!x' }],
  }) as IR;

  // 1. Astra's exact repro: weakening `!x` to `x || !x` must diverge with divergenceKind='invariant', NEVER equivalent!
  const weakened = cloneIR(base);
  weakened.id = 'inv_b';
  weakened.invariants[0].expr = 'x || !x';
  const weakDiff = diffIR(base, weakened);
  assert.equal(weakDiff.status, 'diverges');
  assert.equal(weakDiff.divergenceKind, 'invariant');
  assert.equal(weakDiff.invariantId, 'no_x');
  assert.ok(weakDiff.witness);
  assert.deepEqual(weakDiff.witness.steps.slice(1).map((s) => s.actionId), ['submit']);

  // 2. Removed / added invariant diverges with divergenceKind='invariant'.
  const extraInv = cloneIR(base);
  extraInv.invariants.push({ id: 'extra', name: 'Extra', kind: 'state', clauseId: 'c1', english: 'x or !x', expr: 'x || !x' });
  const addedDiff = diffIR(base, extraInv);
  assert.equal(addedDiff.status, 'diverges');
  assert.equal(addedDiff.divergenceKind, 'invariant');
  assert.equal(addedDiff.invariantId, 'extra');
  assert.match(addedDiff.detail, /missing in spec A/i);

  const removedDiff = diffIR(extraInv, base);
  assert.equal(removedDiff.status, 'diverges');
  assert.equal(removedDiff.divergenceKind, 'invariant');
  assert.equal(removedDiff.invariantId, 'extra');
  assert.match(removedDiff.detail, /missing in spec B/i);

  // 3. Kind change (state -> terminal) diverges with divergenceKind='invariant'.
  const kindChanged = cloneIR(base);
  kindChanged.invariants[0].kind = 'terminal';
  const kindDiff = diffIR(base, kindChanged);
  assert.equal(kindDiff.status, 'diverges');
  assert.equal(kindDiff.divergenceKind, 'invariant');
  assert.equal(kindDiff.invariantId, 'no_x');
  assert.match(kindDiff.detail, /changed kind/i);

  // 4. Step invariant divergence is detected too.
  const stepA = normalizeIR({
    id: 'step_a', title: 'Step A', depth: 4,
    sourceClauses: [{ id: 'c1', text: 'Counter increments.' }],
    vars: [{ name: 'n', type: 'int', init: 0, min: 0, max: 3, label: 'N' }],
    actions: [{ id: 'inc', label: 'Inc', clauseId: 'c1', guardExpr: 'n < 3', effects: [{ var: 'n', expr: 'n + 1' }] }],
    invariants: [{ id: 'delta', name: 'Delta', kind: 'step', clauseId: 'c1', english: 'delta 0', expr: 'next_n == prev_n' }],
  }) as IR;
  const stepB = cloneIR(stepA);
  stepB.invariants[0].expr = 'next_n == prev_n + 1';
  const stepDiff = diffIR(stepA, stepB);
  assert.equal(stepDiff.status, 'diverges');
  assert.equal(stepDiff.divergenceKind, 'invariant');
  assert.equal(stepDiff.invariantId, 'delta');
  assert.ok(stepDiff.witness);
  assert.deepEqual(stepDiff.witness.steps.slice(1).map((s) => s.actionId), ['inc']);
});

// ---------------------------------------------------------------------------
// 4. deployment-gate-k-inductive — JS bounded + Z3 k=1 inconclusive + Z3 k=2 proven
// ---------------------------------------------------------------------------

test('deployment-gate-k-inductive: JS BFS is bounded, Z3 k=1 is inconclusive, Z3 k=2 proves unboundedly, and reconcile() yields proven', { skip: SKIP_Z3 }, () => {
  const ir = present(getStressCase('deployment-gate-k-inductive')).ir;
  const jsRes = verify(ir);
  assert.equal(jsRes.ok, true);
  assert.equal(jsRes.verdict, 'bounded');
  assert.equal(jsRes.depthTruncated, true);
  assert.equal(jsRes.rangeClipped, false);
  assert.equal(jsRes.exhaustive, false);
  assert.equal(jsRes.invariants[0].status, 'bounded');

  const dir = mkdtempSync(path.join(tmpdir(), 'claude-proof-kind2-'));
  try {
    const z3Src = generateZ3(ir);
    // 1. With INDUCTIVE_MAX_K = 1 only, Z3 must remain bounded (spurious (staged, false) -> (serving, false) blocks 1-induction).
    const k1Src = z3Src.replace('INDUCTIVE_MAX_K = 3', 'INDUCTIVE_MAX_K = 1');
    assert.notEqual(k1Src, z3Src);
    writeFileSync(path.join(dir, 'model_z3_k1.py'), k1Src);
    const r1 = runPython(py!, ['model_z3_k1.py'], { cwd: dir });
    assert.equal(r1.ok, true, r1.stdout + r1.stderr);
    const out1 = JSON.parse(present(/^RESULT (.*)$/m.exec(r1.stdout))[1]);
    assert.equal(out1.verdicts.serving_requires_eval, 'bounded', 'k=1 induction alone must be inconclusive');
    assert.deepEqual(out1.inductive, {});

    // 2. With default INDUCTIVE_MAX_K = 3, Z3 proves PROVEN (2-inductive, unbounded)!
    writeFileSync(path.join(dir, 'model_z3.py'), z3Src);
    const r2 = runPython(py!, ['model_z3.py'], { cwd: dir });
    assert.equal(r2.ok, true, r2.stdout + r2.stderr);
    assert.match(r2.stdout, /PROVEN \(2-inductive, unbounded\)\s+serving_requires_eval/);
    const out2 = JSON.parse(present(/^RESULT (.*)$/m.exec(r2.stdout))[1]);
    assert.equal(out2.agrees, true);
    assert.equal(out2.verdicts.serving_requires_eval, 'proven');
    assert.equal(out2.inductive.serving_requires_eval, 2);

    // 3. Reconciling JS BFS (bounded) + Z3 2-induction (proven/inductive) yields proven!
    const rec = reconcile([
      { backend: 'js-bfs', verdict: jsRes.verdict as ReconcileVerdict, basis: 'bounded' },
      { backend: 'z3-kinduction', verdict: out2.verdicts.serving_requires_eval, basis: 'inductive' },
    ]);
    assert.equal(rec.verdict, 'proven');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex P2-5 repro: partiallyBroken JS BFS + Z3 inductive ambiguous reconciles cleanly to ambiguous (loose || n < 3)', () => {
  const W = [{ index: 0, actionId: null, actionLabel: null, state: { n: 0 }, changed: [] }];
  // Unit lattice check: partiallyBroken bounded JS + inductive ambiguous -> ambiguous (never disagreement).
  const refRec = reconcile([
    { backend: 'js-bfs', verdict: 'broken', basis: 'bounded', partiallyBroken: true, witness: W },
    { backend: 'z3-kinduction', verdict: 'ambiguous', basis: 'inductive' },
  ]);
  assert.equal(refRec.verdict, 'ambiguous');
  assert.deepEqual(refRec.witness, W);

  // Exhaustive broken or non-partial broken + ambiguous STILL yields disagreement.
  assert.equal(reconcile([
    { backend: 'js-bfs', verdict: 'broken', basis: 'exhaustive', partiallyBroken: true, witness: W },
    { backend: 'z3-kinduction', verdict: 'ambiguous', basis: 'inductive' },
  ]).verdict, 'disagreement');
  assert.equal(reconcile([
    { backend: 'js-bfs', verdict: 'broken', basis: 'bounded', witness: W },
    { backend: 'z3-kinduction', verdict: 'ambiguous', basis: 'inductive' },
  ]).verdict, 'disagreement');
  assert.equal(reconcile([
    { backend: 'js-bfs', verdict: 'broken', basis: 'bounded', partiallyBroken: true, witness: W },
    { backend: 'z3-bmc', verdict: 'ambiguous', basis: 'bounded' },
  ]).verdict, 'disagreement');

  // Full JS + Z3 k-induction repro (`loose || n < 3`):
  // When loose=true: `inc` reaches n=4 violating `n <= 3`.
  // When loose=false: `n` stays <= 3 while `step` counts up to 100000 -> JS BFS hits depth bound (partiallyBroken!),
  // while Z3 k-induction proves `n <= 3` unboundedly on the loose=false branch -> ambiguous!
  const ir = normalizeIR({
    id: 'loose_partial_broken', title: 'Loose vs bounded cap', depth: 8,
    sourceClauses: [{ id: 'c1', text: 'Counter increments up to 3 (or unboundedly if loose); ticks advance up to 100000; n must stay <= 3.' }],
    unsupportedClauses: [],
    vars: [
      { name: 'n', type: 'int', init: 0, min: 0, max: 100, label: 'N', clauseId: 'c1' },
      { name: 'step', type: 'int', init: 0, min: 0, max: 100000, label: 'Step', clauseId: 'c1' },
    ],
    params: [],
    assumptions: [
      { id: 'loose', clauseId: 'c1', label: 'Loose cap', question: 'May n exceed 3?', yesLabel: 'Yes.', noLabel: 'No.', lean: true },
    ],
    actions: [
      { id: 'inc', label: 'Inc', clauseId: 'c1', guardExpr: '(loose || n < 3) && n < 100', effects: [{ var: 'n', expr: 'n + 1' }] },
      { id: 'tick', label: 'Tick', clauseId: 'c1', guardExpr: 'step < 100000', effects: [{ var: 'step', expr: 'step + 1' }] },
    ],
    invariants: [
      { id: 'cap', name: 'N <= 3', kind: 'state', english: 'n <= 3', clauseId: 'c1', expr: 'n <= 3' },
    ],
  }) as IR;

  const jsRes = verify(ir);
  assert.equal(jsRes.ok, true);
  assert.equal(jsRes.verdict, 'broken');
  assert.equal(jsRes.exhaustive, false);
  assert.equal(jsRes.depthTruncated, true);
  assert.equal(jsRes.invariants[0].status, 'broken');
  assert.equal(jsRes.invariants[0].brokenIn, 1);
  assert.equal(jsRes.invariants[0].branches, 2);

  if (!SKIP_Z3) {
    const dir = mkdtempSync(path.join(tmpdir(), 'claude-proof-p2-5-'));
    try {
      writeFileSync(path.join(dir, 'model_z3.py'), generateZ3(ir));
      const r = runPython(py!, ['model_z3.py', '--inductive'], { cwd: dir });
      assert.equal(r.ok, true, r.stdout + r.stderr);
      const out = JSON.parse(present(/^RESULT (.*)$/m.exec(r.stdout))[1]);
      assert.equal(out.agrees, true);
      assert.equal(out.verdicts.cap, 'ambiguous');
      assert.ok(Object.hasOwn(out.inductive, 'cap'));
      const rec = reconcile([
        {
          backend: 'js-bfs',
          verdict: jsRes.invariants[0].status as ReconcileVerdict,
          basis: 'bounded',
          partiallyBroken: true,
          witness: jsRes.invariants[0].violation?.steps,
        },
        { backend: 'z3-kinduction', verdict: out.verdicts.cap, basis: 'inductive' },
      ]);
      assert.equal(rec.verdict, 'ambiguous');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('Codex P2-11 repro: mustReach replays clean prefix witness even when a later unrelated step in the branch has division by zero', () => {
  const ir = normalizeIR({
    id: 'reach_div_zero', title: 'Reach before div zero', depth: 4,
    sourceClauses: [{ id: 'c1', text: 'Counter increments; bad action divides by 1 - n.' }],
    unsupportedClauses: [],
    vars: [{ name: 'n', type: 'int', init: 0, min: 0, max: 2, label: 'N', clauseId: 'c1' }],
    params: [],
    assumptions: [],
    actions: [
      { id: 'inc', label: 'Increment', clauseId: 'c1', guardExpr: 'n < 2', effects: [{ var: 'n', expr: 'n + 1' }] },
      { id: 'bad', label: 'Bad division', clauseId: 'c1', guardExpr: 'n >= 1', effects: [{ var: 'n', expr: '1 / (1 - n)' }] },
    ],
    invariants: [{ id: 'bound', name: 'Bound', kind: 'state', english: 'n <= 2', clauseId: 'c1', expr: 'n <= 2' }],
  }) as IR;

  // n == 0 holds immediately at initial state (0 steps) with clean prefix replay despite later 1/(1-n) error at n == 1!
  const reach0 = mustReach(ir, 'n == 0');
  assert.equal(reach0.status, 'reachable', 'clean initial witness must not be discarded due to a later unrelated div-by-zero');
  assert.equal(reach0.witness.steps.length, 1);
  assert.equal(reach0.witness.steps[0].state.n, 0);

  // n == 1 is reached cleanly in 1 step via `inc` before `bad` ever fires!
  const reach1 = mustReach(ir, 'n == 1');
  assert.equal(reach1.status, 'reachable', 'clean 1-step prefix witness must succeed despite unrelated div-by-zero action');
  assert.deepEqual(reach1.witness.steps.slice(1).map((s) => s.actionId), ['inc']);
  assert.equal(reach1.witness.steps.at(-1)?.state.n, 1);

  // Unreachable property in a tainted branch still stays inconclusive (soundness preserved).
  const unreach = mustReach(ir, 'n == 99');
  assert.equal(unreach.status, 'inconclusive');
});

test('Fable #4 repro: mustReach rejects injected/unbalanced and non-boolean expressions standalone', () => {
  const ir = normalizeIR({
    id: 'inject_guard', title: 'Inject guard', depth: 4,
    sourceClauses: [{ id: 'c1', text: 'Counter increments up to 3.' }],
    vars: [{ name: 'n', type: 'int', init: 0, min: 0, max: 3, label: 'N', clauseId: 'c1' }],
    actions: [{ id: 'inc', label: 'Inc', clauseId: 'c1', guardExpr: 'n < 3', effects: [{ var: 'n', expr: 'n + 1' }] }],
    invariants: [{ id: 'ok', name: 'Ok', kind: 'state', clauseId: 'c1', english: 'n <= 3', expr: 'n <= 3' }],
  }) as IR;

  // Exact Fable #4 injection repros: neither may escape `!(...)` to return reachable or unreachable!
  const inj1 = mustReach(ir, 'false) && (false');
  assert.equal(inj1.status, 'inconclusive');
  assert.equal(inj1.statesExplored, 0);
  assert.ok(inj1.error && inj1.error.length > 0, 'malformed injected expr sets error');

  const inj2 = mustReach(ir, 'true) || (true');
  assert.equal(inj2.status, 'inconclusive');
  assert.equal(inj2.statesExplored, 0);
  assert.ok(inj2.error && inj2.error.length > 0, 'malformed injected expr sets error');

  // Non-boolean expression is also rejected cleanly before negation.
  const nonBool = mustReach(ir, 'n + 1');
  assert.equal(nonBool.status, 'inconclusive');
  assert.equal(nonBool.statesExplored, 0);
  assert.match(nonBool.error ?? '', /boolean/i);
});

test('Neon #3 repro: diffIR validates param overrides and rejects unknown or out-of-range overrides cleanly', () => {
  const ir = normalizeIR({
    id: 'diff_param_check', title: 'Param check', depth: 4,
    sourceClauses: [{ id: 'c1', text: 'Counter increments up to limit.' }],
    vars: [{ name: 'n', type: 'int', init: 0, min: 0, max: 5, label: 'N', clauseId: 'c1' }],
    params: [{ name: 'limit', label: 'Limit', type: 'int', value: 2, min: 1, max: 5, step: 1, clauseId: 'c1' }],
    actions: [{ id: 'inc', label: 'Inc', clauseId: 'c1', guardExpr: 'n < limit', effects: [{ var: 'n', expr: 'n + 1' }] }],
    invariants: [{ id: 'ok', name: 'Ok', kind: 'state', clauseId: 'c1', english: 'n <= 5', expr: 'n <= 5' }],
  }) as IR;

  const unknownParam = diffIR(ir, ir, { params: { limti: 3 } });
  assert.equal(unknownParam.status, 'incompatible');
  assert.equal(unknownParam.code, 'invalid');
  assert.match(unknownParam.reason, /unknown parameter override "limti"/i);

  const outOfRange = diffIR(ir, ir, { params: { limit: 999 } });
  assert.equal(outOfRange.status, 'incompatible');
  assert.equal(outOfRange.code, 'invalid');
  assert.match(outOfRange.reason, /outside \[1, 5\]/i);
});

test('diffIR() detects single-sided domain-clipping enabledness divergence as guard divergence instead of bounded', () => {
  const specA = normalizeIR({
    id: 'clip_diff_a', title: 'Wide counter', depth: 6,
    sourceClauses: [{ id: 'c1', text: 'Counter increments while below 5 (domain 0..5).' }],
    vars: [{ name: 'x', type: 'int', init: 0, min: 0, max: 5, label: 'X', clauseId: 'c1' }],
    actions: [{ id: 'inc', label: 'Inc', clauseId: 'c1', guardExpr: 'x < 5', effects: [{ var: 'x', expr: 'x + 1' }] }],
    invariants: [{ id: 'ok', name: 'Ok', kind: 'state', clauseId: 'c1', english: 'x >= 0', expr: 'x >= 0' }],
  }) as IR;
  const specB = normalizeIR({
    id: 'clip_diff_b', title: 'Tight counter', depth: 6,
    sourceClauses: [{ id: 'c1', text: 'Counter increments while below 5 (domain 0..2).' }],
    vars: [{ name: 'x', type: 'int', init: 0, min: 0, max: 2, label: 'X', clauseId: 'c1' }],
    actions: [{ id: 'inc', label: 'Inc', clauseId: 'c1', guardExpr: 'x < 5', effects: [{ var: 'x', expr: 'x + 1' }] }],
    invariants: [{ id: 'ok', name: 'Ok', kind: 'state', clauseId: 'c1', english: 'x >= 0', expr: 'x >= 0' }],
  }) as IR;

  const diff = diffIR(specA, specB);
  assert.equal(diff.status, 'diverges', 'single-sided domain clipping must diverge instead of returning bounded');
  assert.equal(diff.divergenceKind, 'guard');
  assert.deepEqual(diff.witness.steps.slice(1).map((s) => s.actionId), ['inc', 'inc']);
  assert.equal(diff.witness.steps.at(-1)?.state.a_x, 2);
  assert.equal(diff.witness.steps.at(-1)?.state.b_x, 2);
});

test('diffIR() uses exact rational integrality for high-precision literals instead of IEEE-754 Number.isInteger', () => {
  const makeCounter = (id: string, rhs: string) => normalizeIR({
    id, title: id, depth: 4,
    sourceClauses: [{ id: 'c1', text: `Set counter to ${rhs}.` }],
    vars: [{ name: 'x', type: 'int', init: 0, min: 0, max: 5, label: 'X', clauseId: 'c1' }],
    actions: [{ id: 'set', label: 'Set', clauseId: 'c1', guardExpr: 'true', effects: [{ var: 'x', expr: rhs }] }],
    invariants: [{ id: 'ok', name: 'Ok', kind: 'state', clauseId: 'c1', english: 'x >= 0', expr: 'x >= 0' }],
  }) as IR;

  // 1.00000000000000000001 rounds to 1 in IEEE-754 Number, so both literals and `/ 1` are
  // identically non-integer and domain-blocked: must NOT report a false guard divergence!
  // (Status stays 'bounded' rather than 'equivalent' because both sides clip on non-integer assignment.)
  const litNonInt = makeCounter('exact_lit', '1.00000000000000000001');
  const divNonInt = makeCounter('exact_div', '1.00000000000000000001 / 1');
  const sameBlocked = diffIR(litNonInt, divNonInt);
  assert.notEqual(sameBlocked.status, 'diverges', 'identically blocked high-precision non-integers must not falsely diverge');
  assert.equal(sameBlocked.status, 'bounded');

  // Conversely, comparing non-integer 1.00000000000000000001 against exact integer 1 MUST report guard divergence.
  const exactOne = makeCounter('exact_one', '1');
  const blockedVsEnabled = diffIR(litNonInt, exactOne);
  assert.equal(blockedVsEnabled.status, 'diverges');
  assert.equal(blockedVsEnabled.divergenceKind, 'guard');

  // Exact integer written with trailing decimal zeros (1.00000000000000000000) is equivalent to 1.
  const exactOneDec = makeCounter('exact_one_dec', '1.00000000000000000000');
  const equivOne = diffIR(exactOneDec, exactOne);
  assert.equal(equivOne.status, 'equivalent');
});
