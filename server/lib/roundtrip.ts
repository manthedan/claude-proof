import type { RoundTripDiscrepancy, IR, GateResult, RoundTripCheck } from '../../shared/types.ts';
import type { ClaudeRequest, ClaudeReply } from './claude.ts';
import { normalizeQuoteText, degradesSoundness } from './faithfulness.ts';
import { renderClause, isInitExpr, WIRE_SCHEMA, normalizeIR } from '../../shared/ir.ts';
import { toSource, parse, ExprError } from '../../shared/expr.ts';
import {
  BACKTRANSLATE_SYSTEM, backtranslateUser, BACKTRANSLATE_SCHEMA, ROUNDTRIP_DIFF_SYSTEM,
  roundTripDiffUser, ROUNDTRIP_DIFF_SCHEMA, FORMALIZE_SYSTEM, repairUser,
} from './prompts.ts';
import { runGate, abstainOnUnaccounted } from '../../shared/gate.ts';

const ROUNDTRIP_KINDS = new Set<RoundTripDiscrepancy['kind']>(['wrong_rule', 'missing_condition', 'hardcoded_ambiguity', 'wrong_invariant', 'invented_rule']);
export type ModelCall = (request: ClaudeRequest) => Promise<Pick<ClaudeReply, 'json'> & Partial<Omit<ClaudeReply, 'json'>>>;

function clauseMatchKeys(ir: Pick<IR, 'params' | 'sourceClauses'>, u: { clauseId: string; text: string }): string[] {
  const src = u.clauseId ? ir.sourceClauses.find((c) => c.id === u.clauseId) : null;
  return [...new Set([normalizeQuoteText(u.text), src ? normalizeQuoteText(renderClause(ir, src.text)) : ''].filter(Boolean))];
}

function preservesUnsupportedClauses(baseIr: IR, refinedIr: IR, refGate: GateResult): boolean {
  if (!baseIr.unsupportedClauses.length) return true;
  const refinedKeys = new Set(refinedIr.unsupportedClauses.flatMap((u) => clauseMatchKeys(refinedIr, u)));
  const baseInvIds = new Set(baseIr.invariants.map((v) => v.id)), baseInvExprs = new Set(baseIr.invariants.map((v) => v.expr.trim()));
  const badInvPaths = new Set(refGate.diagnostics.filter((d) => d.code === 'trivial_invariant' || d.code === 'vacuous_invariant').map((d) => d.path));
  const usedNew = new Set<string>();
  for (const u of baseIr.unsupportedClauses) {
    const keys = clauseMatchKeys(baseIr, u);
    if (keys.some((k) => refinedKeys.has(k))) continue;
    const match = refinedIr.sourceClauses.find((c) => keys.includes(normalizeQuoteText(renderClause(refinedIr, c.text))) || keys.includes(normalizeQuoteText(c.text)));
    const repl = match && refinedIr.invariants.find((inv) => {
      if (inv.clauseId !== match.id || usedNew.has(inv.id) || baseInvIds.has(inv.id) || baseInvExprs.has(inv.expr.trim()) || badInvPaths.has(`invariant:${inv.id}`)) return false;
      const verdict = refGate.result?.invariants.find((v) => v.id === inv.id);
      return Boolean(verdict && (verdict.status === 'proven' || verdict.status === 'broken' || verdict.status === 'ambiguous'));
    });
    if (!repl) return false;
    usedNew.add(repl.id);
  }
  return refinedIr.unsupportedClauses.length + usedNew.size >= baseIr.unsupportedClauses.length;
}

function canonExpr(expr: string): string {
  try {
    return toSource(parse(expr));
  } catch (e) {
    if (!(e instanceof ExprError)) throw e;
    return expr.trim();
  }
}

