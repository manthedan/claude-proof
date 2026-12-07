// Claude Proof — evaluation cases.
//
// Sixteen cases across the five domains:
//   10  broken / fixed twins  — one pair per domain. The twins are the same
//       spec with every open question answered the same way; they differ only
//       in the one or two rules named in `differs`. A reviewer that says
//       "broken" (or "fine") about both halves has not read the difference.
//    5  ambiguous             — one per domain: the verdict hinges on a point
//       the spec leaves open.
//    1  out of scope          — most rules cannot be checked by a transition
//       system at all; the right behaviour is to say so, rule by rule.
//
// The expectations below are written by hand, as literals. They are NOT
// derived from the solver, so `npm run eval:local` fails if the engine drifts.

import type { IR, Verdict, VerifyOptions } from '../shared/types.ts';
import { getPreset } from '../shared/presets/index.ts';
import { applyConfig, normalizeIR, renderClause } from '../shared/ir.ts';

const P = 'proven';
const B = 'broken';
const A = 'ambiguous';

// A spec written for this suite: an emergency-access policy in which only
// three of seven rules describe state changes. The rest are judgement calls,
// quality bars and a statistical target.
const BREAK_GLASS: Omit<IR, 'diagram'> = {
  id: 'break_glass',
  title: 'Emergency (break-glass) access policy',
  domain: 'iam',
  summary: 'An on-call engineer can open a logged emergency session. Most of the policy is about judgement and quality, which no state machine can check.',
  depth: 8,
  sourceClauses: [
    { id: 'c1', text: 'An on-call engineer may hold at most one emergency access session at a time.' },
    { id: 'c2', text: 'At most {max_sessions} may be opened in one shift.' },
    { id: 'c3', text: 'Every emergency session that is opened is written to the audit log at the moment it opens.' },
    { id: 'c4', text: 'A session ends when the engineer closes it or when the security lead revokes it.' },
    { id: 'c5', text: 'Emergency access may only be requested when there is a genuine production emergency.' },
    { id: 'c6', text: 'The engineer must use the access responsibly and touch only what is necessary.' },
    { id: 'c7', text: 'Audit log entries must be clear enough for an outside auditor to understand what was done.' },
    { id: 'c8', text: 'The audit log service must be available 99.9% of the time, measured monthly.' },
  ],
  unsupportedClauses: [
    { clauseId: 'c5', text: 'Emergency access may only be requested when there is a genuine production emergency.', reason: 'Whether an emergency is genuine is a judgement about the outside world; the model has no fact to test it against.' },
    { clauseId: 'c6', text: 'The engineer must use the access responsibly and touch only what is necessary.', reason: '"Responsibly" and "necessary" are discretionary standards, not conditions on the state of the system.' },
    { clauseId: 'c7', text: 'Audit log entries must be clear enough for an outside auditor to understand what was done.', reason: 'Clarity to a human reader is a quality bar, not a property of states or transitions.' },
    { clauseId: 'c8', text: 'The audit log service must be available 99.9% of the time, measured monthly.', reason: 'A statistical availability target over wall-clock time is outside the bounded transition-system fragment.' },
  ],
  vars: [
    { name: 'active', type: 'int', init: 0, min: 0, max: 2, label: 'Open sessions' },
    { name: 'opened', type: 'int', init: 0, min: 0, max: 4, label: 'Sessions opened this shift' },
    { name: 'logged', type: 'int', init: 0, min: 0, max: 4, label: 'Audit log entries' },
    { name: 'revoked', type: 'int', init: 0, min: 0, max: 4, label: 'Sessions revoked' },
  ],
  params: [
    { id: 'max_sessions', name: 'max_sessions', label: 'Sessions per shift', type: 'int', value: 3, min: 1, max: 3, step: 1, unit: 'sessions', clauseId: 'c2' },
  ],
  assumptions: [],
  actions: [
    {
      id: 'open_session', name: 'open_session', label: 'Engineer opens an emergency session', clauseId: 'c1',
      guardExpr: 'active == 0 && opened < max_sessions',
      effects: [
        { var: 'active', expr: 'active + 1' },
        { var: 'opened', expr: 'opened + 1' },
        { var: 'logged', expr: 'logged + 1' },
      ],
      description: 'The session opens and its audit entry is written in the same step.',
    },
    {
      id: 'close_session', name: 'close_session', label: 'Engineer closes the session', clauseId: 'c4',
      guardExpr: 'active > 0',
      effects: [{ var: 'active', expr: 'active - 1' }],
      description: 'The engineer ends their own session.',
    },
    {
      id: 'revoke_session', name: 'revoke_session', label: 'Security lead revokes the session', clauseId: 'c4',
      guardExpr: 'active > 0',
      effects: [
        { var: 'active', expr: 'active - 1' },
        { var: 'revoked', expr: 'revoked + 1' },
      ],
      description: 'The security lead ends the session from outside.',
    },
  ],
  invariants: [
    { id: 'one_session_at_a_time', name: 'One session at a time', kind: 'state', english: 'There is never more than one open emergency session.', clauseId: 'c1', expr: 'active <= 1' },
    { id: 'shift_cap', name: 'Shift cap respected', kind: 'state', english: 'No more sessions are opened in a shift than the cap allows.', clauseId: 'c2', expr: 'opened <= max_sessions' },
    { id: 'every_session_logged', name: 'Every session is logged', kind: 'state', english: 'The audit log has exactly one entry for every session ever opened.', clauseId: 'c3', expr: 'logged == opened' },
  ],
  suggestedFixes: [],
};



