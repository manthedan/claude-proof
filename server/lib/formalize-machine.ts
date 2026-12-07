// Pure state machine for the closed-loop formalization CEGIS pipeline.
//
// Phases:
//   formalize -> repair* -> abstain -> faithfulness_probe -> faithfulness_audit? -> round_trip? -> spec_teeth -> succeeded
//                         \-> failed (when no pass clears the deterministic gate, or abstention re-gate fails)
//
// Every phase transition, repair-pass budget/error recovery rule, best-attempt
// selection, and audit graceful-degradation rule lives here as pure data
// transitions, independently testable without mocking LLM network calls.

import { defineMachine } from '../../shared/fsm.ts';

type Normalized = ReturnType<typeof import('../../shared/ir.ts').normalizeIR>;
import type { IR, GateResult, Provenance, FaithfulnessAudit, RoundTripCheck } from '../../shared/types.ts';
import type { Candidate, applyGuardFaithfulnessJudgements } from './formalize.ts';
type Diagnostic = GateResult['diagnostics'][number];
type Usage = { input: number; output: number };
type Reply = { model?: string; usage?: Usage; ms?: number; fallback?: boolean };
type Pass = { pass: number; kind: string; unresolved?: number; candidates?: number; converted?: number; reason?: string; ok?: boolean; clean?: boolean; blocking?: number; diagnostics?: Diagnostic[]; ms?: number | null; fallback?: boolean };
type Best = { ir: Normalized; gate: GateResult; pass: number; wire?: unknown };
type Probe = { candidates: Candidate[]; guardCandidates: number; foldCandidates: number; beyondAudit: FaithfulnessAudit['unresolved']; probeTruncated: boolean };
type Teeth = NonNullable<Provenance['specTeeth']>;
type Phase = 'formalize' | 'repair' | 'abstain' | 'faithfulness_probe' | 'faithfulness_audit' | 'round_trip' | 'spec_teeth' | 'succeeded' | 'failed';
type Context = { maxRepairs?: number; checkFaithfulness?: boolean; checkRoundTrip?: boolean };
type PipelineState = {
  phase: Phase; pass: number; maxRepairs: number; checkFaithfulness: boolean; checkRoundTrip: boolean;
  usage: Usage; totalCalls: number; model: string | null; repairLog: Pass[]; best: Best | null;
  previousWire: unknown; previousGate: GateResult | null; ir: IR | null; finalGate: GateResult | null;
  abstained: string[]; omittedSentences: string[]; probeContext: Probe | null; faithfulnessProbe: FaithfulnessAudit;
  roundTripCheck: RoundTripCheck;
  specTeeth: Teeth | null; diagnostics: Diagnostic[]; failure: { error: string; message: string } | null;
};
type PassResult = { type: 'PASS_RESULT'; wire: unknown; ir: Normalized; gate: GateResult; reply: Reply };
type RoundTripAdopted = {
  ir: IR;
  gate: GateResult;
  added: string[];
  omitted: string[];
  reply: { model?: string | null; ms?: number | null; fallback?: boolean } | null;
};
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

const gateScore = (gate: Pick<GateResult, 'diagnostics'>) => [gate.diagnostics.filter((d) => d.blocking).length, gate.diagnostics.length];
export const isBetterGate = (a: Pick<GateResult, 'diagnostics'>, b: Pick<GateResult, 'diagnostics'>) => {
  const x = gateScore(a);
  const y = gateScore(b);
  return x[0] !== y[0] ? x[0] < y[0] : x[1] < y[1];
};

const addUsage = (prev: Usage, delta?: Usage) => ({
  input: prev.input + (delta?.input ?? 0),
  output: prev.output + (delta?.output ?? 0),
});

const executedPasses = (repairLog: Pass[]) => repairLog.filter((p) => p.kind !== 'skipped').length;

function emptyProbe(): FaithfulnessAudit {
  return {
    ran: false,
    candidates: 0,
    guardCandidates: 0,
    foldCandidates: 0,
    converted: [],
    rejected: [],
    statedDefaults: [],
    unverifiedQuotes: [],
    truncated: false,
    unresolved: [],
    unresolvedCount: 0,
  };
}

