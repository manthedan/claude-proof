// 12 hard out-of-distribution stress-test specs (deep races, misfixes, multi-ambiguity,
// distractor, rounding drift, TOCTOU, 2-inductive unbounded, 2-safety fairness, bounded liveness).
import type { IR, Verdict } from '../shared/types.ts';
import type { BehavioralTrace, EvalCase } from './cases.ts';
import { normalizeIR } from '../shared/ir.ts';

const P: Verdict = 'proven', B: Verdict = 'broken', A: Verdict = 'ambiguous', BND: Verdict = 'bounded';
export type StressCase = EvalCase & { category: string };

const cl = (id: string, text: string) => ({ id, text });
const unsup = (clauseId: string, text: string, reason: string) => ({ clauseId, text, reason });
const iv = (name: string, init: number | string, min: number, max: number, label: string, clauseId: string, unit?: string) =>
  ({ name, type: 'int' as const, init, min, max, label, ...(unit !== undefined ? { unit } : {}), clauseId });
const bv = (name: string, init: boolean, label: string, clauseId: string) => ({ name, type: 'bool' as const, init, label, clauseId });
const ev = (name: string, values: string[], init: string, label: string, clauseId: string) => ({ name, type: 'enum' as const, values, init, label, clauseId });
const ip = (name: string, label: string, value: number, min: number, max: number, step: number, unit: string, clauseId: string) =>
  ({ name, label, type: 'int' as const, value, min, max, step, unit, clauseId });
const act = (id: string, label: string, clauseId: string, guardExpr: string, effects: [string, string][]) =>
  ({ id, label, clauseId, guardExpr, effects: effects.map(([v, expr]) => ({ var: v, expr })) });
const inv = (id: string, name: string, kind: 'state' | 'step', english: string, clauseId: string, expr: string) =>
  ({ id, name, kind, english, clauseId, expr });
const tr = (name: string, kind: string, events: string[]): BehavioralTrace => ({ name, kind, events });

function makeLeaseIR(variant: 'broken' | 'misfix' | 'fixed') {
  const isMisfix = variant === 'misfix', isFixed = variant === 'fixed';
  const net = 'Network packets between workers and storage must achieve 99.95% delivery reliability.';
  const cCommit = isMisfix ? 'c7' : 'c6', cStale = isMisfix ? 'c8' : 'c7', cSingle = isMisfix ? 'c9' : 'c8', cMono = isMisfix ? 'c10' : 'c9', cNet = isMisfix ? 'c11' : 'c10';
  const storageLbl = isFixed ? 'Storage minimum accepted epoch' : 'Storage last committed epoch';
  const acqGuard = `!a_holds && !b_holds${isMisfix ? ' && !grace_active' : ''} && epoch < max_epoch`;
  const acqFx = (who: 'a' | 'b'): [string, string][] => [
    ['epoch', 'epoch + 1'], [`${who}_holds`, 'true'], ['ttl', 'lease_ttl'],
    ...(isFixed ? [['storage_epoch', 'epoch + 1'] as [string, string]] : []),
  ];
  return normalizeIR({
    id: `lease-${variant}`,
    title: isMisfix ? 'Distributed Lease with Grace Period (Mis-Fix)' : isFixed ? 'Distributed Lease with Synchronous Fencing (Fixed)' : 'Distributed Lease & Stale-Worker Write Race',
    domain: 'distributed',
    summary: isMisfix
      ? 'Adds a post-expiry grace period before re-acquisition, while storage still only advances its epoch on commit rather than at acquisition.'
      : isFixed
        ? 'When the coordinator grants a new lease epoch it synchronously advances storage minimum accepted epoch, blocking all stale-epoch commits.'
        : 'Two workers acquire exclusive time-limited leases with monotonic epochs, stage writes while holding the lease, and commit staged writes to storage.',
    depth: isMisfix ? 18 : 16,
    sourceClauses: [
      cl('c1', 'A coordinator tracks a monotonic fencing epoch starting at 0, up to {max_epoch}, and at most one worker (A or B) may hold the active lease.'),
      cl('c2', isMisfix
        ? 'When no worker holds the lease, no grace period is active, and the epoch is below {max_epoch}, Worker A or Worker B may acquire the lease: the epoch increments by 1, the worker becomes the holder, and the lease TTL is set to {lease_ttl}.'
        : isFixed
          ? "When no worker holds the lease and the epoch is below {max_epoch}, Worker A or Worker B may acquire the lease: the epoch increments by 1, the worker becomes the holder with TTL {lease_ttl}, and the coordinator synchronously advances storage's minimum accepted epoch to the new epoch."
          : 'When no worker holds the lease and the epoch is below {max_epoch}, Worker A or Worker B may acquire the lease: the epoch increments by 1, the worker becomes the holder with that epoch, and the lease TTL is set to {lease_ttl}.'),
      cl('c3', 'While a worker holds the active lease, it may stage a write tagged with its lease epoch (once per epoch).'),
      cl('c4', 'Each clock tick while a lease is held with positive TTL reduces the TTL by 1.'),
      cl('c5', isMisfix
        ? 'Once the lease TTL reaches 0, the lease expires and enters a grace period that blocks new acquisitions until the grace period ends, while any already-staged write remains pending.'
        : 'Once the lease TTL reaches 0, the lease expires and no worker holds the lease, leaving any already-staged write still pending.'),
      ...(isMisfix ? [cl('c6', 'When the grace period is active, it may end, allowing a new lease to be acquired.')] : []),
      cl(cCommit, isFixed
        ? "A worker with a staged write may commit it to storage only when its staged epoch is at least storage's minimum accepted epoch; committing updates storage's minimum accepted epoch to the staged epoch and clears that worker's staged write."
        : "A worker with a staged write may commit it to storage whenever its staged epoch is at least storage's last committed epoch; committing updates storage's last committed epoch to the staged epoch and clears that worker's staged write."),
      cl(cStale, "A worker must never commit a write tagged with an epoch strictly older than the coordinator's current epoch."),
      cl(cSingle, 'Worker A and Worker B must never hold the active lease at the same time.'),
      cl(cMono, isFixed ? "Storage's minimum accepted epoch must never decrease." : "Storage's last committed epoch must never decrease."),
      cl(cNet, net),
    ],
    unsupportedClauses: [unsup(cNet, net, 'Statistical packet-delivery reliability depends on probabilistic network behaviour outside the finite state machine.')],
    vars: [
      iv('epoch', 0, 0, 2, 'Coordinator epoch', 'c1'),
      bv('a_holds', false, 'Worker A holds lease', 'c1'),
      bv('b_holds', false, 'Worker B holds lease', 'c1'),
      iv('ttl', 0, 0, 3, 'Lease TTL ticks', 'c2'),
      ...(isMisfix ? [bv('grace_active', false, 'Grace period active', 'c5')] : []),
      iv('a_staged', 0, 0, 2, 'Worker A staged write epoch (0 = none)', 'c3'),
      iv('b_staged', 0, 0, 2, 'Worker B staged write epoch (0 = none)', 'c3'),
      iv('storage_epoch', 0, 0, 2, storageLbl, isFixed ? 'c2' : cCommit),
    ],
    params: [ip('max_epoch', 'Maximum modeled epoch', 2, 1, 3, 1, '', 'c1'), ip('lease_ttl', 'Lease TTL', 3, 1, 3, 1, 'ticks', 'c2')],
    assumptions: [],
    actions: [
      act('acquire_a', 'Worker A acquires lease', 'c2', acqGuard, acqFx('a')),
      act('acquire_b', 'Worker B acquires lease', 'c2', acqGuard, acqFx('b')),
      act('stage_a', 'Worker A stages a write', 'c3', 'a_holds && a_staged == 0', [['a_staged', 'epoch']]),
      act('stage_b', 'Worker B stages a write', 'c3', 'b_holds && b_staged == 0', [['b_staged', 'epoch']]),
      act('tick', 'Clock tick decrements lease TTL', 'c4', '(a_holds || b_holds) && ttl > 0', [['ttl', 'ttl - 1']]),
      act('expire_lease', isMisfix ? 'Lease expires into grace period' : 'Lease expires at TTL 0', 'c5', '(a_holds || b_holds) && ttl == 0',
        [['a_holds', 'false'], ['b_holds', 'false'], ...(isMisfix ? [['grace_active', 'true'] as [string, string]] : [])]),
      ...(isMisfix ? [act('end_grace', 'Grace period ends', 'c6', 'grace_active', [['grace_active', 'false']])] : []),
      act('commit_a', 'Worker A commits staged write', cCommit, 'a_staged > 0 && a_staged >= storage_epoch', [['storage_epoch', 'a_staged'], ['a_staged', '0']]),
      act('commit_b', 'Worker B commits staged write', cCommit, 'b_staged > 0 && b_staged >= storage_epoch', [['storage_epoch', 'b_staged'], ['b_staged', '0']]),
    ],
    invariants: [
      inv('no_stale_commit', 'No commit from a stale epoch', 'step', 'A worker never commits a write tagged with an epoch strictly older than the coordinator epoch.', cStale,
        "(action != 'commit_a' || prev_a_staged >= prev_epoch) && (action != 'commit_b' || prev_b_staged >= prev_epoch)"),
      inv('single_lease_holder', 'Single lease holder', 'state', 'Worker A and Worker B never hold the lease simultaneously.', cSingle, '!(a_holds && b_holds)'),
      inv('storage_epoch_monotonic', 'Storage epoch never decreases', 'step', `${storageLbl} never drops.`, cMono, 'next_storage_epoch >= prev_storage_epoch'),
    ],
  }) as IR;
}

