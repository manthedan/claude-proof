import type { CheckedModel, VerifyOptions, Diagnostic, Reading, Provenance, IR } from '../shared/types.ts';
import { normalizeIR, validateIR, validateParamOverrides, validateRawIRContainers, applyConfig } from '../shared/ir.ts';
import { verify, proposeFix, stepActionIds } from '../shared/solver.ts';
import { diffIR, mustReach } from '../shared/algebra.ts';
import { runGate } from '../shared/gate.ts';
import { findSensitiveGuards, findAtomicFolds, checkSpecTeeth } from '../shared/probes.ts';
import { checkMcpModel } from '../server/lib/mcp-model-check.ts';
import { generateHandoff } from '../shared/codegen.ts';
import type { Z3VerifyResult } from '../server/lib/z3-service.ts';

const strList = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined);
const isPlain = (v: unknown): v is Record<string, unknown> =>
  Boolean(v && typeof v === 'object' && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v)));

export type Prepared = { ok: true; ir: IR; base: IR; provenance?: Provenance; warnings: Diagnostic[]; opts: VerifyOptions };

export function prepareIr(args: Record<string, unknown>, field: 'ir' | 'irA' | 'irB' = 'ir', allowInvalid = false): Prepared | { ok: false; [k: string]: unknown } {
  if (!isPlain(args[field])) {
    const message = `"${field}" is required and must be a JSON object describing a Claude Proof IR.`;
    return { ok: false, error: 'missing_ir', message, diagnostics: [{ path: field, code: 'missing_ir', message }] };
  }
  const diagnostics: Diagnostic[] = [], opts: VerifyOptions = {};
  for (const key of ['assumptions', 'params'] as const) {
    if (args[key] === undefined) continue;
    if (!isPlain(args[key])) diagnostics.push({ path: key, code: 'schema', message: `${key} overrides must be a plain object` });
    else if (key === 'assumptions') opts.assumptions = args[key] as Record<string, Reading>;
    else opts.params = args[key] as Record<string, number | boolean>;
  }
  if (typeof args.depth === 'number' && Number.isInteger(args.depth)) opts.depth = args.depth;
  if (diagnostics.length) return { ok: false, diagnostics };
  if (!allowInvalid) {
    const containerErrors = validateRawIRContainers(args[field]);
    if (containerErrors.length) return { ok: false, diagnostics: containerErrors };
  }
  const base = normalizeIR(args[field]) as IR, baseVal = validateIR(base);
  if (!baseVal.ok) return allowInvalid ? { ok: true, ir: base, base, warnings: baseVal.warnings, opts } : { ok: false, diagnostics: baseVal.errors };
  for (const [id, reading] of Object.entries(opts.assumptions ?? {})) {
    if (!base.assumptions.some(a => a.id === id) || !['yes', 'no', 'unknown'].includes(reading)) {
      return { ok: false, diagnostics: [{ path: 'assumptions', code: 'invalid_override', message: `Invalid assumption override for "${id}".` }] };
    }
  }
  const paramErrors = validateParamOverrides(base, opts.params);
  if (paramErrors.length) return { ok: false, diagnostics: paramErrors };
  const effective = applyConfig(base, opts), effVal = validateIR(effective);
  if (!effVal.ok && !allowInvalid) return { ok: false, diagnostics: effVal.errors };
  return { ok: true, ir: effective, base, warnings: effVal.warnings, opts };
}

type Args = Record<string, unknown>;
interface ComputeContext { remote?: boolean; signal?: AbortSignal; z3Available?: boolean; z3?: Z3VerifyResult; batch?: Record<string, unknown> }
type Operation = (prep: Prepared, args: Args, ctx: ComputeContext) => Record<string, unknown> | Promise<Record<string, unknown>>;
export const MAX_SCENARIOS = 12;

function shortestViolation(result: CheckedModel, id: string) {
  return result.branches.reduce<CheckedModel['invariants'][number]['violation']>((best, branch) => {
    const trace = branch.traces[id];
    return trace && (!best || trace.steps.length < best.steps.length) ? trace : best;
  }, null);
}

function brokenInvariants(result: CheckedModel) {
  return result.invariants.flatMap(({ id, name }) => {
    const trace = shortestViolation(result, id);
    return trace ? [{ id, name, trace }] : [];
  });
}

type Failures = ReturnType<typeof brokenInvariants>;
interface Scenario { label: string; brokenInvariants: Failures }

