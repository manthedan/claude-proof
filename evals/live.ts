// Live evaluation: plain Claude vs. Claude Proof through the app's own HTTP endpoints.
import type { IR, InvariantDef, Edit } from '../shared/types.ts';
import type { EvalCase, BehavioralTrace } from './cases.ts';
import { CASES, TWIN_PAIRS, caseText } from './cases.ts';
import { STRESS_CASES } from './stress-cases.ts';
import { normalizeIR, renderClause } from '../shared/ir.ts';
import { applyEdits, createRepairSoundnessCheck, findDistinguishingQuestion, replay, stepActionIds, verify } from '../shared/solver.ts';
import { reconcileZ3Outcome, runZ3InductiveCheck } from '../scripts/z3-runner.ts';
import { runGate } from '../shared/gate.ts';
import { resetClaudeLimiter } from '../server/lib/ratelimit.ts';

interface PlainReview { requirements: { id: string; verdict: string; events?: string[]; depends_on?: string; explanation?: string }[]; unverifiable_rules?: string[] }
interface ProofReply { ok: boolean; ir?: unknown; passes?: number; totalCalls?: number; repairLog?: { ok?: boolean }[]; error?: string }
interface RepairReply {
  proposals?: number; found?: boolean; fix?: { label?: string | null; edits: Edit[] } | null;
  alternatives?: { label?: string | null; edits: Edit[] }[]; firstProposalEdits?: Edit[] | null;
  outcomes?: { label?: string; verified: boolean; edits?: Edit[] }[];
}
type ScoreRow = { case: EvalCase; plain: ReturnType<typeof scorePlain>; proof: ReturnType<typeof scoreProof>; repair: ReturnType<typeof scoreRepair> | null };
type Reviewer = 'plain' | 'proof';
type ClauseModel = Pick<IR, 'params' | 'sourceClauses'>;
type Requirement = Pick<InvariantDef, 'id' | 'name' | 'english'> & { clauseId?: string };
type Finding = Requirement & { status: string };

const FROM_PLAIN: Record<string, string> = { holds: 'proven', violated: 'broken', depends: 'ambiguous' };
const words = (s: unknown) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter((w) => w && !/^\d/.test(w));
const STOP = new Set(
  'the and for with from that this its their any all not must may should can will shall only when while than there has have does per into within about outside model rule rules state system check checked cannot being are was were'
    .split(' '),
);
const stem = (w: string) => (w.length >= 6 && w.endsWith('ing') ? w.slice(0, -3) : w.length >= 5 && w.endsWith('es') ? w.slice(0, -2) : w.length >= 5 && w.endsWith('s') ? w.slice(0, -1) : w);
const contentWords = (s: string) => [...new Set(words(s).filter((w) => w.length >= 3 && !STOP.has(w)).map(stem))];
const contentCoverage = (need: string[], hay: string) => {
  if (!need.length) return 0;
  const have = new Set(contentWords(hay));
  return need.filter((w) => have.has(w)).length / need.length;
};
const worlds = (ir: IR) => {
  const open = ir.assumptions.filter((a) => a.defaultState === 'unknown').map((a) => a.id);
  return Array.from({ length: 2 ** open.length }, (_, n) => Object.fromEntries(open.map((id, i) => [id, Boolean((n >> i) & 1)])));
};
const overall = (list: string[]) => (list.includes('broken') ? 'broken' : list.includes('ambiguous') ? 'ambiguous' : 'proven');

export const frac = (n: number, d: number, none = 'n/a (0 claimed)') => (d ? `${n}/${d} (${Math.round((n / d) * 100)}%)` : none);
export const cell = (s: string) => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ');

export const fairRequirementsFor = (c: Pick<EvalCase, 'ir'>) => c.ir.invariants.map((inv) => {
  const clause = inv.clauseId ? c.ir.sourceClauses.find((s) => s.id === inv.clauseId) : null;
  return { id: inv.id, text: clause ? renderClause(c.ir, clause.text) : '' };
});

export function overlap(wanted: string, candidate: string) {
  const need = words(wanted);
  if (!need.length) return 0;
  const have = new Set(words(candidate));
  return need.filter((w) => have.has(w)).length / need.length;
}

export const counterexampleHolds = (ir: IR, invariantId: string, eventIds: unknown) =>
  Array.isArray(eventIds) && worlds(ir).some((assign) => {
    const run = replay(ir, {}, assign, eventIds.map(String));
    return run.blockedAt === null && run.violations.includes(invariantId);
  });

