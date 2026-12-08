// Evaluation cases: 5 broken/fixed twin pairs, 5 ambiguous (one per domain), 1 out-of-scope.
// Hand-written literal expectations so `npm run eval:local` catches any engine drift.
import type { IR, Verdict, VerifyOptions } from '../shared/types.ts';
import { getPreset } from '../shared/presets/index.ts';
import { cl, iv, ip, act, inv } from '../shared/presets/builders.ts';
import { applyConfig, normalizeIR, renderClause } from '../shared/ir.ts';

const P: Verdict = 'proven', B: Verdict = 'broken', A: Verdict = 'ambiguous';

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

const BG_CLAUSES = cl([
  'An on-call engineer may hold at most one emergency access session at a time.',
  'At most {max_sessions} may be opened in one shift.',
  'Every emergency session that is opened is written to the audit log at the moment it opens.',
  'A session ends when the engineer closes it or when the security lead revokes it.',
  'Emergency access may only be requested when there is a genuine production emergency.',
  'The engineer must use the access responsibly and touch only what is necessary.',
  'Audit log entries must be clear enough for an outside auditor to understand what was done.',
  'The audit log service must be available 99.9% of the time, measured monthly.',
]);

const BG_UNSUP_REASONS: Record<string, string> = {
  c5: 'Whether an emergency is genuine is a judgement about the outside world; the model has no fact to test it against.',
  c6: '"Responsibly" and "necessary" are discretionary standards, not conditions on the state of the system.',
  c7: 'Clarity to a human reader is a quality bar, not a property of states or transitions.',
  c8: 'A statistical availability target over wall-clock time is outside the bounded transition-system fragment.',
};

const BREAK_GLASS: Omit<IR, 'diagram'> = {
  id: 'break_glass', title: 'Emergency (break-glass) access policy', domain: 'iam', depth: 8,
  summary: 'An on-call engineer can open a logged emergency session. Most of the policy is about judgement and quality, which no state machine can check.',
  sourceClauses: BG_CLAUSES,
  unsupportedClauses: BG_CLAUSES.filter((c) => c.id in BG_UNSUP_REASONS).map((c) => ({ clauseId: c.id, text: c.text, reason: BG_UNSUP_REASONS[c.id] })),
  vars: [
    iv('active', 0, 0, 2, 'Open sessions'),
    iv('opened', 0, 0, 4, 'Sessions opened this shift'),
    iv('logged', 0, 0, 4, 'Audit log entries'),
    iv('revoked', 0, 0, 4, 'Sessions revoked'),
  ],
  params: [ip('max_sessions', 'Sessions per shift', 3, 1, 3, 1, 'c2', 'sessions')],
  assumptions: [],
  actions: [
    act('open_session', 'Engineer opens an emergency session', 'c1', 'active == 0 && opened < max_sessions',
      [['active', 'active + 1'], ['opened', 'opened + 1'], ['logged', 'logged + 1']],
      'The session opens and its audit entry is written in the same step.'),
    act('close_session', 'Engineer closes the session', 'c4', 'active > 0', [['active', 'active - 1']], 'The engineer ends their own session.'),
    act('revoke_session', 'Security lead revokes the session', 'c4', 'active > 0',
      [['active', 'active - 1'], ['revoked', 'revoked + 1']], 'The security lead ends the session from outside.'),
  ],
  invariants: [
    inv('one_session_at_a_time', 'One session at a time', 'state', 'c1', 'active <= 1', 'There is never more than one open emergency session.'),
    inv('shift_cap', 'Shift cap respected', 'state', 'c2', 'opened <= max_sessions', 'No more sessions are opened in a shift than the cap allows.'),
    inv('every_session_logged', 'Every session is logged', 'state', 'c3', 'logged == opened', 'The audit log has exactly one entry for every session ever opened.'),
  ],
  suggestedFixes: [],
};

const allProven = (invs: Record<string, Verdict>) => Object.fromEntries(Object.keys(invs).map((k) => [k, P]));

function twinPair(
  domain: string, assumptions: VerifyOptions['assumptions'], fixParams: VerifyOptions['params'],
  differs: string[], unsupported: string[], brokenNote: string, fixedNote: string,
  brokenInvs: Record<string, Verdict>, shortest: Record<string, number>, allowDeadActions?: boolean,
): CaseDefinition[] {
  return [
    {
      id: `${domain}-broken`, domain, kind: 'broken', pair: domain, source: domain, config: { assumptions }, differs, note: brokenNote,
      expect: { verdict: B, invariants: brokenInvs, shortest, unsupported, ...(allowDeadActions ? { allowDeadActions } : {}) },
    },
    {
      id: `${domain}-fixed`, domain, kind: 'fixed', pair: domain, source: domain, config: { assumptions, params: fixParams }, differs, note: fixedNote,
      expect: { verdict: P, invariants: allProven(brokenInvs), shortest: {}, unsupported },
    },
  ];
}

