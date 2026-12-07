import type { CheckedModel, Edit, IR, SearchBudget } from '../../shared/types.ts';
import { validateIR } from '../../shared/ir.ts';
import { applyEdits, bundleKey, checkVacuity, findNewDeadActions, proposeFix, verify } from '../../shared/solver.ts';
import { callClaude, type ClaudeReply, type ClaudeRequest } from './claude.ts';
import { PROPOSE_FIX_SCHEMA, PROPOSE_FIX_SYSTEM, proposeFixUser } from './prompts.ts';
// Conversion of model-proposed edits into solver edits and bounded 2-turn CEGIS repair.

export const FIX_BUDGET: SearchBudget = Object.freeze({ maxStates: 20_000, maxTotalStates: 60_000 });
const FIX_WALL_BUDGET_MS = 90_000;

const strField = (v: unknown): string => (
  typeof v === 'string' ? v
    : typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint' ? String(v)
      : ''
);

/** Turn Claude's flat wire edits into solver edits; null when malformed. */
export function toSolverEdit(ir: IR, input: unknown): Edit | null {
  if (!input || typeof input !== 'object') return null;
  const e = input as Record<string, unknown>;
  const target = strField(e.target).trim();
  const english = typeof e.english === 'string' && e.english.trim() ? e.english.trim() : undefined;
  if (e.kind === 'guard') {
    const expr = strField(e.expr);
    if (!ir.actions.some((a) => a.id === target) || !expr.trim()) return null;
    return { kind: 'guard', actionId: target, guardExpr: expr, english };
  }
  if (e.kind === 'effect') {
    const expr = strField(e.expr);
    if (!ir.actions.some((a) => a.id === target) || typeof e.var !== 'string' || !ir.vars.some((v) => v.name === e.var) || !expr.trim()) return null;
    return { kind: 'effect', actionId: target, var: e.var, expr, english };
  }
  if (e.kind === 'param') {
    const p = ir.params.find((x) => x.name === target);
    if (!p) return null;
    const raw = strField(e.value).trim();
    if (p.type === 'bool') return raw === 'true' || raw === 'false' ? { kind: 'param', name: p.name, value: raw === 'true' } : null;
    if (!/^-?\d+$/.test(raw)) return null;
    const value = Number(raw);
    return Number.isSafeInteger(value) && value >= p.min && value <= p.max ? { kind: 'param', name: p.name, value } : null;
  }
  if (e.kind === 'assumption') {
    const value = strField(e.value).trim().toLowerCase();
    if (!ir.assumptions.some((a) => a.id === target) || (value !== 'yes' && value !== 'no')) return null;
    return { kind: 'assumption', id: target, value };
  }
  return null;
}

/** Deterministic solver diagnosis explaining why a rejected candidate failed verification. */
export function diagnoseCandidateRejection(
  ir: IR,
  baseline: CheckedModel,
  edits: Edit[],
  budget: SearchBudget = FIX_BUDGET,
  baseVacPaths?: Set<string>,
): string {
  const candidate = applyEdits(ir, edits);
  const val = validateIR(candidate);
  if (!val.ok) {
    return `invalid edits: ${val.errors.slice(0, 3).map((e) => `${e.path}: ${e.message}`).join('; ')}`;
  }
  const vac = checkVacuity(candidate, { ...budget, probeBudget: 0 });
  const res = vac.result;
  if (!res?.ok) return 'invalid edits: candidate failed verification';

  const reasons: string[] = [];
  if (res.hasEvalErrors) {
    const errs = res.warnings.filter((w) => w.code === 'eval_error').map((w) => w.message).slice(0, 2);
    reasons.push(errs.join('; ') || 'runtime evaluation error');
  }
  for (const v of res.invariants.filter((x) => x.status === 'broken' || x.status === 'ambiguous').slice(0, 3)) {
    const cx = v.counterexample;
    const trace = cx ? cx.steps.slice(1).map((s) => s.actionId).join(' > ') || '(initial state)' : '';
    const world = cx ? Object.entries(cx.assign).map(([k, val]) => `${k}=${val ? 'yes' : 'no'}`).join(', ') : '';
    reasons.push(`${v.id} still ${v.status}${trace ? ` via [${trace}]` : ''}${world ? ` (${world})` : ''}`);
  }
  if (!res.exhaustive || !res.complete || res.verdict === 'bounded' || res.verdict === 'incomplete') {
    const flags = [
      res.depthTruncated && 'depth_truncated',
      res.truncated && 'state_capped',
      res.rangeClipped && 'range_clipped',
      res.assumptionsTruncated && 'assumptions_truncated',
    ].filter(Boolean);
    reasons.push(`verification incomplete (${flags.join(', ') || res.verdict})`);
  }
  const baseDeadAssigns = baseline.branches.filter((b) => b.states <= 1 && b.transitions === 0).map((b) => b.assign);
  const wasDeadBranch = (assign: Record<string, boolean>) => baseDeadAssigns.some((a) => Object.keys(assign).every((k) => a[k] === assign[k]));
  const hasLiveBranch = res.branches.some((b) => b.states > 1 || b.transitions > 0);
  const killedBranch = res.branches.some((b) => b.states <= 1 && b.transitions === 0 && !wasDeadBranch(b.assign));
  if (!hasLiveBranch || killedBranch) reasons.push('kills reachable transitions (dead branch)');

  const vacBaseline = baseVacPaths ?? new Set<string>();
  const newVac = vac.issues.filter((i) => i.code === 'vacuous_invariant' && !vacBaseline.has(i.target)).map((i) => i.target.replace(/^invariant:/, ''));
  if (newVac.length) reasons.push(`newly vacuous invariant(s): ${newVac.join(', ')}`);

  const dead = findNewDeadActions(ir, baseline, res);
  if (dead.length) reasons.push(`introduces newDeadActions: ${dead.join(', ')}`);

  return reasons.length ? reasons.join('; ') : 'did not prove every invariant cleanly';
}

