import { type Expression, toSource, parse, ExprError, identifiers, walk, matchIdStr } from './expr.ts';
import type { ActionDef, VarDef, InvariantVerdict, IR, CheckResult, VerifyOptions, CheckedModel } from './types.ts';
import { now, verify, MAX_STATES, stepActionIds } from './solver-core.ts';
import { validateIR, cloneIR } from './ir.ts';

interface ProbeOptions extends VerifyOptions {
  baseline?: CheckResult; maxProbes?: number; includeTrivial?: boolean;
  maxMutations?: number; maxMs?: number; probeMaxStates?: number;
}

export function topConjuncts(ast: Expression, out: Expression[] = []) {
  if (ast.t === 'bin' && ast.op === '&&') {
    topConjuncts(ast.a, out);
    topConjuncts(ast.b, out);
  } else out.push(ast);
  return out;
}
export const joinConjuncts = (asts: Expression[]) => (asts.length ? asts.map((a) => toSource(a, 2)).join(' && ') : 'true');

const COMP_FLIP: Record<string, string> = { '<': '>', '<=': '>=', '>': '<', '>=': '<=' };

function isBoolLiteral(expr: string, expected: boolean) {
  try {
    const ast = parse(expr);
    return ast.t === 'bool' && ast.v === expected;
  } catch (e) {
    if (!(e instanceof ExprError)) throw e;
    return false;
  }
}

function enumExprOutcomes(ast: Expression, varName: string, out: { literals: Set<string>; stutters: boolean }): boolean {
  if (ast.t === 'str') {
    out.literals.add(ast.v);
    return true;
  }
  if (ast.t === 'id' && ast.name === varName) {
    out.stutters = true;
    return true;
  }
  if (ast.t === 'cond') return enumExprOutcomes(ast.a, varName, out) && enumExprOutcomes(ast.b, varName, out);
  return ast.t === 'call' && ast.fn === 'if' && ast.args.length === 3
    && enumExprOutcomes(ast.args[1], varName, out) && enumExprOutcomes(ast.args[2], varName, out);
}

function analyzeEnumEffect(eff: ActionDef['effects'][number]) {
  try {
    const out = { literals: new Set<string>(), stutters: false };
    return enumExprOutcomes(parse(eff.expr), eff.var, out) ? out : null;
  } catch (e) {
    if (!(e instanceof ExprError)) throw e;
    return null;
  }
}

function isEnumSetupPhaseGuard(conj: Expression, action: ActionDef, varByName: Map<string, VarDef>, allActions: ActionDef[]): boolean {
  const pair = matchIdStr(conj, ['==']), v = pair ? varByName.get(pair[0]) : null;
  if (!v || v.type !== 'enum' || v.init !== pair![1]) return false;
  const eff = action.effects.find((e) => e.var === v.name);
  if (eff) {
    const res = analyzeEnumEffect(eff);
    return Boolean(res && !res.stutters && res.literals.size > 0 && !res.literals.has(v.init));
  }
  if (!action.effects.length) return false;
  let leavesInit = false;
  for (const act of allActions) for (const e of act.effects) {
    if (e.var !== v.name) continue;
    const res = analyzeEnumEffect(e);
    if (!res || res.literals.has(v.init)) return false;
    if (res.literals.size > 0) leavesInit = true;
  }
  return leavesInit;
}

function isSelfLifecycleGuard(conj: Expression, action: ActionDef, varByName: Map<string, VarDef>, allActions: ActionDef[]) {
  const boolVar = conj.t === 'un' && conj.op === '!' && conj.a.t === 'id' ? { name: conj.a.name, init: false, next: true }
    : conj.t === 'id' ? { name: conj.name, init: true, next: false } : null;
  if (boolVar) {
    const v = varByName.get(boolVar.name);
    const eff = v?.type === 'bool' && v.init === boolVar.init ? action.effects.find((e) => e.var === v.name) : null;
    if (eff && isBoolLiteral(eff.expr, boolVar.next)) return true;
  }
  return isEnumSetupPhaseGuard(conj, action, varByName, allActions);
}