function gateFailedState(state: PipelineState, repairLog: Pass[], best: Best | null, usage: Usage, model: string | null, totalCalls = state.totalCalls): PipelineState {
  const passes = executedPasses(repairLog);
  return {
    ...state,
    phase: 'failed',
    usage,
    totalCalls,
    model,
    repairLog,
    best,
    diagnostics: (best?.gate.diagnostics ?? []).map(slimDiagnostic),
    failure: {
      error: 'formalization_failed',
      message: `Claude's formalization still fails validation after ${Math.max(0, passes - 1)} repair pass${passes === 2 ? '' : 'es'}. Nothing was loaded.`,
    },
  };
}

function handlePassResult(state: PipelineState, { wire, ir, gate, reply }: PassResult): PipelineState {
  const usage = addUsage(state.usage, reply?.usage);
  const totalCalls = state.totalCalls + 1;
  const model = reply?.model ?? state.model;
  const entry = {
    pass: state.pass,
    kind: state.pass === 0 ? 'formalize' : 'repair',
    ok: gate.ok,
    clean: gate.clean,
    blocking: gate.diagnostics.filter((d) => d.blocking).length,
    diagnostics: gate.diagnostics.map(slimDiagnostic),
    ms: reply?.ms ?? null,
    fallback: Boolean(reply?.fallback),
  };
  const repairLog = [...state.repairLog, entry];
  const best = !state.best || isBetterGate(gate, state.best.gate) ? { ir, gate, pass: state.pass, wire } : state.best;

  if (gate.clean) {
    return { ...state, phase: 'abstain', usage, totalCalls, model, repairLog, best, previousWire: wire, previousGate: gate };
  }
  if (state.pass < state.maxRepairs) {
    return {
      ...state,
      phase: 'repair',
      pass: state.pass + 1,
      usage,
      totalCalls,
      model,
      repairLog,
      best,
      previousWire: wire,
      previousGate: gate,
    };
  }
  if (!best?.gate.ok) {
    return gateFailedState(state, repairLog, best, usage, model, totalCalls);
  }
  return { ...state, phase: 'abstain', usage, totalCalls, model, repairLog, best, previousWire: wire, previousGate: gate };
}

const nextAfterFaithfulness = (state: PipelineState): Phase => (state.checkRoundTrip ? 'round_trip' : 'spec_teeth');