export function scorePlain(c: EvalCase, reply: PlainReview | null) {
  const out = {
    verdict: 'error', verdictCorrect: false, perInvariant: {} as Record<string, string>,
    cxClaimed: 0, cxValid: 0, flaggedAmbiguity: false, abstained: [] as string[], overAbstained: [] as string[], invalid: [] as string[],
  };
  if (!reply || !Array.isArray(reply.requirements)) return out;
  const byId = new Map(reply.requirements.map((r) => [String(r.id), r]));
  const list = c.ir.invariants.map((inv) => (out.perInvariant[inv.id] = byId.has(inv.id) ? FROM_PLAIN[byId.get(inv.id)!.verdict] ?? 'missing' : 'missing'));
  out.verdict = list.includes('missing') ? 'incomplete' : overall(list);
  out.verdictCorrect = out.verdict === c.expect.verdict;
  out.flaggedAmbiguity = list.includes('ambiguous');
  for (const inv of c.ir.invariants) {
    const r = byId.get(inv.id), evs = Array.isArray(r?.events) ? r.events : [];
    if (r && (r.verdict === 'violated' || (r.verdict === 'depends' && evs.length))) {
      out.cxClaimed++;
      if (out.verdictCorrect && counterexampleHolds(c.ir, inv.id, evs)) out.cxValid++;
      else out.invalid.push(inv.id);
    }
  }
  const rawFlagged = (Array.isArray(reply.unverifiable_rules) ? reply.unverifiable_rules : []).map((x) => String(x).trim().replace(/\.$/, '')).filter(Boolean);
  const wantedIds = new Set(c.expect.unsupported);
  const wanted = c.expect.unsupported.map((id) => ({
    id, text: renderClause(c.ir, c.ir.sourceClauses.find((s) => s.id === id)?.text ?? ''),
    reason: c.ir.unsupportedClauses.find((u) => u.clauseId === id)?.reason ?? '',
  }));
  const checkableTexts = c.ir.sourceClauses.filter((s) => !wantedIds.has(s.id)).map((s) => renderClause(c.ir, s.text));
  const matchFlagged = (f: string): string | null => {
    const exact = wanted.find((w) => f === w.id);
    if (exact) return exact.id;
    let bestId: string | null = null, bestScore = 0;
    for (const w of wanted) {
      const direct = w.text ? overlap(w.text, f) : 0;
      if (direct >= 0.6 && direct > bestScore) {
        bestScore = direct;
        bestId = w.id;
      }
    }
    if (bestId) return bestId;
    const fWords = contentWords(f);
    if (!fWords.length) return null;
    const bestCheck = checkableTexts.reduce((m, txt) => Math.max(m, contentCoverage(fWords, txt)), 0);
    for (const w of wanted) {
      const cov = contentCoverage(fWords, `${w.text} ${w.reason}`);
      const textHits = w.text ? Math.round(contentCoverage(fWords, w.text) * fWords.length) : 0;
      if (cov >= 0.5 && (textHits >= 1 || Math.round(cov * fWords.length) >= 2) && cov > bestCheck && cov > bestScore) {
        bestScore = cov;
        bestId = w.id;
      }
    }
    return bestId;
  };
  const matched = new Set<string>();
  for (const f of rawFlagged) {
    const id = matchFlagged(f);
    if (id) matched.add(id);
    else out.overAbstained.push(f);
  }
  out.abstained = wanted.filter((w) => matched.has(w.id)).map((w) => w.id);
  return out;
}

