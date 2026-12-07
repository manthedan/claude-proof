import { present, checked, fixture } from './helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { validateIR } from '../shared/ir.ts';
import { generateHandoff } from '../shared/codegen.ts';
import { findPython, runPython } from '../scripts/python-env.ts';
import {
  verify, findDistinguishingQuestion, checkVacuity, findSensitiveGuards, findAtomicFolds, checkSpecTeeth,
  proposeFix, applyEdits, describeEdit, createSimulator, replay, exploreGraph, narrate, MAX_STATES,
} from '../shared/solver.ts';

/** A small counter machine used throughout: add `step` until `limit`. */
function counter(extra = {}) {
  const ir = fixture({
    id: 'counter', title: 'Counter', depth: 12,
    sourceClauses: [{ id: 'c1', text: 'A counter goes up.' }],
    unsupportedClauses: [],
    vars: [{ name: 'n', type: 'int', init: 0, min: 0, max: 20, label: 'Count' }],
    params: [
      { name: 'limit', label: 'Limit', type: 'int', value: 5, min: 1, max: 10, step: 1, clauseId: 'c1' },
      { name: 'cap', label: 'Cap', type: 'int', value: 3, min: 1, max: 10, step: 1, clauseId: 'c1' },
    ],
    assumptions: [],
    actions: [{ id: 'inc', label: 'Increment', clauseId: 'c1', guardExpr: 'n < limit', effects: [{ var: 'n', expr: 'n + 1' }] }],
    invariants: [{ id: 'under_cap', name: 'Under cap', kind: 'state', english: 'n stays at or under cap', clauseId: 'c1', expr: 'n <= cap' }],
    ...extra,
  });
  return ir;
}

/** Two independent switches guarded by two open assumptions. */
function switches() {
  const ir = fixture({
    id: 'switches', title: 'Switches', depth: 6,
    sourceClauses: [{ id: 'c1', text: 'Two switches.' }], unsupportedClauses: [],
    vars: [{ name: 'a', type: 'bool', init: false, label: 'A' }, { name: 'b', type: 'bool', init: false, label: 'B' }],
    params: [],
    assumptions: [
      { id: 'allow_a', clauseId: 'c1', label: 'Allow A', question: 'May A be switched on?', yesLabel: 'A may be on.', noLabel: 'A stays off.', lean: false },
      { id: 'allow_b', clauseId: 'c1', label: 'Allow B', question: 'May B be switched on?', yesLabel: 'B may be on.', noLabel: 'B stays off.', lean: false },
    ],
    actions: [
      { id: 'on_a', label: 'Switch A on', clauseId: 'c1', guardExpr: 'allow_a && !a', effects: [{ var: 'a', expr: 'true' }] },
      { id: 'on_b', label: 'Switch B on', clauseId: 'c1', guardExpr: 'allow_b && !b', effects: [{ var: 'b', expr: 'true' }] },
    ],
    invariants: [
      { id: 'a_off', name: 'A off', kind: 'state', english: 'A is never on', clauseId: 'c1', expr: '!a' },
      { id: 'not_both', name: 'Not both', kind: 'state', english: 'A and B are never both on', clauseId: 'c1', expr: '!(a && b)' },
      { id: 'b_or_a', name: 'B implies A', kind: 'state', english: 'B is only on when A is', clauseId: 'c1', expr: '!b || a' },
      { id: 'always', name: 'Tautology-free sanity', kind: 'state', english: 'a or not a', clauseId: 'c1', expr: 'a || !a' },
    ],
  });
  return ir;
}

test('BFS finds the shortest counterexample for a broken state invariant', () => {
  const r = checked(counter());
  assert.equal(r.ok, true);
  const inv = r.invariants[0];
  assert.equal(inv.status, 'broken');
  assert.equal(present(inv.counterexample).steps.length, 5, 'init + 4 increments reaches n = 4 > cap');
  assert.deepEqual(present(inv.counterexample).steps.map((s) => s.state.n), [0, 1, 2, 3, 4]);
  assert.deepEqual(present(inv.counterexample).steps[4].changed, ['n']);
  assert.equal(present(inv.counterexample).steps[0].actionId, null);
  assert.equal(present(inv.counterexample).steps[1].actionId, 'inc');
  assert.equal(r.verdict, 'broken');
  assert.equal(r.statesExplored, 6);
  assert.equal(r.exhaustive, true);
  assert.equal(typeof r.ms, 'number');
});

test('parameter overrides flip the verdict; proofs are exhaustive when BFS closes', () => {
  const r = checked(counter(), { params: { limit: 3 } });
  assert.equal(r.invariants[0].status, 'proven');
  assert.equal(r.invariants[0].counterexample, null);
  assert.equal(r.exhaustive, true);
  assert.equal(r.verdict, 'proven');
});

test('the depth bound limits exploration and is reported honestly as bounded (never proven)', () => {
  const r = checked(counter(), { depth: 2 });
  assert.equal(r.invariants[0].status, 'bounded', 'n = 4 is beyond depth 2 so status is bounded, not proven');
  assert.equal(r.verdict, 'bounded');
  assert.equal(r.exhaustive, false, 'the search stopped at the depth horizon');
  assert.equal(r.depthTruncated, true);
  assert.ok(r.warnings.some((w) => w.code === 'depth_truncated'));
  assert.equal(r.depth, 2);
  assert.equal(r.statesExplored, 3);
});

test('step invariants see prev_/next_/action', () => {
  const ir = counter({
    invariants: [
      { id: 'small_steps', name: 'Small steps', kind: 'step', english: 'grows by one', clauseId: 'c1', expr: 'next_n - prev_n == 1' },
      { id: 'no_fourth', name: 'No fourth step', kind: 'step', english: 'never 3 -> 4', clauseId: 'c1', expr: "!(action == 'inc' && prev_n == 3)" },
      { id: 'bare_is_post', name: 'Bare name is post-state', kind: 'step', english: 'n means next_n', clauseId: 'c1', expr: 'n == next_n' },
    ],
  });
  const r = checked(ir);
  assert.deepEqual(r.invariants.map((v) => v.status), ['proven', 'broken', 'proven']);
  const cx = present(r.invariants[1].counterexample);
  assert.equal(cx.kind, 'step');
  assert.deepEqual(cx.steps.map((s) => s.state.n), [0, 1, 2, 3, 4]);
  assert.equal(cx.violatedAt, 4);
});

test('terminal invariants are checked only where no action is enabled', () => {
  const ir = counter({
    invariants: [
      { id: 'ends_at_limit', name: 'Ends at limit', kind: 'terminal', english: 'stops at limit', clauseId: 'c1', expr: 'n == limit' },
      { id: 'ends_at_cap', name: 'Ends at cap', kind: 'terminal', english: 'stops at cap', clauseId: 'c1', expr: 'n == cap' },
    ],
  });
  const r = checked(ir);
  assert.deepEqual(r.invariants.map((v) => v.status), ['proven', 'broken']);
  assert.equal(present(present(r.invariants[1].counterexample).steps.at(-1)).state.n, 5);
});

test('transitions that leave a variable range are disabled, reported, and downgrade proven to bounded', () => {
  const ir = counter();
  assert.ok(ir.vars[0].type === 'int');
  ir.vars[0].max = 2;
  const r = checked(ir);
  assert.equal(r.invariants[0].status, 'bounded', 'tight range clipping must never silently prove an invariant');
  assert.equal(r.verdict, 'bounded');
  assert.equal(r.exhaustive, false);
  assert.equal(r.rangeClipped, true);
  assert.equal(r.branches[0].rangeClipped, true);
  assert.equal(r.branches[0].sound, false);
  assert.ok(r.warnings.some((w) => w.code === 'range_clipped'));
  const vac = checkVacuity(ir);
  assert.ok(vac.issues.some((i) => i.code === 'range_clipped' && /"n"/.test(i.message)));

  // Widening the variable range reveals the real violation that tight clipping hid.
  ir.vars[0].max = 10;
  assert.equal(checked(ir).invariants[0].status, 'broken');
});

test('non-integer results are not written into int variables and mark rangeClipped', () => {
  const ir = counter({ actions: [{ id: 'half', label: 'Half', clauseId: 'c1', guardExpr: 'n < 3', effects: [{ var: 'n', expr: '(n + 1) / 2' }] }] });
  const r = checked(ir);
  assert.equal(r.statesExplored, 1, 'only (0+1)/2 = 0.5 is offered, which is not an integer');
  assert.equal(r.rangeClipped, true);
  assert.equal(r.branches[0].sound, false);
  assert.equal(r.verdict, 'bounded');
  assert.ok(r.warnings.some((w) => w.code === 'range_clipped' && /non-integer/.test(w.message)));
  assert.ok(checkVacuity(ir).issues.some((i) => i.code === 'range_clipped'));
});

test('Astra probe: near-integer rational 1 + 1/1e18 is rejected before float rounding and taints soundness', () => {
  const ir = fixture({
    id: 'astra_probe', title: 'Astra exact integrality probe', depth: 4,
    sourceClauses: [{ id: 'c1', text: 'Step sets n to 1 + 1/1e18.' }],
    unsupportedClauses: [],
    vars: [{ name: 'n', type: 'int', init: 0, min: 0, max: 2, label: 'N' }],
    params: [], assumptions: [],
    actions: [{ id: 'step', label: 'Step', clauseId: 'c1', guardExpr: 'n == 0', effects: [{ var: 'n', expr: '1 + 1 / (1000000000 * 1000000000)' }] }],
    invariants: [
      { id: 'reaches_one', name: 'Reaches 1', kind: 'terminal', english: 'ends at n == 1', clauseId: 'c1', expr: 'n == 1' },
      { id: 'stays_zero', name: 'Stays 0', kind: 'state', english: 'n stays 0', clauseId: 'c1', expr: 'n == 0' },
    ],
  });
  const r = checked(ir);
  assert.equal(r.statesExplored, 1, '1 + 1/1e18 must NOT round to integer 1');
  assert.equal(r.rangeClipped, true);
  assert.equal(r.branches[0].rangeClipped, true);
  assert.equal(r.branches[0].sound, false);
  assert.equal(r.branches[0].terminals, 0, 'clipping-induced deadlock is not a genuine terminal');
  assert.equal(r.invariants[0].status, 'bounded', 'clipped state must not fire a false terminal violation');
  assert.equal(r.invariants[1].status, 'bounded', 'state n == 0 must be bounded, never proven');
  assert.equal(r.verdict, 'bounded');
});

test('enum domain clipping sets rangeClipped, taints soundness, and never certifies proven', () => {
  const ir = fixture({
    id: 'enum_clip', title: 'Enum domain clipping', depth: 4,
    sourceClauses: [{ id: 'c1', text: 'Copy right color into left.' }],
    unsupportedClauses: [],
    vars: [
      { name: 'left', type: 'enum', values: ['red', 'blue'], init: 'red', label: 'Left' },
      { name: 'right', type: 'enum', values: ['green'], init: 'green', label: 'Right' },
    ],
    params: [], assumptions: [],
    actions: [{ id: 'copy', label: 'Copy', clauseId: 'c1', guardExpr: 'true', effects: [{ var: 'left', expr: 'right' }] }],
    invariants: [{ id: 'left_red', name: 'Left stays red', kind: 'state', english: 'left stays red', clauseId: 'c1', expr: "left == 'red'" }],
  });
  const r = checked(ir);
  assert.equal(r.statesExplored, 1);
  assert.equal(r.rangeClipped, true);
  assert.equal(r.branches[0].rangeClipped, true);
  assert.equal(r.branches[0].sound, false);
  assert.equal(r.branches[0].terminals, 0, 'enum-clipped deadlock is not a genuine terminal');
  assert.equal(r.invariants[0].status, 'bounded');
  assert.equal(r.verdict, 'bounded');
  assert.ok(r.warnings.some((w) => w.code === 'range_clipped' && /"green"/.test(w.message)));
});

test('clipping-induced and eval-error deadlocks are not classified as genuine terminal violations', () => {
  // Range-clipped counter: at n == 2, inc guard (n < 5) is true but blocked by max = 2.
  const clippedIr = fixture({
    id: 'clipped_terminal', title: 'Clipped terminal', depth: 6,
    sourceClauses: [{ id: 'c1', text: 'Count up to 5.' }],
    unsupportedClauses: [],
    vars: [{ name: 'n', type: 'int', init: 0, min: 0, max: 2, label: 'N' }],
    params: [], assumptions: [],
    actions: [{ id: 'inc', label: 'Inc', clauseId: 'c1', guardExpr: 'n < 5', effects: [{ var: 'n', expr: 'n + 1' }] }],
    invariants: [{ id: 'ends_at_five', name: 'Ends at 5', kind: 'terminal', english: 'ends at 5', clauseId: 'c1', expr: 'n == 5' }],
  });
  const rc = checked(clippedIr);
  assert.equal(rc.branches[0].terminals, 0);
  assert.equal(rc.invariants[0].status, 'bounded');

  // Eval-error deadlock: guard divides by zero at n == 0, so n == 0 is not a genuine terminal.
  const errIr = fixture({
    id: 'error_terminal', title: 'Error terminal', depth: 4,
    sourceClauses: [{ id: 'c1', text: 'Divide by n.' }],
    unsupportedClauses: [],
    vars: [{ name: 'n', type: 'int', init: 0, min: 0, max: 2, label: 'N' }],
    params: [], assumptions: [],
    actions: [{ id: 'div', label: 'Div', clauseId: 'c1', guardExpr: '10 / n > 1', effects: [{ var: 'n', expr: 'n + 1' }] }],
    invariants: [{ id: 'ends_at_two', name: 'Ends at 2', kind: 'terminal', english: 'ends at 2', clauseId: 'c1', expr: 'n == 2' }],
  });
  const re = checked(errIr);
  assert.equal(re.branches[0].terminals, 0);
  assert.equal(re.invariants[0].status, 'error');
});

