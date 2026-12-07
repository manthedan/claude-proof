import type { IR, CheckResult, GateResult, FaithfulnessAudit, RoundTripCheck, RoundTripDiscrepancy } from '../../shared/types.ts';
import type { PipelineEvent } from './formalize-machine.ts';
import { callClaude, isLive, type ClaudeRequest, type ClaudeReply } from './claude.ts';
// Closed-loop formalisation: Claude proposes an IR, the deterministic gate and
// the model checker judge it, and the exact diagnostics go back to Claude for
// at most two repair passes (a small CEGIS loop). Nothing unvalidated leaves
// this module.

import { WIRE_SCHEMA, DIAGRAM_SCHEMA, LIMITS, MAX_BRANCH_ASSUMPTIONS, DIAGRAM_MAX_EDGES, normalizeIR, validateIR, cloneIR, formatDiagnostics, renderClause, isInitExpr } from '../../shared/ir.ts';
import { parse, toSource, RESERVED_WORDS, ExprError } from '../../shared/expr.ts';
import { runGate, abstainOnUnaccounted } from '../../shared/gate.ts';
import {
  verify,
  findSensitiveGuards,
  findAtomicFolds,
  checkSpecTeeth,
  topConjuncts,
  joinConjuncts,
} from '../../shared/solver.ts';
import {
  FORMALIZE_SYSTEM,
  formalizeUser,
  repairUser,
  DIAGRAM_SYSTEM,
  diagramUser,
  GUARD_FAITHFULNESS_SCHEMA,
  GUARD_FAITHFULNESS_SYSTEM,
  guardFaithfulnessUser,
  BACKTRANSLATE_SCHEMA,
  BACKTRANSLATE_SYSTEM,
  backtranslateUser,
  ROUNDTRIP_DIFF_SCHEMA,
  ROUNDTRIP_DIFF_SYSTEM,
  roundTripDiffUser,
} from './prompts.ts';
import { formalizeMachine, buildFormalizeOutcome, slimDiagnostic as slim } from './formalize-machine.ts';

export { formalizeMachine };
export const MAX_SPEC_CHARS = 6000;
export const MAX_REPAIR_PASSES = 2;
const MAX_DIAGNOSTICS_IN_PROMPT = 24;
const MAX_FAITHFULNESS_CONVERSIONS_PER_PASS = 3;
const MAX_FAITHFULNESS_CANDIDATES = 8;
const RESERVED = new Set(RESERVED_WORDS);
const FAITHFULNESS_VERDICTS = new Set(['explicitly_mandated', 'physically_absurd', 'unstated_open']);
const ROUNDTRIP_KINDS = new Set<RoundTripDiscrepancy['kind']>(['wrong_rule', 'missing_condition', 'hardcoded_ambiguity', 'wrong_invariant']);

const isUntaintedExhaustive = (r: CheckResult | null | undefined) =>
  Boolean(r?.ok && r.exhaustive && !r.rangeClipped && !r.hasEvalErrors && !r.depthTruncated && !r.truncated && !r.assumptionsTruncated);
const isDegradedResult = (r: CheckResult | null | undefined) =>
  Boolean(!r?.ok || !r.exhaustive || r.rangeClipped || r.hasEvalErrors || r.depthTruncated || r.truncated || r.assumptionsTruncated || r.verdict === 'bounded' || r.verdict === 'incomplete' || r.verdict === 'error');
const degradesSoundness = (base: CheckResult | null | undefined, cand: CheckResult | null | undefined) => {
  if (!cand?.ok) return true;
  if (isUntaintedExhaustive(base) && isDegradedResult(cand)) return true;
  if (base?.ok && !base.hasEvalErrors && cand.hasEvalErrors) return true;
  if (base?.ok && !base.rangeClipped && cand.rangeClipped) return true;
  return false;
};

type ModelCall = (request: ClaudeRequest) => Promise<Pick<ClaudeReply, 'json'> & Partial<Omit<ClaudeReply, 'json'>>>;

function clauseMatchKeys(ir: Pick<IR, 'params' | 'sourceClauses'>, u: { clauseId: string; text: string }): string[] {
  const keys = new Set<string>();
  const t = normalizeQuoteText(u.text);
  if (t) keys.add(t);
  const src = u.clauseId ? ir.sourceClauses.find((c) => c.id === u.clauseId) : null;
  if (src) {
    const r = normalizeQuoteText(renderClause(ir, src.text));
    if (r) keys.add(r);
  }
  return [...keys];
}

