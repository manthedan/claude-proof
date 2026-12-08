import type { Expression } from './expr.ts';
import type { IR, ParamDef, Trace, VarDef, VerifyOptions } from './types.ts';
import { MAX_EXPR_LENGTH, check, evalExprExact, mapAst, parse, toSource } from './expr.ts';
import { IDENT_RE, LIMITS, applyConfig, cloneIR, isInitExpr, normalizeIR, typeEnv, validateIR, validateParamOverrides } from './ir.ts';
import { isProvenSound, replay, stepActionIds, verify } from './solver.ts';

export type TraceStep = Trace['steps'][number];
export type ReconcileVerdict = 'proven' | 'broken' | 'bounded' | 'incomplete' | 'ambiguous';
export type ReconcileBasis = 'exhaustive' | 'inductive' | 'bounded' | 'sampled';
export interface BackendResult { backend: string; verdict: ReconcileVerdict; basis: ReconcileBasis; partiallyBroken?: boolean; witness?: TraceStep[] }
export interface ReconcileResult { verdict: ReconcileVerdict | 'disagreement'; reason: string; results: BackendResult[]; witness?: TraceStep[] }
export type MustReachResult =
  | { status: 'reachable'; witness: Trace; statesExplored: number }
  | { status: 'unreachable'; statesExplored: number }
  | { status: 'inconclusive'; reason: string; error?: string; statesExplored: number };
export interface DiffOptions extends VerifyOptions { observableVars?: string[] }
export type DiffResult =
  | { status: 'equivalent'; statesExplored: number }
  | { status: 'diverges'; divergenceKind: 'guard' | 'state'; witness: Trace; statesExplored: number }
  | { status: 'diverges'; divergenceKind: 'invariant'; invariantId: string; detail: string; witness?: Trace; statesExplored: number }
  | { status: 'bounded'; reason: string; statesExplored: number }
  | { status: 'incompatible'; code: 'too_large' | 'invalid' | 'mismatch'; reason: string };

const hasWitness = (r: BackendResult) => Array.isArray(r.witness) && r.witness.length > 0;
const isSoundProof = (r: BackendResult) => r.verdict === 'proven' && (r.basis === 'exhaustive' || r.basis === 'inductive');
const namesOf = (list: BackendResult[]) => list.map((r) => `${r.backend}(${r.verdict}/${r.basis})`).join(', ');

export function reconcile(results: BackendResult[]): ReconcileResult {
  if (!results.length) return { verdict: 'incomplete', reason: 'No backend results provided.', results: [] };
  const broken = results.filter((r) => r.verdict === 'broken'), withW = broken.filter(hasWitness);
  const provenAll = results.filter((r) => r.verdict === 'proven'), provenSound = provenAll.filter(isSoundProof);
  const ambiguous = results.filter((r) => r.verdict === 'ambiguous');
  const out = (verdict: ReconcileResult['verdict'], reason: string, witness?: TraceStep[]): ReconcileResult =>
    ({ verdict, reason, results, ...(witness ? { witness } : {}) });

  if (withW.length && provenAll.length) return out('disagreement', `Concrete counterexample from ${namesOf(withW)} contradicts proof claim from ${namesOf(provenAll)}.`, withW[0].witness);
  if (broken.length && provenSound.length) return out('disagreement', `Broken verdict from ${namesOf(broken)} contradicts sound proof from ${namesOf(provenSound)}.`);
  if (ambiguous.length && provenSound.length) return out('disagreement', `Ambiguous verdict from ${namesOf(ambiguous)} contradicts sound proof from ${namesOf(provenSound)}.`);
  if (broken.length && ambiguous.length) {
    const ambSound = ambiguous.filter((r) => r.basis === 'inductive' || r.basis === 'exhaustive');
    if (ambSound.length && broken.every((r) => r.partiallyBroken === true && r.basis !== 'exhaustive')) {
      return out('ambiguous', `Partially broken bounded check (${namesOf(broken)}) refined to ambiguous by ${namesOf(ambSound)}.`, withW[0]?.witness);
    }
    return out('disagreement', `Broken verdict from ${namesOf(broken)} contradicts ambiguous verdict from ${namesOf(ambiguous)}.`, withW[0]?.witness);
  }
  if (broken.length) return out('broken', `Violated according to ${namesOf(broken)}.`, withW[0]?.witness);
  if (provenSound.length) return out('proven', `Soundly proven by ${namesOf(provenSound)}.`);
  if (ambiguous.length) return out('ambiguous', `Verdict depends on open assumptions according to ${namesOf(ambiguous)}.`);
  const bounded = results.filter((r) => r.verdict === 'bounded' || (r.verdict === 'proven' && r.basis === 'bounded'));
  if (bounded.length) return out('bounded', `No violation within bounded exploration (${namesOf(bounded)}), but no exhaustive or inductive proof.`);
  return out('incomplete', `Only incomplete or sampled results available (${namesOf(results)}).`);
}

