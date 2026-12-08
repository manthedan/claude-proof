// Deterministic local evaluation (no network, no API key): 146 checks across parser,
// IR engine, 16 eval cases, 12 stress cases, distinguishing questions, vacuity gate,
// abstention, repair search, and generated Python/Z3/Hypothesis contracts.
import type { CheckedModel, IR, Trace, GateResult, VerifyOptions } from '../shared/types.ts';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CASES, TWIN_PAIRS, caseText } from './cases.ts';
import { STRESS_CASES } from './stress-cases.ts';
import { scoreBehavioralTraces } from './live.ts';
import { ExprError, check as checkExpr, evaluate, parse } from '../shared/expr.ts';
import { MAX_BRANCH_ASSUMPTIONS, normalizeIR, validateIR } from '../shared/ir.ts';
import { applyEdits, findDistinguishingQuestion, proposeFix, replay, stepActionIds, verify } from '../shared/solver.ts';
import { reconcileZ3Outcome, type Z3Out } from '../scripts/z3-runner.ts';
import { abstainOnUnaccounted, runGate } from '../shared/gate.ts';
import { generateHandoff } from '../shared/codegen.ts';
import { PRESETS } from '../shared/presets/index.ts';
import { act, assume, bv, cl, inv, iv } from '../shared/presets/builders.ts';
import { describePython, findPython, runPython } from '../scripts/python-env.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const clone = <T>(x: T): T => structuredClone(x);
const statuses = (r: CheckedModel) => Object.fromEntries(r.invariants.map((v) => [v.id, v.status]));
const events = (trace: Trace | null) => {
  assert.ok(trace);
  return stepActionIds(trace.steps);
};
const skip = (reason: string) => ({ __skip: true as const, reason });
const verifyCase = (ir: unknown, options: VerifyOptions = {}) => {
  const result = verify(ir, options);
  assert.ok(result.ok, 'the eval fixture must pass IR validation');
  return result;
};

function createSuite() {
  const results: { group: string; name: string; status: 'skip' | 'pass' | 'fail'; detail: string }[] = [];
  let group = '';
  return {
    results,
    group(name: string) { group = name; },
    check(name: string, fn: () => unknown) {
      try {
        const out = fn();
        if (out && typeof out === 'object' && '__skip' in out && 'reason' in out) results.push({ group, name, status: 'skip', detail: String(out.reason) });
        else results.push({ group, name, status: 'pass', detail: typeof out === 'string' ? out : '' });
      } catch (err) {
        results.push({ group, name, status: 'fail', detail: String(err instanceof Error ? err.message : err).split('\n').slice(0, 6).join('\n') });
      }
    },
  };
}
type Suite = ReturnType<typeof createSuite>;

const switches = (k: number) => {
  const ids = Array.from({ length: k }, (_, i) => i + 1);
  return normalizeIR({
    id: `switches_${k}`, title: `${k} switches`, depth: k + 1, sourceClauses: cl(['Each switch may be thrown once, if its rule allows it.']),
    vars: ids.map((i) => bv(`h${i}`, false, `Switch ${i}`)),
    assumptions: ids.map((i) => assume(`a${i}`, 'c1', `Rule ${i}`, `May switch ${i} be thrown?`, `Switch ${i} may be thrown.`, `Switch ${i} may not be thrown.`, false)),
    actions: ids.map((i) => act(`throw${i}`, `Throw switch ${i}`, 'c1', `a${i} && !h${i}`, [[`h${i}`, 'true']], '')),
    invariants: [
      ...ids.map((i) => inv(`off${i}`, `Switch ${i} stays off`, 'state', 'c1', `!h${i}`, `Switch ${i} is never thrown.`)),
      inv('not_all', 'Never all on', 'state', 'c1', `!(${ids.map((i) => `h${i}`).join(' && ')})`, 'The switches are never all on together.'),
    ],
  });
};

