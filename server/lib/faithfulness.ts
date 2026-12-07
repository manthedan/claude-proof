import { RESERVED_WORDS, parse, toSource } from '../../shared/expr.ts';
import type { CheckResult, IR, FaithfulnessAudit } from '../../shared/types.ts';
import { findSensitiveGuards, findAtomicFolds, topConjuncts, joinConjuncts, verify } from '../../shared/solver.ts';
import { LIMITS, MAX_BRANCH_ASSUMPTIONS, MAX_ID_LEN, cloneIR, DIAGRAM_MAX_EDGES } from '../../shared/ir.ts';
import { runGate } from '../../shared/gate.ts';
import { slimDiagnostic as slim } from './formalize-machine.ts';
const MAX_FAITHFULNESS_CONVERSIONS_PER_PASS = 3;
const MAX_FAITHFULNESS_CANDIDATES = 8;
const RESERVED = new Set(RESERVED_WORDS);
const FAITHFULNESS_VERDICTS = new Set(['explicitly_mandated', 'physically_absurd', 'unstated_open']);

const isUntaintedExhaustive = (r: CheckResult | null | undefined) =>
  Boolean(r?.ok && r.exhaustive && !r.rangeClipped && !r.hasEvalErrors && !r.depthTruncated && !r.truncated && !r.assumptionsTruncated);
const isDegradedResult = (r: CheckResult | null | undefined) =>
  Boolean(!r?.ok || !r.exhaustive || r.rangeClipped || r.hasEvalErrors || r.depthTruncated || r.truncated || r.assumptionsTruncated || r.verdict === 'bounded' || r.verdict === 'incomplete' || r.verdict === 'error');
export const degradesSoundness = (base: CheckResult | null | undefined, cand: CheckResult | null | undefined) => {
  if (!cand?.ok) return true;
  if (isUntaintedExhaustive(base) && isDegradedResult(cand)) return true;
  if (base?.ok && !base.hasEvalErrors && cand.hasEvalErrors) return true;
  if (base?.ok && !base.rangeClipped && cand.rangeClipped) return true;
  return false;
};

