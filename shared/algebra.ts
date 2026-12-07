// Composable IR-algebra primitives built strictly on top of shared/ir.ts and shared/solver.ts:
//   reconcile() — multi-backend verdict reconciliation lattice
//   mustReach() — existential reachability via !expr safety duality
//   diffIR()    — product-IR semantic equivalence / divergence diff

import type { Expression } from './expr.ts';
import type { IR, ParamDef, Trace, VarDef, VerifyOptions } from './types.ts';
import { MAX_EXPR_LENGTH, check, evalExprExact, parse, toSource } from './expr.ts';
import { IDENT_RE, LIMITS, applyConfig, cloneIR, isInitExpr, normalizeIR, typeEnv, validateIR, validateParamOverrides } from './ir.ts';
import { replay, verify } from './solver.ts';

export type TraceStep = Trace['steps'][number];
export type ReconcileVerdict = 'proven' | 'broken' | 'bounded' | 'incomplete' | 'ambiguous';
export type ReconcileBasis = 'exhaustive' | 'inductive' | 'bounded' | 'sampled';

export interface BackendResult {
  backend: 'js-bfs' | 'z3-bmc' | 'z3-kinduction' | 'python-hypothesis' | string;
  verdict: ReconcileVerdict;
  basis: ReconcileBasis;
  partiallyBroken?: boolean;
  witness?: TraceStep[];
}

export interface ReconcileResult {
  verdict: ReconcileVerdict | 'disagreement';
  reason: string;
  results: BackendResult[];
  witness?: TraceStep[];
}

export type MustReachResult =
  | { status: 'reachable'; witness: Trace; statesExplored: number }
  | { status: 'unreachable'; statesExplored: number }
  | { status: 'inconclusive'; reason: string; error?: string; statesExplored: number };

export interface DiffOptions extends VerifyOptions {
  observableVars?: string[];
}

export type DiffResult =
  | { status: 'equivalent'; statesExplored: number }
  | { status: 'diverges'; divergenceKind: 'guard' | 'state'; witness: Trace; statesExplored: number }
  | { status: 'diverges'; divergenceKind: 'invariant'; invariantId: string; detail: string; witness?: Trace; statesExplored: number }
  | { status: 'bounded'; reason: string; statesExplored: number }
  | { status: 'incompatible'; code: 'too_large' | 'invalid' | 'mismatch'; reason: string };

const hasWitness = (r: BackendResult) => Array.isArray(r.witness) && r.witness.length > 0;
const isSoundProof = (r: BackendResult) => r.verdict === 'proven' && (r.basis === 'exhaustive' || r.basis === 'inductive');
const namesOf = (list: BackendResult[]) => list.map((r) => `${r.backend}(${r.verdict}/${r.basis})`).join(', ');

/**
 * Multi-backend verdict reconciliation lattice.
 * Contradictions (especially a concrete counterexample against a proof claim) always surface
 * as `disagreement` and are never silently resolved; `bounded`/`sampled` runs never upgrade to `proven`.
 */
