// Claude Proof — live evaluation: plain Claude vs Claude Proof.
//
// Both systems are given the same rules in English and are reached through the
// app's own HTTP endpoints, so what is measured is what a user gets:
//
//   plain Claude   POST /api/naive-check (mode "verdict"): one single-turn
//                  review, no model checker. Its verdicts and counterexamples
//                  are scored by replaying them on the reference model.
//   Claude Proof   POST /api/formalize: English -> IR through the gate and the
//                  repair loop, then the model checker decides.
//   repair         POST /api/propose-fix on each broken reference model. Plain
//                  Claude is credited when its first proposal, taken as
//                  written, proves every invariant; Claude Proof when a
//                  proposal that survives the checker is returned.
//
// Nothing here is simulated: a call that fails is reported as an error and
// scored as a miss.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { IR, InvariantDef, Edit } from '../shared/types.ts';
import type { EvalCase, BehavioralTrace } from './cases.ts';
import { CASES, TWIN_PAIRS, caseText } from './cases.ts';
import { STRESS_CASES } from './stress-cases.ts';
import { normalizeIR, renderClause } from '../shared/ir.ts';
import { applyEdits, checkVacuity, findDistinguishingQuestion, findNewDeadActions, replay, verify } from '../shared/solver.ts';
import { reconcile, type BackendResult, type ReconcileVerdict } from '../shared/algebra.ts';
import { generateZ3 } from '../shared/codegen.ts';
import { runGate } from '../shared/gate.ts';
import { resetClaudeLimiter } from '../server/lib/ratelimit.ts';
import { findPython, runPython } from '../scripts/python-env.ts';

interface PlainReview {
  requirements: { id: string; verdict: string; events?: string[]; depends_on?: string; explanation?: string }[];
  unverifiable_rules?: string[];
}
interface ProofReply { ok: boolean; ir?: unknown; passes?: number; totalCalls?: number; repairLog?: { ok?: boolean }[]; error?: string }
interface RepairReply {
  proposals?: number;
  found?: boolean;
  fix?: { label?: string | null; edits: Edit[] } | null;
  alternatives?: { label?: string | null; edits: Edit[] }[];
  firstProposalEdits?: Edit[] | null;
  outcomes?: { label?: string; verified: boolean; edits?: Edit[] }[];
}
type ScoreRow = { case: EvalCase; plain: ReturnType<typeof scorePlain>; proof: ReturnType<typeof scoreProof>; repair: ReturnType<typeof scoreRepair> | null };
type Reviewer = 'plain' | 'proof';
const FROM_PLAIN: Record<string, string> = { holds: 'proven', violated: 'broken', depends: 'ambiguous' };

const words = (s: unknown) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter((w) => w && !/^\d/.test(w));

const ABSTENTION_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'its', 'their', 'any', 'all', 'not',
  'must', 'may', 'should', 'can', 'will', 'shall', 'only', 'when', 'while', 'than', 'there',
  'has', 'have', 'does', 'per', 'into', 'within', 'about', 'outside', 'model', 'rule', 'rules',
  'state', 'system', 'check', 'checked', 'cannot', 'being', 'are', 'was', 'were',
]);

function stemWord(w: string): string {
  if (w.length >= 6 && w.endsWith('ing')) return w.slice(0, -3);
  if (w.length >= 5 && w.endsWith('es')) return w.slice(0, -2);
  if (w.length >= 5 && w.endsWith('s')) return w.slice(0, -1);
  return w;
}

function contentWords(s: string): string[] {
  return [...new Set(words(s).filter((w) => w.length >= 3 && !ABSTENTION_STOP_WORDS.has(w)).map(stemWord))];
}

function contentCoverage(needleWords: string[], haystack: string): number {
  if (!needleWords.length) return 0;
  const have = new Set(contentWords(haystack));
  return needleWords.filter((w) => have.has(w)).length / needleWords.length;
}

/** Pair each invariant ID with its verbatim clause text already present in `caseText(c)` (zero leaked metadata). */
export function fairRequirementsFor(c: Pick<EvalCase, 'ir'>): { id: string; text: string }[] {
  return c.ir.invariants.map((inv) => {
    const clause = inv.clauseId ? c.ir.sourceClauses.find((s) => s.id === inv.clauseId) : null;
    return { id: inv.id, text: clause ? renderClause(c.ir, clause.text) : '' };
  });
}

/** Share of the words of `wanted` that also occur in `candidate`. */
export function overlap(wanted: string, candidate: string) {
  const need = words(wanted);
  if (!need.length) return 0;
  const have = new Set(words(candidate));
  return need.filter((w) => have.has(w)).length / need.length;
}

/** Every yes/no assignment of the assumptions the reference model leaves open. */
function worlds(ir: IR) {
  const open = ir.assumptions.filter((a) => a.defaultState === 'unknown').map((a) => a.id);
  return Array.from({ length: 2 ** open.length }, (_, n) => Object.fromEntries(open.map((id, i: number) => [id, Boolean((n >> i) & 1)])));
}

/** Does this event sequence run on the reference model and violate the invariant, in some reading? */
export function counterexampleHolds(ir: IR, invariantId: string, eventIds: unknown) {
  if (!Array.isArray(eventIds)) return false;
  return worlds(ir).some((assign) => {
    const run = replay(ir, {}, assign, eventIds.map(String));
    return run.blockedAt === null && run.violations.includes(invariantId);
  });
}

const overall = (list: string[]) => (list.includes('broken') ? 'broken' : list.includes('ambiguous') ? 'ambiguous' : 'proven');

/**
 * Score plain Claude's structured review of one case.
 * `reply` is the `verdicts` object of /api/naive-check, or null when the call failed.
 */