test('Fable probe: non-integer bal := bal / 2 from 12 sets rangeClipped and never certifies n <= 2 proven', () => {
  const ir = fixture({
    id: 'fable_probe', title: 'Fable halving probe', depth: 10,
    sourceClauses: [{ id: 'c1', text: 'Halve balance while positive.' }],
    unsupportedClauses: [],
    vars: [
      { name: 'bal', type: 'int', init: 12, min: 0, max: 20, label: 'Balance' },
      { name: 'n', type: 'int', init: 0, min: 0, max: 10, label: 'Steps' },
    ],
    params: [], assumptions: [],
    actions: [{ id: 'halve', label: 'Halve', clauseId: 'c1', guardExpr: 'bal > 0', effects: [{ var: 'bal', expr: 'bal / 2' }, { var: 'n', expr: 'n + 1' }] }],
    invariants: [{ id: 'at_most_two', name: 'At most 2 halvings', kind: 'state', english: 'n <= 2', clauseId: 'c1', expr: 'n <= 2' }],
  });
  const r = checked(ir);
  assert.equal(r.statesExplored, 3, 'reaches 12 -> 6 -> 3 before 3/2 is blocked');
  assert.equal(r.rangeClipped, true);
  assert.equal(r.branches[0].rangeClipped, true);
  assert.equal(r.branches[0].sound, false);
  assert.equal(r.exhaustive, false);
  assert.equal(r.invariants[0].status, 'bounded', 'non-integer clipping must never silently prove n <= 2');
  assert.equal(r.verdict, 'bounded');
  assert.ok(r.warnings.some((w) => w.code === 'range_clipped' && /3\/2/.test(w.message)));
});

test('runtime evaluation errors are surfaced, not swallowed', () => {
  const ir = counter({ actions: [{ id: 'div', label: 'Div', clauseId: 'c1', guardExpr: '10 / n > 1', effects: [{ var: 'n', expr: 'n + 1' }] }] });
  const vac = checkVacuity(ir);
  assert.ok(vac.issues.some((i) => i.code === 'eval_error' && /division by zero/.test(i.message)));
});

test('2^k branching classifies proven / broken / ambiguous with exact hinges', () => {
  const r = checked(switches());
  assert.equal(r.branches.length, 4);
  assert.deepEqual(r.branchOn, ['allow_a', 'allow_b']);
  const by = Object.fromEntries(r.invariants.map((v) => [v.id, v]));
  assert.equal(by.a_off.status, 'ambiguous');
  assert.deepEqual(by.a_off.hinges.map((h) => [h.id, h.breaksIf]), [['allow_a', 'yes']]);
  assert.equal(by.a_off.brokenIn, 2);
  assert.equal(by.not_both.status, 'ambiguous');
  assert.deepEqual(by.not_both.hinges.map((h) => [h.id, h.breaksIf]).sort(), [['allow_a', 'yes'], ['allow_b', 'yes']]);
  assert.equal(by.not_both.brokenIn, 1);
  assert.equal(by.b_or_a.status, 'ambiguous');
  assert.deepEqual(by.b_or_a.hinges.map((h) => h.id), ['allow_b'], 'on_b alone already breaks it, whatever allow_a says');
  assert.equal(by.b_or_a.hinges[0].breaksIf, 'yes');
  assert.equal(by.always.status, 'proven');
  assert.equal(r.verdict, 'ambiguous');
  assert.deepEqual(r.counts, { proven: 1, bounded: 0, broken: 0, ambiguous: 3, error: 0, incomplete: 0 });
});

test('resolving assumptions collapses the branches', () => {
  const ir = switches();
  const yes = checked(ir, { assumptions: { allow_a: 'yes', allow_b: 'no' } });
  assert.equal(yes.branches.length, 1);
  assert.deepEqual(yes.invariants.map((v) => v.status), ['broken', 'proven', 'proven', 'proven']);
  const half = checked(ir, { assumptions: { allow_a: 'no' } });
  assert.equal(half.branches.length, 2);
  assert.deepEqual(half.invariants.map((v) => v.status), ['proven', 'proven', 'ambiguous', 'proven']);
});

test('more than six open assumptions truncates cleanly with a warning', () => {
  const n = 8;
  const ir = fixture({
    id: 'many', title: 'Many', depth: 3, sourceClauses: [{ id: 'c1', text: 'x' }], unsupportedClauses: [],
    vars: [{ name: 'hit', type: 'int', init: 0, min: 0, max: 9, label: 'Hit' }],
    params: [],
    assumptions: Array.from({ length: n }, (_, i) => ({ id: `q${i}`, clauseId: 'c1', label: `Q${i}`, question: `Q${i}?`, yesLabel: 'y', noLabel: 'n', lean: false })),
    actions: Array.from({ length: n }, (_, i) => ({
      id: `act${i}`, label: `Act ${i}`, clauseId: 'c1',
      // q0 and q1 are referenced more often, so they must survive truncation.
      guardExpr: i < 2 ? `q${i} && q${i} && hit == 0` : `q${i} && hit == 0`,
      effects: [{ var: 'hit', expr: `${i + 1}` }],
    })),
    invariants: [{ id: 'quiet', name: 'Quiet', kind: 'state', english: 'nothing fires', clauseId: 'c1', expr: 'hit == 0' }],
  });
  assert.deepEqual(validateIR(ir).errors, []);
  const r = checked(ir);
  assert.equal(r.branches.length, 64);
  assert.equal(r.branchOn.length, 6);
  assert.ok(r.branchOn.includes('q0') && r.branchOn.includes('q1'));
  assert.equal(r.warnings[0].code, 'assumptions_truncated');
  assert.equal(r.invariants[0].status, 'ambiguous');
});

test('unreferenced open assumptions do not multiply branches', () => {
  const ir = switches();
  ir.assumptions.push({ id: 'unused_q', clauseId: 'c1', label: 'Unused', question: 'Irrelevant?', yesLabel: 'y', noLabel: 'n', defaultState: 'unknown', lean: true });
  const r = checked(ir);
  assert.equal(r.branches.length, 4);
  assert.deepEqual(r.unreferencedAssumptions, ['unused_q']);
  assert.ok(checkVacuity(ir).issues.some((i) => i.code === 'unused_assumption'));
});

test('the state cap truncates exploration and says so', () => {
  const ir = fixture({
    id: 'grid', title: 'Grid', depth: 40, sourceClauses: [{ id: 'c1', text: 'x' }], unsupportedClauses: [],
    vars: [{ name: 'x', type: 'int', init: 0, min: 0, max: 30, label: 'x' }, { name: 'y', type: 'int', init: 0, min: 0, max: 30, label: 'y' }],
    params: [], assumptions: [],
    actions: [
      { id: 'right', label: 'Right', clauseId: 'c1', guardExpr: 'x < 30', effects: [{ var: 'x', expr: 'x + 1' }] },
      { id: 'up', label: 'Up', clauseId: 'c1', guardExpr: 'y < 30', effects: [{ var: 'y', expr: 'y + 1' }] },
    ],
    invariants: [{ id: 'corner', name: 'Corner', kind: 'state', english: 'never the far corner', clauseId: 'c1', expr: '!(x == 30 && y == 30)' }],
  });
  const capped = checked(ir, { maxStates: 200 });
  assert.equal(capped.truncated, true);
  assert.equal(capped.statesExplored, 200);
  assert.equal(capped.exhaustive, false);
  assert.equal(capped.warnings[0].code, 'state_limit');
  const deepEnough = checked(ir, { depth: 40 });
  assert.equal(deepEnough.statesExplored, 751, 'every (x, y) with x + y <= 40');
  assert.equal(deepEnough.invariants[0].status, 'bounded', 'the corner needs 60 steps; depth is capped at 40 so status is bounded');
  assert.equal(deepEnough.verdict, 'bounded');
  assert.equal(deepEnough.exhaustive, false);
  assert.equal(deepEnough.depthTruncated, true);
  assert.equal(MAX_STATES, 80000);
});

test('invalid IR is refused instead of explored', () => {
  const ir = counter();
  ir.invariants[0].expr = 'ghost > 1';
  const r = verify(ir);
  assert.equal(r.ok, false);
  assert.equal(r.errors[0].code, 'unknown_identifier');
});

test('findDistinguishingQuestion ranks by hinge count and returns a diverging trace', () => {
  const ir = switches();
  const q = present(findDistinguishingQuestion(ir));
  assert.equal(q.assumptionId, 'allow_a', 'allow_a hinges two invariants, as does allow_b; ties resolve in declaration order');
  assert.deepEqual(q.ranked.map((x) => [x.id, x.hinges]), [['allow_a', 2], ['allow_b', 2]]);
  assert.equal(q.breaksIf, 'yes');
  assert.equal(q.invariantId, 'a_off');
  assert.deepEqual(q.trace.steps.map((s) => s.actionId), [null, 'on_a'], 'shortest possible: one step');
  assert.equal(q.altTrace.blockedAt, 1, 'under "no" the very step is not allowed');
  assert.equal(q.divergence.type, 'blocked');
  assert.deepEqual(q.answers.map((a) => [a.value, a.verdict]), [['yes', 'violated'], ['no', 'holds']]);
  assert.match(q.question, /1-step scenario/);
  assert.equal(q.narrative.length, 2);
  assert.deepEqual(q.narrative[1].changes, ['A: no → yes']);
});

test('answering the sharp question removes exactly that ambiguity', () => {
  const ir = switches();
  const q = present(findDistinguishingQuestion(ir));
  const safe = present(q.answers.find((a) => a.verdict === 'holds')).value;
  const after = checked(ir, { assumptions: { [q.assumptionId]: safe } });
  assert.equal(present(after.invariants.find((v) => v.id === q.invariantId)).status, 'proven');
  const unsafe = present(q.answers.find((a) => a.verdict === 'violated')).value;
  const broken = checked(ir, { assumptions: { [q.assumptionId]: unsafe } });
  assert.equal(present(broken.invariants.find((v) => v.id === q.invariantId)).status, 'broken');
  assert.equal(findDistinguishingQuestion(ir, { assumptions: { allow_a: 'no', allow_b: 'no' } }), null);
});

test('state-divergence questions report which variable differs', () => {
  const ir = fixture({
    id: 'fee', title: 'Fee', depth: 4, sourceClauses: [{ id: 'c1', text: 'x' }], unsupportedClauses: [],
    vars: [{ name: 'balance', type: 'int', init: 10, min: -50, max: 50, label: 'Balance', unit: '$' }],
    params: [],
    assumptions: [{ id: 'waive_fee', clauseId: 'c1', label: 'Waive', question: 'Is the fee waived?', yesLabel: 'Fee waived.', noLabel: 'Fee charged.', lean: true }],
    actions: [{ id: 'charge', label: 'Charge fee', clauseId: 'c1', guardExpr: 'balance == 10', effects: [{ var: 'balance', expr: 'waive_fee ? balance - 1 : balance - 15' }] }],
    invariants: [{ id: 'solvent', name: 'Solvent', kind: 'state', english: 'never negative', clauseId: 'c1', expr: 'balance >= 0' }],
  });
  const q = present(findDistinguishingQuestion(ir));
  assert.equal(q.breaksIf, 'no');
  assert.equal(q.divergence.type, 'state');
  assert.deepEqual(q.divergence.vars, ['balance']);
  assert.equal(present(q.trace.steps.at(-1)).state.balance, -5);
  assert.equal(present(q.altTrace.steps.at(-1)).state.balance, 9);
  assert.match(q.divergence.text, /Balance becomes \$9 instead of −\$5/);
});