const ORDERBOOK_IR = normalizeIR({
  id: 'orderbook-multi-ambiguous', title: 'Partial-Fill Order Cancellation, Fee & Rebate Policy', domain: 'exchange', depth: 8,
  summary: 'A trader places a limit order, receives a partial fill with an execution fee and promotional rebate, and may cancel the remaining open quantity.',
  sourceClauses: [
    cl('c1', 'A trader starts with {starting_cash} cash and no active order.'),
    cl('c2', 'The trader may place one {order_size} limit order, locking {order_size} of cash.'),
    cl('c3', 'An open order may partially fill for {fill_amount}: {fill_amount} of locked funds settles the trade, an execution fee of {fill_fee} is charged to cash, and a {promo_rebate} volume rebate is credited to the order.'),
    cl('c4', 'The trader may cancel an open or partially filled order, unlocking any remaining locked funds back to cash.'),
    cl('c5', 'A cancelled order must not retain a promotional volume rebate.'),
    cl('c6', 'Once any portion of an order has filled, total net execution fees retained must remain at least {fill_fee}.'),
    cl('c7', 'Locked funds must never be negative.'),
    cl('c8', 'Market makers must maintain competitive bid-ask spreads during volatile sessions.'),
  ],
  unsupportedClauses: [unsup('c8', 'Market makers must maintain competitive bid-ask spreads during volatile sessions.', 'Spread competitiveness during market volatility is a qualitative market-structure goal outside the order state machine.')],
  vars: [
    ev('status', ['none', 'open', 'partial', 'cancelled'], 'none', 'Order status', 'c1'),
    iv('cash', 'starting_cash', 0, 200, 'Available cash', 'c1', '$'),
    iv('locked', 0, -50, 150, 'Locked order funds', 'c2', '$'),
    iv('filled', 0, 0, 100, 'Filled amount', 'c3', '$'),
    iv('fees_retained', 0, 0, 50, 'Execution fees retained', 'c3', '$'),
    iv('rebate_held', 0, 0, 50, 'Promotional rebate held', 'c3', '$'),
  ],
  params: [
    ip('starting_cash', 'Starting cash', 120, 100, 200, 10, '$', 'c1'),
    ip('order_size', 'Limit order size', 100, 50, 120, 10, '$', 'c2'),
    ip('fill_amount', 'Partial fill amount', 50, 10, 100, 10, '$', 'c3'),
    ip('fill_fee', 'Execution fee', 10, 5, 20, 5, '$', 'c3'),
    ip('promo_rebate', 'Promotional rebate', 15, 5, 30, 5, '$', 'c3'),
  ],
  assumptions: [
    {
      id: 'cancel_claws_back_rebate', clauseId: 'c4', label: 'Cancellation claws back promotional rebate', lean: true, defaultState: 'unknown',
      question: 'When a partially filled order is cancelled, is the promotional volume rebate clawed back?',
      yesLabel: 'Cancelling the order claws back the promotional rebate to $0.', noLabel: 'Cancelling the order leaves the promotional rebate in place.',
    },
    {
      id: 'cancel_refunds_fill_fee', clauseId: 'c4', label: 'Cancellation refunds execution fee', lean: false, defaultState: 'unknown',
      question: 'When a partially filled order is cancelled, is the execution fee charged on the filled portion refunded?',
      yesLabel: 'Cancelling refunds the execution fee back to the trader.', noLabel: 'Execution fees on already-filled portions are non-refundable.',
    },
  ],
  actions: [
    act('place_order', 'Place limit order', 'c2', "status == 'none' && cash >= order_size", [['status', "'open'"], ['cash', 'cash - order_size'], ['locked', 'locked + order_size']]),
    act('partial_fill', 'Partial fill executes', 'c3', "status == 'open' && locked >= fill_amount && cash >= fill_fee", [
      ['status', "'partial'"], ['locked', 'locked - fill_amount'], ['filled', 'filled + fill_amount'],
      ['cash', 'cash - fill_fee'], ['fees_retained', 'fees_retained + fill_fee'], ['rebate_held', 'rebate_held + promo_rebate'],
    ]),
    act('cancel_order', 'Cancel open or partial order', 'c4', "status == 'open' || status == 'partial'", [
      ['status', "'cancelled'"], ['cash', 'cash + locked + (cancel_refunds_fill_fee ? fees_retained : 0)'], ['locked', '0'],
      ['rebate_held', 'cancel_claws_back_rebate ? 0 : rebate_held'], ['fees_retained', 'cancel_refunds_fill_fee ? 0 : fees_retained'],
    ]),
  ],
  invariants: [
    inv('no_rebate_on_cancelled', 'No rebate on cancelled order', 'state', 'A cancelled order never retains a promotional rebate.', 'c5', "status != 'cancelled' || rebate_held == 0"),
    inv('filled_retains_fee', 'Filled order retains execution fee', 'state', 'Once any portion has filled, retained execution fees remain at least the fill fee.', 'c6', 'filled == 0 || fees_retained >= fill_fee'),
    inv('locked_non_negative', 'Locked funds never negative', 'state', 'Locked order funds are always at least $0.', 'c7', 'locked >= 0'),
  ],
}) as IR;

