// Pure state machine for the closed-loop formalization CEGIS pipeline.
import { defineMachine } from '../../shared/fsm.ts';
import type { IR, GateResult, Provenance, FaithfulnessAudit, RoundTripCheck } from '../../shared/types.ts';
import type { Candidate, applyGuardFaithfulnessJudgements } from './formalize.ts';

type Normalized = ReturnType<typeof import('../../shared/ir.ts').normalizeIR>;
type Diagnostic = GateResult['diagnostics'][number];
type Usage = { input: number; output: number };
type Reply = { model?: string; usage?: Usage; ms?: number; fallback?: boolean };
type Pass = {
  pass: number; kind: string; unresolved?: number; candidates?: number; converted?: number;
  reason?: string; ok?: boolean; clean?: boolean; blocking?: number; diagnostics?: Diagnostic[];
  ms?: number | null; fallback?: boolean;
};
type Best = { ir: Normalized; gate: GateResult; pass: number; wire?: unknown };
type Probe = { candidates: Candidate[]; guardCandidates: number; foldCandidates: number; beyondAudit: FaithfulnessAudit['unresolved']; probeTruncated: boolean };
type Teeth = NonNullable<Provenance['specTeeth']>;
type Phase = 'formalize' | 'repair' | 'abstain' | 'faithfulness_probe' | 'faithfulness_audit' | 'round_trip' | 'spec_teeth' | 'succeeded' | 'failed';
type PipelineState = {
  phase: Phase; pass: number; maxRepairs: number; checkFaithfulness: boolean; checkRoundTrip: boolean;
  usage: Usage; totalCalls: number; model: string | null; repairLog: Pass[]; best: Best | null;
  previousWire: unknown; previousGate: GateResult | null; ir: IR | null; finalGate: GateResult | null;
  abstained: string[]; omittedSentences: string[]; probeContext: Probe | null;
  faithfulnessProbe: FaithfulnessAudit; roundTripCheck: RoundTripCheck;
  specTeeth: Teeth | null; diagnostics: Diagnostic[]; failure: { error: string; message: string } | null;
};
type PassResult = { type: 'PASS_RESULT'; wire: unknown; ir: Normalized; gate: GateResult; reply: Reply };
type RoundTripAdopted = { ir: IR; gate: GateResult; added: string[]; omitted: string[]; reply: { model?: string | null; ms?: number | null; fallback?: boolean } | null };

export type PipelineEvent = PassResult
  | { type: 'PASS_SKIPPED'; reason: string; callAttempted?: boolean }
  | { type: 'ABSTAIN_RESULT'; ir: IR; finalGate: GateResult; added?: string[]; omitted?: string[]; canProbe?: boolean }
  | { type: 'PROBE_SKIPPED' }
  | ({ type: 'PROBE_RESULT' } & Partial<Probe>)
  | { type: 'AUDIT_RESULT'; res: ReturnType<typeof applyGuardFaithfulnessJudgements>; reply: Reply }
  | { type: 'AUDIT_FAILED'; reason: string; logReason?: string; callAttempted?: boolean }
  | { type: 'ROUNDTRIP_SKIPPED' }
  | { type: 'ROUNDTRIP_RESULT'; roundTripCheck: RoundTripCheck; extraUsage?: Usage; extraCalls?: number; adopted?: RoundTripAdopted | null }
  | { type: 'TEETH_RESULT'; specTeeth: Teeth; diagnostics: Diagnostic[]; ir: IR };

export const slimDiagnostic = (d: Diagnostic) => ({ code: d.code, path: d.path, message: d.message, blocking: d.blocking });
const blockingCount = (g: Pick<GateResult, 'diagnostics'>) => g.diagnostics.filter((d) => d.blocking).length;
export const isBetterGate = (a: Pick<GateResult, 'diagnostics'>, b: Pick<GateResult, 'diagnostics'>) =>
  blockingCount(a) !== blockingCount(b) ? blockingCount(a) < blockingCount(b) : a.diagnostics.length < b.diagnostics.length;
const addUsage = (prev: Usage, delta?: Usage) => ({ input: prev.input + (delta?.input ?? 0), output: prev.output + (delta?.output ?? 0) });
const executedPasses = (log: Pass[]) => log.filter((p) => p.kind !== 'skipped').length;
const afterFaithfulness = (s: PipelineState): Phase => (s.checkRoundTrip ? 'round_trip' : 'spec_teeth');
const makeProbe = (patch: Partial<FaithfulnessAudit> = {}): FaithfulnessAudit => ({
  ran: false, candidates: 0, guardCandidates: 0, foldCandidates: 0,
  converted: [], rejected: [], statedDefaults: [], unverifiedQuotes: [],
  truncated: false, unresolved: [], unresolvedCount: 0, ...patch,
});
const gateLog = (pass: number, kind: string, gate: GateResult, reply?: { ms?: number | null; fallback?: boolean } | null, extra: Partial<Pass> = {}): Pass => ({
  pass, kind, ok: gate.ok, clean: gate.clean, blocking: blockingCount(gate),
  diagnostics: gate.diagnostics.map(slimDiagnostic), ms: reply?.ms ?? null, fallback: Boolean(reply?.fallback), ...extra,
});