function isTrivialGuardConjunct(
  conj: Expression, action: ActionDef,
  { varByName, assumptionIds, invVarNames, actions }: { varByName: Map<string, VarDef>; assumptionIds: Set<string>; invVarNames: Set<string>; actions: ActionDef[] },
) {
  const ids = [...identifiers(conj)];
  if (ids.some((id) => assumptionIds.has(id)) || !ids.some((id) => varByName.has(id)) || isEnumSetupPhaseGuard(conj, action, varByName, actions)) return true;
  if (conj.t === 'bin' && Object.hasOwn(COMP_FLIP, conj.op)) {
    const isCap = (varNode: Expression, numNode: Expression, op: string) => {
      if (varNode.t !== 'id' || numNode.t !== 'num') return false;
      const v = varByName.get(varNode.name);
      const eff = v?.type === 'int' && !invVarNames.has(v.name) ? action.effects.find((e) => e.var === v.name) : null;
      return Boolean(v?.type === 'int' && eff && (((op === '<' || op === '<=') && numNode.v === v.max) || ((op === '>' || op === '>=') && numNode.v === v.min && eff.expr.includes('-'))));
    };
    return isCap(conj.a, conj.b, conj.op) || isCap(conj.b, conj.a, COMP_FLIP[conj.op]);
  }
  return false;
}

const leftUnresolved = (inv: InvariantVerdict) => !inv.violation && (inv.status === 'incomplete' || inv.status === 'error');
const violationDetails = (inv: InvariantVerdict, trace: NonNullable<InvariantVerdict['violation']>, witnessTrace: string[]) => ({
  flippedInvariantId: inv.id, flippedInvariantName: inv.name || inv.id, flippedInvariantEnglish: inv.english || '',
  flippedInvariantClauseId: inv.clauseId || '', witnessTrace, witnessLength: witnessTrace.length, witnessFinalState: trace.steps.at(-1)?.state ?? null,
});

function prepareProbe(ir: IR, opts: ProbeOptions, t0: number):
  | { ok: true; baseline: CheckedModel; proven: InvariantVerdict[]; provenIds: Set<string> }
  | { ok: false; errors: ReturnType<typeof validateIR>['errors']; baseline: CheckResult | null; ms: number } {
  const validation = opts.skipValidation ? { ok: true, errors: [], warnings: [] } : validateIR(ir);
  if (!validation.ok) return { ok: false, errors: validation.errors, baseline: null, ms: 0 };
  const baseline = opts.baseline ?? verify(ir, { ...opts, skipValidation: true });
  if (!baseline.ok) return { ok: false, errors: baseline.errors ?? [], baseline, ms: Math.round(now() - t0) };
  const proven = baseline.invariants.filter((v) => v.status === 'proven');
  return { ok: true, baseline, proven, provenIds: new Set(proven.map((v) => v.id)) };
}

function createProbeRunner(
  opts: ProbeOptions, t0: number, targetIds: Set<string>,
  { maxProbes, maxMs, probeMaxStates, depth }: { maxProbes: number; maxMs: number; probeMaxStates: number; depth?: number },
) {
  const unresolved = new Set<string>();
  let count = 0, truncated = false;
  const overBudget = () => count >= maxProbes || now() - t0 > maxMs;
  const run = (mutated: IR, onViolation: (inv: InvariantVerdict, trace: NonNullable<InvariantVerdict['violation']>, witnessTrace: string[]) => void) => {
    count++;
    const res = verify(mutated, { ...opts, ...(depth !== undefined ? { depth } : {}), maxStates: probeMaxStates, skipValidation: true });
    if (!res.ok) return;
    for (const inv of res.invariants) {
      if (!targetIds.has(inv.id)) continue;
      if (inv.violation) onViolation(inv, inv.violation, stepActionIds(inv.violation.steps));
      else if (leftUnresolved(inv)) unresolved.add(inv.id);
    }
  };
  return {
    unresolved, run, overBudget,
    get count() { return count; },
    get truncated() { return truncated; },
    markTruncated() { truncated = true; },
    inconclusive: (findings: { flippedInvariantId: string }[]) => {
      const flipped = new Set(findings.map((f) => f.flippedInvariantId));
      return [...unresolved].filter((id) => !flipped.has(id)).sort();
    },
  };
}