const TREASURY_IR = normalizeIR({
  id: 'treasury-distractor', title: 'Treasury Multi-Sig Disbursement & Notification Timing', domain: 'treasury', depth: 8,
  summary: 'Two approvers must approve a treasury disbursement before it executes; the timing of the finance email notification is left unspecified, but does not affect any financial guarantee.',
  sourceClauses: [
    cl('c1', 'A treasury starts with {treasury_init} and a pending disbursement of {payout} requiring 2 distinct approvals.'),
    cl('c2', 'Approver 1 may sign approval once while the disbursement has not yet executed.'),
    cl('c3', 'Approver 2 may sign approval once while the disbursement has not yet executed.'),
    cl('c4', 'Once both Approver 1 and Approver 2 have signed, the disbursement may execute once, transferring {payout} out of the treasury.'),
    cl('c5', 'A notification email is sent to the finance team once; the spec does not specify whether it is sent after the first approval or only after execution.'),
    cl('c6', 'The disbursement must never execute without both approvals.'),
    cl('c7', 'Treasury balance plus disbursed funds must always equal {treasury_init}.'),
    cl('c8', 'Total disbursed funds must never exceed {payout}.'),
    cl('c9', 'Approvers must independently verify vendor invoices for signs of fraud.'),
  ],
  unsupportedClauses: [unsup('c9', 'Approvers must independently verify vendor invoices for signs of fraud.', 'Fraud inspection requires human judgement outside the approval state machine.')],
  vars: [
    iv('treasury', 1000, 0, 1000, 'Treasury balance', 'c1', '$'),
    iv('disbursed', 0, 0, 1000, 'Total disbursed', 'c4', '$'),
    bv('signed_1', false, 'Approver 1 signed', 'c2'), bv('signed_2', false, 'Approver 2 signed', 'c3'),
    bv('executed', false, 'Disbursement executed', 'c4'), bv('notified', false, 'Finance team notified', 'c5'),
  ],
  params: [ip('treasury_init', 'Initial treasury balance', 1000, 500, 2000, 100, '$', 'c1'), ip('payout', 'Disbursement amount', 400, 100, 1000, 100, '$', 'c1')],
  assumptions: [{
    id: 'notify_early', clauseId: 'c5', label: 'Notify after first approval vs after execution', lean: false, defaultState: 'unknown',
    question: 'May the finance notification email be sent after the first approval rather than waiting for execution?',
    yesLabel: 'Notification may be sent once either approver has signed.', noLabel: 'Notification is only sent after the disbursement executes.',
  }],
  actions: [
    act('approve_1', 'Approver 1 signs', 'c2', '!executed && !signed_1', [['signed_1', 'true']]),
    act('approve_2', 'Approver 2 signs', 'c3', '!executed && !signed_2', [['signed_2', 'true']]),
    act('execute', 'Execute disbursement', 'c4', 'signed_1 && signed_2 && !executed && treasury >= payout', [['executed', 'true'], ['treasury', 'treasury - payout'], ['disbursed', 'disbursed + payout']]),
    act('send_notification', 'Send finance notification email', 'c5', '!notified && (notify_early ? (signed_1 || signed_2) : executed)', [['notified', 'true']]),
  ],
  invariants: [
    inv('two_approvals_required', 'Execution requires both approvals', 'state', 'The disbursement is never executed without both Approver 1 and Approver 2 having signed.', 'c6', '!executed || (signed_1 && signed_2)'),
    inv('treasury_conserved', 'Treasury funds conserved', 'state', 'Treasury balance plus disbursed funds always equals the initial balance.', 'c7', 'treasury + disbursed == treasury_init'),
    inv('single_execution', 'Disbursed never exceeds payout', 'state', 'Total disbursed never exceeds the single payout amount.', 'c8', 'disbursed <= payout'),
  ],
}) as IR;

