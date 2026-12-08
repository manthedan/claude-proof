import type { IR, VerifyOptions, CheckResult, BranchResult, CheckedModel } from './types.ts';
import { verify, leanScore, MAX_STATES, vacuityProbes, referenceCounts, replay, cap, narrate, twinBranch, stepActionIds } from './solver-core.ts';
import { formatValue, validateIR, resolveInitValues } from './ir.ts';
import { identifiers, parse, evaluate, toSource, mapAst, matchIdStr, ExprError, type Expression } from './expr.ts';
import { topConjuncts } from './probes.ts';

export function findDistinguishingQuestion(ir: IR, opts: VerifyOptions = {}, result: CheckResult | null = null) {
  const res = result ?? verify(ir, opts);
  const ambiguous = res.ok ? res.invariants.filter((v) => v.status === 'ambiguous') : [];
  if (!res.ok || !ambiguous.length) return null;

  const tally = new Map<string, number>();
  for (const inv of ambiguous) for (const h of inv.hinges) tally.set(h.id, (tally.get(h.id) ?? 0) + 1);
  const order = ir.assumptions.map((a) => a.id);
  const ranked = [...tally.entries()].map(([id, hinges]) => ({ id, hinges })).sort((a, b) => b.hinges - a.hinges || order.indexOf(a.id) - order.indexOf(b.id));
  if (!ranked.length) return null;
  const top = ranked[0].id, assumption = ir.assumptions.find((a) => a.id === top)!, open = res.branchOn;

  let best = null;
  for (const inv of ambiguous) {
    if (!inv.hinges.some((h) => h.id === top)) continue;
    for (const b of res.branches) {
      const trace = b.traces[inv.id];
      if (!trace) continue;
      const twin = twinBranch(res.branches, b, top, open);
      if (!twin || twin.traces[inv.id] || twin.errorTraces[inv.id] || !twin.sound || !(twin.evalCounts[inv.id] > 0)) continue;
      const cand = { inv, breaking: b, safe: twin, trace, len: trace.steps.length, lean: leanScore(ir, b.assign, open.filter((x) => x !== top)) };
      if (!best || cand.len < best.len || (cand.len === best.len && cand.lean > best.lean)) best = cand;
    }
  }
  if (!best) return null;

  const breaksIf = best.breaking.assign[top] ? 'yes' : 'no';
  const actionIds = stepActionIds(best.trace.steps);
  const alt = replay(ir, opts, best.safe.assign, actionIds), main = replay(ir, opts, best.breaking.assign, actionIds);
  const byId = new Map(ir.actions.map((a) => [a.id, a])), byVar = new Map(ir.vars.map((v) => [v.name, v]));

  let divergence;
  if (alt.blockedAt !== null) {
    const action = byId.get(actionIds[alt.blockedAt - 1])!;
    divergence = {
      type: 'blocked', step: alt.blockedAt, actionId: action.id,
      text: `Step ${alt.blockedAt} (“${action.label}”) is not allowed, so the scenario stops before the violation.`,
    };
  } else {
    const at = main.steps.findIndex((ms, i) => ir.vars.some((v) => ms.state[v.name] !== alt.steps[i].state[v.name]));
    if (at >= 0) {
      const diffVars = ir.vars.map((v) => v.name).filter((n) => main.steps[at].state[n] !== alt.steps[at].state[n]);
      const parts = diffVars.map((n) => {
        const v = byVar.get(n)!;
        return `${v.label || n} becomes ${formatValue(alt.steps[at].state[n], v.unit)} instead of ${formatValue(main.steps[at].state[n], v.unit)}`;
      });
      divergence = {
        type: 'state', step: at, vars: diffVars, actionId: main.steps[at].actionId,
        text: `At step ${at} (“${main.steps[at].actionLabel}”) ${parts.join('; ')}, and the guarantee holds.`,
      };
    } else {
      divergence = { type: 'verdict', step: main.steps.length - 1, text: 'Every step plays out identically; the answer alone decides whether the final state is acceptable.' };
    }
  }

  const answer = (value: 'yes' | 'no') => ({
    value, label: value === 'yes' ? assumption.yesLabel : assumption.noLabel,
    verdict: value === breaksIf ? 'violated' : 'holds',
    consequence: value === breaksIf ? `“${best.inv.name}” is violated at step ${best.trace.violatedAt}.` : cap(divergence.text),
  });
  return {
    assumptionId: top, assumption, invariantId: best.inv.id,
    invariant: { id: best.inv.id, name: best.inv.name, english: best.inv.english, kind: best.inv.kind, expr: best.inv.expr },
    hinges: ranked[0].hinges, ranked, breaksIf,
    others: Object.fromEntries(open.filter((x) => x !== top).map((x) => [x, best.breaking.assign[x]])),
    trace: { ...best.trace, steps: main.steps },
    altTrace: { steps: alt.steps, blockedAt: alt.blockedAt, blockedReason: alt.blockedReason, assign: Object.assign(Object.create(null), best.safe.assign) },
    divergence, narrative: narrate(ir, main.steps), altNarrative: narrate(ir, alt.steps), headline: assumption.question,
    question: `In this ${actionIds.length}-step scenario ending with “${byId.get(actionIds.at(-1)!)?.label ?? 'the last step'}”: ${assumption.question}`,
    answers: [answer('yes'), answer('no')],
    labels: { breaking: breaksIf === 'yes' ? assumption.yesLabel : assumption.noLabel, safe: breaksIf === 'yes' ? assumption.noLabel : assumption.yesLabel },
  };
}