const counter = () => normalizeIR({
  id: 'counter', title: 'Counter', depth: 6, sourceClauses: cl(['A counter goes up by one until it reaches three. From one it may also jump straight to three.']),
  vars: [iv('n', 0, 0, 3, 'Count')],
  actions: [act('inc', 'Count up', 'c1', 'n < 3', [['n', 'n + 1']], ''), act('jump', 'Jump', 'c1', 'n == 1', [['n', 'n + 2']], '')],
  invariants: [
    inv('in_range', 'In range', 'state', 'c1', 'n <= 3', 'The count never passes three.'),
    inv('small_steps', 'Small steps', 'step', 'c1', 'next_n - prev_n <= 1', 'The count never grows by more than one at a time.'),
    inv('ends_at_three', 'Ends at three', 'terminal', 'c1', 'n == 3', 'When nothing more can happen, the count is three.'),
  ],
});

const ranking = () => normalizeIR({
  id: 'ranking', title: 'Ranking', depth: 4, sourceClauses: cl(['Two doors may be opened, if the rules allow it.']),
  vars: [iv('x', 0, 0, 1, 'Door one'), iv('y', 0, 0, 1, 'Door two')],
  assumptions: [
    assume('b', 'c1', 'Door two', 'May door two be opened?', 'Door two may be opened.', 'Door two stays shut.', false),
    assume('a', 'c1', 'Door one', 'May door one be opened?', 'Door one may be opened.', 'Door one stays shut.', false),
  ],
  actions: [act('open_one', 'Open door one', 'c1', 'a && x == 0', [['x', '1']], ''), act('open_two', 'Open door two', 'c1', 'b && y == 0', [['y', '1']], '')],
  invariants: [
    inv('one_shut', 'Door one shut', 'state', 'c1', 'x == 0', 'Door one is never open.'),
    inv('one_shut_step', 'Door one never moves', 'step', 'c1', 'next_x == prev_x', 'Door one never changes.'),
    inv('two_shut', 'Door two shut', 'state', 'c1', 'y == 0', 'Door two is never open.'),
  ],
});

function replayCounterexamples(ir: IR, r: CheckedModel, expectedShortest: Record<string, number>, allowBounded = false) {
  const lengths: Record<string, number> = {};
  for (const v of r.invariants) {
    if (v.status === 'proven' || (allowBounded && v.status === 'bounded')) {
      assert.equal(v.counterexample, null, `${v.id} is ${v.status} but carries a counterexample`);
      continue;
    }
    const cx = v.counterexample;
    assert.ok(cx, `${v.id} is ${v.status} without a counterexample`);
    const path_ = events(cx);
    lengths[v.id] = path_.length;
    const run = replay(ir, {}, cx.assign, path_);
    assert.equal(run.blockedAt, null, `${v.id}: counterexample blocked (${run.blockedReason})`);
    assert.ok(run.steps.at(-1)?.violated.includes(v.id), `${v.id}: not violated at last step`);
    assert.ok(run.steps.slice(0, -1).every((s) => !s.violated.includes(v.id)), `${v.id}: violated earlier than reported step`);
  }
  assert.deepEqual(lengths, expectedShortest, 'shortest counterexample lengths');
  return lengths;
}

function parserChecks(t: Suite) {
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
      'min()', 'abs(1, 2)', 'if(true, 1)', '"unterminated', "'a' + 'b'", '\\u0065val', 'x ?? y', 'x?.y', 'a ? b', '/* c */ 1', '1 // c',
      'x | y', 'x & y', '~x', 'typeof x', 'void 0', 'delete x', 'async x', 'yield x',
    ];
    const env = Object.assign(Object.create(null), { x: 1, y: 2 });
    for (const src of hostile) {
      let threw = null;
      try { evaluate(src, env); } catch (err) { threw = err; }
      assert.ok(threw instanceof ExprError, `should be rejected with ExprError: ${JSON.stringify(src)}`);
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
      assert.ok(!r.ok && r.errors.length > 0 && r.errors.every((e) => typeof e === 'string' && e.length > 0), src);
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
        if (statSync(p).isDirectory()) visit(p);
        else if (/\.(ts|js|html)$/.test(name)) {
          scanned++;
          const text = readFileSync(p, 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n');
          if (banned.some((re) => re.test(text))) offenders.push(path.relative(ROOT, p));
        }
      }
    };
    visit(ROOT);
    assert.deepEqual(offenders, []);
    assert.ok(scanned > 20, 'the scan found too few files to mean anything');
    return `${scanned} source files`;
  });
}