function formalSemanticsSnapshot(ir: IR) {
  const by = <T>(xs: T[], key: (x: T) => string) => [...xs].sort((a, b) => key(a).localeCompare(key(b)));
  return {
    var: by(ir.vars, (v) => v.name).map((v) => ({
      id: v.name, type: v.type, init: isInitExpr(v) ? canonExpr(String(v.init)) : v.init,
      ...(v.type === 'int' ? { min: v.min, max: v.max } : v.type === 'enum' ? { values: v.values } : {}),
    })),
    param: by(ir.params, (p) => p.name).map((p) => ({ id: p.name, type: p.type, value: p.value })),
    assumption: by(ir.assumptions, (a) => a.id).map((a) => ({ id: a.id, defaultState: a.defaultState })),
    action: by(ir.actions, (a) => a.id).map((a) => ({ id: a.id, guardExpr: canonExpr(a.guardExpr), effects: a.effects.map((e) => ({ var: e.var, expr: canonExpr(e.expr) })) })),
    invariant: by(ir.invariants, (v) => v.id).map((v) => ({ id: v.id, kind: v.kind, expr: canonExpr(v.expr) })),
  };
}

function addressesDiscrepancies(baseIr: IR, refinedIr: IR, discrepancies: RoundTripDiscrepancy[]): boolean {
  const before = formalSemanticsSnapshot(baseIr), after = formalSemanticsSnapshot(refinedIr);
  if (JSON.stringify(before) === JSON.stringify(after)) return false;
  const refs = discrepancies.map((d) => /^(action|invariant|var|param|assumption):(.+)$/.exec(d.ref.trim())).filter((m): m is RegExpExecArray => Boolean(m));
  return !refs.length || refs.some(([, kind, id]) => {
    const k = kind as keyof typeof before;
    return JSON.stringify(before[k].find((x) => x.id === id)) !== JSON.stringify(after[k].find((x) => x.id === id));
  });
}