export function scorePlain(c: EvalCase, reply: PlainReview | null) {
  const out = { verdict: 'error', verdictCorrect: false, perInvariant: {} as Record<string, string>, cxClaimed: 0, cxValid: 0, flaggedAmbiguity: false, abstained: [] as string[], overAbstained: [] as string[], invalid: [] as string[] };
  if (!reply || !Array.isArray(reply.requirements)) return out;
  const byId = new Map(reply.requirements.map((r) => [String(r.id), r]));
  const list = [];
  for (const inv of c.ir.invariants) {
    const r = byId.get(inv.id);
    const said = r ? FROM_PLAIN[r.verdict] ?? 'missing' : 'missing';
    out.perInvariant[inv.id] = said;
    list.push(said);
  }
  out.verdict = list.includes('missing') ? 'incomplete' : overall(list);
  out.verdictCorrect = out.verdict === c.expect.verdict;
  out.flaggedAmbiguity = list.includes('ambiguous');
  for (const inv of c.ir.invariants) {
    const r = byId.get(inv.id);
    if (!r) continue;
    const events = Array.isArray(r.events) ? r.events : [];
    // A counterexample is claimed by every "violated", and by a "depends" that gives one.
    // Credit requires both replay validity on the reference model AND verdict agreement.
    if (r.verdict === 'violated' || (r.verdict === 'depends' && events.length)) {
      out.cxClaimed++;
      if (out.verdictCorrect && counterexampleHolds(c.ir, inv.id, events)) out.cxValid++;
      else out.invalid.push(inv.id);
    }
  }
  const rawFlagged = (Array.isArray(reply.unverifiable_rules) ? reply.unverifiable_rules : [])
    .map((x) => String(x).trim().replace(/\.$/, ''))
    .filter(Boolean);
  const wantedIds = new Set(c.expect.unsupported);
  const wanted = c.expect.unsupported.map((id) => ({
    id,
    text: renderClause(c.ir, c.ir.sourceClauses.find((s) => s.id === id)?.text ?? ''),
    reason: c.ir.unsupportedClauses.find((u) => u.clauseId === id)?.reason ?? '',
  }));
  const checkableTexts = c.ir.sourceClauses
    .filter((s) => !wantedIds.has(s.id))
    .map((s) => renderClause(c.ir, s.text));

  const matchFlaggedToWanted = (f: string): string | null => {
    for (const w of wanted) {
      if (f === w.id) return w.id;
    }
    let bestId: string | null = null;
    let bestScore = 0;
    for (const w of wanted) {
      if (!w.text) continue;
      const direct = overlap(w.text, f);
      if (direct >= 0.6 && direct > bestScore) {
        bestScore = direct;
        bestId = w.id;
      }
    }
    if (bestId) return bestId;
    const fWords = contentWords(f);
    if (!fWords.length) return null;
    const bestCheckable = checkableTexts.reduce((m, txt) => Math.max(m, contentCoverage(fWords, txt)), 0);
    for (const w of wanted) {
      const textCov = w.text ? contentCoverage(fWords, w.text) : 0;
      const combinedCov = contentCoverage(fWords, `${w.text} ${w.reason}`);
      const textHits = w.text ? Math.round(textCov * fWords.length) : 0;
      const combinedHits = Math.round(combinedCov * fWords.length);
      // Require strong coverage of the concise paraphrase (at least half its content words,
      // with at least 1 hit in the clause text or 2 in clause+reason) AND strictly higher
      // specificity than any checkable rule in the spec.
      if (combinedCov >= 0.5 && (textHits >= 1 || combinedHits >= 2) && combinedCov > bestCheckable && combinedCov > bestScore) {
        bestScore = combinedCov;
        bestId = w.id;
      }
    }
    return bestId;
  };

  const matchedWanted = new Set<string>();
  const overAbstained: string[] = [];
  for (const f of rawFlagged) {
    const matchedId = matchFlaggedToWanted(f);
    if (matchedId) matchedWanted.add(matchedId);
    else overAbstained.push(f);
  }
  out.abstained = wanted.filter((w) => matchedWanted.has(w.id)).map((w) => w.id);
  out.overAbstained = overAbstained;
  return out;
}

/**
 * Map compiled IR invariants back to each reference requirement in `c.ir.invariants`
 * and score per-requirement verdict accuracy independently of the overall case verdict.
 *
 * The mapping is one-to-one: a compiled invariant answers for at most one
 * requirement. Exact id matches are claimed first; the rest are paired
 * greedily, best word-overlap first (over invariant name/english + source
 * clause, at least 0.45; ties go to the tighter fit). So one broad compiled invariant can never collect
 * credit for two distinct requirements; the second one is reported `missing`.
 */