export function mustReach(ir: IR, expr: string, options: VerifyOptions = {}): MustReachResult {
  const errOut = (msg: string): MustReachResult => ({ status: 'inconclusive', reason: msg, error: msg, statesExplored: 0 });
  if (typeof expr !== 'string' || !expr.trim()) return errOut('Reachability expression must be a non-empty string.');
  const origVal = validateIR(ir);
  if (!origVal.ok) return { status: 'inconclusive', reason: `Invalid input IR: ${origVal.errors.map((e) => e.message).join('; ')}`, statesExplored: 0 };
  const exprCheck = check(expr, typeEnv(ir), 'bool');
  if (!exprCheck.ok || !exprCheck.ast) return errOut(`Invalid reachability expression: ${exprCheck.errors.join('; ')}`);
  const negated = `!(${toSource(exprCheck.ast)})`;
  if (negated.length > MAX_EXPR_LENGTH) return errOut(`Negated reachability expression exceeds MAX_EXPR_LENGTH (${MAX_EXPR_LENGTH}).`);

  const probeIr = cloneIR(ir);
  probeIr.invariants = [{ id: '__must_reach__', name: 'Reachability probe', kind: 'state', clauseId: '', english: `State satisfies (${toSource(exprCheck.ast)}).`, expr: negated }];
  const res = verify(probeIr, options);
  if (!res.ok) {
    const msg = res.errors.map((e) => e.message).join('; ');
    return { status: 'inconclusive', reason: msg, ...(res.errors.some((e) => e.path.startsWith('invariants[0]')) ? { error: msg } : {}), statesExplored: 0 };
  }
  const inv = res.invariants[0];
  const candidates = res.branches
    .filter((b) => b.traces.__must_reach__)
    .map((b) => ({ trace: b.traces.__must_reach__!, hasErr: b.evalErrors.length > 0 }))
    .sort((a, b) => a.trace.steps.length - b.trace.steps.length || Number(a.hasErr) - Number(b.hasErr));

  let lastReason: string | null = null;
  for (const { trace } of candidates) {
    const run = replay(probeIr, options, trace.assign, stepActionIds(trace.steps));
    if (run.blockedAt === null && !run.evalErrors.length && run.steps.at(-1)?.violated.includes('__must_reach__')) {
      return { status: 'reachable', witness: trace, statesExplored: res.statesExplored };
    }
    lastReason ??= run.blockedReason ?? (run.evalErrors.length ? `Replay evaluation error: ${run.evalErrors.join(', ')}` : 'Witness failed replay verification.');
  }
  if (candidates.length) return { status: 'inconclusive', reason: lastReason ?? 'Witness failed replay verification.', statesExplored: res.statesExplored };
  if (isProvenSound(res) && !res.truncated && !res.depthTruncated && !res.rangeClipped && !res.assumptionsTruncated) {
    return { status: 'unreachable', statesExplored: res.statesExplored };
  }
  return { status: 'inconclusive', reason: res.warnings.map((w) => w.message).join(' ') || inv.error?.message || `Reachability probe ended with status "${inv.status}".`, statesExplored: res.statesExplored };
}

const rewriteAst = (node: Expression, map: Record<string, string>) =>
  mapAst(node, (n) => (n.t === 'id' && Object.hasOwn(map, n.name) ? { t: 'id', name: map[n.name] } : n));
const rewriteExpr = (src: string, map: Record<string, string>) => toSource(rewriteAst(parse(src), map));