function compactSteps(source: Failures[number]['trace']['steps']) {
  const init = source[0].state;
  const steps = source.slice(1).map(({ index: step, actionId: action, state }, i) => ({
    step, action, changes: Object.fromEntries(Object.entries(state).filter(([k,v]) => v !== source[i].state[k])),
  }));
  return { init, steps };
}

function traceOutput(failures: Failures, scenarios: Scenario[] | undefined, compact: boolean) {
  if (!compact) return { brokenInvariants: failures, ...(scenarios ? { scenarioResults: scenarios } : {}) };
  const seen = new Map<string, { sameTraceAs: string; invariantId: string; scenarioIndex?: number }>();
  const format = (items: Failures, label: string, index?: number) => items.map(({ id, name, trace }) => {
    const { init, steps } = compactSteps(trace.steps);
    const key = JSON.stringify([init, steps]);
    const previous = seen.get(key);
    if (previous) return { id, name, kind: trace.kind, ...previous, assign: trace.assign };
    seen.set(key, { sameTraceAs: label, invariantId: id, ...(index === undefined ? {} : { scenarioIndex: index }) });
    return { id, name, kind: trace.kind, trace: { init, steps, assign: trace.assign } };
  });
  return { brokenInvariants: format(failures, 'baseline'), ...(scenarios ? {
    scenarioResults: scenarios.map((s,i) => ({ ...s, brokenInvariants: format(s.brokenInvariants, s.label, i) })),
  } : {}) };
}

function deadActionWarnings(result: CheckedModel, blockingTargets: string[] = []) {
  return result.actionStats.filter(a => !a.enabled && !blockingTargets.includes(`action:${a.id}`)).map(a => ({
    code: 'dead_action_under_default_params', actionId: a.id,
    message: `Action "${a.id}" never fired in the states explored under the current parameters.`,
  }));
}

function checkScenarios(ir: IR, scenarios: unknown, ctx: ComputeContext) {
  if (!Array.isArray(scenarios) || scenarios.length > MAX_SCENARIOS) return { ok: false, error: 'Expected at most 12 scenarios.' };
  const scenarioResults = [];
  for (const item of scenarios) {
    if (ctx.signal?.aborted) return { ok: false, error: 'Verification canceled.' };
    if (!isPlain(item) || typeof item.label !== 'string') return { ok: false, error: 'Each scenario needs a string label.' };
    const prep = prepareIr({ ir, params: item.params, assumptions: item.assumptions });
    if (!prep.ok) return { ...prep, label: item.label };
    const result = verify(prep.ir);
    if (!result.ok) return { ok: false, label: item.label, diagnostics: result.errors };
    scenarioResults.push({ solver: 'bfs', label: item.label, verdict: result.verdict, statesExplored: result.statesExplored, brokenInvariants: brokenInvariants(result) });
  }
  return { ok: true, scenarioResults };
}