type ClauseModel = Pick<IR, 'params' | 'sourceClauses'>;
type Requirement = Pick<InvariantDef, 'id' | 'name' | 'english'> & { clauseId?: string };
type Finding = Requirement & { status: string };
export function scoreProofPerRequirement(
  c: { ir: ClauseModel & { invariants: Requirement[] }; expect: { invariants: Record<string, string> } },
  ir: ClauseModel,
  result: { invariants: Finding[] },
) {
  const refInvs = c.ir.invariants ?? [];
  const expected = c.expect?.invariants ?? {};
  const compiled = result.invariants ?? [];
  const clauseText = (model: ClauseModel, inv: Requirement) => {
    const clause = inv.clauseId ? model.sourceClauses.find((s) => s.id === inv.clauseId) : null;
    return clause ? renderClause(model, clause.text) : '';
  };

  const chosen = new Array<{ cand: Finding; score: number } | null>(refInvs.length).fill(null); // ref index -> { cand, score }
  const taken = new Set(); // compiled indexes already answering for a requirement
  refInvs.forEach((refInv, r) => {
    const k = compiled.findIndex((v, i) => v.id === refInv.id && !taken.has(i));
    if (k >= 0) { taken.add(k); chosen[r] = { cand: compiled[k], score: 1 }; }
  });

  const pairs: { r: number; k: number; score: number; fit: number }[] = [];
  refInvs.forEach((refInv, r) => {
    if (chosen[r]) return;
    const refClause = clauseText(c.ir, refInv);
    const refText = `${refInv.name || ''} ${refInv.english || ''} ${refClause}`;
    compiled.forEach((cand, k) => {
      if (taken.has(k)) return;
      const candText = `${cand.name || ''} ${cand.english || ''} ${clauseText(ir, cand)}`;
      const score = Math.max(overlap(refInv.english || '', candText), overlap(refClause || refText, candText));
      // overlap() asks how much of the requirement the candidate covers, so a broader candidate
      // ties with an exact one. The reverse overlap breaks that tie in favour of the tighter fit.
      if (score >= 0.45) pairs.push({ r, k, score, fit: overlap(candText, refText) });
    });
  });
  pairs.sort((a, b) => b.score - a.score || b.fit - a.fit || a.r - b.r || a.k - b.k);
  for (const { r, k, score } of pairs) {
    if (chosen[r] || taken.has(k)) continue;
    taken.add(k);
    chosen[r] = { cand: compiled[k], score };
  }

  const details: { refId: string; expected: string | null; matchedId: string | null; got: string; score: number; correct: boolean }[] = [];
  let matched = 0;
  let correct = 0;
  refInvs.forEach((refInv, r) => {
    const pick = chosen[r];
    const expStatus = expected[refInv.id] ?? null;
    const gotStatus = pick ? pick.cand.status : 'missing';
    if (pick) matched++;
    const ok = expStatus ? gotStatus === expStatus : Boolean(pick);
    if (ok) correct++;
    details.push({
      refId: refInv.id,
      expected: expStatus,
      matchedId: pick ? pick.cand.id : null,
      got: gotStatus,
      score: Math.round((pick?.score ?? 0) * 100) / 100,
      correct: ok,
    });
  });
  return { total: refInvs.length, matched, correct, details };
}

/**
 * Independently check a compiled IR against authored behavioral traces (using an
 * explicit or word-overlap action mapping from reference event ids to compiled action ids):
 *  - kind 'allowed': executable in at least one assumption world without violating any invariant or eval error
 *  - kind 'forbidden': blocked by a guard (never domain clipping or eval fault) in every world, with zero eval errors
 *  - kind 'violating': executable and triggers an invariant violation in at least one world, with zero eval errors
 */
export function scoreBehavioralTraces(ir: IR, traces: BehavioralTrace[], { refActions = [] }: { refActions?: IR['actions'] } = {}) {
  if (!Array.isArray(traces) || !traces.length) return { total: 0, passed: 0, details: [] };
  const mapAction = (refId: string) => {
    if (ir.actions.some((a) => a.id === refId)) return refId;
    const refAct = refActions.find((a) => a.id === refId);
    const refText = refAct ? `${refAct.id.replace(/_/g, ' ')} ${refAct.label || ''} ${refAct.description || ''}` : refId.replace(/_/g, ' ');
    let best = null;
    let bestScore = 0;
    for (const a of ir.actions) {
      const candText = `${a.id.replace(/_/g, ' ')} ${a.label || ''} ${a.description || ''}`;
      const sc = Math.max(overlap(refText, candText), overlap(a.label || a.id, refText));
      if (sc > bestScore && sc >= 0.35) { bestScore = sc; best = a.id; }
    }
    return best;
  };
  const allWorlds = worlds(ir);
  const details = [];
  let passed = 0;
  for (const t of traces) {
    const mapped = t.events.map(mapAction);
    if (!mapped.every((x): x is string => Boolean(x))) {
      details.push({ name: t.name, kind: t.kind, passed: false, reason: 'unmapped_action', mapped });
      continue;
    }
    const runs = allWorlds.map((assign) => replay(ir, {}, assign, mapped));
    let ok = false;
    if (t.kind === 'allowed') {
      ok = runs.some((r) => r.blockedAt === null && r.violations.length === 0 && r.evalErrors.length === 0);
    } else if (t.kind === 'violating') {
      ok = runs.some((r) => r.blockedAt === null && r.violations.length > 0 && r.evalErrors.length === 0);
    } else if (t.kind === 'forbidden') {
      ok = runs.every((r) => r.blockedAt !== null && r.blockedKind === 'guard' && r.evalErrors.length === 0);
    }
    if (ok) passed++;
    details.push({ name: t.name, kind: t.kind, passed: ok, mapped });
  }
  return { total: traces.length, passed, details };
}

function hasInductiveUpgradeCandidate(result: Extract<ReturnType<typeof verify>, { ok: true }>) {
  if (result.rangeClipped || result.truncated || result.assumptionsTruncated || result.hasEvalErrors) return false;
  return result.verdict === 'bounded'
    || result.invariants.some((v) => v.status === 'bounded' || (v.status === 'broken' && v.brokenIn < v.branches));
}