function ambCase(
  domain: string, params: VerifyOptions['params'], note: string, unsupported: string[],
  invariants: Record<string, Verdict>, shortest: Record<string, number>,
  assumptionId: string, hinges: number, trace: string[],
): CaseDefinition {
  return {
    id: `${domain}-ambiguous`, domain, kind: 'ambiguous', pair: null, source: domain, config: { params }, differs: [], note,
    expect: { verdict: A, invariants, shortest, unsupported, question: { assumptionId, hinges, breaksIf: 'no', trace, after: { yes: P, no: B } } },
  };
}

const DEFS: CaseDefinition[] = [
  ...twinPair('payments', { promo_clawback: 'yes' }, { dedupe_webhooks: true }, ['c5'], ['c8'],
    'Webhook redelivery is not deduplicated: the same refund is booked twice.', 'Same spec with an idempotent webhook handler.',
    { card_never_negative: B, refund_applied_once: B, single_refund_within_capture: P }, { card_never_negative: 4, refund_applied_once: 4 }),
  ...twinPair('iam', { expiry_cascades: 'yes' }, { max_delegation_depth: 2, cascade_on_revoke: true }, ['c2', 'c3'], ['c8'],
    'Three delegation hops are allowed and revocation does not cascade.', 'Delegation capped at two hops; revocation cascades.',
    { revocation_is_transitive: B, expiry_ends_downstream: P, depth_cap: B }, { revocation_is_transitive: 3, depth_cap: 3 }, true),
  ...twinPair('benefits', { childcare_counts_as_income: 'no' }, { gradual_phaseout: true }, ['c3'], ['c8'],
    'The childcare subsidy ends outright at the limit: a raise can leave the household poorer.', 'Same rules with a gradual phase-out.',
    { raise_never_hurts: B, food_never_rises: P, benefits_non_negative: P }, { raise_never_hurts: 4 }),
  ...twinPair('accounting', { reverse_before_invoice: 'yes' }, { atomic_reversal: true, cutoff_lock: true }, ['c3', 'c6'], ['c10'],
    'The reversal posts one leg at a time and the closed period accepts late postings.', 'Atomic reversal and a cutoff lock on the closed period.',
    { ledger_balances: B, closed_period_frozen: B, no_double_recognition: P, revenue_conserved: P }, { ledger_balances: 3, closed_period_frozen: 2 }, true),
  ...twinPair('contract', { fm_bars_termination: 'yes' }, { fm_tolls_cure: true }, ['c5'], ['c8'],
    'Force majeure does not pause the cure clock: the Supplier loses cure days it could not use.', 'The cure period is tolled during force majeure.',
    { full_cure_window: B, no_termination_during_fm: P, fee_only_on_termination: P }, { full_cure_window: 8 }),

  ambCase('payments', { dedupe_webhooks: true },
    'Webhooks are idempotent, but the spec never says whether promo credit is clawed back on refund.', ['c8'],
    { card_never_negative: A, refund_applied_once: P, single_refund_within_capture: A }, { card_never_negative: 3, single_refund_within_capture: 3 },
    'promo_clawback', 2, ['pay', 'request_refund', 'webhook_refund_succeeded']),
  ambCase('iam', { max_delegation_depth: 2, cascade_on_revoke: true },
    'Delegation is capped and revocation cascades, but the spec leaves open whether routine token expiry ends downstream credentials.', ['c8'],
    { revocation_is_transitive: P, expiry_ends_downstream: A, depth_cap: P }, { expiry_ends_downstream: 3 },
    'expiry_cascades', 1, ['employee_delegates', 'contractor_delegates', 'contractor_token_expires']),
  ambCase('benefits', { gradual_phaseout: true, childcare_rate: 70, food_rate: 45 },
    'Both benefits phase out gradually at stacked rates, and the spec never says whether the childcare subsidy counts as income for the food benefit.', ['c8'],
    { raise_never_hurts: A, food_never_rises: P, benefits_non_negative: P }, { raise_never_hurts: 5 },
    'childcare_counts_as_income', 1, ['assess', 'raise', 'raise', 'add_shift', 'add_shift']),
  ambCase('accounting', { atomic_reversal: true, cutoff_lock: true },
    'Reversals are atomic and closed periods are locked, but the spec never says whether the accrual must be reversed before the invoice posts.', ['c10'],
    { ledger_balances: P, closed_period_frozen: P, no_double_recognition: A, revenue_conserved: P }, { no_double_recognition: 3 },
    'reverse_before_invoice', 1, ['accrue_revenue', 'close_period', 'post_invoice']),
  ambCase('contract', { fm_tolls_cure: true },
    'Force majeure tolls the cure clock, but the spec leaves open whether automatic termination is held back if the cure period already lapsed.', ['c8'],
    { full_cure_window: P, no_termination_during_fm: A, fee_only_on_termination: P }, { no_termination_during_fm: 7 },
    'fm_bars_termination', 1, ['miss_delivery', 'send_breach_notice', 'day_passes', 'day_passes', 'day_passes', 'fm_begins', 'auto_terminate']),

  {
    id: 'breakglass-out-of-scope', domain: 'iam', kind: 'out_of_scope', pair: null, source: 'break_glass', config: {}, differs: [],
    note: 'Four of eight rules are judgement, quality or statistics. They must be declared unverified, not quietly ignored.',
    expect: { verdict: P, invariants: { one_session_at_a_time: P, shift_cap: P, every_session_logged: P }, shortest: {}, unsupported: ['c5', 'c6', 'c7', 'c8'] },
  },
];