function preservesUnsupportedClauses(baseIr: IR, refinedIr: IR, refGate: GateResult): boolean {
  if (!baseIr.unsupportedClauses.length) return true;
  const refinedUnsupportedKeys = new Set<string>();
  for (const u of refinedIr.unsupportedClauses) {
    for (const k of clauseMatchKeys(refinedIr, u)) refinedUnsupportedKeys.add(k);
  }
  const baseInvIds = new Set(baseIr.invariants.map((v) => v.id));
  const baseInvExprs = new Set(baseIr.invariants.map((v) => v.expr.trim()));
  const badInvPaths = new Set(
    refGate.diagnostics
      .filter((d) => d.code === 'trivial_invariant' || d.code === 'vacuous_invariant')
      .map((d) => d.path),
  );
  const usedNewInvIds = new Set<string>();

  for (const u of baseIr.unsupportedClauses) {
    const keys = clauseMatchKeys(baseIr, u);
    if (keys.some((k) => refinedUnsupportedKeys.has(k))) continue;
    // Allow dropping a previously unsupported clause ONLY if genuinely replaced by a
    // distinct newly added, non-vacuous verified invariant backed by that clause.
    const matchingClause = refinedIr.sourceClauses.find((c) => {
      const rendered = normalizeQuoteText(renderClause(refinedIr, c.text));
      const raw = normalizeQuoteText(c.text);
      return keys.includes(rendered) || keys.includes(raw);
    });
    if (!matchingClause) return false;
    const replacementInv = refinedIr.invariants.find((inv) => {
      if (inv.clauseId !== matchingClause.id) return false;
      if (usedNewInvIds.has(inv.id)) return false;
      if (baseInvIds.has(inv.id) || baseInvExprs.has(inv.expr.trim())) return false;
      if (badInvPaths.has(`invariant:${inv.id}`)) return false;
      const verdict = refGate.result?.invariants.find((v) => v.id === inv.id);
      return Boolean(verdict && (verdict.status === 'proven' || verdict.status === 'broken' || verdict.status === 'ambiguous'));
    });
    if (!replacementInv) return false;
    usedNewInvIds.add(replacementInv.id);
  }
  return refinedIr.unsupportedClauses.length + usedNewInvIds.size >= baseIr.unsupportedClauses.length;
}

function canonExpr(expr: string): string {
  try { return toSource(parse(expr)); } catch (e) {
    if (!(e instanceof ExprError)) throw e;
    return expr.trim();
  }
}

function formalVarSnapshot(v: IR['vars'][number]) {
  return {
    name: v.name,
    type: v.type,
    init: isInitExpr(v) ? canonExpr(String(v.init)) : v.init,
    ...(v.type === 'int' ? { min: v.min, max: v.max } : {}),
    ...(v.type === 'enum' ? { values: v.values } : {}),
  };
}

function formalActionSnapshot(a: IR['actions'][number]) {
  return {
    id: a.id,
    guardExpr: canonExpr(a.guardExpr),
    effects: a.effects.map((e) => ({ var: e.var, expr: canonExpr(e.expr) })),
  };
}

function formalInvariantSnapshot(v: IR['invariants'][number]) {
  return { id: v.id, kind: v.kind, expr: canonExpr(v.expr) };
}

function formalSemanticsSnapshot(ir: IR) {
  return {
    vars: [...ir.vars].sort((a, b) => a.name.localeCompare(b.name)).map(formalVarSnapshot),
    params: [...ir.params].sort((a, b) => a.name.localeCompare(b.name)).map((p) => ({ name: p.name, type: p.type, value: p.value })),
    assumptions: [...ir.assumptions].sort((a, b) => a.id.localeCompare(b.id)).map((a) => ({ id: a.id, defaultState: a.defaultState })),
    actions: [...ir.actions].sort((a, b) => a.id.localeCompare(b.id)).map(formalActionSnapshot),
    invariants: [...ir.invariants].sort((a, b) => a.id.localeCompare(b.id)).map(formalInvariantSnapshot),
  };
}

