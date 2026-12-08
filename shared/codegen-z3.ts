import type { VerifyOptions } from './types.ts';
import type { BaseSnapshot } from './codegen-spec.ts';
import { eachIRExpr, isInitExpr } from './ir.ts';
import { stringLiterals, parse } from './expr.ts';
import { isNonlinear, header, oneLine, pyStr, pyVal, pyDict, toZ3, pyName, comment, pyTuple } from './codegen-expressions.ts';
import { MAX_STATES } from './solver.ts';

export const Z3_SYMBOLIC_BUDGET_S = 20;

const Z3_RUNTIME = `def show(name, value):
    return NAMES[value] if name in ENUM_VARS else value

def concrete(expr):
    v = simplify(_z(expr))
    if is_true(v) or is_false(v):
        return is_true(v)
    if is_int_value(v):
        return v.as_long()
    if is_rational_value(v) and v.denominator_as_long() == 1:
        return v.numerator_as_long()
    if is_bool(v):
        s = Solver()
        s.add(v)
        return s.check() == sat
    raise RuntimeError("could not evaluate %s" % v)

INIT = {name: concrete(expr) for name, expr in INIT_EXPRS.items()}

class TooHard(Exception):
    pass

def set_world(world):
    A.clear()
    A.update({k: BoolVal(v) for k, v in {**FIXED, **world}.items()})

def check_world_symbolic(world, deadline):
    set_world(world)
    solver = Solver()
    states, acts = [new_state(0)], []
    solver.add(init(states[0]))
    found, found_errors, taint = {}, {}, []
    evaluated = {iid for iid, _ in STATE_INVARIANTS}
    saw_terminal = saw_transition = range_clipped = exhausted_early = False

    def ask(cond):
        rem = deadline - time.monotonic()
        if rem <= 0:
            raise TooHard("budget of %gs used up" % SYMBOLIC_BUDGET_S)
        solver.set("timeout", max(1, int(rem * 1000)))
        solver.push()
        solver.add(cond)
        out = solver.check()
        model = solver.model() if out == sat else None
        solver.pop()
        if out == unknown:
            raise TooHard(solver.reason_unknown())
        return model

    def witness(m, upto):
        def val(term):
            return concrete(m.evaluate(term, model_completion=True))

        return {"actions": [NAMES[val(a)] for a in acts[:upto]], "final": {n: show(n, val(t)) for n, t in states[upto].items()}}

    def probe(group, args, upto, when=None):
        candidates = []
        scope = [] if when is None else [when]
        for iid, holds in group:
            defined = INV_DEFINED[iid](*args) if iid in INV_DEFINED else None
            if iid not in found:
                candidates.append((iid, False, And(*scope, *([] if defined is None else [defined]), Not(holds(*args)))))
            if defined is not None and iid not in found_errors:
                candidates.append((iid, True, And(*scope, Not(defined))))
        while candidates:
            m = ask(Or([cond for _, _, cond in candidates]))
            if m is None:
                break
            remaining = []
            for iid, is_error, cond in candidates:
                if is_true(m.evaluate(cond, model_completion=True)):
                    (found_errors if is_error else found)[iid] = witness(m, upto)
                    if is_error:
                        taint.append("invariant %s cannot be evaluated" % iid)
                else:
                    remaining.append((iid, is_error, cond))
            candidates = remaining

    for k in range(DEPTH + 1):
        if ACTION_FAULTS and not taint:
            faults = [(aid, f(states[k])) for aid, f in ACTION_FAULTS]
            m = ask(Or([cond for _, cond in faults]))
            if m is not None:
                aid = next(aid for aid, cond in faults if is_true(m.evaluate(cond, model_completion=True)))
                taint.append("action %s cannot be evaluated" % aid)
        if not range_clipped and ACTION_CLIPS and ask(Or(BoolVal(False), *[c(states[k]) for _, c in ACTION_CLIPS])) is not None:
            range_clipped = True
        probe(STATE_INVARIANTS, (states[k],), k)
        if TERMINAL_INVARIANTS:
            probe(TERMINAL_INVARIANTS, (states[k],), k, is_terminal(states[k]))
        if TERMINAL_INVARIANTS and not saw_terminal and (
            any(iid in found or iid in found_errors for iid, _ in TERMINAL_INVARIANTS) or ask(is_terminal(states[k])) is not None
        ):
            saw_terminal = True
            evaluated.update(iid for iid, _ in TERMINAL_INVARIANTS)
        if k == DEPTH:
            break
        states.append(new_state(k + 1))
        acts.append(Int("action@" + str(k)))
        solver.add(trans(states[k], states[k + 1], acts[k]))
        if ask(BoolVal(True)) is None:
            exhausted_early = True
            break
        if STEP_INVARIANTS and not saw_transition:
            saw_transition = True
            evaluated.update(iid for iid, _ in STEP_INVARIANTS)
        probe(STEP_INVARIANTS, (states[k], states[k + 1], acts[k]), k + 1)
    wk = tuple(world[k] for k in OPEN)
    return {
        "found": found, "errors": found_errors, "evaluated": evaluated, "truncated": False, "taint": taint,
        "depth_limited": not exhausted_early and (wk in DEPTH_LIMITED_WORLDS or wk in TRUNCATED_WORLDS),
        "range_clipped": range_clipped, "horizon": "symbolic" if exhausted_early else "recorded", "inductive": {},
    }

def check_world_kinduction(world, bmc_run, deadline, max_k=INDUCTIVE_MAX_K, per_check_ms=INDUCTIVE_CHECK_MS):
    if bmc_run["taint"] or bmc_run["range_clipped"]:
        return {}
    set_world(world)
    def ok_inv(iid, need_eval=False):
        return iid not in bmc_run["found"] and iid not in bmc_run["errors"] and (not need_eval or iid in bmc_run["evaluated"])

    h_state = [(iid, fn) for iid, fn in STATE_INVARIANTS if ok_inv(iid)]
    h_step = [(iid, fn) for iid, fn in STEP_INVARIANTS if ok_inv(iid, True)]
    h_term = [(iid, fn) for iid, fn in TERMINAL_INVARIANTS if ok_inv(iid, True)]
    if not (h_state or h_step or h_term):
        return {}

    def is_unsat(solver, cond):
        remaining = int((deadline - time.monotonic()) * 1000)
        if remaining <= 0:
            return False
        solver.set("timeout", min(per_check_ms, remaining))
        solver.push()
        solver.add(cond)
        out = solver.check()
        solver.pop()
        return out == unsat

    def state_safe(solver, s):
        return (
            (not ACTION_FAULTS or is_unsat(solver, Or(*[f(s) for _, f in ACTION_FAULTS])))
            and (not ACTION_CLIPS or is_unsat(solver, Or(*[c(s) for _, c in ACTION_CLIPS])))
            and all(is_unsat(solver, Not(INV_DEFINED[iid](s))) for iid, _ in STATE_INVARIANTS if iid in INV_DEFINED)
            and all(is_unsat(solver, And(is_terminal(s), Not(INV_DEFINED[iid](s)))) for iid, _ in TERMINAL_INVARIANTS if iid in INV_DEFINED)
        )

    def step_safe(solver, p, s, a):
        return all(is_unsat(solver, Not(INV_DEFINED[iid](p, s, a))) for iid, _ in STEP_INVARIANTS if iid in INV_DEFINED)

    def base_ok(steps_needed):
        if steps_needed <= DEPTH:
            return True
        base, bs, ba = Solver(), [new_state("b%d" % i) for i in range(steps_needed + 1)], [Int("ba@%d" % i) for i in range(steps_needed)]
        base.add(init(bs[0]))
        for i in range(steps_needed + 1):
            if (
                not state_safe(base, bs[i])
                or any(not is_unsat(base, Not(fn(bs[i]))) for _, fn in h_state)
                or any(not is_unsat(base, And(is_terminal(bs[i]), Not(fn(bs[i])))) for _, fn in h_term)
            ):
                return False
            if i < steps_needed:
                base.add(trans(bs[i], bs[i + 1], ba[i]))
                if not step_safe(base, bs[i], bs[i + 1], ba[i]) or any(not is_unsat(base, Not(fn(bs[i], bs[i + 1], ba[i]))) for _, fn in h_step):
                    return False
        return True

    proven, all_holding = {}, {iid for iid, _ in h_state + h_step + h_term}
    for k in range(1, max_k + 1):
        if not base_ok(k - 1):
            break
        act_state, act_step = list(h_state), list(h_step)
        while True:
            solver = Solver()
            ks, ka = [new_state("k%d_%d" % (k, i)) for i in range(k + 1)], [Int("ka@%d_%d" % (k, i)) for i in range(k)]
            for s in ks:
                solver.add(domain(s))
            for i in range(k):
                solver.add(trans(ks[i], ks[i + 1], ka[i]))
                for _, fn in act_state:
                    solver.add(fn(ks[i]))
                if i < k - 1:
                    for _, fn in act_step:
                        solver.add(fn(ks[i], ks[i + 1], ka[i]))
            if not all(state_safe(solver, ks[i]) for i in range(k + 1)) or not all(step_safe(solver, ks[i], ks[i + 1], ka[i]) for i in range(k)):
                break
            next_state = [(iid, fn) for iid, fn in act_state if is_unsat(solver, Not(fn(ks[k])))]
            next_step = [(iid, fn) for iid, fn in act_step if is_unsat(solver, Not(fn(ks[k - 1], ks[k], ka[k - 1])))]
            if len(next_state) == len(act_state) and len(next_step) == len(act_step):
                for iid, _ in act_state + act_step:
                    proven.setdefault(iid, k)
                for iid, fn in h_term:
                    if is_unsat(solver, And(is_terminal(ks[k]), Not(fn(ks[k])))):
                        proven.setdefault(iid, k)
                break
            act_state, act_step = next_state, next_step
        if all_holding.issubset(proven):
            break
    return proven

def check_world_explicit(world):
    set_world(world)
    names = list(INIT)
    def lift(key):
        return {n: _z(v) for n, v in zip(names, key)}

    # Specialize the same Z3 predicates to this world once. Memoize each ground
    # evaluation by just the state coordinates remaining in its simplified AST.
    symbols = new_state("explicit")
    indices = {symbols[n].get_id(): i for i, n in enumerate(names)}
    def specialize(expr):
        expr = simplify(_z(expr))
        terms = get_vars(expr)
        positions = [indices[t.get_id()] for t in terms]
        @lru_cache(maxsize=1024)
        def evaluate(values):
            return concrete(substitute(expr, *zip(terms, map(_z, values))))
        return lambda key: evaluate(tuple(key[i] for i in positions))

    actions = [(aid, specialize(en(symbols)), {n: specialize(v) for n, v in eff(symbols).items()})
               for aid, en, eff in ACTIONS]
    faults = [(aid, specialize(f(symbols))) for aid, f in ACTION_FAULTS]
    clips = [specialize(c(symbols)) for _, c in ACTION_CLIPS]
    root = tuple(INIT[n] for n in names)
    parent, found, found_errors, evaluated, taint = {root: None}, {}, {}, set(), []
    truncated = depth_limited = range_clipped = False

    def record(bucket, iid, key, extra=None):
        actions, final = ([] if extra is None else [extra[0]]), (key if extra is None else extra[1])
        while parent[key] is not None:
            key, aid = parent[key]
            actions.append(aid)
        bucket[iid] = {"actions": actions[::-1], "final": {n: show(n, v) for n, v in zip(names, final)}}

    def check_inv(iid, holds, args, key, extra=None):
        evaluated.add(iid)
        if iid in INV_DEFINED and not concrete(INV_DEFINED[iid](*args)):
            if iid not in found_errors:
                record(found_errors, iid, key, extra)
                taint.append("invariant %s cannot be evaluated" % iid)
        elif iid not in found and not concrete(holds(*args)):
            record(found, iid, key, extra)

    for iid, holds in STATE_INVARIANTS:
        check_inv(iid, holds, (lift(root),), root)
    frontier = [root]
    for depth in range(DEPTH + 1):
        if not frontier:
            break
        if depth == DEPTH:
            depth_limited = True
        upcoming = []
        for key in frontier:
            s = lift(key)
            for aid, fault in faults:
                if not taint and fault(key):
                    taint.append("action %s cannot be evaluated" % aid)
            if not range_clipped and any(c(key) for c in clips):
                range_clipped = True
            succs = []
            for aid, enabled, effects in actions:
                if enabled(key):
                    succs.append((aid, tuple(effects[n](key) if n in effects else v for n, v in zip(names, key))))
            if TERMINAL_INVARIANTS and not succs and concrete(is_terminal(s)):
                for iid, holds in TERMINAL_INVARIANTS:
                    check_inv(iid, holds, (s,), key)
            if depth == DEPTH:
                continue
            for aid, after in succs:
                for iid, holds in STEP_INVARIANTS:
                    check_inv(iid, holds, (s, lift(after), E(aid)), key, (aid, after))
                if after in parent:
                    continue
                if len(parent) >= MAX_EXPLICIT_STATES:
                    truncated = True
                    continue
                parent[after] = (key, aid)
                for iid, holds in STATE_INVARIANTS:
                    check_inv(iid, holds, (lift(after),), after)
                upcoming.append(after)
        frontier = upcoming
    return {
        "found": found, "errors": found_errors, "evaluated": evaluated, "truncated": truncated, "taint": taint,
        "depth_limited": depth_limited and not truncated, "range_clipped": range_clipped, "horizon": "rederived", "inductive": {},
    }

def check_world(world, mode, deadline, force_inductive=False):
    if mode in ("symbolic", "inductive"):
        try:
            run = check_world_symbolic(world, deadline)
            if not ASSUMPTIONS_TRUNCATED and not run["taint"] and not run["range_clipped"] and (force_inductive or run["depth_limited"] or run["truncated"]):
                ind = check_world_kinduction(world, run, deadline)
                if ind:
                    run["inductive"] = ind
                    holding = [iid for iid in EXPECTED if iid not in run["found"] and iid not in run["errors"]]
                    if holding and all(iid in ind for iid in holding):
                        run["depth_limited"], run["horizon"] = False, "k-inductive"
            return run, ("inductive" if run["inductive"] else "symbolic")
        except TooHard as exc:
            print("  symbolic search gave up (%s); switching to explicit reachability" % exc)
    return check_world_explicit(world), "explicit"

def classify(runs):
    """Combine per-world results into one verdict per invariant (same rules as the explicit-state solver)."""
    verdicts = {}
    for inv_id in EXPECTED:
        hit = [inv_id in r["found"] for r in runs]
        err = [inv_id in r["errors"] for r in runs]
        evaluated = [inv_id in r["evaluated"] for r in runs]
        # A world backs a "holds" claim only when exhaustive or k-inductive, evaluated at least once, with zero taint and zero clipping.
        sound_holding = any(
            not hit[i] and not err[i] and evaluated[i] and not r["taint"] and not r["range_clipped"]
            and (inv_id in r["inductive"] or (not r["truncated"] and not r["depth_limited"]))
            for i, r in enumerate(runs)
        )
        any_unevaluated_holding = any(not hit[i] and not err[i] and not evaluated[i] for i in range(len(runs)))
        tainted_holding = any(not hit[i] and bool(r["taint"]) for i, r in enumerate(runs))
        inv_truncated = any(r["truncated"] and inv_id not in r["inductive"] for r in runs)
        inv_bounded = any((r["depth_limited"] and inv_id not in r["inductive"]) or r["range_clipped"] for r in runs)
        if any(err):
            verdicts[inv_id] = ("incomplete" if ASSUMPTIONS_TRUNCATED else "broken") if any(hit) and not sound_holding else "error"
        elif all(hit):
            verdicts[inv_id] = "incomplete" if ASSUMPTIONS_TRUNCATED else "broken"
        elif any(hit):
            verdicts[inv_id] = "ambiguous" if sound_holding else ("incomplete" if ASSUMPTIONS_TRUNCATED else "broken")
        elif tainted_holding:
            verdicts[inv_id] = "error"
        elif inv_truncated or ASSUMPTIONS_TRUNCATED:
            verdicts[inv_id] = "incomplete"
        elif inv_bounded:
            verdicts[inv_id] = "bounded"
        elif any_unevaluated_holding:
            verdicts[inv_id] = "incomplete"
        else:
            verdicts[inv_id] = "proven"
    return verdicts


def consistent(verdict, expected, independent=False, iid=None):
    """Only accept stronger conclusions when their assumptions and domains are fully covered."""
    if verdict == expected:
        return True
    if ASSUMPTIONS_TRUNCATED:
        return False
    clean = not RANGE_CLIPPED_WORLDS
    if expected == "broken":
        return verdict == "ambiguous" and iid in PARTIALLY_BROKEN and independent and clean
    if expected == "bounded":
        return verdict in ("proven", "ambiguous") and clean and (not TRUNCATED_WORLDS or independent)
    return expected == "incomplete" and (verdict in ("bounded", "broken") or (verdict in ("proven", "ambiguous") and independent and clean))

def main():
    force_ind = "--inductive" in sys.argv
    mode = "inductive" if force_ind else "explicit" if "--explicit" in sys.argv else "symbolic" if "--symbolic" in sys.argv else DEFAULT_MODE
    worlds = [dict(zip(OPEN, bits)) for bits in itertools.product([False, True], repeat=len(OPEN))]
    runs, used = [], set()
    search_end = time.monotonic() + len(worlds) * SYMBOLIC_BUDGET_S
    for index, world in enumerate(worlds):
        now = time.monotonic()
        # Share the remaining wall time, reserving half each slice for explicit fallback.
        deadline = now + max(0, search_end - now) / (2 * (len(worlds) - index))
        print("world: " + (", ".join("%s=%s" % (k, "yes" if v else "no") for k, v in world.items()) or "all assumptions answered"))
        run, strategy = check_world(world, mode, deadline, force_inductive=force_ind)
        runs.append(run)
        used.add(strategy)
        for reason in run["taint"][:1]:
            print("  TAINTED  %s: nothing in this world is certified as holding" % reason)
        if run["depth_limited"]:
            print("  BOUNDED  states remain at depth %d (%s horizon): holds below means no violation within %d steps" % (DEPTH, run["horizon"], DEPTH))
        if run["range_clipped"]:
            print("  BOUNDED  an integer effect was blocked by its declared range or non-integer result: holds below is bounded, not proven")
        for iid in EXPECTED:
            for kind, bucket in (("VIOLATED", run["found"]), ("ERROR   ", run["errors"])):
                if iid in bucket:
                    cx = bucket[iid]
                    print("  %s %s%s after %d step(s): %s" % (kind, iid, "" if kind == "VIOLATED" else " (undefined)", len(cx["actions"]), " > ".join(cx["actions"]) or "(initial state)"))
                    print("           final state: %s" % json.dumps(cx["final"], sort_keys=True))
            if iid not in run["found"] and iid not in run["errors"]:
                print(
                    "  PROVEN (%d-inductive, unbounded)  %s" % (run["inductive"][iid], iid) if iid in run["inductive"]
                    else "  VACUOUS (never evaluated)  %s" % iid if iid not in run["evaluated"] else "  holds    %s" % iid
                )
    verdicts, ind_sum = classify(runs), {}
    if not ASSUMPTIONS_TRUNCATED:
        for iid in EXPECTED:
            hold = [r for r in runs if iid not in r["found"] and iid not in r["errors"]]
            if hold and all(iid in r["inductive"] for r in hold):
                ind_sum[iid] = max(r["inductive"][iid] for r in hold)
    def agrees_with_record(iid):
        holding = [r for r in runs if iid not in r["found"] and iid not in r["errors"]]
        independent = bool(holding) and all(iid in r["inductive"] or r["horizon"] == "symbolic" for r in holding)
        return consistent(verdicts[iid], EXPECTED[iid], independent, iid)

    agrees = all(agrees_with_record(iid) for iid in EXPECTED)
    stronger = sorted(iid for iid in EXPECTED if verdicts[iid] != EXPECTED[iid] and agrees_with_record(iid))
    print()
    for iid, verdict in verdicts.items():
        mark = "ok" if verdict == EXPECTED[iid] else "ok (stronger than the recorded %s)" % EXPECTED[iid] if iid in stronger else "MISMATCH (explicit-state solver said %s)" % EXPECTED[iid]
        vlabel = "PROVEN (%d-inductive, unbounded)" % ind_sum[iid] if verdict == "proven" and iid in ind_sum else verdict.upper()
        print("%-34s %-40s %s" % (vlabel, iid, mark))
    bounded_w, clipped_w = sum(1 for r in runs if r["depth_limited"]), sum(1 for r in runs if r["range_clipped"])
    vacuous = sorted(iid for iid in EXPECTED if any(iid not in r["found"] and iid not in r["errors"] and iid not in r["evaluated"] for r in runs))
    horizon = sorted({r["horizon"] for r in runs})
    payload = {
        "verdicts": verdicts, "expected": EXPECTED, "agrees": agrees, "depth": DEPTH, "worlds": len(worlds),
        "strategies": sorted(used), "truncated": any(r["truncated"] for r in runs), "assumptions_truncated": ASSUMPTIONS_TRUNCATED,
        "depth_limited_worlds": bounded_w, "range_clipped_worlds": clipped_w, "tainted_worlds": sum(1 for r in runs if r["taint"]),
        "vacuous": vacuous, "horizon": horizon, "inductive": ind_sum, "stronger_than_recorded": stronger,
    }
    print("RESULT " + json.dumps(payload, sort_keys=True))
    if ASSUMPTIONS_TRUNCATED:
        print("note: more than 6 open assumptions were truncated; omitted assumption worlds are not covered, so INCOMPLETE is not a proof")
    if bounded_w:
        print("note: %d of %d world(s) stop at the depth bound of %d steps: BOUNDED means no violation within that horizon, not a proof" % (bounded_w, len(worlds), DEPTH))
        if "recorded" in horizon:
            print("note: the symbolic strategy takes that horizon from the explicit-state record; run with --explicit to re-derive it")
    if clipped_w:
        print("note: %d of %d world(s) clipped an int/enum effect (out-of-domain or non-integer): BOUNDED means blocked transitions may hide violations, not a proof" % (clipped_w, len(worlds)))
    proved = [iid for iid in stronger if verdicts[iid] in ("proven", "ambiguous")]
    if proved:
        print("note: Z3 proved %s outright where the explicit-state search was only depth-bounded" % ", ".join(proved))
    return 0 if agrees else 1

if __name__ == "__main__":
    sys.exit(main())
`;