export function findSensitiveGuards(ir: IR, opts: ProbeOptions = {}) {
  const t0 = now(), prep = prepareProbe(ir, opts, t0);
  if (!prep.ok) return { ok: false, errors: prep.errors, findings: [], inconclusive: [], probesRun: 0, truncated: false, ms: prep.ms, baseline: prep.baseline };
  const { baseline, provenIds } = prep;
  if (!provenIds.size) return { ok: true, findings: [], inconclusive: [], probesRun: 0, truncated: false, ms: Math.round(now() - t0), baseline };

  const varByName = new Map(ir.vars.map((v) => [v.name, v]));
  const invVarNames = new Set(ir.invariants.flatMap((inv) => [...identifiers(parse(inv.expr))].map((id) => id.replace(/^(prev|next)_/, ''))));
  const ctx = { varByName, assumptionIds: new Set(ir.assumptions.map((a) => a.id)), invVarNames, actions: ir.actions };
  const runner = createProbeRunner(opts, t0, provenIds, {
    maxProbes: opts.maxProbes ?? 60, maxMs: opts.maxMs ?? 3000, probeMaxStates: Math.min(opts.maxStates ?? MAX_STATES, opts.probeMaxStates ?? 6000),
  });
  const findings: (ReturnType<typeof violationDetails> & {
    kind: 'guard_drop'; actionId: string; actionIds: string[]; multiSite: boolean; actionLabel: string; actionClauseId: string;
    guardExpr: string; droppedConjunct: string; conjunctIndex: number; remainingGuard: string; selfLifecycle: boolean;
  })[] = [];
  const singleFlipped = new Set<string>(), sitesByConj = new Map<string, { ai: number; ci: number; action: ActionDef; conj: Expression }[]>();
  const parsedActions = ir.actions.map((action, ai) => {
    try { return { ai, action, conjuncts: topConjuncts(parse(action.guardExpr)) }; } catch { return { ai, action, conjuncts: [] as Expression[] }; }
  });

  for (const { ai, action, conjuncts } of parsedActions) {
    for (let ci = 0; ci < conjuncts.length; ci++) {
      const conj = conjuncts[ci];
      if (!opts.includeTrivial && isTrivialGuardConjunct(conj, action, ctx)) continue;
      const droppedConjunct = toSource(conj);
      (sitesByConj.get(droppedConjunct) ?? sitesByConj.set(droppedConjunct, []).get(droppedConjunct)!).push({ ai, ci, action, conj });
      if (runner.overBudget()) {
        runner.markTruncated();
        continue;
      }
      const remainingGuard = joinConjuncts(conjuncts.filter((_, idx) => idx !== ci));
      const selfLifecycle = isSelfLifecycleGuard(conj, action, varByName, ir.actions);
      const mutated = cloneIR(ir);
      mutated.actions[ai].guardExpr = remainingGuard;
      runner.run(mutated, (inv, trace, witnessTrace) => {
        singleFlipped.add(`${droppedConjunct}::${inv.id}`);
        findings.push({
          kind: 'guard_drop', actionId: action.id, actionIds: [action.id], multiSite: false,
          actionLabel: action.label || action.id, actionClauseId: action.clauseId || '',
          guardExpr: action.guardExpr, droppedConjunct, conjunctIndex: ci, remainingGuard, selfLifecycle,
          ...violationDetails(inv, trace, witnessTrace),
        });
      });
    }
  }
  for (const [droppedConjunct, sites] of sitesByConj) {
    const distinct = [...new Map(sites.map((s) => [s.ai, s])).values()];
    if (distinct.length < 2) continue;
    if (runner.overBudget()) {
      runner.markTruncated();
      break;
    }
    const mutated = cloneIR(ir);
    for (const s of distinct) mutated.actions[s.ai].guardExpr = joinConjuncts(parsedActions[s.ai].conjuncts.filter((c) => toSource(c) !== droppedConjunct));
    const first = distinct[0].action;
    runner.run(mutated, (inv, trace, witnessTrace) => {
      if (singleFlipped.has(`${droppedConjunct}::${inv.id}`)) return;
      findings.push({
        kind: 'guard_drop', actionId: first.id, actionIds: distinct.map((s) => s.action.id), multiSite: true,
        actionLabel: distinct.map((s) => s.action.label || s.action.id).join(' + '), actionClauseId: first.clauseId || '',
        guardExpr: distinct.map((s) => `${s.action.id}: ${s.action.guardExpr}`).join(' ; '),
        droppedConjunct, conjunctIndex: -1, remainingGuard: '',
        selfLifecycle: distinct.every((s) => isSelfLifecycleGuard(s.conj, s.action, varByName, ir.actions)),
        ...violationDetails(inv, trace, witnessTrace),
      });
    });
  }
  findings.sort((a, b) => Number(a.selfLifecycle) - Number(b.selfLifecycle) || a.witnessLength - b.witnessLength || a.actionId.localeCompare(b.actionId));
  return { ok: true, findings, inconclusive: runner.inconclusive(findings), probesRun: runner.count, truncated: runner.truncated, ms: Math.round(now() - t0), baseline };
}

