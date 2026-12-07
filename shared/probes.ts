import { type Expression, toSource, parse, ExprError, identifiers } from './expr.ts';
import type { ActionDef, VarDef, InvariantVerdict, IR, CheckResult, VerifyOptions } from './types.ts';
import { now, verify, MAX_STATES } from './solver-core.ts';
import { validateIR, cloneIR } from './ir.ts';

interface ProbeOptions extends VerifyOptions {
  baseline?: CheckResult;
  maxProbes?: number;
  includeTrivial?: boolean;
  maxMutations?: number;
  maxMs?: number;
  probeMaxStates?: number;
}

// ---------------------------------------------------------------------------
// Counterfactual guard-relaxation probe & spec mutation sanity check
// ---------------------------------------------------------------------------
export function topConjuncts(ast: Expression, out: Expression[] = []) {
  if (ast.t === 'bin' && ast.op === '&&') {
    topConjuncts(ast.a, out);
    topConjuncts(ast.b, out);
  } else {
    out.push(ast);
  }
  return out;
}

export function joinConjuncts(asts: Expression[]) {
  if (!asts.length) return 'true';
  return asts.map((a) => toSource(a, 2)).join(' && ');
}

const COMP_OPS = new Set(['<', '<=', '>', '>=']);

function isBoolLiteral(expr: string, expected: boolean) {
  try {
    const ast = parse(expr);
    return ast.t === 'bool' && ast.v === expected;
  } catch (e) {
    if (!(e instanceof ExprError)) throw e;
    return false;
  }
}

function isSelfLifecycleGuard(conj: Expression, action: ActionDef, varByName: Map<string, VarDef>) {
  if (conj.t === 'un' && conj.op === '!' && conj.a.t === 'id') {
    const v = varByName.get(conj.a.name);
    if (v && v.type === 'bool' && v.init === false) {
      const eff = action.effects.find((e) => e.var === v.name);
      if (eff && isBoolLiteral(eff.expr, true)) return true;
    }
  }
  if (conj.t === 'id') {
    const v = varByName.get(conj.name);
    if (v && v.type === 'bool' && v.init === true) {
      const eff = action.effects.find((e) => e.var === v.name);
      if (eff && isBoolLiteral(eff.expr, false)) return true;
    }
  }
  return false;
}

/**
 * Strictly skip only conjuncts that are NOT plausible unstated policy guards:
 *  1. Conjuncts already gated on an explicit assumption.
 *  2. Pure parameter/literal conjuncts referencing no state variable (explicit boolean switches).
 *  3. Pure finite-horizon loop-overflow bounds (`c < c.max` or `c <= K` where `c` is an int
 *     counter not referenced in any invariant and incremented by this action toward its domain max).
 */
function isTrivialGuardConjunct(conj: Expression, action: ActionDef, { varByName, assumptionIds, invVarNames }: { varByName: Map<string, VarDef>; assumptionIds: Set<string>; invVarNames: Set<string> }) {
  const ids = [...identifiers(conj)];
  if (ids.some((id) => assumptionIds.has(id))) return true;
  const stateIds = ids.filter((id) => varByName.has(id));
  if (stateIds.length === 0) return true;

  if (conj.t === 'bin' && COMP_OPS.has(conj.op)) {
    const isOverflowCap = (varNode: Expression, numNode: Expression, op: string) => {
      if (varNode.t !== 'id' || numNode.t !== 'num') return false;
      const v = varByName.get(varNode.name);
      if (!v || v.type !== 'int' || invVarNames.has(v.name)) return false;
      const eff = action.effects.find((e) => e.var === v.name);
      if (!eff) return false;
      // Upper cap on an incremented finite-horizon counter (e.g. `shifts < 3` with `shifts.max === 3`).
      if ((op === '<' || op === '<=') && numNode.v === v.max) return true;
      // Lower floor on a decremented finite-horizon counter (e.g. `remaining > 0` with `remaining.min === 0` not in any invariant).
      if ((op === '>' || op === '>=') && numNode.v === v.min && eff.expr.includes('-')) return true;
      return false;
    };
    const flip: Record<string, string> = { '<': '>', '<=': '>=', '>': '<', '>=': '<=' };
    if (isOverflowCap(conj.a, conj.b, conj.op) || isOverflowCap(conj.b, conj.a, flip[conj.op])) return true;
  }

  return false;
}