export function normalizeQuoteText(s: unknown) {
  return String(s ?? '')
    .toLowerCase()
    .replace(/[‘’`]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[—–]/g, '-')
    .replace(/[^a-z0-9$%'-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Deterministic verbatim quote verifier: checks that an auditor's `supporting_quote`
 * for `explicitly_mandated` actually appears (after whitespace/case/punctuation
 * normalization) as a contiguous substring of the English spec, with at least 3 words.
 */
export function verifySupportingQuote(spec: string, quote: string) {
  const normQuote = normalizeQuoteText(quote);
  if (!normQuote) return { ok: false as const, reason: 'empty_quote' };
  const words = normQuote.split(' ').filter(Boolean);
  if (words.length < 3) return { ok: false as const, reason: 'quote_too_short' };
  const normSpec = normalizeQuoteText(spec);
  if (!normSpec.includes(normQuote)) return { ok: false as const, reason: 'quote_not_in_spec' };
  return { ok: true as const, reason: null };
}

/**
 * Group raw `findSensitiveGuards()` and `findAtomicFolds()` findings into
 * prioritized audit candidates. Cross-action guards and multi-effect atomic folds
 * are ranked ahead of 1-step self-lifecycle flags so absurd lifecycle drops cannot
 * crowd out real multi-step ordering or step-folding witnesses.
 */
type GuardFinding = Pick<ReturnType<typeof findSensitiveGuards>['findings'][number], 'actionId' | 'actionLabel' | 'actionClauseId' | 'guardExpr' | 'droppedConjunct' | 'flippedInvariantId' | 'flippedInvariantName' | 'flippedInvariantClauseId' | 'witnessTrace' | 'witnessLength'> & { actionIds?: string[]; multiSite?: boolean; selfLifecycle?: boolean };
type FoldFinding = ReturnType<typeof findAtomicFolds>['findings'][number];
type CandidateBase = { actionId: string; actionLabel: string; actionClauseId: string; guardExpr: string; selfLifecycle: boolean; shortestWitness: number; flippedInvariants: { id: string; name: string; clauseId: string; witnessTrace: string[]; witnessLength: number }[] };
type Guard = CandidateBase & { kind: 'guard_drop'; actionIds: string[]; multiSite: boolean; droppedConjunct: string };
type Fold = CandidateBase & { kind: 'atomic_fold'; phase1Vars: string[]; phase2Vars: string[]; interveningActions: string[]; droppedConjunct?: undefined };
export type Candidate = (Guard | Fold) & { candidateId: string };
export function groupSensitiveGuardCandidates(findings: GuardFinding[], { foldFindings = [], maxCandidates = MAX_FAITHFULNESS_CANDIDATES }: { foldFindings?: FoldFinding[]; maxCandidates?: number } = {}): Candidate[] {
  const guardByKey = new Map<string, Guard>();
  for (const f of findings ?? []) {
    const scope = f.multiSite ? `multi:${(f.actionIds ?? []).join(',')}` : f.actionId;
    const key = `${scope}::${f.droppedConjunct}`;
    let entry = guardByKey.get(key);
    if (!entry) {
      entry = {
        kind: 'guard_drop',
        actionId: f.actionId,
        actionIds: f.actionIds?.length ? f.actionIds : [f.actionId],
        multiSite: Boolean(f.multiSite),
        actionLabel: f.actionLabel,
        actionClauseId: f.actionClauseId,
        guardExpr: f.guardExpr,
        droppedConjunct: f.droppedConjunct,
        selfLifecycle: Boolean(f.selfLifecycle),
        shortestWitness: f.witnessLength,
        flippedInvariants: [],
      };
      guardByKey.set(key, entry);
    }
    if (!entry.flippedInvariants.some((x) => x.id === f.flippedInvariantId)) {
      entry.flippedInvariants.push({
        id: f.flippedInvariantId,
        name: f.flippedInvariantName,
        clauseId: f.flippedInvariantClauseId,
        witnessTrace: f.witnessTrace,
        witnessLength: f.witnessLength,
      });
    }
    if (f.witnessLength < entry.shortestWitness) entry.shortestWitness = f.witnessLength;
  }

  const foldByKey = new Map<string, Fold>();
  for (const f of foldFindings ?? []) {
    const key = f.actionId;
    let entry = foldByKey.get(key);
    if (!entry) {
      entry = {
        kind: 'atomic_fold',
        actionId: f.actionId,
        actionLabel: f.actionLabel,
        actionClauseId: f.actionClauseId,
        guardExpr: f.guardExpr,
        phase1Vars: f.phase1Vars ?? [],
        phase2Vars: f.phase2Vars ?? [],
        interveningActions: [...(f.interveningActions ?? [])],
        selfLifecycle: false,
        shortestWitness: f.witnessLength,
        flippedInvariants: [],
      };
      foldByKey.set(key, entry);
    } else {
      for (const act of f.interveningActions ?? []) {
        if (!entry.interveningActions.includes(act)) entry.interveningActions.push(act);
      }
    }
    if (!entry.flippedInvariants.some((x) => x.id === f.flippedInvariantId)) {
      entry.flippedInvariants.push({
        id: f.flippedInvariantId,
        name: f.flippedInvariantName,
        clauseId: f.flippedInvariantClauseId,
        witnessTrace: f.witnessTrace,
        witnessLength: f.witnessLength,
      });
    }
    if (f.witnessLength < entry.shortestWitness) entry.shortestWitness = f.witnessLength;
  }

  // Priority tiers:
  //   0: non-self-lifecycle guard drops & atomic folds (real cross-action ordering / cap / deferral witnesses)
  //   1: self-lifecycle boolean flags (kept behind tier 0 so 1-step re-entry drops never evict real witnesses)
  const priorityOf = (c: Guard | Fold) => {
    if (c.kind === 'atomic_fold') return 0;
    if (!c.selfLifecycle) return 0;
    return 1;
  };
  const all = [...guardByKey.values(), ...foldByKey.values()]
    .sort((a, b) =>
      priorityOf(a) - priorityOf(b)
      || (a.kind === 'atomic_fold' ? 0 : 1) - (b.kind === 'atomic_fold' ? 0 : 1)
      || b.shortestWitness - a.shortestWitness
      || a.actionId.localeCompare(b.actionId))
    .slice(0, maxCandidates);

  let gNum = 0;
  let fNum = 0;
  return all.map((c) => ({
    candidateId: c.kind === 'atomic_fold' ? `f${++fNum}` : `g${++gNum}`,
    ...c,
  }));
}

function sanitizeIdentifier(raw: string, prefix: string, taken: Set<string>) {
  let id = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!id || !/^[a-z_]/.test(id) || id.startsWith('prev_') || id.startsWith('next_')) id = `${prefix}_${id || 'item'}`;
  id = id.slice(0, MAX_ID_LEN);
  if (RESERVED.has(id)) id = `${prefix}_${id}`.slice(0, MAX_ID_LEN);
  let cand = id;
  let n = 2;
  while (taken.has(cand) || RESERVED.has(cand)) {
    const suffix = `_${n++}`;
    cand = `${id.slice(0, MAX_ID_LEN - suffix.length)}${suffix}`;
  }
  taken.add(cand);
  return cand;
}

/**
 * Soundness check for a newly introduced assumption: require a matched pair of
 * worlds differing ONLY in `assumpId` where the holding branch completed search
 * exhaustively and without a runtime evaluation error (`safe.sound === true`) AND the failing branch violates one
 * of the candidate's named flipped invariants.
 */
function hasExhaustiveMatchedHinge(res: CheckResult, assumpId: string, targetInvIds: Set<string>) {
  if (!res?.ok || !res.branchOn?.includes(assumpId)) return false;
  const open = res.branchOn;
  for (const inv of res.invariants) {
    if (!targetInvIds.has(inv.id)) continue;
    if (inv.status !== 'ambiguous') continue;
    for (const b of res.branches) {
      if (!b.traces[inv.id]) continue;
      const twin = res.branches.find((o) =>
        o.assign[assumpId] !== b.assign[assumpId]
        && open.every((x) => x === assumpId || o.assign[x] === b.assign[x]));
      // The safe twin must be sound: explored to closure with no runtime evaluation error.
      if (twin && !twin.traces[inv.id] && !twin.errorTraces[inv.id] && twin.sound) return true;
    }
  }
  return false;
}

/**
 * Deterministically apply LLM faithfulness judgements (covering both guard-drop
 * and atomic-fold candidates) to an IR:
 *  - Verifies verbatim supporting quotes on `explicitly_mandated` judgements.
 *  - Records `physically_absurd` judgements transparently as `statedDefaults`.
 *  - Converts `unstated_open` judgements into open assumptions (`defaultState: 'unknown'`),
 *    re-validating via `runGate` + exhaustive matched-pair hinge verification in `verify`.
 */
export function applyGuardFaithfulnessJudgements(ir: IR, candidates: Candidate[], judgements: unknown, { sourceText = null, spec = null }: { sourceText?: string | null; spec?: string | null } = {}) {
  const prose = spec ?? sourceText ?? '';
  const byCand = new Map(candidates.map((c) => [c.candidateId, c]));
  const statedDefaults: FaithfulnessAudit['statedDefaults'] = [];
  const unverifiedQuotes: FaithfulnessAudit['unverifiedQuotes'] = [];
  // Everything the audit raised and did not settle: candidates the reviewer never judged,
  // "explicitly mandated" claims whose quote is not in the spec, and conversions that could
  // not be applied. The caller must surface these instead of reporting a clean review.
  const unresolved: FaithfulnessAudit['unresolved'] = [];
  const note = (cand: Candidate, reason: string, extra = {}) => ({
    candidateId: cand.candidateId,
    kind: cand.kind ?? 'guard_drop',
    actionId: cand.actionId,
    guard: cand.droppedConjunct ?? null,
    reason,
    ...extra,
  });

  // The first usable judgement per candidate counts; anything else is ignored.
  const judged = new Map<string, Record<string, string>>();
  for (const j of Array.isArray(judgements) ? judgements : []) {
    if (!j || !byCand.has(j.candidate_id) || !FAITHFULNESS_VERDICTS.has(j.verdict) || judged.has(j.candidate_id)) continue;
    judged.set(j.candidate_id, j);
  }
  for (const cand of candidates) {
    if (!judged.has(cand.candidateId)) unresolved.push(note(cand, 'missing_judgement'));
  }
  const untouched = () => ({ ir, gate: null, applied: [], rejected: [], statedDefaults, unverifiedQuotes, unresolved, result: null });
  if (!judged.size) return untouched();

  for (const j of judged.values()) {
    const cand = byCand.get(j.candidate_id)!;
    if (j.verdict === 'physically_absurd') {
      statedDefaults.push({
        candidateId: cand.candidateId,
        kind: cand.kind ?? 'guard_drop',
        actionId: cand.actionId,
        guard: cand.droppedConjunct ?? null,
        explanation: String(j.explanation || '').trim(),
      });
    } else if (j.verdict === 'explicitly_mandated' && prose) {
      const qCheck = verifySupportingQuote(prose, j.supporting_quote);
      if (!qCheck.ok) {
        const quote = String(j.supporting_quote || '');
        unverifiedQuotes.push({
          candidateId: cand.candidateId,
          kind: cand.kind ?? 'guard_drop',
          actionId: cand.actionId,
          guard: cand.droppedConjunct ?? null,
          quote,
          reason: qCheck.reason,
        });
        unresolved.push(note(cand, 'unverified_quote', { detail: qCheck.reason, quote }));
      }
    }
  }

  const open = [...judged.values()].filter((j) => j.verdict === 'unstated_open');
  if (!open.length) return untouched();

  const maxTotalAssumptions = Math.min(LIMITS.assumptions, MAX_BRANCH_ASSUMPTIONS);
  const slots = Math.max(0, Math.min(MAX_FAITHFULNESS_CONVERSIONS_PER_PASS, maxTotalAssumptions - ir.assumptions.length));
  if (slots === 0) {
    for (const j of open) unresolved.push(note(byCand.get(j.candidate_id)!, 'no_assumption_slot'));
    return untouched();
  }

  let currentIr = ir;
  let currentGate = null;
  let currentResult = null;
  const applied: FaithfulnessAudit['converted'] = [];
  const rejected: FaithfulnessAudit['rejected'] = [];
  const reject = (cand: Candidate, assumptionId: string, reason: string, extra = {}) => {
    rejected.push({ candidateId: cand.candidateId, assumptionId, reason, ...extra });
    unresolved.push(note(cand, 'conversion_rejected', { detail: reason }));
  };
  const taken = new Set([
    ...ir.vars.map((v) => v.name),
    ...ir.params.map((p) => p.name),
    ...ir.assumptions.map((a) => a.id),
  ]);
  const takenActionIds = new Set(ir.actions.map((a) => a.id));
  const validClauses = new Set(ir.sourceClauses.map((c) => c.id));

  for (const j of open) {
    const cand = byCand.get(j.candidate_id)!;
    if (applied.length >= slots) {
      // Judged an open question, but there is no room for another assumption: still open.
      unresolved.push(note(cand, 'no_assumption_slot'));
      continue;
    }
    const nextIr = cloneIR(currentIr);
    const clauseId = validClauses.has(j.clause_id)
      ? j.clause_id
      : (validClauses.has(cand.actionClauseId) ? cand.actionClauseId : (nextIr.sourceClauses[0]?.id || ''));

    const assumpId = sanitizeIdentifier(j.assumption_id || `${cand.actionId}_policy`, 'require', taken);
    const targetInvIds = new Set((cand.flippedInvariants ?? []).map((f) => f.id));

    if (cand.kind === 'atomic_fold') {
      if (nextIr.vars.length >= LIMITS.vars || nextIr.actions.length >= LIMITS.actions) {
        reject(cand, assumpId, 'ir_limit_reached');
        continue;
      }
      const actIdx = nextIr.actions.findIndex((a) => a.id === cand.actionId);
      if (actIdx < 0) {
        reject(cand, assumpId, 'action_not_found');
        continue;
      }
      const action = nextIr.actions[actIdx];
      const origGuard = action.guardExpr;
      const pendingVar = sanitizeIdentifier(`${action.id}_pending`, 'pending', taken);
      const prepId = sanitizeIdentifier(`${action.id}_prepare`, 'prepare', takenActionIds);
      const phase1Set = new Set(cand.phase1Vars ?? []);
      const phase1Effects = action.effects.filter((e) => phase1Set.has(e.var));

      nextIr.assumptions.push({
        id: assumpId,
        clauseId,
        label: String(j.label || `${action.label} is atomic`).trim(),
        question: String(j.question || `Must "${action.label}" complete atomically without ${cand.interveningActions.join('/')} intervening?`).trim(),
        yesLabel: String(j.yes_label || `Yes: "${action.label}" happens atomically in one step.`).trim(),
        noLabel: String(j.no_label || `No: ${cand.interveningActions.join('/')} may occur before "${action.label}" completes.`).trim(),
        lean: true,
        defaultState: 'unknown',
      });
      nextIr.vars.push({
        name: pendingVar,
        type: 'bool',
        init: false,
        label: `${action.label} pending`,
        clauseId,
      });

      const prepAction = {
        id: prepId, name: prepId,
        label: `${action.label} (pending)`,
        clauseId,
        guardExpr: `!${assumpId} && (${origGuard}) && !${pendingVar}`,
        effects: [...phase1Effects.map((e) => ({ ...e })), { var: pendingVar, expr: 'true' }],
        description: `Begins "${action.label}" when the step is not atomic, allowing intervening events before completion.`,
      };
      // In world assumpId=true: fires atomically with all original effects.
      // In world assumpId=false: commits phase-2 effects once pendingVar is true.
      const commitEffects = action.effects.map((e) => {
        if (phase1Effects.length && phase1Set.has(e.var)) {
          return { var: e.var, expr: `${assumpId} ? (${e.expr}) : ${e.var}` };
        }
        return { ...e };
      });
      commitEffects.push({ var: pendingVar, expr: 'false' });
      const commitAction = {
        ...action,
        guardExpr: `(${assumpId} && (${origGuard})) || (!${assumpId} && ${pendingVar})`,
        effects: commitEffects,
      };
      nextIr.actions.splice(actIdx, 1, prepAction, commitAction);
      nextIr.depth = Math.min(LIMITS.depthMax, nextIr.depth + 2);
      // The system map draws one edge per action: the new "pending" step takes the same route
      // as the action it was split from, so every action still has an edge.
      if (Array.isArray(nextIr.diagram?.edges)) {
        const own = nextIr.diagram.edges.filter((e) => e.actionId === action.id);
        if (nextIr.diagram.edges.length + own.length > DIAGRAM_MAX_EDGES) {
          reject(cand, assumpId, 'diagram_limit_reached');
          continue;
        }
        nextIr.diagram.edges = nextIr.diagram.edges.flatMap((e) => (e.actionId === action.id
          ? [{ ...e, actionId: prepId, label: e.label ? `${e.label} (pending)` : '' }, e]
          : [e]));
      }
    } else {
      // guard_drop (single-site or multi-site)
      const targetActions = cand.actionIds?.length ? cand.actionIds : [cand.actionId];
      let matchedSites = 0;
      for (const actId of targetActions) {
        const action = nextIr.actions.find((a) => a.id === actId);
        if (!action) continue;
        let conjuncts;
        try { conjuncts = topConjuncts(parse(action.guardExpr)); } catch { continue; }
        const matchIdx = conjuncts.findIndex((ast) => toSource(ast) === cand.droppedConjunct);
        if (matchIdx < 0) continue;
        const wrappedAst = parse(`(!${assumpId} || (${cand.droppedConjunct}))`);
        const nextConjuncts = conjuncts.map((ast, i) => (i === matchIdx ? wrappedAst : ast));
        action.guardExpr = joinConjuncts(nextConjuncts);
        matchedSites++;
      }
      if (matchedSites === 0) {
        reject(cand, assumpId, 'conjunct_not_found');
        continue;
      }
      nextIr.assumptions.push({
        id: assumpId,
        clauseId,
        label: String(j.label || `Enforce ${cand.droppedConjunct}`).trim(),
        question: String(j.question || `Must "${cand.actionLabel}" require ${cand.droppedConjunct}?`).trim(),
        yesLabel: String(j.yes_label || `Yes: ${cand.droppedConjunct} is required before "${cand.actionLabel}".`).trim(),
        noLabel: String(j.no_label || `No: "${cand.actionLabel}" may occur without ${cand.droppedConjunct}.`).trim(),
        lean: true,
        defaultState: 'unknown',
      });
    }

    const baseRes = currentResult ?? verify(currentIr, { skipValidation: true });

    const gate = runGate(nextIr, sourceText ? { sourceText } : {});
    if (!gate.ok) {
      reject(cand, assumpId, 'gate_failed', { diagnostics: gate.diagnostics.filter((d) => d.blocking).map(slim) });
      continue;
    }
    const res = gate.result ?? verify(nextIr, { skipValidation: true });
    if (degradesSoundness(baseRes, res)) {
      const reason = !res.ok ? 'verify_failed'
        : res.truncated ? 'degraded_to_state_capped'
          : res.hasEvalErrors ? 'degraded_to_eval_error'
            : res.rangeClipped ? 'degraded_to_range_clipped'
              : 'degraded_to_depth_truncated';
      reject(cand, assumpId, reason);
      continue;
    }
    if (!hasExhaustiveMatchedHinge(res, assumpId, targetInvIds)) {
      reject(cand, assumpId, 'no_exhaustive_matched_hinge');
      continue;
    }

    currentIr = nextIr;
    currentGate = gate;
    currentResult = res;
    applied.push({
      candidateId: cand.candidateId,
      kind: cand.kind ?? 'guard_drop',
      actionId: cand.actionId,
      droppedConjunct: cand.droppedConjunct ?? null,
      assumptionId: assumpId,
      clauseId,
      question: nextIr.assumptions.at(-1)!.question,
    });
  }

  return { ir: currentIr, gate: currentGate, applied, rejected, statedDefaults, unverifiedQuotes, unresolved, result: currentResult };
}
