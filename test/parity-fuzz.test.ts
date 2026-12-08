import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ActionDef, AssumptionDef, InvariantDef, IR, ParamDef, VarDef } from '../shared/types.ts';
import { validateIR } from '../shared/ir.ts';
import { fixture } from './helpers.ts';
import { verify } from '../shared/solver.ts';
import { generateHandoff, generateZ3, toZ3 } from '../shared/codegen.ts';
import { findPython, runPython } from '../scripts/python-env.ts';

const py = findPython();
const SKIP_Z3 = !py?.z3 ? 'z3-solver not installed' : false;

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, list: readonly T[]): T {
  return list[Math.floor(rng() * list.length)];
}

function randInt(rng: () => number, lo: number, hi: number): number {
  return lo + Math.floor(rng() * (hi - lo + 1));
}

const ENUM_STATES = ['idle', 'open', 'done'] as const;

function buildSeededIr(index: number, rng: () => number): IR {
  const startParam = randInt(rng, -4, 3);
  const stepParam = pick(rng, [1, 2, 3, -2]);
  const divParam = pick(rng, [-3, -2, 2, 3]);
  const capParam = randInt(rng, 4, 9);
  const useParamInit = index % 2 === 0;
  const useAssumption = index % 3 !== 0;

  const params: ParamDef[] = [
    { id: 'p_start', name: 'p_start', label: 'Start offset', type: 'int', value: startParam, min: -6, max: 6, step: 1, clauseId: 'c1' },
    { id: 'p_step', name: 'p_step', label: 'Step size', type: 'int', value: stepParam, min: -4, max: 4, step: 1, clauseId: 'c1' },
    { id: 'p_div', name: 'p_div', label: 'Divisor', type: 'int', value: divParam, min: -4, max: 4, step: 1, clauseId: 'c1' },
    { id: 'p_cap', name: 'p_cap', label: 'Cap', type: 'int', value: capParam, min: 1, max: 12, step: 1, clauseId: 'c1' },
  ];

  const vars: VarDef[] = [
    {
      name: 'x',
      label: 'Primary int',
      type: 'int',
      min: -8,
      max: 10,
      init: useParamInit ? 'p_start' : randInt(rng, -3, 3),
    },
    {
      name: 'y',
      label: 'Secondary int',
      type: 'int',
      min: -6,
      max: 10,
      init: useParamInit ? 'abs(p_start) - 1' : randInt(rng, -2, 3),
    },
    {
      name: 'flag',
      label: 'Flag',
      type: 'bool',
      init: useParamInit ? 'p_start >= 0' : rng() < 0.5,
    },
    {
      name: 'phase',
      label: 'Phase',
      type: 'enum',
      values: [...ENUM_STATES],
      init: pick(rng, ENUM_STATES),
    },
  ];

  const assumptions: AssumptionDef[] = useAssumption
    ? [{
      id: 'strict_mode',
      clauseId: 'c1',
      label: 'Strict guard',
      question: 'Enforce strict guard?',
      yesLabel: 'Strict guard applies',
      noLabel: 'Relaxed guard applies',
      defaultState: 'unknown',
      lean: true,
    }]
    : [];

  // Mix of linear updates, negative floor-div/mod, guarded division, conditionals, and intentional clipping cases.
  const intExprs = [
    'x + p_step',
    'x - 1',
    'floor(x / p_div)',
    'ceil(x / p_div)',
    'x % p_div',
    'min(x + 2, p_cap)',
    'max(x - 2, -6)',
    'if(flag, x + 1, -abs(y))',
    'y != 0 ? floor(x / y) : x + 1',
    'flag ? x + p_step : x - p_step',
    index % 5 === 0 ? 'x / 2' : 'floor(x / 2)', // periodically exercise non-integer rational clipping
  ];

  const yExprs = [
    'y + 1',
    'y - 1',
    'y % p_div',
    'abs(x) - 2',
    'x >= 0 ? y + 1 : y - 1',
    'min(y + 2, p_cap)',
  ];

  const guards = [
    'phase != \'done\' && x < p_cap',
    'flag || x > -6',
    useAssumption ? 'strict_mode ? (x < p_cap && y >= -4) : true' : 'x >= -6 && x <= p_cap',
    'y != 0 && (x % y == 0 || x < 4)',
    'phase == \'idle\' || phase == \'open\'',
  ];

  const actions: ActionDef[] = [
    {
      id: 'act_a',
      name: 'act_a',
      label: 'Action A',
      description: '',
      clauseId: 'c1',
      guardExpr: pick(rng, guards),
      effects: [
        { var: 'x', expr: pick(rng, intExprs) },
        { var: 'flag', expr: pick(rng, ['!flag', 'x >= 0', 'x % p_div == 0']) },
      ],
    },
    {
      id: 'act_b',
      name: 'act_b',
      label: 'Action B',
      description: '',
      clauseId: 'c1',
      guardExpr: pick(rng, guards),
      effects: [
        { var: 'y', expr: pick(rng, yExprs) },
        { var: 'phase', expr: pick(rng, ["phase == 'idle' ? 'open' : 'done'", "'open'", "flag ? 'done' : 'idle'"]) },
      ],
    },
    {
      id: 'act_c',
      name: 'act_c',
      label: 'Action C',
      description: '',
      clauseId: 'c1',
      guardExpr: 'phase == \'open\' && y != 0 && x / y <= p_cap',
      effects: [
        { var: 'x', expr: index % 4 === 0 ? 'x + p_cap' : 'floor((x + y) / p_div)' },
        { var: 'phase', expr: "'done'" },
      ],
    },
  ];

  const invariants: InvariantDef[] = [
    {
      id: 'inv_state_bound',
      name: 'State bound',
      kind: 'state',
      english: 'x stays within cap and floor/mod relation holds.',
      clauseId: 'c1',
      expr: pick(rng, [
        'x <= p_cap',
        'x >= -6 && y <= p_cap',
        'floor(x / p_div) * p_div + (x % p_div) == x',
        'y == 0 || (x / y) * y == x',
        'phase != \'done\' || x <= p_cap',
      ]),
    },
    {
      id: 'inv_step_check',
      name: 'Step check',
      kind: 'step',
      english: 'Step relation between prev and next state.',
      clauseId: 'c1',
      expr: pick(rng, [
        "action != 'act_b' || next_phase != 'idle' || !prev_flag",
        'abs(next_x - prev_x) <= 12',
        "action == 'act_c' ? next_phase == 'done' : next_y >= -6",
      ]),
    },
    {
      id: 'inv_term_check',
      name: 'Terminal check',
      kind: 'terminal',
      english: 'Terminal states satisfy condition.',
      clauseId: 'c1',
      expr: pick(rng, [
        "phase == 'done' || x >= p_cap || !flag",
        'x + y >= -14',
      ]),
    },
  ];

  return {
    id: `fuzz_${index}`,
    title: `Fuzz parity model ${index}`,
    domain: 'custom',
    summary: 'Seeded randomized differential parity fixture.',
    depth: randInt(rng, 3, 5),
    diagram: null,
    sourceClauses: [{ id: 'c1', text: 'Seeded transition rules.' }],
    unsupportedClauses: [],
    vars,
    params,
    assumptions,
    actions,
    invariants,
  };
}

