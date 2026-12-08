import { formalizeMachine, type PipelineEvent, slimDiagnostic as slim, buildFormalizeOutcome } from './formalize-machine.ts';
import { callClaude, isLive } from './claude.ts';
import { type ModelCall, runRoundTripCheck } from './roundtrip.ts';
import { LIMITS, MAX_BRANCH_ASSUMPTIONS, formatDiagnostics, WIRE_SCHEMA, normalizeIR, DIAGRAM_SCHEMA, validateIR } from '../../shared/ir.ts';
import {
  formalizeUser, repairUser, FORMALIZE_SYSTEM, GUARD_FAITHFULNESS_SYSTEM, guardFaithfulnessUser,
  GUARD_FAITHFULNESS_SCHEMA, DIAGRAM_SYSTEM, diagramUser,
} from './prompts.ts';
import { runGate, abstainOnUnaccounted } from '../../shared/gate.ts';
import type { IR } from '../../shared/types.ts';
import { findSensitiveGuards, findAtomicFolds, checkSpecTeeth } from '../../shared/solver.ts';
import { groupSensitiveGuardCandidates, applyGuardFaithfulnessJudgements } from './faithfulness.ts';

export { verifySupportingQuote, type Candidate, groupSensitiveGuardCandidates, applyGuardFaithfulnessJudgements } from './faithfulness.ts';
export { formalizeMachine };
export const MAX_SPEC_CHARS = 6000, MAX_REPAIR_PASSES = 2;
const MAX_DIAGNOSTICS_IN_PROMPT = 24;
const errMsg = (err: unknown, fallback: string) => String((err && typeof err === 'object' && 'message' in err && err.message) || fallback);

export type FormalizeOutcome = ReturnType<typeof buildFormalizeOutcome>;
export type FormalizeProgressEvent =
  | { type: 'phase'; phase: string; pass: number; blocking: number; ms: number; detail?: string }
  | ({ type: 'ir_ready' } & Extract<FormalizeOutcome, { ok: true }>)
  | { type: 'diagram'; diagram: NonNullable<IR['diagram']>; usage?: { input: number; output: number }; ms: number }
  | ({ type: 'done' } & FormalizeOutcome);