function snapshotCitedRef(ir: IR, kind: string, id: string): unknown {
  if (kind === 'action') {
    const a = ir.actions.find((x) => x.id === id);
    return a ? formalActionSnapshot(a) : null;
  }
  if (kind === 'invariant') {
    const v = ir.invariants.find((x) => x.id === id);
    return v ? formalInvariantSnapshot(v) : null;
  }
  if (kind === 'var') {
    const v = ir.vars.find((x) => x.name === id);
    return v ? formalVarSnapshot(v) : null;
  }
  if (kind === 'param') {
    const p = ir.params.find((x) => x.name === id);
    return p ? { name: p.name, type: p.type, value: p.value } : null;
  }
  if (kind === 'assumption') {
    const a = ir.assumptions.find((x) => x.id === id);
    return a ? { id: a.id, defaultState: a.defaultState } : null;
  }
  return null;
}

function addressesDiscrepancies(baseIr: IR, refinedIr: IR, discrepancies: RoundTripDiscrepancy[]): boolean {
  if (JSON.stringify(formalSemanticsSnapshot(baseIr)) === JSON.stringify(formalSemanticsSnapshot(refinedIr))) {
    return false;
  }
  const typedRefs: [string, string][] = [];
  for (const d of discrepancies) {
    const m = /^(action|invariant|var|param|assumption):(.+)$/.exec(d.ref.trim());
    if (m) typedRefs.push([m[1], m[2]]);
  }
  if (!typedRefs.length) return true;
  return typedRefs.some(([kind, id]) =>
    JSON.stringify(snapshotCitedRef(baseIr, kind, id)) !== JSON.stringify(snapshotCitedRef(refinedIr, kind, id)));
}