test('checkVacuity: dead model, dead action, vacuous and trivial invariants', () => {
  const dead = counter({ actions: [{ id: 'never', label: 'Never', clauseId: 'c1', guardExpr: 'n > 100', effects: [{ var: 'n', expr: 'n + 1' }] }] });
  const v1 = checkVacuity(dead);
  assert.equal(v1.ok, false);
  assert.ok(v1.issues.some((i) => i.code === 'dead_model' && i.severity === 'error'));
  assert.ok(v1.issues.some((i) => i.code === 'dead_action' && i.target === 'action:never'));

  const ir = counter({
    actions: [
      { id: 'inc', label: 'Inc', clauseId: 'c1', guardExpr: 'n < limit', effects: [{ var: 'n', expr: 'n + 1' }] },
      { id: 'reset', label: 'Reset', clauseId: 'c1', guardExpr: 'n > limit', effects: [{ var: 'n', expr: '0' }] },
    ],
    invariants: [
      { id: 'guarded', name: 'Guarded', kind: 'state', english: 'if n is huge then it is 99', clauseId: 'c1', expr: 'n < 9 || n == 99' },
      { id: 'cond', name: 'Cond', kind: 'state', english: 'ternary guard', clauseId: 'c1', expr: 'n > 9 ? n == 99 : true' },
      { id: 'constant', name: 'Constant', kind: 'state', english: 'params only', clauseId: 'c1', expr: 'limit >= 1' },
      { id: 'real', name: 'Real', kind: 'state', english: 'n bounded', clauseId: 'c1', expr: 'n > limit || n <= limit' },
    ],
  });
  const v2 = checkVacuity(ir);
  assert.equal(v2.ok, true, 'warnings only');
  const targets = (code: string) => v2.issues.filter((i) => i.code === code).map((i) => i.target);
  assert.deepEqual(targets('dead_action'), ['action:reset']);
  assert.deepEqual(targets('vacuous_invariant').sort(), ['invariant:cond', 'invariant:guarded']);
  assert.deepEqual(targets('trivial_invariant'), ['invariant:constant']);
});

test('checkVacuity reports unknown identifiers without exploring', () => {
  const ir = counter();
  ir.invariants[0].expr = 'ghost <= cap';
  const v = checkVacuity(ir);
  assert.equal(v.ok, false);
  assert.equal(v.issues[0].code, 'unknown_identifier');
  assert.equal(v.result, null);
});

test('checkVacuity flags terminal invariants that were never evaluated', () => {
  const ir = counter({
    actions: [{ id: 'spin', label: 'Spin', clauseId: 'c1', guardExpr: 'true', effects: [{ var: 'n', expr: '(n + 1) % 3' }] }],
    invariants: [{ id: 'final', name: 'Final', kind: 'terminal', english: 'ends at zero', clauseId: 'c1', expr: 'n == 0' }],
  });
  const v = checkVacuity(ir);
  assert.ok(v.issues.some((i) => i.code === 'vacuous_invariant' && /never evaluated/.test(i.message)));
});

test('checkVacuity distinguishes parameter-gated actions from genuinely dead actions', () => {
  const ir = counter({
    params: [
      { id: 'limit', name: 'limit', label: 'Limit', type: 'int', value: 3, min: 1, max: 5, step: 1, clauseId: 'c1' },
      { id: 'cap', name: 'cap', label: 'Cap', type: 'int', value: 5, min: 1, max: 5, step: 1, clauseId: 'c1' },
      { id: 'allow_bonus', name: 'allow_bonus', label: 'Allow bonus', type: 'bool', value: false, clauseId: 'c1' },
    ],
    actions: [
      { id: 'inc', label: 'Inc', clauseId: 'c1', guardExpr: 'n < limit', effects: [{ var: 'n', expr: 'n + 1' }] },
      { id: 'bonus', label: 'Bonus', clauseId: 'c1', guardExpr: 'allow_bonus && n < limit', effects: [{ var: 'n', expr: 'n + 1' }] },
      { id: 'never', label: 'Never', clauseId: 'c1', guardExpr: 'n > limit', effects: [{ var: 'n', expr: '0' }] },
    ],
  });
  const v = checkVacuity(ir);
  assert.ok(v.issues.some((i) => i.code === 'parameter_gated_action' && i.severity === 'info' && i.target === 'action:bonus'));
  assert.ok(!v.issues.some((i) => i.code === 'dead_action' && i.target === 'action:bonus'));
  assert.ok(v.issues.some((i) => i.code === 'dead_action' && i.severity === 'warning' && i.target === 'action:never'));
});

test('proposeFix returns the smallest verified edit and re-verifies it', () => {
  const ir = counter();
  const fx = proposeFix(ir);
  assert.equal(fx.found, true);
  assert.equal(fx.fix.edits.length, 1);
  const fixed = applyEdits(ir, fx.fix.edits);
  assert.equal(checked(fixed).verdict, 'proven');
  assert.equal(fx.fix.result.verdict, 'proven');
  assert.ok(fx.fix.changes[0].english.length > 10);
  assert.ok(fx.fix.changes[0].path.startsWith('params.'));
  assert.ok(fx.tried >= 1);
  for (const alt of fx.alternatives) assert.equal(checked(applyEdits(ir, alt.edits)).verdict, 'proven');
});

test('proposeFix resolves assumptions and prefers their leaning answer', () => {
  const ir = switches();
  ir.invariants = ir.invariants.filter((v) => v.id === 'a_off' || v.id === 'always');
  const fx = proposeFix(ir);
  assert.equal(fx.found, true);
  assert.deepEqual(fx.fix.edits, [{ kind: 'assumption', id: 'allow_a', value: 'no' }]);
  assert.match(fx.fix.changes[0].english, /^Clarify: A stays off\./);
  assert.equal(fx.fix.changes[0].from, 'unknown');

  // Proving all four invariants needs both switches off, which leaves a model
  // that can do nothing at all. That is a vacuous proof, so it is not offered.
  const all = proposeFix(switches());
  assert.equal(all.found, false);
});

test('proposeFix refuses fixes that only work by killing the model', () => {
  const ir = counter({ params: [{ name: 'limit', label: 'Limit', type: 'int', value: 5, min: 0, max: 10, step: 5, clauseId: 'c1' }, { name: 'cap', label: 'Cap', type: 'int', value: 3, min: 3, max: 3, step: 1, clauseId: 'c1' }] });
  const fx = proposeFix(ir);
  assert.equal(fx.found, false, 'limit = 0 would prove it, but only by leaving a single state');
  assert.equal(fx.reason, 'no_fix_in_search_space');
});

test('proposeFix verifies externally proposed guard edits and drops wrong ones', () => {
  const ir = counter({ params: [{ name: 'limit', label: 'Limit', type: 'int', value: 5, min: 5, max: 5, step: 1, clauseId: 'c1' }, { name: 'cap', label: 'Cap', type: 'int', value: 3, min: 3, max: 3, step: 1, clauseId: 'c1' }] });
  assert.equal(proposeFix(ir).found, false);
  const wrong = { label: 'Wrong', source: 'claude', edits: [{ kind: 'guard' as const, actionId: 'inc', guardExpr: 'n < limit - 1' }] };
  const right = { label: 'Stop at cap', source: 'claude', edits: [{ kind: 'guard' as const, actionId: 'inc', guardExpr: 'n < limit && n < cap' }] };
  const broken = { label: 'Unparseable', source: 'claude', edits: [{ kind: 'guard' as const, actionId: 'inc', guardExpr: 'n <' }] };
  const fx = proposeFix(ir, {}, { bundles: [wrong, broken, right] });
  assert.equal(fx.found, true);
  assert.equal(fx.fix.label, 'Stop at cap');
  assert.equal(fx.fix.source, 'claude');
  assert.equal(fx.alternatives.length, 0);
  assert.equal(fx.fix.changes[0].from, 'n < limit');
  assert.equal(fx.fix.changes[0].to, 'n < limit && n < cap');
  assert.equal(proposeFix(ir, { params: {} }, { bundles: [wrong] }).found, false);
});

test('proposeFix reports when there is nothing to fix', () => {
  assert.equal(proposeFix(counter(), { params: { limit: 2 } }).reason, 'already_proven');
});

test('applyEdits and describeEdit cover every edit kind', () => {
  const ir = switches();
  const out = applyEdits(ir, [
    { kind: 'assumption', id: 'allow_a', value: 'yes' },
    { kind: 'guard' as const, actionId: 'on_b', guardExpr: 'false' },
    { kind: 'effect' as const, actionId: 'on_a', var: 'b', expr: 'true' },
    { kind: 'param', name: 'missing', value: 1 },
  ]);
  assert.equal(out.assumptions[0].defaultState, 'yes');
  assert.equal(out.actions[1].guardExpr, 'false');
  assert.deepEqual(out.actions[0].effects.at(-1), { var: 'b', expr: 'true' });
  assert.equal(ir.assumptions[0].defaultState, 'unknown', 'input is not mutated');
  assert.equal(describeEdit(ir, { kind: 'param', name: 'missing', value: 1 }), null);
  assert.equal(present(describeEdit(ir, { kind: 'effect' as const, actionId: 'on_a', var: 'b', expr: 'true' })).from, '(unchanged)');
});

test('simulator, replay and graph agree with the solver', () => {
  const ir = counter();
  const sim = createSimulator(ir);
  let s = sim.initial();
  assert.equal(Object.getPrototypeOf(s), null);
  assert.deepEqual({ ...s }, { n: 0 });
  const opts = sim.options(s);
  assert.equal(opts[0].enabled, true);
  assert.deepEqual({ ...opts[0].next }, { n: 1 });
  for (let i = 0; i < 4; i++) s = present(sim.apply(s, 'inc'));
  assert.deepEqual(sim.violated(s), ['under_cap']);
  s = present(sim.apply(s, 'inc'));
  assert.equal(sim.apply(s, 'inc'), null);
  assert.equal(sim.options(s)[0].reason, 'guard is false');

  const cx = present(checked(ir).invariants[0].counterexample);
  const rep = replay(ir, {}, cx.assign, cx.steps.slice(1).map((x) => x.actionId!));
  assert.equal(rep.blockedAt, null);
  assert.deepEqual(rep.violations, ['under_cap']);
  assert.deepEqual(rep.steps.map((x) => x.state), cx.steps.map((x) => x.state));
  assert.equal(replay(ir, {}, {}, ['inc', 'nope']).blockedAt, 2);
  assert.equal(narrate(ir, cx.steps)[1].title, 'Increment');

  const g = exploreGraph(ir);
  assert.equal(g.nodes.length, 6);
  assert.equal(g.edges.length, 5);
  assert.equal(g.nodes.filter((n) => n.violated.length).length, 2);
  assert.equal(exploreGraph(ir, {}, {}, { maxNodes: 3 }).truncated, true);
});

test('reachable eval errors never produce proven and block proposeFix acceptance', () => {
  const ir = counter({
    params: [
      { name: 'limit', label: 'Limit', type: 'int', value: 2, min: 1, max: 5, step: 1, clauseId: 'c1' },
      { name: 'div', label: 'Divisor', type: 'int', value: 0, min: 0, max: 5, step: 1, clauseId: 'c1' },
    ],
    invariants: [{ id: 'bad_div', name: 'Bad div', kind: 'state', english: 'divides by zero', clauseId: 'c1', expr: 'n / div <= 10' }],
  });
  const r = checked(ir);
  assert.equal(r.invariants[0].status, 'error');
  assert.equal(r.verdict, 'error');
  assert.equal(r.hasEvalErrors, true);
  assert.ok(r.warnings.some((w) => w.code === 'eval_error' && /division by zero/.test(w.message)));

  // proposeFix rejects a guard edit that introduces division by zero to silence a broken action
  const broken = counter();
  const sneaky = { label: 'Div by zero guard', source: 'claude', edits: [{ kind: 'guard' as const, actionId: 'inc', guardExpr: 'n < 3 || (1 / 0 > 0)' }] };
  const fx = proposeFix(broken, {}, { bundles: [sneaky], search: false });
  assert.equal(fx.found, false);
});