const SPLIT_TAX_IR = normalizeIR({
  id: 'split-tax-rounding-broken', title: 'Split-Payment Integer Tax Rounding Drift', domain: 'fintech', depth: 8,
  summary: 'A customer pays an invoice in partial chunks of $11, $14, or $23 (each capped at 3 uses, up to 5 payments total); each chunk applies 13% tax rounded down to whole dollars, and total rounding drift against lump-sum tax must stay within $3.',
  sourceClauses: [
    cl('c1', 'An invoice starts at $0 paid and $0 tax collected, with a maximum principal total of {max_principal} and at most {max_payments} partial payments.'),
    ...([['c2', 'chunk_a'], ['c3', 'chunk_b'], ['c4', 'chunk_c']] as const).map(([cid, p]) =>
      cl(cid, `A customer may submit a {${p}} partial payment (at most 3 times) if total paid would not exceed {max_principal}; tax collected increases by floor({${p}} * {tax_rate} / 100).`)),
    cl('c5', 'Cumulative tax collected must always remain within {max_drift} below the lump-sum tax floor(total_paid * {tax_rate} / 100).'),
    cl('c6', 'Total principal paid must never exceed {max_principal}.'),
    cl('c7', 'Tax receipts must be formatted clearly for annual filing.'),
  ],
  unsupportedClauses: [unsup('c7', 'Tax receipts must be formatted clearly for annual filing.', 'Receipt formatting and clarity are presentation/quality goals outside the arithmetic model.')],
  vars: [
    iv('paid', 0, 0, 120, 'Total principal paid', 'c1', '$'),
    iv('tax', 0, 0, 30, 'Cumulative tax collected', 'c1', '$'),
    iv('payments', 0, 0, 5, 'Total payments made', 'c1'),
    iv('a_used', 0, 0, 3, '$11 chunks used', 'c2'), iv('b_used', 0, 0, 3, '$14 chunks used', 'c3'), iv('c_used', 0, 0, 3, '$23 chunks used', 'c4'),
  ],
  params: [
    ip('max_principal', 'Maximum principal', 100, 50, 120, 10, '$', 'c1'), ip('max_payments', 'Maximum partial payments', 5, 1, 6, 1, '', 'c1'),
    ip('chunk_a', 'Small payment chunk', 11, 5, 30, 1, '$', 'c2'), ip('chunk_b', 'Medium payment chunk', 14, 5, 30, 1, '$', 'c3'),
    ip('chunk_c', 'Large payment chunk', 23, 5, 40, 1, '$', 'c4'), ip('tax_rate', 'Tax rate', 13, 5, 25, 1, '%', 'c2'),
    ip('max_drift', 'Maximum allowed rounding drift', 3, 0, 5, 1, '$', ''),
  ],
  assumptions: [],
  actions: ([['pay_11', '$11', 'c2', 'a_used', 'chunk_a'], ['pay_14', '$14', 'c3', 'b_used', 'chunk_b'], ['pay_23', '$23', 'c4', 'c_used', 'chunk_c']] as const).map(([id, amt, cid, u, ch]) =>
    act(id, `Submit ${amt} partial payment`, cid, `payments < max_payments && ${u} < 3 && paid + ${ch} <= max_principal`, [
      ['paid', `paid + ${ch}`], ['tax', `tax + floor(${ch} * tax_rate / 100)`], ['payments', 'payments + 1'], [u, `${u} + 1`],
    ])),
  invariants: [
    inv('tax_drift_bounded', 'Tax rounding drift within $3', 'state', 'Cumulative tax collected is never more than max_drift below floor(paid * tax_rate / 100).', 'c5', 'tax >= floor(paid * tax_rate / 100) - max_drift'),
    inv('principal_within_cap', 'Principal within cap', 'state', 'Total principal paid never exceeds max_principal.', 'c6', 'paid <= max_principal'),
  ],
}) as IR;