function engineChecks(t: Suite) {
  t.group('IR engine and model checker');
  t.check('every case validates and survives a JSON round trip with the same verdicts', () => {
    for (const c of CASES) {
      const v = validateIR(c.ir);
      assert.equal(v.ok, true, `${c.id}: ${v.errors.map((e) => e.message).join('; ')}`);
      assert.deepEqual(statuses(verifyCase(normalizeIR(clone(c.ir)))), statuses(verifyCase(c.ir)), c.id);
    }
  });
  t.check('verification is deterministic and exhaustive on every case', () => {
    let states = 0;
    for (const c of CASES) {
      const a = verifyCase(c.ir), b = verifyCase(c.ir);
      assert.deepEqual(statuses(a), statuses(b), c.id);
      assert.ok(a.statesExplored === b.statesExplored && a.exhaustive && !a.truncated, c.id);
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
      const v = r.invariants.find((x) => x.id === `off${i}`);
      assert.ok(v && v.status === 'ambiguous' && v.brokenIn === 4);
      assert.deepEqual(v.hinges.map((h) => [h.id, h.breaksIf]), [[`a${i}`, 'yes']]);
    }
    const all = r.invariants.find((x) => x.id === 'not_all');
    assert.ok(all && all.status === 'ambiguous' && all.brokenIn === 1);
    assert.deepEqual(all.hinges.map((h) => h.id).sort(), ['a1', 'a2', 'a3']);
  });
  t.check(`more than ${MAX_BRANCH_ASSUMPTIONS} open assumptions: branching is capped at 2^${MAX_BRANCH_ASSUMPTIONS} and says so`, () => {
    const r = verifyCase(switches(MAX_BRANCH_ASSUMPTIONS + 1));
    assert.ok(r.branches.length === 2 ** MAX_BRANCH_ASSUMPTIONS && r.branchOn.length === MAX_BRANCH_ASSUMPTIONS);
    const w = r.warnings.find((x) => x.code === 'assumptions_truncated');
    assert.ok(w && /held at their leaning answer/.test(w.message));
  });
  t.check('locking an assumption halves the readings', () => {
    const ir = switches(3), one = verifyCase(ir, { assumptions: { a1: 'yes', a2: 'no', a3: 'no' } });
    assert.equal(verifyCase(ir, { assumptions: { a1: 'yes' } }).branches.length, 4);
    assert.equal(one.branches.length, 1);
    assert.deepEqual(statuses(one), { off1: 'broken', off2: 'proven', off3: 'proven', not_all: 'proven' });
  });
  t.check('hitting the state limit is reported, never passed off as a proof', () => {
    const big = normalizeIR({
      id: 'big', title: 'Big', depth: 40, sourceClauses: cl(['Two counters climb independently.']),
      vars: [iv('a', 0, 0, 400, 'A'), iv('b', 0, 0, 400, 'B')],
      actions: [act('up_a', 'A up', 'c1', 'a < 400', [['a', 'a + 1']], ''), act('up_b', 'B up', 'c1', 'b < 400', [['b', 'b + 1']], '')],
      invariants: [inv('cap', 'Cap', 'state', 'c1', 'a <= 400', 'A stays under its cap.')],
    });
    const r = verifyCase(big, { maxStates: 150 }), bounded = verifyCase(big, { depth: 5 });
    assert.ok(r.truncated && !r.exhaustive && r.warnings.some((w) => w.code === 'state_limit'));
    assert.ok(!bounded.truncated && !bounded.exhaustive && bounded.statesExplored === 21);
  });
}