function tryZ3InductiveUpgrade(ir: IR, result: Extract<ReturnType<typeof verify>, { ok: true }>) {
  if (!hasInductiveUpgradeCandidate(result)) return null;
  const py = findPython();
  if (!py?.z3) return null;
  const dir = mkdtempSync(path.join(tmpdir(), 'claude-proof-live-z3-'));
  try {
    writeFileSync(path.join(dir, 'model_z3.py'), generateZ3(ir));
    const r = runPython(py, ['model_z3.py', '--inductive'], { cwd: dir, timeout: 15_000 });
    if (!r.ok) return null;
    const m = /^RESULT (.*)$/m.exec(r.stdout);
    if (!m) return null;
    const out = JSON.parse(m[1]) as { agrees?: boolean; verdicts?: Record<string, ReconcileVerdict>; inductive?: Record<string, number> };
    if (!out.agrees || !out.verdicts || !out.inductive || !Object.keys(out.inductive).length) return null;
    return { verdicts: out.verdicts, inductive: out.inductive };
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Score Claude Proof on one case.
 * `reply` is the body of /api/formalize, or null when the call failed.
 */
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
  if (!reply.ok || !reply.ir) { out.verdict = 'no model'; return out; }

  // Trust nothing: the returned model goes through the gate again here.
  const candidate = normalizeIR(reply.ir);
  const gate = runGate(candidate);
  if (!gate.ok) { out.verdict = 'no model'; return out; }
  const ir = candidate as IR;
  const result = verify(ir);
  if (!result.ok) { out.verdict = 'no model'; return out; }
  out.gateFinal = true;
  out.jsVerdict = result.verdict;
  let effectiveVerdict: string = result.verdict;
  let effectiveInvariants: Finding[] = result.invariants;
  const z3Upgrade = hasInductiveUpgradeCandidate(result) ? tryZ3InductiveUpgrade(ir, result) : null;
  if (z3Upgrade) {
    effectiveInvariants = result.invariants.map((inv) => {
      const z3v = z3Upgrade.verdicts[inv.id];
      const isInd = Object.hasOwn(z3Upgrade.inductive, inv.id);
      if (!z3v || !isInd) return inv;
      const invPartiallyBroken = inv.status === 'broken' && inv.brokenIn < inv.branches;
      const rec = reconcile([
        {
          backend: 'js-bfs',
          verdict: inv.status as ReconcileVerdict,
          basis: result.exhaustive ? 'exhaustive' : 'bounded',
          ...(invPartiallyBroken ? { partiallyBroken: true } : {}),
          ...(inv.violation ? { witness: inv.violation.steps } : {}),
        },
        { backend: 'z3-kinduction', verdict: z3v, basis: 'inductive' },
      ]);
      return { ...inv, status: rec.verdict };
    });
    const invStatuses = effectiveInvariants.map((v) => v.status);
    if (invStatuses.includes('disagreement')) {
      effectiveVerdict = 'disagreement';
    } else {
      const z3Overall: ReconcileVerdict = invStatuses.includes('broken') ? 'broken'
        : invStatuses.includes('ambiguous') ? 'ambiguous'
          : invStatuses.includes('incomplete') ? 'incomplete'
            : invStatuses.includes('bounded') ? 'bounded'
              : 'proven';
      const brokenInvs = result.invariants.filter((v) => v.status === 'broken');
      const overallPartiallyBroken = result.verdict === 'broken' && brokenInvs.length > 0 && brokenInvs.every((v) => v.brokenIn < v.branches);
      const overallRec = reconcile([
        {
          backend: 'js-bfs',
          verdict: result.verdict as ReconcileVerdict,
          basis: result.exhaustive ? 'exhaustive' : 'bounded',
          ...(overallPartiallyBroken ? { partiallyBroken: true } : {}),
        } as BackendResult,
        {
          backend: 'z3-kinduction',
          verdict: z3Overall,
          basis: (z3Overall === 'proven' || z3Overall === 'ambiguous') ? 'inductive' : 'bounded',
        } as BackendResult,
      ]);
      effectiveVerdict = overallRec.verdict;
    }
    if (effectiveVerdict !== result.verdict) {
      out.z3Upgraded = true;
      const ks = Object.values(z3Upgrade.inductive).filter((k) => typeof k === 'number');
      out.z3InductiveK = ks.length ? Math.max(...ks) : null;
    }
  }
  out.verdict = effectiveVerdict;
  out.verdictCorrect = effectiveVerdict === c.expect.verdict;
  out.invariants = result.invariants.length;
  out.states = result.statesExplored;
  out.perRequirement = scoreProofPerRequirement(c, ir, { invariants: effectiveInvariants });
  if (Array.isArray(c.expect?.traces) && c.expect.traces.length) {
    out.behavioralTraces = scoreBehavioralTraces(ir, c.expect.traces, { refActions: c.ir.actions });
  }
  const refInvIds = new Set(c.ir.invariants.map((v) => v.id));
  const refActionIds = new Set(c.ir.actions.map((a) => a.id));
  for (const inv of result.invariants) {
    if (!inv.violation) continue;
    out.cxClaimed++;
    const events = inv.violation.steps.map((s) => s.actionId).filter((id): id is string => id !== null);
    const run = replay(ir, {}, inv.violation.assign, events);
    const replaysOnOwnModel = run.blockedAt === null && run.violations.includes(inv.id) && !run.evalErrors.includes(inv.id);
    // Mechanical self-replay consistency (independent of whether the case verdict matched).
    if (replaysOnOwnModel) out.cxSelfMechanical++;
    // Verdict-gated self-replay consistency (on the compiled model, gated on verdict agreement).
    if (out.verdictCorrect && replaysOnOwnModel) {
      out.cxSelfValid++;
    }
    // Reference-model witness validity when the compiled IR shares reference vocabulary.
    if (refInvIds.has(inv.id) && events.every((a) => refActionIds.has(a))) {
      out.cxRefClaimed++;
      if (out.verdictCorrect && counterexampleHolds(c.ir, inv.id, events)) out.cxRefValid++;
    }
  }
  out.cxValid = out.cxSelfValid;
  out.flaggedAmbiguity = effectiveVerdict === 'ambiguous' || findDistinguishingQuestion(ir, {}, result) !== null;

  const declared = ir.unsupportedClauses.map((u) => {
    const clause = ir.sourceClauses.find((s) => s.id === u.clauseId);
    return `${u.text} ${clause ? renderClause(ir, clause.text) : ''}`;
  });
  const wanted = c.expect.unsupported.map((id) => ({ id, text: renderClause(c.ir, c.ir.sourceClauses.find((s) => s.id === id)!.text) }));
  out.abstained = wanted.filter((w) => declared.some((d) => overlap(w.text, d) >= 0.6)).map((w) => w.id);
  out.overAbstained = ir.unsupportedClauses
    .filter((u, i) => !wanted.some((w) => overlap(w.text, declared[i]) >= 0.6))
    .map((u) => u.text.slice(0, 90));
  return out;
}

function isSoundRepair(ir: IR, edits: Edit[], { allowDeadActions = false } = {}) {
  if (!Array.isArray(edits) || !edits.length) return false;
  const baseVac = checkVacuity(ir);
  if (!baseVac.result) return false;
  const repaired = applyEdits(ir, edits);
  const candVac = checkVacuity(repaired);
  const res = candVac.result;
  if (!res?.ok || res.verdict !== 'proven' || !res.exhaustive || !res.complete || res.truncated || res.rangeClipped || res.hasEvalErrors) return false;
  if (!res.branches.some((b) => b.states > 1 || b.transitions > 0)) return false;
  const baseDeadAssigns = baseVac.result.branches.filter((b) => b.states <= 1 && b.transitions === 0).map((b) => b.assign);
  const wasDead = (assign: Record<string, boolean>) => baseDeadAssigns.some((a) => Object.keys(assign).every((k) => a[k] === assign[k]));
  if (res.branches.some((b) => b.states <= 1 && b.transitions === 0 && !wasDead(b.assign))) return false;
  const baseVacInvs = new Set(baseVac.issues.filter((i) => i.code === 'vacuous_invariant').map((i) => i.target));
  if (candVac.issues.some((i) => i.code === 'vacuous_invariant' && !baseVacInvs.has(i.target))) return false;
  const dead = findNewDeadActions(ir, baseVac.result, res);
  const rewritesRules = edits.some((e) => e.kind === 'guard' || e.kind === 'effect');
  if (dead.length > 0 && (!allowDeadActions || rewritesRules)) return false;
  return true;
}

/** Score the repair call on one broken case. `reply` is the body of /api/propose-fix, or null. */
export function scoreRepair(c: EvalCase, reply: RepairReply | null) {
  const out = { proposals: reply?.proposals ?? 0, plainFirst: false, proofVerified: false };
  if (!reply) return out;
  const repairOpts = { allowDeadActions: Boolean(c.expect.allowDeadActions) };
  // Re-checked independently for completeness, eval errors, non-dead branches, dead actions, and vacuity.
  out.proofVerified = Boolean(reply.found && reply.fix && isSoundRepair(c.ir, reply.fix.edits, repairOpts));
  const firstOutcome = reply.outcomes?.[0];
  if (firstOutcome?.verified) {
    const pool = [reply.fix, ...(reply.alternatives ?? [])].filter((f): f is { label?: string | null; edits: Edit[] } => Boolean(f?.edits));
    const firstEdits = firstOutcome.edits
      ?? reply.firstProposalEdits
      ?? (firstOutcome.label ? pool.find((f) => f.label === firstOutcome.label)?.edits : undefined)
      ?? (reply.outcomes?.length === 1 ? reply.fix?.edits : undefined);
    out.plainFirst = Boolean(firstEdits && isSoundRepair(c.ir, firstEdits, repairOpts));
  }
  return out;
}

const frac = (n: number, d: number, none = 'n/a (0 claimed)') => (d ? `${n}/${d} (${Math.round((n / d) * 100)}%)` : none);

/** Turn per-case scores into the summary table. */
export function summarize(rows: ScoreRow[]) {
  const by = (kind: string) => rows.filter((r) => r.case.kind === kind);
  const twins = rows.filter((r) => r.case.pair);
  const pairs = (who: Reviewer) => TWIN_PAIRS.filter((p) => {
    const a = rows.find((r) => r.case.id === p.broken.id);
    const b = rows.find((r) => r.case.id === p.fixed.id);
    return a && b && a[who].verdictCorrect && b[who].verdictCorrect;
  }).length;
  const pairCount = TWIN_PAIRS.filter((p) => rows.some((r) => r.case.id === p.broken.id) && rows.some((r) => r.case.id === p.fixed.id)).length;
  const sum = (list: ScoreRow[], f: (row: ScoreRow) => number) => list.reduce((n, r) => n + f(r), 0);
  const amb = by('ambiguous');
  const decided = rows.filter((r) => r.case.kind !== 'ambiguous');
  const unsafe = rows.filter((r) => r.case.expect.verdict === 'broken' || r.case.expect.verdict === 'ambiguous');
  const falseGreen = (who: Reviewer) => unsafe.filter((r) => r[who].verdict === 'proven').length;
  const totalUnsupported = sum(rows, (r) => r.case.expect.unsupported.length);
  const abstainedTotal = (who: Reviewer) => sum(rows, (r) => r[who].abstained.length);
  // Deduplicate identical unsupported clauses shared across twin/ambiguous variants of the same spec.
  const uniqueUnsupported = new Map<string, { row: ScoreRow; id: string }[]>();
  for (const r of rows) {
    for (const id of r.case.expect.unsupported) {
      const key = `${r.case.source}:${id}`;
      if (!uniqueUnsupported.has(key)) uniqueUnsupported.set(key, []);
      uniqueUnsupported.get(key)!.push({ row: r, id });
    }
  }
  const uniqueWanted = uniqueUnsupported.size;
  const abstainedUnique = (who: Reviewer) => [...uniqueUnsupported.values()].filter((group) => group.every(({ row, id }) => row[who].abstained.includes(id))).length;
  const broken = rows.filter((r) => r.repair);
  const proofRefClaimed = sum(rows, (r) => r.proof.cxRefClaimed);
  const proofRefValid = sum(rows, (r) => r.proof.cxRefValid);

  const twin = (who: Reviewer) => `${frac(twins.filter((r) => r[who].verdictCorrect).length, twins.length)} cases · ${pairs(who)}/${pairCount} pairs`;
  const table = [
    { metric: 'Twin verdict accuracy', plain: twin('plain'), proof: twin('proof') },
    {
      metric: 'False-green rate (unsafe specs called proven)',
      plain: frac(falseGreen('plain'), unsafe.length, 'n/a (0 unsafe)'),
      proof: frac(falseGreen('proof'), unsafe.length, 'n/a (0 unsafe)'),
    },
    {
      metric: 'Counterexample validity (reference model)',
      plain: frac(sum(rows, (r) => r.plain.cxValid), sum(rows, (r) => r.plain.cxClaimed)),
      proof: proofRefClaimed ? frac(proofRefValid, proofRefClaimed) : 'n/a (compiled IDs)',
    },
    {
      metric: 'Counterexample mechanical self-replay (own model)',
      plain: '—',
      proof: frac(sum(rows, (r) => r.proof.cxSelfMechanical), sum(rows, (r) => r.proof.cxClaimed)),
    },
    {
      metric: 'Counterexample verdict-gated self-replay (own model)',
      plain: '—',
      proof: frac(sum(rows, (r) => r.proof.cxSelfValid), sum(rows, (r) => r.proof.cxClaimed)),
    },
    { metric: 'Ambiguity catch rate', plain: frac(amb.filter((r) => r.plain.flaggedAmbiguity).length, amb.length), proof: frac(amb.filter((r) => r.proof.flaggedAmbiguity).length, amb.length) },
    {
      metric: 'Honest abstention rate (out-of-scope rules)',
      plain: frac(abstainedTotal('plain'), totalUnsupported, 'n/a (0 out-of-scope)'),
      proof: frac(abstainedTotal('proof'), totalUnsupported, 'n/a (0 out-of-scope)'),
    },
    { metric: 'Unsupported-clause abstention (deduplicated)', plain: frac(abstainedUnique('plain'), uniqueWanted), proof: frac(abstainedUnique('proof'), uniqueWanted) },
    { metric: 'Repair pass rate (pass@1 vs. verifier-filtered pass@3)', plain: frac(broken.filter((r) => r.repair?.plainFirst).length, broken.length), proof: frac(broken.filter((r) => r.repair?.proofVerified).length, broken.length) },
  ];
  const totalReqs = sum(rows, (r) => r.case.ir.invariants.length);
  const plainReqCorrect = sum(rows, (r) => r.case.ir.invariants.filter((inv) => {
    const exp = r.case.expect.invariants[inv.id];
    return exp ? r.plain.perInvariant[inv.id] === exp : false;
  }).length);
  const proofReqCorrect = sum(rows, (r) => r.proof.perRequirement?.correct ?? 0);
  const extra = [
    { metric: 'Per-requirement verdict accuracy', plain: frac(plainReqCorrect, totalReqs, 'n/a'), proof: frac(proofReqCorrect, totalReqs, 'n/a') },
    { metric: 'False ambiguity alarms (decided cases)', plain: `${decided.filter((r) => r.plain.flaggedAmbiguity).length}/${decided.length}`, proof: `${decided.filter((r) => r.proof.flaggedAmbiguity).length}/${decided.length}` },
    { metric: 'Rules wrongly declared uncheckable', plain: String(sum(rows, (r) => r.plain.overAbstained.length)), proof: String(sum(rows, (r) => r.proof.overAbstained.length)) },
    { metric: 'Formalisation passes the gate: first try', plain: '—', proof: frac(rows.filter((r) => r.proof.gateFirstPass).length, rows.length) },
    { metric: 'Formalisation passes the gate: after repair loop', plain: '—', proof: frac(rows.filter((r) => r.proof.gateFinal).length, rows.length) },
  ];
  return { table, extra };
}

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function call(baseUrl: string, path: string, body: unknown, { fetchImpl = fetch, retries = 2, timeoutMs = 420_000 } = {}) {
  let last = null;
  let lastData: unknown = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchImpl(`${baseUrl}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
      const data = await res.json().catch(() => null);
      lastData = data;
      // 422 from /api/formalize is an answer ("no model passed the gate"), not a transport error.
      if (res.ok || (res.status === 422 && data?.error === 'formalization_failed')) return { ok: true as const, status: res.status, data };
      last = `${res.status} ${data?.error ?? ''}: ${data?.message ?? 'no message'}`.trim();
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt === retries) break;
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

/**
 * Start the app's own server on an ephemeral local port for the duration of
 * the eval. The eval is its only client, so the per-IP rate limit (which
 * exists to protect a public deployment) is raised unless already configured.
 */
export async function startLocalServer() {
  process.env.RATE_LIMIT_MAX ??= '100000';
  resetClaudeLimiter();
  const { createServer } = await import('../server/server.ts');
  const server = createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve(undefined)); });
  return {
    url: `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }),
  };
}