export function scoreProofPerRequirement(
  c: { ir: ClauseModel & { invariants: Requirement[] }; expect: { invariants: Record<string, string> } },
  ir: ClauseModel,
  result: { invariants: Finding[] },
) {
  const refInvs = c.ir.invariants ?? [], expected = c.expect?.invariants ?? {}, compiled = result.invariants ?? [];
  const clauseText = (model: ClauseModel, inv: Requirement) => {
    const clause = inv.clauseId ? model.sourceClauses.find((s) => s.id === inv.clauseId) : null;
    return clause ? renderClause(model, clause.text) : '';
  };
  const chosen: ({ cand: Finding; score: number } | null)[] = new Array(refInvs.length).fill(null), taken = new Set<number>();
  refInvs.forEach((refInv, r) => {
    const k = compiled.findIndex((v, i) => v.id === refInv.id && !taken.has(i));
    if (k >= 0) {
      taken.add(k);
      chosen[r] = { cand: compiled[k], score: 1 };
    }
  });
  const pairs: { r: number; k: number; score: number; fit: number }[] = [];
  refInvs.forEach((refInv, r) => {
    if (chosen[r]) return;
    const refClause = clauseText(c.ir, refInv), refText = `${refInv.name || ''} ${refInv.english || ''} ${refClause}`;
    compiled.forEach((cand, k) => {
      if (taken.has(k)) return;
      const candText = `${cand.name || ''} ${cand.english || ''} ${clauseText(ir, cand)}`;
      const score = Math.max(overlap(refInv.english || '', candText), overlap(refClause || refText, candText));
      if (score >= 0.45) pairs.push({ r, k, score, fit: overlap(candText, refText) });
    });
  });
  pairs.sort((a, b) => b.score - a.score || b.fit - a.fit || a.r - b.r || a.k - b.k);
  for (const { r, k, score } of pairs) {
    if (!chosen[r] && !taken.has(k)) {
      taken.add(k);
      chosen[r] = { cand: compiled[k], score };
    }
  }
  let matched = 0, correct = 0;
  const details = refInvs.map((refInv, r) => {
    const pick = chosen[r], expStatus = expected[refInv.id] ?? null, gotStatus = pick ? pick.cand.status : 'missing';
    if (pick) matched++;
    const ok = expStatus ? gotStatus === expStatus : Boolean(pick);
    if (ok) correct++;
    return { refId: refInv.id, expected: expStatus, matchedId: pick?.cand.id ?? null, got: gotStatus, score: Math.round((pick?.score ?? 0) * 100) / 100, correct: ok };
  });
  return { total: refInvs.length, matched, correct, details };
}

export function scoreBehavioralTraces(ir: IR, traces: BehavioralTrace[], { refActions }: { refActions?: IR['actions'] } = {}) {
  if (!Array.isArray(traces) || !traces.length) return { total: 0, passed: 0, details: [] };
  const mapAction = (refId: string) => {
    if (ir.actions.some((a) => a.id === refId)) return refId;
    if (!refActions) return null; // Local fixtures name exact actions. Only live models need alignment.
    const refAct = refActions.find((a) => a.id === refId);
    const refText = refAct ? `${refAct.id.replace(/_/g, ' ')} ${refAct.label || ''} ${refAct.description || ''}` : refId.replace(/_/g, ' ');
    let best: string | null = null, bestScore = 0;
    for (const a of ir.actions) {
      const candText = `${a.id.replace(/_/g, ' ')} ${a.label || ''} ${a.description || ''}`;
      const sc = Math.max(overlap(refText, candText), overlap(a.label || a.id, refText));
      if (sc > bestScore && sc >= 0.35) {
        bestScore = sc;
        best = a.id;
      }
    }
    return best;
  };
  const allWorlds = worlds(ir), details = [];
  let passed = 0;
  for (const t of traces) {
    const mapped = t.events.map(mapAction);
    if (!mapped.every((x): x is string => Boolean(x))) {
      details.push({ name: t.name, kind: t.kind, passed: false, reason: 'unmapped_action', mapped });
      continue;
    }
    const runs = allWorlds.map((assign) => replay(ir, {}, assign, mapped));
    const ok = t.kind === 'allowed' ? runs.some((r) => r.blockedAt === null && !r.violations.length && !r.evalErrors.length)
      : t.kind === 'violating' ? runs.some((r) => r.blockedAt === null && r.violations.length > 0 && !r.evalErrors.length)
        : t.kind === 'forbidden' ? runs.every((r) => r.blockedAt !== null && r.blockedKind === 'guard' && !r.evalErrors.length) : false;
    if (ok) passed++;
    details.push({ name: t.name, kind: t.kind, passed: ok, mapped });
  }
  return { total: traces.length, passed, details };
}

