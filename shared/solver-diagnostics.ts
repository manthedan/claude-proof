import type { IR, VerifyOptions, CheckResult, BranchResult } from './types.ts';
import { verify, leanScore, MAX_STATES, vacuityProbes, referenceCounts } from './solver-core.ts';
import { replay, cap, narrate } from './simulation.ts';
import { formatValue, validateIR, resolveInitValues } from './ir.ts';
import { identifiers, parse, evaluate, toSource, ExprError, type Expression } from './expr.ts';
import { topConjuncts } from './probes.ts';

/**
 * Rank the open assumptions by how many ambiguous invariants hinge on them,
 * then extract the shortest concrete trace on which the top assumption's
 * answer flips an invariant between safe and violated.
 */
export function findDistinguishingQuestion(ir: IR, opts: VerifyOptions = {}, result: CheckResult | null = null) {
  const res = result ?? verify(ir, opts);
  if (!res.ok) return null;
  const ambiguous = res.invariants.filter((v) => v.status === 'ambiguous');
  if (!ambiguous.length) return null;

  const tally = new Map<string, number>();
  for (const inv of ambiguous) for (const h of inv.hinges) tally.set(h.id, (tally.get(h.id) ?? 0) + 1);
  const order = ir.assumptions.map((a) => a.id);
  const ranked = [...tally.entries()]
    .map(([id, hinges]) => ({ id, hinges }))
    .sort((a, b) => b.hinges - a.hinges || order.indexOf(a.id) - order.indexOf(b.id));
  if (!ranked.length) return null;
  const top = ranked[0].id;
  const assumption = ir.assumptions.find((a) => a.id === top)!;
  const open = res.branchOn;

  let best = null;
  for (const inv of ambiguous) {
    if (!inv.hinges.some((h) => h.id === top)) continue;
    for (const b of res.branches) {
      const trace = b.traces[inv.id];
      if (!trace) continue;
      const twin = res.branches.find((o) => o.assign[top] !== b.assign[top] && open.every((x) => x === top || o.assign[x] === b.assign[x]));
      if (!twin || twin.traces[inv.id] || twin.errorTraces[inv.id] || !twin.sound || !(twin.evalCounts[inv.id] > 0)) continue;
      const cand = { inv, breaking: b, safe: twin, trace, len: trace.steps.length, lean: leanScore(ir, b.assign, open.filter((x) => x !== top)) };
      if (!best || cand.len < best.len || (cand.len === best.len && cand.lean > best.lean)) best = cand;
    }
  }
  if (!best) return null;

  const breaksIf = best.breaking.assign[top] ? 'yes' : 'no';
  const actionIds = best.trace.steps.slice(1).map((s) => s.actionId!);
  const alt = replay(ir, opts, best.safe.assign, actionIds);
  const main = replay(ir, opts, best.breaking.assign, actionIds);
  const safeLabel = breaksIf === 'yes' ? assumption.noLabel : assumption.yesLabel;
  const breakLabel = breaksIf === 'yes' ? assumption.yesLabel : assumption.noLabel;
  const byId = new Map(ir.actions.map((a) => [a.id, a]));
  const byVar = new Map(ir.vars.map((v) => [v.name, v]));

  let divergence;
  if (alt.blockedAt !== null) {
    const action = byId.get(actionIds[alt.blockedAt - 1])!;
    divergence = {
      type: 'blocked', step: alt.blockedAt, actionId: action.id,
      text: `Step ${alt.blockedAt} (“${action.label}”) is not allowed, so the scenario stops before the violation.`,
    };
  } else {
    let at = -1;
    let diffVars: string[] = [];
    for (let i = 0; i < main.steps.length && at < 0; i++) {
      const d = ir.vars.map((v) => v.name).filter((n) => main.steps[i].state[n] !== alt.steps[i].state[n]);
      if (d.length) { at = i; diffVars = d; }
    }
    if (at >= 0) {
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

  const others = Object.fromEntries(open.filter((x) => x !== top).map((x) => [x, best.breaking.assign[x]]));
  const n = actionIds.length;
  const lastAction = byId.get(actionIds[actionIds.length - 1]);
  const answer = (value: 'yes' | 'no') => {
    const breaks = value === breaksIf;
    return {
      value,
      label: value === 'yes' ? assumption.yesLabel : assumption.noLabel,
      verdict: breaks ? 'violated' : 'holds',
      consequence: breaks
        ? `“${best.inv.name}” is violated at step ${best.trace.violatedAt}.`
        : cap(divergence.text),
    };
  };

  return {
    assumptionId: top,
    assumption,
    invariantId: best.inv.id,
    invariant: { id: best.inv.id, name: best.inv.name, english: best.inv.english, kind: best.inv.kind, expr: best.inv.expr },
    hinges: ranked[0].hinges,
    ranked,
    breaksIf,
    others,
    trace: { ...best.trace, steps: main.steps },
    altTrace: { steps: alt.steps, blockedAt: alt.blockedAt, blockedReason: alt.blockedReason, assign: Object.assign(Object.create(null), best.safe.assign) },
    divergence,
    narrative: narrate(ir, main.steps),
    altNarrative: narrate(ir, alt.steps),
    headline: assumption.question,
    question: `In this ${n}-step scenario ending with “${lastAction?.label ?? 'the last step'}”: ${assumption.question}`,
    answers: [answer('yes'), answer('no')],
    labels: { breaking: breakLabel, safe: safeLabel },
  };
}

// ---------------------------------------------------------------------------
// Vacuity & static tautology / non-hinging diagnostics
// ---------------------------------------------------------------------------

const BOUND_FLIP: Record<string, string> = { '<=': '>=', '<': '>', '>=': '<=', '>': '<' };

function evalConstantNum(node: Expression, params: Record<string, boolean | number>): number | null {
  for (const id of identifiers(node)) {
    if (!Object.hasOwn(params, id)) return null;
  }
  try {
    const val = evaluate(node, params);
    return typeof val === 'number' && Number.isFinite(val) ? val : null;
  } catch (e) {
    if (!(e instanceof ExprError)) throw e;
    return null;
  }
}

function isDomainTrappedComparison(
  node: Expression,
  varByName: Map<string, IR['vars'][number]>,
  params: Record<string, boolean | number>,
): boolean {
  if (node.t !== 'bin' || !Object.hasOwn(BOUND_FLIP, node.op)) return false;
  const checkSide = (varNode: Expression, constNode: Expression, op: string) => {
    if (varNode.t !== 'id') return false;
    const v = varByName.get(varNode.name);
    if (!v || v.type !== 'int') return false;
    const k = evalConstantNum(constNode, params);
    if (k === null) return false;
    if (op === '<=') return v.max <= k;
    if (op === '<') return v.max < k;
    if (op === '>=') return v.min >= k;
    if (op === '>') return v.min > k;
    return false;
  };
  return checkSide(node.a, node.b, node.op) || checkSide(node.b, node.a, BOUND_FLIP[node.op]);
}

function matchActionExclusion(node: Expression): string | null {
  if (node.t === 'bin' && node.op === '!=') {
    if (node.a.t === 'id' && node.a.name === 'action' && node.b.t === 'str') return node.b.v;
    if (node.b.t === 'id' && node.b.name === 'action' && node.a.t === 'str') return node.a.v;
  }
  if (node.t === 'un' && node.op === '!' && node.a.t === 'bin' && node.a.op === '==') {
    if (node.a.a.t === 'id' && node.a.a.name === 'action' && node.a.b.t === 'str') return node.a.b.v;
    if (node.a.b.t === 'id' && node.a.b.name === 'action' && node.a.a.t === 'str') return node.a.a.v;
  }
  return null;
}

function stripPrevPrefix(ast: Expression, stateful: Set<string>): Expression {
  switch (ast.t) {
    case 'id':
      return ast.name.startsWith('prev_') && stateful.has(ast.name.slice(5))
        ? { t: 'id', name: ast.name.slice(5) }
        : ast;
    case 'un': return { t: 'un', op: ast.op, a: stripPrevPrefix(ast.a, stateful) };
    case 'bin': return { t: 'bin', op: ast.op, a: stripPrevPrefix(ast.a, stateful), b: stripPrevPrefix(ast.b, stateful) };
    case 'cond': return { t: 'cond', c: stripPrevPrefix(ast.c, stateful), a: stripPrevPrefix(ast.a, stateful), b: stripPrevPrefix(ast.b, stateful) };
    case 'call': return { t: 'call', fn: ast.fn, args: ast.args.map((a) => stripPrevPrefix(a, stateful)) };
    default: return ast;
  }
}

function findGuardEchoAction(
  ast: Expression,
  actionById: Map<string, IR['actions'][number]>,
  stateful: Set<string>,
): string | null {
  if (ast.t !== 'bin' || ast.op !== '||') return null;
  let actionId = matchActionExclusion(ast.a);
  let pred: Expression | null = actionId ? ast.b : null;
  if (!actionId) {
    actionId = matchActionExclusion(ast.b);
    pred = actionId ? ast.a : null;
  }
  if (!actionId || !pred) return null;
  const act = actionById.get(actionId);
  if (!act) return null;
  const guardAst = parse(act.guardExpr);
  const normPred = stripPrevPrefix(pred, stateful);
  const predSrc = toSource(normPred);
  if (predSrc === toSource(guardAst)) return actionId;
  const guardConjSrcs = new Set(topConjuncts(guardAst).map((c) => toSource(c)));
  const predConjs = topConjuncts(normPred);
  if (predConjs.length > 0 && predConjs.every((c) => guardConjSrcs.has(toSource(c)))) return actionId;
  return null;
}

/**
 * Report models that verify for the wrong reason: actions that never fire,
 * state spaces that never move, invariants that reference nothing real or
 * hold only because their precondition is never met.
 * Returns { ok, issues: [{ code, severity, target, message }] }.
 */
export function checkVacuity(ir: IR, opts: VerifyOptions = {}) {
  const issues: { severity: string; code: string; target: string; message: string }[] = [];
  const push = (severity: string, code: string, target: string, message: string) => issues.push({ severity, code, target, message });

  const validation = validateIR(ir);
  for (const e of validation.errors) {
    if (e.code === 'unknown_identifier') push('error', 'unknown_identifier', e.path, e.message);
  }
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
  const stateful = new Set(ir.vars.map((v) => v.name));

  if (res.maxBranchStates <= 1) {
    push('error', 'dead_model', '', 'The state space has a single state: no action is ever enabled from the initial state, so every invariant holds vacuously.');
  }
  const paramByName = new Map(ir.params.map((p) => [p.name, p]));
  let probesLeft = Number.isFinite(opts.probeBudget) ? Math.max(0, opts.probeBudget!) : Infinity;
  const isParamGated = (actionIndex: number) => {
    if (res.maxBranchStates <= 1) return false;
    const act = ir.actions[actionIndex];
    const guardIds = identifiers(parse(act.guardExpr));
    const probes: [string, number | boolean][] = [];
    for (const name of guardIds) {
      const p = paramByName.get(name);
      if (!p) continue;
      const cur = res.config.params[p.name];
      if (p.type === 'bool') probes.push([p.name, !cur]);
      else if (p.type === 'int') {
        if (Number.isSafeInteger(p.min) && p.min !== cur) probes.push([p.name, p.min]);
        if (Number.isSafeInteger(p.max) && p.max !== cur) probes.push([p.name, p.max]);
      }
    }
    const probeMax = Math.min(opts.maxStates ?? MAX_STATES, 4000);
    for (const [name, val] of probes.slice(0, 4)) {
      // opts.probeBudget bounds how many extra model-checking runs one call may spend.
      if (probesLeft <= 0) return false;
      const nextParams = { ...res.config.params, [name]: val };
      if (!resolveInitValues(ir, nextParams).ok) continue;
      probesLeft--;
      const alt = verify(ir, { ...opts, params: nextParams, maxStates: probeMax, skipValidation: true });
      if (alt.ok && alt.actionStats[actionIndex]?.enabled > 0) return true;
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
    push('warning', 'range_clipped', `action:${c.actionId}`, `Action "${c.actionId}" was blocked because it would push "${c.varName}" out of its declared range (e.g. to ${c.example}). Widen the range if that outcome should be reachable.`);
  }
  const errs = new Map<string, BranchResult['evalErrors'][number]>();
  for (const b of res.branches) for (const e of b.evalErrors) errs.set(e.message, e);
  for (const e of errs.values()) push('warning', 'eval_error', '', `Runtime evaluation error: ${e.message}.`);

  const varByName = new Map(ir.vars.map((v) => [v.name, v]));
  const actionById = new Map(ir.actions.map((a) => [a.id, a]));
  const terminalsSeen = res.branches.some((b) => b.terminals > 0);
  ir.invariants.forEach((inv, i) => {
    const target = `invariant:${inv.id}`;
    const parsed = parse(inv.expr);
    const ids = [...identifiers(parsed)].map((n) => n.replace(/^(prev|next)_/, ''));
    if (!ids.some((n) => stateful.has(n))) {
      push('warning', 'trivial_invariant', target, `Invariant "${inv.id}" does not reference any state variable, so it cannot depend on what the system does.`);
    }
    if (inv.kind === 'state') {
      const conjs = topConjuncts(parsed);
      if (conjs.length > 0 && conjs.every((c) => isDomainTrappedComparison(c, varByName, res.config.params))) {
        push('warning', 'domain_trapped_invariant', target, `Invariant "${inv.id}" is trivially entailed by declared variable bounds alone, so the model cannot test whether rules enforce it.`);
      }
    }
    if (inv.kind === 'step') {
      const echoedAction = findGuardEchoAction(parsed, actionById, stateful);
      if (echoedAction) {
        push('warning', 'guard_echo_invariant', target, `Step invariant "${inv.id}" echoes the guard of action "${echoedAction}", so it holds by construction whenever "${echoedAction}" fires.`);
      }
    }
    const verdict = res.invariants[i];
    if (inv.kind === 'terminal' && !terminalsSeen) {
      push('warning', 'vacuous_invariant', target, `Terminal invariant "${inv.id}" was never evaluated: no state without enabled actions was reached within depth ${res.depth}.`);
      return;
    }
    if (inv.kind === 'step' && res.transitions === 0) {
      push('warning', 'vacuous_invariant', target, `Step invariant "${inv.id}" was never evaluated: the model has no transitions.`);
      return;
    }
    if (verdict.vacuous) {
      push('warning', 'vacuous_invariant', target, `Invariant "${inv.id}" was never evaluated in ${verdict.branches - verdict.evaluatedIn} of ${verdict.branches} explored reading(s).`);
      return;
    }
    if (verdict.status !== 'proven') return;
    const probes = vacuityProbes(parsed);
    probes.forEach((p, pi) => {
      let t = 0;
      let f = 0;
      for (const b of res.branches) { const h = b.probeStats!.get(inv.id)!.hits[pi]; t += h.t; f += h.f; }
      if (p.mode === 'disjunct' && t > 0 && f === 0) {
        push('warning', 'vacuous_invariant', target, `Invariant "${inv.id}" holds vacuously: "${p.text}" is true in every explored state, so the obligation after it is never tested.`);
      }
      if (p.mode === 'antecedent' && t === 0 && f > 0) {
        push('warning', 'vacuous_invariant', target, `Invariant "${inv.id}" holds vacuously: its precondition "${p.text}" is never true in any explored state.`);
      }
    });
  });

  const used = referenceCounts(ir);
  for (const v of ir.vars) if (!used.get(v.name) && !used.get(`prev_${v.name}`) && !used.get(`next_${v.name}`)) {
    push('info', 'unused', `var:${v.name}`, `Variable "${v.name}" is never read by a guard, effect or invariant.`);
  }
  for (const p of ir.params) if (!used.get(p.name)) push('info', 'unused', `param:${p.name}`, `Parameter "${p.name}" is never referenced.`);
  for (const a of ir.assumptions) if (!used.get(a.id)) {
    push('warning', 'unused_assumption', `assumption:${a.id}`, `Assumption "${a.id}" is never referenced, so answering it cannot change any verdict.`);
  }
  if (res.exhaustive && !res.hasEvalErrors && !res.truncated && !res.assumptionsTruncated) {
    const hingedAssumptions = new Set<string>();
    for (const inv of res.invariants) {
      for (const h of inv.hinges) hingedAssumptions.add(h.id);
    }
    for (const a of ir.assumptions) {
      if (a.defaultState !== 'unknown') continue;
      if (!res.branchOn.includes(a.id) || !used.get(a.id)) continue;
      if (!hingedAssumptions.has(a.id)) {
        push('warning', 'non_hinging_assumption', `assumption:${a.id}`, `Open assumption "${a.id}" is referenced in the model, but changes zero invariant verdicts across exhaustive exploration.`);
      }
    }
  }

  return { ok: !issues.some((x) => x.severity === 'error'), issues, result: res };
}