test('incomplete exploration (state cap or >6 open assumptions) never certifies proven and blocks proposeFix', () => {
  // >6 open assumptions where the 7th assumption (held at lean=false) would break the invariant
  const n = 7;
  const ir = fixture({
    id: 'seven', title: 'Seven', depth: 3, sourceClauses: [{ id: 'c1', text: 'x' }], unsupportedClauses: [],
    vars: [{ name: 'bad', type: 'bool', init: false, label: 'Bad' }, { name: 'tick', type: 'int', init: 0, min: 0, max: 2, label: 'Tick' }],
    params: [],
    assumptions: Array.from({ length: n }, (_, i) => ({ id: `q${i}`, clauseId: 'c1', label: `Q${i}`, question: `Q${i}?`, yesLabel: 'y', noLabel: 'n', lean: false })),
    actions: [
      { id: 'step', label: 'Step', clauseId: 'c1', guardExpr: 'tick < 1 && (q0 || !q0) && (q1 || !q1) && (q2 || !q2) && (q3 || !q3) && (q4 || !q4) && (q5 || !q5)', effects: [{ var: 'tick', expr: 'tick + 1' }] },
      { id: 'boom', label: 'Boom', clauseId: 'c1', guardExpr: 'q6 && !bad', effects: [{ var: 'bad', expr: 'true' }] },
    ],
    invariants: [{ id: 'safe', name: 'Safe', kind: 'state', english: 'never bad', clauseId: 'c1', expr: '!bad' }],
  });
  const r = checked(ir);
  assert.equal(r.assumptionsTruncated, true);
  assert.equal(r.complete, false);
  assert.equal(r.exhaustive, false);
  assert.equal(r.invariants[0].status, 'incomplete');
  assert.equal(r.verdict, 'incomplete');

  // >6 open assumptions where the 7th assumption (held at lean=true) breaks all 64 explored branches:
  // must NOT overclaim 'broken' ("violated in every reading") because q6 was never flipped to false.
  const allBreak = structuredClone(ir);
  allBreak.assumptions[6].lean = true;
  const ab = checked(allBreak);
  assert.equal(ab.assumptionsTruncated, true);
  assert.equal(ab.branches.length, 64);
  assert.equal(ab.invariants[0].brokenIn, 64);
  assert.notEqual(ab.invariants[0].status, 'broken', 'truncated assumption search must not overclaim broken');
  assert.equal(ab.invariants[0].status, 'incomplete');
  assert.ok(ab.invariants[0].violation, 'concrete violation from the explored branches is still preserved');
  assert.equal(ab.verdict, 'incomplete');

  // State cap truncation also returns incomplete instead of proven
  const big = fixture({
    id: 'big_cap', title: 'Big cap', depth: 40, sourceClauses: [{ id: 'c1', text: 'x' }], unsupportedClauses: [],
    vars: [{ name: 'x', type: 'int', init: 0, min: 0, max: 40, label: 'x' }, { name: 'y', type: 'int', init: 0, min: 0, max: 40, label: 'y' }],
    params: [], assumptions: [],
    actions: [
      { id: 'rx', label: 'Right', clauseId: 'c1', guardExpr: 'x < 40', effects: [{ var: 'x', expr: 'x + 1' }] },
      { id: 'uy', label: 'Up', clauseId: 'c1', guardExpr: 'y < 40', effects: [{ var: 'y', expr: 'y + 1' }] },
    ],
    invariants: [{ id: 'far', name: 'Far', kind: 'state', english: 'not corner', clauseId: 'c1', expr: '!(x == 40 && y == 40)' }],
  });
  const capped = checked(big, { maxStates: 120 });
  assert.equal(capped.truncated, true);
  assert.equal(capped.complete, false);
  assert.equal(capped.invariants[0].status, 'incomplete');
  assert.equal(capped.verdict, 'incomplete');
});

test('Astra repro: proposeFix rejects rule-rewriting candidates that introduce newDeadActions by default', () => {
  const ir = fixture({
    id: 'astra_dead_action', title: 'Astra dead action repro', depth: 6,
    sourceClauses: [{ id: 'c1', text: 'Submit sets x; tick toggles y; x must stay false.' }],
    unsupportedClauses: [],
    vars: [
      { name: 'x', type: 'bool', init: false, label: 'X' },
      { name: 'y', type: 'bool', init: false, label: 'Y' },
    ],
    params: [],
    assumptions: [],
    actions: [
      { id: 'submit', label: 'Submit', clauseId: 'c1', guardExpr: '!x', effects: [{ var: 'x', expr: 'true' }] },
      { id: 'tick', label: 'Tick', clauseId: 'c1', guardExpr: 'true', effects: [{ var: 'y', expr: '!y' }] },
    ],
    invariants: [
      { id: 'no_x', name: 'Never x', kind: 'state', english: 'x is always false', clauseId: 'c1', expr: '!x' },
    ],
  });
  assert.equal(checked(ir).verdict, 'broken');
  const killSubmit = { label: 'Disable submit', source: 'claude', edits: [{ kind: 'guard' as const, actionId: 'submit', guardExpr: 'false' }] };
  const rejected = proposeFix(ir, {}, { bundles: [killSubmit], search: false });
  assert.equal(rejected.found, false, 'disabling a reachable action with guard=false must be rejected by default');
});

test('proposeFix rejects candidates that introduce new vacuous invariants', () => {
  const ir = fixture({
    id: 'vac_fix', title: 'Vacuous fix test', depth: 4, sourceClauses: [{ id: 'c1', text: 'x' }], unsupportedClauses: [],
    vars: [
      { name: 'phase', type: 'enum', values: ['init', 'active', 'done'], init: 'init', label: 'Phase' },
      { name: 'ok', type: 'bool', init: false, label: 'OK' },
    ],
    params: [], assumptions: [],
    actions: [
      { id: 'start', label: 'Start', clauseId: 'c1', guardExpr: "phase == 'init'", effects: [{ var: 'phase', expr: "'active'" }] },
      { id: 'finish', label: 'Finish', clauseId: 'c1', guardExpr: "phase == 'active'", effects: [{ var: 'phase', expr: "'done'" }] },
    ],
    invariants: [{ id: 'done_ok', name: 'Done must be ok', kind: 'state', english: 'done implies ok', clauseId: 'c1', expr: "phase != 'done' || ok" }],
  });
  const disableFinish = { label: 'Never finish', source: 'claude', edits: [{ kind: 'guard' as const, actionId: 'finish', guardExpr: 'false' }] };
  const realFix = { label: 'Set ok on finish', source: 'claude', edits: [{ kind: 'effect' as const, actionId: 'finish', var: 'ok', expr: 'true' }] };
  const fxBad = proposeFix(ir, {}, { bundles: [disableFinish], search: false });
  assert.equal(fxBad.found, false, 'disabling finish makes done_ok vacuous and must be rejected');
  const fxGood = proposeFix(ir, {}, { bundles: [disableFinish, realFix], search: false });
  assert.equal(fxGood.found, true);
  assert.equal(fxGood.fix.label, 'Set ok on finish');
});

test('findSensitiveGuards detects ordering, param-cap, self-idempotency, and multi-site guards while skipping pure overflow caps', () => {
  const ir = fixture({
    id: 'order_probe', title: 'Order probe', depth: 8,
    sourceClauses: [{ id: 'c1', text: 'Step A then step B.' }],
    unsupportedClauses: [],
    vars: [
      { name: 'cleared', type: 'bool', init: false, label: 'Cleared' },
      { name: 'posted', type: 'bool', init: false, label: 'Posted' },
      { name: 'total', type: 'int', init: 100, min: 0, max: 300, label: 'Total' },
      { name: 'ticks', type: 'int', init: 0, min: 0, max: 2, label: 'Ticks' },
    ],
    params: [{ name: 'cap', label: 'Cap', type: 'int', value: 100, min: 50, max: 200, step: 10, clauseId: 'c1' }],
    assumptions: [],
    actions: [
      { id: 'clear', label: 'Clear prior entry', clauseId: 'c1', guardExpr: '!cleared', effects: [{ var: 'cleared', expr: 'true' }, { var: 'total', expr: 'total - 100' }] },
      { id: 'post', label: 'Post new entry', clauseId: 'c1', guardExpr: '!posted && cleared && ticks < 2', effects: [{ var: 'posted', expr: 'true' }, { var: 'total', expr: 'total + 100' }, { var: 'ticks', expr: 'ticks + 1' }] },
      { id: 'topup', label: 'Capped top-up', clauseId: 'c1', guardExpr: 'posted && total + 50 <= cap', effects: [{ var: 'total', expr: 'total + 50' }] },
    ],
    invariants: [
      { id: 'within_cap', name: 'Never exceeds cap', kind: 'state', english: 'Total stays within cap', clauseId: 'c1', expr: 'total <= cap' },
    ],
  });
  assert.equal(checked(ir).verdict, 'proven');
  const probe = findSensitiveGuards(ir);
  assert.equal(probe.ok, true);
  assert.equal(probe.truncated, false);
  // `ticks < 2` is skipped as a pure finite-horizon overflow cap on an unreferenced counter;
  // `cleared`, `total + 50 <= cap` (int param cap), and `!posted` (selfLifecycle) are all probed.
  assert.ok(!probe.findings.some((f) => f.droppedConjunct === 'ticks < 2'));
  assert.ok(probe.findings.some((f) => f.droppedConjunct === 'cleared' && f.selfLifecycle === false));
  assert.ok(probe.findings.some((f) => f.droppedConjunct === 'total + 50 <= cap'));
  assert.ok(probe.findings.some((f) => f.droppedConjunct === '!posted' && f.selfLifecycle === true));

  // Verify truncated flag when maxProbes is hit
  const capped = findSensitiveGuards(ir, { maxProbes: 1 });
  assert.equal(capped.truncated, true);

  // Verify multi-site guard drop catches an invariant jointly guarded by two actions
  const multi = fixture({
    id: 'multi_site', title: 'Multi-site guard', depth: 6,
    sourceClauses: [{ id: 'c1', text: 'Two gated writers.' }],
    unsupportedClauses: [],
    vars: [
      { name: 'locked', type: 'bool', init: true, label: 'Locked' },
      { name: 'a', type: 'bool', init: false, label: 'A' },
      { name: 'b', type: 'bool', init: false, label: 'B' },
    ],
    params: [], assumptions: [],
    actions: [
      { id: 'set_a', label: 'Set A', clauseId: 'c1', guardExpr: '!locked && !a', effects: [{ var: 'a', expr: 'true' }] },
      { id: 'set_b', label: 'Set B', clauseId: 'c1', guardExpr: '!locked && !b', effects: [{ var: 'b', expr: 'true' }] },
    ],
    invariants: [
      { id: 'not_both', name: 'Not both', kind: 'state', english: 'Not both a and b', clauseId: 'c1', expr: '!(a && b)' },
    ],
  });
  const mProbe = findSensitiveGuards(multi);
  const joint = mProbe.findings.find((f) => f.multiSite && f.droppedConjunct === '!locked');
  assert.ok(joint, 'dropping !locked simultaneously across set_a and set_b flips not_both');
  assert.deepEqual(joint.actionIds.sort(), ['set_a', 'set_b']);
});

test('truncated holding branch never claims ambiguous or a distinguishing question', () => {
  const ir = fixture({
    id: 'trunc_hinge', title: 'Truncated hinge soundness', depth: 2,
    sourceClauses: [{ id: 'c1', text: 'Fast vs slow bug.' }],
    unsupportedClauses: [],
    vars: [{ name: 'x', type: 'int', init: 0, min: 0, max: 10, label: 'X' }],
    params: [],
    assumptions: [{ id: 'fast', clauseId: 'c1', label: 'Fast', question: 'Fast?', yesLabel: 'Fast', noLabel: 'Slow', lean: true }],
    actions: [
      { id: 'step', label: 'Step', clauseId: 'c1', guardExpr: 'x < 10', effects: [{ var: 'x', expr: 'fast ? x + 5 : x + 1' }] },
    ],
    invariants: [{ id: 'under_4', name: 'Under 4', kind: 'state', english: 'x <= 4', clauseId: 'c1', expr: 'x <= 4' }],
  });
  // At depth=2: fast=true breaks at step 1 (x=5), fast=false stops at x=2 (depth-truncated, NOT exhaustive!).
  // Because a concrete violation exists and no sound holding branch exists, classify as broken (never ambiguous or bounded).
  const r = checked(ir, { depth: 2 });
  assert.equal(r.invariants[0].status, 'broken', 'concrete violation with depth-truncated alternate reading must be broken, never ambiguous or bounded');
  assert.equal(r.invariants[0].brokenIn, 1);
  assert.equal(r.invariants[0].hinges.length, 0);
  assert.equal(findDistinguishingQuestion(ir, { depth: 2 }, r), null);
});