export function renderZ3({ ir, result, open, fixed, status, worldKey }: Pick<BaseSnapshot, 'ir' | 'result' | 'open' | 'fixed' | 'status' | 'worldKey'>, opts: VerifyOptions) {
  const sources: string[] = [];
  eachIRExpr(ir, (src) => sources.push(src));
  const names: string[] = [];
  const intern = (s: string) => { if (!names.includes(s)) names.push(s); };
  for (const v of ir.vars) if (v.type === 'enum') v.values.forEach(intern);
  for (const a of ir.actions) intern(a.id);
  for (const src of sources) for (const lit of stringLiterals(parse(src))) intern(lit);
  const mode = sources.some((src) => isNonlinear(src, ir)) ? 'explicit' : 'symbolic';

  const lines: (string | null)[] = [
    '#!/usr/bin/env python3',
    ...header([
      `${oneLine(ir.title)}: bounded model check with Z3.`,
      '',
      'Generated by Claude Proof from the declarative transition-system IR. This is',
      'an independent re-check: the JavaScript solver enumerates states explicitly,',
      'this script unrolls the same transition relation symbolically.',
      '',
      '    pip install z3-solver',
      '    python model_z3.py [--symbolic | --explicit | --inductive]',
      '',
      'Strategies over the same Z3 encoding of guards, effects and invariants:',
      '  symbolic   bounded model checking (DEPTH steps) plus sound k-induction (k=1..3)',
      '             when a world is depth- or state-capped. Best for linear arithmetic.',
      '  inductive  always runs k-induction (k=1..3) over arbitrary domain-valid states',
      '             to prove invariants unboundedly when possible.',
      '  explicit   forward reachability: Z3 evaluates the transition relation on',
      '             concrete states. Always terminates, whatever the arithmetic.',
      `Default here: ${mode}${mode === 'explicit' ? ' (the model multiplies or divides by state variables, which SMT solvers handle poorly)' : ', falling back to explicit if the solver gives up'}.`,
      '',
      'Verdicts: "proven" needs either exhaustive closure or a sound k-induction proof',
      'with zero runtime evaluation errors and zero range/domain clipping. A world that',
      'stops at DEPTH without an inductive proof gives "bounded" (not a proof).',
      '',
      'Exit status 0: Z3 reaches (or soundly upgrades via k-induction) the verdicts',
      'recorded in EXPECTED. 1: soundness discrepancy or mismatch.',
    ]),
    `import itertools, json, sys, time
from functools import lru_cache
from z3 import substitute
from z3.z3util import get_vars
from z3 import (And, Bool, BoolVal, If, Int, IntVal, IsInt, Not, Or, RealVal, Solver, ToInt, ToReal,
                is_bool, is_expr, is_false, is_int_value, is_rational_value, is_true, sat, simplify, unknown, unsat)

DEPTH = ${result.depth}
DEFAULT_MODE = ${pyStr(mode)}
SYMBOLIC_BUDGET_S = ${Z3_SYMBOLIC_BUDGET_S / 2 ** open.length}
INDUCTIVE_MAX_K = 3
INDUCTIVE_CHECK_MS = 1500
MAX_EXPLICIT_STATES = ${opts?.maxStates ?? MAX_STATES}
NAMES = [${names.map(pyStr).join(', ')}]
CODE = {name: i for i, name in enumerate(NAMES)}
def E(name):
    return IntVal(CODE[name])


# -- expression helpers (same semantics as the Claude Proof expression DSL) --
def _z(x):
    if is_expr(x):
        return x
    if isinstance(x, bool):
        return BoolVal(x)
    return IntVal(x) if isinstance(x, int) else RealVal(repr(x))


def _real(x):
    x = _z(x)
    return ToReal(x) if x.is_int() else x


def _div(x, y):  # true division
    return _real(x) / _real(y)


def _floor(x):
    x = _z(x)
    return x if x.is_int() else ToInt(x)


def _ceil(x):
    x = _z(x)
    return x if x.is_int() else -ToInt(-x)


def _mod(x, y):  # floored modulo: the result takes the sign of the divisor
    return _z(x) - _z(y) * ToInt(_div(x, y))


def _ite(c, a, b):
    return If(_z(c), _z(a), _z(b))


def _eq(a, b):
    return _z(a) == _z(b)


def _nonzero(x):
    return _z(x) != 0


def _min(*xs):
    out = _z(xs[0])
    for x in xs[1:]:
        x = _z(x)
        out = If(x < out, x, out)
    return out


def _max(*xs):
    out = _z(xs[0])
    for x in xs[1:]:
        x = _z(x)
        out = If(x > out, x, out)
    return out


def _abs(x):
    x = _z(x)
    return If(x >= 0, x, -x)


def _fits_int(x, lo, hi):
    """The value is a whole number inside the variable's declared range."""
    x = _z(x)
    whole = IsInt(x) if x.is_real() else BoolVal(True)
    return And(whole, x >= lo, x <= hi)


def _fits_enum(x, names):
    x = _z(x)
    return Or([x == E(n) for n in names])


P = {`,
    ...ir.params.map((p) => `    ${pyStr(p.name)}: ${p.type === 'bool' ? `BoolVal(${pyVal(p.value)})` : `IntVal(${p.value})`},`),
    `}\nFIXED = ${pyDict(fixed)}\nOPEN = [${open.map(pyStr).join(', ')}]\nA = {}\n\ndef new_state(k):\n    return {`,
    ...ir.vars.map((v) => `        ${pyStr(v.name)}: ${v.type === 'bool' ? 'Bool' : 'Int'}(${pyStr(`${v.name}@`)} + str(k)),`),
    '    }\n\nINIT_EXPRS = {',
    ...ir.vars.map((v) =>
      `    ${pyStr(v.name)}: ${isInitExpr(v) ? toZ3(String(v.init), ir).code : v.type === 'enum' ? `E(${pyStr(v.init)})` : v.type === 'bool' ? `BoolVal(${pyVal(v.init)})` : `IntVal(${v.init})`},`),
    `}\nENUM_VARS = {${ir.vars.filter((v) => v.type === 'enum').map((v) => pyStr(v.name)).join(', ')}}\n\ndef init(s):\n    return And([_eq(s[n], e) for n, e in INIT_EXPRS.items()])\n\ndef domain(s):\n    return And(\n        BoolVal(True),`,
    ...ir.vars.flatMap((v) =>
      v.type === 'int' ? [`        s[${pyStr(v.name)}] >= ${v.min}, s[${pyStr(v.name)}] <= ${v.max},`]
        : v.type === 'enum' ? [`        _fits_enum(s[${pyStr(v.name)}], [${v.values.map(pyStr).join(', ')}]),`] : []),
    '    )\n',
  ];

  const byName = new Map(ir.vars.map((v) => [v.name, v]));
  const faultFns: [string, string][] = [], clipFns: [string, string][] = [];
  const fitExpr = (code: string, v: typeof ir.vars[number]) =>
    v.type === 'int' ? `_fits_int(${code}, ${v.min}, ${v.max})` : v.type === 'enum' ? `_fits_enum(${code}, [${v.values.map(pyStr).join(', ')}])` : null;
  const emitPred = (id: string, name: string, terms: string[], table: [string, string][]) => {
    if (!terms.length) return;
    table.push([id, name]);
    lines.push(`def ${name}(s):\n    return Or(BoolVal(False), ${terms.join(', ')})`);
  };
  for (const a of ir.actions) {
    const fn = pyName(a.id), guard = toZ3(a.guardExpr, ir);
    const effects = a.effects.map((eff) => ({ eff, z: toZ3(eff.expr, ir), v: byName.get(eff.var)! }));
    const enabledTerms = [
      ...(guard.def ? [guard.def] : []), guard.code,
      ...effects.flatMap(({ z, v }) => [z.def, fitExpr(z.code, v)].filter((x): x is string => Boolean(x))),
    ];
    lines.push(
      comment(`${a.label || a.id}${a.clauseId ? ` (rule ${a.clauseId})` : ''}`),
      `def enabled_${fn}(s):\n    return And(\n        BoolVal(True),\n${enabledTerms.map((t) => `        ${t},`).join('\n')}\n    )`,
      `def effects_${fn}(s):\n    return {${effects.map(({ eff, z }) => `${pyStr(eff.var)}: ${z.code}`).join(', ')}}`,
    );
    const faultTerms: string[] = guard.def ? [`Not(${guard.def})`] : [], clipTerms: string[] = [];
    const before = [guard.def, guard.code].filter(Boolean) as string[];
    for (const { z, v } of effects) {
      if (z.def) {
        faultTerms.push(`And(${[...before, `Not(${z.def})`].join(', ')})`);
        before.push(z.def);
      }
      const fit = fitExpr(z.code, v);
      if (fit) {
        clipTerms.push(`And(${[...before, `Not(${fit})`].join(', ')})`);
        before.push(fit);
      }
    }
    emitPred(a.id, `faults_${fn}`, faultTerms, faultFns);
    emitPred(a.id, `clips_${fn}`, clipTerms, clipFns);
  }

  lines.push(
    `ACTIONS = [${ir.actions.map((a) => `(${pyStr(a.id)}, enabled_${pyName(a.id)}, effects_${pyName(a.id)})`).join(', ')}]`,
    `ACTION_FAULTS = [${faultFns.map(([id, fn]) => `(${pyStr(id)}, ${fn})`).join(', ')}]`,
    `ACTION_CLIPS = [${clipFns.map(([id, fn]) => `(${pyStr(id)}, ${fn})`).join(', ')}]`,
    `def trans(s, s2, act):
    return Or([And(act == E(aid), en(s), *[_eq(s2[v], u.get(v, s[v])) for v in s]) for aid, en, eff in ACTIONS for u in (eff(s),)])

def is_terminal(s):
    return And(BoolVal(True), *[Not(en(s)) for _, en, _ in ACTIONS], *[Not(c(s)) for _, c in ACTION_CLIPS], *[Not(f(s)) for _, f in ACTION_FAULTS])`,
  );

  const groups: Record<'state' | 'step' | 'terminal', [string, string][]> = { state: [], step: [], terminal: [] };
  const defFns: [string, string][] = [];
  for (const inv of ir.invariants) {
    const z = toZ3(inv.expr, ir), fn = `inv_pred_${pyName(inv.id)}`, sig = inv.kind === 'step' ? 'p, s, act' : 's';
    groups[inv.kind].push([inv.id, fn]);
    lines.push(`def ${fn}(${sig}):\n    return ${z.def ? `And(${z.def}, ${z.code})` : `_z(${z.code})`}`);
    if (z.def) {
      const dfn = `inv_def_${pyName(inv.id)}`;
      defFns.push([inv.id, dfn]);
      lines.push(`def ${dfn}(${sig}):\n    return _z(${z.def})`);
    }
  }
  const worldList = (pred: (b: typeof result.branches[number]) => boolean) =>
    result.branches.filter(pred).map((b) => pyTuple(worldKey(b.assign).map(pyVal))).join(', ');
  const partialIds = result.invariants.filter((v) => v.status === 'broken' && v.brokenIn < v.branches).map((v) => pyStr(v.id));
  lines.push(
    ...(['state', 'step', 'terminal'] as const).map((k) => `${k.toUpperCase()}_INVARIANTS = [${groups[k].map(([id, fn]) => `(${pyStr(id)}, ${fn})`).join(', ')}]`),
    `INV_DEFINED = {${defFns.map(([id, fn]) => `${pyStr(id)}: ${fn}`).join(', ')}}`,
    `EXPECTED = ${pyDict(status)}`,
    `EXPECTED_IS_COMPLETE = ${result.complete ? 'True' : 'False'}`,
    `ASSUMPTIONS_TRUNCATED = ${result.assumptionsTruncated ? 'True' : 'False'}`,
    `DEPTH_LIMITED_WORLDS = [${worldList((b) => !b.truncated && !b.exhaustive)}]`,
    `TRUNCATED_WORLDS = [${worldList((b) => b.truncated)}]`,
    `RANGE_CLIPPED_WORLDS = [${worldList((b) => b.rangeClipped)}]`,
    `PARTIALLY_BROKEN = ${partialIds.length ? `{${partialIds.join(', ')}}` : 'set()'}\n`,
    Z3_RUNTIME,
  );
  return lines.filter((l) => l !== null).join('\n');
}