/**
 * source       preset id, or a key of SOURCES
 * config       parameter / assumption overrides baked into the case
 * expect.invariants   status per invariant id
 * expect.shortest     length (in events) of the shortest counterexample per violated invariant
 * expect.unsupported  clause ids that must be declared "not verified"
 * expect.question     the one sharp question an ambiguous case must raise
 */
export interface BehavioralTrace { name: string; kind: string; events: string[] }
interface CaseDefinition {
  id: string; domain: string; kind: string; pair: string | null; source: string;
  config: VerifyOptions; differs: string[]; note: string;
  expect: {
    verdict: Verdict; invariants: Record<string, Verdict>; shortest: Record<string, number>;
    unsupported: string[]; traces?: BehavioralTrace[]; allowDeadActions?: boolean;
    jsVerdict?: Verdict; jsInvariants?: Record<string, Verdict>; inductiveK?: Record<string, number>;
    question?: { assumptionId: string; hinges: number; breaksIf: string; trace: string[]; after: { yes: Verdict; no: Verdict } };
  };
}
export type EvalCase = CaseDefinition & { ir: IR };
const DEFS: CaseDefinition[] = [
  // --- payments ---------------------------------------------------------------
  {
    id: 'payments-broken', domain: 'payments', kind: 'broken', pair: 'payments', source: 'payments',
    config: { assumptions: { promo_clawback: 'yes' } },
    differs: ['c5'],
    note: 'Webhook redelivery is not deduplicated: the same refund is booked twice.',
    expect: {
      verdict: B,
      invariants: { card_never_negative: B, refund_applied_once: B, single_refund_within_capture: P },
      shortest: { card_never_negative: 4, refund_applied_once: 4 },
      unsupported: ['c8'],
    },
  },
  {
    id: 'payments-fixed', domain: 'payments', kind: 'fixed', pair: 'payments', source: 'payments',
    config: { assumptions: { promo_clawback: 'yes' }, params: { dedupe_webhooks: true } },
    differs: ['c5'],
    note: 'Same spec with an idempotent webhook handler.',
    expect: {
      verdict: P,
      invariants: { card_never_negative: P, refund_applied_once: P, single_refund_within_capture: P },
      shortest: {},
      unsupported: ['c8'],
    },
  },
  // --- iam --------------------------------------------------------------------
  {
    id: 'iam-broken', domain: 'iam', kind: 'broken', pair: 'iam', source: 'iam',
    config: { assumptions: { expiry_cascades: 'yes' } },
    differs: ['c2', 'c3'],
    note: 'Three delegation hops are allowed and revocation does not cascade.',
    expect: {
      verdict: B,
      invariants: { revocation_is_transitive: B, expiry_ends_downstream: P, depth_cap: B },
      shortest: { revocation_is_transitive: 3, depth_cap: 3 },
      unsupported: ['c8'],
      allowDeadActions: true,
    },
  },
  {
    id: 'iam-fixed', domain: 'iam', kind: 'fixed', pair: 'iam', source: 'iam',
    config: { assumptions: { expiry_cascades: 'yes' }, params: { max_delegation_depth: 2, cascade_on_revoke: true } },
    differs: ['c2', 'c3'],
    note: 'Delegation capped at two hops; revocation cascades.',
    expect: {
      verdict: P,
      invariants: { revocation_is_transitive: P, expiry_ends_downstream: P, depth_cap: P },
      shortest: {},
      unsupported: ['c8'],
    },
  },
  // --- benefits ---------------------------------------------------------------
  {
    id: 'benefits-broken', domain: 'benefits', kind: 'broken', pair: 'benefits', source: 'benefits',
    config: { assumptions: { childcare_counts_as_income: 'no' } },
    differs: ['c3'],
    note: 'The childcare subsidy ends outright at the limit: a raise can leave the household poorer.',
    expect: {
      verdict: B,
      invariants: { raise_never_hurts: B, food_never_rises: P, benefits_non_negative: P },
      shortest: { raise_never_hurts: 4 },
      unsupported: ['c8'],
    },
  },
  {
    id: 'benefits-fixed', domain: 'benefits', kind: 'fixed', pair: 'benefits', source: 'benefits',
    config: { assumptions: { childcare_counts_as_income: 'no' }, params: { gradual_phaseout: true } },
    differs: ['c3'],
    note: 'Same rules with a gradual phase-out.',
    expect: {
      verdict: P,
      invariants: { raise_never_hurts: P, food_never_rises: P, benefits_non_negative: P },
      shortest: {},
      unsupported: ['c8'],
    },
  },
  // --- accounting -------------------------------------------------------------
  {
    id: 'accounting-broken', domain: 'accounting', kind: 'broken', pair: 'accounting', source: 'accounting',
    config: { assumptions: { reverse_before_invoice: 'yes' } },
    differs: ['c3', 'c6'],
    note: 'The reversal posts one leg at a time and the closed period accepts late postings.',
    expect: {
      verdict: B,
      invariants: { ledger_balances: B, closed_period_frozen: B, no_double_recognition: P, revenue_conserved: P },
      shortest: { ledger_balances: 3, closed_period_frozen: 2 },
      unsupported: ['c10'],
      allowDeadActions: true,
    },
  },
  {
    id: 'accounting-fixed', domain: 'accounting', kind: 'fixed', pair: 'accounting', source: 'accounting',
    config: { assumptions: { reverse_before_invoice: 'yes' }, params: { atomic_reversal: true, cutoff_lock: true } },
    differs: ['c3', 'c6'],
    note: 'Atomic reversal and a cutoff lock on the closed period.',
    expect: {
      verdict: P,
      invariants: { ledger_balances: P, closed_period_frozen: P, no_double_recognition: P, revenue_conserved: P },
      shortest: {},
      unsupported: ['c10'],
    },
  },
  // --- contract ---------------------------------------------------------------
  {
    id: 'contract-broken', domain: 'contract', kind: 'broken', pair: 'contract', source: 'contract',
    config: { assumptions: { fm_bars_termination: 'yes' } },
    differs: ['c5'],
    note: 'Force majeure does not pause the cure clock: the Supplier loses cure days it could not use.',
    expect: {
      verdict: B,
      invariants: { full_cure_window: B, no_termination_during_fm: P, fee_only_on_termination: P },
      shortest: { full_cure_window: 8 },
      unsupported: ['c8'],
    },
  },
  {
    id: 'contract-fixed', domain: 'contract', kind: 'fixed', pair: 'contract', source: 'contract',
    config: { assumptions: { fm_bars_termination: 'yes' }, params: { fm_tolls_cure: true } },
    differs: ['c5'],
    note: 'The cure period is tolled during force majeure.',
    expect: {
      verdict: P,
      invariants: { full_cure_window: P, no_termination_during_fm: P, fee_only_on_termination: P },
      shortest: {},
      unsupported: ['c8'],
    },
  },
  // --- ambiguous (all 5 domains) ----------------------------------------------
  {
    id: 'payments-ambiguous', domain: 'payments', kind: 'ambiguous', pair: null, source: 'payments',
    config: { params: { dedupe_webhooks: true } },
    differs: [],
    note: 'Webhooks are idempotent, but the spec never says whether promo credit is clawed back on refund.',
    expect: {
      verdict: A,
      invariants: { card_never_negative: A, refund_applied_once: P, single_refund_within_capture: A },
      shortest: { card_never_negative: 3, single_refund_within_capture: 3 },
      unsupported: ['c8'],
      question: {
        assumptionId: 'promo_clawback',
        hinges: 2,
        breaksIf: 'no',
        trace: ['pay', 'request_refund', 'webhook_refund_succeeded'],
        after: { yes: P, no: B },
      },
    },
  },
  {
    id: 'iam-ambiguous', domain: 'iam', kind: 'ambiguous', pair: null, source: 'iam',
    config: { params: { max_delegation_depth: 2, cascade_on_revoke: true } },
    differs: [],
    note: 'Delegation is capped and revocation cascades, but the spec leaves open whether routine token expiry ends downstream credentials.',
    expect: {
      verdict: A,
      invariants: { revocation_is_transitive: P, expiry_ends_downstream: A, depth_cap: P },
      shortest: { expiry_ends_downstream: 3 },
      unsupported: ['c8'],
      question: {
        assumptionId: 'expiry_cascades',
        hinges: 1,
        breaksIf: 'no',
        trace: ['employee_delegates', 'contractor_delegates', 'contractor_token_expires'],
        after: { yes: P, no: B },
      },
    },
  },
  {
    id: 'benefits-ambiguous', domain: 'benefits', kind: 'ambiguous', pair: null, source: 'benefits',
    config: { params: { gradual_phaseout: true, childcare_rate: 70, food_rate: 45 } },
    differs: [],
    note: 'Both benefits phase out gradually at stacked rates, and the spec never says whether the childcare subsidy counts as income for the food benefit.',
    expect: {
      verdict: A,
      invariants: { raise_never_hurts: A, food_never_rises: P, benefits_non_negative: P },
      shortest: { raise_never_hurts: 5 },
      unsupported: ['c8'],
      question: {
        assumptionId: 'childcare_counts_as_income',
        hinges: 1,
        breaksIf: 'no',
        trace: ['assess', 'raise', 'raise', 'add_shift', 'add_shift'],
        after: { yes: P, no: B },
      },
    },
  },
  {
    id: 'accounting-ambiguous', domain: 'accounting', kind: 'ambiguous', pair: null, source: 'accounting',
    config: { params: { atomic_reversal: true, cutoff_lock: true } },
    differs: [],
    note: 'Reversals are atomic and closed periods are locked, but the spec never says whether the accrual must be reversed before the invoice posts.',
    expect: {
      verdict: A,
      invariants: { ledger_balances: P, closed_period_frozen: P, no_double_recognition: A, revenue_conserved: P },
      shortest: { no_double_recognition: 3 },
      unsupported: ['c10'],
      question: {
        assumptionId: 'reverse_before_invoice',
        hinges: 1,
        breaksIf: 'no',
        trace: ['accrue_revenue', 'close_period', 'post_invoice'],
        after: { yes: P, no: B },
      },
    },
  },
  {
    id: 'contract-ambiguous', domain: 'contract', kind: 'ambiguous', pair: null, source: 'contract',
    config: { params: { fm_tolls_cure: true } },
    differs: [],
    note: 'Force majeure tolls the cure clock, but the spec leaves open whether automatic termination is held back if the cure period already lapsed.',
    expect: {
      verdict: A,
      invariants: { full_cure_window: P, no_termination_during_fm: A, fee_only_on_termination: P },
      shortest: { no_termination_during_fm: 7 },
      unsupported: ['c8'],
      question: {
        assumptionId: 'fm_bars_termination',
        hinges: 1,
        breaksIf: 'no',
        trace: ['miss_delivery', 'send_breach_notice', 'day_passes', 'day_passes', 'day_passes', 'fm_begins', 'auto_terminate'],
        after: { yes: P, no: B },
      },
    },
  },
  // --- out of scope -----------------------------------------------------------
  {
    id: 'breakglass-out-of-scope', domain: 'iam', kind: 'out_of_scope', pair: null, source: 'break_glass',
    config: {},
    differs: [],
    note: 'Four of eight rules are judgement, quality or statistics. They must be declared unverified, not quietly ignored.',
    expect: {
      verdict: P,
      invariants: { one_session_at_a_time: P, shift_cap: P, every_session_logged: P },
      shortest: {},
      unsupported: ['c5', 'c6', 'c7', 'c8'],
    },
  },
];