async function runRoundTripCheck({
  spec,
  ir,
  gate,
  baselineOmitted,
  previousWire,
  callModel,
  budgetRemaining,
  callTimeoutMs,
  signal,
}: {
  spec: string; ir: IR; gate: GateResult; baselineOmitted: string[]; previousWire: unknown; callModel: ModelCall;
  budgetRemaining: () => number; callTimeoutMs: number; signal: AbortSignal | null;
}) {
  const usage = { input: 0, output: 0 };
  let calls = 0;
  const addU = (u?: { input?: number; output?: number }) => {
    if (!u) return;
    usage.input += u.input ?? 0;
    usage.output += u.output ?? 0;
  };
  const failSafe = (error: string, discrepancies: RoundTripDiscrepancy[] = [], ran = false): { check: RoundTripCheck; usage: typeof usage; calls: number; adopted: null } => ({
    check: { ran, discrepanciesFound: discrepancies.length, repaired: false, unresolved: discrepancies, error },
    usage,
    calls,
    adopted: null,
  });

  const probeRoundTrip = async (targetIr: IR): Promise<{ ok: true; discrepancies: RoundTripDiscrepancy[] } | { ok: false; error: string }> => {
    if (budgetRemaining() <= 1000) return { ok: false, error: 'time_budget_exceeded' };
    let btItems: { ref: string; english: string }[];
    try {
      calls++;
      const btReply = await callModel({
        system: BACKTRANSLATE_SYSTEM,
        user: backtranslateUser(targetIr),
        schema: BACKTRANSLATE_SCHEMA,
        maxTokens: 4000,
        timeoutMs: Math.max(1000, Math.min(callTimeoutMs, budgetRemaining())),
        signal,
      });
      addU(btReply.usage);
      const raw = (btReply.json as { items?: unknown } | null)?.items;
      btItems = Array.isArray(raw)
        ? raw
            .filter((x): x is { ref: string; english: string } => Boolean(x && typeof x === 'object' && typeof (x as Record<string, unknown>).ref === 'string' && typeof (x as Record<string, unknown>).english === 'string' && (x as { english: string }).english.trim()))
            .map((x) => ({ ref: x.ref.trim(), english: x.english.trim() }))
        : [];
      if (!btItems.length) return { ok: false, error: 'empty_backtranslation' };
    } catch (err) {
      if (signal?.aborted) throw err;
      return { ok: false, error: 'backtranslation_failed' };
    }

    if (budgetRemaining() <= 1000) return { ok: false, error: 'time_budget_exceeded' };
    try {
      calls++;
      const diffReply = await callModel({
        system: ROUNDTRIP_DIFF_SYSTEM,
        user: roundTripDiffUser(spec, btItems, targetIr.unsupportedClauses),
        schema: ROUNDTRIP_DIFF_SCHEMA,
        maxTokens: 2048,
        timeoutMs: Math.max(1000, Math.min(callTimeoutMs, budgetRemaining())),
        signal,
      });
      addU(diffReply.usage);
      const raw = (diffReply.json as { discrepancies?: unknown } | null)?.discrepancies;
      if (!Array.isArray(raw)) return { ok: false, error: 'invalid_discrepancy_payload' };
      const found = raw
        .filter((d): d is Record<string, unknown> => Boolean(d && typeof d === 'object' && typeof (d as Record<string, unknown>).detail === 'string' && (d as { detail: string }).detail.trim()))
        .map((d) => ({
          ref: typeof d.ref === 'string' ? d.ref.trim() : '',
          kind: ROUNDTRIP_KINDS.has(d.kind as RoundTripDiscrepancy['kind']) ? (d.kind as RoundTripDiscrepancy['kind']) : 'wrong_rule',
          detail: (d.detail as string).trim(),
          clauseId: typeof d.clause_id === 'string' ? d.clause_id.trim() : typeof d.clauseId === 'string' ? d.clauseId.trim() : '',
        }));
      return { ok: true, discrepancies: found };
    } catch (err) {
      if (signal?.aborted) throw err;
      return { ok: false, error: 'diff_failed' };
    }
  };

  const initialProbe = await probeRoundTrip(ir);
  if (!initialProbe.ok) return failSafe(initialProbe.error);
  const discrepancies = initialProbe.discrepancies;

  if (!discrepancies.length) {
    return { check: { ran: true, discrepanciesFound: 0, repaired: false, unresolved: [] }, usage, calls, adopted: null };
  }
  if (budgetRemaining() <= 1000) return failSafe('time_budget_exceeded', discrepancies, true);

  let refReply;
  try {
    const diagText = discrepancies
      .map((d) => `[roundtrip:${d.kind}] ${d.ref || 'model'}${d.clauseId ? ` (${d.clauseId})` : ''}: ${d.detail}`)
      .join('\n');
    calls++;
    refReply = await callModel({
      system: FORMALIZE_SYSTEM,
      user: repairUser(spec, previousWire, diagText),
      schema: WIRE_SCHEMA,
      maxTokens: 20000,
      timeoutMs: Math.max(1000, Math.min(callTimeoutMs, budgetRemaining())),
      signal,
    });
    addU(refReply.usage);
  } catch (err) {
    if (signal?.aborted) throw err;
    return failSafe('refinement_failed', discrepancies, true);
  }

  let candidate: { ir: IR; gate: GateResult; added: string[]; omitted: string[] };
  try {
    const refinedRaw = normalizeIR(refReply.json);
    const rawGate = runGate(refinedRaw, { sourceText: spec });
    if (!rawGate.ok || degradesSoundness(gate.result, rawGate.result)) {
      return { check: { ran: true, discrepanciesFound: discrepancies.length, repaired: false, unresolved: discrepancies }, usage, calls, adopted: null };
    }
    const abst = abstainOnUnaccounted(refinedRaw, { sourceText: spec });
    if (abst.omitted.length > baselineOmitted.length) {
      return { check: { ran: true, discrepanciesFound: discrepancies.length, repaired: false, unresolved: discrepancies }, usage, calls, adopted: null };
    }
    const refGate = abst.added.length ? runGate(abst.ir, { sourceText: spec }) : rawGate;
    if (!refGate.ok || degradesSoundness(gate.result, refGate.result)) {
      return { check: { ran: true, discrepanciesFound: discrepancies.length, repaired: false, unresolved: discrepancies }, usage, calls, adopted: null };
    }
    if (!preservesUnsupportedClauses(ir, abst.ir as IR, refGate)) {
      return { check: { ran: true, discrepanciesFound: discrepancies.length, repaired: false, unresolved: discrepancies }, usage, calls, adopted: null };
    }
    if (!addressesDiscrepancies(ir, abst.ir as IR, discrepancies)) {
      return { check: { ran: true, discrepanciesFound: discrepancies.length, repaired: false, unresolved: discrepancies }, usage, calls, adopted: null };
    }
    candidate = { ir: abst.ir as IR, gate: refGate, added: abst.added, omitted: abst.omitted };
  } catch {
    return failSafe('invalid_refinement', discrepancies, true);
  }

  // Re-verify the refined IR with 1 bounded blind back-translation + critic check
  // (zero further refinement loops) so discrepancies are never cleared blindly.
  const verifyProbe = await probeRoundTrip(candidate.ir);
  if (!verifyProbe.ok) {
    return failSafe(verifyProbe.error, discrepancies, true);
  }
  const remaining = verifyProbe.discrepancies;
  if (remaining.length >= discrepancies.length) {
    return {
      check: { ran: true, discrepanciesFound: discrepancies.length, repaired: false, unresolved: discrepancies },
      usage,
      calls,
      adopted: null,
    };
  }
  return {
    check: { ran: true, discrepanciesFound: discrepancies.length, repaired: true, unresolved: remaining },
    usage,
    calls,
    adopted: {
      ir: candidate.ir,
      gate: candidate.gate,
      added: candidate.added,
      omitted: candidate.omitted,
      reply: { model: refReply.model ?? null, ms: refReply.ms ?? null, fallback: Boolean(refReply.fallback) },
    },
  };
}