const BOUND_FLIP: Record<string, string> = { '<=': '>=', '<': '>', '>=': '<=', '>': '<' };

function evalConstantNum(node: Expression, params: Record<string, boolean | number>): number | null {
  for (const id of identifiers(node)) if (!Object.hasOwn(params, id)) return null;
  try {
    const val = evaluate(node, params);
    return typeof val === 'number' && Number.isFinite(val) ? val : null;
  } catch (e) {
    if (!(e instanceof ExprError)) throw e;
    return null;
  }
}

function isDomainTrappedComparison(node: Expression, varByName: Map<string, IR['vars'][number]>, params: Record<string, boolean | number>): boolean {
  if (node.t !== 'bin' || !Object.hasOwn(BOUND_FLIP, node.op)) return false;
  const checkSide = (vNode: Expression, kNode: Expression, op: string) => {
    const v = vNode.t === 'id' ? varByName.get(vNode.name) : null;
    const k = v?.type === 'int' ? evalConstantNum(kNode, params) : null;
    return k !== null && v?.type === 'int' && (op === '<=' ? v.max <= k : op === '<' ? v.max < k : op === '>=' ? v.min >= k : v.min > k);
  };
  return checkSide(node.a, node.b, node.op) || checkSide(node.b, node.a, BOUND_FLIP[node.op]);
}

const matchActionCmp = (n: Expression, op: '==' | '!=') => {
  const m = matchIdStr(n, [op]);
  return m?.[0] === 'action' ? m[1] : null;
};
const matchActionExclusion = (n: Expression) => matchActionCmp(n, '!=') ?? (n.t === 'un' && n.op === '!' ? matchActionCmp(n.a, '==') : null);

function findGuardEchoAction(ast: Expression, actionById: Map<string, IR['actions'][number]>, stateful: Set<string>): string | null {
  if (ast.t !== 'bin' || ast.op !== '||') return null;
  const aLeft = matchActionExclusion(ast.a), actionId = aLeft ?? matchActionExclusion(ast.b);
  const pred = aLeft ? ast.b : actionId ? ast.a : null, act = actionId ? actionById.get(actionId) : null;
  if (!act || !pred) return null;
  const guardAst = parse(act.guardExpr);
  const normPred = mapAst(pred, (n) => (n.t === 'id' && n.name.startsWith('prev_') && stateful.has(n.name.slice(5)) ? { t: 'id', name: n.name.slice(5) } : n));
  if (toSource(normPred) === toSource(guardAst)) return actionId;
  const guardConjSrcs = new Set(topConjuncts(guardAst).map((c) => toSource(c))), predConjs = topConjuncts(normPred);
  return predConjs.length && predConjs.every((c) => guardConjSrcs.has(toSource(c))) ? actionId : null;
}

