// Static Python checker appended to the IR-specific Z3 definitions.
export const Z3_RUNTIME = `def show(name, value):
    """A stored value in the vocabulary of the spec."""
    return NAMES[value] if name in ENUM_VARS else value


def concrete(expr):
    """Evaluate a closed Z3 term to a Python bool or int."""
    value = simplify(_z(expr))
    if is_true(value):
        return True
    if is_false(value):
        return False
    if is_int_value(value):
        return value.as_long()
    if is_rational_value(value) and value.denominator_as_long() == 1:
        return value.numerator_as_long()
    if is_bool(value):  # not reduced by rewriting alone: decide it with the solver
        solver = Solver()
        solver.add(value)
        return solver.check() == sat
    raise RuntimeError("could not evaluate %s" % value)


# Concrete initial values (evaluated from INIT_EXPRS via Z3).
INIT = {name: concrete(expr) for name, expr in INIT_EXPRS.items()}


class TooHard(Exception):
    """The SMT solver gave up or ran out of budget."""


def set_world(world):
    A.clear()
    A.update({k: BoolVal(v) for k, v in {**FIXED, **world}.items()})


def check_world_symbolic(world):
    """Bounded model checking: unroll DEPTH steps, look for the shortest violation of each invariant."""
    set_world(world)
    deadline = time.monotonic() + SYMBOLIC_BUDGET_S
    solver = Solver()
    states = [new_state(0)]
    acts = []
    solver.add(init(states[0]))
    found = {}
    found_errors = {}
    evaluated = {iid for iid, _ in STATE_INVARIANTS}
    saw_terminal = False
    saw_transition = False
    taint = []
    range_clipped = False

    def ask(condition):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TooHard("budget of %ds used up" % SYMBOLIC_BUDGET_S)
        solver.set("timeout", max(1, int(remaining * 1000)))
        solver.push()
        solver.add(condition)
        outcome = solver.check()
        model = solver.model() if outcome == sat else None
        solver.pop()
        if outcome == unknown:
            raise TooHard(solver.reason_unknown())
        return model

    def witness(m, upto):
        value = lambda term: concrete(m.evaluate(term, model_completion=True))  # noqa: E731
        return {
            "actions": [NAMES[value(a)] for a in acts[:upto]],
            "final": {name: show(name, value(term)) for name, term in states[upto].items()},
        }

    def probe(inv_id, holds, args, upto, when=None):
        """A violation needs a state where the invariant is defined and false; an undefined one is an error."""
        defined = INV_DEFINED[inv_id](*args) if inv_id in INV_DEFINED else None
        scope = [] if when is None else [when]
        if inv_id not in found:
            m = ask(And(*scope, *([] if defined is None else [defined]), Not(holds(*args))))
            if m is not None:
                found[inv_id] = witness(m, upto)
        if defined is not None and inv_id not in found_errors:
            m = ask(And(*scope, Not(defined)))
            if m is not None:
                found_errors[inv_id] = witness(m, upto)
                taint.append("invariant %s cannot be evaluated" % inv_id)

    for k in range(DEPTH + 1):
        for action_id, faults in ACTION_FAULTS:
            if not taint and ask(faults(states[k])) is not None:
                taint.append("action %s cannot be evaluated" % action_id)
        if not range_clipped and ACTION_CLIPS:
            if ask(Or(BoolVal(False), *[clips(states[k]) for _, clips in ACTION_CLIPS])) is not None:
                range_clipped = True
        for inv_id, holds in STATE_INVARIANTS:
            probe(inv_id, holds, (states[k],), k)
        for inv_id, holds in TERMINAL_INVARIANTS:
            probe(inv_id, holds, (states[k],), k, is_terminal(states[k]))
        if TERMINAL_INVARIANTS and not saw_terminal:
            if any(iid in found or iid in found_errors for iid, _ in TERMINAL_INVARIANTS) or ask(is_terminal(states[k])) is not None:
                saw_terminal = True
                for iid, _ in TERMINAL_INVARIANTS:
                    evaluated.add(iid)
        if k == DEPTH:
            break
        states.append(new_state(k + 1))
        acts.append(Int("action@" + str(k)))
        solver.add(trans(states[k], states[k + 1], acts[k]))
        if STEP_INVARIANTS and not saw_transition:
            if ask(BoolVal(True)) is not None:
                saw_transition = True
                for iid, _ in STEP_INVARIANTS:
                    evaluated.add(iid)
        for inv_id, holds in STEP_INVARIANTS:
            probe(inv_id, holds, (states[k], states[k + 1], acts[k]), k + 1)
    # BMC cannot tell "the state space closed" from "the unrolling stopped": take the horizon
    # from the explicit-state record (run with --explicit to re-derive it independently).
    world_key = tuple(world[k] for k in OPEN)
    depth_limited = world_key in DEPTH_LIMITED_WORLDS or world_key in TRUNCATED_WORLDS
    return {"found": found, "errors": found_errors, "evaluated": evaluated, "truncated": False, "taint": taint, "depth_limited": depth_limited, "range_clipped": range_clipped, "horizon": "recorded", "inductive": {}}


def check_world_kinduction(world, bmc_run, max_k=INDUCTIVE_MAX_K, per_check_ms=INDUCTIVE_CHECK_MS):
    """Sound k-induction (k = 1..max_k) over arbitrary domain-valid states (no Init in step).

    Returns a dict mapping invariant id -> k for invariants proven unboundedly with zero
    runtime evaluation errors and zero range/domain clipping in both base and step.
    """
    if bmc_run["taint"] or bmc_run["range_clipped"]:
        return {}
    set_world(world)
    holding_state = [(iid, fn) for iid, fn in STATE_INVARIANTS if iid not in bmc_run["found"] and iid not in bmc_run["errors"]]
    # Never certify step/terminal invariants inductively unless BMC witnessed at least one reachable transition/terminal state.
    holding_step = [(iid, fn) for iid, fn in STEP_INVARIANTS if iid not in bmc_run["found"] and iid not in bmc_run["errors"] and iid in bmc_run["evaluated"]]
    holding_term = [(iid, fn) for iid, fn in TERMINAL_INVARIANTS if iid not in bmc_run["found"] and iid not in bmc_run["errors"] and iid in bmc_run["evaluated"]]
    if not holding_state and not holding_step and not holding_term:
        return {}

    def is_unsat(solver, cond):
        solver.set("timeout", per_check_ms)
        solver.push()
        solver.add(cond)
        outcome = solver.check()
        solver.pop()
        return outcome == unsat

    def base_ok(steps_needed, state_invs, step_invs, term_invs):
        # BMC already verified depths 0..DEPTH with zero faults, clips, or undefined invariants.
        if steps_needed <= DEPTH:
            return True
        base = Solver()
        bs = [new_state("b%d" % i) for i in range(steps_needed + 1)]
        ba = [Int("ba@%d" % i) for i in range(steps_needed)]
        base.add(init(bs[0]))
        for i in range(steps_needed + 1):
            for _, faults in ACTION_FAULTS:
                if not is_unsat(base, faults(bs[i])):
                    return False
            for _, clips in ACTION_CLIPS:
                if not is_unsat(base, clips(bs[i])):
                    return False
            for iid, _ in STATE_INVARIANTS:
                if iid in INV_DEFINED and not is_unsat(base, Not(INV_DEFINED[iid](bs[i]))):
                    return False
            for iid, fn in state_invs:
                if not is_unsat(base, Not(fn(bs[i]))):
                    return False
            for iid, _ in TERMINAL_INVARIANTS:
                if iid in INV_DEFINED and not is_unsat(base, And(is_terminal(bs[i]), Not(INV_DEFINED[iid](bs[i])))):
                    return False
            for iid, fn in term_invs:
                if not is_unsat(base, And(is_terminal(bs[i]), Not(fn(bs[i])))):
                    return False
            if i < steps_needed:
                base.add(trans(bs[i], bs[i + 1], ba[i]))
                for iid, _ in STEP_INVARIANTS:
                    if iid in INV_DEFINED and not is_unsat(base, Not(INV_DEFINED[iid](bs[i], bs[i + 1], ba[i]))):
                        return False
                for iid, fn in step_invs:
                    if not is_unsat(base, Not(fn(bs[i], bs[i + 1], ba[i]))):
                        return False
        return True

    proven = {}
    for k in range(1, max_k + 1):
        if not base_ok(k - 1, holding_state, holding_step, holding_term):
            break
        # Fixed-point (Houdini) refinement over state invariants that stay inductive together.
        active_state = list(holding_state)
        active_step = list(holding_step)
        while True:
            solver = Solver()
            ks = [new_state("k%d_%d" % (k, i)) for i in range(k + 1)]
            ka = [Int("ka@%d_%d" % (k, i)) for i in range(k)]
            for i in range(k + 1):
                solver.add(domain(ks[i]))
            for i in range(k):
                solver.add(trans(ks[i], ks[i + 1], ka[i]))
                for _, fn in active_state:
                    solver.add(fn(ks[i]))
                if i < k - 1:
                    for _, fn in active_step:
                        solver.add(fn(ks[i], ks[i + 1], ka[i]))
            # Safety side-conditions: zero action faults, zero clipping, zero undefined invariants.
            safe = True
            for i in range(k + 1):
                if ACTION_FAULTS and not is_unsat(solver, Or(*[f(ks[i]) for _, f in ACTION_FAULTS])):
                    safe = False
                    break
                if ACTION_CLIPS and not is_unsat(solver, Or(*[c(ks[i]) for _, c in ACTION_CLIPS])):
                    safe = False
                    break
                for iid, _ in STATE_INVARIANTS:
                    if iid in INV_DEFINED and not is_unsat(solver, Not(INV_DEFINED[iid](ks[i]))):
                        safe = False
                        break
                if not safe:
                    break
                for iid, _ in TERMINAL_INVARIANTS:
                    if iid in INV_DEFINED and not is_unsat(solver, And(is_terminal(ks[i]), Not(INV_DEFINED[iid](ks[i])))):
                        safe = False
                        break
                if not safe:
                    break
            if safe:
                for i in range(k):
                    for iid, _ in STEP_INVARIANTS:
                        if iid in INV_DEFINED and not is_unsat(solver, Not(INV_DEFINED[iid](ks[i], ks[i + 1], ka[i]))):
                            safe = False
                            break
                    if not safe:
                        break
            if not safe:
                active_state = []
                active_step = []
                break
            next_state = [(iid, fn) for iid, fn in active_state if is_unsat(solver, Not(fn(ks[k])))]
            next_step = [(iid, fn) for iid, fn in active_step if is_unsat(solver, Not(fn(ks[k - 1], ks[k], ka[k - 1])))]
            if len(next_state) == len(active_state) and len(next_step) == len(active_step):
                for iid, _ in active_state:
                    proven.setdefault(iid, k)
                for iid, _ in active_step:
                    proven.setdefault(iid, k)
                for iid, fn in holding_term:
                    if is_unsat(solver, And(is_terminal(ks[k]), Not(fn(ks[k])))):
                        proven.setdefault(iid, k)
                break
            active_state = next_state
            active_step = next_step
        all_holding = {iid for iid, _ in holding_state + holding_step + holding_term}
        if all_holding.issubset(proven):
            break
    return proven


def check_world_explicit(world):
    """Forward reachability to DEPTH; Z3 evaluates guards, effects and invariants on concrete states."""
    set_world(world)
    names = list(INIT)
    lift = lambda key: {n: _z(v) for n, v in zip(names, key)}  # noqa: E731
    root = tuple(INIT[n] for n in names)
    parent = {root: None}
    found = {}
    found_errors = {}
    evaluated = set()
    taint = []
    truncated = False
    depth_limited = False
    range_clipped = False

    def record(bucket, inv_id, key, extra=None):
        actions = [] if extra is None else [extra[0]]
        final = key if extra is None else extra[1]
        while parent[key] is not None:
            key, action_id = parent[key]
            actions.append(action_id)
        bucket[inv_id] = {"actions": actions[::-1], "final": {n: show(n, v) for n, v in zip(names, final)}}

    def check_inv(inv_id, holds, args, key, extra=None):
        evaluated.add(inv_id)
        if inv_id in INV_DEFINED and not concrete(INV_DEFINED[inv_id](*args)):
            if inv_id not in found_errors:
                record(found_errors, inv_id, key, extra)
                taint.append("invariant %s cannot be evaluated" % inv_id)
        elif inv_id not in found and not concrete(holds(*args)):
            record(found, inv_id, key, extra)

    for inv_id, holds in STATE_INVARIANTS:
        check_inv(inv_id, holds, (lift(root),), root)
    frontier = [root]
    for depth in range(DEPTH + 1):
        if not frontier:
            break  # the reachable state space closed: this world is exhaustive
        if depth == DEPTH:
            depth_limited = True  # states remain at the bound: longer runs are not covered
        upcoming = []
        for key in frontier:
            s = lift(key)
            successors = []
            for action_id, faults in ACTION_FAULTS:
                if not taint and concrete(faults(s)):
                    taint.append("action %s cannot be evaluated" % action_id)
            if not range_clipped:
                for _, clips in ACTION_CLIPS:
                    if concrete(clips(s)):
                        range_clipped = True
                        break
            for action_id, enabled, effects in ACTIONS:
                if concrete(enabled(s)):
                    updates = effects(s)
                    successors.append((action_id, tuple(concrete(updates[n]) if n in updates else v for n, v in zip(names, key))))
            if not successors and concrete(is_terminal(s)):
                for inv_id, holds in TERMINAL_INVARIANTS:
                    check_inv(inv_id, holds, (s,), key)
            if depth == DEPTH:
                continue
            for action_id, after in successors:
                for inv_id, holds in STEP_INVARIANTS:
                    check_inv(inv_id, holds, (s, lift(after), E(action_id)), key, (action_id, after))
                if after in parent:
                    continue
                if len(parent) >= MAX_EXPLICIT_STATES:
                    truncated = True
                    continue
                parent[after] = (key, action_id)
                for inv_id, holds in STATE_INVARIANTS:
                    check_inv(inv_id, holds, (lift(after),), after)
                upcoming.append(after)
        frontier = upcoming
    return {"found": found, "errors": found_errors, "evaluated": evaluated, "truncated": truncated, "taint": taint, "depth_limited": depth_limited and not truncated, "range_clipped": range_clipped, "horizon": "rederived", "inductive": {}}


def check_world(world, mode, force_inductive=False):
    if mode in ("symbolic", "inductive"):
        try:
            run = check_world_symbolic(world)
            if not ASSUMPTIONS_TRUNCATED and not run["taint"] and not run["range_clipped"] and (force_inductive or run["depth_limited"] or run["truncated"]):
                ind = check_world_kinduction(world, run)
                if ind:
                    run["inductive"] = ind
                    holding = [iid for iid in EXPECTED if iid not in run["found"] and iid not in run["errors"]]
                    if holding and all(iid in ind for iid in holding):
                        run["depth_limited"] = False
                        run["horizon"] = "k-inductive"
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


def consistent(verdict, expected, proved_inductively=False, inv_id=None):
    """Z3 may strengthen a bound only when soundly justified (never upgrading clipped or assumption-dropped worlds)."""
    if verdict == expected:
        return True
    if expected == "broken" and verdict == "ambiguous" and inv_id in PARTIALLY_BROKEN and proved_inductively and not RANGE_CLIPPED_WORLDS and not ASSUMPTIONS_TRUNCATED:
        return True
    if expected == "bounded" and verdict in ("proven", "ambiguous") and not RANGE_CLIPPED_WORLDS and not ASSUMPTIONS_TRUNCATED and (not TRUNCATED_WORLDS or proved_inductively):
        return True
    if expected == "incomplete" and verdict in ("proven", "ambiguous") and proved_inductively and not RANGE_CLIPPED_WORLDS and not ASSUMPTIONS_TRUNCATED:
        return True
    if expected == "incomplete" and verdict == "bounded" and not ASSUMPTIONS_TRUNCATED:
        return True
    if expected == "incomplete" and verdict == "broken" and not ASSUMPTIONS_TRUNCATED:
        return True
    return False


def main():
    force_inductive = "--inductive" in sys.argv
    mode = "inductive" if force_inductive else "explicit" if "--explicit" in sys.argv else "symbolic" if "--symbolic" in sys.argv else DEFAULT_MODE
    worlds = [dict(zip(OPEN, bits)) for bits in itertools.product([False, True], repeat=len(OPEN))]
    runs = []
    used = set()
    for world in worlds:
        label = ", ".join("%s=%s" % (k, "yes" if v else "no") for k, v in world.items()) or "all assumptions answered"
        print("world: " + label)
        run, strategy = check_world(world, mode, force_inductive=force_inductive)
        runs.append(run)
        used.add(strategy)
        for reason in run["taint"][:1]:
            print("  TAINTED  %s: nothing in this world is certified as holding" % reason)
        if run["depth_limited"]:
            print("  BOUNDED  states remain at depth %d (%s horizon): holds below means no violation within %d steps" % (DEPTH, run["horizon"], DEPTH))
        if run["range_clipped"]:
            print("  BOUNDED  an integer effect was blocked by its declared range or non-integer result: holds below is bounded, not proven")
        for inv_id in EXPECTED:
            for kind, bucket in (("VIOLATED", run["found"]), ("ERROR   ", run["errors"])):
                if inv_id in bucket:
                    cx = bucket[inv_id]
                    print("  %s %s%s after %d step(s): %s" % (kind, inv_id, "" if kind == "VIOLATED" else " (undefined)", len(cx["actions"]), " > ".join(cx["actions"]) or "(initial state)"))
                    print("           final state: %s" % json.dumps(cx["final"], sort_keys=True))
            if inv_id not in run["found"] and inv_id not in run["errors"]:
                if inv_id in run["inductive"]:
                    print("  PROVEN (%d-inductive, unbounded)  %s" % (run["inductive"][inv_id], inv_id))
                elif inv_id not in run["evaluated"]:
                    print("  VACUOUS (never evaluated)  %s" % inv_id)
                else:
                    print("  holds    %s" % inv_id)
    verdicts = classify(runs)
    inductive_summary = {}
    if not ASSUMPTIONS_TRUNCATED:
        for inv_id in EXPECTED:
            holding_runs = [r for r in runs if inv_id not in r["found"] and inv_id not in r["errors"]]
            if holding_runs and all(inv_id in r["inductive"] for r in holding_runs):
                inductive_summary[inv_id] = max(r["inductive"][inv_id] for r in holding_runs)
    any_truncated = any(r["truncated"] for r in runs)
    agrees = all(consistent(verdicts[inv_id], EXPECTED[inv_id], inv_id in inductive_summary, inv_id) for inv_id in EXPECTED)
    stronger = sorted(inv_id for inv_id in EXPECTED if verdicts[inv_id] != EXPECTED[inv_id] and consistent(verdicts[inv_id], EXPECTED[inv_id], inv_id in inductive_summary, inv_id))
    print()
    for inv_id, verdict in verdicts.items():
        mark = "ok" if verdict == EXPECTED[inv_id] else "ok (stronger than the recorded %s)" % EXPECTED[inv_id] if inv_id in stronger else "MISMATCH (explicit-state solver said %s)" % EXPECTED[inv_id]
        vlabel = "PROVEN (%d-inductive, unbounded)" % inductive_summary[inv_id] if verdict == "proven" and inv_id in inductive_summary else verdict.upper()
        print("%-34s %-40s %s" % (vlabel, inv_id, mark))
    bounded_worlds = sum(1 for r in runs if r["depth_limited"])
    clipped_worlds = sum(1 for r in runs if r["range_clipped"])
    vacuous_invs = sorted(inv_id for inv_id in EXPECTED if any(inv_id not in r["found"] and inv_id not in r["errors"] and inv_id not in r["evaluated"] for r in runs))
    horizon = sorted({r["horizon"] for r in runs})
    print("RESULT " + json.dumps({"verdicts": verdicts, "expected": EXPECTED, "agrees": agrees, "depth": DEPTH, "worlds": len(worlds), "strategies": sorted(used), "truncated": any_truncated, "assumptions_truncated": ASSUMPTIONS_TRUNCATED, "depth_limited_worlds": bounded_worlds, "range_clipped_worlds": clipped_worlds, "tainted_worlds": sum(1 for r in runs if r["taint"]), "vacuous": vacuous_invs, "horizon": horizon, "inductive": inductive_summary, "stronger_than_recorded": stronger}, sort_keys=True))
    if ASSUMPTIONS_TRUNCATED:
        print("note: more than 6 open assumptions were truncated; omitted assumption worlds are not covered, so INCOMPLETE is not a proof")
    if bounded_worlds:
        print("note: %d of %d world(s) stop at the depth bound of %d steps: BOUNDED means no violation within that horizon, not a proof" % (bounded_worlds, len(worlds), DEPTH))
        if "recorded" in horizon:
            print("note: the symbolic strategy takes that horizon from the explicit-state record; run with --explicit to re-derive it")
    if clipped_worlds:
        print("note: %d of %d world(s) clipped an int/enum effect (out-of-domain or non-integer): BOUNDED means blocked transitions may hide violations, not a proof" % (clipped_worlds, len(worlds)))
    proved_stronger = [inv_id for inv_id in stronger if verdicts[inv_id] in ("proven", "ambiguous")]
    bounded_stronger = [inv_id for inv_id in stronger if verdicts[inv_id] == "bounded"]
    broken_stronger = [inv_id for inv_id in stronger if verdicts[inv_id] == "broken"]
    if proved_stronger:
        print("note: Z3 proved %s outright where the explicit-state search was only depth-bounded" % ", ".join(proved_stronger))
    if bounded_stronger:
        print("note: Z3 symbolically covered all paths up to depth %d for %s where the explicit-state search hit its state cap (closure remains unknown)" % (DEPTH, ", ".join(bounded_stronger)))
    if broken_stronger:
        print("note: Z3 found a counterexample within depth %d for %s where the explicit-state search hit its state cap" % (DEPTH, ", ".join(broken_stronger)))
    return 0 if agrees else 1


if __name__ == "__main__":
    sys.exit(main())
`;