function caseChecks(t: Suite) {
  t.group('Eval cases: 5 broken/fixed twin pairs, 5 ambiguous, 1 out of scope');
  t.check('the suite has 16 cases across the 5 domains', () => {
    const domains = ['accounting', 'benefits', 'contract', 'iam', 'payments'];
    assert.ok(CASES.length === 16 && new Set(CASES.map((c) => c.id)).size === 16);
    assert.deepEqual([...new Set(CASES.map((c) => c.domain))].sort(), domains);
    assert.deepEqual(TWIN_PAIRS.map((p) => p.domain).sort(), domains);
    assert.deepEqual(CASES.filter((c) => c.kind === 'ambiguous').map((c) => c.domain).sort(), domains);
    assert.equal(CASES.filter((c) => c.kind === 'out_of_scope').length, 1);
  });
  for (const c of CASES) {
    t.check(`${c.id}: ${c.expect.verdict}`, () => {
      const gate = runGate(c.ir);
      assert.equal(gate.ok, true, gate.diagnostics.filter((d) => d.blocking).map((d) => d.message).join('; '));
      const r = verifyCase(c.ir);
      assert.deepEqual(statuses(r), c.expect.invariants);
      assert.equal(r.verdict, c.expect.verdict);
      const lengths = replayCounterexamples(c.ir, r, c.expect.shortest), n = Object.keys(lengths).length;
      return n ? `${n} counterexample${n === 1 ? '' : 's'} replayed (${Object.values(lengths).join(', ')} events)` : `${r.statesExplored} states, all invariants hold`;
    });
  }
  for (const pair of TWIN_PAIRS) {
    t.check(`${pair.id} twins differ only in rule${pair.broken.differs.length === 1 ? '' : 's'} ${pair.broken.differs.join(', ')} and get opposite verdicts`, () => {
      const { broken, fixed } = pair;
      assert.ok(verifyCase(broken.ir).verdict === 'broken' && verifyCase(fixed.ir).verdict === 'proven');
      const strip = (ir: IR) => ({ ...ir, id: '', params: ir.params.map((p) => ({ ...p, value: null })) });
      assert.deepEqual(strip(broken.ir), strip(fixed.ir));
      const changed = broken.ir.params.filter((p, i) => p.value !== fixed.ir.params[i].value);
      assert.ok(changed.length > 0 && broken.ir.assumptions.every((a) => a.defaultState !== 'unknown'));
      assert.deepEqual([...new Set(changed.map((p) => p.clauseId))].sort(), [...broken.differs].sort());
      const a = caseText(broken).split('\n'), b = caseText(fixed).split('\n');
      assert.ok(a.length === b.length && a.filter((line, i) => line !== b[i]).length === broken.differs.length);
    });
  }
}

function stressChecks(t: Suite) {
  t.group('Stress cases: 12 hard out-of-distribution models');
  t.check('the stress suite has 12 distinct cases with valid IRs', () => {
    assert.ok(STRESS_CASES.length === 12 && new Set(STRESS_CASES.map((c) => c.id)).size === 12);
    for (const c of STRESS_CASES) {
      const v = validateIR(c.ir);
      assert.equal(v.ok, true, `${c.id}: ${v.errors.map((e) => e.message).join('; ')}`);
    }
  });
  for (const c of STRESS_CASES) {
    t.check(`${c.id}: ${c.expect.verdict} (${c.category})`, () => {
      const expV = c.expect.jsVerdict ?? c.expect.verdict, expInvs = c.expect.jsInvariants ?? c.expect.invariants;
      const gate = runGate(c.ir, { sourceText: caseText(c) });
      assert.equal(gate.ok, true, gate.diagnostics.filter((d) => d.blocking).map((d) => d.message).join('; '));
      assert.deepEqual(expV === 'bounded' ? gate.diagnostics.filter((d) => d.code !== 'depth_truncated') : gate.diagnostics, [], `${c.id}: unexpected gate diagnostics`);
      assert.deepEqual(c.ir.unsupportedClauses.map((u) => u.clauseId).sort(), [...c.expect.unsupported].sort());
      const r = verifyCase(c.ir);
      assert.equal(expV === 'bounded' ? !r.exhaustive && r.depthTruncated && !r.rangeClipped && !r.truncated && !r.hasEvalErrors : r.exhaustive && !r.truncated, true, c.id);
      assert.deepEqual(statuses(r), expInvs);
      assert.equal(r.verdict, expV);
      replayCounterexamples(c.ir, r, c.expect.shortest, true);
      const bt = scoreBehavioralTraces(c.ir, c.expect.traces ?? []);
      const failed = bt.details.find((d) => !d.passed);
      assert.equal(failed, undefined, `${c.id}: ${failed?.name}`);
      return `${r.statesExplored} states`;
    });
  }
}