export function reconcile(results: BackendResult[]): ReconcileResult {
  if (!results.length) {
    return { verdict: 'incomplete', reason: 'No backend results provided.', results: [] };
  }
  const broken = results.filter((r) => r.verdict === 'broken');
  const brokenWithWitness = broken.filter(hasWitness);
  const provenAll = results.filter((r) => r.verdict === 'proven');
  const provenSound = provenAll.filter(isSoundProof);
  const ambiguous = results.filter((r) => r.verdict === 'ambiguous');

  if (brokenWithWitness.length && provenAll.length) {
    return {
      verdict: 'disagreement',
      reason: `Concrete counterexample from ${namesOf(brokenWithWitness)} contradicts proof claim from ${namesOf(provenAll)}.`,
      results,
      witness: brokenWithWitness[0].witness,
    };
  }
  if (broken.length && provenSound.length) {
    return {
      verdict: 'disagreement',
      reason: `Broken verdict from ${namesOf(broken)} contradicts sound proof from ${namesOf(provenSound)}.`,
      results,
    };
  }
  if (ambiguous.length && provenSound.length) {
    return {
      verdict: 'disagreement',
      reason: `Ambiguous verdict from ${namesOf(ambiguous)} contradicts sound proof from ${namesOf(provenSound)}.`,
      results,
    };
  }
  if (broken.length && ambiguous.length) {
    const ambiguousSound = ambiguous.filter((r) => r.basis === 'inductive' || r.basis === 'exhaustive');
    if (ambiguousSound.length && broken.every((r) => r.partiallyBroken === true && r.basis !== 'exhaustive')) {
      return {
        verdict: 'ambiguous',
        reason: `Partially broken bounded check (${namesOf(broken)}) refined to ambiguous by ${namesOf(ambiguousSound)}.`,
        results,
        ...(brokenWithWitness.length ? { witness: brokenWithWitness[0].witness } : {}),
      };
    }
    return {
      verdict: 'disagreement',
      reason: `Broken verdict from ${namesOf(broken)} contradicts ambiguous verdict from ${namesOf(ambiguous)}.`,
      results,
      ...(brokenWithWitness.length ? { witness: brokenWithWitness[0].witness } : {}),
    };
  }
  if (broken.length) {
    return {
      verdict: 'broken',
      reason: `Violated according to ${namesOf(broken)}.`,
      results,
      ...(brokenWithWitness.length ? { witness: brokenWithWitness[0].witness } : {}),
    };
  }
  if (provenSound.length) {
    return {
      verdict: 'proven',
      reason: `Soundly proven by ${namesOf(provenSound)}.`,
      results,
    };
  }
  if (ambiguous.length) {
    return {
      verdict: 'ambiguous',
      reason: `Verdict depends on open assumptions according to ${namesOf(ambiguous)}.`,
      results,
    };
  }
  const bounded = results.filter((r) => r.verdict === 'bounded' || (r.verdict === 'proven' && r.basis === 'bounded'));
  if (bounded.length) {
    return {
      verdict: 'bounded',
      reason: `No violation within bounded exploration (${namesOf(bounded)}), but no exhaustive or inductive proof.`,
      results,
    };
  }
  return {
    verdict: 'incomplete',
    reason: `Only incomplete or sampled results available (${namesOf(results)}).`,
    results,
  };
}

/**
 * Existential reachability via !expr safety duality: clones `ir` with a single temporary
 * state invariant `!(<expr>)` and interprets any replayable error-free counterexample as `reachable`.
 */