export async function runRoundTripCheck({
  spec, ir, gate, baselineOmitted, previousWire, callModel, budgetRemaining, callTimeoutMs, signal,
}: {
  spec: string; ir: IR; gate: GateResult; baselineOmitted: string[]; previousWire: unknown;
  callModel: ModelCall; budgetRemaining: () => number; callTimeoutMs: number; signal: AbortSignal | null;
}) {
  const usage = { input: 0, output: 0 };
  let calls = 0;
  const failSafe = (error: string, discrepancies: RoundTripDiscrepancy[] = [], ran = false): { check: RoundTripCheck; usage: typeof usage; calls: number; adopted: null } =>
    ({ check: { ran, discrepanciesFound: discrepancies.length, repaired: false, unresolved: discrepancies, error }, usage, calls, adopted: null });

  const callStep = async (req: Omit<ClaudeRequest, 'timeoutMs' | 'signal'>, errCode: string) => {
    if (budgetRemaining() <= 1000) return { ok: false as const, error: 'time_budget_exceeded' };
    try {
      calls++;
      const reply = await callModel({ ...req, timeoutMs: Math.max(1000, Math.min(callTimeoutMs, budgetRemaining())), signal });
      if (reply.usage) {
        usage.input += reply.usage.input ?? 0;
        usage.output += reply.usage.output ?? 0;
      }
      return { ok: true as const, reply };
    } catch (err) {
      if (signal?.aborted) throw err;
      return { ok: false as const, error: errCode };
    }
  };

  const probeRoundTrip = async (targetIr: IR): Promise<{ ok: true; discrepancies: RoundTripDiscrepancy[] } | { ok: false; error: string }> => {
    const bt = await callStep({ system: BACKTRANSLATE_SYSTEM, user: backtranslateUser(targetIr), schema: BACKTRANSLATE_SCHEMA, maxTokens: 4000 }, 'backtranslation_failed');
    if (!bt.ok) return bt;
    const rawItems = (bt.reply.json as { items?: unknown } | null)?.items;
    const btItems = Array.isArray(rawItems)
      ? rawItems.filter((x): x is { ref: string; english: string } => Boolean(x && typeof x === 'object' && typeof (x as Record<string, unknown>).ref === 'string' && typeof (x as Record<string, unknown>).english === 'string' && (x as { english: string }).english.trim()))
          .map((x) => ({ ref: x.ref.trim(), english: x.english.trim() }))
      : [];
    if (!btItems.length) return { ok: false, error: 'empty_backtranslation' };

    const diff = await callStep({ system: ROUNDTRIP_DIFF_SYSTEM, user: roundTripDiffUser(spec, btItems, targetIr.unsupportedClauses), schema: ROUNDTRIP_DIFF_SCHEMA, maxTokens: 2048 }, 'diff_failed');
    if (!diff.ok) return diff;
    const rawDiff = (diff.reply.json as { discrepancies?: unknown } | null)?.discrepancies;
    if (!Array.isArray(rawDiff)) return { ok: false, error: 'invalid_discrepancy_payload' };
    return {
      ok: true,
      discrepancies: rawDiff
        .filter((d): d is Record<string, unknown> => Boolean(d && typeof d === 'object' && typeof (d as Record<string, unknown>).detail === 'string' && (d as { detail: string }).detail.trim()))
        .map((d) => ({
          ref: typeof d.ref === 'string' ? d.ref.trim() : '',
          kind: ROUNDTRIP_KINDS.has(d.kind as RoundTripDiscrepancy['kind']) ? (d.kind as RoundTripDiscrepancy['kind']) : 'wrong_rule',
          detail: (d.detail as string).trim(),
          clauseId: typeof d.clause_id === 'string' ? d.clause_id.trim() : typeof d.clauseId === 'string' ? d.clauseId.trim() : '',
        })),
    };
  };

  const initialProbe = await probeRoundTrip(ir);
  if (!initialProbe.ok) return failSafe(initialProbe.error);
  const discrepancies = initialProbe.discrepancies;
  const unchanged = () => ({ check: { ran: true, discrepanciesFound: discrepancies.length, repaired: false, unresolved: discrepancies }, usage, calls, adopted: null });
  if (!discrepancies.length) return unchanged();

  const diagText = discrepancies.map((d) => `[roundtrip:${d.kind}] ${d.ref || 'model'}${d.clauseId ? ` (${d.clauseId})` : ''}: ${d.detail}`).join('\n');
  const ref = await callStep({ system: FORMALIZE_SYSTEM, user: repairUser(spec, previousWire, diagText), schema: WIRE_SCHEMA, maxTokens: 20000 }, 'refinement_failed');
  if (!ref.ok) return failSafe(ref.error, discrepancies, true);

  let candidate: { ir: IR; gate: GateResult; added: string[]; omitted: string[] };
  try {
    const refinedRaw = normalizeIR(ref.reply.json), rawGate = runGate(refinedRaw, { sourceText: spec });
    if (!rawGate.ok || degradesSoundness(gate.result, rawGate.result)) return unchanged();
    const abst = abstainOnUnaccounted(refinedRaw, { sourceText: spec });
    if (abst.omitted.length > baselineOmitted.length) return unchanged();
    const refGate = abst.added.length ? runGate(abst.ir, { sourceText: spec }) : rawGate;
    if (!refGate.ok || degradesSoundness(gate.result, refGate.result) || !preservesUnsupportedClauses(ir, abst.ir as IR, refGate) || !addressesDiscrepancies(ir, abst.ir as IR, discrepancies)) return unchanged();
    candidate = { ir: abst.ir as IR, gate: refGate, added: abst.added, omitted: abst.omitted };
  } catch {
    return failSafe('invalid_refinement', discrepancies, true);
  }

  const verifyProbe = await probeRoundTrip(candidate.ir);
  if (!verifyProbe.ok) return failSafe(verifyProbe.error, discrepancies, true);
  if (verifyProbe.discrepancies.length >= discrepancies.length) return unchanged();
  return {
    check: { ran: true, discrepanciesFound: discrepancies.length, repaired: true, unresolved: verifyProbe.discrepancies }, usage, calls,
    adopted: {
      ir: candidate.ir, gate: candidate.gate, added: candidate.added, omitted: candidate.omitted,
      reply: { model: ref.reply.model ?? null, ms: ref.reply.ms ?? null, fallback: Boolean(ref.reply.fallback) },
    },
  };
}
