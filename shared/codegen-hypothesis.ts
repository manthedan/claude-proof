import { type BaseSnapshot, isHardened } from './codegen-spec.ts';
import { header, oneLine, pyStr, pyVal, pyDict, pyTuple, toPython, pyName, comment } from './codegen-expressions.ts';
import { isInitExpr } from './ir.ts';
import { stepActionIds } from './solver.ts';

export function renderPytestBody({ ir, result, vacuity, provenance, open, fixed, worldKey, violations, lock }: BaseSnapshot, specMdSha256: string) {
  const hardened = isHardened(result, vacuity, provenance);
  const groups: Record<'state' | 'step' | 'terminal', [string, string][]> = { state: [], step: [], terminal: [] };
  const invDefs = ir.invariants.flatMap((inv) => {
    const fn = `inv_${pyName(inv.id)}`;
    groups[inv.kind].push([inv.id, fn]);
    return [
      comment(`${inv.name}: ${inv.english}${inv.clauseId ? ` (rule ${inv.clauseId})` : ''}`),
      `def ${fn}(${inv.kind === 'step' ? 'prev, s, action, P, A' : 's, P, A'}):\n    return ${toPython(inv.expr, ir, { step: inv.kind === 'step' })}`,
    ];
  });
  const cxs = result.invariants.filter((inv) => inv.counterexample).map((inv) => {
    const cx = inv.counterexample!;
    return { id: inv.id, kind: inv.kind, world: cx.assign, actions: stepActionIds(cx.steps), states: cx.steps.map((s) => s.state) };
  });

  const lines: (string | null)[] = [
    ...header([
      `${oneLine(ir.title)}: executable contract (pytest + Hypothesis).`,
      'Locked by line-1 # CONTRACT_SHA256 — edit sut_adapter.py instead, then run: pytest test_model.py',
      hardened
        ? 'Spec status when generated: HARDENED. Every invariant is asserted.'
        : 'Spec status when generated: NOT HARDENED. Known spec violations are listed in KNOWN_VIOLATIONS with reproducing tests.',
    ]),
    `import base64, hashlib, inspect, json, math, re, sys  # noqa: F401
from fractions import Fraction  # noqa: F401
from pathlib import Path
import pytest
from hypothesis import HealthCheck, settings, strategies as st
from hypothesis.stateful import RuleBasedStateMachine, initialize, invariant, precondition, rule

CONTRACT_STATEMENTS_B64 = ${pyStr(lock.b64)}
CONTRACT_STATEMENTS_JSON = base64.b64decode(CONTRACT_STATEMENTS_B64).decode("utf-8")
SPEC_MD_SHA256 = ${pyStr(specMdSha256)}
DEPTH = ${result.depth}
PARAMS = {`,
    ...ir.params.map((p) => `    ${pyStr(p.name)}: ${pyVal(p.value)},`),
    `}\nFIXED_ASSUMPTIONS = ${pyDict(fixed)}\nOPEN_ASSUMPTIONS = [${open.map(pyStr).join(', ')}]\nDOMAIN = {`,
    ...ir.vars.map((v) =>
      `    ${pyStr(v.name)}: ${v.type === 'int' ? `("int", ${v.min}, ${v.max})` : v.type === 'bool' ? '("bool",)' : `("enum", ${pyTuple(v.values.map(pyStr))})`},`),
    `}

class Blocked(Exception):
    def __init__(self, message="", reason="guard"):
        super().__init__(message)
        self.reason = reason

def _fit(var, value):
    dom = DOMAIN[var]
    if dom[0] == "int":
        if isinstance(value, Fraction):
            if value.denominator != 1:
                raise Blocked("%s would become the non-integer %r" % (var, value), reason="domain")
            value = int(value)
        elif isinstance(value, float):
            if not math.isfinite(value) or not value.is_integer():
                raise Blocked("%s would become the non-integer %r" % (var, value), reason="domain")
            value = int(value)
        if isinstance(value, bool) or not isinstance(value, int) or not dom[1] <= value <= dom[2]:
            raise Blocked("%s would leave its range: %r" % (var, value), reason="domain")
    elif dom[0] == "bool":
        if not isinstance(value, bool):
            raise Blocked("%s must be a boolean: %r" % (var, value), reason="domain")
    elif value not in dom[1]:
        raise Blocked("%s cannot take the value %r" % (var, value), reason="domain")
    return value

def _init_state(P):
    return {`,
    ...ir.vars.map((v) => `        ${pyStr(v.name)}: ${isInitExpr(v) ? `_fit(${pyStr(v.name)}, ${toPython(String(v.init), ir)})` : pyVal(v.init)},`),
    `    }\n\nINIT = _init_state(PARAMS)`,
    ...ir.actions.flatMap((a) => {
      const fn = pyName(a.id);
      return [
        comment(`${a.label || a.id}${a.clauseId ? ` (rule ${a.clauseId})` : ''}`),
        `def guard_${fn}(s, P, A):\n    return ${toPython(a.guardExpr, ir)}`,
        `def effects_${fn}(s, P, A):\n    return {\n${a.effects.map((e) => `        ${pyStr(e.var)}: _fit(${pyStr(e.var)}, ${toPython(e.expr, ir)}),`).join('\n')}\n    }`,
      ];
    }),
    `ACTIONS = {\n${ir.actions.map((a) => `    ${pyStr(a.id)}: (guard_${pyName(a.id)}, effects_${pyName(a.id)}),`).join('\n')}\n}

def apply_action(state, action_id, A):
    guard, effects = ACTIONS[action_id]
    try:
        if guard(state, PARAMS, A) is not True:
            raise Blocked("guard of %s is false" % action_id, reason="guard")
        updates = effects(state, PARAMS, A)
    except (ZeroDivisionError, OverflowError, ValueError) as exc:
        raise Blocked("%s: %s" % (action_id, exc), reason="error") from exc
    return {**state, **{var: _fit(var, val) for var, val in updates.items()}}

def enabled_actions(state, A):
    out = []
    for aid in ACTIONS:
        try:
            out.append((aid, apply_action(state, aid, A)))
        except Blocked:
            pass
    return out

def is_genuine_terminal(state, A):
    for aid in ACTIONS:
        try:
            apply_action(state, aid, A)
            return False
        except Blocked as exc:
            if exc.reason != "guard":
                return False
    return True

class ReferenceModel:
    def __init__(self, world=None):
        self.A = dict(FIXED_ASSUMPTIONS)
        self.A.update(world or {})
        self.state = dict(INIT)
    def enabled(self, action_id):
        try:
            apply_action(self.state, action_id, self.A)
            return True
        except Blocked:
            return False
    def step(self, action_id):
        self.state = apply_action(self.state, action_id, self.A)
    def is_terminal(self):
        return is_genuine_terminal(self.state, self.A)`,
    ...invDefs,
    ...(['state', 'step', 'terminal'] as const).map((k) => `${k.toUpperCase()}_INVARIANTS = {${groups[k].map(([id, fn]) => `${pyStr(id)}: ${fn}`).join(', ')}}`),
    `def _holds(fn, *args):
    try:
        return fn(*args) is True
    except (ZeroDivisionError, OverflowError, ValueError):
        return False

KNOWN_VIOLATIONS = {`,
    ...ir.invariants.map((inv) => {
      const worlds = violations[inv.id].map((w) => pyTuple(w.map(pyVal)));
      return `    ${pyStr(inv.id)}: ${worlds.length ? `{${worlds.join(', ')}}` : 'set()'},`;
    }),
    '}\nEXPECTED_STATES = {',
    ...result.branches.map((b) => `    ${pyTuple(worldKey(b.assign).map(pyVal))}: ${b.states},`),
    `}\nSEARCH_WAS_COMPLETE = ${result.complete ? 'True' : 'False'}\nCOUNTEREXAMPLES = [`,
    ...cxs.map((cx) =>
      `    {"invariant": ${pyStr(cx.id)}, "kind": ${pyStr(cx.kind)}, "world": ${pyDict(cx.world)}, `
      + `"actions": [${cx.actions.map(pyStr).join(', ')}], "states": [${cx.states.map(pyDict).join(', ')}]},`),
    `]

def all_worlds():
    worlds = [()]
    for _ in OPEN_ASSUMPTIONS:
        worlds = [w + (bit,) for w in worlds for bit in (False, True)]
    return worlds

def _load_sut():
    here = str(Path(__file__).resolve().parent)
    if here not in sys.path:
        sys.path.insert(0, here)
    sys.modules.setdefault("test_model", sys.modules[__name__])
    import sut_adapter
    return sut_adapter.SystemUnderTest

def _assert_state_match(actual, expected, context="SUT state"):
    assert isinstance(actual, dict), "%s disagreed with ReferenceModel: expected dict, got %s (%r)" % (context, type(actual).__name__, actual)
    assert set(actual) == set(expected), "%s disagreed with ReferenceModel: keys %r vs %r" % (context, sorted(actual), sorted(expected))
    for k, exp_v in expected.items():
        act_v = actual[k]
        assert type(act_v) is type(exp_v) and act_v == exp_v, "%s disagreed with ReferenceModel on %r (%r [%s] vs %r [%s])" % (
            context, k, act_v, type(act_v).__name__, exp_v, type(exp_v).__name__
        )

class ContractMachine(RuleBasedStateMachine):
    def __init__(self):
        super().__init__()
        self._reset(tuple(False for _ in OPEN_ASSUMPTIONS))
    def _reset(self, world):
        self.world = tuple(world)
        world_map = dict(zip(OPEN_ASSUMPTIONS, self.world))
        self.A = dict(FIXED_ASSUMPTIONS)
        self.A.update(world_map)
        self.ref, self.sut, self.steps = ReferenceModel(world_map), _load_sut()(world_map), 0
    @initialize(answers=st.tuples(*[st.booleans() for _ in OPEN_ASSUMPTIONS]))
    def choose_world(self, answers):
        self._reset(answers)
        _assert_state_match(self.sut.state, self.ref.state, "SUT initial state")
        self._check_enabledness()
        self._probe_disabled_actions()
    def _check_enabledness(self):
        _assert_state_match(self.sut.state, self.ref.state, "SUT state")
        for aid in ACTIONS:
            ref_e, sut_e = self.ref.enabled(aid), self.sut.enabled(aid)
            assert type(sut_e) is bool and sut_e == ref_e, "SUT enabled(%r) disagreed with ReferenceModel (%r vs %r) in state %r" % (aid, sut_e, ref_e, self.sut.state)
        ref_t, sut_t = self.ref.is_terminal(), self.sut.is_terminal()
        assert type(sut_t) is bool and sut_t == ref_t, "SUT is_terminal() disagreed with ReferenceModel (%r vs %r) in state %r" % (sut_t, ref_t, self.sut.state)
    def _probe_disabled_actions(self):
        for aid in ACTIONS:
            if not self.ref.enabled(aid):
                try:
                    self.sut.step(aid)
                except Exception:
                    pass
                _assert_state_match(self.sut.state, self.ref.state, "SUT state after disabled action %r" % (aid,))
    def _can(self, aid):
        return self.steps < DEPTH and self.sut.enabled(aid)
    def _fire(self, aid):
        self._check_enabledness()
        prev = dict(self.ref.state)
        self.ref.step(aid)
        self.sut.step(aid)
        _assert_state_match(self.sut.state, self.ref.state, "SUT state after %r from %r" % (aid, prev))
        self.steps += 1
        for iid, fn in STEP_INVARIANTS.items():
            if self.world not in KNOWN_VIOLATIONS[iid]:
                assert _holds(fn, prev, self.sut.state, aid, PARAMS, self.A), "step invariant %s violated by %s: %r -> %r" % (iid, aid, prev, self.sut.state)
        self._probe_disabled_actions()
    def _check(self, iid, table):
        if self.world not in KNOWN_VIOLATIONS[iid]:
            assert _holds(table[iid], self.sut.state, PARAMS, self.A), "invariant %s violated in state %r" % (iid, self.sut.state)
    @rule()
    def observe(self):
        self._check_enabledness()
        self._probe_disabled_actions()
    @invariant()
    def inv_sut_enabledness(self):
        self._check_enabledness()`,
    ...ir.actions.map((a) => `    @precondition(lambda self: self._can(${pyStr(a.id)}))\n    @rule()\n    def act_${pyName(a.id)}(self):\n        self._fire(${pyStr(a.id)})`),
    ...groups.state.map(([id]) => `    @invariant()\n    def inv_${pyName(id)}(self):\n        self._check(${pyStr(id)}, STATE_INVARIANTS)`),
    ...groups.terminal.map(([id]) => `    @invariant()\n    def inv_${pyName(id)}(self):\n        if self.ref.is_terminal():\n            self._check(${pyStr(id)}, TERMINAL_INVARIANTS)`),
    `
ContractMachine.TestCase.settings = settings(max_examples=120, stateful_step_count=DEPTH + 2, deadline=None, database=None, suppress_health_check=list(HealthCheck))
TestContract = ContractMachine.TestCase

def bounded_search(world):
    A = {**FIXED_ASSUMPTIONS, **dict(zip(OPEN_ASSUMPTIONS, world))}
    freeze = lambda s: tuple(s[n] for n in INIT)  # noqa: E731
    thaw = lambda key: dict(zip(INIT, key))  # noqa: E731
    root = dict(INIT)
    violated = {iid for iid, fn in STATE_INVARIANTS.items() if not _holds(fn, root, PARAMS, A)}
    seen, frontier = {freeze(root)}, [freeze(root)]
    for depth in range(DEPTH + 1):
        upcoming = []
        for key in frontier:
            state = thaw(key)
            succs = enabled_actions(state, A)
            if not succs and is_genuine_terminal(state, A):
                violated.update(iid for iid, fn in TERMINAL_INVARIANTS.items() if not _holds(fn, state, PARAMS, A))
            if depth == DEPTH:
                continue
            for aid, after in succs:
                violated.update(iid for iid, fn in STEP_INVARIANTS.items() if not _holds(fn, state, after, aid, PARAMS, A))
                frozen = freeze(after)
                if frozen in seen:
                    continue
                seen.add(frozen)
                violated.update(iid for iid, fn in STATE_INVARIANTS.items() if not _holds(fn, after, PARAMS, A))
                upcoming.append(frozen)
        frontier = upcoming
    return violated, len(seen)

def test_contract_statements_locked():
    raw_json = base64.b64decode(CONTRACT_STATEMENTS_B64).decode("utf-8")
    assert raw_json == CONTRACT_STATEMENTS_JSON, "CONTRACT_STATEMENTS_JSON was modified"
    locked = json.loads(raw_json)
    for actual, expected, keys_msg, item_msg in (
        (PARAMS, {p["name"]: p["value"] for p in locked["params"]}, "locked PARAMS keys were modified", "locked param %s was modified"),
        (INIT, {v["name"]: v["init"] for v in locked["vars"]}, "locked INIT keys were modified", "locked INIT %s was modified"),
    ):
        assert set(actual) == set(expected), keys_msg
        for name, exp_v in expected.items():
            assert type(actual[name]) is type(exp_v) and actual[name] == exp_v, item_msg % name
    assert DOMAIN == {
        v["name"]: ("int", v["min"], v["max"]) if v["type"] == "int" else ("bool",) if v["type"] == "bool" else ("enum", tuple(v["values"]))
        for v in locked["vars"]
    }, "locked DOMAIN was modified"
    assert set(ACTIONS) == {a["id"] for a in locked["actions"]}, "locked ACTIONS keys were modified"
    src_lines_of = lambda fn: [ln.strip() for ln in inspect.getsource(fn).splitlines() if ln.strip()]  # noqa: E731
    for act in locked["actions"]:
        g_fn, e_fn = ACTIONS[act["id"]]
        gl = src_lines_of(g_fn)
        assert len(gl) == 2 and gl[1] == "return " + act["guardPy"], "locked action guard %s was modified" % act["id"]
        exp_eff = ["return {"] + ["%s: _fit(%s, %s)," % (json.dumps(e["var"]), json.dumps(e["var"]), e["py"]) for e in act["effects"]] + ["}"]
        assert src_lines_of(e_fn)[1:] == exp_eff, "locked action effects %s was modified" % act["id"]
    by_kind = {"state": STATE_INVARIANTS, "step": STEP_INVARIANTS, "terminal": TERMINAL_INVARIANTS}
    for kind, table in by_kind.items():
        assert set(table) == {inv["id"] for inv in locked["invariants"] if inv["kind"] == kind}, "locked %s invariant table was modified" % kind
    for inv in locked["invariants"]:
        sl = src_lines_of(by_kind[inv["kind"]][inv["id"]])
        assert len(sl) == 2 and sl[1] == "return " + inv["py"], "locked invariant %s was modified" % inv["id"]
    assert ContractMachine.TestCase.settings.max_examples == 120, "locked ContractMachine max_examples was modified"
    src_lines = Path(__file__).read_text(encoding="utf-8").replace("\\r\\n", "\\n").split("\\n")
    assert [i for i, ln in enumerate(src_lines) if ln.startswith("# CONTRACT_SHA256:")] == [0], "test_model.py must have a single # CONTRACT_SHA256 header on line 1"
    m = re.match(r"^# CONTRACT_SHA256: ([0-9a-f]{64})$", src_lines[0])
    assert m is not None, "invalid # CONTRACT_SHA256 header format"
    header_digest = m.group(1)
    assert hashlib.sha256("\\n".join(src_lines[1:]).encode("utf-8")).hexdigest() == header_digest, "locked test_model.py file was modified"
    spec_md = Path(__file__).with_name("SPEC.md")
    if spec_md.exists():
        spec_lines = spec_md.read_text(encoding="utf-8").replace("\\r\\n", "\\n").split("\\n")
        d_idxs = [i for i, ln in enumerate(spec_lines) if ln.startswith("Contract digest:")]
        assert len(d_idxs) == 1, "SPEC.md must have a single Contract digest line"
        dm = re.match(r"^(Contract digest: \`)([0-9a-f]{16})(\`.*)$", spec_lines[d_idxs[0]])
        assert dm is not None and dm.group(2) == header_digest[:16], "SPEC.md Contract digest does not match test_model.py"
        spec_lines[d_idxs[0]] = dm.group(1) + "<CONTRACT_DIGEST>" + dm.group(3)
        assert hashlib.sha256("\\n".join(spec_lines).encode("utf-8")).hexdigest() == SPEC_MD_SHA256, "SPEC.md content was modified"

@pytest.mark.parametrize("world", all_worlds(), ids=lambda w: "-".join("yes" if b else "no" for b in w) or "single-world")
def test_bounded_search_matches_solver(world):
    if not SEARCH_WAS_COMPLETE:
        pytest.skip("the solver hit its state limit; there is no complete result to compare with")
    violated, states = bounded_search(world)
    assert violated == {iid for iid, worlds in KNOWN_VIOLATIONS.items() if world in worlds}
    assert states == EXPECTED_STATES[world]`,
    ...(cxs.length ? [`
@pytest.mark.parametrize("cx", COUNTEREXAMPLES, ids=lambda cx: cx["invariant"])
def test_counterexample_reproduces(cx):
    model = ReferenceModel(cx["world"])
    assert model.state == cx["states"][0]
    prev = dict(model.state)
    for aid, expected in zip(cx["actions"], cx["states"][1:]):
        prev = dict(model.state)
        model.step(aid)
        assert model.state == expected
    iid = cx["invariant"]
    if cx["kind"] == "terminal":
        assert model.is_terminal()
    holds = (
        _holds(STEP_INVARIANTS[iid], prev, model.state, cx["actions"][-1], PARAMS, model.A)
        if cx["kind"] == "step"
        else _holds((TERMINAL_INVARIANTS if cx["kind"] == "terminal" else STATE_INVARIANTS)[iid], model.state, PARAMS, model.A)
    )
    assert not holds, "the run no longer violates %s" % iid`] : []),
    '',
  ];
  return lines.filter((l) => l !== null).join('\n');
}