test('findAtomicFolds detects multi-effect step-folding where an intervening event breaks a proven invariant', () => {
  const ir = fixture({
    id: 'fold_test', title: 'Fold test', depth: 8,
    sourceClauses: [{ id: 'c1', text: 'Cure clock and force majeure.' }],
    unsupportedClauses: [],
    vars: [
      { name: 'days', type: 'int', init: 0, min: 0, max: 3, label: 'Days' },
      { name: 'fm', type: 'bool', init: false, label: 'FM active' },
      { name: 'terminated', type: 'bool', init: false, label: 'Terminated' },
    ],
    params: [], assumptions: [],
    actions: [
      { id: 'tick', label: 'Day passes', clauseId: 'c1', guardExpr: '!terminated && !fm && days < 2', effects: [{ var: 'days', expr: 'days + 1' }] },
      { id: 'fm_start', label: 'FM starts', clauseId: 'c1', guardExpr: '!fm && !terminated', effects: [{ var: 'fm', expr: 'true' }] },
      { id: 'fm_end', label: 'FM ends', clauseId: 'c1', guardExpr: 'fm && !terminated', effects: [{ var: 'fm', expr: 'false' }] },
      // Folded action: advances final day AND terminates atomically in one step.
      { id: 'expire_and_terminate', label: 'Last day expires and terminates', clauseId: 'c1', guardExpr: '!terminated && !fm && days == 2', effects: [{ var: 'days', expr: 'days + 1' }, { var: 'terminated', expr: 'true' }] },
    ],
    invariants: [
      { id: 'no_term_during_fm', name: 'No termination during FM', kind: 'step', english: 'Never terminate during FM', clauseId: 'c1', expr: '!(next_terminated && !prev_terminated && prev_fm)' },
    ],
  });
  assert.equal(checked(ir).verdict, 'proven');
  const folds = findAtomicFolds(ir);
  assert.equal(folds.ok, true);
  assert.equal(folds.findings.length, 1);
  assert.equal(folds.findings[0].actionId, 'expire_and_terminate');
  assert.equal(folds.findings[0].flippedInvariantId, 'no_term_during_fm');
  assert.ok(folds.findings[0].interveningActions.includes('fm_start'));

  // Calibrated atomic_fold: single-event atomic lifecycle updates (no progress/counter split)
  // must NOT be spuriously split into artificial empty-prepare TOCTOU windows.
  const atomicRevoke = fixture({
    id: 'atomic_revoke', title: 'Atomic revocation', depth: 6,
    sourceClauses: [{ id: 'c1', text: 'Revoking an agent deactivates both the agent and its token.' }],
    unsupportedClauses: [],
    vars: [
      { name: 'agent_active', type: 'bool', init: true, label: 'Agent active' },
      { name: 'token_valid', type: 'bool', init: true, label: 'Token valid' },
      { name: 'used_after_revoke', type: 'bool', init: false, label: 'Used after revoke' },
    ],
    params: [], assumptions: [],
    actions: [
      { id: 'revoke_agent', label: 'Revoke agent', clauseId: 'c1', guardExpr: 'agent_active', effects: [{ var: 'agent_active', expr: 'false' }, { var: 'token_valid', expr: 'false' }] },
      { id: 'use_token', label: 'Use token', clauseId: 'c1', guardExpr: 'token_valid', effects: [{ var: 'used_after_revoke', expr: '!agent_active' }] },
    ],
    invariants: [
      { id: 'no_use_after_revoke', name: 'No use after revoke', kind: 'state', english: 'Never use token after revoke.', clauseId: 'c1', expr: '!used_after_revoke' },
    ],
  });
  assert.equal(checked(atomicRevoke).verdict, 'proven');
  const revokeFolds = findAtomicFolds(atomicRevoke);
  assert.equal(revokeFolds.ok, true);
  assert.deepEqual(revokeFolds.findings, [], 'single-event atomic lifecycle update must not produce spurious atomic_fold finding');
});

test('checkSpecTeeth separates has_teeth, survived_mutations, and inconclusive budget exhaustion', () => {
  const ir = fixture({
    id: 'teeth_test', title: 'Teeth test', depth: 6,
    sourceClauses: [{ id: 'c1', text: 'Rules.' }],
    unsupportedClauses: [],
    vars: [
      { name: 'n', type: 'int', init: 0, min: 0, max: 10, label: 'N' },
      { name: 'flag', type: 'bool', init: false, label: 'Flag' },
    ],
    params: [{ name: 'cap', label: 'Cap', type: 'int', value: 5, min: 1, max: 10, step: 1, clauseId: 'c1' }],
    assumptions: [],
    actions: [
      { id: 'inc', label: 'Inc', clauseId: 'c1', guardExpr: 'n < cap', effects: [{ var: 'n', expr: 'n + 1' }, { var: 'flag', expr: 'true' }] },
    ],
    invariants: [
      { id: 'real_cap', name: 'Under cap', kind: 'state', english: 'n <= cap', clauseId: 'c1', expr: 'n <= cap' },
      { id: 'real_mono', name: 'Never decreases', kind: 'step', english: 'next_n >= prev_n', clauseId: 'c1', expr: 'next_n >= prev_n' },
      { id: 'tautology', name: 'Always true', kind: 'state', english: 'flag or not flag', clauseId: 'c1', expr: 'flag || !flag' },
      { id: 'domain_trapped', name: 'Non-negative', kind: 'state', english: 'n >= 0 (already enforced by min=0)', clauseId: 'c1', expr: 'n >= 0' },
    ],
  });
  const teeth = checkSpecTeeth(ir);
  assert.equal(teeth.ok, true);
  assert.equal(teeth.truncated, false);
  assert.equal(teeth.checked, 4);
  assert.deepEqual(teeth.withTeeth.sort(), ['real_cap', 'real_mono']);
  assert.deepEqual(teeth.survivedMutations.sort(), ['domain_trapped', 'tautology']);
  assert.deepEqual(teeth.inconclusive, []);

  // Budget exhaustion (maxMutations: 0) must mark invariants inconclusive, never toothless/survived_mutations
  const zero = checkSpecTeeth(ir, { maxMutations: 0 });
  assert.equal(zero.truncated, true);
  assert.deepEqual(zero.survivedMutations, []);
  assert.deepEqual(zero.toothless, []);
  assert.equal(zero.inconclusive.length, 4);
});

test('a reading with a runtime evaluation error is never proven and never the safe side of a question', () => {
  // direct = yes: the counter runs to 5 and breaks `low`.
  // direct = no: the guard divides by zero, so the only action is silently disabled and
  // `low` merely looks like it holds. That reading must not certify anything.
  const ir = fixture({
    id: 'err_twin', title: 'Errored twin', depth: 8,
    sourceClauses: [{ id: 'c1', text: 'A counter.' }], unsupportedClauses: [],
    vars: [{ name: 'x', type: 'int', init: 0, min: 0, max: 5, label: 'X' }],
    params: [{ name: 'zero', label: 'Zero', type: 'int', value: 0, min: 0, max: 5, step: 1, clauseId: 'c1' }],
    assumptions: [{ id: 'direct', clauseId: 'c1', label: 'Direct', question: 'Direct?', yesLabel: 'Direct', noLabel: 'Divided', lean: true }],
    actions: [{ id: 'bump', label: 'Bump', clauseId: 'c1', guardExpr: 'direct ? x < 5 : x / zero < 5', effects: [{ var: 'x', expr: 'x + 1' }] }],
    invariants: [
      { id: 'low', name: 'Low', kind: 'state', english: 'x stays low', clauseId: 'c1', expr: 'x <= 2' },
      { id: 'nonneg', name: 'Non-negative', kind: 'state', english: 'x is never negative', clauseId: 'c1', expr: 'x >= 0' },
    ],
  });
  assert.deepEqual(validateIR(ir).errors, []);
  const r = checked(ir);
  const [low, nonneg] = r.invariants;
  assert.deepEqual(r.branches.map((b) => [b.assign.direct, b.exhaustive, b.sound]), [[false, true, false], [true, true, true]]);
  assert.equal(low.status, 'broken', 'violated in one reading while the other reading errored: broken, never ambiguous');
  assert.deepEqual(low.hinges, []);
  assert.equal(low.brokenIn, 1);
  assert.equal(present(low.violation).assign.direct, true, 'the concrete violation in the sound reading is preserved');
  assert.equal(low.counterexample, low.violation);
  assert.deepEqual(low.error, { message: 'guard of "bump": division by zero', trace: null, tainted: true });
  assert.equal(nonneg.status, 'error', 'never violated, but one reading is tainted: not proven');
  assert.equal(nonneg.violation, null);
  assert.equal(r.counts.proven, 0);
  assert.equal(r.counts.ambiguous, 0);
  assert.equal(findDistinguishingQuestion(ir, {}, r), null);
  assert.equal(proposeFix(ir, {}, { bundles: [{ label: 'Divide', source: 'claude', edits: [{ kind: 'assumption', id: 'direct', value: 'no' }] }], search: false }).found, false,
    'resolving to the errored reading is not a fix');

  // An invariant that errors only AFTER it was violated still taints its reading (order-independent),
  // and both the violation and the error are reported.
  const late = counter({
    params: [
      { name: 'limit', label: 'Limit', type: 'int', value: 4, min: 1, max: 5, step: 1, clauseId: 'c1' },
      { name: 'cap', label: 'Cap', type: 'int', value: 3, min: 1, max: 10, step: 1, clauseId: 'c1' },
    ],
    invariants: [
      { id: 'late', name: 'Late error', kind: 'state', english: 'breaks at 2, undefined at 3', clauseId: 'c1', expr: 'n < 2 || 6 / (3 - n) > 100' },
      { id: 'other', name: 'Other', kind: 'state', english: 'n is small', clauseId: 'c1', expr: 'n <= 9' },
    ],
  });
  for (const track of [false, true]) {
    const lr = checked(late, { track });
    assert.equal(lr.invariants[0].status, 'broken');
    assert.equal(present(lr.invariants[0].violation).steps.length, 3);
    assert.match(present(lr.invariants[0].error).message, /division by zero/);
    assert.equal(lr.invariants[1].status, 'error', 'the later error still taints the reading');
    assert.equal(lr.hasEvalErrors, true);
  }
});

test('a concrete violation is existential evidence for the mutation probes even when another reading is cut short', () => {
  // Baseline: both readings close (fast: 0 -> 4; slow: 0..3) and `small` is proven.
  // Without the guard, fast breaks `small` at step 2 while slow is still climbing when the
  // depth bound hits: the mutant is "bounded", not "broken"/"ambiguous", yet the violation is real.
  const ir = fixture({
    id: 'partial_probe', title: 'Partial probe', depth: 6,
    sourceClauses: [{ id: 'c1', text: 'A counter.' }], unsupportedClauses: [],
    vars: [{ name: 'n', type: 'int', init: 0, min: 0, max: 30, label: 'N' }, { name: 'on', type: 'bool', init: true, label: 'On' }],
    params: [],
    assumptions: [{ id: 'fast', clauseId: 'c1', label: 'Fast', question: 'Fast?', yesLabel: 'Fast', noLabel: 'Slow', lean: false }],
    actions: [{ id: 'inc', label: 'Inc', clauseId: 'c1', guardExpr: 'on && n < 3', effects: [{ var: 'n', expr: 'fast ? n + 4 : n + 1' }] }],
    invariants: [{ id: 'small', name: 'Small', kind: 'state', english: 'n stays small', clauseId: 'c1', expr: 'n <= 6' }],
  });
  assert.deepEqual(validateIR(ir).errors, []);
  assert.equal(checked(ir).verdict, 'proven');
  const mutant = structuredClone(ir);
  mutant.actions[0].guardExpr = 'on';
  const mr = checked(mutant);
  assert.equal(mr.invariants[0].status, 'broken');
  assert.equal(mr.invariants[0].brokenIn, 1);
  assert.equal(present(mr.invariants[0].violation).assign.fast, true);

  const guards = findSensitiveGuards(ir, { includeTrivial: true });
  const hit = guards.findings.find((f) => f.droppedConjunct === 'n < 3');
  assert.ok(hit, 'the guard drop is reported although the mutant never reached broken/ambiguous');
  assert.equal(hit.flippedInvariantId, 'small');
  assert.deepEqual(hit.witnessTrace, ['inc', 'inc']);
  assert.deepEqual(guards.inconclusive, []);

  const teeth = checkSpecTeeth(ir);
  assert.deepEqual(teeth.withTeeth, ['small']);
  assert.equal(present(teeth.invariants[0].brokenBy).kind, 'guard_relaxation', 'found by the very first (guard) mutant');
});

test('mutation checks cut short by the state cap are inconclusive, never "survived" or "insensitive"', () => {
  // `nonneg` is domain-trapped (x >= 0 with min 0): no mutant can break it. With room to finish,
  // that is "survived"; when every guard mutant runs into the state cap, nothing was established.
  const ir = fixture({
    id: 'capped_probe', title: 'Capped probe', depth: 40,
    sourceClauses: [{ id: 'c1', text: 'Three counters.' }], unsupportedClauses: [],
    vars: [{ name: 'x', type: 'int', init: 0, min: 0, max: 30, label: 'X' }, { name: 'y', type: 'int', init: 0, min: 0, max: 30, label: 'Y' }, { name: 'z', type: 'int', init: 0, min: 0, max: 30, label: 'Z' }],
    params: [], assumptions: [],
    actions: [
      { id: 'rx', label: 'Right', clauseId: 'c1', guardExpr: 'x < 2 && y < 31', effects: [{ var: 'x', expr: 'x + 1' }] },
      { id: 'uy', label: 'Up', clauseId: 'c1', guardExpr: 'y < 2 && x < 31', effects: [{ var: 'y', expr: 'y + 1' }] },
      { id: 'fz', label: 'Forward', clauseId: 'c1', guardExpr: 'z < 2 && x < 31', effects: [{ var: 'z', expr: 'z + 1' }] },
    ],
    invariants: [{ id: 'nonneg', name: 'Non-negative', kind: 'state', english: 'x is never negative', clauseId: 'c1', expr: 'x >= 0 && y >= 0' }],
  });
  assert.deepEqual(validateIR(ir).errors, []);
  assert.equal(checked(ir).verdict, 'proven');
  const roomy = checkSpecTeeth(ir, { maxMutations: 200, maxMs: 20000 });
  assert.deepEqual(roomy.survivedMutations, ['nonneg']);
  assert.deepEqual(roomy.inconclusive, []);
  const capped = checkSpecTeeth(ir, { probeMaxStates: 20, maxMutations: 200, maxMs: 20000 });
  assert.equal(capped.truncated, false, 'the mutation budget itself was not exhausted');
  assert.deepEqual(capped.survivedMutations, []);
  assert.deepEqual(capped.toothless, []);
  assert.deepEqual(capped.inconclusive, ['nonneg']);
  assert.equal(capped.invariants[0].status, 'inconclusive');
  assert.deepEqual(findSensitiveGuards(ir, { includeTrivial: true, probeMaxStates: 20 }).inconclusive, ['nonneg']);
  assert.deepEqual(findSensitiveGuards(ir, { includeTrivial: true }).inconclusive, []);
});