/**
 * A mutant run that found no violation of `inv` only counts as "the invariant survived" when
 * the model's own depth horizon was covered: a state-cap cut or a runtime evaluation error
 * leaves part of that horizon unchecked. (A violation, by contrast, always counts.)
 */
function leftUnresolved(inv: InvariantVerdict) {
  return !inv.violation && (inv.status === 'incomplete' || inv.status === 'error');
}

/** Invariants left unresolved by a probe and not falsified by any other probe. */
function inconclusiveIds(unresolved: Set<string>, findings: { flippedInvariantId: string }[]) {
  const flipped = new Set(findings.map((f) => f.flippedInvariantId));
  return [...unresolved].filter((id) => !flipped.has(id)).sort();
}

function violationDetails(inv: InvariantVerdict, trace: NonNullable<InvariantVerdict['violation']>, witnessTrace: string[]) {
  return {
    flippedInvariantId: inv.id,
    flippedInvariantName: inv.name || inv.id,
    flippedInvariantEnglish: inv.english || '',
    flippedInvariantClauseId: inv.clauseId || '',
    witnessTrace,
    witnessLength: witnessTrace.length,
    witnessFinalState: trace.steps.at(-1)?.state ?? null,
  };
}

/**
 * Counterfactual guard-relaxation probe.
 * Splits each action's guardExpr into top-level `&&` conjuncts, drops each
 * non-trivial conjunct one at a time (plus multi-site drops for identical
 * conjuncts shared across ≥2 actions), and runs bounded BFS to find guards
 * whose removal flips a `proven` invariant into a violated invariant.
 *
 * Returns { ok, findings, probesRun, truncated, ms, baseline }.
 */