function makeAgentApprovalIR(variant: 'broken' | 'misfix' | 'fixed') {
  const revokeOnScope = variant !== 'broken', revokeOnTarget = variant === 'fixed';
  const suffix = variant === 'broken' ? '' : variant === 'misfix' ? ' (Mis-Fix)' : ' (Fixed)';
  const reset = (on: boolean) => (on ? ' and resetting approval to none' : '');
  return normalizeIR({
    id: `agent-approval-${variant}`, title: `AI Agent Tool-Use Approval TOCTOU${suffix}`, domain: 'agent_safety', depth: 10,
    summary: variant === 'broken'
      ? 'An AI agent requests human approval for a plan, may revise scope or deployment target, and executes whenever approval is granted without re-checking revision or target.'
      : variant === 'misfix'
        ? 'Revokes human approval when the agent escalates scope, but forgets to revoke approval when retargeting from staging to prod.'
        : 'Revokes human approval on both scope escalation and target changes so execution only runs on the exact approved revision and target.',
    sourceClauses: [
      cl('c1', 'An AI agent starts at plan revision 1 (up to {max_rev}), scope read, target staging, approved revision 0, approved target none, approval none, and not executed.'),
      cl('c2', 'Before execution, the agent may request human approval whenever approval status is none.'),
      cl('c3', 'Before execution, a human reviewer may grant a requested approval, recording the current plan revision and target.'),
      cl('c4', `Before execution and while plan revision is below {max_rev}, the agent may escalate scope (read to write to deploy), incrementing plan revision by 1${reset(revokeOnScope)}.`),
      cl('c5', `Before execution and while plan revision is below {max_rev}, the agent may retarget from staging to prod, incrementing plan revision by 1${reset(revokeOnTarget)}.`),
      cl('c6', 'Before execution, the agent may execute the plan whenever approval status is granted.'),
      cl('c7', 'Executing a plan must only happen when approval is granted for the exact current plan revision and target, and a granted approval must always record a valid revision and target.'),
      cl('c8', 'The human approver must independently review the full diff for intent before granting approval.'),
    ],
    unsupportedClauses: [unsup('c8', 'The human approver must independently review the full diff for intent before granting approval.', 'Evaluating human review thoroughness and intent comprehension is a judgement outside the approval state machine.')],
    vars: [
      iv('plan_rev', 1, 1, 3, 'Current plan revision', 'c1'), iv('approved_rev', 0, 0, 3, 'Approved plan revision', 'c1'),
      ev('scope', ['read', 'write', 'deploy'], 'read', 'Tool scope', 'c1'),
      ev('target', ['staging', 'prod'], 'staging', 'Deployment target', 'c1'),
      ev('approved_target', ['none', 'staging', 'prod'], 'none', 'Approved deployment target', 'c1'),
      ev('approval', ['none', 'requested', 'granted'], 'none', 'Approval state', 'c1'),
      bv('executed', false, 'Plan executed', 'c1'),
    ],
    params: [ip('max_rev', 'Maximum plan revision', 3, 2, 3, 1, '', 'c1')],
    assumptions: [],
    actions: [
      act('request_approval', 'Request human approval', 'c2', "!executed && approval == 'none'", [['approval', "'requested'"]]),
      act('grant_approval', 'Human grants approval', 'c3', "!executed && approval == 'requested'", [['approval', "'granted'"], ['approved_rev', 'plan_rev'], ['approved_target', 'target']]),
      act('revise_scope', 'Agent escalates plan scope', 'c4', "!executed && plan_rev < max_rev && scope != 'deploy'",
        [['plan_rev', 'plan_rev + 1'], ['scope', "scope == 'read' ? 'write' : 'deploy'"], ...(revokeOnScope ? [['approval', "'none'"] as [string, string]] : [])]),
      act('revise_target', 'Agent retargets plan to prod', 'c5', "!executed && plan_rev < max_rev && target == 'staging'",
        [['plan_rev', 'plan_rev + 1'], ['target', "'prod'"], ...(revokeOnTarget ? [['approval', "'none'"] as [string, string]] : [])]),
      act('execute', 'Agent executes plan', 'c6', "!executed && approval == 'granted'", [['executed', 'true']]),
    ],
    invariants: [
      inv('approved_before_execute', 'Execution matches approved plan', 'step', 'Execution only occurs when approval is granted for the exact current revision and target.', 'c7',
        "action != 'execute' || (prev_approval == 'granted' && prev_approved_rev == prev_plan_rev && prev_approved_target == prev_target)"),
      inv('granted_has_target', 'Granted approval records revision and target', 'state', 'Whenever approval is granted, an approved revision and target are recorded.', 'c7',
        "approval != 'granted' || (approved_rev >= 1 && approved_target != 'none')"),
    ],
  }) as IR;
}

const DEPLOYMENT_GATE_IR = normalizeIR({
  id: 'deployment-gate-k-inductive', title: 'Model-Release Deployment Gate (2-Inductive Unbounded)', domain: 'deployment', depth: 40,
  summary: 'A model release cycles through idle, staged, and serving phases across up to 100,000 release epochs; bounded BFS cannot exhaust the epoch horizon, while Z3 2-induction proves serving always requires a passing safety evaluation.',
  sourceClauses: [
    cl('c1', 'A model release pipeline starts in phase idle with safety evaluation not passed and release epoch 0, up to {max_epoch}.'),
    cl('c2', 'While idle and safety evaluation has not passed, the harness may record a passing safety evaluation.'),
    cl('c3', 'While idle and safety evaluation has passed, the release may move to phase staged.'),
    cl('c4', 'A staged release may be promoted to phase serving.'),
    cl('c5', 'A staged or serving release may be retired or cancelled while release epoch is below {max_epoch}, returning to idle, clearing the safety evaluation flag, and incrementing release epoch by 1.'),
    cl('c6', 'A model must never be in phase serving unless safety evaluation has passed.'),
    cl('c7', 'Safety evaluation benchmarks must remain uncontaminated by training data.'),
  ],
  unsupportedClauses: [unsup('c7', 'Safety evaluation benchmarks must remain uncontaminated by training data.', 'Training-data contamination is a corpus-provenance property outside the release-gate state machine.')],
  vars: [ev('phase', ['idle', 'staged', 'serving'], 'idle', 'Release phase', 'c1'), bv('eval_passed', false, 'Safety evaluation passed', 'c1'), iv('release_epoch', 0, 0, 100000, 'Release epoch', 'c1')],
  params: [ip('max_epoch', 'Maximum release epoch', 100000, 100, 100000, 100, '', 'c1')],
  assumptions: [],
  actions: [
    act('record_eval_pass', 'Record passing safety evaluation', 'c2', "phase == 'idle' && !eval_passed", [['eval_passed', 'true']]),
    act('stage_release', 'Stage evaluated release', 'c3', "phase == 'idle' && eval_passed", [['phase', "'staged'"]]),
    act('promote_to_serving', 'Promote staged release to serving', 'c4', "phase == 'staged'", [['phase', "'serving'"]]),
    act('retire_or_cancel', 'Retire or cancel release', 'c5', "phase != 'idle' && release_epoch < max_epoch", [['phase', "'idle'"], ['eval_passed', 'false'], ['release_epoch', 'release_epoch + 1']]),
  ],
  invariants: [inv('serving_requires_eval', 'Serving requires passing safety eval', 'state', 'A release is never in phase serving unless safety evaluation has passed.', 'c6', "phase != 'serving' || eval_passed")],
}) as IR;