export function findVacuousProbes(inv: IR['invariants'][number], parsed: Expression, res: CheckedModel) {
  const hits: { mode: 'disjunct' | 'antecedent'; text: string }[] = [];
  vacuityProbes(parsed).forEach((p, pi) => {
    let t = 0, f = 0;
    for (const b of res.branches) {
      const h = b.probeStats?.get(inv.id)?.hits[pi];
      if (!h) continue;
      t += h.t;
      f += h.f;
    }
    if ((p.mode === 'disjunct' && t > 0 && f === 0) || (p.mode === 'antecedent' && t === 0 && f > 0)) hits.push({ mode: p.mode, text: p.text });
  });
  return hits;
}

export function checkVacuity(ir: IR, opts: VerifyOptions = {}) {
  const issues: { severity: string; code: string; target: string; message: string }[] = [];
  const push = (severity: string, code: string, target: string, message: string): void => {
    issues.push({ severity, code, target, message });
  };
  const validation = validateIR(ir);
  for (const e of validation.errors) if (e.code === 'unknown_identifier') push('error', 'unknown_identifier', e.path, e.message);
  if (!validation.ok) {
    if (!issues.length) push('error', 'invalid_ir', '', 'IR failed validation; vacuity could not be assessed.');
    return { ok: false, issues, result: null };
  }
  const res = verify(ir, { ...opts, track: true, skipValidation: true }) as CheckResult;
  if (!res.ok) {
    for (const e of res.errors) push('error', e.code, e.path, e.message);
    if (!issues.length) push('error', 'invalid_config', '', 'Verification failed; vacuity could not be assessed.');
    return { ok: false, issues, result: null };
  }
  const stateful = new Set(ir.vars.map((v) => v.name)), paramByName = new Map(ir.params.map((p) => [p.name, p]));
  if (res.maxBranchStates <= 1) {
    push('error', 'dead_model', '', 'The state space has a single state: no action is ever enabled from the initial state, so every invariant holds vacuously.');
  }

  let probesLeft = Number.isFinite(opts.probeBudget) ? Math.max(0, opts.probeBudget!) : Infinity;
  const isParamGated = (idx: number) => {
    if (res.maxBranchStates <= 1) return false;
    const probes: [string, number | boolean][] = [];
    for (const name of identifiers(parse(ir.actions[idx].guardExpr))) {
      const p = paramByName.get(name);
      if (!p) continue;
      const cur = res.config.params[p.name];
      if (p.type === 'bool') probes.push([p.name, !cur]);
      else for (const bnd of [p.min, p.max]) if (Number.isSafeInteger(bnd) && bnd !== cur) probes.push([p.name, bnd]);
    }
    const probeMax = Math.min(opts.maxStates ?? MAX_STATES, 4000);
    for (const [name, val] of probes.slice(0, 4)) {
      if (probesLeft <= 0) return false;
      const nextParams = { ...res.config.params, [name]: val };
      if (!resolveInitValues(ir, nextParams).ok) continue;
      probesLeft--;
      const alt = verify(ir, { ...opts, params: nextParams, maxStates: probeMax, skipValidation: true });
      if (alt.ok && alt.actionStats[idx]?.enabled > 0) return true;
    }
    return false;
  };

  res.actionStats.forEach((a, idx) => {
    if (a.enabled !== 0) return;
    if (isParamGated(idx)) {
      push('info', 'parameter_gated_action', `action:${a.id}`, `Action "${a.id}" is disabled under the current parameter values, but becomes enabled when a parameter in its guard is adjusted.`);
    } else {
      push('warning', 'dead_action', `action:${a.id}`, `Action "${a.id}" is never enabled in any explored state (its guard is unsatisfiable under the current parameters, or its effects always leave a variable's range).`);
    }
  });

  const clipped = new Map<string, BranchResult['clipped'][number]>();
  for (const b of res.branches) for (const c of b.clipped) clipped.set(`${c.actionId}|${c.varName}`, c);
  for (const c of clipped.values()) {
    push('warning', 'range_clipped', `action:${c.actionId}`,
      `Action "${c.actionId}" was blocked because it would push "${c.varName}" out of its declared range (e.g. to ${c.example}). Widen the range if that outcome should be reachable.`);
  }
  for (const msg of new Set(res.branches.flatMap((b) => b.evalErrors.map((e) => e.message)))) push('warning', 'eval_error', '', `Runtime evaluation error: ${msg}.`);

  const varByName = new Map(ir.vars.map((v) => [v.name, v])), actionById = new Map(ir.actions.map((a) => [a.id, a]));
  const terminalsSeen = res.branches.some((b) => b.terminals > 0);
  ir.invariants.forEach((inv, i) => {
    const target = `invariant:${inv.id}`, parsed = parse(inv.expr);
    if (![...identifiers(parsed)].some((n) => stateful.has(n.replace(/^(prev|next)_/, '')))) {
      push('warning', 'trivial_invariant', target, `Invariant "${inv.id}" does not reference any state variable, so it cannot depend on what the system does.`);
    }
    if (inv.kind === 'state') {
      const conjs = topConjuncts(parsed);
      if (conjs.length && conjs.every((c) => isDomainTrappedComparison(c, varByName, res.config.params))) {
        push('warning', 'domain_trapped_invariant', target, `Invariant "${inv.id}" is trivially entailed by declared variable bounds alone, so the model cannot test whether rules enforce it.`);
      }
    }
    if (inv.kind === 'step') {
      const echoed = findGuardEchoAction(parsed, actionById, stateful);
      if (echoed) push('warning', 'guard_echo_invariant', target, `Step invariant "${inv.id}" echoes the guard of action "${echoed}", so it holds by construction whenever "${echoed}" fires.`);
    }
    const verdict = res.invariants[i];
    if (inv.kind === 'terminal' && !terminalsSeen) {
      return push('warning', 'vacuous_invariant', target, `Terminal invariant "${inv.id}" was never evaluated: no state without enabled actions was reached within depth ${res.depth}.`);
    }
    if (inv.kind === 'step' && res.transitions === 0) {
      return push('warning', 'vacuous_invariant', target, `Step invariant "${inv.id}" was never evaluated: the model has no transitions.`);
    }
    if (verdict.vacuous) {
      return push('warning', 'vacuous_invariant', target, `Invariant "${inv.id}" was never evaluated in ${verdict.branches - verdict.evaluatedIn} of ${verdict.branches} explored reading(s).`);
    }
    if (verdict.status !== 'proven') return;
    for (const p of findVacuousProbes(inv, parsed, res)) {
      push('warning', 'vacuous_invariant', target, p.mode === 'disjunct'
        ? `Invariant "${inv.id}" holds vacuously: "${p.text}" is true in every explored state, so the obligation after it is never tested.`
        : `Invariant "${inv.id}" holds vacuously: its precondition "${p.text}" is never true in any explored state.`);
    }
  });

  const used = referenceCounts(ir);
  for (const v of ir.vars) {
    if (!used.get(v.name) && !used.get(`prev_${v.name}`) && !used.get(`next_${v.name}`)) push('info', 'unused', `var:${v.name}`, `Variable "${v.name}" is never read by a guard, effect or invariant.`);
  }
  for (const p of ir.params) if (!used.get(p.name)) push('info', 'unused', `param:${p.name}`, `Parameter "${p.name}" is never referenced.`);
  for (const a of ir.assumptions) {
    if (!used.get(a.id)) push('warning', 'unused_assumption', `assumption:${a.id}`, `Assumption "${a.id}" is never referenced, so answering it cannot change any verdict.`);
  }
  if (res.exhaustive && !res.hasEvalErrors && !res.truncated && !res.assumptionsTruncated) {
    const hinged = new Set(res.invariants.flatMap((inv) => inv.hinges.map((h) => h.id)));
    for (const a of ir.assumptions) {
      if (a.defaultState === 'unknown' && res.branchOn.includes(a.id) && used.get(a.id) && !hinged.has(a.id)) {
        push('warning', 'non_hinging_assumption', `assumption:${a.id}`,
          `Open assumption "${a.id}" does not change any invariant verdict across exhaustive exploration. It may still affect reachable states or computed values. Use must_reach to check a specific outcome.`);
      }
    }
  }
  return { ok: !issues.some((x) => x.severity === 'error'), issues, result: res };
}
