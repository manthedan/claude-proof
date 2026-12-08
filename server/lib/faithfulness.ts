import { RESERVED_WORDS, parse, toSource } from '../../shared/expr.ts';
import type { CheckResult, IR, FaithfulnessAudit } from '../../shared/types.ts';
import { findSensitiveGuards, findAtomicFolds, topConjuncts, joinConjuncts, twinBranch, verify } from '../../shared/solver.ts';
import { LIMITS, MAX_BRANCH_ASSUMPTIONS, MAX_ID_LEN, cloneIR, DIAGRAM_MAX_EDGES } from '../../shared/ir.ts';
import { runGate } from '../../shared/gate.ts';
import { slimDiagnostic as slim } from './formalize-machine.ts';

const MAX_CONVERSIONS_PER_PASS = 3, MAX_CANDIDATES = 8;
const RESERVED = new Set(RESERVED_WORDS), VERDICTS = new Set(['explicitly_mandated', 'physically_absurd', 'unstated_open']);

const isUntainted = (r: CheckResult | null | undefined) =>
  Boolean(r?.ok && r.exhaustive && !r.rangeClipped && !r.hasEvalErrors && !r.depthTruncated && !r.truncated && !r.assumptionsTruncated);

export const degradesSoundness = (base: CheckResult | null | undefined, cand: CheckResult | null | undefined) =>
  !cand?.ok
  || (isUntainted(base) && (!isUntainted(cand) || ['bounded', 'incomplete', 'error'].includes(cand.verdict)))
  || Boolean(base?.ok && ((!base.hasEvalErrors && cand.hasEvalErrors) || (!base.rangeClipped && cand.rangeClipped)));