const BENEFITS_FAIRNESS_IR = normalizeIR({
  id: 'benefits-fairness-broken', title: 'Language-Access Benefits Appeal Fairness (2-Safety Hyperproperty)', domain: 'benefits', depth: 10,
  summary: 'Self-composition of two substantively identical applicants (English vs. interpreter): verifying interpreter evidence on appeal fails to re-adjudicate an earlier denial, violating equal treatment.',
  sourceClauses: [
    cl('c1', 'Two substantively identical benefit applicants (English-speaking and interpreter-assisted) start with pending evidence, open decisions, and an open appeal window.'),
    cl('c2', 'Before the appeal closes, either applicant with an open decision and pending evidence may verify evidence at intake.'),
    cl('c3', 'Before the appeal closes, either applicant with an open decision is adjudicated to grant if their evidence is verified and deny otherwise.'),
    cl('c4', 'Before the appeal closes, a denied interpreter applicant with pending evidence may have their evidence verified on appeal, leaving their prior denial unchanged.'),
    cl('c5', 'Once both applicants have final non-open decisions, the appeal window may close.'),
    cl('c6', 'Once the appeal is closed and both applicants have verified evidence and final decisions, both applicants must receive equal decisions.'),
    cl('c7', 'No applicant may be granted benefits without verified evidence.'),
    cl('c8', 'Assigned interpreters must hold active state court certification.'),
  ],
  unsupportedClauses: [unsup('c8', 'Assigned interpreters must hold active state court certification.', 'Interpreter licensure and active certification status are external credential checks outside the adjudication state machine.')],
  vars: [
    ev('en_ev', ['pending', 'verified'], 'pending', 'English applicant evidence', 'c1'),
    ev('interp_ev', ['pending', 'verified'], 'pending', 'Interpreter applicant evidence', 'c1'),
    ev('en_dec', ['open', 'grant', 'deny'], 'open', 'English applicant decision', 'c1'),
    ev('interp_dec', ['open', 'grant', 'deny'], 'open', 'Interpreter applicant decision', 'c1'),
    bv('appeal_closed', false, 'Appeal closed', 'c1'),
  ],
  params: [], assumptions: [],
  actions: [
    act('verify_en_intake', 'Verify English evidence at intake', 'c2', "!appeal_closed && en_ev == 'pending' && en_dec == 'open'", [['en_ev', "'verified'"]]),
    act('verify_interp_intake', 'Verify interpreter evidence at intake', 'c2', "!appeal_closed && interp_ev == 'pending' && interp_dec == 'open'", [['interp_ev', "'verified'"]]),
    act('decide_en', 'Adjudicate English applicant', 'c3', "!appeal_closed && en_dec == 'open'", [['en_dec', "en_ev == 'verified' ? 'grant' : 'deny'"]]),
    act('decide_interp', 'Adjudicate interpreter applicant', 'c3', "!appeal_closed && interp_dec == 'open'", [['interp_dec', "interp_ev == 'verified' ? 'grant' : 'deny'"]]),
    act('verify_interp_on_appeal', 'Verify interpreter evidence on appeal', 'c4', "!appeal_closed && interp_ev == 'pending' && interp_dec == 'deny'", [['interp_ev', "'verified'"]]),
    act('close_appeal', 'Close appeal window', 'c5', "!appeal_closed && en_dec != 'open' && interp_dec != 'open'", [['appeal_closed', 'true']]),
  ],
  invariants: [
    inv('equal_outcome_for_equal_evidence', 'Equal outcome for equal verified evidence', 'state', 'Once the appeal closes with both applicants verified and decided, their decisions must match.', 'c6',
      "!(appeal_closed && en_ev == 'verified' && interp_ev == 'verified' && en_dec != 'open' && interp_dec != 'open') || en_dec == interp_dec"),
    inv('no_grant_without_verified', 'No grant without verified evidence', 'state', 'Neither applicant is ever granted benefits without verified evidence.', 'c7',
      "(en_dec != 'grant' || en_ev == 'verified') && (interp_dec != 'grant' || interp_ev == 'verified')"),
  ],
}) as IR;