export function mustReach(ir: IR, expr: string, options: VerifyOptions = {}): MustReachResult {
  if (typeof expr !== 'string' || !expr.trim()) {
    const msg = 'Reachability expression must be a non-empty string.';
    return { status: 'inconclusive', reason: msg, error: msg, statesExplored: 0 };
  }
  const origVal = validateIR(ir);
  if (!origVal.ok) {
    return { status: 'inconclusive', reason: `Invalid input IR: ${origVal.errors.map((e) => e.message).join('; ')}`, statesExplored: 0 };
  }
  // Parse and type-check `expr` standalone before negating, so unbalanced or injected syntax
  // (e.g. `false) && (false`) can never escape the outer `!(...)` wrapper.
  const exprCheck = check(expr, typeEnv(ir), 'bool');
  if (!exprCheck.ok || !exprCheck.ast) {
    const msg = `Invalid reachability expression: ${exprCheck.errors.join('; ')}`;
    return { status: 'inconclusive', reason: msg, error: msg, statesExplored: 0 };
  }
  const negated = `!(${toSource(exprCheck.ast)})`;
  if (negated.length > MAX_EXPR_LENGTH) {
    const msg = `Negated reachability expression exceeds MAX_EXPR_LENGTH (${MAX_EXPR_LENGTH}).`;
    return { status: 'inconclusive', reason: msg, error: msg, statesExplored: 0 };
  }
  const probeIr = cloneIR(ir);
  probeIr.invariants = [{
    id: '__must_reach__',
    name: 'Reachability probe',
    kind: 'state',
    clauseId: '',
    english: `State satisfies (${toSource(exprCheck.ast)}).`,
    expr: negated,
  }];
  const res = verify(probeIr, options);
  if (!res.ok) {
    const msg = res.errors.map((e) => e.message).join('; ');
    const isExprErr = res.errors.some((e) => e.path.startsWith('invariants[0]'));
    return { status: 'inconclusive', reason: msg, ...(isExprErr ? { error: msg } : {}), statesExplored: 0 };
  }
  const inv = res.invariants[0];
  const candidates: { trace: Trace; hasBranchErr: boolean }[] = [];
  for (const branch of res.branches) {
    const trace = branch.traces.__must_reach__;
    if (!trace) continue;
    candidates.push({ trace, hasBranchErr: branch.evalErrors.length > 0 });
  }
  candidates.sort((a, b) => a.trace.steps.length - b.trace.steps.length || Number(a.hasBranchErr) - Number(b.hasBranchErr));
  let lastReplayReason: string | null = null;
  for (const { trace } of candidates) {
    const actionIds = trace.steps.slice(1).map((s) => s.actionId!);
    const run = replay(probeIr, options, trace.assign, actionIds);
    if (run.blockedAt === null && run.evalErrors.length === 0 && run.steps.at(-1)?.violated.includes('__must_reach__')) {
      return { status: 'reachable', witness: trace, statesExplored: res.statesExplored };
    }
    lastReplayReason ??= run.blockedReason ?? (run.evalErrors.length ? `Replay evaluation error: ${run.evalErrors.join(', ')}` : 'Witness failed replay verification.');
  }
  if (candidates.length) {
    return {
      status: 'inconclusive',
      reason: lastReplayReason ?? 'Witness failed replay verification.',
      statesExplored: res.statesExplored,
    };
  }
  if (inv.status === 'proven' && res.exhaustive && res.complete && !res.truncated && !res.depthTruncated && !res.rangeClipped && !res.assumptionsTruncated && !res.hasEvalErrors) {
    return { status: 'unreachable', statesExplored: res.statesExplored };
  }
  const reason = res.warnings.map((w) => w.message).join(' ')
    || inv.error?.message
    || `Reachability probe ended with status "${inv.status}".`;
  return { status: 'inconclusive', reason, statesExplored: res.statesExplored };
}

function rewriteAst(node: Expression, map: Record<string, string>): Expression {
  switch (node.t) {
    case 'id': return Object.hasOwn(map, node.name) ? { t: 'id', name: map[node.name] } : node;
    case 'un': return { t: 'un', op: node.op, a: rewriteAst(node.a, map) };
    case 'bin': return { t: 'bin', op: node.op, a: rewriteAst(node.a, map), b: rewriteAst(node.b, map) };
    case 'cond': return { t: 'cond', c: rewriteAst(node.c, map), a: rewriteAst(node.a, map), b: rewriteAst(node.b, map) };
    case 'call': return { t: 'call', fn: node.fn, args: node.args.map((arg) => rewriteAst(arg, map)) };
    default: return node;
  }
}

const rewriteExpr = (src: string, map: Record<string, string>) => toSource(rewriteAst(parse(src), map));

function mayProduceNonInteger(node: Expression): boolean {
  switch (node.t) {
    case 'num': {
      const exact = evalExprExact(node, {});
      return exact.kind !== 'rat' || exact.den !== 1n;
    }
    case 'un': return mayProduceNonInteger(node.a);
    case 'bin': return node.op === '/' || mayProduceNonInteger(node.a) || mayProduceNonInteger(node.b);
    case 'cond': return mayProduceNonInteger(node.a) || mayProduceNonInteger(node.b);
    case 'call':
      if (node.fn === 'floor' || node.fn === 'ceil') return false;
      if (node.fn === 'if') return mayProduceNonInteger(node.args[1]) || mayProduceNonInteger(node.args[2]);
      return node.args.some(mayProduceNonInteger);
    default: return false;
  }
}