export function findSensitiveGuards(ir: IR, opts: ProbeOptions = {}) {
  const t0 = now();
  const validation = opts.skipValidation ? { ok: true, errors: [], warnings: [] } : validateIR(ir);
  if (!validation.ok) return { ok: false, errors: validation.errors, findings: [], inconclusive: [], probesRun: 0, truncated: false, ms: 0, baseline: null };

  const baseline = opts.baseline ?? verify(ir, { ...opts, skipValidation: true });
  if (!baseline.ok) return { ok: false, errors: baseline.errors ?? [], findings: [], inconclusive: [], probesRun: 0, truncated: false, ms: Math.round(now() - t0), baseline };

  const provenIds = new Set(baseline.invariants.filter((v) => v.status === 'proven').map((v) => v.id));
  if (!provenIds.size) {
    return { ok: true, findings: [], inconclusive: [], probesRun: 0, truncated: false, ms: Math.round(now() - t0), baseline };
  }

  const varByName = new Map(ir.vars.map((v) => [v.name, v]));
  const assumptionIds = new Set(ir.assumptions.map((a) => a.id));
  const invVarNames = new Set<string>();
  for (const inv of ir.invariants) {
    for (const id of identifiers(parse(inv.expr))) invVarNames.add(id.replace(/^(prev|next)_/, ''));
  }

  const maxProbes = opts.maxProbes ?? 60;
  const maxMs = opts.maxMs ?? 3000;
  const probeMaxStates = Math.min(opts.maxStates ?? MAX_STATES, opts.probeMaxStates ?? 6000);
  const ctx = { varByName, assumptionIds, invVarNames };

  const findings = [];
  // Invariants some probe could neither falsify nor soundly re-prove (state cap, depth
  // bound or a runtime error in the mutant): reported as inconclusive, never as "insensitive".
  const unresolved = new Set<string>();
  let probesRun = 0;
  let truncated = false;
  const parsedActions = ir.actions.map((action, ai) => {
    try {
      return { ai, action, conjuncts: topConjuncts(parse(action.guardExpr)) };
    } catch {
      return { ai, action, conjuncts: [] };
    }
  });

  // Track identical non-trivial conjuncts appearing across >=2 actions for multi-site relaxation.
  const sitesByConjunct = new Map<string, { ai: number; ci: number; action: ActionDef; conj: Expression }[]>();
  const singleSiteFlipped = new Set<string>();

  for (const { ai, action, conjuncts } of parsedActions) {
    for (let ci = 0; ci < conjuncts.length; ci++) {
      const conj = conjuncts[ci];
      if (!opts.includeTrivial && isTrivialGuardConjunct(conj, action, ctx)) continue;
      const droppedConjunct = toSource(conj);
      const list = sitesByConjunct.get(droppedConjunct) ?? [];
      list.push({ ai, ci, action, conj });
      sitesByConjunct.set(droppedConjunct, list);

      if (probesRun >= maxProbes || now() - t0 > maxMs) { truncated = true; continue; }

      const remaining = conjuncts.filter((_, idx) => idx !== ci);
      const remainingGuard = joinConjuncts(remaining);
      const selfLifecycle = isSelfLifecycleGuard(conj, action, varByName);

      const mutated = cloneIR(ir);
      mutated.actions[ai].guardExpr = remainingGuard;
      probesRun++;
      const res = verify(mutated, { ...opts, maxStates: probeMaxStates, skipValidation: true });
      if (!res.ok) continue;

      for (const inv of res.invariants) {
        if (!provenIds.has(inv.id)) continue;
        if (!inv.violation) { if (leftUnresolved(inv)) unresolved.add(inv.id); continue; }
        const witnessTrace = inv.violation.steps.slice(1).map((s) => s.actionId).filter(id => id !== null);
        singleSiteFlipped.add(`${droppedConjunct}::${inv.id}`);
        findings.push({
          kind: 'guard_drop',
          actionId: action.id,
          actionIds: [action.id],
          multiSite: false,
          actionLabel: action.label || action.id,
          actionClauseId: action.clauseId || '',
          guardExpr: action.guardExpr,
          droppedConjunct,
          conjunctIndex: ci,
          remainingGuard,
          selfLifecycle,
          ...violationDetails(inv, inv.violation, witnessTrace),
        });
      }
    }
  }

  // Multi-site relaxation: drop identical conjuncts shared by >=2 actions simultaneously
  // to catch invariants jointly protected by two guarded transitions.
  for (const [droppedConjunct, sites] of sitesByConjunct.entries()) {
    const distinctActions = [...new Map(sites.map((s) => [s.ai, s])).values()];
    if (distinctActions.length < 2) continue;
    if (probesRun >= maxProbes || now() - t0 > maxMs) { truncated = true; break; }

    const mutated = cloneIR(ir);
    for (const s of distinctActions) {
      const conjs = parsedActions[s.ai].conjuncts;
      const remaining = conjs.filter((c) => toSource(c) !== droppedConjunct);
      mutated.actions[s.ai].guardExpr = joinConjuncts(remaining);
    }
    probesRun++;
    const res = verify(mutated, { ...opts, maxStates: probeMaxStates, skipValidation: true });
    if (!res.ok) continue;

    for (const inv of res.invariants) {
      if (!provenIds.has(inv.id)) continue;
      if (!inv.violation) { if (leftUnresolved(inv)) unresolved.add(inv.id); continue; }
      if (singleSiteFlipped.has(`${droppedConjunct}::${inv.id}`)) continue;
      const witnessTrace = inv.violation.steps.slice(1).map((s) => s.actionId).filter(id => id !== null);
      const first = distinctActions[0].action;
      findings.push({
        kind: 'guard_drop',
        actionId: first.id,
        actionIds: distinctActions.map((s) => s.action.id),
        multiSite: true,
        actionLabel: distinctActions.map((s) => s.action.label || s.action.id).join(' + '),
        actionClauseId: first.clauseId || '',
        guardExpr: distinctActions.map((s) => `${s.action.id}: ${s.action.guardExpr}`).join(' ; '),
        droppedConjunct,
        conjunctIndex: -1,
        remainingGuard: '',
        selfLifecycle: distinctActions.every((s) => isSelfLifecycleGuard(s.conj, s.action, varByName)),
        ...violationDetails(inv, inv.violation, witnessTrace),
      });
    }
  }

  findings.sort((a, b) => Number(a.selfLifecycle) - Number(b.selfLifecycle) || a.witnessLength - b.witnessLength || a.actionId.localeCompare(b.actionId));
  return { ok: true, findings, inconclusive: inconclusiveIds(unresolved, findings), probesRun, truncated, ms: Math.round(now() - t0), baseline };
}