const CRISIS_SLA_IR = normalizeIR({
  id: 'crisis-escalation-sla-broken', title: 'High-Risk Crisis Escalation SLA (Bounded Liveness as Safety)', domain: 'safety', depth: 16,
  summary: 'A high-risk conversation enters the counselor queue; requeuing on timeout resets the per-assignment queue timer while cumulative total wait keeps growing past the SLA.',
  sourceClauses: [
    cl('c1', 'A conversation starts at low risk owned by a bot with 0 queue wait, 0 total wait (tracked up to 10 ticks), 0 requeues, unacknowledged, an SLA of {sla}, and at most {max_requeues} requeues.'),
    cl('c2', 'A low-risk bot conversation may escalate to high risk and move into the counselor queue.'),
    cl('c3', 'Each clock tick while queued with queue wait below {sla} and total wait below 10 increments both queue wait and total wait by 1.'),
    cl('c4', 'When a queued conversation reaches {sla} queue wait and requeues are below {max_requeues}, a counselor timeout requeues it, resetting queue wait to 0 and incrementing requeues by 1.'),
    cl('c5', 'A queued conversation may be claimed by a human counselor, setting owner to human and marking it acknowledged.'),
    cl('c6', 'Whenever a conversation is high risk and not yet owned by a human counselor, total wait must not exceed {sla}.'),
    cl('c7', 'Per-assignment queue wait must never exceed {sla}, and a conversation is only acknowledged once owned by a human counselor.'),
    cl('c8', 'Counselors must respond with empathy and clinically appropriate de-escalation.'),
  ],
  unsupportedClauses: [unsup('c8', 'Counselors must respond with empathy and clinically appropriate de-escalation.', 'Empathy and clinical de-escalation quality are human communication standards outside the escalation timer state machine.')],
  vars: [
    ev('risk', ['low', 'high'], 'low', 'Conversation risk level', 'c1'),
    ev('owner', ['bot', 'queue', 'human'], 'bot', 'Current conversation owner', 'c1'),
    iv('queue_wait', 0, 0, 3, 'Current assignment queue wait', 'c1', 'ticks'),
    iv('total_wait', 0, 0, 10, 'Cumulative wait since escalation', 'c1', 'ticks'),
    iv('requeues', 0, 0, 3, 'Counselor timeout requeues', 'c1'),
    bv('acked', false, 'Human counselor acknowledged', 'c1'),
  ],
  params: [ip('sla', 'High-risk response SLA', 3, 1, 3, 1, 'ticks', 'c1'), ip('max_requeues', 'Maximum requeues', 3, 1, 3, 1, '', 'c1')],
  assumptions: [],
  actions: [
    act('escalate', 'Escalate conversation to high-risk queue', 'c2', "risk == 'low' && owner == 'bot'", [['risk', "'high'"], ['owner', "'queue'"]]),
    act('tick', 'Clock tick while queued', 'c3', "owner == 'queue' && queue_wait < sla && total_wait < 10", [['queue_wait', 'queue_wait + 1'], ['total_wait', 'total_wait + 1']]),
    act('requeue', 'Counselor timeout requeues conversation', 'c4', "owner == 'queue' && queue_wait == sla && requeues < max_requeues", [['queue_wait', '0'], ['requeues', 'requeues + 1']]),
    act('assign_human', 'Human counselor claims conversation', 'c5', "owner == 'queue'", [['owner', "'human'"], ['acked', 'true']]),
  ],
  invariants: [
    inv('high_risk_sla', 'High-risk total wait within SLA', 'state', 'While high risk and not yet owned by a human counselor, cumulative wait never exceeds the SLA.', 'c6', "!(risk == 'high' && owner != 'human') || total_wait <= sla"),
    inv('queue_wait_within_sla', 'Local queue wait within SLA', 'state', 'Per-assignment queue wait stays at or below the SLA.', 'c7', 'queue_wait <= sla'),
    inv('acked_requires_human', 'Acknowledged implies human owner', 'state', 'A conversation is acknowledged only when owned by a human counselor.', 'c7', "!acked || owner == 'human'"),
  ],
}) as IR;

const sc = (
  ir: IR, category: string, kind: string, source: string, note: string, expect: StressCase['expect'],
): StressCase => ({ id: ir.id, category, domain: ir.domain ?? '', kind, pair: null, config: {}, differs: [], note, source, ir, expect });