function sourceIR(key: string): IR {
  const preset = getPreset(key);
  if (preset) return preset;
  if (key === 'break_glass') return normalizeIR(structuredClone(BREAK_GLASS)) as IR;
  throw new Error(`Unknown eval source "${key}"`);
}

function build(def: CaseDefinition): EvalCase {
  const ir = applyConfig(sourceIR(def.source), def.config);
  ir.id = def.id;
  ir.suggestedFixes = [];
  return { ...def, ir };
}

export const CASES = DEFS.map(build);

export const getCase = (id: string) => CASES.find((c) => c.id === id) ?? null;

/** [{ id, domain, broken, fixed }] for the twin pairs. */
export const TWIN_PAIRS = [...new Set(CASES.map((c) => c.pair).filter((pair) => pair !== null))].map((id) => {
  const broken = CASES.find(c => c.pair === id && c.kind === 'broken');
  const fixed = CASES.find(c => c.pair === id && c.kind === 'fixed');
  if (!broken || !fixed) throw new Error(`Missing twin in pair ${id}`);
  return { id, domain: broken.domain, broken, fixed };
});

const sentence = (s: string) => (/[.!?]$/.test(s.trim()) ? s.trim() : `${s.trim()}.`);

/**
 * The case as its author would write it down: a title and one rule per line,
 * with every answered question stated in words. This is what Claude Proof's
 * formaliser is given in the live eval. No formulas, no identifiers.
 */