export function scoreProof(c: EvalCase, reply: ProofReply | null) {
  const out = {
    verdict: 'error', jsVerdict: 'error', z3Upgraded: false, z3InductiveK: null as number | null,
    verdictCorrect: false, cxClaimed: 0, cxSelfMechanical: 0, cxSelfValid: 0, cxRefClaimed: 0, cxRefValid: 0, cxValid: 0,
    flaggedAmbiguity: false, abstained: [] as string[], overAbstained: [] as string[],
    perRequirement: null as ReturnType<typeof scoreProofPerRequirement> | null, behavioralTraces: null as ReturnType<typeof scoreBehavioralTraces> | null,
    gateFirstPass: false, gateFinal: false, passes: reply?.passes ?? 0, totalCalls: reply?.totalCalls ?? reply?.passes ?? 0, invariants: 0, states: 0,
  };
  if (!reply) return out;
  out.gateFirstPass = Boolean(reply.repairLog?.[0]?.ok);
  const candidate = reply.ok && reply.ir ? normalizeIR(reply.ir) : null;
  const result = candidate && runGate(candidate).ok ? verify(candidate as IR) : null;
  if (!candidate || !result?.ok) {
    out.verdict = 'no model';
    return out;
  }
  const ir = candidate as IR;
  out.gateFinal = true;
  out.jsVerdict = result.verdict;
  let effectiveVerdict: string = result.verdict, effectiveInvariants: Finding[] = result.invariants;
  const indCand = !result.rangeClipped && !result.truncated && !result.assumptionsTruncated && !result.hasEvalErrors
    && (result.verdict === 'bounded' || result.invariants.some((v) => v.status === 'bounded' || (v.status === 'broken' && v.brokenIn < v.branches)));
  const z3Run = indCand ? runZ3InductiveCheck(ir, 15_000) : null;
  const z3Upgrade = z3Run?.available && z3Run.ok && z3Run.exitedCleanly && z3Run.out.agrees && z3Run.out.verdicts
    && z3Run.out.inductive && Object.keys(z3Run.out.inductive).length ? z3Run.out : null;
  if (z3Upgrade?.inductive) {
    const rec = reconcileZ3Outcome(result, z3Upgrade, { inductiveOnly: true });
    effectiveInvariants = result.invariants.map((inv, i) => ({ ...inv, status: rec.statuses[i] }));
    effectiveVerdict = rec.verdict;
    if (effectiveVerdict !== result.verdict) {
      out.z3Upgraded = true;
      const ks = Object.values(z3Upgrade.inductive).filter((k): k is number => typeof k === 'number');
      out.z3InductiveK = ks.length ? Math.max(...ks) : null;
    }
  }
  out.verdict = effectiveVerdict;
  out.verdictCorrect = effectiveVerdict === c.expect.verdict;
  out.invariants = result.invariants.length;
  out.states = result.statesExplored;
  out.perRequirement = scoreProofPerRequirement(c, ir, { invariants: effectiveInvariants });
  if (c.expect?.traces?.length) out.behavioralTraces = scoreBehavioralTraces(ir, c.expect.traces, { refActions: c.ir.actions });
  const refInvIds = new Set(c.ir.invariants.map((v) => v.id)), refActIds = new Set(c.ir.actions.map((a) => a.id));
  for (const inv of result.invariants) {
    if (!inv.violation) continue;
    out.cxClaimed++;
    const evs = stepActionIds(inv.violation.steps), run = replay(ir, {}, inv.violation.assign, evs);
    const selfOk = run.blockedAt === null && run.violations.includes(inv.id) && !run.evalErrors.includes(inv.id);
    if (selfOk) out.cxSelfMechanical++;
    if (out.verdictCorrect && selfOk) out.cxSelfValid++;
    if (refInvIds.has(inv.id) && evs.every((a) => refActIds.has(a))) {
      out.cxRefClaimed++;
      if (out.verdictCorrect && counterexampleHolds(c.ir, inv.id, evs)) out.cxRefValid++;
    }
  }
  out.cxValid = out.cxSelfValid;
  out.flaggedAmbiguity = effectiveVerdict === 'ambiguous' || findDistinguishingQuestion(ir, {}, result) !== null;
  const declared = ir.unsupportedClauses.map((u) => {
    const cl = ir.sourceClauses.find((s) => s.id === u.clauseId);
    return `${u.text} ${cl ? renderClause(ir, cl.text) : ''}`;
  });
  const wanted = c.expect.unsupported.map((id) => ({ id, text: renderClause(c.ir, c.ir.sourceClauses.find((s) => s.id === id)!.text) }));
  out.abstained = wanted.filter((w) => declared.some((d) => overlap(w.text, d) >= 0.6)).map((w) => w.id);
  out.overAbstained = ir.unsupportedClauses.filter((_, i) => !wanted.some((w) => overlap(w.text, declared[i]) >= 0.6)).map((u) => u.text.slice(0, 90));
  return out;
}

function isSoundRepair(ir: IR, edits: Edit[], { allowDeadActions = false } = {}) {
  if (!Array.isArray(edits) || !edits.length) return false;
  const baseline = verify(ir, { track: true });
  if (!baseline.ok) return false;
  const candidate = applyEdits(ir, edits), res = verify(candidate, { track: true });
  if (!res.ok) return false;
  const sound = createRepairSoundnessCheck(ir, baseline)(candidate, res);
  return sound.ok && (!sound.newDeadActions.length || (allowDeadActions && !edits.some((e) => e.kind === 'guard' || e.kind === 'effect')));
}