function gateFailed(state: PipelineState, repairLog: Pass[], best: Best | null, usage: Usage, model: string | null, totalCalls = state.totalCalls): PipelineState {
  const passes = executedPasses(repairLog);
  return {
    ...state, phase: 'failed', usage, totalCalls, model, repairLog, best, diagnostics: (best?.gate.diagnostics ?? []).map(slimDiagnostic),
    failure: { error: 'formalization_failed', message: `Claude's formalization still fails validation after ${Math.max(0, passes - 1)} repair pass${passes === 2 ? '' : 'es'}. Nothing was loaded.` },
  };
}

function handlePassResult(state: PipelineState, { wire, ir, gate, reply }: PassResult): PipelineState {
  const usage = addUsage(state.usage, reply?.usage), totalCalls = state.totalCalls + 1, model = reply?.model ?? state.model;
  const repairLog = [...state.repairLog, gateLog(state.pass, state.pass === 0 ? 'formalize' : 'repair', gate, reply)];
  const best = !state.best || isBetterGate(gate, state.best.gate) ? { ir, gate, pass: state.pass, wire } : state.best;
  if (!gate.clean && state.pass < state.maxRepairs) {
    return { ...state, phase: 'repair', pass: state.pass + 1, usage, totalCalls, model, repairLog, best, previousWire: wire, previousGate: gate };
  }
  return !gate.clean && !best?.gate.ok
    ? gateFailed(state, repairLog, best, usage, model, totalCalls)
    : { ...state, phase: 'abstain', usage, totalCalls, model, repairLog, best, previousWire: wire, previousGate: gate };
}