export const formalizeMachine = defineMachine<PipelineState, PipelineEvent, Context | undefined>({
  id: 'formalizePipeline',
  stateKey: 'phase',
  states: [
    'formalize',
    'repair',
    'abstain',
    'faithfulness_probe',
    'faithfulness_audit',
    'round_trip',
    'spec_teeth',
    'succeeded',
    'failed',
  ],
  events: [
    'PASS_RESULT',
    'PASS_SKIPPED',
    'ABSTAIN_RESULT',
    'PROBE_SKIPPED',
    'PROBE_RESULT',
    'AUDIT_RESULT',
    'AUDIT_FAILED',
    'ROUNDTRIP_SKIPPED',
    'ROUNDTRIP_RESULT',
    'TEETH_RESULT',
  ],
  initial: ({ maxRepairs = 2, checkFaithfulness = true, checkRoundTrip = false } = {}) => ({
    phase: 'formalize',
    pass: 0,
    maxRepairs,
    checkFaithfulness,
    checkRoundTrip,
    usage: { input: 0, output: 0 },
    totalCalls: 0,
    model: null,
    repairLog: [],
    best: null,
    previousWire: null,
    previousGate: null,
    ir: null,
    finalGate: null,
    abstained: [],
    omittedSentences: [],
    probeContext: null,
    faithfulnessProbe: emptyProbe(),
    roundTripCheck: { ran: false, discrepanciesFound: 0, repaired: false, unresolved: [] },
    specTeeth: null,
    diagnostics: [],
    failure: null,
  }),
  transitions: {
    formalize: {
      PASS_RESULT: handlePassResult,
    },
    repair: {
      PASS_RESULT: handlePassResult,
      PASS_SKIPPED: (state, { reason, callAttempted = false }) => {
        const repairLog = [...state.repairLog, { pass: state.pass, kind: 'skipped', reason }];
        const totalCalls = state.totalCalls + (callAttempted ? 1 : 0);
        if (!state.best?.gate.ok) {
          return gateFailedState(state, repairLog, state.best, state.usage, state.model, totalCalls);
        }
        return { ...state, phase: 'abstain', totalCalls, repairLog };
      },
    },
    abstain: {
      ABSTAIN_RESULT: (state, { ir, finalGate, added = [], omitted = [], canProbe = false }) => {
        if (!finalGate.ok) {
          return {
            ...state,
            phase: 'failed',
            ir,
            finalGate,
            abstained: added,
            omittedSentences: omitted,
            diagnostics: finalGate.diagnostics.map(slimDiagnostic),
            failure: {
              error: 'formalization_failed',
              message: "Claude's formalization failed final validation after abstention accounting. Nothing was loaded.",
            },
          };
        }
        return {
          ...state,
          phase: canProbe ? 'faithfulness_probe' : nextAfterFaithfulness(state),
          ir,
          finalGate,
          abstained: added,
          omittedSentences: omitted,
        };
      },
    },
    faithfulness_probe: {
      PROBE_SKIPPED: (state) => ({ ...state, phase: nextAfterFaithfulness(state) }),
      PROBE_RESULT: (state, { candidates = [], guardCandidates = 0, foldCandidates = 0, beyondAudit = [], probeTruncated = false }) => {
        const faithfulnessProbe = {
          ...state.faithfulnessProbe,
          truncated: probeTruncated,
          unresolved: beyondAudit,
          unresolvedCount: beyondAudit.length,
        };
        if (candidates.length > 0) {
          return {
            ...state,
            phase: 'faithfulness_audit',
            faithfulnessProbe,
            probeContext: { candidates, guardCandidates, foldCandidates, beyondAudit, probeTruncated },
          };
        }
        return { ...state, phase: nextAfterFaithfulness(state), faithfulnessProbe, probeContext: null };
      },
    },
    faithfulness_audit: {
      AUDIT_RESULT: (state, { res, reply }) => {
        const { candidates, guardCandidates, foldCandidates, beyondAudit, probeTruncated } = state.probeContext!;
        const usage = addUsage(state.usage, reply?.usage);
        const totalCalls = state.totalCalls + 1;
        const model = reply?.model ?? state.model;
        const updated = res.applied.length > 0 && res.gate?.ok;
        const ir = updated ? res.ir : state.ir;
        const finalGate = updated ? res.gate! : state.finalGate!;
        const unresolved = [...res.unresolved, ...beyondAudit];
        const faithfulnessProbe = {
          ran: true,
          candidates: candidates.length,
          guardCandidates,
          foldCandidates,
          converted: res.applied,
          rejected: res.rejected,
          statedDefaults: res.statedDefaults,
          unverifiedQuotes: res.unverifiedQuotes,
          truncated: probeTruncated,
          unresolved,
          unresolvedCount: unresolved.length,
          ms: reply?.ms ?? null,
        };
        const repairLog = [
          ...state.repairLog,
          {
            pass: state.repairLog.length,
            kind: 'faithfulness',
            ok: finalGate.ok,
            clean: finalGate.clean,
            blocking: finalGate.diagnostics.filter((d) => d.blocking).length,
            diagnostics: finalGate.diagnostics.map(slimDiagnostic),
            candidates: candidates.length,
            converted: res.applied.length,
            unresolved: unresolved.length,
            ms: reply?.ms ?? null,
            fallback: Boolean(reply?.fallback),
          },
        ];
        return { ...state, phase: nextAfterFaithfulness(state), usage, totalCalls, model, ir, finalGate, faithfulnessProbe, repairLog, probeContext: null };
      },
      AUDIT_FAILED: (state, { reason, logReason = reason, callAttempted = true }) => {
        const { candidates, guardCandidates, foldCandidates, beyondAudit, probeTruncated } = state.probeContext!;
        const totalCalls = state.totalCalls + (callAttempted ? 1 : 0);
        const unresolved = [
          ...candidates.map((c) => ({
            candidateId: c.candidateId,
            kind: c.kind,
            actionId: c.actionId,
            guard: c.droppedConjunct ?? null,
            reason: 'audit_failed',
          })),
          ...beyondAudit,
        ];
        const faithfulnessProbe = {
          ran: false,
          candidates: candidates.length,
          guardCandidates,
          foldCandidates,
          converted: [],
          rejected: [],
          statedDefaults: [],
          unverifiedQuotes: [],
          truncated: probeTruncated,
          unresolved,
          unresolvedCount: unresolved.length,
          skipped: reason,
        };
        const repairLog = [
          ...state.repairLog,
          { pass: state.repairLog.length, kind: 'skipped', reason: `faithfulness check failed: ${logReason}` },
        ];
        return { ...state, phase: nextAfterFaithfulness(state), totalCalls, faithfulnessProbe, repairLog, probeContext: null };
      },
    },
    round_trip: {
      ROUNDTRIP_SKIPPED: (state) => ({ ...state, phase: 'spec_teeth' }),
      ROUNDTRIP_RESULT: (state, { roundTripCheck, extraUsage, extraCalls = 0, adopted = null }) => {
        const usage = addUsage(state.usage, extraUsage);
        const totalCalls = state.totalCalls + extraCalls;
        if (!adopted) {
          return { ...state, phase: 'spec_teeth', usage, totalCalls, roundTripCheck };
        }
        const roundTripPass = state.repairLog.length;
        const model = adopted.reply?.model ? adopted.reply.model : state.model;
        const repairLog = [
          ...state.repairLog,
          {
            pass: roundTripPass,
            kind: 'roundtrip_repair',
            ok: adopted.gate.ok,
            clean: adopted.gate.clean,
            blocking: adopted.gate.diagnostics.filter((d) => d.blocking).length,
            diagnostics: adopted.gate.diagnostics.map(slimDiagnostic),
            ms: adopted.reply?.ms ?? null,
            fallback: Boolean(adopted.reply?.fallback),
          },
        ];
        const best = state.best
          ? { ...state.best, ir: adopted.ir, gate: adopted.gate, pass: roundTripPass }
          : state.best;
        return {
          ...state,
          phase: 'spec_teeth',
          usage,
          totalCalls,
          model,
          best,
          repairLog,
          ir: adopted.ir,
          finalGate: adopted.gate,
          abstained: adopted.added,
          omittedSentences: adopted.omitted,
          roundTripCheck,
        };
      },
    },
    spec_teeth: {
      TEETH_RESULT: (state, { specTeeth, diagnostics, ir }) => ({
        ...state,
        phase: 'succeeded',
        specTeeth,
        diagnostics,
        ir,
      }),
    },
  },
});

/** Build the public API payload from a terminal formalizeMachine state. */
export function buildFormalizeOutcome(state: PipelineState, ms: number) {
  const passes = executedPasses(state.repairLog);
  const totalCalls = state.totalCalls;
  if (state.phase === 'failed') {
    return {
      ok: false as const,
      error: state.failure!.error,
      message: state.failure!.message,
      repairLog: state.repairLog,
      diagnostics: state.diagnostics,
      passes,
      totalCalls,
      model: state.model,
      usage: state.usage,
      ms,
    };
  }
  return {
    ok: true as const,
    ir: state.ir!,
    repairLog: state.repairLog,
    acceptedPass: state.best!.pass,
    diagnostics: state.diagnostics,
    abstained: state.abstained,
    omittedSentences: state.omittedSentences,
    unsupportedClauses: state.ir!.unsupportedClauses,
    faithfulnessProbe: state.faithfulnessProbe,
    roundTripCheck: state.roundTripCheck,
    specTeeth: state.specTeeth!,
    passes,
    totalCalls,
    model: state.model,
    usage: state.usage,
    ms,
  };
}