function mayProduceNonInteger(node: Expression): boolean {
  if (node.t === 'num') {
    const exact = evalExprExact(node, {});
    return exact.kind !== 'rat' || exact.den !== 1n;
  }
  if (node.t === 'un') return mayProduceNonInteger(node.a);
  if (node.t === 'bin') return node.op === '/' || mayProduceNonInteger(node.a) || mayProduceNonInteger(node.b);
  if (node.t === 'cond') return mayProduceNonInteger(node.a) || mayProduceNonInteger(node.b);
  if (node.t === 'call') {
    return node.fn !== 'floor' && node.fn !== 'ceil'
      && (node.fn === 'if' ? mayProduceNonInteger(node.args[1]) || mayProduceNonInteger(node.args[2]) : node.args.some(mayProduceNonInteger));
  }
  return false;
}

function actionDomainFitExpr(act: IR['actions'][number] | undefined, vars: Map<string, VarDef>, map: Record<string, string>): string | null {
  if (!act?.effects.length) return null;
  const checks: string[] = [];
  for (const eff of act.effects) {
    const v = vars.get(eff.var);
    if (!v) continue;
    const ast = parse(eff.expr);
    if (v.type === 'int') {
      const rhs = toSource(rewriteAst(ast, map));
      checks.push(`((${rhs}) >= ${v.min}) && ((${rhs}) <= ${v.max})`);
      if (mayProduceNonInteger(ast)) checks.push(`(floor(${rhs}) == (${rhs}))`);
    } else if (v.type === 'enum') {
      if (ast.t === 'str' && !v.values.includes(ast.v)) checks.push('false');
      else if (ast.t === 'id') {
        const src = vars.get(ast.name);
        if (src?.type === 'enum') {
          const allowed = src.values.filter((val) => v.values.includes(val));
          if (!allowed.length) checks.push('false');
          else if (allowed.length < src.values.length) {
            const rhs = toSource(rewriteAst(ast, map));
            checks.push(`(${allowed.map((val) => `(${rhs}) == ${JSON.stringify(val)}`).join(' || ')})`);
          }
        }
      }
    }
  }
  return checks.length ? checks.join(' && ') : null;
}

const prefixVar = (v: VarDef, prefix: 'a_' | 'b_', paramMap: Record<string, string>) =>
  ({ ...v, name: `${prefix}${v.name}`, init: isInitExpr(v) ? rewriteExpr(String(v.init), paramMap) : v.init, clauseId: '' }) as VarDef;