export const formalizeMachine = defineMachine<PipelineState, PipelineEvent, { maxRepairs?: number; checkFaithfulness?: boolean; checkRoundTrip?: boolean } | undefined>({
  id: 'formalizePipeline', stateKey: 'phase',
  states: ['formalize', 'repair', 'abstain', 'faithfulness_probe', 'faithfulness_audit', 'round_trip', 'spec_teeth', 'succeeded', 'failed'],
  events: ['PASS_RESULT', 'PASS_SKIPPED', 'ABSTAIN_RESULT', 'PROBE_SKIPPED', 'PROBE_RESULT', 'AUDIT_RESULT', 'AUDIT_FAILED', 'ROUNDTRIP_SKIPPED', 'ROUNDTRIP_RESULT', 'TEETH_RESULT'],
  initial: ({ maxRepairs = 2, checkFaithfulness = true, checkRoundTrip = false } = {}) => ({
    phase: 'formalize', pass: 0, maxRepairs, checkFaithfulness, checkRoundTrip,
    usage: { input: 0, output: 0 }, totalCalls: 0, model: null, repairLog: [], best: null,
    previousWire: null, previousGate: null, ir: null, finalGate: null, abstained: [], omittedSentences: [], probeContext: null,
    faithfulnessProbe: makeProbe(), roundTripCheck: { ran: false, discrepanciesFound: 0, repaired: false, unresolved: [] },
    specTeeth: null, diagnostics: [], failure: null,
  }),
  transitions: {
    formalize: { PASS_RESULT: handlePassResult },
    repair: {
      PASS_RESULT: handlePassResult,
      PASS_SKIPPED: (s, { reason, callAttempted = false }) => {
        const repairLog = [...s.repairLog, { pass: s.pass, kind: 'skipped', reason }], totalCalls = s.totalCalls + (callAttempted ? 1 : 0);
        return s.best?.gate.ok ? { ...s, phase: 'abstain', totalCalls, repairLog } : gateFailed(s, repairLog, s.best, s.usage, s.model, totalCalls);
      },
    },
    abstain: {
      ABSTAIN_RESULT: (s, { ir, finalGate, added = [], omitted = [], canProbe = false }) => (finalGate.ok
        ? { ...s, phase: canProbe ? 'faithfulness_probe' : afterFaithfulness(s), ir, finalGate, abstained: added, omittedSentences: omitted }
        : {
            ...s, phase: 'failed', ir, finalGate, abstained: added, omittedSentences: omitted, diagnostics: finalGate.diagnostics.map(slimDiagnostic),
            failure: { error: 'formalization_failed', message: "Claude's formalization failed final validation after abstention accounting. Nothing was loaded." },
          }),
    },
    faithfulness_probe: {
      PROBE_SKIPPED: (s) => ({ ...s, phase: afterFaithfulness(s) }),
      PROBE_RESULT: (s, { candidates = [], guardCandidates = 0, foldCandidates = 0, beyondAudit = [], probeTruncated = false }) => {
        const faithfulnessProbe = { ...s.faithfulnessProbe, truncated: probeTruncated, unresolved: beyondAudit, unresolvedCount: beyondAudit.length };
        return candidates.length
          ? { ...s, phase: 'faithfulness_audit', faithfulnessProbe, probeContext: { candidates, guardCandidates, foldCandidates, beyondAudit, probeTruncated } }
          : { ...s, phase: afterFaithfulness(s), faithfulnessProbe, probeContext: null };
      },
    },
    faithfulness_audit: {
      AUDIT_RESULT: (s, { res, reply }) => {
        const { candidates, guardCandidates, foldCandidates, beyondAudit, probeTruncated } = s.probeContext!;
        const updated = res.applied.length > 0 && res.gate?.ok;
        const ir = updated ? res.ir : s.ir, finalGate = updated ? res.gate! : s.finalGate!, unresolved = [...res.unresolved, ...beyondAudit];
        return {
          ...s, phase: afterFaithfulness(s), usage: addUsage(s.usage, reply?.usage), totalCalls: s.totalCalls + 1, model: reply?.model ?? s.model, ir, finalGate, probeContext: null,
          faithfulnessProbe: makeProbe({
            ran: true, candidates: candidates.length, guardCandidates, foldCandidates, converted: res.applied, rejected: res.rejected,
            statedDefaults: res.statedDefaults, unverifiedQuotes: res.unverifiedQuotes, truncated: probeTruncated,
            unresolved, unresolvedCount: unresolved.length, ms: reply?.ms ?? null,
          }),
          repairLog: [...s.repairLog, gateLog(s.repairLog.length, 'faithfulness', finalGate, reply, { candidates: candidates.length, converted: res.applied.length, unresolved: unresolved.length })],
        };
      },
      AUDIT_FAILED: (s, { reason, logReason = reason, callAttempted = true }) => {
        const { candidates, guardCandidates, foldCandidates, beyondAudit, probeTruncated } = s.probeContext!;
        const unresolved = [...candidates.map((c) => ({ candidateId: c.candidateId, kind: c.kind, actionId: c.actionId, guard: c.droppedConjunct ?? null, reason: 'audit_failed' })), ...beyondAudit];
        return {
          ...s, phase: afterFaithfulness(s), totalCalls: s.totalCalls + (callAttempted ? 1 : 0), probeContext: null,
          faithfulnessProbe: makeProbe({ candidates: candidates.length, guardCandidates, foldCandidates, truncated: probeTruncated, unresolved, unresolvedCount: unresolved.length, skipped: reason }),
          repairLog: [...s.repairLog, { pass: s.repairLog.length, kind: 'skipped', reason: `faithfulness check failed: ${logReason}` }],
        };
      },
    },
    round_trip: {
      ROUNDTRIP_SKIPPED: (s) => ({ ...s, phase: 'spec_teeth' }),
      ROUNDTRIP_RESULT: (s, { roundTripCheck, extraUsage, extraCalls = 0, adopted = null }) => {
        const usage = addUsage(s.usage, extraUsage), totalCalls = s.totalCalls + extraCalls;
        if (!adopted?.gate.ok) return { ...s, phase: 'spec_teeth', usage, totalCalls, roundTripCheck };
        const pass = s.repairLog.length;
        return {
          ...s, phase: 'spec_teeth', usage, totalCalls, model: adopted.reply?.model || s.model,
          best: s.best ? { ...s.best, ir: adopted.ir, gate: adopted.gate, pass } : s.best,
          repairLog: [...s.repairLog, gateLog(pass, 'roundtrip_repair', adopted.gate, adopted.reply)],
          ir: adopted.ir, finalGate: adopted.gate, abstained: adopted.added, omittedSentences: adopted.omitted, roundTripCheck,
        };
      },
    },
    spec_teeth: { TEETH_RESULT: (s, { specTeeth, diagnostics, ir }) => ({ ...s, phase: 'succeeded', specTeeth, diagnostics, ir }) },
  },
});

export function buildFormalizeOutcome(state: PipelineState, ms: number) {
  const passes = executedPasses(state.repairLog), { repairLog, diagnostics, totalCalls, model, usage } = state;
  if (state.phase === 'failed') {
    return { ok: false as const, error: state.failure!.error, message: state.failure!.message, repairLog, diagnostics, passes, totalCalls, model, usage, ms };
  }
  return {
    ok: true as const, ir: state.ir!, repairLog, acceptedPass: state.best!.pass, diagnostics,
    abstained: state.abstained, omittedSentences: state.omittedSentences, unsupportedClauses: state.ir!.unsupportedClauses,
    faithfulnessProbe: state.faithfulnessProbe, roundTripCheck: state.roundTripCheck, specTeeth: state.specTeeth!, passes, totalCalls, model, usage, ms,
  };
}