function questionChecks(t: Suite) {
  t.group('Distinguishing-trace finder (one sharp question)');
  for (const amb of CASES.filter((c) => c.kind === 'ambiguous')) {
    const want = amb.expect.question!;
    t.check(`${amb.id}: asks about the assumption most invariants hinge on`, () => {
      const q = findDistinguishingQuestion(amb.ir);
      assert.ok(q && q.question && q.headline && q.narrative.length === want.trace.length + 1);
      assert.deepEqual([q.assumptionId, q.hinges, q.breaksIf], [want.assumptionId, want.hinges, want.breaksIf]);
      assert.deepEqual(events(q.trace), want.trace);
      assert.deepEqual(q.answers.map((a) => [a.value, a.verdict]).sort(), [['no', want.breaksIf === 'no' ? 'violated' : 'holds'], ['yes', want.breaksIf === 'yes' ? 'violated' : 'holds']]);
      return `"${q.question}"`;
    });
    t.check(`${amb.id}: the same events give opposite verdicts under yes and no`, () => {
      const q = findDistinguishingQuestion(amb.ir);
      assert.ok(q);
      const bad = (val: boolean) => {
        const run = replay(amb.ir, {}, { [q.assumptionId]: val }, want.trace);
        return run.blockedAt === null && run.violations.includes(q.invariantId);
      };
      const yes = bad(true), no = bad(false);
      assert.ok(yes !== no && (want.breaksIf === 'yes' ? yes : no));
    });
    t.check(`${amb.id}: either answer settles the spec and retires the question`, () => {
      for (const value of (['yes', 'no'] as const)) {
        assert.equal(verifyCase(amb.ir, { assumptions: { [want.assumptionId]: value } }).verdict, want.after[value]);
        assert.equal(findDistinguishingQuestion(amb.ir, { assumptions: { [want.assumptionId]: value } }), null);
      }
    });
  }
  t.check('ranks open questions by how many invariants hinge on them', () => {
    const q = findDistinguishingQuestion(ranking() as IR);
    assert.ok(q && q.assumptionId === 'a' && q.hinges === 2);
    assert.deepEqual(q.ranked.map((r) => [r.id, r.hinges]), [['a', 2], ['b', 1]]);
  });
  for (const preset of PRESETS) {
    t.check(`${preset.id} preset: its open question comes with a trace that separates the readings`, () => {
      const q = findDistinguishingQuestion(preset);
      assert.ok(q);
      const path_ = events(q.trace);
      assert.ok(path_.length >= 1);
      const bad = [true, false].map((v) => {
        const run = replay(preset, {}, { ...q.trace.assign, [q.assumptionId]: v }, path_);
        return run.blockedAt === null && run.violations.includes(q.invariantId);
      });
      assert.ok(bad[0] !== bad[1] && bad[q.breaksIf === 'yes' ? 0 : 1]);
      return `${q.assumptionId}, ${path_.length} events`;
    });
  }
  t.check('decided cases raise no question', () => {
    for (const c of CASES.filter((x) => x.kind !== 'ambiguous')) assert.equal(findDistinguishingQuestion(c.ir), null, c.id);
  });
}