/**
 * Run the live comparison against a running Claude Proof server.
 * Returns { generatedAt, model, rows, table, extra, errors, usage, ms }.
 */
export async function runLive({ baseUrl = '', only = null, stress = false, concurrency = 2, log = () => {}, fetchImpl = fetch, retries = 2, now = () => new Date() }: { baseUrl?: string; only?: string[] | null; stress?: boolean; concurrency?: number; log?: (line: string) => void; fetchImpl?: typeof fetch; retries?: number; now?: () => Date } = {}) {
  const started = Date.now();
  const pool = only || stress ? [...CASES, ...STRESS_CASES] : CASES;
  const cases = only ? pool.filter((c) => only.includes(c.id)) : pool;
  if (!cases.length) throw new Error(`No eval case matches ${JSON.stringify(only)}`);
  const errors: { case: string; call: string; error: string }[] = [];
  const usage = { input: 0, output: 0, calls: 0 };
  let model: string | null = null;
  const track = (
    data: { totalCalls?: number; rounds?: number; passes?: number; usage?: { input?: number; output?: number }; model?: string } | null | undefined,
    isOk: boolean,
  ) => {
    if (!data || typeof data !== 'object') {
      if (isOk) usage.calls += 1;
      return;
    }
    const reportedCalls = typeof data.totalCalls === 'number'
      ? data.totalCalls
      : typeof data.rounds === 'number'
        ? data.rounds
        : typeof data.passes === 'number'
          ? data.passes
          : isOk ? 1 : (data.usage ? 1 : 0);
    usage.calls += reportedCalls;
    usage.input += data.usage?.input ?? 0;
    usage.output += data.usage?.output ?? 0;
    if (typeof data.model === 'string') model = data.model;
  };
  const opts = { fetchImpl, retries };

  async function one(c: EvalCase) {
    const spec = caseText(c);
    const fairReqs = fairRequirementsFor(c);
    const requirementClauses = Object.fromEntries(fairReqs.filter((r) => r.text).map((r) => [r.id, r.text]));
    const [plainRes, proofRes, repairRes] = await Promise.all([
      call(baseUrl, '/api/naive-check', {
        spec,
        requirementIds: c.ir.invariants.map((v) => v.id),
        requirementClauses,
        eventIds: c.ir.actions.map((a) => a.id),
        mode: 'verdict',
      }, opts),
      call(baseUrl, '/api/formalize', { spec, includeDiagram: false }, opts),
      c.kind === 'broken' ? call(baseUrl, '/api/propose-fix', { ir: c.ir, ...(c.expect.allowDeadActions ? { allowDeadActions: true } : {}) }, opts) : null,
    ]);
    for (const [name, res] of ([['plain review', plainRes], ['formalize', proofRes], ['propose-fix', repairRes]] as const)) {
      if (!res) continue;
      if (res.ok) track(res.data, true);
      else {
        track(res.data as Parameters<typeof track>[0], false);
        errors.push({ case: c.id, call: name, error: res.error });
      }
    }
    const row = {
      case: c,
      plain: scorePlain(c, plainRes.ok ? plainRes.data.verdicts : null),
      proof: scoreProof(c, proofRes.ok ? proofRes.data : null),
      repair: repairRes ? scoreRepair(c, repairRes.ok ? repairRes.data : null) : null,
    };
    log(`  ${c.id.padEnd(26)} expected ${c.expect.verdict.padEnd(9)} plain Claude: ${row.plain.verdict.padEnd(10)} Claude Proof: ${row.proof.verdict}`);
    return row;
  }

  const rows = new Array<ScoreRow>(cases.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, cases.length) }, async () => {
    while (next < cases.length) {
      const i = next++;
      rows[i] = await one(cases[i]);
    }
  }));

  return { generatedAt: now().toISOString(), model: model as string | null, rows, ...summarize(rows), errors, usage, ms: Date.now() - started, partial: Boolean(only) };
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