/**
 * Deferral / atomicity probe for multi-effect step-folding.
 * For each action A mutating >=2 state variables simultaneously, tests splitting A
 * into a 2-step prepare/commit pair (`A__prepare` + deferred `A`) using a synthetic
 * pending boolean. Reports any case where an intervening action B can now interleave
 * between prepare and commit to flip a `proven` invariant -> `violated`.
 *
 * Returns { ok, findings, probesRun, truncated, ms, baseline }.
 */
export function findAtomicFolds(ir: IR, opts: ProbeOptions = {}) {
  const t0 = now();
  const validation = opts.skipValidation ? { ok: true, errors: [], warnings: [] } : validateIR(ir);
  if (!validation.ok) return { ok: false, errors: validation.errors, findings: [], inconclusive: [], probesRun: 0, truncated: false, ms: 0, baseline: null };

  const baseline = opts.baseline ?? verify(ir, { ...opts, skipValidation: true });
  if (!baseline.ok) return { ok: false, errors: baseline.errors ?? [], findings: [], inconclusive: [], probesRun: 0, truncated: false, ms: Math.round(now() - t0), baseline };

  const provenIds = new Set(baseline.invariants.filter((v) => v.status === 'proven').map((v) => v.id));
  if (!provenIds.size || ir.vars.length >= 16 || ir.actions.length >= 24) {
    return { ok: true, findings: [], inconclusive: [], probesRun: 0, truncated: false, ms: Math.round(now() - t0), baseline };
  }

  const varByName = new Map(ir.vars.map((v) => [v.name, v]));
  const maxProbes = opts.maxProbes ?? 16;
  const maxMs = opts.maxMs ?? 2000;
  const probeMaxStates = Math.min(opts.maxStates ?? MAX_STATES, opts.probeMaxStates ?? 6000);
  const probeDepth = Math.min((opts.depth ?? ir.depth) + 2, 40);

  const isProgressEffect = (eff: ActionDef['effects'][number]) => {
    const v = varByName.get(eff.var);
    if (!v || v.type !== 'int') return false;
    try {
      const ast = parse(eff.expr);
      return ast.t === 'bin' && (ast.op === '+' || ast.op === '-') && (
        (ast.a.t === 'id' && ast.a.name === eff.var) || (ast.b.t === 'id' && ast.b.name === eff.var)
      );
    } catch {
      return false;
    }
  };

  const findings = [];
  const unresolved = new Set<string>();
  let probesRun = 0;
  let truncated = false;

  const takenNames = new Set<string>([
    ...ir.vars.map((v) => v.name),
    ...ir.params.map((p) => p.name),
    ...ir.assumptions.map((a) => a.id),
  ]);
  const takenActionIds = new Set<string>(ir.actions.map((a) => a.id));
  let pendingVar = '__fold_pending';
  for (let suffix = 1; takenNames.has(pendingVar); suffix++) {
    pendingVar = `__fold_pending_${suffix}`;
  }

  for (let ai = 0; ai < ir.actions.length; ai++) {
    const action = ir.actions[ai];
    if (action.effects.length < 2) continue;
    if (probesRun >= maxProbes || now() - t0 > maxMs) { truncated = true; break; }

    // Partition into progress/counter effects (phase 1) vs consequence/lifecycle effects (phase 2).
    // Only probe genuine two-phase step folds that combine a progress/balance/counter update
    // with a lifecycle (enum/bool) consequence — never synthesize an artificial empty-prepare
    // TOCTOU split on single-event atomic state updates (e.g. flipping two flags together).
    const progress = action.effects.filter(isProgressEffect);
    const consequence = action.effects.filter((e) => !isProgressEffect(e));
    const hasLifecycleEffect = consequence.some((e) => {
      const v = varByName.get(e.var);
      return v && (v.type === 'enum' || v.type === 'bool');
    });
    if (!progress.length || !consequence.length || !hasLifecycleEffect) continue;
    const phase1Effects = progress;
    const phase2Effects = consequence;

    let prepId = `${action.id}__prepare`;
    for (let suffix = 1; takenActionIds.has(prepId); suffix++) {
      prepId = `${action.id}__prepare_${suffix}`;
    }
    const mutated = cloneIR(ir);
    mutated.vars.push({ name: pendingVar, type: 'bool', init: false, label: `${action.label} pending`, clauseId: action.clauseId || '' });
    const prepAction = {
      id: prepId,
      name: prepId,
      label: `${action.label} (condition met / pending)`,
      clauseId: action.clauseId || '',
      guardExpr: `(${action.guardExpr}) && !${pendingVar}`,
      effects: [...phase1Effects.map((e) => ({ ...e })), { var: pendingVar, expr: 'true' }],
      description: 'Phase 1 of deferred action split.',
    };
    const commitAction = {
      ...mutated.actions[ai],
      guardExpr: pendingVar,
      effects: [...phase2Effects.map((e) => ({ ...e })), { var: pendingVar, expr: 'false' }],
    };
    mutated.actions.splice(ai, 1, prepAction, commitAction);

    probesRun++;
    const res = verify(mutated, { ...opts, depth: probeDepth, maxStates: probeMaxStates, skipValidation: true });
    if (!res.ok) continue;

    for (const inv of res.invariants) {
      if (!provenIds.has(inv.id)) continue;
      if (!inv.violation) { if (leftUnresolved(inv)) unresolved.add(inv.id); continue; }
      const witnessTrace = inv.violation.steps.slice(1).map((s) => s.actionId).filter(id => id !== null);
      const prepIdx = witnessTrace.indexOf(prepId);
      const commitIdx = witnessTrace.lastIndexOf(action.id);
      if (prepIdx < 0 || commitIdx <= prepIdx) continue;
      // Require at least one genuinely intervening OTHER action between prepare and commit.
      const interveningActions = witnessTrace.slice(prepIdx + 1, commitIdx).filter((id) => id !== prepId && id !== action.id);
      if (!interveningActions.length) continue;

      findings.push({
        kind: 'atomic_fold',
        actionId: action.id,
        actionLabel: action.label || action.id,
        actionClauseId: action.clauseId || '',
        guardExpr: action.guardExpr,
        phase1Vars: phase1Effects.map((e) => e.var),
        phase2Vars: phase2Effects.map((e) => e.var),
        interveningActions: [...new Set(interveningActions)],
        ...violationDetails(inv, inv.violation, witnessTrace),
      });
    }
  }

  findings.sort((a, b) => a.witnessLength - b.witnessLength || a.actionId.localeCompare(b.actionId));
  return { ok: true, findings, inconclusive: inconclusiveIds(unresolved, findings), probesRun, truncated, ms: Math.round(now() - t0), baseline };
}