function actionDomainFitExpr(
  act: IR['actions'][number] | undefined,
  vars: Map<string, VarDef>,
  map: Record<string, string>,
): string | null {
  if (!act || !act.effects.length) return null;
  const checks: string[] = [];
  for (const eff of act.effects) {
    const v = vars.get(eff.var);
    if (!v) continue;
    if (v.type === 'int') {
      const ast = parse(eff.expr);
      const rhs = toSource(rewriteAst(ast, map));
      checks.push(`((${rhs}) >= ${v.min}) && ((${rhs}) <= ${v.max})`);
      if (mayProduceNonInteger(ast)) {
        checks.push(`(floor(${rhs}) == (${rhs}))`);
      }
    } else if (v.type === 'enum') {
      const ast = parse(eff.expr);
      if (ast.t === 'str') {
        if (!v.values.includes(ast.v)) checks.push('false');
      } else if (ast.t === 'id') {
        const src = vars.get(ast.name);
        if (src?.type === 'enum') {
          const allowed = src.values.filter((val) => v.values.includes(val));
          if (allowed.length === 0) {
            checks.push('false');
          } else if (allowed.length < src.values.length) {
            const rhs = toSource(rewriteAst(ast, map));
            checks.push(`(${allowed.map((val) => `(${rhs}) == ${JSON.stringify(val)}`).join(' || ')})`);
          }
        }
      }
    }
  }
  return checks.length ? checks.join(' && ') : null;
}

function prefixVar(v: VarDef, prefix: 'a_' | 'b_', paramMap: Record<string, string>): VarDef {
  const name = `${prefix}${v.name}`;
  const init = isInitExpr(v) ? rewriteExpr(String(v.init), paramMap) : v.init;
  if (v.type === 'int') return { ...v, name, init: init as number | string, clauseId: '' };
  if (v.type === 'bool') return { ...v, name, init: init as boolean | string, clauseId: '' };
  return { ...v, name, init: init as string, clauseId: '' };
}

/**
 * Product-IR semantic diff between two IR revisions sharing action IDs.
 * Constructs a single product IR with `a_<v>` / `b_<v>` variables, merged parameters,
 * combined action effects, a `guard_agreement` state invariant, a `state_agreement` state invariant,
 * and per-invariant equivalence checks comparing `a`-prefixed vs `b`-prefixed invariants.
 */
