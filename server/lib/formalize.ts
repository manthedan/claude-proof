import { formalizeMachine, type PipelineEvent, slimDiagnostic as slim, buildFormalizeOutcome } from './formalize-machine.ts';
import { callClaude, isLive } from './claude.ts';
import { type ModelCall, runRoundTripCheck } from './roundtrip.ts';
import {
  LIMITS, MAX_BRANCH_ASSUMPTIONS, formatDiagnostics, WIRE_SCHEMA, normalizeIR, DIAGRAM_SCHEMA,
  validateIR,
} from '../../shared/ir.ts';
import {
  formalizeUser, repairUser, FORMALIZE_SYSTEM, GUARD_FAITHFULNESS_SYSTEM, guardFaithfulnessUser,
  GUARD_FAITHFULNESS_SCHEMA, DIAGRAM_SYSTEM, diagramUser,
} from './prompts.ts';
import { runGate, abstainOnUnaccounted } from '../../shared/gate.ts';
import type { RoundTripCheck, IR } from '../../shared/types.ts';
import { findSensitiveGuards, findAtomicFolds, checkSpecTeeth } from '../../shared/solver.ts';
import { groupSensitiveGuardCandidates, applyGuardFaithfulnessJudgements } from './faithfulness.ts';
export { verifySupportingQuote, type Candidate, groupSensitiveGuardCandidates, applyGuardFaithfulnessJudgements } from './faithfulness.ts';

export { formalizeMachine };
export const MAX_SPEC_CHARS = 6000;
export const MAX_REPAIR_PASSES = 2;
const MAX_DIAGNOSTICS_IN_PROMPT = 24;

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