export const normalizeQuoteText = (s: unknown) =>
  String(s ?? '').toLowerCase().replace(/[‘’`]/g, "'").replace(/[“”]/g, '"').replace(/[—–]/g, '-').replace(/[^a-z0-9$%'-]+/g, ' ').replace(/\s+/g, ' ').trim();

export function verifySupportingQuote(spec: string, quote: string) {
  const norm = normalizeQuoteText(quote);
  if (!norm) return { ok: false as const, reason: 'empty_quote' };
  if (norm.split(' ').filter(Boolean).length < 3) return { ok: false as const, reason: 'quote_too_short' };
  if (!normalizeQuoteText(spec).includes(norm)) return { ok: false as const, reason: 'quote_not_in_spec' };
  return { ok: true as const, reason: null };
}

type GuardFinding = Pick<
  ReturnType<typeof findSensitiveGuards>['findings'][number],
  'actionId' | 'actionLabel' | 'actionClauseId' | 'guardExpr' | 'droppedConjunct'
  | 'flippedInvariantId' | 'flippedInvariantName' | 'flippedInvariantClauseId' | 'witnessTrace' | 'witnessLength'
> & { actionIds?: string[]; multiSite?: boolean; selfLifecycle?: boolean };
type FoldFinding = ReturnType<typeof findAtomicFolds>['findings'][number];
type CandidateBase = {
  actionId: string; actionLabel: string; actionClauseId: string; guardExpr: string;
  selfLifecycle: boolean; shortestWitness: number;
  flippedInvariants: { id: string; name: string; clauseId: string; witnessTrace: string[]; witnessLength: number }[];
};
type Guard = CandidateBase & { kind: 'guard_drop'; actionIds: string[]; multiSite: boolean; droppedConjunct: string };
type Fold = CandidateBase & { kind: 'atomic_fold'; phase1Vars: string[]; phase2Vars: string[]; interveningActions: string[]; droppedConjunct?: undefined };
export type Candidate = (Guard | Fold) & { candidateId: string };

function recordFlip(entry: CandidateBase, f: Pick<GuardFinding, 'flippedInvariantId' | 'flippedInvariantName' | 'flippedInvariantClauseId' | 'witnessTrace' | 'witnessLength'>) {
  if (!entry.flippedInvariants.some((x) => x.id === f.flippedInvariantId)) {
    entry.flippedInvariants.push({ id: f.flippedInvariantId, name: f.flippedInvariantName, clauseId: f.flippedInvariantClauseId, witnessTrace: f.witnessTrace, witnessLength: f.witnessLength });
  }
  if (f.witnessLength < entry.shortestWitness) entry.shortestWitness = f.witnessLength;
}

export function groupSensitiveGuardCandidates(
  findings: GuardFinding[],
  { foldFindings = [], maxCandidates = MAX_CANDIDATES }: { foldFindings?: FoldFinding[]; maxCandidates?: number } = {},
): Candidate[] {
  const guards = new Map<string, Guard>(), folds = new Map<string, Fold>();
  for (const f of findings ?? []) {
    const key = `${f.multiSite ? `multi:${(f.actionIds ?? []).join(',')}` : f.actionId}::${f.droppedConjunct}`;
    const entry = guards.get(key) ?? {
      kind: 'guard_drop' as const, actionId: f.actionId, actionIds: f.actionIds?.length ? f.actionIds : [f.actionId],
      multiSite: Boolean(f.multiSite), actionLabel: f.actionLabel, actionClauseId: f.actionClauseId,
      guardExpr: f.guardExpr, droppedConjunct: f.droppedConjunct, selfLifecycle: Boolean(f.selfLifecycle),
      shortestWitness: f.witnessLength, flippedInvariants: [],
    };
    guards.set(key, entry);
    recordFlip(entry, f);
  }
  for (const f of foldFindings ?? []) {
    const existing = folds.get(f.actionId);
    const entry = existing ?? {
      kind: 'atomic_fold' as const, actionId: f.actionId, actionLabel: f.actionLabel, actionClauseId: f.actionClauseId,
      guardExpr: f.guardExpr, phase1Vars: f.phase1Vars ?? [], phase2Vars: f.phase2Vars ?? [],
      interveningActions: [...(f.interveningActions ?? [])], selfLifecycle: false, shortestWitness: f.witnessLength, flippedInvariants: [],
    };
    if (existing) {
      for (const act of f.interveningActions ?? []) if (!entry.interveningActions.includes(act)) entry.interveningActions.push(act);
    } else folds.set(f.actionId, entry);
    recordFlip(entry, f);
  }
  const tier = (c: Guard | Fold) => (c.kind === 'atomic_fold' || !c.selfLifecycle ? 0 : 1);
  let gNum = 0, fNum = 0;
  return [...guards.values(), ...folds.values()]
    .sort((a, b) => tier(a) - tier(b) || (a.kind === 'atomic_fold' ? 0 : 1) - (b.kind === 'atomic_fold' ? 0 : 1) || b.shortestWitness - a.shortestWitness || a.actionId.localeCompare(b.actionId))
    .slice(0, maxCandidates)
    .map((c) => ({ candidateId: c.kind === 'atomic_fold' ? `f${++fNum}` : `g${++gNum}`, ...c }));
}

function sanitizeId(raw: string, prefix: string, taken: Set<string>) {
  let id = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  if (!id || !/^[a-z_]/.test(id) || /^(?:prev|next)_/.test(id)) id = `${prefix}_${id || 'item'}`;
  id = id.slice(0, MAX_ID_LEN);
  if (RESERVED.has(id)) id = `${prefix}_${id}`.slice(0, MAX_ID_LEN);
  let cand = id;
  for (let n = 2; taken.has(cand) || RESERVED.has(cand); n++) cand = `${id.slice(0, MAX_ID_LEN - `_${n}`.length)}_${n}`;
  taken.add(cand);
  return cand;
}

const hasExhaustiveMatchedHinge = (res: CheckResult, assumpId: string, targetInvIds: Set<string>) =>
  Boolean(res?.ok && res.branchOn?.includes(assumpId) && res.invariants.some((inv) =>
    targetInvIds.has(inv.id) && inv.status === 'ambiguous' && res.branches.some((b) => {
      const twin = b.traces[inv.id] ? twinBranch(res.branches, b, assumpId, res.branchOn) : null;
      return Boolean(twin && !twin.traces[inv.id] && !twin.errorTraces[inv.id] && twin.sound);
    })));

function rewriteCandidate(
  nextIr: IR, cand: Candidate, j: Record<string, string>, assumpId: string, clauseId: string,
  taken: Set<string>, takenActions: Set<string>,
): string | null {
  const pushAssumption = (defLabel: string, defQ: string, defYes: string, defNo: string) => nextIr.assumptions.push({
    id: assumpId, clauseId, lean: true, defaultState: 'unknown',
    label: String(j.label || defLabel).trim(), question: String(j.question || defQ).trim(),
    yesLabel: String(j.yes_label || defYes).trim(), noLabel: String(j.no_label || defNo).trim(),
  });
  if (cand.kind === 'atomic_fold') {
    if (nextIr.vars.length >= LIMITS.vars || nextIr.actions.length >= LIMITS.actions) return 'ir_limit_reached';
    const actIdx = nextIr.actions.findIndex((a) => a.id === cand.actionId);
    if (actIdx < 0) return 'action_not_found';
    const action = nextIr.actions[actIdx], origGuard = action.guardExpr;
    const pendingVar = sanitizeId(`${action.id}_pending`, 'pending', taken);
    const prepId = sanitizeId(`${action.id}_prepare`, 'prepare', takenActions);
    const phase1Set = new Set(cand.phase1Vars ?? []), phase1Effects = action.effects.filter((e) => phase1Set.has(e.var));
    const ivs = cand.interveningActions.join('/');
    pushAssumption(`${action.label} is atomic`, `Must "${action.label}" complete atomically without ${ivs} intervening?`,
      `Yes: "${action.label}" happens atomically in one step.`, `No: ${ivs} may occur before "${action.label}" completes.`);
    nextIr.vars.push({ name: pendingVar, type: 'bool', init: false, label: `${action.label} pending`, clauseId });
    const prepAction = {
      id: prepId, name: prepId, label: `${action.label} (pending)`, clauseId,
      guardExpr: `!${assumpId} && (${origGuard}) && !${pendingVar}`,
      effects: [...phase1Effects.map((e) => ({ ...e })), { var: pendingVar, expr: 'true' }],
      description: `Begins "${action.label}" when the step is not atomic, allowing intervening events before completion.`,
    };
    const commitEffects = [
      ...action.effects.map((e) => (phase1Effects.length && phase1Set.has(e.var) ? { var: e.var, expr: `${assumpId} ? (${e.expr}) : ${e.var}` } : { ...e })),
      { var: pendingVar, expr: 'false' },
    ];
    nextIr.actions.splice(actIdx, 1, prepAction, { ...action, guardExpr: `(${assumpId} && (${origGuard})) || (!${assumpId} && ${pendingVar})`, effects: commitEffects });
    nextIr.depth = Math.min(LIMITS.depthMax, nextIr.depth + 2);
    if (Array.isArray(nextIr.diagram?.edges)) {
      if (nextIr.diagram.edges.length + nextIr.diagram.edges.filter((e) => e.actionId === action.id).length > DIAGRAM_MAX_EDGES) return 'diagram_limit_reached';
      nextIr.diagram.edges = nextIr.diagram.edges.flatMap((e) => (e.actionId === action.id ? [{ ...e, actionId: prepId, label: e.label ? `${e.label} (pending)` : '' }, e] : [e]));
    }
    return null;
  }
  let matched = 0;
  for (const actId of cand.actionIds?.length ? cand.actionIds : [cand.actionId]) {
    const action = nextIr.actions.find((a) => a.id === actId);
    if (!action) continue;
    let conjuncts;
    try {
      conjuncts = topConjuncts(parse(action.guardExpr));
    } catch {
      continue;
    }
    const idx = conjuncts.findIndex((ast) => toSource(ast) === cand.droppedConjunct);
    if (idx < 0) continue;
    action.guardExpr = joinConjuncts(conjuncts.map((ast, i) => (i === idx ? parse(`(!${assumpId} || (${cand.droppedConjunct}))`) : ast)));
    matched++;
  }
  if (!matched) return 'conjunct_not_found';
  pushAssumption(`Enforce ${cand.droppedConjunct}`, `Must "${cand.actionLabel}" require ${cand.droppedConjunct}?`,
    `Yes: ${cand.droppedConjunct} is required before "${cand.actionLabel}".`, `No: "${cand.actionLabel}" may occur without ${cand.droppedConjunct}.`);
  return null;
}

export function applyGuardFaithfulnessJudgements(
  ir: IR, candidates: Candidate[], judgements: unknown,
  { sourceText = null, spec = null }: { sourceText?: string | null; spec?: string | null } = {},
) {
  const prose = spec ?? sourceText ?? '', byCand = new Map(candidates.map((c) => [c.candidateId, c]));
  const statedDefaults: FaithfulnessAudit['statedDefaults'] = [];
  const unverifiedQuotes: FaithfulnessAudit['unverifiedQuotes'] = [];
  const unresolved: FaithfulnessAudit['unresolved'] = [];
  const meta = (c: Candidate) => ({ candidateId: c.candidateId, kind: c.kind ?? 'guard_drop', actionId: c.actionId, guard: c.droppedConjunct ?? null });
  const note = (c: Candidate, reason: string, extra = {}) => ({ ...meta(c), reason, ...extra });

  const judged = new Map<string, Record<string, string>>();
  for (const j of Array.isArray(judgements) ? judgements : []) {
    if (j && byCand.has(j.candidate_id) && VERDICTS.has(j.verdict) && !judged.has(j.candidate_id)) judged.set(j.candidate_id, j);
  }
  for (const c of candidates) if (!judged.has(c.candidateId)) unresolved.push(note(c, 'missing_judgement'));
  const untouched = () => ({ ir, gate: null, applied: [], rejected: [], statedDefaults, unverifiedQuotes, unresolved, result: null });
  if (!judged.size) return untouched();

  for (const j of judged.values()) {
    const cand = byCand.get(j.candidate_id)!;
    if (j.verdict === 'physically_absurd') statedDefaults.push({ ...meta(cand), explanation: String(j.explanation || '').trim() });
    else if (j.verdict === 'explicitly_mandated' && prose) {
      const q = verifySupportingQuote(prose, j.supporting_quote);
      if (!q.ok) {
        const quote = String(j.supporting_quote || '');
        unverifiedQuotes.push({ ...meta(cand), quote, reason: q.reason });
        unresolved.push(note(cand, 'unverified_quote', { detail: q.reason, quote }));
      }
    }
  }

  const open = [...judged.values()].filter((j) => j.verdict === 'unstated_open');
  if (!open.length) return untouched();
  const slots = Math.max(0, Math.min(MAX_CONVERSIONS_PER_PASS, Math.min(LIMITS.assumptions, MAX_BRANCH_ASSUMPTIONS) - ir.assumptions.length));
  if (!slots) {
    open.forEach((j) => unresolved.push(note(byCand.get(j.candidate_id)!, 'no_assumption_slot')));
    return untouched();
  }

  let currentIr = ir, currentGate = null, currentResult = null;
  const applied: FaithfulnessAudit['converted'] = [], rejected: FaithfulnessAudit['rejected'] = [];
  const reject = (cand: Candidate, assumptionId: string, reason: string, extra = {}) => {
    rejected.push({ candidateId: cand.candidateId, assumptionId, reason, ...extra });
    unresolved.push(note(cand, 'conversion_rejected', { detail: reason }));
  };
  const taken = new Set([...ir.vars.map((v) => v.name), ...ir.params.map((p) => p.name), ...ir.assumptions.map((a) => a.id)]);
  const takenActions = new Set(ir.actions.map((a) => a.id)), validClauses = new Set(ir.sourceClauses.map((c) => c.id));

  for (const j of open) {
    const cand = byCand.get(j.candidate_id)!;
    if (applied.length >= slots) {
      unresolved.push(note(cand, 'no_assumption_slot'));
      continue;
    }
    const nextIr = cloneIR(currentIr);
    const clauseId = validClauses.has(j.clause_id) ? j.clause_id : validClauses.has(cand.actionClauseId) ? cand.actionClauseId : (nextIr.sourceClauses[0]?.id || '');
    const assumpId = sanitizeId(j.assumption_id || `${cand.actionId}_policy`, 'require', taken);
    const err = rewriteCandidate(nextIr, cand, j, assumpId, clauseId, taken, takenActions);
    if (err) {
      reject(cand, assumpId, err);
      continue;
    }
    const baseRes = currentResult ?? verify(currentIr, { skipValidation: true });
    const gate = runGate(nextIr, sourceText ? { sourceText } : {});
    if (!gate.ok) {
      reject(cand, assumpId, 'gate_failed', { diagnostics: gate.diagnostics.filter((d) => d.blocking).map(slim) });
      continue;
    }
    const res = gate.result ?? verify(nextIr, { skipValidation: true });
    if (degradesSoundness(baseRes, res)) {
      reject(cand, assumpId, !res.ok ? 'verify_failed' : res.truncated ? 'degraded_to_state_capped'
        : res.hasEvalErrors ? 'degraded_to_eval_error' : res.rangeClipped ? 'degraded_to_range_clipped' : 'degraded_to_depth_truncated');
      continue;
    }
    if (!hasExhaustiveMatchedHinge(res, assumpId, new Set((cand.flippedInvariants ?? []).map((f) => f.id)))) {
      reject(cand, assumpId, 'no_exhaustive_matched_hinge');
      continue;
    }
    currentIr = nextIr;
    currentGate = gate;
    currentResult = res;
    applied.push({
      candidateId: cand.candidateId, kind: cand.kind ?? 'guard_drop', actionId: cand.actionId,
      droppedConjunct: cand.droppedConjunct ?? null, assumptionId: assumpId, clauseId, question: nextIr.assumptions.at(-1)!.question,
    });
  }
  return { ir: currentIr, gate: currentGate, applied, rejected, statedDefaults, unverifiedQuotes, unresolved, result: currentResult };
}
