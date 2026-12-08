import { present, checked, fixture } from './helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PRESETS, fixedOverrides, getPreset } from '../shared/presets/index.ts';
import { generateHandoff, toPython, toZ3, isNonlinear, sha256Hex, contractStatementLock, collectAuditWarnings, claudeCodePrompt, stressTestOutcome } from '../shared/codegen.ts';
import { formatValue } from '../shared/ir.ts';
import { replay } from '../shared/solver.ts';
import { verifyContractDigest } from '../scripts/mcp-server.ts';
import { getStressCase } from '../evals/stress-cases.ts';
import type { Trace } from '../shared/types.ts';
import { findPython, runPython, describePython } from '../scripts/python-env.ts';

const py = findPython();
const SKIP_PY = py ? false : 'no Python interpreter available';
const SKIP_Z3 = py?.z3 ? false : `z3-solver not installed (${describePython(py)})`;
const SKIP_HYP = py?.hypothesis && py?.pytest ? false : `pytest/hypothesis not installed (${describePython(py)})`;

function withFiles<T>(handoff: Pick<ReturnType<typeof generateHandoff>, 'files'>, fn: (directory: string) => T) {
  const dir = mkdtempSync(path.join(tmpdir(), 'claude-proof-'));
  try {
    for (const f of handoff.files) writeFileSync(path.join(dir, f.name), f.content);
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * A deliberately awkward model: every operator, every invariant kind.
 * With `undefinedOps` it also divides by zero in a reachable guard and invariant, which
 * taints every reading; without, the model evaluates cleanly.
 */
function torture({ undefinedOps = true } = {}) {
  const ir = fixture(dropUndefined(undefinedOps, {
    id: 'torture', title: 'Semantics "torture" \\ test', depth: 12,
    summary: 'Exercises every operator of the DSL.',
    sourceClauses: [{ id: 'c1', text: 'Jobs count to {k}.' }, { id: 'c2', text: 'Something vague.' }],
    unsupportedClauses: [{ clauseId: 'c2', text: 'Something vague.', reason: 'Not a rule.' }],
    vars: [
      { name: 'n', type: 'int', init: 0, min: 0, max: 12, label: 'Count' },
      { name: 'r', type: 'int', init: 0, min: -5, max: 5, label: 'Remainder' },
      { name: 'mode', type: 'enum', values: ['idle', 'run', 'done'], init: 'idle', label: 'Mode' },
      { name: 'flag', type: 'bool', init: false, label: 'Odd' },
    ],
    params: [
      { name: 'k', label: 'Threshold', type: 'int', value: 3, min: 1, max: 9, step: 1, clauseId: 'c1' },
      { name: 'd', label: 'Divisor', type: 'int', value: 0, min: 0, max: 9, step: 1, clauseId: 'c1' },
      { name: 'neg', label: 'Negative divisor', type: 'int', value: -3, min: -9, max: -1, step: 1, clauseId: 'c1' },
    ],
    assumptions: [{ id: 'strict', clauseId: 'c1', label: 'Strict', question: 'Is the threshold enforced?', yesLabel: 'Enforced.', noLabel: 'Not enforced.', lean: true }],
    actions: [
      { id: 'start', label: 'Start', clauseId: 'c1', guardExpr: "mode == 'idle'", effects: [{ var: 'mode', expr: "'run'" }] },
      { id: 'inc', label: 'Increment', clauseId: 'c1', guardExpr: "mode == 'run' and n < 9", effects: [{ var: 'n', expr: 'n + 1' }, { var: 'r', expr: '(n + 1) % neg' }] },
      { id: 'halve', label: 'Halve', clauseId: 'c1', guardExpr: "mode == 'run' && n > 0 && n % 2 == 0", effects: [{ var: 'n', expr: 'n / 2' }] },
      { id: 'risky', label: 'Guarded division', clauseId: 'c1', guardExpr: 'd != 0 && n / d > 1', effects: [{ var: 'flag', expr: 'true' }] },
      { id: 'crash', label: 'Unguarded division', clauseId: 'c1', guardExpr: 'n / d > 1', effects: [{ var: 'flag', expr: 'true' }] },
      {
        id: 'finish', label: 'Finish', clauseId: 'c1', guardExpr: "mode == 'run' && (strict ? n >= k : n >= 1)",
        effects: [
          { var: 'mode', expr: "'done'" },
          { var: 'flag', expr: 'ceil(n / 2) > floor(n / 2)' },
          { var: 'r', expr: 'if(n % 2 == 0, abs(r), -max(1, min(n, 2)))' },
        ],
      },
    ],
    invariants: [
      { id: 'r_bounds', name: 'r bounds', kind: 'state', english: 'r stays small', clauseId: 'c1', expr: 'r >= neg + 1 && r <= 2' },
      { id: 'mod_sign', name: 'Floored modulo', kind: 'state', english: 'modulo takes the sign of the divisor', clauseId: 'c1', expr: "mode != 'run' || r <= 0" },
      { id: 'halve_exact', name: 'Exact halving', kind: 'step', english: 'halving only fires on even counts', clauseId: 'c1', expr: "action != 'halve' || next_n * 2 == prev_n" },
      { id: 'no_big_jump', name: 'No big jump', kind: 'step', english: 'the count moves by at most two', clauseId: 'c1', expr: 'abs(next_n - prev_n) <= 2' },
      { id: 'done_flag', name: 'Flag means odd', kind: 'terminal', english: 'the flag records an odd count', clauseId: 'c1', expr: "mode == 'done' && flag == (n % 2 == 1)" },
      { id: 'strict_gate', name: 'Threshold respected', kind: 'state', english: 'never done below the threshold', clauseId: 'c1', expr: "not (mode == 'done') or n >= k" },
      { id: 'undefined_holds', name: 'Undefined fails closed', kind: 'state', english: 'division by zero', clauseId: 'c1', expr: 'n / d < 100' },
    ],
  }));
  return ir;
}

function dropUndefined<T extends { actions: { id: string }[]; invariants: { id: string }[] }>(keep: boolean, raw: T) {
  if (keep) return raw;
  return { ...raw, actions: raw.actions.filter((a) => a.id !== 'crash'), invariants: raw.invariants.filter((v) => v.id !== 'undefined_holds') };
}

/**
 * Depth-only bounded: the counter needs 40 steps to close but the model looks 5 ahead.
 * `in_range` is never violated within the horizon; `small` is violated in one reading only,
 * and the other reading is depth-limited, so neither can be called proven or ambiguous.
 */
function depthBounded() {
  const ir = fixture({
    id: 'depth_bounded', title: 'Depth bounded counter', depth: 5,
    sourceClauses: [{ id: 'c1', text: 'A counter counts up.' }],
    unsupportedClauses: [],
    vars: [{ name: 'n', type: 'int', init: 0, min: 0, max: 40, label: 'Count' }],
    params: [],
    assumptions: [{ id: 'loose', clauseId: 'c1', label: 'Loose', question: 'May the counter pass three?', yesLabel: 'It may.', noLabel: 'It may not.', lean: true }],
    actions: [{ id: 'inc', label: 'Increment', clauseId: 'c1', guardExpr: 'n < 40', effects: [{ var: 'n', expr: 'n + 1' }] }],
    invariants: [
      { id: 'in_range', name: 'In range', kind: 'state', english: 'the counter stays in range', clauseId: 'c1', expr: 'n <= 40' },
      { id: 'small', name: 'Small unless loose', kind: 'state', english: 'the counter stays below three unless loose', clauseId: 'c1', expr: 'loose || n < 3' },
    ],
  });
  return ir;
}

test('torture model has the verdicts the comments claim', () => {
  const r = checked(torture({ undefinedOps: false }));
  assert.deepEqual(Object.fromEntries(r.invariants.map((v) => [v.id, v.status])), {
    r_bounds: 'proven', mod_sign: 'proven', halve_exact: 'proven', no_big_jump: 'broken',
    done_flag: 'proven', strict_gate: 'ambiguous',
  });
  assert.equal(present(r.actionStats.find((a) => a.id === 'risky')).enabled, 0);
});

test('a reachable division by zero taints every reading: nothing is proven or ambiguous', () => {
  const r = checked(torture());
  assert.deepEqual(Object.fromEntries(r.invariants.map((v) => [v.id, v.status])), {
    r_bounds: 'error', mod_sign: 'error', halve_exact: 'error', no_big_jump: 'broken',
    done_flag: 'error', strict_gate: 'broken', undefined_holds: 'error',
  });
  assert.equal(present(r.actionStats.find((a) => a.id === 'crash')).enabled, 0);
  assert.ok(r.branches.every((b) => !b.sound));
  const gate = present(r.invariants.find((v) => v.id === 'strict_gate'));
  assert.deepEqual(gate.hinges, [], 'an errored reading is never the safe side of a hinge');
  assert.ok(gate.violation, 'the concrete violation in the other reading is preserved');
  assert.equal(present(gate.error).tainted, true);
  const spec = generateHandoff(torture()).files[0].content;
  assert.match(spec, /#### ERROR: r bounds\n\n> r stays small\n\nNot proven: a runtime evaluation error/);
  assert.match(spec, /#### BROKEN: Threshold respected[\s\S]*?another reading hit a runtime evaluation error/);
  assert.doesNotMatch(spec, /HARDENED\.\*\* All/);
});

test('depth-only bounded model: partial violation is BROKEN with unproven alternate reading note, never 0 broken or "No invariant depends"', () => {
  const r = checked(depthBounded());
  assert.deepEqual(Object.fromEntries(r.invariants.map((v) => [v.id, v.status])), { in_range: 'bounded', small: 'broken' });
  assert.equal(r.verdict, 'broken');
  assert.equal(r.complete, true);
  assert.equal(r.exhaustive, false);
  const h = generateHandoff(depthBounded());
  assert.equal(h.hardened, false);
  const [spec, z3] = h.files.map((f) => f.content);
  assert.match(spec, /\*\*Status: NOT HARDENED\.\*\* 2 open problems: 1 invariant can be broken, 1 invariant is not fully checked\. 0 of 2 invariants proven/);
  assert.match(spec, /#### BOUNDED: In range\n\n> the counter stays in range\n\nNot proven: no run of up to 5 steps violates/);
  assert.match(spec, /#### BROKEN: Small unless loose[\s\S]*?Violated in 1 of 2 explored readings; the alternate reading\(s\) were only checked up to 5 steps/);
  assert.doesNotMatch(spec, /No invariant currently depends on the answer/);
  assert.match(spec, /Affects \(alternate reading unproven\): "Small unless loose"/);
  assert.match(spec, /\| BOUNDED \| In range/);
  assert.match(spec, /\| BROKEN \| Small unless loose/);
  assert.match(z3, /^DEPTH_LIMITED_WORLDS = \[\(False,\), \(True,\)\]$/m);
  assert.match(z3, /^EXPECTED = \{"in_range": "bounded", "small": "broken"\}$/m);
  assert.match(z3, /^PARTIALLY_BROKEN = \{"small"\}$/m);
});

test('toPython translates every construct', () => {
  const ir = torture();
  assert.equal(toPython("mode == 'run' and n < 9", ir), '(s["mode"] == "run") and (s["n"] < 9)');
  assert.equal(toPython('if(n % 2 == 0, abs(r), -max(1, min(n, 2)))', ir), '(abs(s["r"]) if ((s["n"] % 2) == 0) else (-max(1, min(s["n"], 2))))'.slice(1, -1));
  assert.equal(toPython('strict ? n >= k : !flag', ir), '(s["n"] >= P["k"]) if A["strict"] else (not s["flag"])');
  assert.equal(toPython('ceil(n / 2) > floor(n / 2)', ir), 'math.ceil(Fraction(s["n"]) / Fraction(2)) > math.floor(Fraction(s["n"]) / Fraction(2))');
  assert.equal(toPython('0.1 + 0.2 == 0.3', ir), '(Fraction("0.1") + Fraction("0.2")) == Fraction("0.3")');
  assert.equal(toPython("action != 'halve' || next_n * 2 == prev_n", ir, { step: true }), '(action != "halve") or ((s["n"] * 2) == prev["n"])');
  assert.throws(() => toPython('ghost + 1', ir), /unknown identifier/);
});

test('toZ3 tracks when an expression is defined, respecting short-circuits', () => {
  const ir = torture();
  assert.deepEqual(toZ3('n + 1 <= k', ir), { code: '(s["n"] + 1) <= P["k"]', def: null });
  assert.equal(toZ3('n / d > 1', ir).def, '_nonzero(P["d"])');
  assert.equal(toZ3('d != 0 && n / d > 1', ir).def, 'Or(Not(Not(_eq(P["d"], 0))), _nonzero(P["d"]))');
  assert.equal(toZ3('d == 0 || n % d == 1', ir).def, 'Or(_eq(P["d"], 0), _nonzero(P["d"]))');
  assert.equal(toZ3('flag ? n / d : 0', ir).def, 'If(s["flag"], _nonzero(P["d"]), True)');
  assert.equal(toZ3("mode == 'run'", ir).code, '_eq(s["mode"], E("run"))');
  assert.equal(toZ3('next_n - prev_n', ir).code, 's["n"] - p["n"]');
  assert.equal(toZ3('min(n, 2.5)', ir).code, '_min(s["n"], RealVal("2.5"))');
});

test('isNonlinear separates products of state from products with parameters', () => {
  const ir = torture();
  assert.equal(isNonlinear('n * k + r', ir), false);
  assert.equal(isNonlinear('n * r', ir), true);
  assert.equal(isNonlinear('n / 2', ir), false);
  assert.equal(isNonlinear('k / n', ir), true);
  assert.equal(isNonlinear('n % (r + 1)', ir), true);
  assert.match(generateHandoff(getPreset('benefits')).files[1].content, /DEFAULT_MODE = "explicit"/, 'wage * hours is a product of state');
  assert.match(generateHandoff(getPreset('payments')).files[1].content, /DEFAULT_MODE = "symbolic"/);
});

test('sut_adapter.py keeps the reference model active and scaffolds a commented adapter with this spec\'s state keys and action ids', () => {
  for (const preset of PRESETS) {
    const adapter = present(generateHandoff(preset).files.find((f) => f.name === 'sut_adapter.py')).content;
    const active = adapter.split('\n').filter((line) => line && !line.startsWith('#'));
    assert.deepEqual(active.slice(active.lastIndexOf('"""') + 1), ['from test_model import ReferenceModel as SystemUnderTest', '__all__ = ["SystemUnderTest"]'], preset.id);
    assert.match(adapter, /^# class SystemUnderTest:$/m);
    for (const v of preset.vars) assert.ok(adapter.includes(`#             "${v.name}": ...,  # ${v.type === 'enum' ? 'str' : v.type}`), `${preset.id}: state key ${v.name}`);
    for (const a of preset.actions) assert.equal(adapter.split(`action_id == "${a.id}":`).length, 3, `${preset.id}: action ${a.id} in enabled() and step()`);
    const body = adapter.slice(adapter.indexOf('# class SystemUnderTest:')).split('\n').filter((line) => line.startsWith('#')).map((line) => line.replace(/^# ?/, ''));
    assert.ok(body.every((line) => !line.trim() || /^(class |    )/.test(line)), `${preset.id}: template uncomments to one class body`);
  }
});

for (const preset of PRESETS) {
  test(`${preset.id}: handoff is generated from the IR for the broken and the fixed spec`, () => {
    const broken = generateHandoff(preset);
    assert.deepEqual(broken.files.map((f) => f.name), ['SPEC.md', 'model_z3.py', 'test_model.py', 'sut_adapter.py']);
    assert.equal(broken.hardened, false);
    const [spec, z3, pytest] = broken.files.map((f) => f.content);
    assert.match(spec, /\*\*Status: NOT HARDENED\.\*\*/);
    assert.match(spec, /### Counterexamples/);
    assert.match(spec, /### Unanswered questions/);
    assert.match(spec, /## 3\. Rules not formalized/);
    assert.ok(spec.includes(preset.unsupportedClauses[0].reason), 'unsupported clauses are carried into the handoff');
    assert.doesNotMatch(spec, /\{[a-z_]+\}/, 'no unrendered parameter placeholders');
    for (const inv of preset.invariants) {
      assert.ok(spec.includes(inv.expr.replace(/\|/g, '\\|')), `SPEC lists ${inv.id}`);
      assert.ok(z3.includes(`def inv_pred_${inv.id}(`), `z3 defines ${inv.id}`);
      assert.ok(pytest.includes(`def inv_${inv.id}(`), `pytest defines ${inv.id}`);
    }
    for (const a of preset.actions) {
      assert.ok(z3.includes(`def enabled_${a.id}(s):`));
      assert.ok(pytest.includes(`def act_${a.id}(self):`));
    }
    assert.match(pytest, /class ContractMachine\(RuleBasedStateMachine\):/);
    assert.match(pytest, /COUNTEREXAMPLES = \[\n {4}\{/);
    assert.doesNotMatch(z3 + pytest, /\b(eval|exec)\(/, 'generated code never evaluates strings');

    const fixed = generateHandoff(preset, fixedOverrides(preset));
    assert.equal(fixed.hardened, true);
    assert.match(fixed.files[0].content, /\*\*Status: HARDENED \(modeled rules only — \d+ excluded rules? requires? separate verification\)\.\*\*/);
    if (present(preset.suggestedFixes)[0].edits.some((e) => e.kind === 'assumption')) {
      assert.match(fixed.files[0].content, /\*\*Clarification:\*\*/, 'resolved assumptions are written into the rules');
    }
    assert.match(fixed.files[2].content, /COUNTEREXAMPLES = \[\n\]/);
    assert.doesNotMatch(fixed.files[2].content, /def test_counterexample_reproduces/);
  });
}

test('handoff refuses an invalid spec', () => {
  const ir = getPreset('payments');
  ir.invariants[0].expr = 'ghost > 0';
  assert.throws(() => generateHandoff(ir), /invalid spec/);
});

test('generated Python parses', { skip: SKIP_PY }, () => {
  const cases = [...PRESETS.flatMap((p) => [generateHandoff(p), generateHandoff(p, fixedOverrides(p))]), generateHandoff(torture()), generateHandoff(torture({ undefinedOps: false })), generateHandoff(depthBounded())];
  for (const h of cases) {
    withFiles(h, (dir: string) => {
      const r = runPython(py!, ['-c', 'import ast, sys\nfor f in sys.argv[1:]: ast.parse(open(f, encoding="utf-8").read(), f)', path.join(dir, 'model_z3.py'), path.join(dir, 'test_model.py'), path.join(dir, 'sut_adapter.py')]);
      assert.equal(r.ok, true, r.stderr);
    });
  }
});

test('Z3 agrees with the explicit-state solver on the torture model, both strategies', { skip: SKIP_Z3 }, () => {
  withFiles(generateHandoff(torture({ undefinedOps: false })), (dir) => {
    for (const flag of ['--symbolic', '--explicit']) {
      const r = runPython(py!, ['model_z3.py', flag], { cwd: dir });
      assert.equal(r.ok, true, r.stdout + r.stderr);
      const out = JSON.parse(present(/^RESULT (.*)$/m.exec(r.stdout))[1]);
      assert.equal(out.agrees, true);
      assert.deepEqual(out.verdicts, out.expected);
      assert.deepEqual(out.strategies, [flag.slice(2)]);
      assert.equal(out.verdicts.no_big_jump, 'broken');
      assert.equal(out.verdicts.strict_gate, 'ambiguous');
      assert.equal(out.verdicts.r_bounds, 'proven');
      assert.equal(out.worlds, 2);
      assert.equal(out.tainted_worlds, 0);
      assert.equal(out.depth_limited_worlds, 0);
    }
  });
});

test('Z3 reaches the same error verdicts when a reading divides by zero, both strategies', { skip: SKIP_Z3 }, () => {
  withFiles(generateHandoff(torture()), (dir) => {
    for (const flag of ['--symbolic', '--explicit']) {
      const r = runPython(py!, ['model_z3.py', flag], { cwd: dir });
      assert.equal(r.ok, true, r.stdout + r.stderr);
      const out = JSON.parse(present(/^RESULT (.*)$/m.exec(r.stdout))[1]);
      assert.equal(out.agrees, true);
      assert.deepEqual(out.verdicts, out.expected);
      assert.equal(out.verdicts.no_big_jump, 'broken');
      assert.equal(out.verdicts.strict_gate, 'broken', 'concrete violation while holding reading is tainted: broken, never ambiguous');
      assert.equal(out.verdicts.r_bounds, 'error', 'never proven in a tainted reading');
      assert.equal(out.tainted_worlds, 2);
      assert.match(r.stdout, /TAINTED/);
    }
  });
});

test('Z3 accepts a valid depth-bounded model (--explicit BOUNDED, --symbolic k-inductive upgrade)', { skip: SKIP_Z3 }, () => {
  const h = generateHandoff(depthBounded());
  withFiles(h, (dir) => {
    const exp = runPython(py!, ['model_z3.py', '--explicit'], { cwd: dir });
    assert.equal(exp.status, 0, exp.stdout + exp.stderr);
    const expOut = JSON.parse(present(/^RESULT (.*)$/m.exec(exp.stdout))[1]);
    assert.equal(expOut.agrees, true);
    assert.deepEqual(expOut.verdicts, { in_range: 'bounded', small: 'broken' });
    assert.equal(expOut.depth_limited_worlds, 2);
    assert.deepEqual(expOut.horizon, ['rederived']);
    assert.deepEqual(expOut.stronger_than_recorded, []);
    assert.match(exp.stdout, /BOUNDED means no violation within that horizon, not a proof/);
    assert.doesNotMatch(exp.stdout, /MISMATCH/);

    const sym = runPython(py!, ['model_z3.py', '--symbolic'], { cwd: dir });
    assert.equal(sym.status, 0, sym.stdout + sym.stderr);
    const symOut = JSON.parse(present(/^RESULT (.*)$/m.exec(sym.stdout))[1]);
    assert.equal(symOut.agrees, true);
    assert.deepEqual(symOut.verdicts, { in_range: 'proven', small: 'ambiguous' });
    assert.equal(symOut.depth_limited_worlds, 0);
    assert.deepEqual(symOut.horizon, ['k-inductive']);
    assert.deepEqual(symOut.inductive, { in_range: 1, small: 1 });
    assert.deepEqual(symOut.stronger_than_recorded, ['in_range', 'small']);
    assert.match(sym.stdout, /PROVEN \(1-inductive, unbounded\)/);
    assert.doesNotMatch(sym.stdout, /MISMATCH/);
  });
  // A bounded check must never be passed off as a proof: recording "proven" is a mismatch.
  const lie = generateHandoff(depthBounded());
  lie.files[1].content = lie.files[1].content.replace('"in_range": "bounded"', '"in_range": "proven"');
  withFiles(lie, (dir) => {
    const r = runPython(py!, ['model_z3.py', '--explicit'], { cwd: dir });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /MISMATCH/);
  });
  // The other way round is fine: a recorded "bounded" that Z3 closes outright is stronger, not wrong.
  const closed = generateHandoff(getPreset('payments'), fixedOverrides(getPreset('payments')));
  const id = closed.result.invariants[0].id;
  closed.files[1].content = closed.files[1].content.replace(`"${id}": "proven"`, `"${id}": "bounded"`);
  withFiles(closed, (dir) => {
    const r = runPython(py!, ['model_z3.py'], { cwd: dir });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /stronger than the recorded bounded/);
    assert.deepEqual(JSON.parse(present(/^RESULT (.*)$/m.exec(r.stdout))[1]).stronger_than_recorded, [id]);
  });
});

test('Fable repro: JS BFS, SPEC.md, Z3 (--explicit & --symbolic), and pytest agree on broken-vs-bounded open assumption', { skip: SKIP_Z3 || SKIP_HYP }, () => {
  const ir = fixture({
    id: 'fable_repro_parity', title: 'Fable broken vs bounded parity', depth: 5,
    sourceClauses: [{ id: 'c1', text: 'Counter runs past depth 5; oops sets bad when allow holds; bad must stay false.' }],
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
  const h = generateHandoff(ir);
  assert.equal(h.hardened, false);
  assert.equal(h.result.verdict, 'broken');
  assert.equal(h.result.counts.broken, 1);
  assert.equal(h.result.counts.bounded, 0);
  const spec = h.files[0].content;
  assert.match(spec, /\*\*Status: NOT HARDENED\.\*\* 1 open problem: 1 invariant can be broken\. 0 of 1 invariant proven/);
  assert.match(spec, /#### BROKEN: Never bad/);
  assert.match(spec, /Violated in 1 of 2 explored readings; the alternate reading\(s\) were only checked up to 5 steps \(bounded\/unproven\)/);
  assert.doesNotMatch(spec, /No invariant currently depends on the answer/);
  assert.match(spec, /Affects \(alternate reading unproven\): "Never bad" \(breaks if the answer is yes; alternate reading was bounded\/unproven\)/);
  withFiles(h, (dir) => {
    const exp = runPython(py!, ['model_z3.py', '--explicit'], { cwd: dir });
    assert.equal(exp.ok, true, exp.stdout + exp.stderr);
    const expOut = JSON.parse(present(/^RESULT (.*)$/m.exec(exp.stdout))[1]);
    assert.equal(expOut.agrees, true);
    assert.deepEqual(expOut.verdicts, { never_bad: 'broken' });

    const sym = runPython(py!, ['model_z3.py', '--symbolic'], { cwd: dir });
    assert.equal(sym.ok, true, sym.stdout + sym.stderr);
    const symOut = JSON.parse(present(/^RESULT (.*)$/m.exec(sym.stdout))[1]);
    assert.equal(symOut.agrees, true);
    assert.deepEqual(symOut.verdicts, { never_bad: 'ambiguous' });
    assert.deepEqual(symOut.inductive, { never_bad: 1 });

    const pt = runPython(py!, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py'], { cwd: dir });
    assert.equal(pt.ok, true, pt.stdout + pt.stderr);
  });
});

test('Z3 k-induction proves unbounded state+step invariants over bounded BFS and refuses clipping or non-inductive models', { skip: SKIP_Z3 }, () => {
  // (a) Unbounded counter/workflow where JS BFS hits maxDepth ('bounded'), while Z3 --symbolic
  //     and --inductive prove both state and step invariants via 1-induction (exit 0).
  const counterIr = fixture({
    id: 'unbounded_counter', title: 'Unbounded counter', depth: 4,
    summary: 'Bounded counter with clean guard and monotone step invariant.',
    sourceClauses: [{ id: 'c1', text: 'Counter increments up to 100 and never decreases.' }],
    unsupportedClauses: [],
    vars: [{ name: 'n', type: 'int', min: 0, max: 100, init: 0, label: 'Counter' }],
    params: [],
    assumptions: [],
    actions: [{ id: 'inc', label: 'Increment', clauseId: 'c1', guardExpr: 'n < 100', effects: [{ var: 'n', expr: 'n + 1' }] }],
    invariants: [
      { id: 'in_bounds', name: 'In bounds', kind: 'state', english: 'Counter stays between 0 and 100.', clauseId: 'c1', expr: 'n >= 0 && n <= 100' },
      { id: 'monotone', name: 'Monotone', kind: 'step', english: 'Counter never decreases on any step.', clauseId: 'c1', expr: 'next_n >= prev_n' },
    ],
  });
  const counterHandoff = generateHandoff(counterIr);
  assert.equal(counterHandoff.result.invariants[0].status, 'bounded');
  assert.equal(counterHandoff.result.invariants[1].status, 'bounded');
  withFiles(counterHandoff, (dir) => {
    for (const flag of ['--symbolic', '--inductive']) {
      const r = runPython(py!, ['model_z3.py', flag], { cwd: dir });
      assert.equal(r.status, 0, `${flag}: ${r.stdout}${r.stderr}`);
      const out = JSON.parse(present(/^RESULT (.*)$/m.exec(r.stdout))[1]);
      assert.equal(out.agrees, true);
      assert.deepEqual(out.verdicts, { in_bounds: 'proven', monotone: 'proven' });
      assert.deepEqual(out.inductive, { in_bounds: 1, monotone: 1 });
      assert.deepEqual(out.horizon, ['k-inductive']);
      assert.match(r.stdout, /PROVEN \(1-inductive, unbounded\)/);
    }
  });

  // (b1) Latent clipping model: guard omits `n < 100`, so n=100 clips beyond DEPTH=4.
  //      k-induction MUST detect clips_inc on domain-valid states and refuse unbounded proof.
  const clippingIr = fixture({
    id: 'latent_clip', title: 'Latent clipping counter', depth: 4,
    summary: 'Unguarded increment clips at domain max beyond BFS depth.',
    sourceClauses: [{ id: 'c1', text: 'Counter increments without guard.' }],
    unsupportedClauses: [],
    vars: [{ name: 'n', type: 'int', min: 0, max: 100, init: 0, label: 'Counter' }],
    params: [],
    assumptions: [],
    actions: [{ id: 'inc', label: 'Increment', clauseId: 'c1', guardExpr: 'true', effects: [{ var: 'n', expr: 'n + 1' }] }],
    invariants: [{ id: 'in_bounds', name: 'In bounds', kind: 'state', english: 'Counter stays <= 100.', clauseId: 'c1', expr: 'n <= 100' }],
  });
  withFiles(generateHandoff(clippingIr), (dir) => {
    const r = runPython(py!, ['model_z3.py', '--symbolic'], { cwd: dir });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const out = JSON.parse(present(/^RESULT (.*)$/m.exec(r.stdout))[1]);
    assert.deepEqual(out.verdicts, { in_bounds: 'bounded' });
    assert.deepEqual(out.inductive, {});
    assert.doesNotMatch(r.stdout, /PROVEN \(\d+-inductive, unbounded\)/);
  });

  // (b2) Non-inductive model: x <= 50 holds from Init because y == x, but without y == x
  //      as an invariant, an arbitrary domain state (x=0, y=99) can trigger bump_bad.
  const nonInductiveIr = fixture({
    id: 'non_inductive', title: 'Non-inductive counter', depth: 4,
    summary: 'Requires an unstated auxiliary invariant to be inductive.',
    sourceClauses: [{ id: 'c1', text: 'x and y increment together; a high y jumps x.' }],
    unsupportedClauses: [],
    vars: [
      { name: 'x', type: 'int', min: 0, max: 100, init: 0, label: 'X' },
      { name: 'y', type: 'int', min: 0, max: 100, init: 0, label: 'Y' },
    ],
    params: [],
    assumptions: [],
    actions: [
      { id: 'tick', label: 'Tick', clauseId: 'c1', guardExpr: 'x < 50 && y < 99', effects: [{ var: 'x', expr: 'x + 1' }, { var: 'y', expr: 'y + 1' }] },
      { id: 'bump_bad', label: 'Bad jump', clauseId: 'c1', guardExpr: 'y == 99', effects: [{ var: 'x', expr: '100' }] },
    ],
    invariants: [{ id: 'small_x', name: 'Small X', kind: 'state', english: 'X stays at most 50.', clauseId: 'c1', expr: 'x <= 50' }],
  });
  withFiles(generateHandoff(nonInductiveIr), (dir) => {
    const r = runPython(py!, ['model_z3.py', '--symbolic'], { cwd: dir });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const out = JSON.parse(present(/^RESULT (.*)$/m.exec(r.stdout))[1]);
    assert.deepEqual(out.verdicts, { small_x: 'bounded' });
    assert.deepEqual(out.inductive, {});
    assert.doesNotMatch(r.stdout, /PROVEN \(\d+-inductive, unbounded\)/);
  });
});

test('Z3 exits non-zero when the recorded verdicts are wrong', { skip: SKIP_Z3 }, () => {
  const h = generateHandoff(getPreset('payments'));
  h.files[1].content = h.files[1].content.replace('"card_never_negative": "broken"', '"card_never_negative": "proven"');
  withFiles(h, (dir) => {
    const r = runPython(py!, ['model_z3.py'], { cwd: dir });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /MISMATCH/);
  });
});

test('Z3 agrees on every preset, broken and fixed', { skip: SKIP_Z3 }, () => {
  for (const p of PRESETS) {
    for (const opts of [{}, fixedOverrides(p)]) {
      withFiles(generateHandoff(p, opts), (dir) => {
        const r = runPython(py!, ['model_z3.py'], { cwd: dir });
        assert.equal(r.ok, true, `${p.id}: ${r.stdout.slice(-600)}${r.stderr.slice(-600)}`);
      });
    }
  }
});

test('pytest + Hypothesis pass on the torture model and on a preset', { skip: SKIP_HYP }, () => {
  for (const h of [generateHandoff(torture()), generateHandoff(depthBounded()), generateHandoff(getPreset('accounting')), generateHandoff(getPreset('benefits'), fixedOverrides(getPreset('benefits')))]) {
    withFiles(h, (dir) => {
      const r = runPython(py!, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py'], { cwd: dir });
      assert.equal(r.ok, true, r.stdout.slice(-1500) + r.stderr.slice(-500));
      assert.match(r.stdout, /passed/);
      assert.doesNotMatch(r.stdout, /failed|error/i);
    });
  }
});

test('the Hypothesis state machine catches an implementation that breaks the contract', { skip: SKIP_HYP }, () => {
  // Hardened payments spec, then sabotage the "implementation": the webhook
  // handler forgets to deduplicate. The contract must fail.
  const p = getPreset('payments');
  const h = generateHandoff(p, fixedOverrides(p));
  const file = h.files[2];
  const before = file.content;
  file.content = before.replace('"dedupe_webhooks": True,', '"dedupe_webhooks": False,');
  assert.notEqual(file.content, before);
  withFiles(h, (dir) => {
    const r = runPython(py!, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py', '-k', 'TestContract'], { cwd: dir });
    assert.equal(r.ok, false);
    assert.match(r.stdout, /invariant (card_never_negative|refund_applied_once) violated/);
  });
});

test('Z3 interns all expression string literals, pyStr handles astral Unicode, and SPEC.md escapes markdown + disjunctive hinges', { skip: SKIP_Z3 }, () => {
  const ir = fixture({
    id: 'str_hinges', title: 'Pipes | and 😀\nNewlines', depth: 4,
    summary: 'Line one\nLine two',
    sourceClauses: [{ id: 'c1', text: 'Two doors can open.' }],
    unsupportedClauses: [],
    vars: [{ name: 'hit', type: 'bool', init: false, label: 'Hit | flag' }],
    params: [],
    assumptions: [
      { id: 'a1', clauseId: 'c1', label: 'Door | 1', question: 'Open 1?\nDetails', yesLabel: 'Yes', noLabel: 'No', lean: false },
      { id: 'a2', clauseId: 'c1', label: 'Door 2', question: 'Open 2?', yesLabel: 'Yes', noLabel: 'No', lean: false },
    ],
    actions: [
      { id: 'open1', label: 'Open 1', clauseId: 'c1', guardExpr: "a1 && !hit && 'alpha' != '😀'", effects: [{ var: 'hit', expr: 'true' }] },
      { id: 'open2', label: 'Open 2', clauseId: 'c1', guardExpr: 'a2 && !hit', effects: [{ var: 'hit', expr: 'true' }] },
    ],
    invariants: [{ id: 'stay_false', name: 'Never | hit', kind: 'state', english: 'Never hit\nby either door', clauseId: 'c1', expr: '!hit' }],
  });
  const h = generateHandoff(ir);
  const [spec, z3, pytest] = h.files.map((f) => f.content);
  assert.doesNotMatch(spec, /Violated only when .* and .*/, 'disjunctive multi-hinge must not say "only when X and Y"');
  assert.match(spec, /Violated in 3 of 4 explored readings/);
  assert.ok(spec.includes('Hit \\| flag'), 'table cells escape pipe characters');
  assert.ok(z3.includes('\\U0001f600'), 'astral Unicode escaped with \\U000xxxxx');
  assert.ok(z3.includes('"alpha"') && z3.includes('\\U0001f600'), 'all string literals interned into NAMES');
  assert.ok(z3.includes('MAX_EXPLICIT_STATES ='));
  assert.ok(pytest.includes('self.A = dict(FIXED_ASSUMPTIONS)'));
  withFiles(h, (dir) => {
    for (const flag of ['--symbolic', '--explicit']) {
      const r = runPython(py!, ['model_z3.py', flag], { cwd: dir });
      assert.equal(r.ok, true, `${flag}: ${r.stdout}${r.stderr}`);
    }
  });
});

test('incomplete exploration never emits HARDENED in SPEC.md', () => {
  const big = fixture({
    id: 'big_md', title: 'Big', depth: 40, sourceClauses: [{ id: 'c1', text: 'Two counters.' }], unsupportedClauses: [],
    vars: [{ name: 'x', type: 'int', init: 0, min: 0, max: 30, label: 'x' }, { name: 'y', type: 'int', init: 0, min: 0, max: 30, label: 'y' }],
    params: [], assumptions: [],
    actions: [
      { id: 'rx', label: 'Right', clauseId: 'c1', guardExpr: 'x < 30', effects: [{ var: 'x', expr: 'x + 1' }] },
      { id: 'uy', label: 'Up', clauseId: 'c1', guardExpr: 'y < 30', effects: [{ var: 'y', expr: 'y + 1' }] },
    ],
    invariants: [{ id: 'safe', name: 'Safe', kind: 'state', english: 'Never far corner', clauseId: 'c1', expr: '!(x == 30 && y == 30)' }],
  });
  const h = generateHandoff(big, { maxStates: 120 });
  assert.equal(h.hardened, false);
  assert.match(h.files[0].content, /\*\*Status: NOT HARDENED\.\*\*/);
  assert.match(h.files[0].content, /INCOMPLETE/);
});

test('ContractMachine works with a custom SystemUnderTest adapter in sut_adapter.py implementing only the 4 documented members (no .A)', { skip: SKIP_HYP }, () => {
  const p = getPreset('payments');
  const h = generateHandoff(p, fixedOverrides(p));
  const adapterFile = present(h.files.find((f) => f.name === 'sut_adapter.py'));
  adapterFile.content = [
    'from test_model import ReferenceModel',
    '',
    'class MinimalAdapter:',
    '    def __init__(self, world=None):',
    '        self._ref = ReferenceModel(world)',
    '    @property',
    '    def state(self):',
    '        return self._ref.state',
    '    def enabled(self, action_id):',
    '        return self._ref.enabled(action_id)',
    '    def step(self, action_id):',
    '        self._ref.step(action_id)',
    '    def is_terminal(self):',
    '        return self._ref.is_terminal()',
    '',
    'SystemUnderTest = MinimalAdapter',
    '',
  ].join('\n');
  withFiles(h, (dir) => {
    // Both TestContract AND test_contract_statements_locked pass because test_model.py stayed 100% untouched.
    const r = runPython(py!, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py'], { cwd: dir });
    assert.equal(r.ok, true, r.stdout + r.stderr);
  });
});

test('pure sha256Hex matches node:crypto across empty, ASCII, multi-block, and Unicode inputs', () => {
  const samples = ['', 'abc', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(64), 'a'.repeat(130), 'Pipes | and 😀\nNewlines'];
  for (const s of samples) {
    assert.equal(sha256Hex(s), createHash('sha256').update(s, 'utf8').digest('hex'), `sha256 mismatch on length ${s.length}`);
  }
});

test('Prove2Me full-file lock passes with SPEC.md + test_model.py + sut_adapter.py and fails on ANY edit to test_model.py', { skip: SKIP_HYP }, () => {
  const p = getPreset('payments');
  const h = generateHandoff(p, fixedOverrides(p));
  const lock = contractStatementLock(h.result ? getPreset('payments') : p);
  assert.equal(lock.sha256.length, 64);

  const specFile = present(h.files.find((f) => f.name === 'SPEC.md'));
  const testFile = present(h.files.find((f) => f.name === 'test_model.py'));
  const digestMatch = testFile.content.match(/^# CONTRACT_SHA256: ([0-9a-f]{64})$/m);
  assert.ok(digestMatch, 'test_model.py embeds line-1 # CONTRACT_SHA256 header');
  assert.equal(digestMatch[1], h.contractDigest);
  assert.ok(specFile.content.includes(`Contract digest: \`${digestMatch[1].slice(0, 16)}\``), 'SPEC.md records first 16 hex of full-file digest');

  // Unmodified handoff passes pytest (including test_contract_statements_locked).
  withFiles(h, (dir) => {
    const r = runPython(py!, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py', '-k', 'test_contract_statements_locked'], { cwd: dir });
    assert.equal(r.ok, true, r.stdout + r.stderr);
  });

  // 1. Tampering with a locked Python invariant function causes pytest to fail.
  const mutatedInv = { ...h, files: h.files.map((f) => (f.name === 'test_model.py' ? { ...f, content: f.content.replace('def inv_card_never_negative(s, P, A):\n    return s["card_net"] >= 0', 'def inv_card_never_negative(s, P, A):\n    return True') } : f)) };
  assert.notEqual(mutatedInv.files[2].content, testFile.content);
  withFiles(mutatedInv, (dir) => {
    const r = runPython(py!, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py', '-k', 'test_contract_statements_locked'], { cwd: dir });
    assert.equal(r.ok, false, 'mutated invariant function must fail lock test');
    assert.match(r.stdout, /locked invariant card_never_negative was modified/);
  });

  // 2. Tampering with line-1 # CONTRACT_SHA256 causes pytest to fail.
  const mutatedDigest = { ...h, files: h.files.map((f) => (f.name === 'test_model.py' ? { ...f, content: f.content.replace(digestMatch[1], '0'.repeat(64)) } : f)) };
  withFiles(mutatedDigest, (dir) => {
    const r = runPython(py!, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py', '-k', 'test_contract_statements_locked'], { cwd: dir });
    assert.equal(r.ok, false, 'mutated # CONTRACT_SHA256 must fail lock test');
  });

  // 3. Tampering with SPEC.md's recorded digest causes pytest to fail.
  const mutatedSpec = { ...h, files: h.files.map((f) => (f.name === 'SPEC.md' ? { ...f, content: f.content.replace(digestMatch[1].slice(0, 16), '0'.repeat(16)) } : f)) };
  withFiles(mutatedSpec, (dir) => {
    const r = runPython(py!, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py', '-k', 'test_contract_statements_locked'], { cwd: dir });
    assert.equal(r.ok, false, 'mutated SPEC.md digest must fail lock test');
  });

  // 4. Tampering with PARAMS causes pytest lock test to fail.
  const mutatedParams = { ...h, files: h.files.map((f) => (f.name === 'test_model.py' ? { ...f, content: f.content.replace('"dedupe_webhooks": True,', '"dedupe_webhooks": False,') } : f)) };
  assert.notEqual(mutatedParams.files[2].content, testFile.content);
  withFiles(mutatedParams, (dir) => {
    const r = runPython(py!, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py', '-k', 'test_contract_statements_locked'], { cwd: dir });
    assert.equal(r.ok, false, 'mutated PARAMS must fail lock test');
    assert.match(r.stdout, /locked param dedupe_webhooks was modified/);
  });

  // 5. Tampering with an action guard causes pytest lock test to fail.
  const mutatedGuard = { ...h, files: h.files.map((f) => (f.name === 'test_model.py' ? { ...f, content: f.content.replace(/def guard_pay\(s, P, A\):\n {4}return .+/, 'def guard_pay(s, P, A):\n    return False') } : f)) };
  assert.notEqual(mutatedGuard.files[2].content, testFile.content);
  withFiles(mutatedGuard, (dir) => {
    const r = runPython(py!, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py', '-k', 'test_contract_statements_locked'], { cwd: dir });
    assert.equal(r.ok, false, 'mutated action guard must fail lock test');
    assert.match(r.stdout, /locked action guard pay was modified/);
  });

  // 6. Tampering with action effects causes pytest lock test to fail.
  const mutatedEffects = { ...h, files: h.files.map((f) => (f.name === 'test_model.py' ? { ...f, content: f.content.replace(/def effects_pay\(s, P, A\):\n {4}return \{[\s\S]*?\n {4}\}/, 'def effects_pay(s, P, A):\n    return {\n    }') } : f)) };
  assert.notEqual(mutatedEffects.files[2].content, testFile.content);
  withFiles(mutatedEffects, (dir) => {
    const r = runPython(py!, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py', '-k', 'test_contract_statements_locked'], { cwd: dir });
    assert.equal(r.ok, false, 'mutated action effects must fail lock test');
    assert.match(r.stdout, /locked action effects pay was modified/);
  });

  // 7. Appending ANYTHING (even a trailing comment or monkey-patch) to test_model.py fails full-file lock!
  const appendedTail = { ...h, files: h.files.map((f) => (f.name === 'test_model.py' ? { ...f, content: `${f.content}\n# sneaky tail\n` } : f)) };
  withFiles(appendedTail, (dir) => {
    const r = runPython(py!, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py', '-k', 'test_contract_statements_locked'], { cwd: dir });
    assert.equal(r.ok, false, 'any trailing edit to test_model.py must fail full-file lock');
    assert.match(r.stdout, /locked test_model\.py file was modified/);
  });
});

test('exact rational arithmetic agrees across JS, Python, and Z3 for 0.1+0.2!=0.3 and (x/49)*49==x', { skip: SKIP_Z3 || SKIP_HYP }, () => {
  const ir = fixture({
    id: 'rational_parity', title: 'Exact rational parity', depth: 8,
    sourceClauses: [{ id: 'c1', text: 'Counter advances up to 5.' }],
    unsupportedClauses: [],
    vars: [{ name: 'x', type: 'int', init: 1, min: 0, max: 5, label: 'X' }],
    params: [],
    assumptions: [],
    actions: [{ id: 'inc', label: 'Increment', clauseId: 'c1', guardExpr: 'x < 5', effects: [{ var: 'x', expr: 'x + 1' }] }],
    invariants: [
      { id: 'tenth_false', name: '0.1 + 0.2 != 0.3 is false', kind: 'state', english: 'Must fail at step 0 under exact rationals.', clauseId: 'c1', expr: '0.1 + 0.2 != 0.3' },
      { id: 'roundtrip_49', name: '(x / 49) * 49 == x', kind: 'state', english: 'Must hold for every x under exact rationals.', clauseId: 'c1', expr: '(x / 49) * 49 == x' },
    ],
  });
  const jsRes = checked(ir);
  assert.deepEqual(Object.fromEntries(jsRes.invariants.map((v) => [v.id, v.status])), {
    tenth_false: 'broken',
    roundtrip_49: 'proven',
  });
  assert.equal(present(jsRes.invariants[0].counterexample).violatedAt, 0, '0.1 + 0.2 != 0.3 breaks at step 0 in JS');

  const h = generateHandoff(ir);
  withFiles(h, (dir) => {
    for (const flag of ['--symbolic', '--explicit']) {
      const zr = runPython(py!, ['model_z3.py', flag], { cwd: dir });
      assert.equal(zr.ok, true, `Z3 ${flag}: ${zr.stdout}${zr.stderr}`);
      const out = JSON.parse(present(/^RESULT (.*)$/m.exec(zr.stdout))[1]);
      assert.equal(out.agrees, true);
      assert.deepEqual(out.verdicts, { tenth_false: 'broken', roundtrip_49: 'proven' });
      assert.match(zr.stdout, /VIOLATED tenth_false after 0 step\(s\)/);
    }
    const pr = runPython(py!, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py'], { cwd: dir });
    assert.equal(pr.ok, true, pr.stdout + pr.stderr);
  });
});

test('ContractMachine fails pytest when a SystemUnderTest adapter suppresses a required action', { skip: SKIP_HYP }, () => {
  const p = getPreset('payments');
  const h = generateHandoff(p, fixedOverrides(p));
  const adapterFile = present(h.files.find((f) => f.name === 'sut_adapter.py'));
  adapterFile.content = [
    'from test_model import ReferenceModel',
    '',
    'class SuppressingAdapter:',
    '    def __init__(self, world=None):',
    '        self._ref = ReferenceModel(world)',
    '    @property',
    '    def state(self):',
    '        return self._ref.state',
    '    def enabled(self, action_id):',
    '        if action_id == "pay":',
    '            return False',
    '        return self._ref.enabled(action_id)',
    '    def step(self, action_id):',
    '        self._ref.step(action_id)',
    '    def is_terminal(self):',
    '        return self._ref.is_terminal()',
    '',
    'SystemUnderTest = SuppressingAdapter',
    '',
  ].join('\n');
  withFiles(h, (dir) => {
    const r = runPython(py!, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py', '-k', 'TestContract'], { cwd: dir });
    assert.equal(r.ok, false, 'adapter suppressing a required action must fail pytest');
    assert.match(r.stdout, /SUT enabled\('pay'\) disagreed with ReferenceModel/);
  });
});

test('SPEC.md qualifies HARDENED and lists omittedSentences whenever rules are excluded', () => {
  const clean = fixture({
    id: 'clean_spec', title: 'Clean counter', depth: 4,
    sourceClauses: [{ id: 'c1', text: 'Counter counts to 2.' }],
    unsupportedClauses: [],
    vars: [{ name: 'n', type: 'int', init: 0, min: 0, max: 3, label: 'N' }],
    params: [], assumptions: [],
    actions: [{ id: 'inc', label: 'Inc', clauseId: 'c1', guardExpr: 'n < 2', effects: [{ var: 'n', expr: 'n + 1' }] }],
    invariants: [{ id: 'ok', name: 'Under 3', kind: 'state', english: 'n <= 2', clauseId: 'c1', expr: 'n <= 2' }],
  });
  const fullyHardened = generateHandoff(clean).files[0].content;
  assert.match(fullyHardened, /\*\*Status: HARDENED\.\*\*/);
  assert.match(fullyHardened, /None\. Every invariant is proven and every assumption is resolved\./);

  const withOmitted = generateHandoff(clean, {
    omittedSentences: ['Manual supervisor sign-off is required after hours.'],
  }).files[0].content;
  assert.match(withOmitted, /\*\*Status: HARDENED \(modeled rules only — 1 excluded rule requires separate verification\)\.\*\*/);
  assert.doesNotMatch(withOmitted, /None\. Every invariant is proven and every assumption is resolved\./);
  assert.match(withOmitted, /Manual supervisor sign-off is required after hours\./);
  assert.match(withOmitted, /## 3\. Rules not formalized[\s\S]*\*\*\[omitted\]\*\*/);
});

test('Z3 and pytest agree honestly on range-clipped, Astra near-integer, and Fable halving probes (never false proven or HARDENED)', { skip: SKIP_Z3 || SKIP_HYP }, () => {
  // 1. Out-of-range integer clipping: JS and Z3 both return bounded, with zero "proved outright" claim.
  const clippedRange = fixture({
    id: 'range_clipped_parity', title: 'Range clipped counter', depth: 8,
    sourceClauses: [{ id: 'c1', text: 'Counter increments while under 5, but var max is 2.' }],
    unsupportedClauses: [],
    vars: [{ name: 'n', type: 'int', init: 0, min: 0, max: 2, label: 'N' }],
    params: [], assumptions: [],
    actions: [{ id: 'inc', label: 'Inc', clauseId: 'c1', guardExpr: 'n < 5', effects: [{ var: 'n', expr: 'n + 1' }] }],
    invariants: [{ id: 'under_cap', name: 'Under cap', kind: 'state', english: 'n <= 2', clauseId: 'c1', expr: 'n <= 2' }],
  });
  const hRange = generateHandoff(clippedRange);
  assert.equal(hRange.hardened, false);
  assert.match(hRange.files[0].content, /\*\*Status: NOT HARDENED\.\*\*/);
  assert.match(hRange.files[1].content, /^RANGE_CLIPPED_WORLDS = \[\(\)\]$/m);
  withFiles(hRange, (dir) => {
    for (const flag of ['--symbolic', '--explicit']) {
      const zr = runPython(py!, ['model_z3.py', flag], { cwd: dir });
      assert.equal(zr.status, 0, `range-clipped Z3 ${flag}: ${zr.stdout}${zr.stderr}`);
      const out = JSON.parse(present(/^RESULT (.*)$/m.exec(zr.stdout))[1]);
      assert.equal(out.agrees, true);
      assert.deepEqual(out.verdicts, { under_cap: 'bounded' });
      assert.equal(out.range_clipped_worlds, 1);
      assert.deepEqual(out.stronger_than_recorded, []);
      assert.doesNotMatch(zr.stdout, /proved .* outright/);
    }
    const pr = runPython(py!, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py'], { cwd: dir });
    assert.equal(pr.ok, true, pr.stdout + pr.stderr);
  });

  // 2. Astra's probe: 1 + 1 / (1000000000 * 1000000000) must NOT round to 1; clipped state is not a genuine terminal, so both invariants are bounded (never proven or HARDENED).
  const astra = fixture({
    id: 'astra_z3_parity', title: 'Astra integrality parity', depth: 4,
    sourceClauses: [{ id: 'c1', text: 'Step sets n to 1 + 1/1e18.' }],
    unsupportedClauses: [],
    vars: [{ name: 'n', type: 'int', init: 0, min: 0, max: 2, label: 'N' }],
    params: [], assumptions: [],
    actions: [{ id: 'step', label: 'Step', clauseId: 'c1', guardExpr: 'n == 0', effects: [{ var: 'n', expr: '1 + 1 / (1000000000 * 1000000000)' }] }],
    invariants: [
      { id: 'reaches_one', name: 'Reaches 1', kind: 'terminal', english: 'n == 1 at terminal', clauseId: 'c1', expr: 'n == 1' },
      { id: 'stays_zero', name: 'Stays 0', kind: 'state', english: 'n == 0', clauseId: 'c1', expr: 'n == 0' },
    ],
  });
  const hAstra = generateHandoff(astra);
  assert.equal(hAstra.hardened, false);
  assert.match(hAstra.files[0].content, /\*\*Status: NOT HARDENED\.\*\*/);
  withFiles(hAstra, (dir) => {
    for (const flag of ['--symbolic', '--explicit']) {
      const zr = runPython(py!, ['model_z3.py', flag], { cwd: dir });
      assert.equal(zr.status, 0, `Astra Z3 ${flag}: ${zr.stdout}${zr.stderr}`);
      const out = JSON.parse(present(/^RESULT (.*)$/m.exec(zr.stdout))[1]);
      assert.equal(out.agrees, true);
      assert.deepEqual(out.verdicts, { reaches_one: 'bounded', stays_zero: 'bounded' });
      assert.equal(out.range_clipped_worlds, 1);
      assert.deepEqual(out.stronger_than_recorded, []);
      assert.doesNotMatch(zr.stdout, /proved .* outright/);
    }
    const pr = runPython(py!, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py'], { cwd: dir });
    assert.equal(pr.ok, true, pr.stdout + pr.stderr);
  });

  // 3. Fable's probe: bal := bal / 2 from 12 clips at 3/2; n <= 2 is bounded (never proven or HARDENED).
  const fable = fixture({
    id: 'fable_z3_parity', title: 'Fable halving parity', depth: 10,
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
  const hFable = generateHandoff(fable);
  assert.equal(hFable.hardened, false);
  assert.match(hFable.files[0].content, /\*\*Status: NOT HARDENED\.\*\*/);
  withFiles(hFable, (dir) => {
    for (const flag of ['--symbolic', '--explicit']) {
      const zr = runPython(py!, ['model_z3.py', flag], { cwd: dir });
      assert.equal(zr.status, 0, `Fable Z3 ${flag}: ${zr.stdout}${zr.stderr}`);
      const out = JSON.parse(present(/^RESULT (.*)$/m.exec(zr.stdout))[1]);
      assert.equal(out.agrees, true);
      assert.deepEqual(out.verdicts, { at_most_two: 'bounded' });
      assert.equal(out.range_clipped_worlds, 1);
      assert.deepEqual(out.stronger_than_recorded, []);
      assert.doesNotMatch(zr.stdout, /proved .* outright/);
    }
    const pr = runPython(py!, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py'], { cwd: dir });
    assert.equal(pr.ok, true, pr.stdout + pr.stderr);
  });
});

test('enum domain clipping parity across JS, Z3 (--symbolic and --explicit), and pytest', { skip: SKIP_Z3 || SKIP_HYP }, () => {
  const ir = fixture({
    id: 'enum_clip_parity', title: 'Enum clip parity', depth: 4,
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
  const h = generateHandoff(ir);
  assert.equal(h.hardened, false);
  assert.match(h.files[0].content, /\*\*Status: NOT HARDENED\.\*\*/);
  assert.match(h.files[1].content, /^RANGE_CLIPPED_WORLDS = \[\(\)\]$/m);
  withFiles(h, (dir) => {
    for (const flag of ['--symbolic', '--explicit']) {
      const zr = runPython(py!, ['model_z3.py', flag], { cwd: dir });
      assert.equal(zr.status, 0, `enum clip Z3 ${flag}: ${zr.stdout}${zr.stderr}`);
      const out = JSON.parse(present(/^RESULT (.*)$/m.exec(zr.stdout))[1]);
      assert.equal(out.agrees, true);
      assert.deepEqual(out.verdicts, { left_red: 'bounded' });
      assert.equal(out.range_clipped_worlds, 1);
    }
    const pr = runPython(py!, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py'], { cwd: dir });
    assert.equal(pr.ok, true, pr.stdout + pr.stderr);
  });
});

test('exact large integer literals (9007199254740993 - 9007199254740992 == 1) agree across JS, Python, and Z3', { skip: SKIP_Z3 || SKIP_HYP }, () => {
  const ir = fixture({
    id: 'large_int_parity', title: 'Large integer literal parity', depth: 4,
    sourceClauses: [{ id: 'c1', text: 'Exact 53-bit+ integer arithmetic.' }],
    unsupportedClauses: [],
    vars: [{ name: 'x', type: 'int', init: 0, min: 0, max: 2, label: 'X' }],
    params: [], assumptions: [],
    actions: [{ id: 'inc', label: 'Inc', clauseId: 'c1', guardExpr: 'x < 2', effects: [{ var: 'x', expr: 'x + (9007199254740993 - 9007199254740992)' }] }],
    invariants: [
      { id: 'exact_diff_one', name: 'Diff is 1', kind: 'state', english: '9007199254740993 - 9007199254740992 == 1', clauseId: 'c1', expr: '9007199254740993 - 9007199254740992 == 1' },
      { id: 'exact_diff_zero_false', name: 'Diff is not 0', kind: 'state', english: '9007199254740993 - 9007199254740992 == 0', clauseId: 'c1', expr: '9007199254740993 - 9007199254740992 == 0' },
    ],
  });
  assert.equal(toPython('9007199254740993 - 9007199254740992 == 1', ir), '(9007199254740993 - 9007199254740992) == 1');
  assert.equal(toZ3('9007199254740993 - 9007199254740992 == 1', ir).code, '_eq(9007199254740993 - 9007199254740992, 1)');
  const jsRes = checked(ir);
  assert.deepEqual(Object.fromEntries(jsRes.invariants.map((v) => [v.id, v.status])), {
    exact_diff_one: 'proven',
    exact_diff_zero_false: 'broken',
  });
  assert.equal(jsRes.statesExplored, 3, 'x advances 0 -> 1 -> 2 using exact difference 1');
  const h = generateHandoff(ir);
  withFiles(h, (dir) => {
    for (const flag of ['--symbolic', '--explicit']) {
      const zr = runPython(py!, ['model_z3.py', flag], { cwd: dir });
      assert.equal(zr.status, 0, `large int Z3 ${flag}: ${zr.stdout}${zr.stderr}`);
      const out = JSON.parse(present(/^RESULT (.*)$/m.exec(zr.stdout))[1]);
      assert.equal(out.agrees, true);
      assert.deepEqual(out.verdicts, { exact_diff_one: 'proven', exact_diff_zero_false: 'broken' });
    }
    const pr = runPython(py!, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py'], { cwd: dir });
    assert.equal(pr.ok, true, pr.stdout + pr.stderr);
  });
});

test('Z3 invariant predicate and definedness helper names never collide (def_safe vs safe)', { skip: SKIP_Z3 || SKIP_HYP }, () => {
  const ir = fixture({
    id: 'def_name_collision', title: 'Disjoint Z3 invariant helper names', depth: 4,
    sourceClauses: [{ id: 'c1', text: 'Two invariants named def_safe and safe.' }],
    unsupportedClauses: [],
    vars: [{ name: 'n', type: 'int', init: 0, min: 0, max: 2, label: 'N' }],
    params: [], assumptions: [],
    actions: [{ id: 'inc', label: 'Inc', clauseId: 'c1', guardExpr: 'n < 2', effects: [{ var: 'n', expr: 'n + 1' }] }],
    invariants: [
      { id: 'def_safe', name: 'Def safe', kind: 'state', english: 'Always false', clauseId: 'c1', expr: 'false' },
      { id: 'safe', name: 'Safe', kind: 'state', english: 'Short-circuit true', clauseId: 'c1', expr: 'true || 1 / 0 == 0' },
    ],
  });
  const h = generateHandoff(ir);
  const z3 = h.files[1].content;
  assert.ok(z3.includes('def inv_pred_def_safe(s):'));
  assert.ok(z3.includes('def inv_pred_safe(s):'));
  assert.ok(z3.includes('def inv_def_safe(s):'));
  withFiles(h, (dir) => {
    for (const flag of ['--symbolic', '--explicit']) {
      const zr = runPython(py!, ['model_z3.py', flag], { cwd: dir });
      assert.equal(zr.status, 0, `collision Z3 ${flag}: ${zr.stdout}${zr.stderr}`);
      const out = JSON.parse(present(/^RESULT (.*)$/m.exec(zr.stdout))[1]);
      assert.equal(out.agrees, true);
      assert.deepEqual(out.verdicts, { def_safe: 'broken', safe: 'proven' });
    }
    const pr = runPython(py!, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py'], { cwd: dir });
    assert.equal(pr.ok, true, pr.stdout + pr.stderr);
  });
});

test('state-capped JS search preserves unknown closure in Z3 symbolic mode and always exits 1 on mismatch', { skip: SKIP_Z3 }, () => {
  const ir = fixture({
    id: 'capped_branching', title: 'Capped 4-way branching tree', depth: 4,
    sourceClauses: [{ id: 'c1', text: 'Four branches multiply x by 4 plus k.' }],
    unsupportedClauses: [],
    vars: [{ name: 'x', type: 'int', init: 0, min: 0, max: 1000, label: 'X' }],
    params: [], assumptions: [],
    actions: [1, 2, 3, 4].map((k) => ({
      id: `step_${k}`, label: `Step ${k}`, clauseId: 'c1', guardExpr: 'x < 100', effects: [{ var: 'x', expr: `4 * x + ${k}` }],
    })),
    invariants: [{ id: 'lt_400', name: 'Under 400', kind: 'state', english: 'x < 400', clauseId: 'c1', expr: 'x < 400' }],
  });
  const h = generateHandoff(ir, { maxStates: 100 });
  assert.equal(h.result.truncated, true);
  assert.equal(h.result.verdict, 'incomplete');
  assert.equal(h.hardened, false);
  assert.match(h.files[1].content, /^TRUNCATED_WORLDS = \[\(\)\]$/m);

  withFiles(h, (dir) => {
    // Symbolic mode must NEVER print PROVEN when closure is unknown due to maxStates truncation.
    const sym = runPython(py!, ['model_z3.py', '--symbolic'], { cwd: dir });
    assert.equal(sym.status, 0, sym.stdout + sym.stderr);
    const symOut = JSON.parse(present(/^RESULT (.*)$/m.exec(sym.stdout))[1]);
    assert.equal(symOut.agrees, true);
    assert.equal(symOut.verdicts.lt_400, 'bounded', 'symbolic BMC must report bounded, never proven');
    assert.doesNotMatch(sym.stdout, /^PROVEN\s+lt_400/m);

    // Explicit mode reproduces the exact 100-state truncation and reports incomplete.
    const exp = runPython(py!, ['model_z3.py', '--explicit'], { cwd: dir });
    assert.equal(exp.status, 0, exp.stdout + exp.stderr);
    const expOut = JSON.parse(present(/^RESULT (.*)$/m.exec(exp.stdout))[1]);
    assert.equal(expOut.agrees, true);
    assert.equal(expOut.verdicts.lt_400, 'incomplete');
    assert.equal(expOut.truncated, true);
  });

  // Whenever agrees is False, model_z3.py must ALWAYS exit 1 — even when EXPECTED_IS_COMPLETE is False.
  const mismatch = generateHandoff(ir, { maxStates: 100 });
  mismatch.files[1].content = mismatch.files[1].content.replace('"lt_400": "incomplete"', '"lt_400": "proven"');
  withFiles(mismatch, (dir) => {
    for (const flag of ['--symbolic', '--explicit']) {
      const zr = runPython(py!, ['model_z3.py', flag], { cwd: dir });
      assert.equal(zr.status, 1, `mismatch with EXPECTED_IS_COMPLETE=False must exit 1 (${flag})`);
      const out = JSON.parse(present(/^RESULT (.*)$/m.exec(zr.stdout))[1]);
      assert.equal(out.agrees, false);
      assert.match(zr.stdout, /MISMATCH/);
    }
  });
});

test('ContractMachine fails pytest when a no-op SUT adapter ignores action effects', { skip: SKIP_HYP }, () => {
  const p = getPreset('payments');
  const h = generateHandoff(p, fixedOverrides(p));
  const adapterFile = present(h.files.find((f) => f.name === 'sut_adapter.py'));
  adapterFile.content = [
    'from test_model import ReferenceModel',
    '',
    'class NoopAdapter:',
    '    def __init__(self, world=None):',
    '        self._ref = ReferenceModel(world)',
    '    @property',
    '    def state(self):',
    '        return self._ref.state',
    '    def enabled(self, action_id):',
    '        return self._ref.enabled(action_id)',
    '    def step(self, action_id):',
    '        pass  # bug: ignores effects',
    '    def is_terminal(self):',
    '        return self._ref.is_terminal()',
    '',
    'SystemUnderTest = NoopAdapter',
    '',
  ].join('\n');
  withFiles(h, (dir) => {
    const r = runPython(py!, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py', '-k', 'TestContract'], { cwd: dir });
    assert.equal(r.ok, false, 'no-op SUT adapter must fail pytest post-state conformance');
    assert.match(r.stdout, /SUT state after .* disagreed with ReferenceModel/);
  });
});

test('pytest lock catches harness mutations (max_examples, is_terminal, KNOWN_VIOLATIONS, INIT, DOMAIN, moved invariant) and allows literal \\x41', { skip: SKIP_HYP }, () => {
  const p = getPreset('payments');
  p.sourceClauses[0].text = 'Keep literal \\x41 intact in locked contract.';
  const h = generateHandoff(p, fixedOverrides(p));
  const testFile = present(h.files.find((f) => f.name === 'test_model.py'));

  // Literal \x41 passes pytest lock test cleanly.
  withFiles(h, (dir) => {
    const r = runPython(py!, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py', '-k', 'test_contract_statements_locked'], { cwd: dir });
    assert.equal(r.ok, true, r.stdout + r.stderr);
  });

  const mutations: [string, string][] = [
    ['max_examples', testFile.content.replace('max_examples=120,', 'max_examples=1,')],
    ['ReferenceModel.is_terminal', testFile.content.replace('return is_genuine_terminal(self.state, self.A)', 'return False')],
    ['KNOWN_VIOLATIONS', testFile.content.replace('"card_never_negative": set(),', '"card_never_negative": {()},')],
    ['INIT', testFile.content.replace('"card_net": 0,', '"card_net": 1,')],
    ['DOMAIN', testFile.content.replace('("int", -1000, 400)', '("int", 0, 400)')],
    ['moved invariant', testFile.content
      .replace('"card_never_negative": inv_card_never_negative, ', '')
      .replace('TERMINAL_INVARIANTS = {', 'TERMINAL_INVARIANTS = {"card_never_negative": inv_card_never_negative, ')],
  ];
  for (const [label, mutated] of mutations) {
    assert.notEqual(mutated, testFile.content, `mutation ${label} must modify test_model.py`);
    const altered = { ...h, files: h.files.map((f) => (f.name === 'test_model.py' ? { ...f, content: mutated } : f)) };
    withFiles(altered, (dir) => {
      const r = runPython(py!, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py', '-k', 'test_contract_statements_locked'], { cwd: dir });
      assert.equal(r.ok, false, `mutation "${label}" must fail test_contract_statements_locked`);
    });
  }
});

interface PyReplayOutput {
  states: Record<string, number | boolean | string>[];
  firstFailure: { stepIndex: number; invariantId: string } | null;
}

function assertWitnessReplayParity(jsTrace: Trace, pyReplay: PyReplayOutput, label: string) {
  assert.equal(
    pyReplay.states.length,
    jsTrace.steps.length,
    `${label}: step count mismatch (Python ${pyReplay.states.length} vs JS ${jsTrace.steps.length})`,
  );
  for (let i = 0; i < jsTrace.steps.length; i++) {
    assert.deepEqual(
      pyReplay.states[i],
      { ...jsTrace.steps[i].state },
      `${label}: state dictionary mismatch at step ${i}`,
    );
  }
  assert.ok(pyReplay.firstFailure, `${label}: Python ReferenceModel reported no failing invariant`);
  assert.equal(
    pyReplay.firstFailure.invariantId,
    jsTrace.invariantId,
    `${label}: first failing invariant id mismatch`,
  );
  assert.equal(
    pyReplay.firstFailure.stepIndex,
    jsTrace.violatedAt,
    `${label}: failing step index mismatch`,
  );
}

test('cross-backend step-by-step witness replay parity matches JS and Python ReferenceModel on lease-broken and split-tax-rounding-broken', { skip: SKIP_HYP }, () => {
  const replayScript = [
    'import json, sys',
    'import test_model as tm',
    'payload = json.loads(sys.argv[1])',
    'model = tm.ReferenceModel(payload["world"])',
    'states = [dict(model.state)]',
    'first_failure = None',
    'def check_state_invs(step_idx):',
    '    global first_failure',
    '    if first_failure is not None: return',
    '    for iid, fn in tm.STATE_INVARIANTS.items():',
    '        if not tm._holds(fn, model.state, tm.PARAMS, model.A):',
    '            first_failure = {"stepIndex": step_idx, "invariantId": iid}',
    '            return',
    '    if model.is_terminal():',
    '        for iid, fn in tm.TERMINAL_INVARIANTS.items():',
    '            if not tm._holds(fn, model.state, tm.PARAMS, model.A):',
    '                first_failure = {"stepIndex": step_idx, "invariantId": iid}',
    '                return',
    'check_state_invs(0)',
    'for idx, action_id in enumerate(payload["actions"], start=1):',
    '    prev = dict(model.state)',
    '    assert model.enabled(action_id), f"action {action_id} disabled at step {idx}"',
    '    model.step(action_id)',
    '    states.append(dict(model.state))',
    '    if first_failure is None:',
    '        for iid, fn in tm.STEP_INVARIANTS.items():',
    '            if not tm._holds(fn, prev, model.state, action_id, tm.PARAMS, model.A):',
    '                first_failure = {"stepIndex": idx, "invariantId": iid}',
    '                break',
    '    check_state_invs(idx)',
    'print(json.dumps({"states": states, "firstFailure": first_failure}, sort_keys=True))',
  ].join('\n');

  const cases: { id: string; invId: string; expectedKind: 'step' | 'state' }[] = [
    { id: 'lease-broken', invId: 'no_stale_commit', expectedKind: 'step' },
    { id: 'split-tax-rounding-broken', invId: 'tax_drift_bounded', expectedKind: 'state' },
  ];

  for (const { id, invId, expectedKind } of cases) {
    const ir = present(getStressCase(id)).ir;
    const jsRes = checked(ir);
    const invVerdict = present(jsRes.invariants.find((v) => v.id === invId));
    assert.equal(invVerdict.kind, expectedKind);
    const jsTrace = present(invVerdict.violation);
    const actions = jsTrace.steps.slice(1).map((s) => present(s.actionId));
    assert.ok(actions.length >= 5, `${id}: expected multi-step witness`);

    const h = generateHandoff(ir);
    withFiles(h, (dir) => {
      const r = runPython(py!, ['-c', replayScript, JSON.stringify({ world: jsTrace.assign, actions })], { cwd: dir });
      assert.equal(r.ok, true, `${id}: ${r.stdout + r.stderr}`);
      const pyReplay = JSON.parse(r.stdout.trim()) as PyReplayOutput;

      // Positive assertion: exact full state dict equality after EVERY step + exact failing inv & step index.
      assertWitnessReplayParity(jsTrace, pyReplay, id);

      // Negative assertion: mutating one expected intermediate state value MUST cause the comparator to fail.
      const mutatedTrace: Trace = structuredClone(jsTrace);
      const midStep = mutatedTrace.steps[Math.floor(mutatedTrace.steps.length / 2)];
      const firstKey = Object.keys(midStep.state)[0];
      const origVal = midStep.state[firstKey];
      midStep.state[firstKey] = typeof origVal === 'number' ? origVal + 999 : typeof origVal === 'boolean' ? !origVal : `${origVal}_tampered`;
      assert.throws(
        () => assertWitnessReplayParity(mutatedTrace, pyReplay, `${id}-mutated`),
        /state dictionary mismatch/,
        `${id}: mutating an intermediate state value must trip the replay parity comparator`,
      );
    });
  }
});

test('Z3 never emits proven or PROVEN (k-inductive) when ASSUMPTIONS_TRUNCATED is true (7-assumption probe)', { skip: SKIP_Z3 }, () => {
  // Codex P1-1 repro: 7 open assumptions a0..a6 (all lean: true); a0..a5 are referenced twice so a6 is dropped
  // and held at lean=true, while a6='no' breaks the invariant.
  const ir = fixture({
    id: 'seven_assump_z3', title: 'Seven assumptions truncation probe', depth: 3,
    sourceClauses: [{ id: 'c1', text: 'Seven open assumptions guard transitions; a6=no breaks safety.' }],
    unsupportedClauses: [],
    vars: [
      { name: 'bad', type: 'bool', init: false, label: 'Bad' },
      { name: 'tick', type: 'int', init: 0, min: 0, max: 2, label: 'Tick' },
    ],
    params: [],
    assumptions: Array.from({ length: 7 }, (_, i) => ({
      id: `a${i}`, clauseId: 'c1', label: `A${i}`, question: `Allow A${i}?`,
      yesLabel: 'yes', noLabel: 'no', defaultState: 'unknown', lean: true,
    })),
    actions: [
      {
        id: 'step', label: 'Step', clauseId: 'c1',
        guardExpr: 'tick < 1 && (a0 || !a0) && (a1 || !a1) && (a2 || !a2) && (a3 || !a3) && (a4 || !a4) && (a5 || !a5)',
        effects: [{ var: 'tick', expr: 'tick + 1' }],
      },
      {
        id: 'boom', label: 'Boom when a6 is no', clauseId: 'c1',
        guardExpr: '!a6 && !bad',
        effects: [{ var: 'bad', expr: 'true' }],
      },
    ],
    invariants: [
      { id: 'safe', name: 'Safe', kind: 'state', english: 'Never bad', clauseId: 'c1', expr: '!bad' },
    ],
  });

  const jsRes = checked(ir);
  assert.equal(jsRes.assumptionsTruncated, true);
  assert.equal(jsRes.verdict, 'incomplete');
  assert.equal(jsRes.invariants[0].status, 'incomplete');

  const h = generateHandoff(ir);
  assert.equal(h.hardened, false);
  assert.match(h.files[1].content, /^ASSUMPTIONS_TRUNCATED = True$/m);
  withFiles(h, (dir) => {
    for (const flag of ['--inductive', '--symbolic', '--explicit']) {
      const zr = runPython(py!, ['model_z3.py', flag], { cwd: dir });
      assert.equal(zr.status, 0, `7-assumption Z3 ${flag}: ${zr.stdout}${zr.stderr}`);
      const out = JSON.parse(present(/^RESULT (.*)$/m.exec(zr.stdout))[1]);
      assert.equal(out.agrees, true);
      assert.equal(out.assumptions_truncated, true);
      assert.equal(out.verdicts.safe, 'incomplete', `${flag} must report incomplete, never proven`);
      assert.deepEqual(out.inductive, {}, `${flag} must not claim aggregate inductive proof under assumption truncation`);
      assert.doesNotMatch(zr.stdout, /PROVEN/i, `${flag} stdout must never print PROVEN when assumptions are truncated`);
    }
  });
});

test('pytest lock authenticates SPEC.md prose (catches "must not exceed" -> "may exceed") while still passing standalone', { skip: SKIP_HYP }, () => {
  const ir = fixture({
    id: 'spec_prose_lock', title: 'Spec prose lock', depth: 4,
    sourceClauses: [{ id: 'c1', text: 'The counter must not exceed {cap}.' }],
    unsupportedClauses: [],
    vars: [{ name: 'n', type: 'int', init: 0, min: 0, max: 3, label: 'Count', clauseId: 'c1' }],
    params: [{ name: 'cap', label: 'Cap', type: 'int', value: 2, min: 1, max: 3, step: 1, clauseId: 'c1' }],
    assumptions: [],
    actions: [{ id: 'inc', label: 'Increment', clauseId: 'c1', guardExpr: 'n < cap', effects: [{ var: 'n', expr: 'n + 1' }] }],
    invariants: [{ id: 'within_cap', name: 'Within cap', kind: 'state', english: 'Counter must not exceed cap.', clauseId: 'c1', expr: 'n <= cap' }],
  });
  const h = generateHandoff(ir);
  const specFile = present(h.files.find((f) => f.name === 'SPEC.md'));
  assert.ok(specFile.content.includes('must not exceed'));

  // 1. Intact bundle passes pytest lock test.
  withFiles(h, (dir) => {
    const r = runPython(py!, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py', '-k', 'test_contract_statements_locked'], { cwd: dir });
    assert.equal(r.ok, true, r.stdout + r.stderr);
  });

  // 2. Standalone test_model.py (without SPEC.md in the folder) still passes pytest lock test cleanly.
  const standalone = { ...h, files: h.files.filter((f) => f.name !== 'SPEC.md') };
  withFiles(standalone, (dir) => {
    const r = runPython(py!, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py', '-k', 'test_contract_statements_locked'], { cwd: dir });
    assert.equal(r.ok, true, r.stdout + r.stderr);
  });

  // 3. Mutating prose in SPEC.md ("must not exceed" -> "may exceed") while keeping Contract digest intact MUST fail pytest!
  const editedMd = specFile.content.replace('must not exceed', 'may exceed');
  assert.notEqual(editedMd, specFile.content);
  const mutated = { ...h, files: h.files.map((f) => (f.name === 'SPEC.md' ? { ...f, content: editedMd } : f)) };
  withFiles(mutated, (dir) => {
    const r = runPython(py!, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py', '-k', 'test_contract_statements_locked'], { cwd: dir });
    assert.equal(r.ok, false, 'mutated SPEC.md prose must fail test_contract_statements_locked');
    assert.match(r.stdout, /SPEC\.md content was modified/);
  });
});

test('Neon #4 repro: Python apply_action evaluates and _fit()s effects sequentially so domain clip precedes later divide-by-zero', { skip: SKIP_Z3 || SKIP_HYP }, () => {
  const ir = fixture({
    id: 'seq_fit_parity', title: 'Sequential effect _fit parity', depth: 4,
    sourceClauses: [{ id: 'c1', text: 'First effect clips x out of range before second effect divides by zero.' }],
    unsupportedClauses: [],
    vars: [
      { name: 'x', type: 'int', init: 0, min: 0, max: 2, label: 'X', clauseId: 'c1' },
      { name: 'y', type: 'int', init: 0, min: 0, max: 2, label: 'Y', clauseId: 'c1' },
    ],
    params: [],
    assumptions: [],
    actions: [
      { id: 'inc', label: 'Inc', clauseId: 'c1', guardExpr: 'x < 1', effects: [{ var: 'x', expr: 'x + 1' }] },
      {
        id: 'clip_then_div0', label: 'Clip then div0', clauseId: 'c1', guardExpr: 'x == 1',
        effects: [
          { var: 'x', expr: '999' },
          { var: 'y', expr: '1 / (1 - x)' },
        ],
      },
    ],
    invariants: [{ id: 'ok', name: 'Ok', kind: 'state', english: 'x <= 2', clauseId: 'c1', expr: 'x <= 2' }],
  });

  // JS replay blocks with reason 'domain' (NOT 'error') and verify reports rangeClipped with 0 eval errors.
  const jsReplay = replay(ir, {}, {}, ['inc', 'clip_then_div0']);
  assert.equal(jsReplay.blockedAt, 2);
  assert.equal(jsReplay.blockedKind, 'domain');
  const jsRes = checked(ir);
  assert.equal(jsRes.rangeClipped, true);
  assert.equal(jsRes.hasEvalErrors, false);
  assert.equal(jsRes.verdict, 'bounded');

  const h = generateHandoff(ir);
  withFiles(h, (dir) => {
    // Z3 agrees: range_clipped_worlds == 1 and tainted_worlds == 0.
    for (const flag of ['--symbolic', '--explicit']) {
      const zr = runPython(py!, ['model_z3.py', flag], { cwd: dir });
      assert.equal(zr.status, 0, `Z3 ${flag}: ${zr.stdout}${zr.stderr}`);
      const out = JSON.parse(present(/^RESULT (.*)$/m.exec(zr.stdout))[1]);
      assert.equal(out.agrees, true);
      assert.equal(out.range_clipped_worlds, 1);
      assert.equal(out.tainted_worlds, 0);
    }

    // Python apply_action raises Blocked(reason="domain"), NOT Blocked(reason="error"), and pytest passes!
    const probe = runPython(py!, ['-c', [
      'import test_model as tm',
      'try:',
      '    tm.apply_action({"x": 1, "y": 0}, "clip_then_div0", {})',
      '    raise SystemExit(2)',
      'except tm.Blocked as exc:',
      '    print("REASON=" + exc.reason)',
    ].join('\n')], { cwd: dir });
    assert.equal(probe.ok, true, probe.stdout + probe.stderr);
    assert.match(probe.stdout, /REASON=domain/);

    const pr = runPython(py!, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py'], { cwd: dir });
    assert.equal(pr.ok, true, pr.stdout + pr.stderr);
  });
});

test('Handoff SPEC.md carries unresolved faithfulness & round-trip audit warnings from provenance without breaking contract digest', () => {
  const p = getPreset('payments');
  const provenance = {
    faithfulnessAudit: {
      ran: true, candidates: 1, guardCandidates: 1, foldCandidates: 0,
      converted: [], rejected: [], statedDefaults: [], unverifiedQuotes: [], truncated: false,
      unresolved: [{ candidateId: 'g1', kind: 'guard_drop', actionId: 'pay', guard: "status == 'cart'", reason: 'unverified_quote', detail: 'quote_not_in_spec' }],
      unresolvedCount: 1,
    },
    roundTripCheck: {
      ran: true, discrepanciesFound: 1, repaired: false,
      unresolved: [{ ref: 'action:webhook_redelivered', kind: 'wrong_rule' as const, detail: 'Redelivery cap off by one.', clauseId: 'c4' }],
    },
  };
  const warnings = collectAuditWarnings(provenance);
  assert.equal(warnings.length, 2);
  const h = generateHandoff(p, { ...fixedOverrides(p), provenance });
  const specMd = present(h.files.find((f) => f.name === 'SPEC.md')).content;
  const testModelPy = present(h.files.find((f) => f.name === 'test_model.py')).content;
  assert.match(specMd, /Translation audit caveats/);
  assert.match(specMd, /unverified_quote/);
  assert.match(specMd, /Redelivery cap off by one/);
  const check = verifyContractDigest(specMd, testModelPy, h.contractDigest);
  assert.equal(check.valid, true, JSON.stringify(check.reasons));
});

test('never-evaluated terminal and step invariants never return proven or HARDENED across Z3, SPEC.md, and generateHandoff', { skip: SKIP_Z3 }, () => {
  const livelock = fixture({
    id: 'livelock_term_z3', title: 'Livelock terminal Z3 repro', depth: 8,
    sourceClauses: [{ id: 'c1', text: 'Phase flips between review and hold; settled at rest.' }],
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

  const deadlockedStep = fixture({
    id: 'deadlock_step_z3', title: 'Deadlocked step Z3 repro', depth: 6,
    sourceClauses: [{ id: 'c1', text: 'No transition can ever fire.' }],
    unsupportedClauses: [],
    vars: [{ name: 'n', type: 'int', init: 0, min: 0, max: 5, label: 'N' }],
    params: [],
    assumptions: [],
    actions: [
      { id: 'never', label: 'Never', clauseId: 'c1', guardExpr: 'n > 3', effects: [{ var: 'n', expr: 'n + 1' }] },
    ],
    invariants: [
      { id: 'step_ok', name: 'Step increases', kind: 'step', english: 'Every step increases n.', clauseId: 'c1', expr: 'next_n > prev_n' },
    ],
  });

  for (const [label, ir, invId] of [
    ['livelock terminal', livelock, 'must_settle'],
    ['deadlocked step', deadlockedStep, 'step_ok'],
  ] as const) {
    const h = generateHandoff(ir);
    assert.equal(h.hardened, false, `${label}: handoff must not be hardened`);
    const specMd = present(h.files.find((f) => f.name === 'SPEC.md')).content;
    assert.match(specMd, /\*\*Status: NOT HARDENED\.\*\*/, `${label}: SPEC.md must say NOT HARDENED`);
    assert.doesNotMatch(specMd, /Open problems\s+None/, `${label}: SPEC.md must not say Open problems: None`);
    assert.match(specMd, /### Vacuity and model warnings/, `${label}: SPEC.md must surface vacuity warnings`);
    assert.match(specMd, /vacuous_invariant/, `${label}: SPEC.md must name vacuous_invariant`);

    withFiles(h, (dir) => {
      for (const flag of ['--symbolic', '--inductive', '--explicit']) {
        const z = runPython(py!, ['model_z3.py', flag], { cwd: dir });
        assert.equal(z.ok, true, `${label} Z3 ${flag} failed: ${z.stdout}\n${z.stderr}`);
        const m = /^RESULT (.*)$/m.exec(z.stdout);
        assert.ok(m, `${label} Z3 ${flag} missing RESULT`);
        const out = JSON.parse(m[1]);
        assert.equal(out.verdicts[invId], 'incomplete', `${label} Z3 ${flag} must return incomplete, never proven`);
        assert.deepEqual(out.inductive, {}, `${label} Z3 ${flag} must not prove vacuous invariant inductively`);
        assert.ok(out.vacuous.includes(invId), `${label} Z3 ${flag} must report ${invId} in vacuous`);
        assert.equal(out.agrees, true);
      }
    });
  }

  // Vacuous conditional state invariant also blocks HARDENED and surfaces under Open problems.
  const vacCond = fixture({
    id: 'vacuous_cond', title: 'Vacuous conditional state invariant', depth: 4,
    sourceClauses: [{ id: 'c1', text: 'Counter counts up to 2.' }],
    unsupportedClauses: [],
    vars: [{ name: 'n', type: 'int', init: 0, min: 0, max: 10, label: 'N' }],
    params: [],
    assumptions: [],
    actions: [{ id: 'inc', label: 'Inc', clauseId: 'c1', guardExpr: 'n < 2', effects: [{ var: 'n', expr: 'n + 1' }] }],
    invariants: [{ id: 'guarded', name: 'Guarded', kind: 'state', english: 'If n > 5 then n == 9.', clauseId: 'c1', expr: 'n <= 5 || n == 9' }],
  });
  const hVac = generateHandoff(vacCond);
  assert.equal(hVac.hardened, false, 'vacuous conditional state invariant must block HARDENED');
  const specVac = present(hVac.files.find((f) => f.name === 'SPEC.md')).content;
  assert.match(specVac, /\*\*Status: NOT HARDENED\.\*\*/);
  assert.match(specVac, /vacuous_invariant/);
});

test('ContractMachine rejects disabled-action state mutation and bool/int type confusion (0/1 vs False/True)', { skip: SKIP_HYP }, () => {
  // Attack 1: One-use counter adapter (`uses == 0` guard, `uses <= 1` invariant) that returns
  // `enabled("use") == False` after 1 use yet still increments `uses` when `step("use")` is called.
  const oneUse = fixture({
    id: 'one_use_probe', title: 'One-use token', depth: 4,
    sourceClauses: [{ id: 'c1', text: 'A token may be used at most once.' }],
    unsupportedClauses: [],
    vars: [{ name: 'uses', type: 'int', init: 0, min: 0, max: 3, label: 'Uses' }],
    params: [],
    assumptions: [],
    actions: [{ id: 'use', label: 'Use token', clauseId: 'c1', guardExpr: 'uses == 0', effects: [{ var: 'uses', expr: 'uses + 1' }] }],
    invariants: [{ id: 'at_most_once', name: 'At most once', kind: 'state', english: 'uses <= 1', clauseId: 'c1', expr: 'uses <= 1' }],
  });

  const hMutateDisabled = generateHandoff(oneUse);
  present(hMutateDisabled.files.find((f) => f.name === 'sut_adapter.py')).content = [
    'class MutatingDisabledAdapter:',
    '    def __init__(self, world=None):',
    '        self.state = {"uses": 0}',
    '    def enabled(self, action_id):',
    '        return action_id == "use" and self.state["uses"] == 0',
    '    def step(self, action_id):',
    '        # Bug: forgets to reject disabled action "use" and mutates state anyway!',
    '        if action_id == "use":',
    '            self.state["uses"] += 1',
    '    def is_terminal(self):',
    '        return not self.enabled("use")',
    '',
    'SystemUnderTest = MutatingDisabledAdapter',
    '',
  ].join('\n');
  withFiles(hMutateDisabled, (dir) => {
    const r = runPython(py!, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py'], { cwd: dir });
    assert.equal(r.ok, false, 'adapter mutating state on disabled step("use") MUST fail pytest');
    assert.match(r.stdout, /disabled action 'use'/);
  });

  // Honest one-use adapter that no-ops (without mutating state) on disabled step("use") passes cleanly.
  const hNoopDisabled = generateHandoff(oneUse);
  present(hNoopDisabled.files.find((f) => f.name === 'sut_adapter.py')).content = [
    'class SafeNoopDisabledAdapter:',
    '    def __init__(self, world=None):',
    '        self.state = {"uses": 0}',
    '    def enabled(self, action_id):',
    '        return action_id == "use" and self.state["uses"] == 0',
    '    def step(self, action_id):',
    '        if not self.enabled(action_id):',
    '            return',
    '        self.state["uses"] += 1',
    '    def is_terminal(self):',
    '        return not self.enabled("use")',
    '',
    'SystemUnderTest = SafeNoopDisabledAdapter',
    '',
  ].join('\n');
  withFiles(hNoopDisabled, (dir) => {
    const r = runPython(py!, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py'], { cwd: dir });
    assert.equal(r.ok, true, `honest no-op disabled adapter should pass: ${r.stdout}\n${r.stderr}`);
  });

  // Attack 2: Boolean toggle adapter returning 0/1 instead of False/True.
  const toggle = fixture({
    id: 'bool_toggle_probe', title: 'Boolean toggle', depth: 4,
    sourceClauses: [{ id: 'c1', text: 'A switch toggles between off and on.' }],
    unsupportedClauses: [],
    vars: [{ name: 'on', type: 'bool', init: false, label: 'On' }],
    params: [],
    assumptions: [],
    actions: [{ id: 'flip', label: 'Flip', clauseId: 'c1', guardExpr: '!on', effects: [{ var: 'on', expr: 'true' }] }],
    invariants: [{ id: 'valid_bool', name: 'Valid', kind: 'state', english: 'on or not on', clauseId: 'c1', expr: 'on || !on' }],
  });

  // 2a: Returns int 0 in initial state instead of bool False.
  const hInitInt = generateHandoff(toggle);
  present(hInitInt.files.find((f) => f.name === 'sut_adapter.py')).content = [
    'class IntInitToggleAdapter:',
    '    def __init__(self, world=None):',
    '        self.state = {"on": 0}',
    '    def enabled(self, action_id):',
    '        return action_id == "flip" and not self.state["on"]',
    '    def step(self, action_id):',
    '        if not self.enabled(action_id):',
    '            raise ValueError(action_id)',
    '        self.state["on"] = 1',
    '    def is_terminal(self):',
    '        return not self.enabled("flip")',
    '',
    'SystemUnderTest = IntInitToggleAdapter',
    '',
  ].join('\n');
  withFiles(hInitInt, (dir) => {
    const r = runPython(py!, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py'], { cwd: dir });
    assert.equal(r.ok, false, 'adapter returning 0/1 instead of False/True in initial state MUST fail pytest');
    assert.match(r.stdout, /0 \[int\] vs False \[bool\]/);
  });

  // 2b: Returns bool False initially, then mutates to int 1 on step("flip").
  const hStepInt = generateHandoff(toggle);
  present(hStepInt.files.find((f) => f.name === 'sut_adapter.py')).content = [
    'class IntStepToggleAdapter:',
    '    def __init__(self, world=None):',
    '        self.state = {"on": False}',
    '    def enabled(self, action_id):',
    '        return action_id == "flip" and not self.state["on"]',
    '    def step(self, action_id):',
    '        if not self.enabled(action_id):',
    '            raise ValueError(action_id)',
    '        self.state["on"] = 1',
    '    def is_terminal(self):',
    '        return not self.enabled("flip")',
    '',
    'SystemUnderTest = IntStepToggleAdapter',
    '',
  ].join('\n');
  withFiles(hStepInt, (dir) => {
    const r = runPython(py!, ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'test_model.py'], { cwd: dir });
    assert.equal(r.ok, false, 'adapter returning int 1 instead of bool True after step MUST fail pytest');
    assert.match(r.stdout, /1 \[int\] vs True \[bool\]/);
  });
});

test('Z3 symbolic BMC validly refines JS state-cap incomplete into broken with agrees=true and exit 0', { skip: SKIP_Z3 }, () => {
  // 3-counter model with depth=8 and maxStates=100:
  // Number of states with a+b+c <= 7 is C(10,3)=120 > 100, so JS BFS hits maxStates=100
  // before reaching a+b+c == 8 and returns `incomplete`, while Z3 BMC finds the 8-step witness.
  const threeCounters = fixture({
    id: 'three_counters_bmc', title: 'Three counters BMC refinement', depth: 8,
    sourceClauses: [{ id: 'c1', text: 'Three counters increment independently; total stays below 8.' }],
    unsupportedClauses: [],
    vars: [
      { name: 'a', type: 'int', init: 0, min: 0, max: 10, label: 'A' },
      { name: 'b', type: 'int', init: 0, min: 0, max: 10, label: 'B' },
      { name: 'c', type: 'int', init: 0, min: 0, max: 10, label: 'C' },
    ],
    params: [],
    assumptions: [],
    actions: [
      { id: 'inc_a', label: 'Inc A', clauseId: 'c1', guardExpr: 'a < 10', effects: [{ var: 'a', expr: 'a + 1' }] },
      { id: 'inc_b', label: 'Inc B', clauseId: 'c1', guardExpr: 'b < 10', effects: [{ var: 'b', expr: 'b + 1' }] },
      { id: 'inc_c', label: 'Inc C', clauseId: 'c1', guardExpr: 'c < 10', effects: [{ var: 'c', expr: 'c + 1' }] },
    ],
    invariants: [
      { id: 'sum_lt_8', name: 'Sum below 8', kind: 'state', english: 'a + b + c < 8', clauseId: 'c1', expr: 'a + b + c < 8' },
    ],
  });

  const h = generateHandoff(threeCounters, { maxStates: 100 });
  assert.equal(h.result.verdict, 'incomplete', 'JS BFS with maxStates=100 must hit state cap and return incomplete');
  assert.equal(h.result.invariants[0].status, 'incomplete');

  withFiles(h, (dir) => {
    const z = runPython(py!, ['model_z3.py', '--symbolic'], { cwd: dir });
    assert.equal(z.ok, true, `model_z3.py --symbolic must exit 0 on broken refining incomplete:\n${z.stdout}\n${z.stderr}`);
    const m = /^RESULT (.*)$/m.exec(z.stdout);
    assert.ok(m, 'missing RESULT line');
    const out = JSON.parse(m[1]);
    assert.equal(out.expected.sum_lt_8, 'incomplete');
    assert.equal(out.verdicts.sum_lt_8, 'broken');
    assert.equal(out.agrees, true);
    assert.deepEqual(out.stronger_than_recorded, ['sum_lt_8']);
  });
});

test('isHardened and SPEC.md block HARDENED on unresolved audit caveats / survivedMutations and surface static warnings', () => {
  const p = getPreset('payments');
  const cleanOpts = fixedOverrides(p);

  // Backward-compatible: pure IR without provenance is still HARDENED.
  const pure = generateHandoff(p, cleanOpts);
  assert.equal(pure.hardened, true);
  assert.match(present(pure.files.find((f) => f.name === 'SPEC.md')).content, /\*\*Status: HARDENED\b/);

  // 1) Unresolved round-trip discrepancy -> hardened=false, NOT HARDENED in SPEC.md & Open problems.
  const hRt = generateHandoff(p, {
    ...cleanOpts,
    provenance: {
      roundTripCheck: {
        ran: true, discrepanciesFound: 1, repaired: false,
        unresolved: [{ ref: 'invariant:card_never_negative', kind: 'invented_rule', detail: 'Model enforces MUST where text says MAY.', clauseId: 'c4' }],
      },
    },
  });
  assert.equal(hRt.hardened, false);
  const specRt = present(hRt.files.find((f) => f.name === 'SPEC.md')).content;
  assert.match(specRt, /\*\*Status: NOT HARDENED\.\*\*/);
  assert.match(specRt, /### Audit caveats and mutation warnings/);
  assert.match(specRt, /invented_rule/);
  assert.equal(verifyContractDigest(specRt, present(hRt.files.find((f) => f.name === 'test_model.py')).content, hRt.contractDigest).valid, true);

  // 2) Unresolved faithfulness audit item -> hardened=false.
  const hFaith = generateHandoff(p, {
    ...cleanOpts,
    provenance: {
      faithfulnessAudit: {
        ran: true, candidates: 1, guardCandidates: 1, foldCandidates: 0,
        converted: [], rejected: [], statedDefaults: [], unverifiedQuotes: [], truncated: false,
        unresolved: [{ candidateId: 'g1', kind: 'guard_drop', actionId: 'refund', guard: 'balance > 0', reason: 'missing_judgement' }],
        unresolvedCount: 1,
      },
    },
  });
  assert.equal(hFaith.hardened, false);
  assert.match(present(hFaith.files.find((f) => f.name === 'SPEC.md')).content, /\*\*Status: NOT HARDENED\.\*\*/);

  // 3) Surviving mutations in specTeeth -> hardened=false + surfaced in collectAuditWarnings and SPEC.md.
  const teethProv = {
    specTeeth: {
      checked: 2, truncated: false, withTeeth: ['single_refund_within_capture'], survivedMutations: ['card_never_negative'], inconclusive: [], ms: 10,
    },
  };
  assert.equal(collectAuditWarnings(teethProv).length, 1);
  assert.match(collectAuditWarnings(teethProv)[0], /card_never_negative/);
  const hTeeth = generateHandoff(p, { ...cleanOpts, provenance: teethProv });
  assert.equal(hTeeth.hardened, false);
  const specTeethMd = present(hTeeth.files.find((f) => f.name === 'SPEC.md')).content;
  assert.match(specTeethMd, /\*\*Status: NOT HARDENED\.\*\*/);
  assert.match(specTeethMd, /Mutation check warning \(invariant card_never_negative\)/);

  // 4) Provenance attached directly on the IR object is respected too.
  const irWithProv = Object.assign(structuredClone(p), { provenance: teethProv });
  const hAttached = generateHandoff(irWithProv, cleanOpts);
  assert.equal(hAttached.hardened, false);

  // 5) Static warnings (domain_trapped_invariant, guard_echo_invariant, non_hinging_assumption) appear in SPEC.md Open problems.
  const warnedIr = fixture({
    id: 'spec_md_static_warns', title: 'Static warning handoff', depth: 4,
    sourceClauses: [{ id: 'c1', text: 'Refund at most twice.' }],
    unsupportedClauses: [],
    vars: [
      { name: 'refunded', type: 'int', init: 0, min: 0, max: 2, label: 'Refunded' },
      { name: 'flag', type: 'bool', init: false, label: 'Flag' },
    ],
    params: [],
    assumptions: [
      { id: 'noop_policy', clauseId: 'c1', label: 'No-op policy', question: 'Flip flag?', yesLabel: 'Yes', noLabel: 'No', lean: true, defaultState: 'unknown' },
    ],
    actions: [
      { id: 'refund', label: 'Refund', clauseId: 'c1', guardExpr: 'refunded < 2', effects: [{ var: 'refunded', expr: 'refunded + 1' }, { var: 'flag', expr: 'noop_policy' }] },
    ],
    invariants: [
      { id: 'trapped_cap', name: 'Trapped cap', kind: 'state', english: 'refunded <= 2', clauseId: 'c1', expr: 'refunded <= 2' },
      { id: 'echo_guard', name: 'Echo guard', kind: 'step', english: 'refunded < 2 before refund', clauseId: 'c1', expr: "action != 'refund' || prev_refunded < 2" },
    ],
  });
  const hWarned = generateHandoff(warnedIr);
  const specWarned = present(hWarned.files.find((f) => f.name === 'SPEC.md')).content;
  assert.match(specWarned, /### Vacuity and model warnings/);
  assert.match(specWarned, /\*\*domain_trapped_invariant\*\*/);
  assert.match(specWarned, /\*\*guard_echo_invariant\*\*/);
  assert.match(specWarned, /\*\*non_hinging_assumption\*\*/);
});

test('an audit that only kept unresolvedCount (unresolved: []) still warns, blocks HARDENED, and turns the Claude Code prompt into a STOP', () => {
  const p = getPreset('payments'), clean = fixedOverrides(p);
  const provenance = {
    faithfulnessAudit: {
      ran: true, candidates: 2, guardCandidates: 2, foldCandidates: 0, converted: [], rejected: [], statedDefaults: [], unverifiedQuotes: [],
      truncated: false, unresolved: [], unresolvedCount: 2,
    },
    specTeeth: { checked: 2, truncated: false, withTeeth: [], survivedMutations: [], inconclusive: ['card_never_negative'], ms: 1 },
  };
  const warnings = collectAuditWarnings(provenance);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /left 2 translation findings unresolved/);
  assert.match(warnings[1], /Mutation check inconclusive \(invariant card_never_negative\)/);

  const h = generateHandoff(p, { ...clean, provenance }), spec = present(h.files.find((f) => f.name === 'SPEC.md')).content;
  assert.equal(h.hardened, false);
  assert.match(spec, /\*\*Status: NOT HARDENED\.\*\*/);
  assert.match(spec, /left 2 translation findings unresolved/);
  assert.equal(verifyContractDigest(spec, present(h.files.find((f) => f.name === 'test_model.py')).content, h.contractDigest).valid, true);
  assert.equal(h.openProblems, 2);
  // One tally everywhere: the prompt, SPEC.md's status line, and its Open problems intro state the same count and breakdown; the untested invariant is named beside it, never inside it.
  assert.deepEqual(h.problems, { broken: 0, ambiguous: 0, unproven: 0, vacuous: 0, caveats: 2, total: 2, untested: p.invariants.length });
  assert.ok(h.prompt.startsWith('STOP — DO NOT IMPLEMENT AS-IS: this spec is NOT HARDENED (2 open problems in SPEC.md §2: 2 audit findings are unresolved). Resolve the spec bugs / open questions in SPEC.md first'), h.prompt);
  assert.equal(h.prompt, claudeCodePrompt(false, h.problems));
  assert.match(spec, /\*\*Status: NOT HARDENED\.\*\* 2 open problems: 2 audit findings are unresolved\. /);
  assert.match(spec, /\*\*2 open problems: 2 audit findings are unresolved\.\*\* Each is detailed below[^\n]*Also listed for review, not counted as open problems: \d+ invariants? w(as|ere) not stress-tested/);
  assert.match(claudeCodePrompt(false, 1), /\(1 open problem in SPEC\.md §2\)/);

  // An inconclusive mutation check alone is a listed caveat, never a blocker; the hardened prompt is the plain implement prompt.
  const soft = generateHandoff(p, { ...clean, provenance: { specTeeth: provenance.specTeeth } });
  assert.equal(soft.hardened, true);
  assert.match(present(soft.files.find((f) => f.name === 'SPEC.md')).content, /Mutation check inconclusive/);
  assert.ok(soft.prompt.startsWith('Implement the system described in SPEC.md.'), soft.prompt);
  assert.doesNotMatch(soft.prompt, /DO NOT IMPLEMENT/);
  assert.ok(generateHandoff(p).prompt.startsWith('STOP — DO NOT IMPLEMENT AS-IS'), 'a broken preset never gets the implement prompt');
});

test('SPEC.md keeps the authored summary only while it still describes the checked values', () => {
  for (const p of PRESETS) {
    const summary = present(p.summary), top = (opts = {}) => present(generateHandoff(p, opts).files.find((f) => f.name === 'SPEC.md')).content.split('\n').slice(0, 4).join('\n');
    assert.ok(top().includes(summary), `${p.id}: untouched spec keeps its overview`);
    const edited = top(fixedOverrides(p));
    assert.ok(!edited.includes(summary), `${p.id}: stale overview dropped after parameter/assumption edits`);
    assert.match(edited, /^_Live summary \(the original overview described earlier values and is omitted\):_ .*(parameter overrides|settled clarifications|rules amended)/m, p.id);
    assert.doesNotMatch(edited, /\.\./, p.id);
  }
  const p = getPreset('payments');
  const live = present(generateHandoff(p, fixedOverrides(p)).files.find((f) => f.name === 'SPEC.md')).content;
  assert.match(live, /parameter overrides: Webhook handler dedupes by event id = yes \(was no\)\. settled clarifications: Promo credit is clawed back first/);
});

test('SPEC.md tells a partly checked rule from one left out whole, and a stress test partitions the invariants exactly', () => {
  const ir = fixture({
    id: 'partial', title: 'Partial', depth: 6,
    sourceClauses: [{ id: 'c1', text: 'A counter counts up to five, and an auditor reviews it yearly.' }, { id: 'c2', text: 'Staff are polite.' }],
    unsupportedClauses: [{ clauseId: 'c1', text: 'an auditor reviews it yearly', reason: 'No clock.' }, { clauseId: 'c2', text: 'Staff are polite.', reason: 'Not a rule.' }],
    vars: [{ name: 'n', type: 'int', init: 0, min: 0, max: 5, label: 'Count' }], params: [], assumptions: [],
    actions: [{ id: 'inc', label: 'Increment', clauseId: 'c1', guardExpr: 'n < 5', effects: [{ var: 'n', expr: 'n + 1' }] }],
    invariants: [{ id: 'cap', name: 'Capped', kind: 'state', english: 'the counter never passes five', clauseId: 'c1', expr: 'n <= 5' }, { id: 'base', name: 'Floor', kind: 'state', english: 'the counter is never negative', clauseId: 'c1', expr: 'n >= 0' }],
  });
  const spec = present(generateHandoff(ir).files.find((f) => f.name === 'SPEC.md')).content;
  assert.match(spec, /yearly\. _\(partially checked — see Not formalized, section 3\)_/);
  assert.match(spec, /Staff are polite\. _\(not formalized, see section 3\)_/);
  assert.match(spec, /_\(this part only\)_ /);
  assert.equal(spec.match(/_\(this part only\)_/g)?.length, 1);

  // Every invariant lands in exactly one stress-test bucket, even when the stored lists overlap or omit one.
  const out = stressTestOutcome(ir, { checked: 3, truncated: true, withTeeth: ['cap', 'base'], survivedMutations: [], inconclusive: ['base'], ms: 1 });
  assert.deepEqual(out, { caught: ['cap'], survived: [], inconclusive: ['base'], notReached: [] });
  assert.deepEqual(stressTestOutcome(ir, { checked: 1, truncated: true, withTeeth: ['cap'], survivedMutations: [], inconclusive: [], ms: 1 }).notReached, ['base']);

  assert.equal(formatValue(1, 'samples'), '1 sample');
  assert.equal(formatValue(5, 'samples'), '5 samples');
  assert.equal(formatValue(1, 'days'), '1 day');
  assert.equal(formatValue(1, 'ms'), '1 ms');
  assert.equal(formatValue(1, 'business'), '1 business');
});
