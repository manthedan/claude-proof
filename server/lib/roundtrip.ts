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

function snapshotCitedRef(snapshot: ReturnType<typeof formalSemanticsSnapshot>, kind: string, id: string) {
  switch (kind) {
    case 'action': return snapshot.actions.find(a => a.id === id);
    case 'invariant': return snapshot.invariants.find(v => v.id === id);
    case 'var': return snapshot.vars.find(v => v.name === id);
    case 'param': return snapshot.params.find(p => p.name === id);
    case 'assumption': return snapshot.assumptions.find(a => a.id === id);
  }
  return undefined;
}

function addressesDiscrepancies(baseIr: IR, refinedIr: IR, discrepancies: RoundTripDiscrepancy[]): boolean {
  const before = formalSemanticsSnapshot(baseIr);
  const after = formalSemanticsSnapshot(refinedIr);
  if (JSON.stringify(before) === JSON.stringify(after)) return false;
  const typedRefs: [string, string][] = [];
  for (const d of discrepancies) {
    const m = /^(action|invariant|var|param|assumption):(.+)$/.exec(d.ref.trim());
    if (m) typedRefs.push([m[1], m[2]]);
  }
  if (!typedRefs.length) return true;
  return typedRefs.some(([kind, id]) =>
    JSON.stringify(snapshotCitedRef(before, kind, id)) !== JSON.stringify(snapshotCitedRef(after, kind, id)));
}

export async function runRoundTripCheck({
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
  const unchanged = () => ({
    check: { ran: true, discrepanciesFound: discrepancies.length, repaired: false, unresolved: discrepancies },
    usage, calls, adopted: null,
  });

  if (!discrepancies.length) return unchanged();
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
    if (!rawGate.ok || degradesSoundness(gate.result, rawGate.result)) return unchanged();
    const abst = abstainOnUnaccounted(refinedRaw, { sourceText: spec });
    if (abst.omitted.length > baselineOmitted.length) return unchanged();
    const refGate = abst.added.length ? runGate(abst.ir, { sourceText: spec }) : rawGate;
    if (!refGate.ok || degradesSoundness(gate.result, refGate.result)) return unchanged();
    if (!preservesUnsupportedClauses(ir, abst.ir as IR, refGate)) return unchanged();
    if (!addressesDiscrepancies(ir, abst.ir as IR, discrepancies)) return unchanged();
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