type Repair = Extract<ReturnType<typeof proposeFix>, { found: true }>['fix'];
const publicFix = (f: Repair) => ({ label: f.label, english: f.english, source: f.source, edits: f.edits, changes: f.changes, newDeadActions: f.newDeadActions });
type FixModelCall = (request: ClaudeRequest) => Promise<Pick<ClaudeReply, 'json'> & Partial<Omit<ClaudeReply, 'json'>>>;

/**
 * Counterexample-guided policy repair with up to `maxRounds` turns (default 2).
 * Stops immediately after Round 1 if at least one candidate passes strict verification;
 * otherwise feeds exact deterministic rejection diagnostics into Round 2.
 */
export async function proposeFixWithClaude({
  ir,
  callModel = callClaude,
  budget = FIX_BUDGET,
  maxRounds = 2,
  wallBudgetMs = FIX_WALL_BUDGET_MS,
  solverMaxMs = 4000,
  allowDeadActions = false,
  signal = null,
  now = Date.now,
}: {
  ir: IR; callModel?: FixModelCall; budget?: SearchBudget; maxRounds?: number;
  wallBudgetMs?: number; solverMaxMs?: number; allowDeadActions?: boolean; signal?: AbortSignal | null; now?: () => number;
}) {
  const started = now();
  const deadline = started + wallBudgetMs;
  const baseline = verify(ir, budget);
  if (!baseline.ok) {
    return { found: false as const, reason: 'invalid_ir', proposals: 0, outcomes: [], rejected: [], rounds: 0, totalCalls: 0 };
  }
  if (baseline.verdict === 'proven' && baseline.complete && !baseline.hasEvalErrors) {
    return { found: false as const, reason: 'already_proven', proposals: 0, outcomes: [], rejected: [], rounds: 0, totalCalls: 0 };
  }

  const baseUser = proposeFixUser(ir, baseline);
  const outcomes: { label: string; verified: boolean }[] = [];
  const rejectedMap = new Map<string, { label: string; reason: string }>();
  const addRejected = (label: string, reason: string) => {
    if (!rejectedMap.has(label)) rejectedMap.set(label, { label, reason });
  };
  let verified: Repair[] = [];
  let totalProposals = 0;
  let firstProposalEdits: Edit[] | null = null;
  let model: string | undefined;
  let totalReplyMs = 0;
  let rounds = 0;
  let totalCalls = 0;
  let budgetExpired = false;
  const usage = { input: 0, output: 0 };
  let baseVacPaths: Set<string> | null = null;
  let prevRoundFeedback: { label: string; edits: unknown; reason: string }[] = [];

  for (let round = 1; round <= Math.max(1, maxRounds); round++) {
    const remainingMs = deadline - now();
    if (remainingMs <= 0 || signal?.aborted) {
      if (remainingMs <= 0) budgetExpired = true;
      break;
    }
    if (round > 1 && remainingMs <= 1000) {
      budgetExpired = true;
      break;
    }

    const user = round === 1
      ? baseUser
      : `${baseUser}\n\nPrevious candidate repairs were ALL rejected by the model checker:\n${prevRoundFeedback.map((f, i) => `${i + 1}. "${f.label}"\n   edits: ${JSON.stringify(f.edits)}\n   rejected: ${f.reason}`).join('\n')}\n\nPropose up to three NEW repairs that eliminate every remaining counterexample without introducing newDeadActions, vacuous invariants, truncation/clipping, or evaluation errors.`;

    let reply;
    totalCalls++;
    try {
      reply = await callModel({
        system: PROPOSE_FIX_SYSTEM,
        user,
        schema: PROPOSE_FIX_SCHEMA,
        maxTokens: 12000,
        timeoutMs: Math.max(1, Math.min(150_000, remainingMs)),
        signal,
      });
    } catch (err) {
      if (round > 1 && !signal?.aborted) break;
      throw err;
    }

    rounds = round;
    model = reply.model ?? model;
    totalReplyMs += reply.ms ?? 0;
    if (reply.usage) {
      usage.input += reply.usage.input ?? 0;
      usage.output += reply.usage.output ?? 0;
    }

    const remainingForVerify = deadline - now();
    if (remainingForVerify <= 0 || signal?.aborted) {
      if (remainingForVerify <= 0) budgetExpired = true;
      break;
    }

    const proposals = (reply.json && typeof reply.json === 'object' && 'proposals' in reply.json && Array.isArray(reply.json.proposals) ? reply.json.proposals : []).slice(0, 4);
    totalProposals += proposals.length;

    const bundles: { key: string; label: string; source: string; edits: Edit[]; english: string; rawEdits: unknown }[] = [];
    const byKey = new Map<string, string[]>();
    const labels: string[] = [];
    const roundFeedback: { label: string; edits: unknown; reason: string }[] = [];

    proposals.forEach((p, i: number) => {
      try {
        const rec = p && typeof p === 'object' ? (p as Record<string, unknown>) : null;
        const rawLabel = rec ? strField(rec.label).trim() : '';
        let label = (rawLabel || `Proposal ${i + 1}`).slice(0, 120);
        if (labels.includes(label)) label = `${label} (${i + 1})`;
        labels.push(label);
        const rawEdits = rec && Array.isArray(rec.edits) ? rec.edits as unknown[] : [];
        const edits = rawEdits.map((e) => toSolverEdit(ir, e));
        if (!edits.length || !edits.every((e) => e !== null)) {
          if (round === 1 && i === 0) firstProposalEdits = null;
          const reason = 'It contained an edit that does not apply to this model.';
          addRejected(label, reason);
          roundFeedback.push({ label, edits: rawEdits, reason });
          return;
        }
        if (round === 1 && i === 0) firstProposalEdits = edits;
        const key = bundleKey(edits);
        if (byKey.has(key)) {
          byKey.get(key)!.push(label);
          return;
        }
        byKey.set(key, [label]);
        bundles.push({ label, key, english: rec ? strField(rec.english).slice(0, 600) : '', source: 'claude', edits, rawEdits });
      } catch {
        const fallbackLabel = `Proposal ${i + 1}`;
        const label = labels.includes(fallbackLabel) ? `${fallbackLabel} (${i + 1})` : fallbackLabel;
        labels.push(label);
        if (round === 1 && i === 0) firstProposalEdits = null;
        const reason = 'It contained a malformed proposal payload.';
        addRejected(label, reason);
        roundFeedback.push({ label, edits: [], reason });
      }
    });

    const solverRemaining = deadline - now();
    if (solverRemaining <= 0 || signal?.aborted) {
      if (solverRemaining <= 0) budgetExpired = true;
      break;
    }
    const solverBudgetMs = Math.min(solverMaxMs, solverRemaining);
    // Strip preset hints so only Claude's proposals are judged here.
    const out = proposeFix({ ...ir, suggestedFixes: [] }, budget, { bundles, search: false, maxMs: solverBudgetMs, allowDeadActions });
    verified = out.found ? [out.fix, ...out.alternatives] : [];
    const verifiedKeys = new Set(verified.map((f) => bundleKey(f.edits)));
    const verifiedLabels = new Set<string>();
    const needDiagnostics = verified.length === 0 && round < maxRounds && (deadline - now()) > 1000;
    if (needDiagnostics && baseVacPaths === null) {
      baseVacPaths = new Set(checkVacuity(ir, { ...budget, probeBudget: 0 }).issues.filter((x) => x.code === 'vacuous_invariant').map((x) => x.target));
    }

    for (const b of bundles) {
      const groupLabels = byKey.get(b.key) ?? [b.label];
      if (verifiedKeys.has(b.key)) {
        for (const lbl of groupLabels) verifiedLabels.add(lbl);
      } else {
        const reason = needDiagnostics && (deadline - now()) > 0
          ? diagnoseCandidateRejection(ir, baseline, b.edits, budget, baseVacPaths ?? undefined)
          : 'The model checker still finds a violated, errored, vacuous, or undecided invariant with these edits applied (or the edits do not type-check).';
        for (const lbl of groupLabels) addRejected(lbl, reason);
        roundFeedback.push({ label: b.label, edits: b.rawEdits, reason });
      }
    }

    for (const label of labels) outcomes.push({ label, verified: verifiedLabels.has(label) });
    if (verified.length > 0) break;
    prevRoundFeedback = roundFeedback;
    if (!prevRoundFeedback.length) break;
  }

  return {
    found: verified.length > 0,
    reason: verified.length ? null : budgetExpired ? 'time_budget_exceeded' : 'no_verified_proposal',
    fix: verified[0] ? publicFix(verified[0]) : null,
    alternatives: verified.slice(1).map(publicFix),
    proposals: totalProposals,
    firstProposalEdits,
    outcomes,
    rejected: [...rejectedMap.values()],
    rounds,
    totalCalls,
    model,
    ms: Math.max(totalReplyMs, Math.round(now() - started)),
    usage,
  };
}