const operations = {
  open_workbench: (prep, _args, ctx) => {
    const result = verify(prep.ir);
    return { ok: result.ok, verdict: result.ok ? result.verdict : null,
      openQuestions: prep.ir.assumptions.filter(a => a.defaultState === 'unknown').map(({ id, question }) => ({ id, question })),
      counterexamples: result.ok ? result.invariants.flatMap(v => v.violation ? [{ id: v.id, name: v.name, assumptions: v.violation.assign, actions: stepActionIds(v.violation.steps) }] : []) : [],
      structuredContent: { ir: prep.ir, base: prep.base, provenance: prep.provenance, z3Available: ctx.z3Available, result } };
  },
  run_faithfulness_probes: ({ ir }, args, ctx) => {
    const deadline = ctx.remote ? Date.now() + 8000 : Infinity;
    const checked = verify(ir);
    const options = () => ({ baseline: checked, maxMs: deadline - Date.now() });
    const { baseline, ms, ...guards } = findSensitiveGuards(ir, options());
    const { baseline: foldBase, ms: foldMs, ...folds } = findAtomicFolds(ir, options());
    const { baseline: teethBase, ms: teethMs, ...specTeeth } = checkSpecTeeth(ir, options());
    const skipped = checked.invariants.filter(v => v.status !== 'proven').map(({ id, status }) => ({ id, status }));
    const skippedStatuses = [...new Set(skipped.map(v => v.status))].join('/');
    const compact = args.compact === true;
    const summary = `${guards.findings.length} guard-drop check(s) broke an invariant (confirming those guards are load-bearing); ${specTeeth.withTeeth.length}/${specTeeth.checked} proven invariants have teeth; ${skipped.length} ${skippedStatuses || 'non-proven'} invariant${skipped.length === 1 ? '' : 's'} skipped.`;
    return { ok: guards.ok && folds.ok && specTeeth.ok, summary, skipped,
      ...(compact ? { counts: { guardFindings: guards.findings.length, foldFindings: folds.findings.length,
        proven: specTeeth.checked, withTeeth: specTeeth.withTeeth.length, skipped: skipped.length } } : {}),
      guards: compact ? { ...guards, findings: guards.findings.map(({ actionIds, droppedConjunct, flippedInvariantId, witnessTrace }) =>
        ({ actionIds, droppedConjunct, flippedInvariantId, witnessTrace })) } : guards,
      folds: compact ? { ...folds, findings: folds.findings.map(({ actionId, flippedInvariantId, witnessTrace }) =>
        ({ actionId, flippedInvariantId, witnessTrace })) } : folds, specTeeth,
      ...(specTeeth.truncated || specTeeth.inconclusive.length ? { note: 'Mutation coverage was limited by probe budgets, state bounds, or unexercised mutations. Settle open assumptions or reduce state bounds to tighten the check.' } : {}) };
  },
  verify_ir: (prep, args, ctx) => {
    const batch = ctx.batch ?? (args.scenarios === undefined ? undefined : checkScenarios(prep.ir, args.scenarios, ctx));
    if (batch && !batch.ok) return batch;
    if (ctx.signal?.aborted) return { ok: false, error: 'Verification canceled.' };
    const job = ctx.z3;
    if (job && !job.modelCheck) return { ok: false, error: job.ok ? 'z3_error' : job.error, message: job.ok ? 'Missing verification result.' : job.message };
    const { result, issues, question: q } = job?.modelCheck ?? checkMcpModel(prep.ir);
    if (!result.ok) return { ok: false, diagnostics: result.errors };
    let verdict: string = result.verdict, counts = { ...result.counts };
    let invariants = result.invariants.map((v) => ({
      id: v.id, name: v.name, status: v.status as string, brokenIn: v.brokenIn, branches: v.branches, hinges: v.hinges,
      shortestCounterexample: v.counterexample ? stepActionIds((shortestViolation(result, v.id) ?? v.counterexample).steps) : null,
    }));
    let reconciliation: Record<string, unknown> | undefined;
    let receipt: unknown = null;
    if (job) {
      const { modelCheck, ...z3 } = job;
      receipt = z3;
      if (args.compact === true && z3.ok) {
        receipt = { ok: true, cached: z3.cached, agrees: z3.agrees, strategies: z3.strategies, ms: z3.ms };
      }
      if (!z3.ok) reconciliation = z3.error === 'z3_unavailable'
        ? { usedZ3: true, z3Available: false, reason: z3.message }
        : { usedZ3: true, z3Available: true, error: z3.message };
      else {
        invariants = invariants.map((item, i) => ({ ...item, ...(args.compact === true ? z3.invariants[i] : {}), status: z3.invariants[i].reconciled }));
        counts = { proven: 0, bounded: 0, broken: 0, ambiguous: 0, error: 0, incomplete: 0 };
        for (const { status: st } of invariants) if (Object.hasOwn(counts, st)) counts[st as keyof typeof counts]++;
        verdict = z3.reconciled;
        reconciliation = {
          usedZ3: true, z3Available: true, jsVerdict: result.verdict, ...(args.compact === true ? {} : { z3Verdicts: Object.fromEntries(z3.invariants.map(v => [v.id, v.z3Status])) }),
          inductive: z3.inductive, horizon: z3.horizon, reconciledVerdict: verdict,
        };
      }
    }
    const alreadyReported = args.compact === true ? issues.filter(d => ['dead_action', 'parameter_gated_action'].includes(d.code)).map(d => d.target) : [];
    const warnings = [...result.warnings, ...deadActionWarnings(result, alreadyReported)];
    const diagnostics = [...prep.warnings, ...issues];
    return {
      ok: true, verdict, counts, exhaustive: result.exhaustive, complete: result.complete, statesExplored: result.statesExplored,
      ...(job && batch ? { scenarioNote: "Z3 verification covers the baseline only. Scenarios ran explicit BFS." } : {}),
      ...(receipt ? { z3: receipt } : {}),
      depth: result.depth, invariants: args.compact === true ? invariants.map(({ hinges, shortestCounterexample, ...item }) =>
        item.status === 'proven'
          ? { ...item, ...(hinges.length ? { hinges } : {}), ...(shortestCounterexample ? { shortestCounterexample } : {}) }
          : { ...item, hinges, shortestCounterexample }) : invariants,
      warnings: args.compact === true ? warnings.filter(w => !diagnostics.some(d => d.code === w.code && d.message === w.message)) : warnings,
      diagnostics: args.compact === true ? [...new Map(diagnostics.map(d => [JSON.stringify(d), d])).values()] : diagnostics,
      question: q ? { assumptionId: q.assumptionId, headline: q.headline, question: q.question, breaksIf: q.breaksIf } : null,
      ...traceOutput(brokenInvariants(result), batch?.scenarioResults as Scenario[] | undefined, args.compact === true),
      ...(job?.ok && result.exhaustive && job.invariants.every(i => i.basis === 'exhaustive') && !Object.keys(job.inductive).length
        ? { z3Note: 'Explicit state space was exhausted completely across all reachable states, so k-induction was unnecessary.' } : {}),
      ...(reconciliation ? { reconciliation } : {}),
    };
  },
  gate_spec: (prep, args) => {
    const gate = runGate(prep.ir, { sourceText: typeof args.sourceText === 'string' ? args.sourceText : undefined });
    return {
      ok: true, valid: gate.ok, clean: gate.clean, blockingCount: gate.diagnostics.filter((d) => d.blocking).length,
      ...traceOutput(gate.result ? brokenInvariants(gate.result) : [], undefined, args.compact === true),
      warnings: gate.result ? deadActionWarnings(gate.result, gate.diagnostics.filter(d => d.blocking && d.code === 'dead_action').map(d => d.path)) : [],
      diagnostics: gate.diagnostics, verdict: gate.result?.ok ? gate.result.verdict : null,
    };
  },
  propose_fix: (prep) => {
    const { found, fix, alternatives, reason, tried, ms } = proposeFix(prep.ir);
    return { ok: true, found, fix, alternatives, reason, tried, ms };
  },
  generate_handoff: (prep, args) => {
    const omitted = strList(args.omittedSentences);
    const language = args.language ?? 'python';
    if (language !== 'python' && language !== 'typescript') return { ok: false, error: 'Unknown handoff language.' };
    const h = generateHandoff(prep.ir, { language, omittedSentences: omitted, provenance: prep.provenance, baseline: prep.base });
    return { ok: true, hardened: h.hardened, contractDigest: h.contractDigest, contractDigestShort: h.contractDigestShort, files: Object.fromEntries(h.files.map((f) => [f.name, f.content])) };
  },
  must_reach: (prep, args) => {
    if (typeof args.expr !== 'string' || !args.expr.trim()) return { ok: false, error: 'invalid_expr', message: '"expr" must be a non-empty boolean state expression string.' };
    const res = mustReach(prep.ir, args.expr);
    if (res.status === 'inconclusive' && res.error) return { ok: false, error: 'invalid_expr', message: res.error };
    if (res.status === 'reachable') {
      const { invariantId: _unused, violatedAt, ...rest } = res.witness;
      return { ok: true, status: res.status, statesExplored: res.statesExplored, actions: stepActionIds(res.witness.steps), witness: { ...rest, ...(args.compact === true ? compactSteps(rest.steps) : {}), expr: args.expr, reachedAt: violatedAt } };
    }
    return { ok: true, ...res };
  },
  scenarios: (prep, args, ctx) => checkScenarios(prep.ir, args.scenarios, ctx),
  diff_specs: (prepA, args) => {
    const observableVars = strList(args.observableVars);
    const diff = diffIR(prepA.ir, args.irB as IR, { ...(prepA.opts.depth !== undefined ? { depth: prepA.opts.depth } : {}), ...(observableVars ? { observableVars } : {}) });
    if (diff.status === 'incompatible') return { ok: false, ...diff };
    if (diff.status !== 'diverges') return { ok: true, ...diff };
    return {
      ok: true, status: diff.status, divergenceKind: diff.divergenceKind, statesExplored: diff.statesExplored,
      ...(diff.divergenceKind === 'invariant' ? { invariantId: diff.invariantId, detail: diff.detail } : {}),
      actions: diff.witness ? stepActionIds(diff.witness.steps) : null, witness: diff.witness ?? null,
    };
  },
} satisfies Record<string, Operation>;
export type OperationName = keyof typeof operations;
export type ComputeJob = { name: OperationName; prep: Prepared; args: Args; context: ComputeContext };
export function compute(job: ComputeJob) {
  const fn: Operation = operations[job.name];
  return fn(job.prep, job.args, job.context);
}
