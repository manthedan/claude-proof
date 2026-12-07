// Claude Proof — local evaluation (no network, no API key).
//
// Checks the deterministic half of the system against hand-written
// expectations: the safe expression parser, the IR engine and model checker,
// the twelve eval cases, the distinguishing-trace finder, the vacuity gate,
// honest abstention, repair search, and the generated Python contracts (parsed
// always when Python exists; executed when z3 / hypothesis / pytest exist).

import type { CheckedModel, IR, Trace, GateResult } from '../shared/types.ts';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CASES, TWIN_PAIRS, caseText } from './cases.ts';
import { STRESS_CASES } from './stress-cases.ts';
import { ExprError, check as checkExpr, evaluate, parse } from '../shared/expr.ts';
import { MAX_BRANCH_ASSUMPTIONS, normalizeIR, validateIR } from '../shared/ir.ts';
import { applyEdits, findDistinguishingQuestion, proposeFix, replay, verify } from '../shared/solver.ts';
import { reconcile, type BackendResult, type ReconcileVerdict } from '../shared/algebra.ts';
import { abstainOnUnaccounted, runGate } from '../shared/gate.ts';
import { generateHandoff } from '../shared/codegen.ts';
import { PRESETS } from '../shared/presets/index.ts';
import { describePython, findPython, runPython } from '../scripts/python-env.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const clone = <T>(x: T): T => structuredClone(x);
const statuses = (result: CheckedModel) => Object.fromEntries(result.invariants.map((v) => [v.id, v.status]));
const events = (trace: Trace | null) => { assert.ok(trace); return trace.steps.map(s => s.actionId).filter(id => id !== null); };

class Skip {
  readonly reason: string;
  constructor(reason: string) { this.reason = reason; }
}
const skip = (reason: string) => new Skip(reason);

function verifyCase(ir: unknown, options: import('../shared/types.ts').VerifyOptions = {}) {
  const result = verify(ir, options);
  assert.ok(result.ok, 'the eval fixture must pass IR validation');
  return result;
}