/**
 * Deterministic spec mutation sanity check ("does each proven invariant have teeth?").
 * Allocates dedicated budget across 3 mutation phases:
 *   Phase 1: guard relaxation (dropping top-level conjuncts)
 *   Phase 2: in-domain effect perturbation (including stuttered-effect mutant)
 *   Phase 3: combined guard=true + effect perturbation
 *
 * Per-invariant status:
 *   - 'has_teeth': falsified by at least one mutant
 *   - 'survived_mutations': survived all completed phases (tautological or domain-trapped)
 *   - 'inconclusive': budget ran out before all phases completed, or a mutant could be
 *     neither falsified nor soundly re-proved (never labeled toothless)
 */
export function checkSpecTeeth(ir: IR, opts: ProbeOptions = {}) {
  const t0 = now();
  const validation = opts.skipValidation ? { ok: true, errors: [], warnings: [] } : validateIR(ir);
  if (!validation.ok) {
    return {
      ok: false, errors: validation.errors, checked: 0, truncated: false,
      withTeeth: [], survivedMutations: [], inconclusive: [], toothless: [],
      invariants: [], mutationsTried: 0, ms: 0, baseline: null,
    };
  }

  const baseline = opts.baseline ?? verify(ir, { ...opts, skipValidation: true });
  if (!baseline.ok) {
    return {
      ok: false, errors: baseline.errors ?? [], checked: 0, truncated: false,
      withTeeth: [], survivedMutations: [], inconclusive: [], toothless: [],
      invariants: [], mutationsTried: 0, ms: Math.round(now() - t0), baseline,
    };
  }

  const proven = baseline.invariants.filter((v) => v.status === 'proven');
  if (!proven.length) {
    return {
      ok: true, checked: 0, truncated: false,
      withTeeth: [], survivedMutations: [], inconclusive: [], toothless: [],
      invariants: [], mutationsTried: 0, ms: Math.round(now() - t0), baseline,
    };
  }

  const invById = new Map(ir.invariants.map((v) => [v.id, v]));
  const varByName = new Map(ir.vars.map((v) => [v.name, v]));
  type Mutation = { kind: string; actionId: string; mutation: string };
  const brokenBy = new Map<string, Mutation & { witnessTrace: string[] }>();
  const remaining = new Set(proven.map((v) => v.id));
  // Invariants some mutant neither violated nor soundly re-proved (state cap, depth bound,
  // runtime error): "survived" would overclaim, so they end up inconclusive.
  const unresolved = new Set<string>();

  const maxMutations = opts.maxMutations ?? 64;
  const maxMs = opts.maxMs ?? 2500;
  const probeMaxStates = Math.min(opts.maxStates ?? MAX_STATES, opts.probeMaxStates ?? 4000);
  let mutationsTried = 0;
  let budgetExhausted = maxMutations <= 0;

  const effectCandidatesFor = (eff: ActionDef['effects'][number]) => {
    const v = varByName.get(eff.var);
    if (!v) return [];
    const out = [];
    // Stuttered-effect mutant: retain prior value instead of applying the effect.
    if (eff.expr.trim() !== eff.var) out.push(eff.var);
    if (v.type === 'int') {
      if (Number.isSafeInteger(v.min) && String(v.min) !== eff.expr.trim()) out.push(String(v.min));
      if (Number.isSafeInteger(v.max) && String(v.max) !== eff.expr.trim()) out.push(String(v.max));
      if (Number.isSafeInteger(v.min) && Number.isSafeInteger(v.max) && v.max > v.min) {
        const osc = `(${eff.var} == ${v.min} ? ${v.min + 1} : ${v.min})`;
        if (osc !== eff.expr.trim()) out.push(osc);
      }
    } else if (v.type === 'bool') {
      out.push(eff.expr.trim() === 'true' ? 'false' : eff.expr.trim() === 'false' ? 'true' : `!(${eff.expr})`);
    } else if (v.type === 'enum') {
      for (const val of v.values) {
        const lit = `'${val}'`;
        if (lit !== eff.expr.trim()) out.push(lit);
      }
    }
    return out;
  };

  const tryMutation = (mutated: IR, desc: Mutation) => {
    if (!remaining.size) return false;
    if (mutationsTried >= maxMutations || now() - t0 > maxMs) {
      budgetExhausted = true;
      return false;
    }
    mutationsTried++;
    const res = verify(mutated, { ...opts, maxStates: probeMaxStates, skipValidation: true });
    if (!res.ok) return true;
    for (const inv of res.invariants) {
      if (!remaining.has(inv.id)) continue;
      // A concrete violating run is existential evidence, whatever happened in other readings.
      if (inv.violation) {
        remaining.delete(inv.id);
        brokenBy.set(inv.id, {
          ...desc,
          witnessTrace: inv.violation.steps.slice(1).map((s) => s.actionId).filter(id => id !== null),
        });
      } else if (leftUnresolved(inv)) unresolved.add(inv.id);
    }
    return true;
  };

  // Dedicated per-phase budgets so guard relaxation cannot starve effect perturbation.
  const phase1Cap = Math.max(1, Math.floor(maxMutations * 0.4));
  const phase2Cap = Math.max(1, Math.floor(maxMutations * 0.4));

  // Phase 1: Guard relaxation (drop each top-level conjunct).
  let p1Used = 0;
  for (let ai = 0; ai < ir.actions.length && remaining.size && !budgetExhausted; ai++) {
    const action = ir.actions[ai];
    let conjuncts;
    try { conjuncts = topConjuncts(parse(action.guardExpr)); } catch { continue; }
    for (let ci = 0; ci < conjuncts.length && remaining.size; ci++) {
      if (p1Used >= phase1Cap) { budgetExhausted = true; break; }
      const kept = conjuncts.filter((_, idx) => idx !== ci);
      const mutated = cloneIR(ir);
      mutated.actions[ai].guardExpr = joinConjuncts(kept);
      p1Used++;
      if (!tryMutation(mutated, {
        kind: 'guard_relaxation',
        actionId: action.id,
        mutation: `drop guard conjunct "${toSource(conjuncts[ci])}"`,
      })) break;
    }
  }

  // Phase 2: In-domain effect perturbation (reserved budget, runs even if Phase 1 hit its cap).
  let p2Used = 0;
  if (remaining.size && maxMutations > 0) {
    for (let ai = 0; ai < ir.actions.length && remaining.size; ai++) {
      const action = ir.actions[ai];
      for (let ei = 0; ei < action.effects.length && remaining.size; ei++) {
        const eff = action.effects[ei];
        for (const expr of effectCandidatesFor(eff)) {
          if (!remaining.size) break;
          if (p2Used >= phase2Cap || mutationsTried >= maxMutations || now() - t0 > maxMs) {
            budgetExhausted = true;
            break;
          }
          const mutated = cloneIR(ir);
          mutated.actions[ai].effects[ei].expr = expr;
          p2Used++;
          tryMutation(mutated, {
            kind: 'effect_perturbation',
            actionId: action.id,
            mutation: `set ${eff.var} = ${expr}`,
          });
        }
        if (p2Used >= phase2Cap || mutationsTried >= maxMutations || now() - t0 > maxMs) break;
      }
      if (p2Used >= phase2Cap || mutationsTried >= maxMutations || now() - t0 > maxMs) break;
    }
  }

  // Phase 3: Combined guard relaxation (`true`) + effect perturbation on the same action
  // (catches invariants guarded by actions whose original guard prevented the perturbed effect from firing).
  if (remaining.size && maxMutations > 0) {
    for (let ai = 0; ai < ir.actions.length && remaining.size; ai++) {
      const action = ir.actions[ai];
      for (let ei = 0; ei < action.effects.length && remaining.size; ei++) {
        const eff = action.effects[ei];
        const cands = effectCandidatesFor(eff).slice(0, 2);
        for (const expr of cands) {
          if (!remaining.size) break;
          if (mutationsTried >= maxMutations || now() - t0 > maxMs) {
            budgetExhausted = true;
            break;
          }
          const mutated = cloneIR(ir);
          mutated.actions[ai].guardExpr = 'true';
          mutated.actions[ai].effects[ei].expr = expr;
          tryMutation(mutated, {
            kind: 'combined_guard_effect',
            actionId: action.id,
            mutation: `set guardExpr = true and ${eff.var} = ${expr}`,
          });
        }
        if (mutationsTried >= maxMutations || now() - t0 > maxMs) break;
      }
      if (mutationsTried >= maxMutations || now() - t0 > maxMs) break;
    }
  }

  const truncated = remaining.size > 0 && budgetExhausted;
  const invariants = proven.map((v) => {
    const orig = invById.get(v.id);
    const hit = brokenBy.get(v.id) ?? null;
    const status = hit !== null ? 'has_teeth' : (truncated || unresolved.has(v.id) ? 'inconclusive' : 'survived_mutations');
    return {
      id: v.id,
      name: orig?.name || v.id,
      status,
      hasTeeth: hit !== null,
      brokenBy: hit,
    };
  });

  const withTeeth = invariants.filter((i) => i.status === 'has_teeth').map((i) => i.id);
  const survivedMutations = invariants.filter((i) => i.status === 'survived_mutations').map((i) => i.id);
  const inconclusive = invariants.filter((i) => i.status === 'inconclusive').map((i) => i.id);

  return {
    ok: true,
    checked: proven.length,
    truncated,
    withTeeth,
    survivedMutations,
    inconclusive,
    toothless: survivedMutations,
    invariants,
    mutationsTried,
    ms: Math.round(now() - t0),
    baseline,
  };
}