export function diffIR(rawA: IR, rawB: IR, options: DiffOptions = {}): DiffResult {
  const incompat = (code: 'too_large' | 'invalid' | 'mismatch', reason: string): DiffResult => ({ status: 'incompatible', code, reason });
  const prep = (raw: IR, tag: 'A' | 'B'): { ok: true; ir: IR } | { ok: false; res: DiffResult } => {
    const v = validateIR(raw);
    if (!v.ok) return { ok: false, res: incompat('invalid', `Spec ${tag} is invalid: ${v.errors[0].message}`) };
    const pe = validateParamOverrides(raw, options.params);
    if (pe.length) return { ok: false, res: incompat('invalid', `Invalid parameter override for spec ${tag}: ${pe.map((e) => e.message).join('; ')}`) };
    const eff = applyConfig(raw, options), ev = validateIR(eff);
    return ev.ok ? { ok: true, ir: eff } : { ok: false, res: incompat('invalid', `Configured spec ${tag} is invalid: ${ev.errors[0].message}`) };
  };
  const pA = prep(rawA, 'A');
  if (!pA.ok) return pA.res;
  const pB = prep(rawB, 'B');
  if (!pB.ok) return pB.res;
  const effA = pA.ir, effB = pB.ir;

  if (effA.vars.length + effB.vars.length > LIMITS.vars) return incompat('too_large', `Combined variable count (${effA.vars.length + effB.vars.length}) exceeds LIMITS.vars (${LIMITS.vars}).`);
  const actionsA = new Map(effA.actions.map((a) => [a.id, a])), actionsB = new Map(effB.actions.map((b) => [b.id, b]));
  const unionActionIds = [...new Set([...actionsA.keys(), ...actionsB.keys()])];
  if (![...actionsA.keys()].some((id) => actionsB.has(id))) return incompat('mismatch', 'Specs share no action IDs.');
  if (unionActionIds.length > LIMITS.actions) return incompat('too_large', `Combined action count (${unionActionIds.length}) exceeds LIMITS.actions (${LIMITS.actions}).`);

  const varsA = new Map(effA.vars.map((v) => [v.name, v])), varsB = new Map(effB.vars.map((v) => [v.name, v]));
  const observable = options.observableVars ?? [...varsA.keys()].filter((n) => varsB.has(n));
  if (!observable.length) return incompat('mismatch', 'Specs share no observable state variables.');
  for (const name of observable) {
    const va = varsA.get(name), vb = varsB.get(name);
    if (!va || !vb) return incompat('mismatch', `Observable variable "${name}" is not present in both specs.`);
    if (va.type !== vb.type) return incompat('mismatch', `Shared variable "${name}" has mismatched types (${va.type} vs ${vb.type}).`);
  }

  const assumptionsMap = new Map(effA.assumptions.map((a) => [a.id, { ...a, clauseId: '' }]));
  for (const bAssump of effB.assumptions) {
    const ex = assumptionsMap.get(bAssump.id);
    if (ex && ex.defaultState !== bAssump.defaultState) return incompat('mismatch', `Assumption "${bAssump.id}" has incompatible states (${ex.defaultState} vs ${bAssump.defaultState}).`);
    if (!ex) assumptionsMap.set(bAssump.id, { ...bAssump, clauseId: '' });
  }
  const mergedAssumptions = [...assumptionsMap.values()];
  if (mergedAssumptions.length > LIMITS.assumptions) return incompat('too_large', `Combined assumption count (${mergedAssumptions.length}) exceeds LIMITS.assumptions (${LIMITS.assumptions}).`);

  const taken = new Set<string>([...effA.vars.map((v) => `a_${v.name}`), ...effB.vars.map((v) => `b_${v.name}`), ...mergedAssumptions.map((a) => a.id)]);
  for (const id of taken) if (!IDENT_RE.test(id)) return incompat('invalid', `Prefixed identifier "${id}" exceeds IR identifier limits.`);

  const paramsBByName = new Map(effB.params.map((p) => [p.name, p])), mergedParams: ParamDef[] = [], sharedParams = new Set<string>();
  const paramMapA: Record<string, string> = Object.create(null), paramMapB: Record<string, string> = Object.create(null);
  const allocParam = (base: string, prefix: 'a_' | 'b_') => {
    let cand = taken.has(base) ? `${prefix}${base}` : base;
    if (taken.has(cand)) cand = `p${prefix}${base}`;
    for (let suffix = 1; taken.has(cand) || !IDENT_RE.test(cand); suffix++) {
      const tag = `_${suffix}`, stem = (IDENT_RE.test(`p${prefix}${base}`) ? `p${prefix}${base}` : `p_${prefix}`).slice(0, Math.max(1, 48 - tag.length));
      cand = `${stem}${tag}`;
    }
    taken.add(cand);
    return cand;
  };
  for (const p of effA.params) {
    const q = paramsBByName.get(p.name);
    if (q && q.type === p.type && q.value === p.value && !taken.has(p.name)) {
      taken.add(p.name);
      sharedParams.add(p.name);
      paramMapA[p.name] = paramMapB[p.name] = p.name;
      mergedParams.push({ ...p, id: p.name, clauseId: '' });
    } else {
      const name = allocParam(q ? `a_${p.name}` : p.name, 'a_');
      paramMapA[p.name] = name;
      mergedParams.push({ ...p, id: name, name, clauseId: '' });
    }
  }
  for (const q of effB.params) {
    if (sharedParams.has(q.name)) continue;
    const name = allocParam(Object.hasOwn(paramMapA, q.name) ? `b_${q.name}` : q.name, 'b_');
    paramMapB[q.name] = name;
    mergedParams.push({ ...q, id: name, name, clauseId: '' });
  }
  if (mergedParams.length > LIMITS.params) return incompat('too_large', `Combined parameter count (${mergedParams.length}) exceeds LIMITS.params (${LIMITS.params}).`);

  const buildMaps = (eff: IR, pre: 'a_' | 'b_', pMap: Record<string, string>) => {
    const map: Record<string, string> = Object.assign(Object.create(null), pMap), stepMap: Record<string, string> = Object.assign(Object.create(null), pMap);
    for (const v of eff.vars) {
      map[v.name] = stepMap[v.name] = `${pre}${v.name}`;
      stepMap[`prev_${v.name}`] = `prev_${pre}${v.name}`;
      stepMap[`next_${v.name}`] = `next_${pre}${v.name}`;
    }
    return { map, stepMap };
  };
  const { map: mapA, stepMap: stepMapA } = buildMaps(effA, 'a_', paramMapA), { map: mapB, stepMap: stepMapB } = buildMaps(effB, 'b_', paramMapB);

  const invsA = new Map(effA.invariants.map((v) => [v.id, v])), invsB = new Map(effB.invariants.map((v) => [v.id, v]));
  for (const invA of effA.invariants) {
    const invB = invsB.get(invA.id);
    if (!invB) return { status: 'diverges', divergenceKind: 'invariant', invariantId: invA.id, detail: `Invariant "${invA.id}" is present in spec A but missing in spec B.`, statesExplored: 0 };
    if (invA.kind !== invB.kind) {
      return { status: 'diverges', divergenceKind: 'invariant', invariantId: invA.id, detail: `Invariant "${invA.id}" changed kind from "${invA.kind}" to "${invB.kind}".`, statesExplored: 0 };
    }
  }
  for (const invB of effB.invariants) {
    if (!invsA.has(invB.id)) return { status: 'diverges', divergenceKind: 'invariant', invariantId: invB.id, detail: `Invariant "${invB.id}" is present in spec B but missing in spec A.`, statesExplored: 0 };
  }
  if (2 + effA.invariants.length > LIMITS.invariants) return incompat('too_large', `Combined invariant count (${2 + effA.invariants.length}) exceeds LIMITS.invariants (${LIMITS.invariants}).`);

  const invChecks = effA.invariants.map((invA, idx) => ({
    productId: `__inv_eq_${idx}`, origId: invA.id, kind: invA.kind,
    expr: `((${rewriteExpr(invA.expr, invA.kind === 'step' ? stepMapA : mapA)}) == (${rewriteExpr(invsB.get(invA.id)!.expr, invA.kind === 'step' ? stepMapB : mapB)}))`,
  }));

  const guardClauses: string[] = [];
  const productActions = unionActionIds.map((id) => {
    const actA = actionsA.get(id), actB = actionsB.get(id);
    const gA = actA ? rewriteExpr(actA.guardExpr, mapA) : 'false', gB = actB ? rewriteExpr(actB.guardExpr, mapB) : 'false';
    const fitA = actionDomainFitExpr(actA, varsA, mapA), fitB = actionDomainFitExpr(actB, varsB, mapB);
    guardClauses.push(actA && actB && (fitA || fitB) ? `(((${gA}) == (${gB})) && (!(${gA}) || ((${fitA ?? 'true'}) == (${fitB ?? 'true'}))))` : `((${gA}) == (${gB}))`);
    return {
      id, name: id, label: actA?.label || actB?.label || id, clauseId: '', description: `Product transition for ${id}.`,
      guardExpr: actA && actB ? `(${gA}) || (${gB})` : actA ? gA : gB,
      effects: [
        ...(actA?.effects ?? []).map((e) => ({ var: `a_${e.var}`, expr: actB ? `(${gA}) ? (${rewriteExpr(e.expr, mapA)}) : a_${e.var}` : rewriteExpr(e.expr, mapA) })),
        ...(actB?.effects ?? []).map((e) => ({ var: `b_${e.var}`, expr: actA ? `(${gB}) ? (${rewriteExpr(e.expr, mapB)}) : b_${e.var}` : rewriteExpr(e.expr, mapB) })),
      ],
    };
  });
  if (productActions.some((a) => a.effects.length > LIMITS.effects)) return incompat('too_large', `Combined effects on a shared action exceed LIMITS.effects (${LIMITS.effects}).`);

  const productVars = [...effA.vars.map((v) => prefixVar(v, 'a_', paramMapA)), ...effB.vars.map((v) => prefixVar(v, 'b_', paramMapB))];
  const productInvariants = [
    { id: 'guard_agreement', name: 'Guard agreement', kind: 'state' as const, clauseId: 'c1', english: 'Both revisions agree on whether each action is enabled.', expr: guardClauses.join(' && ') },
    { id: 'state_agreement', name: 'State agreement', kind: 'state' as const, clauseId: 'c1', english: 'Shared observable variables remain equal.', expr: observable.map((n) => `a_${n} == b_${n}`).join(' && ') },
    ...invChecks.map((ic) => ({ id: ic.productId, name: `Invariant agreement: ${ic.origId}`, kind: ic.kind, clauseId: 'c1', english: `Both revisions agree on invariant "${ic.origId}".`, expr: ic.expr })),
  ];
  const oversized = [
    ...productVars.filter(isInitExpr).map((v) => ({ where: `variable "${v.name}" init`, len: String(v.init).length })),
    ...productActions.flatMap((a) => [{ where: `action "${a.id}" guard`, len: a.guardExpr.length }, ...a.effects.map((e) => ({ where: `action "${a.id}" effect on "${e.var}"`, len: e.expr.length }))]),
    ...productInvariants.map((inv) => ({ where: `invariant "${inv.id}"`, len: inv.expr.length })),
  ].find((item) => item.len > MAX_EXPR_LENGTH);
  if (oversized) return incompat('too_large', `Synthesized product ${oversized.where} (${oversized.len} chars) exceeds MAX_EXPR_LENGTH (${MAX_EXPR_LENGTH}).`);

  const productIr = normalizeIR({
    id: `diff_${effA.id}_${effB.id}`.slice(0, 40), title: `Semantic diff: ${effA.title} vs ${effB.title}`, domain: effA.domain,
    summary: `Product transition system comparing ${effA.id} and ${effB.id}.`, depth: options.depth ?? Math.max(effA.depth, effB.depth),
    sourceClauses: [{ id: 'c1', text: 'Product semantic equivalence check.' }], unsupportedClauses: [],
    vars: productVars, params: mergedParams, assumptions: mergedAssumptions, actions: productActions, invariants: productInvariants,
  }) as IR;

  const res = verify(productIr, { depth: productIr.depth, maxStates: options.maxStates, maxTotalStates: options.maxTotalStates });
  if (!res.ok) {
    return incompat(res.errors.some((e) => /longer than \d+ characters|nested too deeply/i.test(e.message)) ? 'too_large' : 'invalid', res.errors.map((e) => e.message).join('; '));
  }
  const byId = new Map(res.invariants.map((i) => [i.id, i]));
  const cands: ({ kind: 'state' | 'guard'; prio: number; witness: Trace } | { kind: 'invariant'; prio: number; witness: Trace; origId: string })[] = [];
  for (const [key, kind, prio] of [['state_agreement', 'state', 0], ['guard_agreement', 'guard', 1]] as const) {
    const v = byId.get(key)?.violation;
    if (v) cands.push({ kind, prio, witness: v });
  }
  let bestInv: { origId: string; witness: Trace } | null = null;
  for (const ic of invChecks) {
    const v = byId.get(ic.productId)?.violation;
    if (v && (!bestInv || v.steps.length < bestInv.witness.steps.length)) bestInv = { origId: ic.origId, witness: v };
  }
  if (bestInv) cands.push({ kind: 'invariant', prio: 2, witness: bestInv.witness, origId: bestInv.origId });
  if (cands.length) {
    cands.sort((x, y) => x.witness.steps.length - y.witness.steps.length || x.prio - y.prio);
    const win = cands[0];
    return win.kind === 'invariant'
      ? { status: 'diverges', divergenceKind: 'invariant', invariantId: win.origId, detail: `Invariant "${win.origId}" evaluates differently between spec A and spec B.`, witness: win.witness, statesExplored: res.statesExplored }
      : { status: 'diverges', divergenceKind: win.kind, witness: win.witness, statesExplored: res.statesExplored };
  }
  if (isProvenSound(res) && !res.rangeClipped) return { status: 'equivalent', statesExplored: res.statesExplored };
  return { status: 'bounded', reason: res.warnings.map((w) => w.message).join(' ') || `Product check ended with verdict "${res.verdict}".`, statesExplored: res.statesExplored };
}