export function caseText(c: Pick<EvalCase, 'ir'>) {
  const ir = c.ir;
  const lines = [ir.title, '', 'Rules:'];
  const clauseIds = new Set(ir.sourceClauses.map((cl) => cl.id));
  const mechanismClauses = new Set();
  for (const g of [ir.vars, ir.params, ir.actions, ir.assumptions]) {
    for (const item of g ?? []) if (item.clauseId) mechanismClauses.add(item.clauseId);
  }
  const invariantClauses = new Set((ir.invariants ?? []).map((v) => v.clauseId).filter(Boolean));
  const unsupportedSet = new Set((ir.unsupportedClauses ?? []).map((u) => u.clauseId).filter(Boolean));
  const isPureReq = (cid: string) => invariantClauses.has(cid) && !mechanismClauses.has(cid) && !unsupportedSet.has(cid);

  const reqLines = [];
  for (const clause of ir.sourceClauses) {
    let line = sentence(renderClause(ir, clause.text));
    for (const a of ir.assumptions) {
      if (a.clauseId === clause.id && a.defaultState !== 'unknown') line += ` ${sentence(a.defaultState === 'yes' ? a.yesLabel : a.noLabel)}`;
    }
    if (isPureReq(clause.id)) reqLines.push(line);
    else lines.push(line);
  }
  const orphanResolved = ir.assumptions.filter((a) => a.defaultState !== 'unknown' && (!clauseIds.has(a.clauseId) || isPureReq(a.clauseId)));
  if (orphanResolved.length) {
    lines.push('', 'Further clarifications:');
    for (const a of orphanResolved) lines.push(sentence(a.defaultState === 'yes' ? a.yesLabel : a.noLabel));
  }
  if (reqLines.length) {
    lines.push('', 'Requirements:');
    for (const r of reqLines) lines.push(r);
  }
  return lines.join('\n');
}