test('seeded differential parity fuzzer: JS BFS, Python ReferenceModel, and Z3 (--explicit & --symbolic) agree across 24 randomized models', { skip: SKIP_Z3 }, () => {
  const rng = mulberry32(0xC1A0DE24);
  const count = 24;
  const rootDir = mkdtempSync(path.join(tmpdir(), 'claude-proof-parity-'));
  try {
    const manifest: { id: string; dir: string; expectedVerdicts: Record<string, string>; expectedStates: Record<string, number>; complete: boolean }[] = [];

    for (let i = 0; i < count; i++) {
      const ir = buildSeededIr(i, rng);
      const val = validateIR(ir);
      assert.equal(val.ok, true, `fuzz_${i} must be valid IR: ${JSON.stringify(val.errors)}`);
      const jsRes = verify(ir, { maxStates: 4000 });
      assert.equal(jsRes.ok, true, `fuzz_${i} verify failed`);

      const handoff = generateHandoff(ir, { maxStates: 4000 });
      const dir = path.join(rootDir, ir.id);
      mkdirSync(dir, { recursive: true });
      for (const f of handoff.files) writeFileSync(path.join(dir, f.name), f.content);

      const expectedVerdicts = Object.fromEntries(jsRes.invariants.map((v) => [v.id, v.status]));
      const open = jsRes.branchOn;
      const expectedStates: Record<string, number> = {};
      for (const b of jsRes.branches) {
        const key = open.map((id) => (b.assign[id] ? '1' : '0')).join('');
        expectedStates[key] = b.states;
      }
      manifest.push({ id: ir.id, dir, expectedVerdicts, expectedStates, complete: jsRes.complete });
    }

    const driver = `
import contextlib, importlib.util, io, json, os, sys
from pathlib import Path

manifest = json.loads(sys.argv[1])
failures = []

def load_module(mod_name, file_path):
    spec = importlib.util.spec_from_file_location(mod_name, file_path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[mod_name] = mod
    spec.loader.exec_module(mod)
    return mod

for item in manifest:
    mid = item["id"]
    mdir = item["dir"]
    # 1. Python ReferenceModel parity (bounded_search state counts + violated invariants)
    try:
        tm = load_module(f"tm_{mid}", os.path.join(mdir, "test_model.py"))
        for world in tm.all_worlds():
            violated, states = tm.bounded_search(world)
            expected_violated = {inv_id for inv_id, worlds in tm.KNOWN_VIOLATIONS.items() if world in worlds}
            if item["complete"]:
                if violated != expected_violated:
                    failures.append(f"{mid} python world={world}: violated {violated} != {expected_violated}")
                if states != tm.EXPECTED_STATES[world]:
                    failures.append(f"{mid} python world={world}: states {states} != {tm.EXPECTED_STATES[world]}")
    except Exception as exc:
        failures.append(f"{mid} python exception: {exc!r}")

    # 2. Z3 parity (--explicit and --symbolic)
    try:
        zm = load_module(f"zm_{mid}", os.path.join(mdir, "model_z3.py"))
        for flag in ("--explicit", "--symbolic"):
            buf = io.StringIO()
            old_argv = sys.argv
            sys.argv = ["model_z3.py", flag]
            try:
                with contextlib.redirect_stdout(buf):
                    rc = zm.main()
            finally:
                sys.argv = old_argv
            out_txt = buf.getvalue()
            res_line = [ln for ln in out_txt.splitlines() if ln.startswith("RESULT ")]
            if rc != 0 or not res_line:
                failures.append(f"{mid} z3 {flag} rc={rc}: {out_txt[-400:]}")
                continue
            data = json.loads(res_line[-1][len("RESULT "):])
            if not data.get("agrees"):
                failures.append(f"{mid} z3 {flag} disagreed: {data}")
    except Exception as exc:
        failures.append(f"{mid} z3 exception: {exc!r}")

print(json.dumps({"checked": len(manifest), "failures": failures}))
sys.exit(1 if failures else 0)
`;

    const r = runPython(py!, ['-c', driver, JSON.stringify(manifest)], { cwd: rootDir, timeout: 120_000 });
    assert.equal(r.status, 0, `parity fuzzer failed:\n${r.stdout}\n${r.stderr}`);
    const summary = JSON.parse(r.stdout.trim());
    assert.equal(summary.checked, count);
    assert.deepEqual(summary.failures, []);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

const terminating = fixture({
  title: 'Two disjoint terminal states', depth: 30,
  vars: [{ name: 'x', type: 'int', min: -25, max: 25, init: 0 }],
  params: [{ name: 'den', type: 'int', min: 1, max: 12, value: 12 }],
  actions: [1, -1].map((value, i) => ({ id: 'choose' + i, guardExpr: 'x == 0', effects: [{ var: 'x', expr: String(value) }] })),
  invariants: [
    { id: 'small', kind: 'state', expr: 'abs(x) <= 1' },
    ...['state', 'terminal', 'step'].flatMap(kind => ['<=', '>='].map((op, i) => ({
      kind, id: kind + i, expr: (kind === 'step' ? 'next_x' : 'x') + op + '0',
    }))),
  ],
});

test('symbolic closure is independent of recorded horizons and drains disjoint batched witnesses', { skip: SKIP_Z3 }, () => {
  const driver = `
# Deliberately mark the world limited: closure must follow from trans alone.
DEPTH_LIMITED_WORLDS = [()]
visited = []
original_state = new_state
def new_state(k):
    visited.append(k)
    return original_state(k)
run = check_world_symbolic({}, time.monotonic() + 5)
assert visited == [0, 1, 2], visited
assert run['horizon'] == 'symbolic' and not run["depth_limited"], run
assert classify([run])["small"] == "proven", run
for kind in ('state', 'terminal', 'step'):
    for i, x in enumerate((1, -1)):
        w = run['found'][kind + str(i)]
        assert w['actions'] == ['choose' + str(i)] and w["final"]["x"] == x, w
`;
  const model = generateZ3(terminating);
  const res = runPython(py!, ['-c', "__name__ = 'fixture'\n" + model + '\n' + driver]);
  assert.ok(res.ok, res.stderr);
});

test('pure Int rounding agrees with BigInt and Fraction for signed numerators', { skip: SKIP_Z3 }, () => {
  const cases = [];
  for (const den of [1, 2, 3, 12, 100, 120, 'den', 'chain'] as const) {
    const d = BigInt(den === 'chain' ? 1200 : den === 'den' ? 12 : den);
    const factor = den === 'chain' ? 130 : 1;
    const arg = den === 'chain' ? 'x * 130 / 100 / 12' : `x / ${den}`;
    for (const fn of ['floor', 'ceil']) {
      const term = toZ3(`${fn}(${arg})`, terminating);
      assert.equal(term.def, null);
      assert.doesNotMatch(term.code, /_div|_ceil|_floor/);
      const expected = Array.from({ length: 51 }, (_, i) => {
        const n = BigInt((i - 25) * factor);
        const adjust = n % d === 0n ? 0n : fn === 'floor' && n < 0n ? -1n : fn === 'ceil' && n > 0n ? 1n : 0n;
        return Number(n / d + adjust);
      });
      cases.push([fn, term.code, factor, Number(d), expected]);
    }
  }
  for (const arg of ['x / x', 'x / -2', 'x / 0', '(x + 0.5) / 2']) {
    assert.match(toZ3(`floor(${arg})`, terminating).code, /_floor\(_div/);
  }
  const driver = `
import math
from fractions import Fraction
for fn, code, factor, den, expected in json.loads(sys.argv[1]):
    s = {'x': Int('x')}
    term = eval(code)
    assert term.is_int() and 'to_real' not in term.sexpr()
    for x, value in zip(range(-25, 26), expected):
        actual = simplify(substitute(term, (s['x'], IntVal(x)))).as_long()
        assert actual == value == getattr(math, fn)(Fraction(x * factor, den))
`;
  const res = runPython(py!, ['-c', "__name__ = 'fixture'\n" + generateZ3(terminating) + '\n' + driver, JSON.stringify(cases)]);
  assert.ok(res.ok, res.stderr);
});

test('symbolic path exhaustion certifies a finite tree beyond the BFS state cap', { skip: SKIP_Z3 }, () => {
  const tree = fixture({
    title: 'Finite binary tree', depth: 30,
    vars: [{ name: 'x', type: 'int', min: 1, max: 255, init: 1 }],
    actions: [0, 1].map(bit => ({ id: 'branch' + bit, guardExpr: 'x < 128', effects: [{ var: 'x', expr: '2 * x + ' + bit }] })),
    invariants: [{ id: 'positive', kind: 'state', expr: 'x > 0' }],
  });
  const res = runPython(py!, ['-c', generateZ3(tree, { maxStates: 100 }), '--symbolic']);
  assert.ok(res.ok, res.stdout + res.stderr);
  const out = JSON.parse(res.stdout.split('RESULT ')[1].split('\n')[0]);
  assert.equal(out.expected.positive, 'incomplete');
  assert.equal(out.verdicts.positive, 'proven');
  assert.deepEqual(out.horizon, ['symbolic']);
  assert.deepEqual(out.inductive, {});
  assert.equal(out.agrees, true);
});