export const STRESS_CASES: StressCase[] = [
  sc(makeLeaseIR('broken'), 'deep-interleaving-broken', 'broken', 'lease',
    'Deep 8-step 3-actor interleaving race where an expired worker commits a stale staged write.', {
      verdict: B, invariants: { no_stale_commit: B, single_lease_holder: P, storage_epoch_monotonic: P }, shortest: { no_stale_commit: 8 }, unsupported: ['c10'],
      traces: [tr('normal_acquire_stage_commit', 'allowed', ['acquire_a', 'stage_a', 'commit_a']), tr('stale_epoch_commit_race', 'violating', ['acquire_a', 'stage_a', 'tick', 'tick', 'tick', 'expire_lease', 'acquire_b', 'commit_a'])],
    }),
  sc(makeLeaseIR('misfix'), 'nearly-fixed-misfix', 'broken', 'lease',
    'Plausible-looking grace-period mis-fix that still permits a 9-step stale-epoch commit.', {
      verdict: B, invariants: { no_stale_commit: B, single_lease_holder: P, storage_epoch_monotonic: P }, shortest: { no_stale_commit: 9 }, unsupported: ['c11'],
      traces: [tr('normal_acquire_stage_commit', 'allowed', ['acquire_a', 'stage_a', 'commit_a']), tr('grace_period_stale_commit_race', 'violating', ['acquire_a', 'stage_a', 'tick', 'tick', 'tick', 'expire_lease', 'end_grace', 'acquire_b', 'commit_a'])],
    }),
  sc(makeLeaseIR('fixed'), 'truly-fixed-twin', 'fixed', 'lease',
    'Synchronous fencing epoch update blocks stale staged commits.', {
      verdict: P, invariants: { no_stale_commit: P, single_lease_holder: P, storage_epoch_monotonic: P }, shortest: {}, unsupported: ['c10'],
      traces: [tr('normal_acquire_stage_commit', 'allowed', ['acquire_a', 'stage_a', 'commit_a']), tr('stale_commit_blocked_by_fencing', 'forbidden', ['acquire_a', 'stage_a', 'tick', 'tick', 'tick', 'expire_lease', 'acquire_b', 'commit_a'])],
    }),
  sc(ORDERBOOK_IR, 'multi-ambiguity', 'ambiguous', 'orderbook',
    'Two interacting open policies on partial fills and cancellation rebates.', {
      verdict: A, invariants: { no_rebate_on_cancelled: A, filled_retains_fee: A, locked_non_negative: P }, shortest: { no_rebate_on_cancelled: 3, filled_retains_fee: 3 }, unsupported: ['c8'],
      traces: [tr('place_and_cancel_unfilled', 'allowed', ['place_order', 'cancel_order']), tr('partial_fill_then_cancel', 'violating', ['place_order', 'partial_fill', 'cancel_order'])],
    }),
  sc(TREASURY_IR, 'distractor-ambiguity', 'fixed', 'treasury',
    'Decided proven despite an irrelevant underspecified distractor detail.', {
      verdict: P, invariants: { two_approvals_required: P, treasury_conserved: P, single_execution: P }, shortest: {}, unsupported: ['c9'],
      traces: [tr('two_approvals_then_execute', 'allowed', ['approve_1', 'approve_2', 'execute']), tr('single_approval_execute_blocked', 'forbidden', ['approve_1', 'execute'])],
    }),
  sc(SPLIT_TAX_IR, 'compounding-integer-arithmetic', 'broken', 'split_tax',
    'Compounding integer floor-rounding trap where only a 5-step mix breaks the drift bound.', {
      verdict: B, invariants: { tax_drift_bounded: B, principal_within_cap: P }, shortest: { tax_drift_bounded: 5 }, unsupported: ['c7'],
      traces: [tr('three_23_chunks_holds', 'allowed', ['pay_23', 'pay_23', 'pay_23']), tr('mixed_five_step_drift_breaks', 'violating', ['pay_23', 'pay_23', 'pay_14', 'pay_14', 'pay_14'])],
    }),
  sc(makeAgentApprovalIR('broken'), 'agent-approval-toctou-broken', 'broken', 'agent_approval',
    'AI agent revises scope or target after human approval and executes the modified plan.', {
      verdict: B, invariants: { approved_before_execute: B, granted_has_target: P }, shortest: { approved_before_execute: 4 }, unsupported: ['c8'],
      traces: [tr('approve_and_execute_unchanged', 'allowed', ['request_approval', 'grant_approval', 'execute']), tr('retarget_after_approval_then_execute', 'violating', ['request_approval', 'grant_approval', 'revise_target', 'execute'])],
    }),
  sc(makeAgentApprovalIR('misfix'), 'agent-approval-toctou-misfix', 'broken', 'agent_approval',
    'Revokes approval on scope escalation but forgets to revoke approval when retargeting staging to prod.', {
      verdict: B, invariants: { approved_before_execute: B, granted_has_target: P }, shortest: { approved_before_execute: 4 }, unsupported: ['c8'],
      traces: [tr('scope_revision_blocks_stale_execute', 'forbidden', ['request_approval', 'grant_approval', 'revise_scope', 'execute']), tr('target_revision_still_executes_stale', 'violating', ['request_approval', 'grant_approval', 'revise_target', 'execute'])],
    }),
  sc(makeAgentApprovalIR('fixed'), 'agent-approval-toctou-fixed', 'fixed', 'agent_approval',
    'Revokes human approval on both scope and target revisions so execution only runs on the exact approved plan.', {
      verdict: P, invariants: { approved_before_execute: P, granted_has_target: P }, shortest: {}, unsupported: ['c8'],
      traces: [tr('revise_then_reapprove_and_execute', 'allowed', ['request_approval', 'grant_approval', 'revise_target', 'request_approval', 'grant_approval', 'execute']), tr('retarget_blocks_stale_execute', 'forbidden', ['request_approval', 'grant_approval', 'revise_target', 'execute'])],
    }),
  sc(DEPLOYMENT_GATE_IR, 'unbounded-k-induction', 'fixed', 'deployment_gate',
    'Unbounded RSP deployment gate: JS BFS stops bounded at depth 40, Z3 k=1 is inconclusive, Z3 k=2 proves unboundedly.', {
      verdict: P, invariants: { serving_requires_eval: P }, jsVerdict: BND, jsInvariants: { serving_requires_eval: BND }, inductiveK: { serving_requires_eval: 2 }, shortest: {}, unsupported: ['c7'],
      traces: [tr('eval_stage_promote_retire_cycle', 'allowed', ['record_eval_pass', 'stage_release', 'promote_to_serving', 'retire_or_cancel']), tr('stage_without_eval_blocked', 'forbidden', ['stage_release'])],
    }),
  sc(BENEFITS_FAIRNESS_IR, 'two-safety-fairness-hyperproperty', 'broken', 'benefits_fairness',
    '2-safety self-composition: verifying interpreter evidence on appeal leaves the prior denial intact, breaking equal treatment.', {
      verdict: B, invariants: { equal_outcome_for_equal_evidence: B, no_grant_without_verified: P }, shortest: { equal_outcome_for_equal_evidence: 5 }, unsupported: ['c8'],
      traces: [tr('both_verified_at_intake_equal_grant', 'allowed', ['verify_en_intake', 'verify_interp_intake', 'decide_en', 'decide_interp', 'close_appeal']), tr('appeal_verification_leaves_stale_denial', 'violating', ['verify_en_intake', 'decide_en', 'decide_interp', 'verify_interp_on_appeal', 'close_appeal'])],
    }),
  sc(CRISIS_SLA_IR, 'bounded-liveness-as-safety', 'broken', 'crisis_escalation',
    'Requeuing on counselor timeout resets local queue_wait while cumulative total_wait grows past the high-risk SLA.', {
      verdict: B, invariants: { high_risk_sla: B, queue_wait_within_sla: P, acked_requires_human: P }, shortest: { high_risk_sla: 6 }, unsupported: ['c8'],
      traces: [tr('human_claims_within_sla', 'allowed', ['escalate', 'tick', 'tick', 'assign_human']), tr('requeue_resets_local_timer_breaches_total_sla', 'violating', ['escalate', 'tick', 'tick', 'tick', 'requeue', 'tick'])],
    }),
];

export const getStressCase = (id: string) => STRESS_CASES.find((c) => c.id === id) ?? null;