export async function formalizePipeline({
  spec, callModel, maxRepairs = MAX_REPAIR_PASSES, checkFaithfulness = true,
  roundTrip = callModel === callClaude && isLive(), includeDiagram = true,
  budgetMs = 270_000, callTimeoutMs = 150_000, signal = null, now = Date.now, onProgress,
}: {
  spec: string; callModel: ModelCall; maxRepairs?: number; checkFaithfulness?: boolean;
  roundTrip?: boolean; includeDiagram?: boolean; budgetMs?: number; callTimeoutMs?: number;
  signal?: AbortSignal | null; now?: () => number; onProgress?: (event: FormalizeProgressEvent) => void;
}) {
  const started = now(), remMs = () => budgetMs - (now() - started);
  const stepTimeout = () => Math.max(1000, Math.min(callTimeoutMs, Math.max(1000, remMs())));
  const maxAssumptions = Math.min(LIMITS.assumptions, MAX_BRANCH_ASSUMPTIONS);
  let st = formalizeMachine.initial({ maxRepairs, checkFaithfulness, checkRoundTrip: roundTrip });
  const emitPhase = () => {
    if (!onProgress || st.phase === 'succeeded' || st.phase === 'failed') return;
    const gate = st.previousGate ?? st.finalGate;
    const blocking = gate ? gate.diagnostics.filter((d) => d.blocking).length : 0;
    const detail = st.phase === 'repair' && gate
      ? (blocking ? `${blocking} blocking issue${blocking === 1 ? '' : 's'}` : gate.diagnostics.length ? `${gate.diagnostics.length} warning${gate.diagnostics.length === 1 ? '' : 's'}` : undefined)
      : st.phase === 'faithfulness_audit' && st.probeContext?.candidates.length
        ? `${st.probeContext.candidates.length} candidate${st.probeContext.candidates.length === 1 ? '' : 's'}`
        : undefined;
    onProgress({ type: 'phase', phase: st.phase, pass: st.pass, blocking, ms: now() - started, ...(detail ? { detail } : {}) });
  };
  emitPhase();
  const dispatch = (event: PipelineEvent) => {
    st = formalizeMachine.transition(st, event);
    emitPhase();
  };

  while (st.phase !== 'succeeded' && st.phase !== 'failed') {
    if (st.phase === 'formalize' || st.phase === 'repair') {
      if (st.phase === 'repair' && remMs() <= 0) {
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
      const user = st.phase === 'formalize'
        ? formalizeUser(spec)
        : repairUser(spec, st.previousWire, formatDiagnostics(st.previousGate!.diagnostics.slice(0, MAX_DIAGNOSTICS_IN_PROMPT)));
      let reply;
      try {
        reply = await callModel({ system: FORMALIZE_SYSTEM, user, schema: WIRE_SCHEMA, maxTokens: 20000, timeoutMs: stepTimeout(), signal });
      } catch (err) {
        if (st.phase === 'repair' && st.best?.gate.ok && !signal?.aborted) {
          dispatch({ type: 'PASS_SKIPPED', reason: `repair call failed: ${errMsg(err, 'upstream error')}`, callAttempted: true });
          continue;
        }
        throw err;
      }
      const ir = normalizeIR(reply.json);
      dispatch({ type: 'PASS_RESULT', wire: reply.json, ir, gate: runGate(ir, { sourceText: spec }), reply });
    } else if (st.phase === 'abstain') {
      const { ir, added, omitted } = abstainOnUnaccounted(st.best!.ir, { sourceText: spec });
      const finalGate = added.length ? runGate(ir, { sourceText: spec }) : st.best!.gate;
      dispatch({ type: 'ABSTAIN_RESULT', ir: ir as IR, finalGate, added, omitted, canProbe: checkFaithfulness && ir.assumptions.length < maxAssumptions && !signal?.aborted });
    } else if (st.phase === 'faithfulness_probe') {
      if (remMs() <= 1000 || signal?.aborted) {
        dispatch({ type: 'PROBE_SKIPPED' });
        continue;
      }
      const opts = { baseline: st.finalGate!.result ?? undefined, skipValidation: true };
      const g = findSensitiveGuards(st.ir!, opts), f = findAtomicFolds(st.ir!, opts);
      const gf = g.ok ? g.findings : [], ff = f.ok ? f.findings : [];
      const candidates = groupSensitiveGuardCandidates(gf, { foldFindings: ff });
      const every = groupSensitiveGuardCandidates(gf, { foldFindings: ff, maxCandidates: Infinity });
      const beyondAudit = [
        ...every.slice(candidates.length).map((c) => ({ candidateId: null, kind: c.kind, actionId: c.actionId, guard: c.droppedConjunct ?? null, reason: 'not_reviewed' })),
        ...[...new Set([...(g.inconclusive ?? []), ...(f.inconclusive ?? [])])].map((invariantId) => ({
          candidateId: null, kind: 'probe', actionId: null, guard: null, invariantId, reason: 'probe_inconclusive',
        })),
      ];
      dispatch({
        type: 'PROBE_RESULT', candidates, guardCandidates: candidates.filter((c) => c.kind === 'guard_drop').length,
        foldCandidates: candidates.filter((c) => c.kind === 'atomic_fold').length, beyondAudit, probeTruncated: Boolean(g.truncated || f.truncated),
      });
    } else if (st.phase === 'faithfulness_audit') {
      try {
        const reply = await callModel({
          system: GUARD_FAITHFULNESS_SYSTEM, user: guardFaithfulnessUser(spec, st.ir!, st.probeContext!.candidates),
          schema: GUARD_FAITHFULNESS_SCHEMA, maxTokens: 4000, timeoutMs: stepTimeout(), signal,
        });
        const res = applyGuardFaithfulnessJudgements(st.ir!, st.probeContext!.candidates, (reply.json as { judgements?: unknown } | null)?.judgements, { sourceText: spec, spec });
        dispatch({ type: 'AUDIT_RESULT', res, reply });
      } catch (err) {
        if (signal?.aborted) throw err;
        dispatch({ type: 'AUDIT_FAILED', reason: errMsg(err, 'faithfulness check failed'), logReason: errMsg(err, 'upstream error') });
      }
    } else if (st.phase === 'round_trip') {
      if (signal?.aborted || !st.finalGate?.ok) {
        dispatch({ type: 'ROUNDTRIP_SKIPPED' });
        continue;
      }
      const rt = await runRoundTripCheck({
        spec, ir: st.ir!, gate: st.finalGate, baselineOmitted: st.omittedSentences,
        previousWire: st.faithfulnessProbe.converted.length > 0 ? st.ir! : (st.best!.wire ?? st.ir!),
        callModel, budgetRemaining: remMs, callTimeoutMs, signal,
      });
      dispatch({ type: 'ROUNDTRIP_RESULT', roundTripCheck: rt.check, extraUsage: rt.usage, extraCalls: rt.calls, adopted: rt.adopted });
    } else if (st.phase === 'spec_teeth') {
      const t = checkSpecTeeth(st.ir!, { baseline: st.finalGate!.result ?? undefined, skipValidation: true });
      const specTeeth = t.ok
        ? { checked: t.checked, truncated: t.truncated, withTeeth: t.withTeeth, survivedMutations: t.survivedMutations, inconclusive: t.inconclusive, ms: t.ms }
        : { checked: 0, truncated: false, withTeeth: [], survivedMutations: [], inconclusive: [], ms: 0 };
      const diagnostics = st.finalGate!.diagnostics.map(slim);
      const flagged = new Set(diagnostics.filter((d) => d.code === 'trivial_invariant' || d.code === 'vacuous_invariant').map((d) => d.path));
      for (const invId of specTeeth.survivedMutations) {
        const p = `invariant:${invId}`;
        if (!flagged.has(p)) {
          diagnostics.push({
            code: 'survived_mutations', path: p, blocking: false,
            message: `Invariant "${invId}" survived all guard-relaxation and effect-perturbation mutants; check whether it is tautological or already enforced by variable domains.`,
          });
        }
      }
      dispatch({ type: 'TEETH_RESULT', specTeeth, diagnostics, ir: { ...st.ir!, id: `custom_${st.ir!.id}`.slice(0, 48), domain: st.ir!.domain || 'custom' } });
    }
  }

  const outcome = buildFormalizeOutcome(st, now() - started);
  if (outcome.ok) {
    onProgress?.({ type: 'ir_ready', ...outcome, ir: { ...outcome.ir }, usage: { ...outcome.usage } });
  }
  if (outcome.ok && includeDiagram && !outcome.ir.diagram && !signal?.aborted && remMs() > 1000) {
    try {
      outcome.totalCalls += 1;
      const diagramReply = await callModel({ system: DIAGRAM_SYSTEM, user: diagramUser(outcome.ir), schema: DIAGRAM_SCHEMA, maxTokens: 2048, timeoutMs: stepTimeout(), signal });
      if (diagramReply.usage) {
        outcome.usage = { input: outcome.usage.input + (diagramReply.usage.input ?? 0), output: outcome.usage.output + (diagramReply.usage.output ?? 0) };
      }
      const withDiagram = normalizeIR({ ...outcome.ir, diagram: diagramReply.json });
      if (withDiagram.diagram && validateIR(withDiagram).ok) {
        outcome.ir = withDiagram as IR;
        outcome.ms = now() - started;
        onProgress?.({ type: 'diagram', diagram: outcome.ir.diagram!, ...(diagramReply.usage ? { usage: diagramReply.usage } : {}), ms: outcome.ms });
      }
    } catch (err) {
      if (signal?.aborted) throw err;
    }
    outcome.ms = now() - started;
  }
  onProgress?.({ type: 'done', ...outcome });
  return outcome;
}