function sourceIR(key: string): IR {
  const preset = getPreset(key);
  if (preset) return preset;
  if (key === 'break_glass') return normalizeIR(structuredClone(BREAK_GLASS)) as IR;
  throw new Error(`Unknown eval source "${key}"`);
}

export const CASES: EvalCase[] = DEFS.map((def) => {
  const ir = applyConfig(sourceIR(def.source), def.config);
  ir.id = def.id;
  ir.suggestedFixes = [];
  return { ...def, ir };
});

export const getCase = (id: string) => CASES.find((c) => c.id === id) ?? null;

export const TWIN_PAIRS = [...new Set(CASES.map((c) => c.pair).filter((p): p is string => p !== null))].map((id) => {
  const broken = CASES.find((c) => c.pair === id && c.kind === 'broken');
  const fixed = CASES.find((c) => c.pair === id && c.kind === 'fixed');
  if (!broken || !fixed) throw new Error(`Missing twin in pair ${id}`);
  return { id, domain: broken.domain, broken, fixed };
});

const sentence = (s: string) => (/[.!?]$/.test(s.trim()) ? s.trim() : `${s.trim()}.`);

export function caseText(c: Pick<EvalCase, 'ir'>) {
  const { ir } = c;
  const lines = [ir.title, '', 'Rules:'];
  const clauseIds = new Set(ir.sourceClauses.map((cl) => cl.id));
  const mechanismClauses = new Set<string>();
  for (const g of [ir.vars, ir.params, ir.actions, ir.assumptions]) {
    for (const item of g ?? []) if (item.clauseId) mechanismClauses.add(item.clauseId);
  }
  const invariantClauses = new Set((ir.invariants ?? []).map((v) => v.clauseId).filter(Boolean));
  const unsupportedSet = new Set((ir.unsupportedClauses ?? []).map((u) => u.clauseId).filter(Boolean));
  const isPureReq = (cid: string) => invariantClauses.has(cid) && !mechanismClauses.has(cid) && !unsupportedSet.has(cid);
  const reqLines: string[] = [];
  for (const clause of ir.sourceClauses) {
    let line = sentence(renderClause(ir, clause.text));
    for (const a of ir.assumptions) {
      if (a.clauseId === clause.id && a.defaultState !== 'unknown') line += ` ${sentence(a.defaultState === 'yes' ? a.yesLabel : a.noLabel)}`;
    }
    (isPureReq(clause.id) ? reqLines : lines).push(line);
  }
  const orphanResolved = ir.assumptions.filter((a) => a.defaultState !== 'unknown' && (!clauseIds.has(a.clauseId) || isPureReq(a.clauseId)));
  if (orphanResolved.length) {
    lines.push('', 'Further clarifications:');
    for (const a of orphanResolved) lines.push(sentence(a.defaultState === 'yes' ? a.yesLabel : a.noLabel));
  }
  if (reqLines.length) lines.push('', 'Requirements:', ...reqLines);
  return lines.join('\n');
}