function vacuityChecks(t: Suite) {
  t.group('Vacuity checks and the deterministic gate');
  const base = () => clone(CASES.find((c) => c.id === 'payments-fixed')!.ir);
  const codes = (gate: GateResult) => gate.diagnostics.map((d) => d.code);
  t.check('a model in which nothing can happen is rejected', () => {
    const ir = base();
    for (const a of ir.actions) a.guardExpr = 'false';
    const gate = runGate(ir);
    assert.ok(!gate.ok && codes(gate).includes('dead_model'));
  });
  t.check('an action that can never fire is reported', () => {
    const ir = base();
    ir.actions.find((a) => a.id === 'webhook_redelivered')!.guardExpr = "status == 'refunded' && deliveries > 99";
    const d = runGate(ir).diagnostics.find((x) => x.code === 'dead_action');
    assert.ok(d && /webhook_redelivered/.test(d.message));
  });
  t.check('an invariant that holds only because its escape clause is always true is reported', () => {
    const ir = base();
    ir.invariants.push(inv('hollow', 'Hollow', 'state', 'c6', 'deliveries <= 6 || card_net > 5000', 'Looks like a rule.'));
    const d = runGate(ir).diagnostics.find((x) => x.code === 'vacuous_invariant');
    assert.ok(d && /hollow/.test(d.message));
  });
  t.check('an invariant about no state variable is reported', () => {
    const ir = base();
    ir.invariants.push(inv('constant', 'Constant', 'state', 'c1', 'price >= promo_credit', 'Only mentions parameters.'));
    assert.ok(codes(runGate(ir)).includes('trivial_invariant'));
  });
  t.check('unknown identifiers and missing invariants block the model', () => {
    const ghost = base(), none = base();
    ghost.invariants[0].expr = 'ghost_balance >= 0';
    none.invariants = [];
    const g1 = runGate(ghost), g2 = runGate(none);
    assert.ok(!g1.ok && g1.diagnostics.some((d) => d.code === 'unknown_identifier' && d.blocking && /ghost_balance/.test(d.message)));
    assert.ok(!g2.ok && g2.diagnostics.some((d) => d.blocking && d.path === 'invariants'));
  });
  t.check('the reference cases themselves are free of vacuity findings', () => {
    const bad = ['dead_model', 'vacuous_invariant', 'trivial_invariant', 'unused_assumption', 'eval_error', 'range_clipped'];
    for (const c of CASES) assert.deepEqual(codes(runGate(c.ir)).filter((code) => bad.includes(code)), [], c.id);
  });
}