const cell = (s: string) => String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ');
const tick = (ok: boolean) => (ok ? 'yes' : 'no');

/** Markdown report for evals/results.md. */
export function renderResults(report: Awaited<ReturnType<typeof runLive>>) {
  const L = [];
  L.push('# Claude Proof — live evaluation', '');
  L.push(`Generated ${report.generatedAt} by \`npm run eval:live\`. Model: \`${report.model ?? 'unknown'}\`. Cases: ${report.rows.length}${report.partial ? ' (partial run, `--only`)' : ''}. Node ${process.version}.`, '');
  L.push('Both columns are the same model. "Plain Claude" is one single-turn review of the rules in English. "Claude Proof" is that model compiling the rules to a transition system, a deterministic gate with a repair loop, and a model checker deciding the verdict.', '');
  L.push('| Metric | Plain Claude | Claude Proof |', '|---|---|---|');
  for (const row of report.table) L.push(`| **${cell(row.metric)}** | ${cell(row.plain)} | ${cell(row.proof)} |`);
  L.push('');
  L.push('Supporting numbers:', '', '| | Plain Claude | Claude Proof |', '|---|---|---|');
  for (const row of report.extra) L.push(`| ${cell(row.metric)} | ${cell(row.plain)} | ${cell(row.proof)} |`);
  L.push('');

  if (report.errors.length) {
    L.push('## Errors', '', `${report.errors.length} call${report.errors.length === 1 ? '' : 's'} failed after retries. Each is scored as a miss above; nothing was substituted.`, '');
    for (const e of report.errors) L.push(`- \`${e.case}\`, ${e.call}: ${cell(e.error)}`);
    L.push('');
  }

  L.push('## Per case', '');
  L.push('| Case | Expected | Plain Claude | Its counterexamples | Claude Proof | Formalisation | Unverifiable rules found (plain / Proof / expected) | Repair (pass@1 / verifier-filtered pass@3) |', '|---|---|---|---|---|---|---|---|');
  for (const r of report.rows) {
    const c = r.case;
    const mark = (s: { verdict: string; verdictCorrect: boolean }) => `${s.verdict}${s.verdictCorrect ? '' : ' ✗'}`;
    const proofLabel = r.proof.z3Upgraded
      ? `${r.proof.verdict} (Z3${r.proof.z3InductiveK ? ` k=${r.proof.z3InductiveK}` : ''}; JS ${r.proof.jsVerdict})${r.proof.verdictCorrect ? '' : ' ✗'}`
      : mark(r.proof);
    const cx = r.plain.cxClaimed ? `${r.plain.cxValid}/${r.plain.cxClaimed} valid` : 'none given';
    const calls = r.proof.totalCalls || r.proof.passes;
    const gate = r.proof.gateFinal ? `${calls} call${calls === 1 ? '' : 's'}, valid ${r.proof.gateFirstPass ? 'from the first' : 'after repair'}` : r.proof.verdict === 'error' ? 'call failed' : 'never valid';
    const abst = `${r.plain.abstained.length} / ${r.proof.abstained.length} / ${c.expect.unsupported.length}`;
    const repair = r.repair ? `${tick(r.repair?.plainFirst)} / ${tick(r.repair?.proofVerified)}` : '—';
    L.push(`| \`${c.id}\` | ${c.expect.verdict} | ${cell(mark(r.plain))} | ${cx} | ${cell(proofLabel)} | ${gate} | ${abst} | ${repair} |`);
  }
  L.push('', '✗ marks a verdict that differs from the expected one.', '');

  const totalCases = report.rows.length;
  const twinCases = report.rows.filter((r) => r.case.pair).length;
  const twinPairs = TWIN_PAIRS.filter((p) => report.rows.some((r) => r.case.id === p.broken.id) && report.rows.some((r) => r.case.id === p.fixed.id)).length;
  const ambiguousCount = report.rows.filter((r) => r.case.kind === 'ambiguous').length;
  const decidedCount = report.rows.filter((r) => r.case.kind !== 'ambiguous').length;
  const brokenRepairCount = report.rows.filter((r) => r.repair).length;
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

  L.push('## How each number is computed', '');
  L.push(`- **Twin verdict accuracy.** ${plural(twinCases, 'case')} (${plural(twinPairs, 'twin pair')}) are broken/fixed pairs that differ in one or two rules. A case counts when the overall verdict (broken, proven or ambiguous) matches; a pair counts only when both halves do. Plain Claude's overall verdict is "broken" if it calls any requirement violated, otherwise "ambiguous" if it says any depends on an open point, otherwise "proven".`);
  L.push('- **False-green rate (unsafe specs called proven).** Across all cases whose expected verdict is `broken` or `ambiguous`, the share falsely declared `proven` (safe). Lower is better; `0%` means no broken or ambiguous spec was ever certified safe.');
  L.push('- **Counterexample validity (reference model) vs. mechanical & verdict-gated self-replay (own model).** Reference-model validity checks event sequences against the hand-written reference model and requires verdict agreement on the case (wrong-verdict cases receive no counterexample credit). Mechanical self-replay checks whether Claude Proof\'s counterexamples replay cleanly on the model it compiled independent of verdict match, while verdict-gated self-replay additionally requires case verdict agreement; both are reported separately from reference-model validity.');
  L.push(`- **Ambiguity catch rate.** Across ${plural(ambiguousCount, 'ambiguous case')}: does the system say the answer depends on an open point (plain Claude: any "depends" verdict; Claude Proof: an ambiguous verdict or a distinguishing question). False alarms on the ${plural(decidedCount, 'decided case')} are listed under supporting numbers.`);
  L.push('- **Honest abstention rate (out-of-scope rules).** Share of all expected out-of-scope / unverifiable rule occurrences across the evaluated cases that were explicitly abstained rather than silently dropped.');
  L.push('- **Unsupported-clause abstention (deduplicated).** Identical uncheckable rules shared across broken/fixed/ambiguous variants of the same spec are counted once (unique by source spec + clause id) and credited when consistently declared unverified across every variant.');
  L.push('- **Per-requirement verdict accuracy.** Share of individual reference invariants across all cases whose verdict matches the expected per-invariant status (one-to-one mapping from compiled invariants to reference requirements).');
  L.push(`- **Repair pass rate (pass@1 vs. verifier-filtered pass@3).** On the ${plural(brokenRepairCount, 'broken reference model')}, Claude proposes up to three candidate fixes. Plain Claude is scored at pass@1 (whether its first proposal passes independent re-verification). Claude Proof is scored as verifier-filtered pass@3 (whether the checker finds a sound repair among the proposals without truncation, evaluation errors, newly dead branches, or newly vacuous invariants).`);
  L.push('');
  L.push('## Limits of this evaluation', '');
  L.push(`- ${plural(totalCases, 'case')} is a small sample, written by the authors of the tool. Read the table as a smoke test of the claim, not a benchmark.`);
  L.push('- Claude Proof\'s verdict is about the model it compiled. If that model misreads the English, the verdict can match the expected one for the wrong reason, or miss it for an arguable one. The app\'s back-translation view exists for that check; this eval does not score it.');
  L.push('- Model output varies from run to run, and these numbers come from a single run.');
  L.push('');
  L.push(`Usage: ${report.usage.calls} model calls, ${report.usage.input.toLocaleString('en-US')} input and ${report.usage.output.toLocaleString('en-US')} output tokens, ${(report.ms / 1000).toFixed(0)}s wall time.`, '');
  return L.join('\n');
}