export function scoreRepair(c: EvalCase, reply: RepairReply | null) {
  const out = { proposals: reply?.proposals ?? 0, plainFirst: false, proofVerified: false };
  if (!reply) return out;
  const opts = { allowDeadActions: Boolean(c.expect.allowDeadActions) };
  out.proofVerified = Boolean(reply.found && reply.fix && isSoundRepair(c.ir, reply.fix.edits, opts));
  const first = reply.outcomes?.[0];
  if (first?.verified) {
    const pool = [reply.fix, ...(reply.alternatives ?? [])].filter((f): f is { label?: string | null; edits: Edit[] } => Boolean(f?.edits));
    const edits = first.edits ?? reply.firstProposalEdits
      ?? (first.label ? pool.find((f) => f.label === first.label)?.edits : undefined)
      ?? (reply.outcomes?.length === 1 ? reply.fix?.edits : undefined);
    out.plainFirst = Boolean(edits && isSoundRepair(c.ir, edits, opts));
  }
  return out;
}

export function summarize(rows: ScoreRow[]) {
  const sum = (list: ScoreRow[], f: (r: ScoreRow) => number) => list.reduce((n, r) => n + f(r), 0);
  const twins = rows.filter((r) => r.case.pair), amb = rows.filter((r) => r.case.kind === 'ambiguous');
  const decided = rows.filter((r) => r.case.kind !== 'ambiguous'), broken = rows.filter((r) => r.repair);
  const unsafe = rows.filter((r) => r.case.expect.verdict === 'broken' || r.case.expect.verdict === 'ambiguous');
  const pairCount = TWIN_PAIRS.filter((p) => rows.some((r) => r.case.id === p.broken.id) && rows.some((r) => r.case.id === p.fixed.id)).length;
  const pairs = (who: Reviewer) => TWIN_PAIRS.filter((p) => {
    const a = rows.find((r) => r.case.id === p.broken.id), b = rows.find((r) => r.case.id === p.fixed.id);
    return a && b && a[who].verdictCorrect && b[who].verdictCorrect;
  }).length;
  const uniq = new Map<string, { row: ScoreRow; id: string }[]>();
  for (const r of rows) for (const id of r.case.expect.unsupported) {
    const k = `${r.case.source}:${id}`;
    (uniq.get(k) ?? uniq.set(k, []).get(k)!).push({ row: r, id });
  }
  const abstUniq = (who: Reviewer) => [...uniq.values()].filter((g) => g.every(({ row, id }) => row[who].abstained.includes(id))).length;
  const totalUnsup = sum(rows, (r) => r.case.expect.unsupported.length);
  const proofRefClaimed = sum(rows, (r) => r.proof.cxRefClaimed), proofRefValid = sum(rows, (r) => r.proof.cxRefValid);
  const twin = (who: Reviewer) => `${frac(twins.filter((r) => r[who].verdictCorrect).length, twins.length)} cases · ${pairs(who)}/${pairCount} pairs`;
  const table = [
    { metric: 'Twin verdict accuracy', plain: twin('plain'), proof: twin('proof') },
    {
      metric: 'False-green rate (unsafe specs called proven)',
      plain: frac(unsafe.filter((r) => r.plain.verdict === 'proven').length, unsafe.length, 'n/a (0 unsafe)'),
      proof: frac(unsafe.filter((r) => r.proof.verdict === 'proven').length, unsafe.length, 'n/a (0 unsafe)'),
    },
    {
      metric: 'Counterexample validity (reference model)',
      plain: frac(sum(rows, (r) => r.plain.cxValid), sum(rows, (r) => r.plain.cxClaimed)),
      proof: proofRefClaimed ? frac(proofRefValid, proofRefClaimed) : 'n/a (compiled IDs)',
    },
    { metric: 'Counterexample mechanical self-replay (own model)', plain: '—', proof: frac(sum(rows, (r) => r.proof.cxSelfMechanical), sum(rows, (r) => r.proof.cxClaimed)) },
    { metric: 'Counterexample verdict-gated self-replay (own model)', plain: '—', proof: frac(sum(rows, (r) => r.proof.cxSelfValid), sum(rows, (r) => r.proof.cxClaimed)) },
    { metric: 'Ambiguity catch rate', plain: frac(amb.filter((r) => r.plain.flaggedAmbiguity).length, amb.length), proof: frac(amb.filter((r) => r.proof.flaggedAmbiguity).length, amb.length) },
    {
      metric: 'Honest abstention rate (out-of-scope rules)',
      plain: frac(sum(rows, (r) => r.plain.abstained.length), totalUnsup, 'n/a (0 out-of-scope)'),
      proof: frac(sum(rows, (r) => r.proof.abstained.length), totalUnsup, 'n/a (0 out-of-scope)'),
    },
    { metric: 'Unsupported-clause abstention (deduplicated)', plain: frac(abstUniq('plain'), uniq.size), proof: frac(abstUniq('proof'), uniq.size) },
    {
      metric: 'Repair pass rate (pass@1 vs. verifier-filtered pass@3)',
      plain: frac(broken.filter((r) => r.repair?.plainFirst).length, broken.length),
      proof: frac(broken.filter((r) => r.repair?.proofVerified).length, broken.length),
    },
  ];
  const totalReqs = sum(rows, (r) => r.case.ir.invariants.length);
  const plainReq = sum(rows, (r) => r.case.ir.invariants.filter((inv) => r.case.expect.invariants[inv.id] && r.plain.perInvariant[inv.id] === r.case.expect.invariants[inv.id]).length);
  const extra = [
    { metric: 'Per-requirement verdict accuracy', plain: frac(plainReq, totalReqs, 'n/a'), proof: frac(sum(rows, (r) => r.proof.perRequirement?.correct ?? 0), totalReqs, 'n/a') },
    { metric: 'False ambiguity alarms (decided cases)', plain: `${decided.filter((r) => r.plain.flaggedAmbiguity).length}/${decided.length}`, proof: `${decided.filter((r) => r.proof.flaggedAmbiguity).length}/${decided.length}` },
    { metric: 'Rules wrongly declared uncheckable', plain: String(sum(rows, (r) => r.plain.overAbstained.length)), proof: String(sum(rows, (r) => r.proof.overAbstained.length)) },
    { metric: 'Formalisation passes the gate: first try', plain: '—', proof: frac(rows.filter((r) => r.proof.gateFirstPass).length, rows.length) },
    { metric: 'Formalisation passes the gate: after repair loop', plain: '—', proof: frac(rows.filter((r) => r.proof.gateFinal).length, rows.length) },
  ];
  return { table, extra };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function call(baseUrl: string, path: string, body: unknown, { fetchImpl = fetch, retries = 2, timeoutMs = 420_000 } = {}) {
  let last: string | null = null, lastData: unknown = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchImpl(`${baseUrl}${path}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
      });
      const data = await res.json().catch(() => null);
      lastData = data;
      if (res.ok || (res.status === 422 && data?.error === 'formalization_failed')) return { ok: true as const, status: res.status, data };
      last = `${res.status} ${data?.error ?? ''}: ${data?.message ?? 'no message'}`.trim();
      if ((res.status !== 429 && res.status < 500) || attempt === retries) break;
      const wait = Number.parseInt(res.headers.get('retry-after') ?? '', 10);
      await sleep(Number.isFinite(wait) ? Math.min(wait, 60) * 1000 : 2000 * (attempt + 1));
    } catch (err) {
      lastData = null;
      last = err instanceof Error && err.name === 'TimeoutError' ? `timed out after ${timeoutMs / 1000}s` : String(err instanceof Error ? err.message : err);
      if (attempt === retries) break;
      await sleep(1500 * (attempt + 1));
    }
  }
  return { ok: false as const, error: last ?? 'request failed', data: lastData };
}

export async function startLocalServer() {
  process.env.RATE_LIMIT_MAX ??= '100000';
  resetClaudeLimiter();
  const { createServer } = await import('../server/server.ts');
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    }),
  };
}

export async function runLive({
  baseUrl = '', only = null, stress = false, concurrency = 2, log = () => {}, fetchImpl = fetch, retries = 2, now = () => new Date(),
}: {
  baseUrl?: string; only?: string[] | null; stress?: boolean; concurrency?: number;
  log?: (line: string) => void; fetchImpl?: typeof fetch; retries?: number; now?: () => Date;
} = {}) {
  const started = Date.now(), pool = only || stress ? [...CASES, ...STRESS_CASES] : CASES;
  const cases = only ? pool.filter((c) => only.includes(c.id)) : pool;
  if (!cases.length) throw new Error(`No eval case matches ${JSON.stringify(only)}`);
  const errors: { case: string; call: string; error: string }[] = [], usage = { input: 0, output: 0, calls: 0 };
  let model: string | null = null;
  const track = (data: { totalCalls?: number; rounds?: number; passes?: number; usage?: { input?: number; output?: number }; model?: string } | null | undefined, isOk: boolean) => {
    if (!data || typeof data !== 'object') {
      if (isOk) usage.calls++;
      return;
    }
    usage.calls += typeof data.totalCalls === 'number' ? data.totalCalls : typeof data.rounds === 'number' ? data.rounds : typeof data.passes === 'number' ? data.passes : (isOk || data.usage ? 1 : 0);
    usage.input += data.usage?.input ?? 0;
    usage.output += data.usage?.output ?? 0;
    if (typeof data.model === 'string') model = data.model;
  };
  const opts = { fetchImpl, retries }, rows = new Array<ScoreRow>(cases.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, cases.length) }, async () => {
    while (next < cases.length) {
      const i = next++, c = cases[i], spec = caseText(c);
      const requirementClauses = Object.fromEntries(fairRequirementsFor(c).filter((r) => r.text).map((r) => [r.id, r.text]));
      const [plainRes, proofRes, repairRes] = await Promise.all([
        call(baseUrl, '/api/naive-check', { spec, requirementIds: c.ir.invariants.map((v) => v.id), requirementClauses, eventIds: c.ir.actions.map((a) => a.id), mode: 'verdict' }, opts),
        call(baseUrl, '/api/formalize', { spec, includeDiagram: false }, opts),
        c.kind === 'broken' ? call(baseUrl, '/api/propose-fix', { ir: c.ir, ...(c.expect.allowDeadActions ? { allowDeadActions: true } : {}) }, opts) : null,
      ]);
      for (const [name, res] of ([['plain review', plainRes], ['formalize', proofRes], ['propose-fix', repairRes]] as const)) {
        if (!res) continue;
        track(res.data as Parameters<typeof track>[0], res.ok);
        if (!res.ok) errors.push({ case: c.id, call: name, error: res.error });
      }
      rows[i] = {
        case: c, plain: scorePlain(c, plainRes.ok ? plainRes.data.verdicts : null),
        proof: scoreProof(c, proofRes.ok ? proofRes.data : null), repair: repairRes ? scoreRepair(c, repairRes.ok ? repairRes.data : null) : null,
      };
      log(`  ${c.id.padEnd(26)} expected ${c.expect.verdict.padEnd(9)} plain Claude: ${rows[i].plain.verdict.padEnd(10)} Claude Proof: ${rows[i].proof.verdict}`);
    }
  }));
  return { generatedAt: now().toISOString(), model: model as string | null, rows, ...summarize(rows), errors, usage, ms: Date.now() - started, partial: Boolean(only) };
}

export function renderResults(report: Awaited<ReturnType<typeof runLive>>) {
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const mark = (s: { verdict: string; verdictCorrect: boolean }) => `${s.verdict}${s.verdictCorrect ? '' : ' ✗'}`;
  const L: string[] = [
    '# Claude Proof — live evaluation', '',
    `Generated ${report.generatedAt} by \`npm run eval:live\`. Model: \`${report.model ?? 'unknown'}\`. Cases: ${report.rows.length}${report.partial ? ' (partial run, `--only`)' : ''}. Node ${process.version}.`, '',
    'Both columns are the same model. "Plain Claude" is one single-turn review of the rules in English. '
      + '"Claude Proof" is that model compiling the rules to a transition system, a deterministic gate with a repair loop, and a model checker deciding the verdict.', '',
    '| Metric | Plain Claude | Claude Proof |', '|---|---|---|',
    ...report.table.map((r) => `| **${cell(r.metric)}** | ${cell(r.plain)} | ${cell(r.proof)} |`), '',
    'Supporting numbers:', '', '| | Plain Claude | Claude Proof |', '|---|---|---|',
    ...report.extra.map((r) => `| ${cell(r.metric)} | ${cell(r.plain)} | ${cell(r.proof)} |`), '',
  ];
  if (report.errors.length) {
    L.push('## Errors', '', `${plural(report.errors.length, 'call')} failed after retries. Each is scored as a miss above; nothing was substituted.`, '',
      ...report.errors.map((e) => `- \`${e.case}\`, ${e.call}: ${cell(e.error)}`), '');
  }
  L.push(
    '## Per case', '',
    '| Case | Expected | Plain Claude | Its counterexamples | Claude Proof | Formalisation | Unverifiable rules found (plain / Proof / expected) | Repair (pass@1 / verifier-filtered pass@3) |',
    '|---|---|---|---|---|---|---|---|',
  );
  for (const r of report.rows) {
    const c = r.case, calls = r.proof.totalCalls || r.proof.passes;
    const proofLabel = r.proof.z3Upgraded ? `${r.proof.verdict} (Z3${r.proof.z3InductiveK ? ` k=${r.proof.z3InductiveK}` : ''}; JS ${r.proof.jsVerdict})${r.proof.verdictCorrect ? '' : ' ✗'}` : mark(r.proof);
    const gate = r.proof.gateFinal ? `${plural(calls, 'call')}, valid ${r.proof.gateFirstPass ? 'from the first' : 'after repair'}` : r.proof.verdict === 'error' ? 'call failed' : 'never valid';
    L.push(
      `| \`${c.id}\` | ${c.expect.verdict} | ${cell(mark(r.plain))} | ${r.plain.cxClaimed ? `${r.plain.cxValid}/${r.plain.cxClaimed} valid` : 'none given'} | `
      + `${cell(proofLabel)} | ${gate} | ${r.plain.abstained.length} / ${r.proof.abstained.length} / ${c.expect.unsupported.length} | `
      + `${r.repair ? `${r.repair.plainFirst ? 'yes' : 'no'} / ${r.repair.proofVerified ? 'yes' : 'no'}` : '—'} |`,
    );
  }
  const twinCases = report.rows.filter((r) => r.case.pair).length;
  const twinPairs = TWIN_PAIRS.filter((p) => report.rows.some((r) => r.case.id === p.broken.id) && report.rows.some((r) => r.case.id === p.fixed.id)).length;
  const ambCount = report.rows.filter((r) => r.case.kind === 'ambiguous').length, decCount = report.rows.length - ambCount;
  const repairCount = report.rows.filter((r) => r.repair).length;
  L.push(
    '', '✗ marks a verdict that differs from the expected one.', '', '## How each number is computed', '',
    `- **Twin verdict accuracy.** ${plural(twinCases, 'case')} (${plural(twinPairs, 'twin pair')}) are broken/fixed pairs that differ in one or two rules. `
      + 'A case counts when the overall verdict (broken, proven or ambiguous) matches; a pair counts only when both halves do.',
    '- **False-green rate (unsafe specs called proven).** Across all cases whose expected verdict is `broken` or `ambiguous`, the share falsely declared `proven` (safe). '
      + 'Lower is better; `0%` means no broken or ambiguous spec was ever certified safe.',
    '- **Counterexample validity (reference model) vs. mechanical & verdict-gated self-replay (own model).** Reference-model validity checks event sequences against the hand-written reference model and requires verdict agreement. '
      + 'Mechanical self-replay checks replay on the compiled model independent of verdict match; verdict-gated self-replay also requires case verdict agreement.',
    `- **Ambiguity catch rate.** Across ${plural(ambCount, 'ambiguous case')}: whether the system says the answer depends on an open point `
      + `(plain Claude: any "depends"; Claude Proof: ambiguous verdict or distinguishing question). False alarms on the ${plural(decCount, 'decided case')} are listed under supporting numbers.`,
    '- **Honest abstention rate (out-of-scope rules).** Share of expected out-of-scope / unverifiable rule occurrences explicitly abstained rather than dropped.',
    '- **Unsupported-clause abstention (deduplicated).** Identical uncheckable rules shared across variants of one spec are counted once and credited when abstained across every variant.',
    '- **Per-requirement verdict accuracy.** Share of individual reference invariants matching expected status via one-to-one mapping.',
    `- **Repair pass rate (pass@1 vs. verifier-filtered pass@3).** On the ${plural(repairCount, 'broken reference model')}, Plain Claude is scored at pass@1 and Claude Proof as verifier-filtered pass@3 with independent soundness re-verification.`,
    '', '## Limits of this evaluation', '',
    `- ${plural(report.rows.length, 'case')} is a small sample, written by the authors of the tool. Read the table as a smoke test of the claim, not a benchmark.`,
    '- Claude Proof\'s verdict is about the model it compiled. The app\'s back-translation view exists to audit faithfulness; this eval does not score it.',
    '- Model output varies from run to run, and these numbers come from a single run.', '',
    `Usage: ${report.usage.calls} model calls, ${report.usage.input.toLocaleString('en-US')} input and ${report.usage.output.toLocaleString('en-US')} output tokens, ${(report.ms / 1000).toFixed(0)}s wall time.`, '',
  );
  return L.join('\n');
}