function abstentionChecks(t: Suite) {
  t.group('Unsupported-clause abstention');
  const oos = CASES.find((c) => c.kind === 'out_of_scope')!;
  t.check('every case declares exactly the rules it cannot check', () => {
    let n = 0;
    for (const c of CASES) {
      assert.deepEqual(c.ir.unsupportedClauses.map((u) => u.clauseId).sort(), [...c.expect.unsupported].sort(), c.id);
      for (const u of c.ir.unsupportedClauses) assert.ok(u.reason && u.reason.length > 20, `${c.id} ${u.clauseId}`);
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
    assert.deepEqual(
      runGate(dropped).diagnostics.filter((d) => d.code === 'unaccounted_clause').map((d) => d.path).sort(),
      oos.expect.unsupported.map((id) => `sourceClauses.${id}`).sort(),
    );
    const { ir, added } = abstainOnUnaccounted(dropped);
    assert.deepEqual([...added].sort(), [...oos.expect.unsupported].sort());
    assert.equal(runGate(ir).diagnostics.filter((d) => d.code === 'unaccounted_clause').length, 0);
    assert.deepEqual(statuses(verifyCase(ir)), oos.expect.invariants);
  });
  t.check('a sentence of the source text that never reached the model is carried as unverified', () => {
    const extra = 'Sessions opened on a public holiday need written approval from two directors.', text = `${caseText(oos)}\n${extra}`;
    assert.ok(runGate(oos.ir, { sourceText: text }).diagnostics.some((d) => d.code === 'dropped_sentence' && d.message.includes('public holiday')));
    const { ir, added } = abstainOnUnaccounted(oos.ir, { sourceText: text });
    assert.ok(added.length === 1 && ir.unsupportedClauses.some((u) => u.text === extra) && ir.sourceClauses.some((c) => c.text === extra));
  });
  t.check('SPEC.md marks every unsupported rule as not verified', () => {
    for (const c of CASES) {
      const spec = generateHandoff(c.ir).files.find((f) => f.name === 'SPEC.md')!.content;
      assert.match(spec, /\*\*not verified\*\*/, c.id);
      const section = spec.slice(spec.indexOf('## 3. Rules not formalized'));
      for (const id of c.expect.unsupported) assert.ok(section.includes(`**[${id}]**`), `${c.id}: ${id}`);
    }
  });
}

function repairChecks(t: Suite) {
  t.group('Repair: only edits that prove every invariant');
  for (const c of CASES.filter((x) => x.kind === 'broken')) {
    t.check(`${c.id}: search finds a fix and the checker proves it`, () => {
      const out = proposeFix(c.ir, {}, { maxMs: 10_000, allowDeadActions: c.expect.allowDeadActions });
      assert.equal(out.found, true, `no fix found (${out.reason}) after ${out.tried} candidates`);
      if (!c.expect.allowDeadActions) assert.deepEqual(out.fix.newDeadActions, [], c.id);
      const r = verifyCase(applyEdits(c.ir, out.fix.edits));
      assert.ok(r.verdict === 'proven' && r.maxBranchStates > 1 && out.fix.changes.length > 0 && out.fix.changes.every((ch) => ch?.english));
      return `${out.fix.edits.length} edit${out.fix.edits.length === 1 ? '' : 's'} after ${out.tried} candidates`;
    });
  }
  t.check('an edit that does not prove the invariants is never offered', () => {
    const c = CASES.find((x) => x.id === 'payments-broken')!;
    const out = proposeFix(c.ir, {}, {
      bundles: [{ label: 'Fewer retries', english: 'Allow one redelivery instead of two.', source: 'claude', edits: [{ kind: 'param', name: 'webhook_redeliveries', value: 1 }] }],
      search: false,
    });
    assert.ok(!out.found && (out.fix ?? null) === null);
  });
  t.check('a spec that already holds is left alone', () => {
    for (const c of CASES.filter((x) => x.kind === 'fixed')) {
      const out = proposeFix(c.ir, {}, { maxMs: 2000 });
      assert.ok(!out.found && out.reason === 'already_proven', c.id);
    }
  });
}

function codegenChecks(t: Suite, { outDir, py }: { outDir: string; py: ReturnType<typeof findPython> }) {
  t.group('Generated contracts: SPEC.md, Z3 model, pytest + Hypothesis');
  const allCases = [...CASES, ...STRESS_CASES], dirs = new Map<string, string>();
  t.check('every case generates the four handoff files from the IR alone', () => {
    rmSync(outDir, { recursive: true, force: true });
    for (const c of allCases) {
      const h = generateHandoff(c.ir), expV = c.expect.jsVerdict ?? c.expect.verdict;
      assert.deepEqual(h.files.map((f) => f.name), ['SPEC.md', 'model_z3.py', 'test_model.py', 'sut_adapter.py']);
      assert.equal(h.hardened, expV === 'proven', c.id);
      const [spec, z3, tests] = h.files.map((f) => f.content);
      assert.match(spec, expV === 'proven' ? /Status: HARDENED/ : /Status: (NOT HARDENED|BROKEN|UNDECIDED|AMBIGUOUS|BOUNDED)/i, c.id);
      for (const v of c.ir.invariants) assert.ok(spec.includes(v.name) && z3.includes(`"${v.id}"`) && tests.includes(v.id), `${c.id}: ${v.id}`);
      assert.ok(/^from z3 import|^import z3/m.test(z3) && /RuleBasedStateMachine/.test(tests), c.id);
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
    const files = [...dirs.values()].flatMap((d) => ['model_z3.py', 'test_model.py', 'sut_adapter.py'].map((f) => path.join(d, f)));
    const r = runPython(py, ['-c', 'import ast, sys\nfor f in sys.argv[1:]: ast.parse(open(f, encoding="utf-8").read(), f)', ...files]);
    assert.equal(r.ok, true, r.stderr.slice(-800));
    return `${files.length} files`;
  });
  for (const c of allCases) {
    t.check(`${c.id}: Z3 re-derives and reconciles verdicts`, () => {
      if (!py) return skip('no Python interpreter found');
      if (!py.z3) return skip('z3-solver is not installed');
      const jsRes = verifyCase(c.ir), r = runPython(py, ['model_z3.py'], { cwd: dirs.get(c.id) });
      assert.equal(r.ok, true, (r.stdout + r.stderr).slice(-800));
      const line = /^RESULT (.*)$/m.exec(r.stdout);
      assert.ok(line, 'no RESULT line');
      const out = JSON.parse(line[1]) as Z3Out;
      assert.equal(out.agrees, true);
      assert.deepEqual(out.verdicts, c.expect.invariants);
      if (c.expect.inductiveK) {
        assert.deepEqual(out.inductive, c.expect.inductiveK, c.id);
        for (const [invId, k] of Object.entries(c.expect.inductiveK)) assert.match(r.stdout, new RegExp(`PROVEN \\(${k}-inductive, unbounded\\).*${invId}`), c.id);
      }
      const rec = reconcileZ3Outcome(jsRes, out);
      assert.deepEqual(Object.fromEntries(jsRes.invariants.map((v, i) => [v.id, rec.statuses[i]])), c.expect.invariants, c.id);
      assert.equal(rec.verdict, c.expect.verdict, c.id);
      return (out.strategies ?? []).join(' + ');
    });
  }
  for (const c of allCases) {
    t.check(`${c.id}: pytest + Hypothesis state machine passes`, () => {
      if (!py) return skip('no Python interpreter found');
      if (!py.hypothesis || !py.pytest) return skip('hypothesis / pytest are not installed');
      const r = runPython(py, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py'], { cwd: dirs.get(c.id) });
      assert.equal(r.ok, true, (r.stdout + r.stderr).slice(-1200));
      const m = /(\d+) passed/.exec(r.stdout);
      assert.ok(m && !/\bfailed\b|\berror\b/i.test(r.stdout), 'pytest reported failure or no passing test');
      return `${m[1]} tests`;
    });
  }
}

export function runLocal({ outDir = path.join(ROOT, 'evals', '.out', 'local'), python = undefined }: { outDir?: string; python?: ReturnType<typeof findPython> } = {}) {
  const started = Date.now(), py = python === undefined ? findPython() : python, t = createSuite();
  for (const fn of [parserChecks, engineChecks, caseChecks, stressChecks, questionChecks, vacuityChecks, abstentionChecks, repairChecks]) fn(t);
  codegenChecks(t, { outDir, py });
  const count = (status: string) => t.results.filter((r) => r.status === status).length;
  const passed = count('pass'), failed = count('fail'), skipped = count('skip');
  return { results: t.results, passed, failed, skipped, total: t.results.length, ok: failed === 0, python: py, pythonSummary: describePython(py), ms: Date.now() - started };
}

export function formatLocal(run: Omit<ReturnType<typeof runLocal>, 'python'>, { color = false } = {}) {
  const paint = (code: number, s: string) => (color ? `\u001b[${code}m${s}\u001b[0m` : s);
  const mark = { pass: paint(32, 'PASS'), fail: paint(31, 'FAIL'), skip: paint(33, 'SKIP') };
  const lines = ['Claude Proof — local evaluation', ''];
  let group = null;
  for (const r of run.results) {
    if (r.group !== group) {
      group = r.group;
      lines.push('', paint(1, group));
    }
    const detail = r.detail ? (r.status === 'fail' ? `\n        ${r.detail.replace(/\n/g, '\n        ')}` : paint(2, `  — ${r.detail}`)) : '';
    lines.push(`  ${mark[r.status]}  ${r.name}${detail}`);
  }
  const executed = run.passed + run.failed, pct = executed ? Math.round((run.passed / executed) * 1000) / 10 : 0;
  lines.push('', `Environment: Node ${process.version}; ${run.pythonSummary}`);
  if (run.skipped) lines.push(`Skipped ${run.skipped} check${run.skipped === 1 ? '' : 's'} that need tools this machine does not have (listed above as SKIP). They are not counted as passes.`);
  lines.push(`Result: ${run.passed}/${executed} executed checks passed (${pct}%) in ${(run.ms / 1000).toFixed(1)}s${run.failed ? ` — ${run.failed} FAILED` : ''}`);
  return lines.join('\n');
}