export function findAtomicFolds(ir: IR, opts: ProbeOptions = {}) {
  const t0 = now(), prep = prepareProbe(ir, opts, t0);
  if (!prep.ok) return { ok: false, errors: prep.errors, findings: [], inconclusive: [], probesRun: 0, truncated: false, ms: prep.ms, baseline: prep.baseline };
  const { baseline, provenIds } = prep;
  if (!provenIds.size || ir.vars.length >= 16 || ir.actions.length >= 24) {
    return { ok: true, findings: [], inconclusive: [], probesRun: 0, truncated: false, ms: Math.round(now() - t0), baseline };
  }

  const varByName = new Map(ir.vars.map((v) => [v.name, v]));
  const runner = createProbeRunner(opts, t0, provenIds, {
    maxProbes: opts.maxProbes ?? 16, maxMs: opts.maxMs ?? 2000,
    probeMaxStates: Math.min(opts.maxStates ?? MAX_STATES, opts.probeMaxStates ?? 6000), depth: Math.min((opts.depth ?? ir.depth) + 2, 40),
  });
  const isProgressEffect = (eff: ActionDef['effects'][number]) => {
    if (varByName.get(eff.var)?.type !== 'int') return false;
    try {
      const ast = parse(eff.expr);
      return ast.t === 'bin' && (ast.op === '+' || ast.op === '-') && ((ast.a.t === 'id' && ast.a.name === eff.var) || (ast.b.t === 'id' && ast.b.name === eff.var));
    } catch { return false; }
  };
  const freshName = (base: string, taken: Set<string>) => {
    let out = base;
    for (let s = 1; taken.has(out); s++) out = `${base}_${s}`;
    return out;
  };
  const pendingVar = freshName('__fold_pending', new Set([...ir.vars.map((v) => v.name), ...ir.params.map((p) => p.name), ...ir.assumptions.map((a) => a.id)]));
  const takenActions = new Set(ir.actions.map((a) => a.id));
  const findings: (ReturnType<typeof violationDetails> & {
    kind: 'atomic_fold'; actionId: string; actionLabel: string; actionClauseId: string;
    guardExpr: string; phase1Vars: string[]; phase2Vars: string[]; interveningActions: string[];
  })[] = [];

  for (let ai = 0; ai < ir.actions.length; ai++) {
    const action = ir.actions[ai];
    if (action.effects.length < 2) continue;
    if (runner.overBudget()) {
      runner.markTruncated();
      break;
    }
    const phase1 = action.effects.filter(isProgressEffect), phase2 = action.effects.filter((e) => !isProgressEffect(e));
    if (!phase1.length || !phase2.length || !phase2.some((e) => ['enum', 'bool'].includes(varByName.get(e.var)?.type ?? ''))) continue;

    const prepId = freshName(`${action.id}__prepare`, takenActions);
    const mutated = cloneIR(ir);
    mutated.vars.push({ name: pendingVar, type: 'bool', init: false, label: `${action.label} pending`, clauseId: action.clauseId || '' });
    mutated.actions.splice(ai, 1, {
      id: prepId, name: prepId, label: `${action.label} (condition met / pending)`, clauseId: action.clauseId || '',
      guardExpr: `(${action.guardExpr}) && !${pendingVar}`,
      effects: [...phase1.map((e) => ({ ...e })), { var: pendingVar, expr: 'true' }], description: 'Phase 1 of deferred action split.',
    }, { ...mutated.actions[ai], guardExpr: pendingVar, effects: [...phase2.map((e) => ({ ...e })), { var: pendingVar, expr: 'false' }] });
    runner.run(mutated, (inv, trace, witnessTrace) => {
      const prepIdx = witnessTrace.indexOf(prepId), commitIdx = witnessTrace.lastIndexOf(action.id);
      if (prepIdx < 0 || commitIdx <= prepIdx) return;
      const intervening = witnessTrace.slice(prepIdx + 1, commitIdx).filter((id) => id !== prepId && id !== action.id);
      if (!intervening.length) return;
      findings.push({
        kind: 'atomic_fold', actionId: action.id, actionLabel: action.label || action.id, actionClauseId: action.clauseId || '',
        guardExpr: action.guardExpr, phase1Vars: phase1.map((e) => e.var), phase2Vars: phase2.map((e) => e.var),
        interveningActions: [...new Set(intervening)], ...violationDetails(inv, trace, witnessTrace),
      });
    });
  }
  findings.sort((a, b) => a.witnessLength - b.witnessLength || a.actionId.localeCompare(b.actionId));
  return { ok: true, findings, inconclusive: runner.inconclusive(findings), probesRun: runner.count, truncated: runner.truncated, ms: Math.round(now() - t0), baseline };
}