test('parameterized vars[].init expressions evaluate with exact rationals, enforce bounds, and match Python + Z3', () => {
  const ir = fixture({
    id: 'param_init', title: 'Parameterized init', depth: 6,
    sourceClauses: [{ id: 'c1', text: 'Account starts with {starting_balance} and spends {spend}.' }],
    unsupportedClauses: [],
    vars: [
      { name: 'bal', type: 'int', init: 'starting_balance', min: 0, max: 200, label: 'Balance' },
      { name: 'half', type: 'int', init: 'starting_balance / 2', min: 0, max: 100, label: 'Half balance' },
      { name: 'ready', type: 'bool', init: 'start_ready', label: 'Ready' },
      { name: 'phase', type: 'enum', values: ['idle', 'active'], init: "start_ready ? 'active' : 'idle'", label: 'Phase' },
    ],
    params: [
      { name: 'starting_balance', label: 'Starting balance', type: 'int', value: 100, min: 10, max: 300, step: 10, unit: '$', clauseId: 'c1' },
      { name: 'spend', label: 'Spend', type: 'int', value: 40, min: 10, max: 120, step: 10, unit: '$', clauseId: 'c1' },
      { name: 'start_ready', label: 'Start ready', type: 'bool', value: true, clauseId: 'c1' },
    ],
    assumptions: [],
    actions: [
      { id: 'buy', label: 'Buy', clauseId: 'c1', guardExpr: "ready && phase == 'active' && bal >= spend", effects: [{ var: 'bal', expr: 'bal - spend' }] },
    ],
    invariants: [
      { id: 'nonneg', name: 'Non-negative', kind: 'state', english: 'bal stays >= 0', clauseId: 'c1', expr: 'bal >= 0 && half == starting_balance / 2' },
      { id: 'at_least_half', name: 'At least half', kind: 'state', english: 'bal stays >= half', clauseId: 'c1', expr: 'bal >= half' },
    ],
  });

  // Default params: bal starts at 100, half=50; 2 buys reach bal=20 < 50 (broken).
  assert.equal(validateIR(ir).ok, true);
  const r1 = checked(ir);
  assert.equal(r1.verdict, 'broken');
  assert.equal(r1.invariants[0].status, 'proven');
  assert.equal(r1.invariants[1].status, 'broken');
  assert.equal(present(r1.invariants[1].counterexample).steps[0].state.bal, 100);
  assert.equal(present(r1.invariants[1].counterexample).steps[0].state.half, 50);

  // Sliding starting_balance live to 40 with spend=40 starts bal at 40, half=20; 1 buy hits 0 (broken).
  // Sliding starting_balance to 60 with spend=80 -> bal=60, buy disabled -> bal stays 60 >= 30 (proven).
  const r2 = checked(ir, { params: { starting_balance: 60, spend: 80 } });
  assert.equal(r2.verdict, 'proven');

  // Non-integer rational init (starting_balance = 11 -> 11/2) is rejected before BFS.
  const nonInt = verify(ir, { params: { starting_balance: 11 } });
  assert.equal(nonInt.ok, false);
  assert.ok(nonInt.errors.some((e) => e.path === 'vars[1].init' && e.code === 'domain' && /11\/2/.test(e.message)));

  // Out-of-bounds init (starting_balance = 250 > bal.max=200) is rejected before BFS.
  const oob = verify(ir, { params: { starting_balance: 250 } });
  assert.equal(oob.ok, false);
  assert.ok(oob.errors.some((e) => e.path === 'vars[0].init' && e.code === 'domain'));

  // Cross-check emitted Python and Z3 parity on the parameterized init model.
  const py = findPython();
  if (py?.z3 && py?.pytest && py?.hypothesis) {
    const h = generateHandoff(ir, { params: { starting_balance: 80, spend: 30 } });
    const dir = mkdtempSync(path.join(tmpdir(), 'cp-param-init-'));
    try {
      for (const f of h.files) writeFileSync(path.join(dir, f.name), f.content);
      for (const flag of ['--symbolic', '--explicit']) {
        const zr = runPython(py, ['model_z3.py', flag], { cwd: dir });
        assert.equal(zr.ok, true, `Z3 ${flag}: ${zr.stdout}${zr.stderr}`);
      }
      const pr = runPython(py, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py'], { cwd: dir });
      assert.equal(pr.ok, true, pr.stdout + pr.stderr);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('Fable repro: broken-vs-bounded branch parity classifies concrete violation with depth-limited alternate reading as broken', () => {
  const ir = fixture({
    id: 'fable_broken_bounded', title: 'Fable broken vs bounded', depth: 5,
    sourceClauses: [{ id: 'c1', text: 'Counter ticks up; oops sets bad when allowed; bad must stay false.' }],
    unsupportedClauses: [],
    vars: [
      { name: 'n', type: 'int', init: 0, min: 0, max: 40, label: 'Counter' },
      { name: 'bad', type: 'bool', init: false, label: 'Bad' },
    ],
    params: [],
    assumptions: [
      { id: 'allow', clauseId: 'c1', label: 'Allow oops', question: 'May oops fire?', yesLabel: 'Oops may fire.', noLabel: 'Oops cannot fire.', lean: true },
    ],
    actions: [
      { id: 'tick', label: 'Tick', clauseId: 'c1', guardExpr: 'n < 40', effects: [{ var: 'n', expr: 'n + 1' }] },
      { id: 'oops', label: 'Oops', clauseId: 'c1', guardExpr: 'allow && !bad', effects: [{ var: 'bad', expr: 'true' }] },
    ],
    invariants: [
      { id: 'never_bad', name: 'Never bad', kind: 'state', english: 'bad must stay false', clauseId: 'c1', expr: '!bad' },
    ],
  });
  const r = checked(ir);
  assert.equal(r.verdict, 'broken');
  assert.equal(r.counts.broken, 1);
  assert.equal(r.counts.bounded, 0);
  assert.equal(r.invariants[0].status, 'broken');
  assert.equal(r.invariants[0].brokenIn, 1);
  assert.equal(r.invariants[0].branches, 2);
  assert.deepEqual(present(r.invariants[0].counterexample).steps.slice(1).map((s) => s.actionId), ['oops']);
  assert.equal(present(r.invariants[0].counterexample).assign.allow, true);
  assert.ok(r.warnings.some((w) => w.code === 'partial_assumption_violation'));
});

test('verify() rejects invalid opts.params overrides cleanly instead of silently applying them', () => {
  const ir = counter();
  const boolIr = counter({
    params: [
      { name: 'limit', label: 'Limit', type: 'int', value: 5, min: 1, max: 10, step: 1, clauseId: 'c1' },
      { name: 'cap', label: 'Cap', type: 'int', value: 3, min: 1, max: 10, step: 1, clauseId: 'c1' },
      { name: 'enabled', label: 'Enabled', type: 'bool', value: true, clauseId: 'c1' },
    ],
  });
  for (const [label, badParams] of [
    ['float on int param', { cap: 2.5 }],
    ['NaN on int param', { cap: Number.NaN }],
    ['Infinity on int param', { cap: Number.POSITIVE_INFINITY }],
    ['out-of-range high', { cap: 99 }],
    ['out-of-range low', { cap: 0 }],
    ['string on int param', { cap: '3' as unknown as number }],
    ['number on bool param', { enabled: 1 as unknown as boolean }],
  ] as const) {
    const res = verify(boolIr, { params: badParams });
    assert.equal(res.ok, false, `${label} must fail verify()`);
    assert.ok(res.errors.length > 0, `${label} must return structured errors`);
  }
  // Valid override still succeeds.
  assert.equal(verify(ir, { params: { cap: 5 } }).ok, true);
});

test('Codex P1-3 repro: proposeFix rejects per-reading dead actions (!mode && n < 2) and parameter-toggle loopholes (bonus = false)', () => {
  // 1. Per-reading newly dead action: `inc` is enabled in both mode=true and mode=false in baseline.
  // Changing inc guard to `!mode && n < 2` kills `inc` completely in reading mode=true while leaving aggregate enabled > 0.
  const perReadingIr = fixture({
    id: 'per_reading_dead', title: 'Per-reading dead action', depth: 6,
    sourceClauses: [{ id: 'c1', text: 'Counter increments; tick toggles y; n must stay <= 2.' }],
    unsupportedClauses: [],
    vars: [
      { name: 'n', type: 'int', init: 0, min: 0, max: 4, label: 'N' },
      { name: 'y', type: 'bool', init: false, label: 'Y' },
    ],
    params: [],
    assumptions: [
      { id: 'mode', clauseId: 'c1', label: 'Strict mode', question: 'Is strict mode enabled?', yesLabel: 'Strict.', noLabel: 'Normal.', lean: true },
    ],
    actions: [
      { id: 'inc', label: 'Increment', clauseId: 'c1', guardExpr: 'mode ? n < 3 : n < 2', effects: [{ var: 'n', expr: 'n + 1' }] },
      { id: 'tick', label: 'Tick', clauseId: 'c1', guardExpr: 'true', effects: [{ var: 'y', expr: '!y' }] },
    ],
    invariants: [
      { id: 'cap', name: 'N <= 2', kind: 'state', english: 'n <= 2', clauseId: 'c1', expr: 'n <= 2' },
    ],
  });
  assert.equal(checked(perReadingIr).verdict, 'ambiguous');
  const killInModeTrue = { label: 'Disable inc in mode=true', source: 'claude', edits: [{ kind: 'guard' as const, actionId: 'inc', guardExpr: '!mode && n < 2' }] };
  assert.equal(proposeFix(perReadingIr, {}, { bundles: [killInModeTrue], search: false }).found, false, 'per-reading dead action must be rejected by default');
  assert.equal(proposeFix(perReadingIr, {}, { bundles: [killInModeTrue], search: false, allowDeadActions: false }).found, false);
  // Genuine non-dead fix (guard n < 2 in both readings) is still accepted.
  const cleanGuard = { label: 'Cap inc at 2', source: 'claude', edits: [{ kind: 'guard' as const, actionId: 'inc', guardExpr: 'n < 2' }] };
  assert.equal(proposeFix(perReadingIr, {}, { bundles: [cleanGuard], search: false }).found, true);

  // 2. Parameter-toggle loophole: toggling `bonus = false` disables `grant_bonus` to achieve a vacuous proof.
  const bonusIr = fixture({
    id: 'bonus_toggle', title: 'Bonus toggle loophole', depth: 6,
    sourceClauses: [{ id: 'c1', text: 'Bonus adds 2 to n; tick toggles y; n must stay <= 1.' }],
    unsupportedClauses: [],
    vars: [
      { name: 'n', type: 'int', init: 0, min: 0, max: 4, label: 'N' },
      { name: 'y', type: 'bool', init: false, label: 'Y' },
    ],
    params: [{ name: 'bonus', label: 'Bonus enabled', type: 'bool', value: true, clauseId: 'c1' }],
    assumptions: [],
    actions: [
      { id: 'grant_bonus', label: 'Grant bonus', clauseId: 'c1', guardExpr: 'bonus && n < 2', effects: [{ var: 'n', expr: 'n + 2' }] },
      { id: 'tick', label: 'Tick', clauseId: 'c1', guardExpr: 'true', effects: [{ var: 'y', expr: '!y' }] },
    ],
    invariants: [
      { id: 'cap', name: 'N <= 1', kind: 'state', english: 'n <= 1', clauseId: 'c1', expr: 'n <= 1' },
    ],
  });
  const bonusOff = { label: 'Turn off bonus', source: 'claude', edits: [{ kind: 'param' as const, name: 'bonus', value: false }] };
  assert.equal(proposeFix(bonusIr, {}, { bundles: [bonusOff], search: false }).found, false, 'bonus=false loophole must be rejected by default');
  assert.equal(proposeFix(bonusIr, {}, { bundles: [bonusOff], search: false, allowDeadActions: false }).found, false);
  assert.equal(proposeFix(bonusIr).found, false, 'search must not silently pick bonus=false when it kills grant_bonus');
});

test('Codex P2-10 repro: validateParamOverrides rejects unknown param keys and checkVacuity guards failed verify()', () => {
  const ir = counter();
  const badKey = verify(ir, { params: { pirce: 20 } });
  assert.equal(badKey.ok, false, 'unknown param key pirce must be rejected, not silently ignored');
  assert.ok(badKey.errors.some((e) => e.code === 'unknown_parameter' && e.path === 'params.pirce'));

  // checkVacuity must return ok:false cleanly instead of throwing on res.actionStats.forEach when verify() fails.
  const vacUnknown = checkVacuity(ir, { params: { pirce: 20 } });
  assert.equal(vacUnknown.ok, false);
  assert.equal(vacUnknown.result, null);
  assert.ok(vacUnknown.issues.some((i) => i.code === 'unknown_parameter'));

  const vacOutOfRange = checkVacuity(ir, { params: { cap: 999 } });
  assert.equal(vacOutOfRange.ok, false);
  assert.equal(vacOutOfRange.result, null);
  assert.ok(vacOutOfRange.issues.some((i) => i.code === 'domain'));
});

test('never-evaluated terminal and step invariants never certify proven (livelock and deadlock repros)', () => {
  // 1. Livelocking model: phase flips between review and hold forever; terminal invariant `settled` is never evaluated.
  const livelock = fixture({
    id: 'livelock_terminal', title: 'Livelock terminal repro', depth: 8,
    sourceClauses: [{ id: 'c1', text: 'Phase flips between review and hold; at rest it must be settled.' }],
    unsupportedClauses: [],
    vars: [
      { name: 'phase', type: 'enum', values: ['review', 'hold'], init: 'review', label: 'Phase' },
      { name: 'settled', type: 'bool', init: false, label: 'Settled' },
    ],
    params: [],
    assumptions: [],
    actions: [
      { id: 'to_hold', label: 'To hold', clauseId: 'c1', guardExpr: "phase == 'review'", effects: [{ var: 'phase', expr: "'hold'" }] },
      { id: 'to_review', label: 'To review', clauseId: 'c1', guardExpr: "phase == 'hold'", effects: [{ var: 'phase', expr: "'review'" }] },
    ],
    invariants: [
      { id: 'must_settle', name: 'Settled at rest', kind: 'terminal', english: 'At rest, settled is true.', clauseId: 'c1', expr: 'settled' },
    ],
  });
  const liveRes = checked(livelock);
  assert.equal(liveRes.branches[0].terminals, 0);
  assert.equal(liveRes.branches[0].evalCounts.must_settle, 0);
  assert.equal(liveRes.invariants[0].status, 'incomplete', 'never-evaluated terminal invariant must never be proven');
  assert.equal(liveRes.invariants[0].evaluatedIn, 0);
  assert.equal(liveRes.invariants[0].vacuous, true);
  assert.equal(liveRes.verdict, 'incomplete');
  assert.ok(liveRes.warnings.some((w) => w.code === 'vacuous_invariant'));

  // 2. Deadlocked model: zero transitions fire; step invariant is never evaluated.
  const deadlockedStep = fixture({
    id: 'deadlock_step', title: 'Deadlocked step repro', depth: 6,
    sourceClauses: [{ id: 'c1', text: 'A locked counter never transitions.' }],
    unsupportedClauses: [],
    vars: [{ name: 'n', type: 'int', init: 0, min: 0, max: 5, label: 'Count' }],
    params: [],
    assumptions: [],
    actions: [
      { id: 'blocked', label: 'Blocked', clauseId: 'c1', guardExpr: 'n > 3', effects: [{ var: 'n', expr: 'n + 1' }] },
    ],
    invariants: [
      { id: 'step_ok', name: 'Step increases', kind: 'step', english: 'Every step increases n.', clauseId: 'c1', expr: 'next_n > prev_n' },
    ],
  });
  const stepRes = checked(deadlockedStep);
  assert.equal(stepRes.transitions, 0);
  assert.equal(stepRes.branches[0].evalCounts.step_ok, 0);
  assert.equal(stepRes.invariants[0].status, 'incomplete', 'never-evaluated step invariant must never be proven');
  assert.equal(stepRes.invariants[0].evaluatedIn, 0);
  assert.equal(stepRes.invariants[0].vacuous, true);
  assert.equal(stepRes.verdict, 'incomplete');
  assert.ok(stepRes.warnings.some((w) => w.code === 'vacuous_invariant'));

  // 3. Multi-branch: one reading violates a terminal invariant while the other livelocks -> broken (never ambiguous).
  const mixed = fixture({
    id: 'mixed_terminal', title: 'Mixed livelock terminal', depth: 8,
    sourceClauses: [{ id: 'c1', text: 'Either stops in hold or flips back.' }],
    unsupportedClauses: [],
    vars: [
      { name: 'phase', type: 'enum', values: ['review', 'hold'], init: 'review', label: 'Phase' },
      { name: 'settled', type: 'bool', init: false, label: 'Settled' },
    ],
    params: [],
    assumptions: [{ id: 'loops', clauseId: 'c1', label: 'Loops', question: 'Does hold loop back?', yesLabel: 'Loops.', noLabel: 'Stops.', defaultState: 'unknown', lean: true }],
    actions: [
      { id: 'to_hold', label: 'To hold', clauseId: 'c1', guardExpr: "phase == 'review'", effects: [{ var: 'phase', expr: "'hold'" }] },
      { id: 'to_review', label: 'To review', clauseId: 'c1', guardExpr: "loops && phase == 'hold'", effects: [{ var: 'phase', expr: "'review'" }] },
    ],
    invariants: [
      { id: 'must_settle', name: 'Settled at rest', kind: 'terminal', english: 'At rest, settled is true.', clauseId: 'c1', expr: 'settled' },
    ],
  });
  const mixedRes = checked(mixed);
  assert.equal(mixedRes.invariants[0].brokenIn, 1);
  assert.equal(mixedRes.invariants[0].evaluatedIn, 1);
  assert.equal(mixedRes.invariants[0].status, 'broken', 'livelocking branch cannot certify ambiguous holding reading');
  assert.equal(findDistinguishingQuestion(mixed, {}, mixedRes), null);
});

test('verdict lattice is monotone under assumptionsTruncated when no branch is soundly holding (32/64 vs 64/64)', () => {
  const assumptions = Array.from({ length: 7 }, (_, i) => ({
    id: `a${i}`, clauseId: 'c1', label: `A${i}`, question: `Allow a${i}?`,
    yesLabel: 'Yes.', noLabel: 'No.', defaultState: 'unknown' as const, lean: true,
  }));
  const makeIr = (invExpr: string) => fixture({
    id: 'mono_trunc', title: 'Monotonicity under 7 open assumptions', depth: 1,
    sourceClauses: [{ id: 'c1', text: 'Counter increments up to 5 with 7 open assumptions.' }],
    unsupportedClauses: [],
    vars: [{ name: 'n', type: 'int', init: 0, min: 0, max: 5, label: 'N' }],
    params: [],
    assumptions,
    actions: [{
      id: 'inc', label: 'Inc', clauseId: 'c1',
      // Reference a0..a5 twice and a6 once so a0..a5 are branched (64 worlds) and a6 is dropped (assumptionsTruncated=true).
      guardExpr: 'n < 5 && (a0 || !a0) && (a0 || !a0) && (a1 || !a1) && (a1 || !a1) && (a2 || !a2) && (a2 || !a2) && (a3 || !a3) && (a3 || !a3) && (a4 || !a4) && (a4 || !a4) && (a5 || !a5) && (a5 || !a5) && (a6 || !a6)',
      effects: [{ var: 'n', expr: 'n + 1' }],
    }],
    invariants: [{ id: 'check', name: 'Check', kind: 'state', english: 'check', clauseId: 'c1', expr: invExpr }],
  });

  // depth: 1 leaves every branch non-exhaustive (hasSoundHolding === false).
  // Half-broken (32/64) and all-broken (64/64) must BOTH return 'incomplete' under assumptionsTruncated.
  const halfBrokenIr = makeIr('a0 || n == 0');
  const allBrokenIr = makeIr('n == 0');
  const halfRes = checked(halfBrokenIr);
  const allRes = checked(allBrokenIr);

  assert.equal(halfRes.assumptionsTruncated, true);
  assert.equal(halfRes.branches.length, 64);
  assert.equal(halfRes.invariants[0].brokenIn, 32);
  assert.equal(halfRes.invariants[0].status, 'incomplete', '32/64 broken under assumptionsTruncated + !hasSoundHolding must be incomplete');

  assert.equal(allRes.assumptionsTruncated, true);
  assert.equal(allRes.branches.length, 64);
  assert.equal(allRes.invariants[0].brokenIn, 64);
  assert.equal(allRes.invariants[0].status, 'incomplete', '64/64 broken under assumptionsTruncated must also be incomplete');

  const py = findPython();
  if (py?.z3) {
    for (const [label, ir] of [['32/64', halfBrokenIr], ['64/64', allBrokenIr]] as const) {
      const dir = mkdtempSync(path.join(tmpdir(), 'claude-proof-mono-'));
      try {
        const h = generateHandoff(ir);
        for (const f of h.files) writeFileSync(path.join(dir, f.name), f.content);
        const z = runPython(py, ['model_z3.py', '--explicit'], { cwd: dir });
        assert.equal(z.ok, true, `${label} Z3 failed: ${z.stdout}\n${z.stderr}`);
        const m = /^RESULT (.*)$/m.exec(z.stdout);
        assert.ok(m, `${label} missing RESULT`);
        const out = JSON.parse(m[1]);
        assert.equal(out.verdicts.check, 'incomplete', `${label} Z3 must match JS 'incomplete'`);
        assert.equal(out.agrees, true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }
});

test('findDistinguishingQuestion populates q.invariant.expr for UI outcome attribution', () => {
  const ir = switches();
  const q = present(findDistinguishingQuestion(ir));
  const inv = present(ir.invariants.find((v) => v.id === q.invariantId));
  assert.equal(q.invariant.expr, inv.expr);
  assert.ok(typeof q.invariant.expr === 'string' && q.invariant.expr.length > 0);
});

test('findAtomicFolds allocates a collision-free pending variable when IR already declares int __fold_pending', () => {
  const ir = fixture({
    id: 'fold_collision_test', title: 'Fold synthetic var collision test', depth: 8,
    sourceClauses: [{ id: 'c1', text: 'Cure clock and force majeure with user var named __fold_pending.' }],
    unsupportedClauses: [],
    vars: [
      { name: '__fold_pending', type: 'int', init: 0, min: 0, max: 3, label: 'User pending days' },
      { name: 'fm', type: 'bool', init: false, label: 'FM active' },
      { name: 'terminated', type: 'bool', init: false, label: 'Terminated' },
    ],
    params: [], assumptions: [],
    actions: [
      { id: 'tick', label: 'Day passes', clauseId: 'c1', guardExpr: '!terminated && !fm && __fold_pending < 2', effects: [{ var: '__fold_pending', expr: '__fold_pending + 1' }] },
      { id: 'fm_start', label: 'FM starts', clauseId: 'c1', guardExpr: '!fm && !terminated', effects: [{ var: 'fm', expr: 'true' }] },
      { id: 'fm_end', label: 'FM ends', clauseId: 'c1', guardExpr: 'fm && !terminated', effects: [{ var: 'fm', expr: 'false' }] },
      {
        id: 'expire_and_terminate', label: 'Last day expires and terminates', clauseId: 'c1',
        guardExpr: '!terminated && !fm && __fold_pending == 2',
        effects: [{ var: '__fold_pending', expr: '__fold_pending + 1' }, { var: 'terminated', expr: 'true' }],
      },
    ],
    invariants: [
      { id: 'no_term_during_fm', name: 'No termination during FM', kind: 'step', english: 'Never terminate during FM', clauseId: 'c1', expr: '!(next_terminated && !prev_terminated && prev_fm)' },
    ],
  });

  assert.equal(checked(ir).verdict, 'proven');
  const folds = findAtomicFolds(ir);
  assert.equal(folds.ok, true);
  assert.equal(folds.findings.length, 1);
  assert.equal(folds.findings[0].actionId, 'expire_and_terminate');
  assert.equal(folds.findings[0].flippedInvariantId, 'no_term_during_fm');
  assert.ok(folds.findings[0].interveningActions.includes('fm_start'));
});

test('findSensitiveGuards excludes enum setup-phase locks while preserving genuine domain guards and non-monotonic checks', () => {
  // Enum decision-phase model: setup actions mutate inputs while decision == 'pending',
  // evaluate transitions decision away from 'pending' monotonically via a ternary,
  // and execute checks a non-init enum value (cond == 'true').
  const ir = fixture({
    id: 'enum_phase_locks', title: 'Enum setup-phase locks', depth: 8,
    sourceClauses: [{ id: 'c1', text: 'Inputs set before evaluation; execution only when allowed.' }],
    unsupportedClauses: [],
    vars: [
      { name: 'decision', type: 'enum', values: ['pending', 'allowed', 'denied'], init: 'pending', label: 'Decision' },
      { name: 'income', type: 'int', init: 100, min: 0, max: 300, label: 'Income' },
      { name: 'deny_flag', type: 'bool', init: false, label: 'Explicit deny' },
      { name: 'performed', type: 'bool', init: false, label: 'Performed' },
    ],
    params: [], assumptions: [],
    actions: [
      { id: 'raise_income', label: 'Raise income', clauseId: 'c1', guardExpr: "decision == 'pending' && income < 200", effects: [{ var: 'income', expr: '200' }] },
      { id: 'set_deny', label: 'Set deny', clauseId: 'c1', guardExpr: "decision == 'pending' && !deny_flag", effects: [{ var: 'deny_flag', expr: 'true' }] },
      { id: 'evaluate', label: 'Evaluate', clauseId: 'c1', guardExpr: "decision == 'pending'", effects: [{ var: 'decision', expr: "(!deny_flag && income <= 150) ? 'allowed' : 'denied'" }] },
      { id: 'perform', label: 'Perform', clauseId: 'c1', guardExpr: "decision == 'allowed' && !performed", effects: [{ var: 'performed', expr: 'true' }] },
    ],
    invariants: [
      { id: 'no_allow_on_deny', name: 'Explicit deny blocks allow', kind: 'state', english: 'Never allowed when denied', clauseId: 'c1', expr: "decision != 'allowed' || (!deny_flag && income <= 150)" },
      { id: 'perform_only_allowed', name: 'Perform only when allowed', kind: 'state', english: 'Only perform if allowed', clauseId: 'c1', expr: "!performed || decision == 'allowed'" },
    ],
  });
  assert.equal(checked(ir).verdict, 'proven');
  const probe = findSensitiveGuards(ir);
  assert.equal(probe.ok, true);
  // None of the `decision == 'pending'` setup or evaluate locks should be flagged!
  assert.ok(!probe.findings.some((f) => f.droppedConjunct === "decision == 'pending'"),
    `setup/decision phase lock must be excluded, got: ${JSON.stringify(probe.findings.map((f) => [f.actionId, f.droppedConjunct]))}`);
  // Non-init enum domain guard `decision == 'allowed'` on `perform` MUST still be flagged!
  assert.ok(probe.findings.some((f) => f.actionId === 'perform' && f.droppedConjunct === "decision == 'allowed'" && f.selfLifecycle === false));

  // With includeTrivial: true, enum setup locks are flagged with selfLifecycle: true.
  const withTrivial = findSensitiveGuards(ir, { includeTrivial: true });
  const pendingFindings = withTrivial.findings.filter((f) => f.droppedConjunct === "decision == 'pending'");
  assert.ok(pendingFindings.length > 0);
  assert.ok(pendingFindings.every((f) => f.selfLifecycle === true));

  // Non-monotonic enum var: if another action can reset `status` back to `'pending'`,
  // input-setup action `raise_income`'s `status == 'pending'` is NOT a monotonic setup lock.
  const nonMono = fixture({
    id: 'enum_non_mono', title: 'Non-monotonic enum', depth: 8,
    sourceClauses: [{ id: 'c1', text: 'Status can reset back to pending.' }],
    unsupportedClauses: [],
    vars: [
      { name: 'status', type: 'enum', values: ['pending', 'approved'], init: 'pending', label: 'Status' },
      { name: 'high', type: 'bool', init: false, label: 'High' },
    ],
    params: [], assumptions: [],
    actions: [
      { id: 'mark_high', label: 'Mark high', clauseId: 'c1', guardExpr: "status == 'pending' && !high", effects: [{ var: 'high', expr: 'true' }] },
      { id: 'approve', label: 'Approve', clauseId: 'c1', guardExpr: "status == 'pending' && !high", effects: [{ var: 'status', expr: "'approved'" }] },
      { id: 'reopen', label: 'Reopen', clauseId: 'c1', guardExpr: "status == 'approved'", effects: [{ var: 'status', expr: "'pending'" }] },
    ],
    invariants: [
      { id: 'never_approved_high', name: 'Never approved while high', kind: 'state', english: 'Never approved when high', clauseId: 'c1', expr: "!(status == 'approved' && high)" },
    ],
  });
  assert.equal(checked(nonMono).verdict, 'proven');
  const nmProbe = findSensitiveGuards(nonMono);
  assert.ok(nmProbe.findings.some((f) => f.actionId === 'mark_high' && f.droppedConjunct === "status == 'pending'"),
    'non-monotonic enum guard on non-mutating action must NOT be silently excluded');
});

test('checkSpecTeeth targets invariant-relevant actions first and never clears truncated on cap exhaustion', () => {
  // 5 unrelated setup actions precede the relevant `evaluate` and `perform` actions.
  const ir = fixture({
    id: 'targeted_teeth', title: 'Targeted mutation teeth', depth: 8,
    sourceClauses: [{ id: 'c1', text: 'Setup then evaluate then perform.' }],
    unsupportedClauses: [],
    vars: [
      { name: 'phase', type: 'enum', values: ['setup', 'ready', 'done'], init: 'setup', label: 'Phase' },
      { name: 'opt', type: 'enum', values: ['a', 'b', 'c', 'd', 'e'], init: 'a', label: 'Option' },
      { name: 'cond', type: 'enum', values: ['unknown', 'ok', 'fail'], init: 'unknown', label: 'Cond' },
      { name: 'performed', type: 'bool', init: false, label: 'Performed' },
    ],
    params: [], assumptions: [],
    actions: [
      { id: 's1', label: 'S1', clauseId: 'c1', guardExpr: "phase == 'setup'", effects: [{ var: 'opt', expr: "'b'" }, { var: 'phase', expr: "'ready'" }] },
      { id: 's2', label: 'S2', clauseId: 'c1', guardExpr: "phase == 'setup'", effects: [{ var: 'opt', expr: "'c'" }, { var: 'phase', expr: "'ready'" }] },
      { id: 's3', label: 'S3', clauseId: 'c1', guardExpr: "phase == 'setup'", effects: [{ var: 'opt', expr: "'d'" }, { var: 'phase', expr: "'ready'" }] },
      { id: 's4', label: 'S4', clauseId: 'c1', guardExpr: "phase == 'setup'", effects: [{ var: 'opt', expr: "'e'" }, { var: 'phase', expr: "'ready'" }] },
      { id: 'evaluate', label: 'Evaluate', clauseId: 'c1', guardExpr: "phase == 'ready' && cond == 'unknown'", effects: [{ var: 'cond', expr: "opt == 'b' ? 'ok' : 'fail'" }] },
      { id: 'perform', label: 'Perform', clauseId: 'c1', guardExpr: "phase == 'ready' && cond == 'ok' && !performed", effects: [{ var: 'performed', expr: 'true' }, { var: 'phase', expr: "'done'" }] },
    ],
    invariants: [
      { id: 'eval_before_perform', name: 'Eval before perform', kind: 'state', english: 'Never perform before eval', clauseId: 'c1', expr: "!performed || cond != 'unknown'" },
      { id: 'eval_correct', name: 'Eval correct', kind: 'step', english: 'Evaluate computes cond', clauseId: 'c1', expr: "action != 'evaluate' || ((next_cond == 'ok') == (prev_opt == 'b'))" },
    ],
  });
  assert.equal(checked(ir).verdict, 'proven');

  // With a modest mutation budget, targeted mutation breaks BOTH invariants cleanly (0 false survivedMutations).
  const targeted = checkSpecTeeth(ir, { maxMutations: 20 });
  assert.equal(targeted.ok, true);
  assert.equal(targeted.truncated, false);
  assert.deepEqual(targeted.withTeeth.sort(), ['eval_before_perform', 'eval_correct']);
  assert.deepEqual(targeted.survivedMutations, []);
  assert.deepEqual(targeted.inconclusive, []);

  // Budget exhaustion off-by-one check: test EVERY small cap from 1..15 on a model with a genuine
  // domain-trapped invariant (`n >= 0`) so remaining.size > 0; whenever mutations are capped before
  // all candidates finish, truncated MUST be true and survivedMutations MUST be empty!
  const manyMutants = fixture({
    id: 'cap_boundary', title: 'Cap boundary', depth: 4,
    sourceClauses: [{ id: 'c1', text: 'Counters.' }],
    unsupportedClauses: [],
    vars: [
      { name: 'n', type: 'int', init: 0, min: 0, max: 3, label: 'N' },
      { name: 'e', type: 'enum', values: ['a', 'b', 'c', 'd'], init: 'a', label: 'E' },
    ],
    params: [], assumptions: [],
    actions: [
      { id: 'step1', label: 'Step 1', clauseId: 'c1', guardExpr: "n < 2 && e == 'a'", effects: [{ var: 'n', expr: 'n + 1' }, { var: 'e', expr: "'b'" }] },
      { id: 'step2', label: 'Step 2', clauseId: 'c1', guardExpr: "n < 2 && e == 'b'", effects: [{ var: 'n', expr: 'n + 1' }, { var: 'e', expr: "'c'" }] },
    ],
    invariants: [
      { id: 'nonneg', name: 'Non-negative', kind: 'state', english: 'n >= 0', clauseId: 'c1', expr: 'n >= 0' },
    ],
  });
  // Total candidates across all 3 phases exceeds 15, so any maxMutations in 1..15 MUST set truncated=true.
  for (let cap = 1; cap <= 15; cap++) {
    const r = checkSpecTeeth(manyMutants, { maxMutations: cap });
    assert.equal(r.truncated, true, `maxMutations=${cap} must report truncated=true (never falsely false)`);
    assert.deepEqual(r.survivedMutations, [], `maxMutations=${cap} must mark remaining inconclusive, never survivedMutations`);
    assert.deepEqual(r.inconclusive, ['nonneg']);
  }
});

test('checkVacuity emits domain_trapped_invariant, guard_echo_invariant, and non_hinging_assumption warnings', () => {
  const ir = fixture({
    id: 'static_warnings_probe', title: 'Static warnings probe', depth: 6,
    sourceClauses: [{ id: 'c1', text: 'Rules with domain-trapped, guard-echo, and non-hinging constructs.' }],
    unsupportedClauses: [],
    vars: [
      { name: 'refunded', type: 'int', init: 0, min: 0, max: 2, label: 'Refunded' },
      { name: 'balance', type: 'int', init: 2, min: 0, max: 5, label: 'Balance' },
      { name: 'used', type: 'bool', init: false, label: 'Used' },
      { name: 'audit_flag', type: 'bool', init: false, label: 'Audit flag' },
    ],
    params: [
      { name: 'max_refund', label: 'Max refund', type: 'int', value: 2, min: 1, max: 5, step: 1, clauseId: 'c1' },
      { name: 'real_cap', label: 'Real cap', type: 'int', value: 3, min: 1, max: 5, step: 1, clauseId: 'c1' },
    ],
    assumptions: [
      { id: 'unused_in_verdict', clauseId: 'c1', label: 'Extra flag', question: 'Set audit flag?', yesLabel: 'Yes', noLabel: 'No', lean: true, defaultState: 'unknown' },
    ],
    actions: [
      {
        id: 'refund', label: 'Refund', clauseId: 'c1',
        guardExpr: '!used && balance >= 1 && refunded < max_refund',
        effects: [
          { var: 'refunded', expr: 'refunded + 1' },
          { var: 'balance', expr: 'balance - 1' },
          { var: 'used', expr: 'true' },
          { var: 'audit_flag', expr: 'unused_in_verdict' },
        ],
      },
    ],
    invariants: [
      { id: 'lit_trapped', name: 'Literal trapped', kind: 'state', english: 'refunded <= 2', clauseId: 'c1', expr: 'refunded <= 2' },
      { id: 'param_trapped', name: 'Param trapped', kind: 'state', english: 'refunded <= max_refund', clauseId: 'c1', expr: 'refunded <= max_refund' },
      { id: 'not_trapped', name: 'Not trapped', kind: 'state', english: 'balance <= real_cap', clauseId: 'c1', expr: 'balance <= real_cap' },
      { id: 'echo_single', name: 'Echo single', kind: 'step', english: 'Refund needs balance >= 1', clauseId: 'c1', expr: "action != 'refund' || prev_balance >= 1" },
      { id: 'echo_neg', name: 'Echo negated eq', kind: 'step', english: 'Refund only when unused', clauseId: 'c1', expr: "!(action == 'refund') || !prev_used" },
      { id: 'real_step', name: 'Real step', kind: 'step', english: 'Refund decreases balance', clauseId: 'c1', expr: "action != 'refund' || next_balance == prev_balance - 1" },
    ],
  });

  const vac = checkVacuity(ir);
  assert.equal(vac.ok, true);
  const byCode = (code: string) => vac.issues.filter((i) => i.code === code).map((i) => i.target).sort();
  assert.deepEqual(byCode('domain_trapped_invariant'), ['invariant:lit_trapped', 'invariant:param_trapped']);
  assert.deepEqual(byCode('guard_echo_invariant'), ['invariant:echo_neg', 'invariant:echo_single']);
  assert.deepEqual(byCode('non_hinging_assumption'), ['assumption:unused_in_verdict']);
  assert.ok(vac.issues.filter((i) => ['domain_trapped_invariant', 'guard_echo_invariant', 'non_hinging_assumption'].includes(i.code)).every((i) => i.severity === 'warning'));
});