function createSuite() {
  const results: { group: string; name: string; status: 'skip' | 'pass' | 'fail'; detail: string }[] = [];
  let group = '';
  return {
    results,
    group(name: string) { group = name; },
    check(name: string, fn: () => unknown) {
      try {
        const out = fn();
        if (out instanceof Skip) results.push({ group, name, status: 'skip', detail: out.reason });
        else results.push({ group, name, status: 'pass', detail: typeof out === 'string' ? out : '' });
      } catch (err) {
        results.push({ group, name, status: 'fail', detail: String(err instanceof Error ? err.message : err).split('\n').slice(0, 6).join('\n') });
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Synthetic models with hand-derived answers
// ---------------------------------------------------------------------------

/** k independent switches: assumption a_i decides whether flag h_i can ever be set. */
function switches(k: number) {
  const ids = Array.from({ length: k }, (_, i) => i + 1);
  return normalizeIR({
    id: `switches_${k}`, title: `${k} switches`, depth: k + 1,
    sourceClauses: [{ id: 'c1', text: 'Each switch may be thrown once, if its rule allows it.' }],
    vars: ids.map((i) => ({ name: `h${i}`, type: 'bool', init: false, label: `Switch ${i}` })),
    assumptions: ids.map((i) => ({ id: `a${i}`, clauseId: 'c1', label: `Rule ${i}`, question: `May switch ${i} be thrown?`, yesLabel: `Switch ${i} may be thrown.`, noLabel: `Switch ${i} may not be thrown.`, defaultState: 'unknown', lean: false })),
    actions: ids.map((i) => ({ id: `throw${i}`, label: `Throw switch ${i}`, clauseId: 'c1', guardExpr: `a${i} && !h${i}`, effects: [{ var: `h${i}`, expr: 'true' }] })),
    invariants: [
      ...ids.map((i) => ({ id: `off${i}`, name: `Switch ${i} stays off`, kind: 'state', english: `Switch ${i} is never thrown.`, clauseId: 'c1', expr: `!h${i}` })),
      { id: 'not_all', name: 'Never all on', kind: 'state', english: 'The switches are never all on together.', clauseId: 'c1', expr: `!(${ids.map((i) => `h${i}`).join(' && ')})` },
    ],
  });
}

/** n counts 0..3 by ones, with a jump from 1 to 3. One invariant of each kind. */
function counter() {
  return normalizeIR({
    id: 'counter', title: 'Counter', depth: 6,
    sourceClauses: [{ id: 'c1', text: 'A counter goes up by one until it reaches three. From one it may also jump straight to three.' }],
    vars: [{ name: 'n', type: 'int', init: 0, min: 0, max: 3, label: 'Count' }],
    actions: [
      { id: 'inc', label: 'Count up', clauseId: 'c1', guardExpr: 'n < 3', effects: [{ var: 'n', expr: 'n + 1' }] },
      { id: 'jump', label: 'Jump', clauseId: 'c1', guardExpr: 'n == 1', effects: [{ var: 'n', expr: 'n + 2' }] },
    ],
    invariants: [
      { id: 'in_range', name: 'In range', kind: 'state', english: 'The count never passes three.', clauseId: 'c1', expr: 'n <= 3' },
      { id: 'small_steps', name: 'Small steps', kind: 'step', english: 'The count never grows by more than one at a time.', clauseId: 'c1', expr: 'next_n - prev_n <= 1' },
      { id: 'ends_at_three', name: 'Ends at three', kind: 'terminal', english: 'When nothing more can happen, the count is three.', clauseId: 'c1', expr: 'n == 3' },
    ],
  });
}

/** Two open questions: `a` decides two invariants, `b` decides one. */
function ranking() {
  return normalizeIR({
    id: 'ranking', title: 'Ranking', depth: 4,
    sourceClauses: [{ id: 'c1', text: 'Two doors may be opened, if the rules allow it.' }],
    vars: [
      { name: 'x', type: 'int', init: 0, min: 0, max: 1, label: 'Door one' },
      { name: 'y', type: 'int', init: 0, min: 0, max: 1, label: 'Door two' },
    ],
    assumptions: [
      { id: 'b', clauseId: 'c1', label: 'Door two', question: 'May door two be opened?', yesLabel: 'Door two may be opened.', noLabel: 'Door two stays shut.', defaultState: 'unknown', lean: false },
      { id: 'a', clauseId: 'c1', label: 'Door one', question: 'May door one be opened?', yesLabel: 'Door one may be opened.', noLabel: 'Door one stays shut.', defaultState: 'unknown', lean: false },
    ],
    actions: [
      { id: 'open_one', label: 'Open door one', clauseId: 'c1', guardExpr: 'a && x == 0', effects: [{ var: 'x', expr: '1' }] },
      { id: 'open_two', label: 'Open door two', clauseId: 'c1', guardExpr: 'b && y == 0', effects: [{ var: 'y', expr: '1' }] },
    ],
    invariants: [
      { id: 'one_shut', name: 'Door one shut', kind: 'state', english: 'Door one is never open.', clauseId: 'c1', expr: 'x == 0' },
      { id: 'one_shut_step', name: 'Door one never moves', kind: 'step', english: 'Door one never changes.', clauseId: 'c1', expr: 'next_x == prev_x' },
      { id: 'two_shut', name: 'Door two shut', kind: 'state', english: 'Door two is never open.', clauseId: 'c1', expr: 'y == 0' },
    ],
  });
}

// ---------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------

function parserChecks(t: ReturnType<typeof createSuite>) {
  t.group('Safe expression parser');

  t.check('evaluates arithmetic, comparison, logic, ternary and the whitelisted functions', () => {
    const env = { x: 7, y: -2, on: true, off: false, mode: 'run' };
    const table: [string, number | boolean][] = [
      ['1 + 2 * 3', 7], ['(1 + 2) * 3', 9], ['x - y - 1', 8], ['-x + 10', 3], ['8 / 2 / 2', 2], ['7 % 3', 1], ['-7 % 3', 2],
      ['x >= 7', true], ['x > 7', false], ['x <= 6', false], ['y < 0', true], ['x == 7', true], ['x != 7', false],
      ['on && !off', true], ['off || on', true], ['on and not off', true], ['off or off', false], ['!on', false],
      ['x > 5 ? 1 : 2', 1], ['off ? 1 : on ? 2 : 3', 2], ["mode == 'run'", true], ["mode != 'idle' && x > 0", true],
      ['min(x, 3, 5)', 3], ['max(x, y)', 7], ['abs(y)', 2], ['floor(x / 2)', 3], ['ceil(x / 2)', 4], ['if(on, x, y)', 7],
      ['1 + 2 < 4 == on', true], ['off && x / 0 > 1', false], ['on || x / 0 > 1', true],
    ];
    for (const [src, want] of table) assert.equal(evaluate(src, env), want, src);
    return `${table.length} expressions`;
  });

  t.check('rejects everything outside the grammar, and never runs it', () => {
    const key = '__claude_proof_canary__';
    Reflect.set(globalThis, key, 0);
    const call = (name: string, arg: string) => `${name}(${arg})`;
    const hostile = [
      call('ev' + 'al', '"1"'), call('Func' + 'tion', '"return 1"'), call('require', '"fs"'), call('import', '"fs"'), call('constructor', '1'),
      `globalThis.${key} = 1`, `(globalThis.${key} = 1)`, `globalThis["${key}"]`, 'process.exit()', 'this', 'x.constructor', 'x["y"]', 'a[0]',
      'x = 1', 'x += 1', 'x++', '2 ** 3', 'x; y', 'x, y', '`x`', '${x}', 'x => x', 'new x', '{}', '[]', '0x10', '1e9', '1 +', '(1', '1)', '',
      'min()', 'abs(1, 2)', 'if(true, 1)', '"unterminated', "'a' + 'b'", '\\u0065val', 'x ?? y', 'x?.y', 'a ? b', '/* c */ 1', '1 // c', 'x | y', 'x & y', '~x', 'typeof x', 'void 0', 'delete x', 'async x', 'yield x',
    ];
    const env = Object.assign(Object.create(null), { x: 1, y: 2 });
    for (const src of hostile) {
      let threw = null;
      try { evaluate(src, env); } catch (err) { threw = err; }
      assert.ok(threw instanceof ExprError, `should be rejected with an ExprError: ${JSON.stringify(src)} (${threw instanceof Error ? threw.constructor.name : 'no error'})`);
      assert.equal(checkExpr(src, { x: 'num', y: 'num' }).ok, false, `check() should reject ${JSON.stringify(src)}`);
    }
    assert.equal(Reflect.get(globalThis, key), 0, 'a hostile expression had a side effect');
    Reflect.deleteProperty(globalThis, key);
    return `${hostile.length} hostile or malformed inputs`;
  });

  t.check('identifiers resolve only against the declared environment', () => {
    for (const name of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'globalThis', 'process', 'undefined', 'NaN']) {
      assert.throws(() => evaluate(name, { x: 1 }), ExprError, name);
      assert.equal(checkExpr(name, { x: 'num' }).ok, false, name);
    }
  });

  t.check('type checker reports misuse before anything is evaluated', () => {
    const types = { x: 'num', on: 'bool' } as const;
    for (const src of ['x + on', '!x', 'x && on', 'x == on', 'on ? x : on', 'min(on, 1)', 'ghost > 0', '1 < 2 < 3']) {
      const r = checkExpr(src, types);
      assert.equal(r.ok, false, src);
      assert.ok(r.errors.length > 0 && r.errors.every((e) => typeof e === 'string' && e.length > 0), src);
    }
    assert.equal(checkExpr('x > 0 && on', types, 'bool').ok, true);
    assert.equal(checkExpr('x + 1', types, 'bool').ok, false, 'an invariant must be boolean');
  });

  t.check('runtime faults are contained as ExprError', () => {
    assert.throws(() => evaluate('1 / (x - x)', { x: 3 }), ExprError);
    assert.throws(() => evaluate('5 % 0', {}), ExprError);
    assert.throws(() => parse('1 + '.repeat(3000) + '1'), ExprError, 'oversized input');
  });

  t.check('the source tree never uses eval or the Function constructor', () => {
    const banned = [new RegExp('\\bev' + 'al\\s*\\('), new RegExp('new\\s+Func' + 'tion\\b'), new RegExp('\\bFunc' + 'tion\\s*\\(')];
    const offenders: string[] = [];
    let scanned = 0;
    const visit = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (['node_modules', '.git', '.venv', 'dist', 'test', '.out', '.vercel'].includes(name)) continue;
        const p = path.join(dir, name);
        if (statSync(p).isDirectory()) { visit(p); continue; }
        if (!/\.(ts|js|html)$/.test(name)) continue;
        scanned++;
        // Comment lines may name what is banned; code may not use it.
        const text = readFileSync(p, 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n');
        if (banned.some((re) => re.test(text))) offenders.push(path.relative(ROOT, p));
      }
    };
    visit(ROOT);
    assert.deepEqual(offenders, []);
    assert.ok(scanned > 20, 'the scan found too few files to mean anything');
    return `${scanned} source files`;
  });
}

function engineChecks(t: ReturnType<typeof createSuite>) {
  t.group('IR engine and model checker');

  t.check('every case validates and survives a JSON round trip with the same verdicts', () => {
    for (const c of CASES) {
      const v = validateIR(c.ir);
      assert.equal(v.ok, true, `${c.id}: ${v.errors.map((e) => e.message).join('; ')}`);
      const again = normalizeIR(clone(c.ir));
      assert.deepEqual(statuses(verifyCase(again)), statuses(verifyCase(c.ir)), c.id);
    }
  });

  t.check('verification is deterministic and exhaustive on every case', () => {
    let states = 0;
    for (const c of CASES) {
      const a = verifyCase(c.ir);
      const b = verifyCase(c.ir);
      assert.deepEqual(statuses(a), statuses(b), c.id);
      assert.equal(a.statesExplored, b.statesExplored, c.id);
      assert.equal(a.exhaustive, true, `${c.id}: the reachable state space should be fully explored`);
      assert.equal(a.truncated, false, c.id);
      states += a.statesExplored;
    }
    return `${states} states in total`;
  });

  t.check('state, step and terminal invariants each get the hand-derived verdict', () => {
    const r = verifyCase(counter());
    assert.deepEqual(statuses(r), { in_range: 'proven', small_steps: 'broken', ends_at_three: 'proven' });
    assert.deepEqual(events(r.invariants[1].counterexample), ['inc', 'jump']);
    assert.equal(r.statesExplored, 4);
  });

  t.check('3 open assumptions branch into 2^3 = 8 readings, with hinges attributed', () => {
    const r = verifyCase(switches(3));
    assert.equal(r.branches.length, 8);
    for (const i of [1, 2, 3]) {
      const inv = r.invariants.find((v) => v.id === `off${i}`);
      assert.ok(inv);
      assert.equal(inv.status, 'ambiguous');
      assert.equal(inv.brokenIn, 4);
      assert.deepEqual(inv.hinges.map((h) => [h.id, h.breaksIf]), [[`a${i}`, 'yes']]);
    }
    const all = r.invariants.find((v) => v.id === 'not_all');
    assert.ok(all);
    assert.equal(all.status, 'ambiguous');
    assert.equal(all.brokenIn, 1);
    assert.deepEqual(all.hinges.map((h) => h.id).sort(), ['a1', 'a2', 'a3']);
  });

  t.check(`more than ${MAX_BRANCH_ASSUMPTIONS} open assumptions: branching is capped at 2^${MAX_BRANCH_ASSUMPTIONS} and says so`, () => {
    const r = verifyCase(switches(MAX_BRANCH_ASSUMPTIONS + 1));
    assert.equal(r.branches.length, 2 ** MAX_BRANCH_ASSUMPTIONS);
    assert.equal(r.branchOn.length, MAX_BRANCH_ASSUMPTIONS);
    const w = r.warnings.find((x) => x.code === 'assumptions_truncated');
    assert.ok(w, 'expected an assumptions_truncated warning');
    assert.match(w.message, /held at their leaning answer/);
  });

  t.check('locking an assumption halves the readings', () => {
    const ir = switches(3);
    assert.equal(verifyCase(ir, { assumptions: { a1: 'yes' } }).branches.length, 4);
    assert.equal(verifyCase(ir, { assumptions: { a1: 'yes', a2: 'no', a3: 'no' } }).branches.length, 1);
    assert.deepEqual(statuses(verifyCase(ir, { assumptions: { a1: 'yes', a2: 'no', a3: 'no' } })), { off1: 'broken', off2: 'proven', off3: 'proven', not_all: 'proven' });
  });

  t.check('hitting the state limit is reported, never passed off as a proof', () => {
    const big = normalizeIR({
      id: 'big', title: 'Big', depth: 40,
      sourceClauses: [{ id: 'c1', text: 'Two counters climb independently.' }],
      vars: [{ name: 'a', type: 'int', init: 0, min: 0, max: 400, label: 'A' }, { name: 'b', type: 'int', init: 0, min: 0, max: 400, label: 'B' }],
      actions: [
        { id: 'up_a', label: 'A up', clauseId: 'c1', guardExpr: 'a < 400', effects: [{ var: 'a', expr: 'a + 1' }] },
        { id: 'up_b', label: 'B up', clauseId: 'c1', guardExpr: 'b < 400', effects: [{ var: 'b', expr: 'b + 1' }] },
      ],
      invariants: [{ id: 'cap', name: 'Cap', kind: 'state', english: 'A stays under its cap.', clauseId: 'c1', expr: 'a <= 400' }],
    });
    const r = verifyCase(big, { maxStates: 150 });
    assert.equal(r.truncated, true);
    assert.equal(r.exhaustive, false);
    assert.ok(r.warnings.some((w) => w.code === 'state_limit'));
    const bounded = verifyCase(big, { depth: 5 });
    assert.equal(bounded.truncated, false);
    assert.equal(bounded.exhaustive, false, 'a depth cut-off is a bounded result, not an exhaustive one');
    assert.equal(bounded.statesExplored, 21);
  });
}

function caseChecks(t: ReturnType<typeof createSuite>) {
  t.group('Eval cases: 5 broken/fixed twin pairs, 5 ambiguous, 1 out of scope');

  t.check('the suite has 16 cases across the 5 domains', () => {
    assert.equal(CASES.length, 16);
    assert.equal(new Set(CASES.map((c) => c.id)).size, 16);
    assert.deepEqual([...new Set(CASES.map((c) => c.domain))].sort(), ['accounting', 'benefits', 'contract', 'iam', 'payments']);
    assert.equal(TWIN_PAIRS.length, 5);
    assert.deepEqual(TWIN_PAIRS.map((p) => p.domain).sort(), ['accounting', 'benefits', 'contract', 'iam', 'payments']);
    const ambCases = CASES.filter((c) => c.kind === 'ambiguous');
    assert.equal(ambCases.length, 5);
    assert.deepEqual(ambCases.map((c) => c.domain).sort(), ['accounting', 'benefits', 'contract', 'iam', 'payments']);
    assert.equal(CASES.filter((c) => c.kind === 'out_of_scope').length, 1);
  });

  for (const c of CASES) {
    t.check(`${c.id}: ${c.expect.verdict}`, () => {
      const gate = runGate(c.ir);
      assert.equal(gate.ok, true, gate.diagnostics.filter((d) => d.blocking).map((d) => d.message).join('; '));
      const r = verifyCase(c.ir);
      assert.deepEqual(statuses(r), c.expect.invariants);
      assert.equal(r.verdict, c.expect.verdict);

      const lengths: Record<string, number> = {};
      for (const inv of r.invariants) {
        if (inv.status === 'proven') { assert.equal(inv.counterexample, null, `${inv.id} is proven but carries a counterexample`); continue; }
        const cx = inv.counterexample;
        assert.ok(cx, `${inv.id} is ${inv.status} without a counterexample`);
        const path_ = events(cx);
        lengths[inv.id] = path_.length;
        // Independent of the BFS: the single-world simulator replays the trace.
        const run = replay(c.ir, {}, cx.assign, path_);
        assert.equal(run.blockedAt, null, `${inv.id}: the counterexample is not executable (${run.blockedReason})`);
        assert.ok(run.steps.at(-1)?.violated.includes(inv.id), `${inv.id}: the counterexample does not violate it at its last step`);
        assert.ok(run.steps.slice(0, -1).every((s) => !s.violated.includes(inv.id)), `${inv.id}: violated earlier than the reported step`);
      }
      assert.deepEqual(lengths, c.expect.shortest, 'shortest counterexample lengths');
      const n = Object.keys(lengths).length;
      return n ? `${n} counterexample${n === 1 ? '' : 's'} replayed (${Object.values(lengths).join(', ')} events)` : `${r.statesExplored} states, all invariants hold`;
    });
  }

  for (const pair of TWIN_PAIRS) {
    t.check(`${pair.id} twins differ only in rule${pair.broken.differs.length === 1 ? '' : 's'} ${pair.broken.differs.join(', ')} and get opposite verdicts`, () => {
      const { broken, fixed } = pair;
      assert.ok(broken && fixed);
      assert.equal(verifyCase(broken.ir).verdict, 'broken');
      assert.equal(verifyCase(fixed.ir).verdict, 'proven');
      const strip = (ir: IR) => ({ ...ir, id: '', params: ir.params.map(p => ({ ...p, value: null })) });
      assert.deepEqual(strip(broken.ir), strip(fixed.ir), 'twins must share everything except parameter values');
      const changed = broken.ir.params.filter((p, i) => p.value !== fixed.ir.params[i].value);
      assert.ok(changed.length > 0);
      assert.deepEqual([...new Set(changed.map((p) => p.clauseId))].sort(), [...broken.differs].sort());
      assert.equal(broken.ir.assumptions.every((a) => a.defaultState !== 'unknown'), true, 'twins must have no open question');
      const a = caseText(broken).split('\n');
      const b = caseText(fixed).split('\n');
      assert.equal(a.length, b.length);
      assert.equal(a.filter((line, i) => line !== b[i]).length, broken.differs.length, 'the English texts differ in exactly the named rules');
    });
  }
}

function stressChecks(t: ReturnType<typeof createSuite>) {
  t.group('Stress cases: 12 hard out-of-distribution models');

  t.check('the stress suite has 12 distinct cases with valid IRs', () => {
    assert.equal(STRESS_CASES.length, 12);
    assert.equal(new Set(STRESS_CASES.map((c) => c.id)).size, 12);
    for (const c of STRESS_CASES) {
      const v = validateIR(c.ir);
      assert.equal(v.ok, true, `${c.id}: ${v.errors.map((e) => e.message).join('; ')}`);
    }
  });

  for (const c of STRESS_CASES) {
    t.check(`${c.id}: ${c.expect.verdict} (${c.category})`, () => {
      const expectedJsVerdict = c.expect.jsVerdict ?? c.expect.verdict;
      const expectedJsInvariants = c.expect.jsInvariants ?? c.expect.invariants;
      const gate = runGate(c.ir, { sourceText: caseText(c) });
      assert.equal(gate.ok, true, gate.diagnostics.filter((d) => d.blocking).map((d) => d.message).join('; '));
      const nonDepthDiags = expectedJsVerdict === 'bounded'
        ? gate.diagnostics.filter((d) => d.code !== 'depth_truncated')
        : gate.diagnostics;
      assert.deepEqual(nonDepthDiags, [], `${c.id}: unexpected gate diagnostics: ${nonDepthDiags.map((d) => `${d.code}:${d.message}`).join('; ')}`);
      assert.deepEqual(c.ir.unsupportedClauses.map((u) => u.clauseId).sort(), [...c.expect.unsupported].sort());
      const r = verifyCase(c.ir);
      if (expectedJsVerdict === 'bounded') {
        assert.equal(r.exhaustive, false, `${c.id}: JS BFS must hit depth bound`);
        assert.equal(r.depthTruncated, true, `${c.id}: JS BFS must be depth-truncated`);
        assert.equal(r.rangeClipped, false, `${c.id}: must not range-clip`);
        assert.equal(r.truncated, false, `${c.id}: must not state-truncate`);
        assert.equal(r.hasEvalErrors, false, `${c.id}: must have zero eval errors`);
      } else {
        assert.equal(r.exhaustive, true, `${c.id}: must explore exhaustively`);
        assert.equal(r.truncated, false, c.id);
      }
      assert.deepEqual(statuses(r), expectedJsInvariants);
      assert.equal(r.verdict, expectedJsVerdict);

      const lengths: Record<string, number> = {};
      for (const inv of r.invariants) {
        if (inv.status === 'proven' || inv.status === 'bounded') { assert.equal(inv.counterexample, null); continue; }
        const cx = inv.counterexample;
        assert.ok(cx, `${inv.id} is ${inv.status} without a counterexample`);
        const path_ = events(cx);
        lengths[inv.id] = path_.length;
        const run = replay(c.ir, {}, cx.assign, path_);
        assert.equal(run.blockedAt, null, `${inv.id}: counterexample blocked (${run.blockedReason})`);
        assert.ok(run.steps.at(-1)?.violated.includes(inv.id), `${inv.id}: not violated at last step`);
        assert.ok(run.steps.slice(0, -1).every((s) => !s.violated.includes(inv.id)), `${inv.id}: violated before last step`);
      }
      assert.deepEqual(lengths, c.expect.shortest, 'shortest counterexample lengths');

      const openIds = c.ir.assumptions.filter((a) => a.defaultState === 'unknown').map((a) => a.id);
      const assigns = Array.from({ length: 2 ** openIds.length }, (_, n) => Object.fromEntries(openIds.map((id, bit) => [id, Boolean((n >> bit) & 1)])));
      for (const tr of c.expect.traces ?? []) {
        const runs = assigns.map((assign) => replay(c.ir, {}, assign, tr.events));
        if (tr.kind === 'allowed') {
          assert.ok(runs.some((run) => run.blockedAt === null && run.violations.length === 0), `${c.id}: trace ${tr.name} should be allowed without violations`);
        } else if (tr.kind === 'violating') {
          assert.ok(runs.some((run) => run.blockedAt === null && run.violations.length > 0), `${c.id}: trace ${tr.name} should execute and violate an invariant`);
        } else if (tr.kind === 'forbidden') {
          assert.ok(runs.every((run) => run.blockedAt !== null && run.blockedKind === 'guard' && run.evalErrors.length === 0), `${c.id}: trace ${tr.name} should be blocked by a guard`);
        }
      }
      return `${r.statesExplored} states`;
    });
  }
}

function questionChecks(t: ReturnType<typeof createSuite>) {
  t.group('Distinguishing-trace finder (one sharp question)');
  for (const amb of CASES.filter((c) => c.kind === 'ambiguous')) {
    const want = amb.expect.question;
    assert.ok(want);

    t.check(`${amb.id}: asks about the assumption most invariants hinge on`, () => {
      const q = findDistinguishingQuestion(amb.ir);
      assert.ok(q, 'no question was raised');
      assert.equal(q.assumptionId, want.assumptionId);
      assert.equal(q.hinges, want.hinges);
      assert.equal(q.breaksIf, want.breaksIf);
      assert.deepEqual(events(q.trace), want.trace);
      assert.ok(q.question && q.headline && q.narrative.length === want.trace.length + 1, 'the card needs a question, a headline and one line per step');
      assert.deepEqual(q.answers.map((a) => [a.value, a.verdict]).sort(), [['no', want.breaksIf === 'no' ? 'violated' : 'holds'], ['yes', want.breaksIf === 'yes' ? 'violated' : 'holds']]);
      return `"${q.question}"`;
    });

    t.check(`${amb.id}: the same events give opposite verdicts under yes and no`, () => {
      const q = findDistinguishingQuestion(amb.ir);
      assert.ok(q);
      const yes = replay(amb.ir, {}, { [q.assumptionId]: true }, want.trace);
      const no = replay(amb.ir, {}, { [q.assumptionId]: false }, want.trace);
      const bad = (run: ReturnType<typeof replay>) => run.blockedAt === null && run.violations.includes(q.invariantId);
      assert.notEqual(bad(yes), bad(no));
      assert.equal(bad(want.breaksIf === 'yes' ? yes : no), true);
    });

    t.check(`${amb.id}: either answer settles the spec and retires the question`, () => {
      for (const value of (['yes', 'no'] as const)) {
        const r = verifyCase(amb.ir, { assumptions: { [want.assumptionId]: value } });
        assert.equal(r.verdict, want.after[value], `answer ${value}`);
        assert.equal(findDistinguishingQuestion(amb.ir, { assumptions: { [want.assumptionId]: value } }), null);
      }
    });
  }

  t.check('ranks open questions by how many invariants hinge on them', () => {
    const q = findDistinguishingQuestion(ranking() as IR);
    assert.ok(q);
    assert.equal(q.assumptionId, 'a');
    assert.equal(q.hinges, 2);
    assert.deepEqual(q.ranked.map((r) => [r.id, r.hinges]), [['a', 2], ['b', 1]]);
  });

  for (const preset of PRESETS) {
    t.check(`${preset.id} preset: its open question comes with a trace that separates the readings`, () => {
      const q = findDistinguishingQuestion(preset);
      assert.ok(q, 'no question was raised');
      const path_ = events(q.trace);
      assert.ok(path_.length >= 1, 'the trace must be concrete');
      const runs = [true, false].map((value) => replay(preset, {}, { ...q.trace.assign, [q.assumptionId]: value }, path_));
      const bad = runs.map((run) => run.blockedAt === null && run.violations.includes(q.invariantId));
      assert.notEqual(bad[0], bad[1], 'both readings agree on this trace');
      assert.equal(bad[q.breaksIf === 'yes' ? 0 : 1], true);
      return `${q.assumptionId}, ${path_.length} events`;
    });
  }

  t.check('decided cases raise no question', () => {
    for (const c of CASES.filter((x) => x.kind !== 'ambiguous')) assert.equal(findDistinguishingQuestion(c.ir), null, c.id);
  });
}

function vacuityChecks(t: ReturnType<typeof createSuite>) {
  t.group('Vacuity checks and the deterministic gate');
  const base = () => clone(CASES.find((c) => c.id === 'payments-fixed')!.ir);
  const codes = (gate: GateResult) => gate.diagnostics.map((d) => d.code);

  t.check('a model in which nothing can happen is rejected', () => {
    const ir = base();
    for (const a of ir.actions) a.guardExpr = 'false';
    const gate = runGate(ir);
    assert.equal(gate.ok, false);
    assert.ok(codes(gate).includes('dead_model'));
  });

  t.check('an action that can never fire is reported', () => {
    const ir = base();
    ir.actions.find((a) => a.id === 'webhook_redelivered')!.guardExpr = "status == 'refunded' && deliveries > 99";
    const d = runGate(ir).diagnostics.find((x) => x.code === 'dead_action');
    assert.ok(d);
    assert.match(d.message, /webhook_redelivered/);
  });

  t.check('an invariant that holds only because its escape clause is always true is reported', () => {
    const ir = base();
    ir.invariants.push({ id: 'hollow', name: 'Hollow', kind: 'state', english: 'Looks like a rule.', clauseId: 'c6', expr: 'deliveries <= 6 || card_net > 5000' });
    const d = runGate(ir).diagnostics.find((x) => x.code === 'vacuous_invariant');
    assert.ok(d);
    assert.match(d.message, /hollow/);
  });

  t.check('an invariant about no state variable is reported', () => {
    const ir = base();
    ir.invariants.push({ id: 'constant', name: 'Constant', kind: 'state', english: 'Only mentions parameters.', clauseId: 'c1', expr: 'price >= promo_credit' });
    assert.ok(codes(runGate(ir)).includes('trivial_invariant'));
  });

  t.check('unknown identifiers and missing invariants block the model', () => {
    const ghost = base();
    ghost.invariants[0].expr = 'ghost_balance >= 0';
    const g1 = runGate(ghost);
    assert.equal(g1.ok, false);
    assert.ok(g1.diagnostics.some((d) => d.code === 'unknown_identifier' && d.blocking && /ghost_balance/.test(d.message)));
    const none = base();
    none.invariants = [];
    const g2 = runGate(none);
    assert.equal(g2.ok, false);
    assert.ok(g2.diagnostics.some((d) => d.blocking && d.path === 'invariants'), 'a model with nothing to check must be refused');
  });

  t.check('the reference cases themselves are free of vacuity findings', () => {
    for (const c of CASES) {
      const found = codes(runGate(c.ir)).filter((code: string) => ['dead_model', 'vacuous_invariant', 'trivial_invariant', 'unused_assumption', 'eval_error', 'range_clipped'].includes(code));
      assert.deepEqual(found, [], c.id);
    }
  });
}

function abstentionChecks(t: ReturnType<typeof createSuite>) {
  t.group('Unsupported-clause abstention');
  const oos = CASES.find((c) => c.kind === 'out_of_scope');
  assert.ok(oos);

  t.check('every case declares exactly the rules it cannot check', () => {
    let n = 0;
    for (const c of CASES) {
      assert.deepEqual(c.ir.unsupportedClauses.map((u) => u.clauseId).sort(), [...c.expect.unsupported].sort(), c.id);
      for (const u of c.ir.unsupportedClauses) assert.ok(u.reason && u.reason.length > 20, `${c.id} ${u.clauseId}: abstention needs a reason`);
      n += c.expect.unsupported.length;
    }
    return `${n} rules across ${CASES.length} cases`;
  });

  t.check('no rule is unaccounted for: each is formalised or declared unverified', () => {
    for (const c of CASES) assert.equal(runGate(c.ir).diagnostics.filter((d) => d.code === 'unaccounted_clause').length, 0, c.id);
  });

  t.check('a formalisation that silently drops rules is caught, and the rules are restored as unverified', () => {
    const dropped = clone(oos.ir);
    dropped.unsupportedClauses = [];
    const gate = runGate(dropped);
    assert.deepEqual(gate.diagnostics.filter((d) => d.code === 'unaccounted_clause').map((d) => d.path).sort(), oos.expect.unsupported.map((id) => `sourceClauses.${id}`).sort());
    const { ir, added } = abstainOnUnaccounted(dropped);
    assert.deepEqual([...added].sort(), [...oos.expect.unsupported].sort());
    assert.equal(runGate(ir).diagnostics.filter((d) => d.code === 'unaccounted_clause').length, 0);
    assert.deepEqual(statuses(verifyCase(ir)), oos.expect.invariants, 'abstaining must not change what is proven');
  });

  t.check('a sentence of the source text that never reached the model is carried as unverified', () => {
    const extra = 'Sessions opened on a public holiday need written approval from two directors.';
    const text = `${caseText(oos)}\n${extra}`;
    assert.ok(runGate(oos.ir, { sourceText: text }).diagnostics.some((d) => d.code === 'dropped_sentence' && d.message.includes('public holiday')));
    const { ir, added } = abstainOnUnaccounted(oos.ir, { sourceText: text });
    assert.equal(added.length, 1);
    assert.ok(ir.unsupportedClauses.some((u) => u.text === extra));
    assert.ok(ir.sourceClauses.some((c) => c.text === extra));
  });

  t.check('SPEC.md marks every unsupported rule as not verified', () => {
    for (const c of CASES) {
      const spec = generateHandoff(c.ir).files.find((f) => f.name === 'SPEC.md')!.content;
      assert.match(spec, /\*\*not verified\*\*/, c.id);
      const section = spec.slice(spec.indexOf('## 3. Rules not formalized'));
      for (const id of c.expect.unsupported) assert.ok(section.includes(`**[${id}]**`), `${c.id}: ${id} missing from the "not formalized" section`);
    }
  });
}

function repairChecks(t: ReturnType<typeof createSuite>) {
  t.group('Repair: only edits that prove every invariant');

  for (const c of CASES.filter((x) => x.kind === 'broken')) {
    t.check(`${c.id}: search finds a fix and the checker proves it`, () => {
      const out = proposeFix(c.ir, {}, { maxMs: 10_000, allowDeadActions: c.expect.allowDeadActions });
      assert.equal(out.found, true, `no fix found (${out.reason}) after ${out.tried} candidates`);
      if (!c.expect.allowDeadActions) assert.deepEqual(out.fix.newDeadActions, [], `${c.id}: unexpected newDeadActions`);
      const repaired = applyEdits(c.ir, out.fix.edits);
      const r = verifyCase(repaired);
      assert.equal(r.verdict, 'proven');
      assert.ok(r.maxBranchStates > 1, 'the fix must not work by freezing the model');
      assert.ok(out.fix.changes.length > 0 && out.fix.changes.every((ch) => ch?.english), 'every edit needs an English description');
      return `${out.fix.edits.length} edit${out.fix.edits.length === 1 ? '' : 's'} after ${out.tried} candidates`;
    });
  }

  t.check('an edit that does not prove the invariants is never offered', () => {
    const c = CASES.find((x) => x.id === 'payments-broken');
    assert.ok(c);
    const bogus = { label: 'Fewer retries', english: 'Allow one redelivery instead of two.', source: 'claude', edits: [{ kind: 'param' as const, name: 'webhook_redeliveries', value: 1 }] };
    const out = proposeFix(c.ir, {}, { bundles: [bogus], search: false });
    assert.equal(out.found, false);
    assert.equal(out.fix ?? null, null);
  });

  t.check('a spec that already holds is left alone', () => {
    for (const c of CASES.filter((x) => x.kind === 'fixed')) {
      const out = proposeFix(c.ir, {}, { maxMs: 2000 });
      assert.equal(out.found, false, c.id);
      assert.equal(out.reason, 'already_proven', c.id);
    }
  });
}

function codegenChecks(t: ReturnType<typeof createSuite>, { outDir, py }: { outDir: string; py: ReturnType<typeof findPython> }) {
  t.group('Generated contracts: SPEC.md, Z3 model, pytest + Hypothesis');
  const allCases = [...CASES, ...STRESS_CASES];
  const dirs = new Map();

  t.check('every case generates the four handoff files from the IR alone', () => {
    rmSync(outDir, { recursive: true, force: true });
    for (const c of allCases) {
      const h = generateHandoff(c.ir);
      const expectedJsVerdict = c.expect.jsVerdict ?? c.expect.verdict;
      assert.deepEqual(h.files.map((f) => f.name), ['SPEC.md', 'model_z3.py', 'test_model.py', 'sut_adapter.py']);
      assert.equal(h.hardened, expectedJsVerdict === 'proven', `${c.id}: hardened flag`);
      const [spec, z3, tests] = h.files.map((f) => f.content);
      assert.match(spec, expectedJsVerdict === 'proven' ? /Status: HARDENED/ : /Status: (NOT HARDENED|BROKEN|UNDECIDED|AMBIGUOUS|BOUNDED)/i, `${c.id}: SPEC.md status line`);
      for (const inv of c.ir.invariants) {
        assert.ok(spec.includes(inv.name), `${c.id}: SPEC.md does not mention "${inv.name}"`);
        assert.ok(z3.includes(`"${inv.id}"`), `${c.id}: model_z3.py does not check ${inv.id}`);
        assert.ok(tests.includes(inv.id), `${c.id}: test_model.py does not check ${inv.id}`);
      }
      assert.match(z3, /^from z3 import|^import z3/m, c.id);
      assert.match(tests, /RuleBasedStateMachine/, c.id);
      const dir = path.join(outDir, c.id);
      mkdirSync(dir, { recursive: true });
      for (const f of h.files) writeFileSync(path.join(dir, f.name), f.content);
      dirs.set(c.id, dir);
    }
    return `written to ${path.relative(ROOT, outDir)}/`;
  });

  t.check('generated Python parses', () => {
    if (!py) return skip('no Python interpreter found');
    if (dirs.size !== allCases.length) throw new Error('generation failed, nothing to parse');
    const files = [...dirs.values()].flatMap((d) => [path.join(d, 'model_z3.py'), path.join(d, 'test_model.py'), path.join(d, 'sut_adapter.py')]);
    const r = runPython(py, ['-c', 'import ast, sys\nfor f in sys.argv[1:]: ast.parse(open(f, encoding="utf-8").read(), f)', ...files]);
    assert.equal(r.ok, true, r.stderr.slice(-800));
    return `${files.length} files`;
  });

  const overallOf = (list: string[]): ReconcileVerdict => (
    list.includes('broken') ? 'broken'
      : list.includes('ambiguous') ? 'ambiguous'
        : list.includes('incomplete') ? 'incomplete'
          : list.includes('bounded') ? 'bounded'
            : 'proven'
  );

  for (const c of allCases) {
    t.check(`${c.id}: Z3 re-derives and reconciles verdicts`, () => {
      if (!py) return skip('no Python interpreter found');
      if (!py.z3) return skip('z3-solver is not installed');
      const jsRes = verifyCase(c.ir);
      const r = runPython(py, ['model_z3.py'], { cwd: dirs.get(c.id) });
      assert.equal(r.ok, true, (r.stdout + r.stderr).slice(-800));
      const line = /^RESULT (.*)$/m.exec(r.stdout);
      assert.ok(line, 'no RESULT line');
      const out = JSON.parse(line[1]) as {
        verdicts: Record<string, ReconcileVerdict>;
        agrees: boolean;
        strategies: string[];
        depth_limited_worlds: number;
        range_clipped_worlds: number;
        horizon?: string[];
        inductive?: Record<string, number>;
      };
      assert.equal(out.agrees, true);
      assert.deepEqual(out.verdicts, c.expect.invariants);
      if (c.expect.inductiveK) {
        assert.deepEqual(out.inductive, c.expect.inductiveK, `${c.id}: expected Z3 k-induction depths`);
        for (const [invId, k] of Object.entries(c.expect.inductiveK)) {
          assert.match(r.stdout, new RegExp(`PROVEN \\(${k}-inductive, unbounded\\).*${invId}`), `${c.id}: expected PROVEN (${k}-inductive, unbounded) banner`);
        }
      }
      const borrowedHorizon = Array.isArray(out.horizon) && out.horizon.includes('recorded');
      const reconciledPerInv: Record<string, string> = {};
      for (const inv of jsRes.invariants) {
        const invPartiallyBroken = inv.status === 'broken'
          && inv.brokenIn < inv.branches
          && !jsRes.assumptionsTruncated && !jsRes.rangeClipped && !jsRes.hasEvalErrors;
        const jsItem: BackendResult = {
          backend: 'js-bfs',
          verdict: inv.status as ReconcileVerdict,
          basis: inv.status === 'bounded' || !jsRes.exhaustive ? 'bounded' : 'exhaustive',
          ...(invPartiallyBroken ? { partiallyBroken: true } : {}),
          ...(inv.violation ? { witness: inv.violation.steps } : {}),
        };
        const z3Verdict = out.verdicts[inv.id];
        const isInd = Boolean(out.inductive && Object.hasOwn(out.inductive, inv.id));
        const z3Item: BackendResult = {
          backend: isInd ? 'z3-kinduction' : 'z3-bmc',
          verdict: z3Verdict,
          basis: isInd ? 'inductive' : (borrowedHorizon || out.depth_limited_worlds > 0 || out.range_clipped_worlds > 0) ? 'bounded' : 'exhaustive',
        };
        reconciledPerInv[inv.id] = reconcile([jsItem, z3Item]).verdict;
      }
      assert.deepEqual(reconciledPerInv, c.expect.invariants, `${c.id}: reconciled per-invariant verdicts`);
      const z3Overall = overallOf(Object.values(out.verdicts));
      const anyInductive = Boolean(out.inductive && Object.keys(out.inductive).length > 0);
      const brokenInvs = jsRes.invariants.filter((v) => v.status === 'broken');
      const overallPartiallyBroken = jsRes.verdict === 'broken'
        && brokenInvs.length > 0
        && brokenInvs.every((v) => v.brokenIn < v.branches)
        && !jsRes.assumptionsTruncated && !jsRes.rangeClipped && !jsRes.hasEvalErrors;
      const overallReconciled = reconcile([
        {
          backend: 'js-bfs',
          verdict: jsRes.verdict as ReconcileVerdict,
          basis: jsRes.exhaustive ? 'exhaustive' : 'bounded',
          ...(overallPartiallyBroken ? { partiallyBroken: true } : {}),
        },
        { backend: anyInductive ? 'z3-kinduction' : 'z3-bmc', verdict: z3Overall, basis: anyInductive ? 'inductive' : (borrowedHorizon || out.depth_limited_worlds > 0 || out.range_clipped_worlds > 0) ? 'bounded' : 'exhaustive' },
      ]);
      assert.equal(overallReconciled.verdict, c.expect.verdict, `${c.id}: reconciled overall verdict`);
      return out.strategies.join(' + ');
    });
  }

  for (const c of allCases) {
    t.check(`${c.id}: pytest + Hypothesis state machine passes`, () => {
      if (!py) return skip('no Python interpreter found');
      if (!py.hypothesis || !py.pytest) return skip('hypothesis / pytest are not installed');
      const r = runPython(py, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py'], { cwd: dirs.get(c.id) });
      assert.equal(r.ok, true, (r.stdout + r.stderr).slice(-1200));
      const m = /(\d+) passed/.exec(r.stdout);
      assert.ok(m, 'pytest reported no passing test');
      assert.doesNotMatch(r.stdout, /\bfailed\b|\berror\b/i);
      return `${m[1]} tests`;
    });
  }
}

// ---------------------------------------------------------------------------

/**
 * Run every local check. Returns
 *   { results, passed, failed, skipped, total, ok, python, ms }
 * `ok` is true when nothing failed; skipped checks are reported separately and
 * never counted as passes.
 */
export function runLocal({ outDir = path.join(ROOT, 'evals', '.out', 'local'), python = undefined }: { outDir?: string; python?: ReturnType<typeof findPython> } = {}) {
  const started = Date.now();
  const py = python === undefined ? findPython() : python;
  const t = createSuite();
  parserChecks(t);
  engineChecks(t);
  caseChecks(t);
  stressChecks(t);
  questionChecks(t);
  vacuityChecks(t);
  abstentionChecks(t);
  repairChecks(t);
  codegenChecks(t, { outDir, py });

  const count = (status: string) => t.results.filter((r) => r.status === status).length;
  const passed = count('pass');
  const failed = count('fail');
  const skipped = count('skip');
  return { results: t.results, passed, failed, skipped, total: t.results.length, ok: failed === 0, python: py, pythonSummary: describePython(py), ms: Date.now() - started };
}

/** Human-readable report of a runLocal() result. */
export function formatLocal(run: Omit<ReturnType<typeof runLocal>, 'python'>, { color = false } = {}) {
  const paint = (code: number, s: string) => (color ? `\u001b[${code}m${s}\u001b[0m` : s);
  const mark = { pass: paint(32, 'PASS'), fail: paint(31, 'FAIL'), skip: paint(33, 'SKIP') };
  const lines = ['Claude Proof — local evaluation', ''];
  let group = null;
  for (const r of run.results) {
    if (r.group !== group) { group = r.group; lines.push('', paint(1, group)); }
    const detail = r.detail ? (r.status === 'fail' ? `\n        ${r.detail.replace(/\n/g, '\n        ')}` : paint(2, `  — ${r.detail}`)) : '';
    lines.push(`  ${mark[r.status]}  ${r.name}${detail}`);
  }
  const executed = run.passed + run.failed;
  const pct = executed ? Math.round((run.passed / executed) * 1000) / 10 : 0;
  lines.push('', `Environment: Node ${process.version}; ${run.pythonSummary}`);
  if (run.skipped) lines.push(`Skipped ${run.skipped} check${run.skipped === 1 ? '' : 's'} that need tools this machine does not have (listed above as SKIP). They are not counted as passes.`);
  lines.push(`Result: ${run.passed}/${executed} executed checks passed (${pct}%) in ${(run.ms / 1000).toFixed(1)}s${run.failed ? ` — ${run.failed} FAILED` : ''}`);
  return lines.join('\n');
}