export function diffIR(rawA: IR, rawB: IR, options: DiffOptions = {}): DiffResult {
  const valA = validateIR(rawA);
  if (!valA.ok) return { status: 'incompatible', code: 'invalid', reason: `Spec A is invalid: ${valA.errors[0].message}` };
  const valB = validateIR(rawB);
  if (!valB.ok) return { status: 'incompatible', code: 'invalid', reason: `Spec B is invalid: ${valB.errors[0].message}` };

  const paramErrA = validateParamOverrides(rawA, options.params);
  if (paramErrA.length) {
    return { status: 'incompatible', code: 'invalid', reason: `Invalid parameter override for spec A: ${paramErrA.map((e) => e.message).join('; ')}` };
  }
  const paramErrB = validateParamOverrides(rawB, options.params);
  if (paramErrB.length) {
    return { status: 'incompatible', code: 'invalid', reason: `Invalid parameter override for spec B: ${paramErrB.map((e) => e.message).join('; ')}` };
  }

  const effA = applyConfig(rawA, options);
  const effB = applyConfig(rawB, options);
  const effValA = validateIR(effA);
  if (!effValA.ok) return { status: 'incompatible', code: 'invalid', reason: `Configured spec A is invalid: ${effValA.errors[0].message}` };
  const effValB = validateIR(effB);
  if (!effValB.ok) return { status: 'incompatible', code: 'invalid', reason: `Configured spec B is invalid: ${effValB.errors[0].message}` };
  const totalVars = effA.vars.length + effB.vars.length;
  if (totalVars > LIMITS.vars) {
    return { status: 'incompatible', code: 'too_large', reason: `Combined variable count (${totalVars}) exceeds LIMITS.vars (${LIMITS.vars}).` };
  }

  const actionsA = new Map(effA.actions.map((a) => [a.id, a]));
  const actionsB = new Map(effB.actions.map((b) => [b.id, b]));
  const sharedActionIds = [...actionsA.keys()].filter((id) => actionsB.has(id));
  const unionActionIds = [...new Set([...actionsA.keys(), ...actionsB.keys()])];
  if (!sharedActionIds.length) {
    return { status: 'incompatible', code: 'mismatch', reason: 'Specs share no action IDs.' };
  }
  if (unionActionIds.length > LIMITS.actions) {
    return { status: 'incompatible', code: 'too_large', reason: `Combined action count (${unionActionIds.length}) exceeds LIMITS.actions (${LIMITS.actions}).` };
  }

  const varsA = new Map(effA.vars.map((v) => [v.name, v]));
  const varsB = new Map(effB.vars.map((v) => [v.name, v]));
  const observable = options.observableVars ?? [...varsA.keys()].filter((n) => varsB.has(n));
  if (!observable.length) {
    return { status: 'incompatible', code: 'mismatch', reason: 'Specs share no observable state variables.' };
  }
  for (const name of observable) {
    const va = varsA.get(name);
    const vb = varsB.get(name);
    if (!va || !vb) return { status: 'incompatible', code: 'mismatch', reason: `Observable variable "${name}" is not present in both specs.` };
    if (va.type !== vb.type) return { status: 'incompatible', code: 'mismatch', reason: `Shared variable "${name}" has mismatched types (${va.type} vs ${vb.type}).` };
  }

  const assumptionsMap = new Map(effA.assumptions.map((a) => [a.id, { ...a, clauseId: '' }]));
  for (const bAssump of effB.assumptions) {
    const existing = assumptionsMap.get(bAssump.id);
    if (existing) {
      if (existing.defaultState !== bAssump.defaultState) {
        return { status: 'incompatible', code: 'mismatch', reason: `Assumption "${bAssump.id}" has incompatible states (${existing.defaultState} vs ${bAssump.defaultState}).` };
      }
    } else {
      assumptionsMap.set(bAssump.id, { ...bAssump, clauseId: '' });
    }
  }
  const mergedAssumptions = [...assumptionsMap.values()];
  if (mergedAssumptions.length > LIMITS.assumptions) {
    return { status: 'incompatible', code: 'too_large', reason: `Combined assumption count (${mergedAssumptions.length}) exceeds LIMITS.assumptions (${LIMITS.assumptions}).` };
  }

  const taken = new Set<string>([
    ...effA.vars.map((v) => `a_${v.name}`),
    ...effB.vars.map((v) => `b_${v.name}`),
    ...mergedAssumptions.map((a) => a.id),
  ]);
  for (const id of taken) {
    if (!IDENT_RE.test(id)) return { status: 'incompatible', code: 'invalid', reason: `Prefixed identifier "${id}" exceeds IR identifier limits.` };
  }

  const paramsBByName = new Map(effB.params.map((p) => [p.name, p]));
  const mergedParams: ParamDef[] = [];
  const paramMapA: Record<string, string> = Object.create(null);
  const paramMapB: Record<string, string> = Object.create(null);
  const sharedParams = new Set<string>();
  const allocParam = (base: string, prefix: 'a_' | 'b_') => {
    let candidate = base;
    if (taken.has(candidate)) candidate = `${prefix}${base}`;
    if (taken.has(candidate)) candidate = `p${prefix}${base}`;
    let suffix = 1;
    while (taken.has(candidate) || !IDENT_RE.test(candidate)) {
      const tag = `_${suffix++}`;
      const rawStem = IDENT_RE.test(`p${prefix}${base}`) ? `p${prefix}${base}` : `p_${prefix}`;
      const stem = rawStem.slice(0, Math.max(1, 48 - tag.length));
      candidate = `${stem}${tag}`;
    }
    taken.add(candidate);
    return candidate;
  };
  for (const p of effA.params) {
    const q = paramsBByName.get(p.name);
    if (q && q.type === p.type && q.value === p.value && !taken.has(p.name)) {
      taken.add(p.name);
      sharedParams.add(p.name);
      paramMapA[p.name] = p.name;
      paramMapB[p.name] = p.name;
      mergedParams.push({ ...p, id: p.name, clauseId: '' });
    } else {
      const name = allocParam(q ? `a_${p.name}` : p.name, 'a_');
      paramMapA[p.name] = name;
      mergedParams.push({ ...p, id: name, name, clauseId: '' });
    }
  }
  for (const q of effB.params) {
    if (sharedParams.has(q.name)) continue;
    const collides = Object.hasOwn(paramMapA, q.name);
    const name = allocParam(collides ? `b_${q.name}` : q.name, 'b_');
    paramMapB[q.name] = name;
    mergedParams.push({ ...q, id: name, name, clauseId: '' });
  }
  if (mergedParams.length > LIMITS.params) {
    return { status: 'incompatible', code: 'too_large', reason: `Combined parameter count (${mergedParams.length}) exceeds LIMITS.params (${LIMITS.params}).` };
  }

  const mapA: Record<string, string> = Object.assign(Object.create(null), paramMapA);
  const mapB: Record<string, string> = Object.assign(Object.create(null), paramMapB);
  const stepMapA: Record<string, string> = Object.assign(Object.create(null), paramMapA);
  const stepMapB: Record<string, string> = Object.assign(Object.create(null), paramMapB);
  for (const v of effA.vars) {
    mapA[v.name] = `a_${v.name}`;
    stepMapA[v.name] = `a_${v.name}`;
    stepMapA[`prev_${v.name}`] = `prev_a_${v.name}`;
    stepMapA[`next_${v.name}`] = `next_a_${v.name}`;
  }
  for (const v of effB.vars) {
    mapB[v.name] = `b_${v.name}`;
    stepMapB[v.name] = `b_${v.name}`;
    stepMapB[`prev_${v.name}`] = `prev_b_${v.name}`;
    stepMapB[`next_${v.name}`] = `next_b_${v.name}`;
  }

  const invsA = new Map(effA.invariants.map((v) => [v.id, v]));
  const invsB = new Map(effB.invariants.map((v) => [v.id, v]));
  for (const invA of effA.invariants) {
    const invB = invsB.get(invA.id);
    if (!invB) {
      return { status: 'diverges', divergenceKind: 'invariant', invariantId: invA.id, detail: `Invariant "${invA.id}" is present in spec A but missing in spec B.`, statesExplored: 0 };
    }
    if (invA.kind !== invB.kind) {
      return { status: 'diverges', divergenceKind: 'invariant', invariantId: invA.id, detail: `Invariant "${invA.id}" changed kind from "${invA.kind}" to "${invB.kind}".`, statesExplored: 0 };
    }
  }
  for (const invB of effB.invariants) {
    if (!invsA.has(invB.id)) {
      return { status: 'diverges', divergenceKind: 'invariant', invariantId: invB.id, detail: `Invariant "${invB.id}" is present in spec B but missing in spec A.`, statesExplored: 0 };
    }
  }
  if (2 + effA.invariants.length > LIMITS.invariants) {
    return { status: 'incompatible', code: 'too_large', reason: `Combined invariant count (${2 + effA.invariants.length}) exceeds LIMITS.invariants (${LIMITS.invariants}).` };
  }

  const invChecks = effA.invariants.map((invA, idx) => {
    const invB = invsB.get(invA.id)!;
    const eA = rewriteExpr(invA.expr, invA.kind === 'step' ? stepMapA : mapA);
    const eB = rewriteExpr(invB.expr, invB.kind === 'step' ? stepMapB : mapB);
    return {
      productId: `__inv_eq_${idx}`,
      origId: invA.id,
      kind: invA.kind,
      expr: `((${eA}) == (${eB}))`,
    };
  });

  const guardClauses: string[] = [];
  const productActions = unionActionIds.map((id) => {
    const actA = actionsA.get(id);
    const actB = actionsB.get(id);
    const gA = actA ? rewriteExpr(actA.guardExpr, mapA) : 'false';
    const gB = actB ? rewriteExpr(actB.guardExpr, mapB) : 'false';
    const fitA = actionDomainFitExpr(actA, varsA, mapA);
    const fitB = actionDomainFitExpr(actB, varsB, mapB);
    if (actA && actB && (fitA || fitB)) {
      const fA = fitA ?? 'true';
      const fB = fitB ?? 'true';
      guardClauses.push(`(((${gA}) == (${gB})) && (!(${gA}) || ((${fA}) == (${fB}))))`);
    } else {
      guardClauses.push(`((${gA}) == (${gB}))`);
    }
    const effects = [
      ...(actA?.effects ?? []).map((e) => ({
        var: `a_${e.var}`,
        expr: actB ? `(${gA}) ? (${rewriteExpr(e.expr, mapA)}) : a_${e.var}` : rewriteExpr(e.expr, mapA),
      })),
      ...(actB?.effects ?? []).map((e) => ({
        var: `b_${e.var}`,
        expr: actA ? `(${gB}) ? (${rewriteExpr(e.expr, mapB)}) : b_${e.var}` : rewriteExpr(e.expr, mapB),
      })),
    ];
    return {
      id,
      name: id,
      label: actA?.label || actB?.label || id,
      clauseId: '',
      description: `Product transition for ${id}.`,
      guardExpr: actA && actB ? `(${gA}) || (${gB})` : actA ? gA : gB,
      effects,
    };
  });

  if (productActions.some((a) => a.effects.length > LIMITS.effects)) {
    return { status: 'incompatible', code: 'too_large', reason: `Combined effects on a shared action exceed LIMITS.effects (${LIMITS.effects}).` };
  }

  const productVars = [
    ...effA.vars.map((v) => prefixVar(v, 'a_', paramMapA)),
    ...effB.vars.map((v) => prefixVar(v, 'b_', paramMapB)),
  ];
  const productInvariants = [
    { id: 'guard_agreement', name: 'Guard agreement', kind: 'state' as const, clauseId: 'c1', english: 'Both revisions agree on whether each action is enabled.', expr: guardClauses.join(' && ') },
    { id: 'state_agreement', name: 'State agreement', kind: 'state' as const, clauseId: 'c1', english: 'Shared observable variables remain equal.', expr: observable.map((n) => `a_${n} == b_${n}`).join(' && ') },
    ...invChecks.map((ic) => ({
      id: ic.productId,
      name: `Invariant agreement: ${ic.origId}`,
      kind: ic.kind,
      clauseId: 'c1',
      english: `Both revisions agree on invariant "${ic.origId}".`,
      expr: ic.expr,
    })),
  ];

  const oversized = [
    ...productVars.filter(isInitExpr).map((v) => ({ where: `variable "${v.name}" init`, len: String(v.init).length })),
    ...productActions.flatMap((a) => [
      { where: `action "${a.id}" guard`, len: a.guardExpr.length },
      ...a.effects.map((e) => ({ where: `action "${a.id}" effect on "${e.var}"`, len: e.expr.length })),
    ]),
    ...productInvariants.map((inv) => ({ where: `invariant "${inv.id}"`, len: inv.expr.length })),
  ].find((item) => item.len > MAX_EXPR_LENGTH);
  if (oversized) {
    return {
      status: 'incompatible',
      code: 'too_large',
      reason: `Synthesized product ${oversized.where} (${oversized.len} chars) exceeds MAX_EXPR_LENGTH (${MAX_EXPR_LENGTH}).`,
    };
  }

  const productIr = normalizeIR({
    id: `diff_${effA.id}_${effB.id}`.slice(0, 40),
    title: `Semantic diff: ${effA.title} vs ${effB.title}`,
    domain: effA.domain,
    summary: `Product transition system comparing ${effA.id} and ${effB.id}.`,
    depth: options.depth ?? Math.max(effA.depth, effB.depth),
    sourceClauses: [{ id: 'c1', text: 'Product semantic equivalence check.' }],
    unsupportedClauses: [],
    vars: productVars,
    params: mergedParams,
    assumptions: mergedAssumptions,
    actions: productActions,
    invariants: productInvariants,
  }) as IR;

  const res = verify(productIr, {
    depth: productIr.depth,
    maxStates: options.maxStates,
    maxTotalStates: options.maxTotalStates,
  });
  if (!res.ok) {
    const isTooLarge = res.errors.some((e) => /longer than \d+ characters|nested too deeply/i.test(e.message));
    return { status: 'incompatible', code: isTooLarge ? 'too_large' : 'invalid', reason: res.errors.map((e) => e.message).join('; ') };
  }
  const guardInv = res.invariants.find((i) => i.id === 'guard_agreement')!;
  const stateInv = res.invariants.find((i) => i.id === 'state_agreement')!;
  const gv = guardInv.violation;
  const sv = stateInv.violation;
  let bestInvDiv: { origId: string; witness: Trace } | null = null;
  for (const ic of invChecks) {
    const v = res.invariants.find((i) => i.id === ic.productId)?.violation;
    if (v && (!bestInvDiv || v.steps.length < bestInvDiv.witness.steps.length)) {
      bestInvDiv = { origId: ic.origId, witness: v };
    }
  }
  const candidates: (
    | { kind: 'state'; prio: number; witness: Trace }
    | { kind: 'guard'; prio: number; witness: Trace }
    | { kind: 'invariant'; prio: number; witness: Trace; origId: string }
  )[] = [];
  if (sv) candidates.push({ kind: 'state', prio: 0, witness: sv });
  if (gv) candidates.push({ kind: 'guard', prio: 1, witness: gv });
  if (bestInvDiv) candidates.push({ kind: 'invariant', prio: 2, witness: bestInvDiv.witness, origId: bestInvDiv.origId });
  if (candidates.length) {
    candidates.sort((x, y) => x.witness.steps.length - y.witness.steps.length || x.prio - y.prio);
    const win = candidates[0];
    if (win.kind === 'invariant') {
      return {
        status: 'diverges',
        divergenceKind: 'invariant',
        invariantId: win.origId,
        detail: `Invariant "${win.origId}" evaluates differently between spec A and spec B.`,
        witness: win.witness,
        statesExplored: res.statesExplored,
      };
    }
    return { status: 'diverges', divergenceKind: win.kind, witness: win.witness, statesExplored: res.statesExplored };
  }
  if (res.verdict === 'proven' && res.exhaustive && res.complete && !res.rangeClipped && !res.hasEvalErrors) {
    return { status: 'equivalent', statesExplored: res.statesExplored };
  }
  return {
    status: 'bounded',
    reason: res.warnings.map((w) => w.message).join(' ') || `Product check ended with verdict "${res.verdict}".`,
    statesExplored: res.statesExplored,
  };
}