export function checkSpecTeeth(ir: IR, opts: ProbeOptions = {}) {
  const t0 = now();
  const empty = (ok: boolean, baseline: CheckResult | null, ms: number, errors?: ReturnType<typeof validateIR>['errors']) => ({
    ok, ...(errors ? { errors } : {}), checked: 0, truncated: false,
    withTeeth: [] as string[], survivedMutations: [] as string[], inconclusive: [] as string[], toothless: [] as string[],
    invariants: [] as { id: string; name: string; status: string; hasTeeth: boolean; brokenBy: { kind: string; actionId: string; mutation: string; witnessTrace: string[] } | null }[],
    mutationsTried: 0, ms, baseline,
  });
  const prep = prepareProbe(ir, opts, t0);
  if (!prep.ok) return empty(false, prep.baseline, prep.ms, prep.errors);
  const { baseline, proven } = prep;
  if (!proven.length) return empty(true, baseline, Math.round(now() - t0));

  const invById = new Map(ir.invariants.map((v) => [v.id, v])), varByName = new Map(ir.vars.map((v) => [v.name, v]));
  type Mutation = { kind: string; actionId: string; mutation: string };
  const brokenBy = new Map<string, Mutation & { witnessTrace: string[] }>(), remaining = new Set(proven.map((v) => v.id));
  const maxMutations = opts.maxMutations ?? 64;
  const runner = createProbeRunner(opts, t0, remaining, {
    maxProbes: maxMutations, maxMs: opts.maxMs ?? 2500, probeMaxStates: Math.min(opts.maxStates ?? MAX_STATES, opts.probeMaxStates ?? 4000),
  });
  let budgetExhausted = maxMutations <= 0;

  const effectCandidatesFor = (eff: ActionDef['effects'][number]) => {
    const v = varByName.get(eff.var);
    if (!v) return [];
    const cur = eff.expr.trim(), out = cur !== eff.var ? [eff.var] : [];
    if (v.type === 'int') {
      for (const bnd of [v.min, v.max]) if (Number.isSafeInteger(bnd) && String(bnd) !== cur) out.push(String(bnd));
      if (Number.isSafeInteger(v.min) && Number.isSafeInteger(v.max) && v.max > v.min) {
        const osc = `(${eff.var} == ${v.min} ? ${v.min + 1} : ${v.min})`;
        if (osc !== cur) out.push(osc);
      }
    } else if (v.type === 'bool') out.push(cur === 'true' ? 'false' : cur === 'false' ? 'true' : `!(${eff.expr})`);
    else for (const val of v.values) if (`'${val}'` !== cur) out.push(`'${val}'`);
    return out;
  };

  const invMeta = new Map(ir.invariants.map((inv) => {
    const stepActions = new Set<string>(), writeVars = new Set<string>(), allVars = new Set<string>();
    try {
      const ast = parse(inv.expr);
      walk(ast, (n) => {
        const pair = matchIdStr(n, ['==', '!=']);
        if (pair?.[0] === 'action') stepActions.add(pair[1]);
      });
      for (const id of identifiers(ast)) {
        const base = id.replace(/^(prev|next)_/, '');
        if (!varByName.has(base)) continue;
        allVars.add(base);
        if (!id.startsWith('prev_')) writeVars.add(base);
      }
    } catch (e) { if (!(e instanceof ExprError)) throw e; }
    return [inv.id, { stepActions, writeVars, allVars }] as const;
  }));

  const priority = (ai: number, varName?: string) => {
    const action = ir.actions[ai];
    let best = 3;
    for (const invId of remaining) {
      const meta = invMeta.get(invId);
      if (!meta) continue;
      const hitAct = meta.stepActions.has(action.id);
      if (varName === undefined) {
        if (hitAct) return 0;
        if (best > 1 && action.effects.some((e) => meta.writeVars.has(e.var))) best = 1;
        else if (best > 2 && action.effects.some((e) => meta.allVars.has(e.var))) best = 2;
      } else {
        const hitW = meta.writeVars.has(varName);
        if (hitAct && hitW) return 0;
        if (best > 1 && hitW) best = 1;
        else if (best > 2 && (hitAct || meta.allVars.has(varName) || action.effects.some((e) => meta.writeVars.has(e.var)))) best = 2;
      }
    }
    return best;
  };

  const runPhase = <T>(items: T[], phaseCap: number, priOf: (item: T) => number, build: (item: T) => { mutated: IR; desc: Mutation }) => {
    if (!remaining.size || maxMutations <= 0) return;
    const pending = items.slice();
    for (let used = 0; pending.length && remaining.size; used++) {
      if (used >= phaseCap || runner.overBudget()) {
        budgetExhausted = true;
        break;
      }
      let bestPos = 0, bestPri = priOf(pending[0]);
      for (let i = 1; i < pending.length && bestPri > 0; i++) {
        const pri = priOf(pending[i]);
        if (pri < bestPri) {
          bestPri = pri;
          bestPos = i;
        }
      }
      const { mutated, desc } = build(pending.splice(bestPos, 1)[0]);
      runner.run(mutated, (inv, _trace, witnessTrace) => {
        remaining.delete(inv.id);
        brokenBy.set(inv.id, { ...desc, witnessTrace });
      });
    }
  };

  const effectItems = (perEffectCap = Infinity) => ir.actions.flatMap((action, ai) =>
    action.effects.flatMap((eff, ei) => effectCandidatesFor(eff).slice(0, perEffectCap).map((expr) => ({ ai, ei, expr }))));
  const phaseCap = Math.max(1, Math.floor(maxMutations * 0.4));

  runPhase(
    ir.actions.flatMap((a, ai) => {
      try { return topConjuncts(parse(a.guardExpr)).map((_, ci, conjuncts) => ({ ai, ci, conjuncts })); } catch { return []; }
    }),
    phaseCap, (it) => priority(it.ai), ({ ai, ci, conjuncts }) => {
      const mutated = cloneIR(ir);
      mutated.actions[ai].guardExpr = joinConjuncts(conjuncts.filter((_, idx) => idx !== ci));
      return { mutated, desc: { kind: 'guard_relaxation', actionId: ir.actions[ai].id, mutation: `drop guard conjunct "${toSource(conjuncts[ci])}"` } };
    },
  );
  runPhase(effectItems(), phaseCap, ({ ai, ei }) => priority(ai, ir.actions[ai].effects[ei].var), ({ ai, ei, expr }) => {
    const mutated = cloneIR(ir);
    mutated.actions[ai].effects[ei].expr = expr;
    return { mutated, desc: { kind: 'effect_perturbation', actionId: ir.actions[ai].id, mutation: `set ${ir.actions[ai].effects[ei].var} = ${expr}` } };
  });
  runPhase(effectItems(2), maxMutations, ({ ai, ei }) => priority(ai, ir.actions[ai].effects[ei].var), ({ ai, ei, expr }) => {
    const mutated = cloneIR(ir);
    mutated.actions[ai].guardExpr = 'true';
    mutated.actions[ai].effects[ei].expr = expr;
    return { mutated, desc: { kind: 'combined_guard_effect', actionId: ir.actions[ai].id, mutation: `set guardExpr = true and ${ir.actions[ai].effects[ei].var} = ${expr}` } };
  });

  const truncated = remaining.size > 0 && budgetExhausted;
  const invariants = proven.map((v) => {
    const hit = brokenBy.get(v.id) ?? null;
    const status = hit ? 'has_teeth' : truncated || runner.unresolved.has(v.id) ? 'inconclusive' : 'survived_mutations';
    return { id: v.id, name: invById.get(v.id)?.name || v.id, status, hasTeeth: hit !== null, brokenBy: hit };
  });
  const byStatus = (st: string) => invariants.filter((i) => i.status === st).map((i) => i.id);
  const survivedMutations = byStatus('survived_mutations');
  return {
    ok: true, checked: proven.length, truncated, withTeeth: byStatus('has_teeth'), survivedMutations,
    inconclusive: byStatus('inconclusive'), toothless: survivedMutations, invariants, mutationsTried: runner.count, ms: Math.round(now() - t0), baseline,
  };
}