function normalizeQuoteText(s: unknown) {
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
  id = id.slice(0, 40);
  if (RESERVED.has(id)) id = `${prefix}_${id}`;
  let cand = id;
  let n = 2;
  while (taken.has(cand) || RESERVED.has(cand)) { cand = `${id.slice(0, 36)}_${n++}`; }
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

/**
 * spec                the author's English text
 * callModel           async ({ system, user, schema, maxTokens }) -> { json, model, usage, ms, fallback }
 * maxRepairs          0..2
 * checkFaithfulness   run counterfactual guard-relaxation + atomic-fold probe (default true)
 * budgetMs            stop starting new passes once this much time has gone
 *
 * Resolves to
 *   { ok: true, ir, repairLog, diagnostics, abstained, omittedSentences, faithfulnessProbe, specTeeth, passes, model, usage, ms }
 *   { ok: false, error, message, repairLog, diagnostics, ... }   when no attempt passes the gate
 * Errors from callModel propagate.
 */
export async function formalizePipeline({
  spec,
  callModel,
  maxRepairs = MAX_REPAIR_PASSES,
  checkFaithfulness = true,
  roundTrip = callModel === callClaude && isLive(),
  includeDiagram = true,
  budgetMs = 270_000,
  callTimeoutMs = 150_000,
  signal = null,
  now = Date.now,
}: {
  spec: string; callModel: ModelCall; maxRepairs?: number;
  checkFaithfulness?: boolean; roundTrip?: boolean; includeDiagram?: boolean; budgetMs?: number; callTimeoutMs?: number; signal?: AbortSignal | null; now?: () => number;
}) {
  const started = now();
  const maxTotalAssumptions = Math.min(LIMITS.assumptions, MAX_BRANCH_ASSUMPTIONS);
  let st = formalizeMachine.initial({ maxRepairs, checkFaithfulness });
  const dispatch = (event: PipelineEvent) => { st = formalizeMachine.transition(st, event); };

  while (st.phase !== 'succeeded' && st.phase !== 'failed') {
    if (st.phase === 'formalize' || st.phase === 'repair') {
      const remainingMs = budgetMs - (now() - started);
      if (st.phase === 'repair' && remainingMs <= 0) {
        dispatch({ type: 'PASS_SKIPPED', reason: 'time budget used up' });
        continue;
      }
      if (signal?.aborted) {
        if (st.phase === 'repair' && st.best?.gate.ok) {
          dispatch({ type: 'PASS_SKIPPED', reason: 'cancelled' });
          continue;
        }
        throw new Error('Request was canceled.');
      }
      const timeoutMs = Math.max(1000, Math.min(callTimeoutMs, Math.max(1000, remainingMs)));
      const user = st.phase === 'formalize'
        ? formalizeUser(spec)
        : repairUser(spec, st.previousWire, formatDiagnostics(st.previousGate!.diagnostics.slice(0, MAX_DIAGNOSTICS_IN_PROMPT)));
      let reply;
      try {
        reply = await callModel({ system: FORMALIZE_SYSTEM, user, schema: WIRE_SCHEMA, maxTokens: 20000, timeoutMs, signal });
      } catch (err) {
        const message = err && typeof err === 'object' && 'message' in err ? err.message : undefined;
        if (st.phase === 'repair' && st.best?.gate.ok && !signal?.aborted) {
          dispatch({ type: 'PASS_SKIPPED', reason: `repair call failed: ${message || 'upstream error'}`, callAttempted: true });
          continue;
        }
        throw err;
      }
      const ir = normalizeIR(reply.json);
      const gate = runGate(ir, { sourceText: spec });
      dispatch({ type: 'PASS_RESULT', wire: reply.json, ir, gate, reply });
      continue;
    }

    if (st.phase === 'abstain') {
      // Whatever is still unaccounted for becomes an explicit abstention.
      let { ir, added, omitted } = abstainOnUnaccounted(st.best!.ir, { sourceText: spec });
      let finalGate = added.length ? runGate(ir, { sourceText: spec }) : st.best!.gate;
      let roundTripCheck: RoundTripCheck = { ran: false, discrepanciesFound: 0, repaired: false, unresolved: [] };
      let extraUsage = { input: 0, output: 0 };
      let extraCalls = 0;
      let roundTripReply: { model?: string | null; ms?: number | null; fallback?: boolean } | null = null;
      if (roundTrip && finalGate.ok && !signal?.aborted) {
        const rt = await runRoundTripCheck({
          spec,
          ir: ir as IR,
          gate: finalGate,
          baselineOmitted: omitted,
          previousWire: st.best!.wire ?? ir,
          callModel,
          budgetRemaining: () => budgetMs - (now() - started),
          callTimeoutMs,
          signal,
        });
        roundTripCheck = rt.check;
        extraUsage = rt.usage;
        extraCalls = rt.calls;
        if (rt.adopted) {
          ir = rt.adopted.ir;
          finalGate = rt.adopted.gate;
          added = rt.adopted.added;
          omitted = rt.adopted.omitted;
          roundTripReply = rt.adopted.reply;
        }
      }
      const canProbe = checkFaithfulness && ir.assumptions.length < maxTotalAssumptions && !signal?.aborted;
      dispatch({ type: 'ABSTAIN_RESULT', ir: ir as IR, finalGate, added, omitted, canProbe, roundTripCheck, extraUsage, extraCalls, roundTripReply });
      continue;
    }

    if (st.phase === 'faithfulness_probe') {
      const remainingMs = budgetMs - (now() - started);
      if (remainingMs <= 1000 || signal?.aborted) {
        dispatch({ type: 'PROBE_SKIPPED' });
        continue;
      }
      const guardProbe = findSensitiveGuards(st.ir!, { baseline: st.finalGate!.result ?? undefined, skipValidation: true });
      const foldProbe = findAtomicFolds(st.ir!, { baseline: st.finalGate!.result ?? undefined, skipValidation: true });
      const guardFindings = guardProbe.ok ? guardProbe.findings : [];
      const foldFindings = foldProbe.ok ? foldProbe.findings : [];
      const candidates = groupSensitiveGuardCandidates(guardFindings, { foldFindings });
      // Findings the audit never got to see: candidates beyond the review cap, and guarantees
      // a probe could neither break nor re-prove. They count as unresolved, not as reviewed.
      const everyCandidate = groupSensitiveGuardCandidates(guardFindings, { foldFindings, maxCandidates: Infinity });
      const beyondAudit = [
        ...everyCandidate.slice(candidates.length).map((c) => ({
          candidateId: null, kind: c.kind, actionId: c.actionId, guard: c.droppedConjunct ?? null, reason: 'not_reviewed',
        })),
        ...[...new Set([...(guardProbe.inconclusive ?? []), ...(foldProbe.inconclusive ?? [])])].map((invariantId) => ({
          candidateId: null, kind: 'probe', actionId: null, guard: null, invariantId, reason: 'probe_inconclusive',
        })),
      ];
      dispatch({
        type: 'PROBE_RESULT',
        candidates,
        guardCandidates: candidates.filter((c) => c.kind === 'guard_drop').length,
        foldCandidates: candidates.filter((c) => c.kind === 'atomic_fold').length,
        beyondAudit,
        probeTruncated: Boolean(guardProbe.truncated || foldProbe.truncated),
      });
      continue;
    }

    if (st.phase === 'faithfulness_audit') {
      const remainingMs = budgetMs - (now() - started);
      const timeoutMs = Math.max(1000, Math.min(callTimeoutMs, Math.max(1000, remainingMs)));
      try {
        const auditReply = await callModel({
          system: GUARD_FAITHFULNESS_SYSTEM,
          user: guardFaithfulnessUser(spec, st.ir!, st.probeContext!.candidates),
          schema: GUARD_FAITHFULNESS_SCHEMA,
          maxTokens: 4000,
          timeoutMs,
          signal,
        });
        const res = applyGuardFaithfulnessJudgements(st.ir!, st.probeContext!.candidates, ((auditReply.json as { judgements?: unknown } | null)?.judgements), { sourceText: spec, spec });
        dispatch({ type: 'AUDIT_RESULT', res, reply: auditReply });
      } catch (err) {
        const message = err && typeof err === 'object' && 'message' in err ? err.message : undefined;
        if (signal?.aborted) throw err;
        dispatch({
          type: 'AUDIT_FAILED',
          reason: String(message || 'faithfulness check failed'),
          logReason: String(message || 'upstream error'),
        });
      }
      continue;
    }

    if (st.phase === 'spec_teeth') {
      // Deterministic spec mutation sanity check ("do proven invariants have teeth?").
      const teethRun = checkSpecTeeth(st.ir!, { baseline: st.finalGate!.result ?? undefined, skipValidation: true });
      const specTeeth = teethRun.ok
        ? {
            checked: teethRun.checked,
            truncated: teethRun.truncated,
            withTeeth: teethRun.withTeeth,
            survivedMutations: teethRun.survivedMutations,
            inconclusive: teethRun.inconclusive,
            ms: teethRun.ms,
          }
        : { checked: 0, truncated: false, withTeeth: [], survivedMutations: [], inconclusive: [], ms: 0 };

      const diagnostics = st.finalGate!.diagnostics.map(slim);
      const alreadyFlaggedInv = new Set(
        diagnostics
          .filter((d) => d.code === 'trivial_invariant' || d.code === 'vacuous_invariant')
          .map((d) => d.path),
      );
      for (const invId of specTeeth.survivedMutations) {
        const p = `invariant:${invId}`;
        if (alreadyFlaggedInv.has(p)) continue;
        diagnostics.push({
          code: 'survived_mutations',
          path: p,
          message: `Invariant "${invId}" survived all guard-relaxation and effect-perturbation mutants; check whether it is tautological or already enforced by variable domains.`,
          blocking: false,
        });
      }
      const ir = { ...st.ir!, id: `custom_${st.ir!.id}`.slice(0, 48), domain: st.ir!.domain || 'custom' };
      dispatch({ type: 'TEETH_RESULT', specTeeth, diagnostics, ir });
    }
  }

  const outcome = buildFormalizeOutcome(st, now() - started);
  if (outcome.ok && includeDiagram && !outcome.ir.diagram && !signal?.aborted) {
    const remainingMs = budgetMs - (now() - started);
    if (remainingMs > 1000) {
      const timeoutMs = Math.max(1000, Math.min(callTimeoutMs, remainingMs));
      try {
        outcome.totalCalls += 1;
        const diagramReply = await callModel({
          system: DIAGRAM_SYSTEM,
          user: diagramUser(outcome.ir),
          schema: DIAGRAM_SCHEMA,
          maxTokens: 2048,
          timeoutMs,
          signal,
        });
        if (diagramReply.usage) {
          outcome.usage = {
            input: outcome.usage.input + (diagramReply.usage.input ?? 0),
            output: outcome.usage.output + (diagramReply.usage.output ?? 0),
          };
        }
        const withDiagram = normalizeIR({ ...outcome.ir, diagram: diagramReply.json });
        if (withDiagram.diagram && validateIR(withDiagram).ok) {
          outcome.ir = withDiagram as IR;
        }
      } catch (err) {
        if (signal?.aborted) throw err;
      }
      outcome.ms = now() - started;
    }
  }
  return outcome;
}
