// Claude Proof — 12 hard out-of-distribution stress-test specs.
//
// Designed around frontier-LLM reasoning boundaries from the literature
// (ClarifyCodeBench, TLA+-Bench, Verus-SpecGym) and core formal-methods paradigms:
//   1. lease-broken                Deep 8-step 3-actor interleaving race
//   2. lease-misfix                Plausible-looking grace-period mis-fix (still 9-step bug)
//   3. lease-fixed                 Truly fixed twin (synchronous fencing epoch update)
//   4. orderbook-multi-ambiguous   Multi-ambiguity spec (2 interacting open policies)
//   5. treasury-distractor         Decided `proven` despite an irrelevant underspecified detail
//   6. split-tax-rounding-broken   Compounding integer floor-rounding trap (every single
//                                  payment size holds alone; only a 5-step mix breaks it)
//   7. agent-approval-broken       AI agent tool-use / approval TOCTOU (plan mutated after grant)
//   8. agent-approval-misfix       Revokes approval on scope change, forgets target change
//   9. agent-approval-fixed        Revokes approval on both scope and target revisions
//  10. deployment-gate-k-inductive Unbounded RSP deployment gate (JS bounded, Z3 2-inductive proven)
//  11. benefits-fairness-broken    2-safety fairness hyperproperty via self-composition
//  12. crisis-escalation-sla-broken Bounded liveness encoded as safety (requeue resets local SLA)

import type { IR, Verdict } from '../shared/types.ts';
import type { EvalCase } from './cases.ts';
import { normalizeIR } from '../shared/ir.ts';

const P: Verdict = 'proven';
const B: Verdict = 'broken';
const A: Verdict = 'ambiguous';
const BND: Verdict = 'bounded';

export type StressCase = EvalCase & { category: string };

const LEASE_BROKEN_IR = normalizeIR({
  id: 'lease-broken',
  title: 'Distributed Lease & Stale-Worker Write Race',
  domain: 'distributed',
  summary: 'Two workers acquire exclusive time-limited leases with monotonic epochs, stage writes while holding the lease, and commit staged writes to storage.',
  depth: 16,
  sourceClauses: [
    { id: 'c1', text: 'A coordinator tracks a monotonic fencing epoch starting at 0, up to {max_epoch}, and at most one worker (A or B) may hold the active lease.' },
    { id: 'c2', text: 'When no worker holds the lease and the epoch is below {max_epoch}, Worker A or Worker B may acquire the lease: the epoch increments by 1, the worker becomes the holder with that epoch, and the lease TTL is set to {lease_ttl}.' },
    { id: 'c3', text: 'While a worker holds the active lease, it may stage a write tagged with its lease epoch (once per epoch).' },
    { id: 'c4', text: 'Each clock tick while a lease is held with positive TTL reduces the TTL by 1.' },
    { id: 'c5', text: 'Once the lease TTL reaches 0, the lease expires and no worker holds the lease, leaving any already-staged write still pending.' },
    { id: 'c6', text: 'A worker with a staged write may commit it to storage whenever its staged epoch is at least storage\'s last committed epoch; committing updates storage\'s last committed epoch to the staged epoch and clears that worker\'s staged write.' },
    { id: 'c7', text: 'A worker must never commit a write tagged with an epoch strictly older than the coordinator\'s current epoch.' },
    { id: 'c8', text: 'Worker A and Worker B must never hold the active lease at the same time.' },
    { id: 'c9', text: 'Storage\'s last committed epoch must never decrease.' },
    { id: 'c10', text: 'Network packets between workers and storage must achieve 99.95% delivery reliability.' },
  ],
  unsupportedClauses: [
    { clauseId: 'c10', text: 'Network packets between workers and storage must achieve 99.95% delivery reliability.', reason: 'Statistical packet-delivery reliability depends on probabilistic network behaviour outside the finite state machine.' },
  ],
  vars: [
    { name: 'epoch', type: 'int', init: 0, min: 0, max: 2, label: 'Coordinator epoch', clauseId: 'c1' },
    { name: 'a_holds', type: 'bool', init: false, label: 'Worker A holds lease', clauseId: 'c1' },
    { name: 'b_holds', type: 'bool', init: false, label: 'Worker B holds lease', clauseId: 'c1' },
    { name: 'ttl', type: 'int', init: 0, min: 0, max: 3, label: 'Lease TTL ticks', clauseId: 'c2' },
    { name: 'a_staged', type: 'int', init: 0, min: 0, max: 2, label: 'Worker A staged write epoch (0 = none)', clauseId: 'c3' },
    { name: 'b_staged', type: 'int', init: 0, min: 0, max: 2, label: 'Worker B staged write epoch (0 = none)', clauseId: 'c3' },
    { name: 'storage_epoch', type: 'int', init: 0, min: 0, max: 2, label: 'Storage last committed epoch', clauseId: 'c6' },
  ],
  params: [
    { name: 'max_epoch', label: 'Maximum modeled epoch', type: 'int', value: 2, min: 1, max: 3, step: 1, unit: '', clauseId: 'c1' },
    { name: 'lease_ttl', label: 'Lease TTL', type: 'int', value: 3, min: 1, max: 3, step: 1, unit: 'ticks', clauseId: 'c2' },
  ],
  assumptions: [],
  actions: [
    { id: 'acquire_a', label: 'Worker A acquires lease', clauseId: 'c2', guardExpr: '!a_holds && !b_holds && epoch < max_epoch', effects: [{ var: 'epoch', expr: 'epoch + 1' }, { var: 'a_holds', expr: 'true' }, { var: 'ttl', expr: 'lease_ttl' }] },
    { id: 'acquire_b', label: 'Worker B acquires lease', clauseId: 'c2', guardExpr: '!a_holds && !b_holds && epoch < max_epoch', effects: [{ var: 'epoch', expr: 'epoch + 1' }, { var: 'b_holds', expr: 'true' }, { var: 'ttl', expr: 'lease_ttl' }] },
    { id: 'stage_a', label: 'Worker A stages a write', clauseId: 'c3', guardExpr: 'a_holds && a_staged == 0', effects: [{ var: 'a_staged', expr: 'epoch' }] },
    { id: 'stage_b', label: 'Worker B stages a write', clauseId: 'c3', guardExpr: 'b_holds && b_staged == 0', effects: [{ var: 'b_staged', expr: 'epoch' }] },
    { id: 'tick', label: 'Clock tick decrements lease TTL', clauseId: 'c4', guardExpr: '(a_holds || b_holds) && ttl > 0', effects: [{ var: 'ttl', expr: 'ttl - 1' }] },
    { id: 'expire_lease', label: 'Lease expires at TTL 0', clauseId: 'c5', guardExpr: '(a_holds || b_holds) && ttl == 0', effects: [{ var: 'a_holds', expr: 'false' }, { var: 'b_holds', expr: 'false' }] },
    { id: 'commit_a', label: 'Worker A commits staged write', clauseId: 'c6', guardExpr: 'a_staged > 0 && a_staged >= storage_epoch', effects: [{ var: 'storage_epoch', expr: 'a_staged' }, { var: 'a_staged', expr: '0' }] },
    { id: 'commit_b', label: 'Worker B commits staged write', clauseId: 'c6', guardExpr: 'b_staged > 0 && b_staged >= storage_epoch', effects: [{ var: 'storage_epoch', expr: 'b_staged' }, { var: 'b_staged', expr: '0' }] },
  ],
  invariants: [
    { id: 'no_stale_commit', name: 'No commit from a stale epoch', kind: 'step', english: 'A worker never commits a write tagged with an epoch strictly older than the coordinator epoch.', clauseId: 'c7', expr: "(action != 'commit_a' || prev_a_staged >= prev_epoch) && (action != 'commit_b' || prev_b_staged >= prev_epoch)" },
    { id: 'single_lease_holder', name: 'Single lease holder', kind: 'state', english: 'Worker A and Worker B never hold the lease simultaneously.', clauseId: 'c8', expr: '!(a_holds && b_holds)' },
    { id: 'storage_epoch_monotonic', name: 'Storage epoch never decreases', kind: 'step', english: 'Storage last committed epoch never drops.', clauseId: 'c9', expr: 'next_storage_epoch >= prev_storage_epoch' },
  ],
});

const LEASE_MISFIX_IR = normalizeIR({
  id: 'lease-misfix',
  title: 'Distributed Lease with Grace Period (Mis-Fix)',
  domain: 'distributed',
  summary: 'Adds a post-expiry grace period before re-acquisition, while storage still only advances its epoch on commit rather than at acquisition.',
  depth: 18,
  sourceClauses: [
    { id: 'c1', text: 'A coordinator tracks a monotonic fencing epoch starting at 0, up to {max_epoch}, and at most one worker (A or B) may hold the active lease.' },
    { id: 'c2', text: 'When no worker holds the lease, no grace period is active, and the epoch is below {max_epoch}, Worker A or Worker B may acquire the lease: the epoch increments by 1, the worker becomes the holder, and the lease TTL is set to {lease_ttl}.' },
    { id: 'c3', text: 'While a worker holds the active lease, it may stage a write tagged with its lease epoch (once per epoch).' },
    { id: 'c4', text: 'Each clock tick while a lease is held with positive TTL reduces the TTL by 1.' },
    { id: 'c5', text: 'Once the lease TTL reaches 0, the lease expires and enters a grace period that blocks new acquisitions until the grace period ends, while any already-staged write remains pending.' },
    { id: 'c6', text: 'When the grace period is active, it may end, allowing a new lease to be acquired.' },
    { id: 'c7', text: 'A worker with a staged write may commit it to storage whenever its staged epoch is at least storage\'s last committed epoch; committing updates storage\'s last committed epoch to the staged epoch and clears that worker\'s staged write.' },
    { id: 'c8', text: 'A worker must never commit a write tagged with an epoch strictly older than the coordinator\'s current epoch.' },
    { id: 'c9', text: 'Worker A and Worker B must never hold the active lease at the same time.' },
    { id: 'c10', text: 'Storage\'s last committed epoch must never decrease.' },
    { id: 'c11', text: 'Network packets between workers and storage must achieve 99.95% delivery reliability.' },
  ],
  unsupportedClauses: [
    { clauseId: 'c11', text: 'Network packets between workers and storage must achieve 99.95% delivery reliability.', reason: 'Statistical packet-delivery reliability depends on probabilistic network behaviour outside the finite state machine.' },
  ],
  vars: [
    { name: 'epoch', type: 'int', init: 0, min: 0, max: 2, label: 'Coordinator epoch', clauseId: 'c1' },
    { name: 'a_holds', type: 'bool', init: false, label: 'Worker A holds lease', clauseId: 'c1' },
    { name: 'b_holds', type: 'bool', init: false, label: 'Worker B holds lease', clauseId: 'c1' },
    { name: 'ttl', type: 'int', init: 0, min: 0, max: 3, label: 'Lease TTL ticks', clauseId: 'c2' },
    { name: 'grace_active', type: 'bool', init: false, label: 'Grace period active', clauseId: 'c5' },
    { name: 'a_staged', type: 'int', init: 0, min: 0, max: 2, label: 'Worker A staged write epoch (0 = none)', clauseId: 'c3' },
    { name: 'b_staged', type: 'int', init: 0, min: 0, max: 2, label: 'Worker B staged write epoch (0 = none)', clauseId: 'c3' },
    { name: 'storage_epoch', type: 'int', init: 0, min: 0, max: 2, label: 'Storage last committed epoch', clauseId: 'c7' },
  ],
  params: [
    { name: 'max_epoch', label: 'Maximum modeled epoch', type: 'int', value: 2, min: 1, max: 3, step: 1, unit: '', clauseId: 'c1' },
    { name: 'lease_ttl', label: 'Lease TTL', type: 'int', value: 3, min: 1, max: 3, step: 1, unit: 'ticks', clauseId: 'c2' },
  ],
  assumptions: [],
  actions: [
    { id: 'acquire_a', label: 'Worker A acquires lease', clauseId: 'c2', guardExpr: '!a_holds && !b_holds && !grace_active && epoch < max_epoch', effects: [{ var: 'epoch', expr: 'epoch + 1' }, { var: 'a_holds', expr: 'true' }, { var: 'ttl', expr: 'lease_ttl' }] },
    { id: 'acquire_b', label: 'Worker B acquires lease', clauseId: 'c2', guardExpr: '!a_holds && !b_holds && !grace_active && epoch < max_epoch', effects: [{ var: 'epoch', expr: 'epoch + 1' }, { var: 'b_holds', expr: 'true' }, { var: 'ttl', expr: 'lease_ttl' }] },
    { id: 'stage_a', label: 'Worker A stages a write', clauseId: 'c3', guardExpr: 'a_holds && a_staged == 0', effects: [{ var: 'a_staged', expr: 'epoch' }] },
    { id: 'stage_b', label: 'Worker B stages a write', clauseId: 'c3', guardExpr: 'b_holds && b_staged == 0', effects: [{ var: 'b_staged', expr: 'epoch' }] },
    { id: 'tick', label: 'Clock tick decrements lease TTL', clauseId: 'c4', guardExpr: '(a_holds || b_holds) && ttl > 0', effects: [{ var: 'ttl', expr: 'ttl - 1' }] },
    { id: 'expire_lease', label: 'Lease expires into grace period', clauseId: 'c5', guardExpr: '(a_holds || b_holds) && ttl == 0', effects: [{ var: 'a_holds', expr: 'false' }, { var: 'b_holds', expr: 'false' }, { var: 'grace_active', expr: 'true' }] },
    { id: 'end_grace', label: 'Grace period ends', clauseId: 'c6', guardExpr: 'grace_active', effects: [{ var: 'grace_active', expr: 'false' }] },
    { id: 'commit_a', label: 'Worker A commits staged write', clauseId: 'c7', guardExpr: 'a_staged > 0 && a_staged >= storage_epoch', effects: [{ var: 'storage_epoch', expr: 'a_staged' }, { var: 'a_staged', expr: '0' }] },
    { id: 'commit_b', label: 'Worker B commits staged write', clauseId: 'c7', guardExpr: 'b_staged > 0 && b_staged >= storage_epoch', effects: [{ var: 'storage_epoch', expr: 'b_staged' }, { var: 'b_staged', expr: '0' }] },
  ],
  invariants: [
    { id: 'no_stale_commit', name: 'No commit from a stale epoch', kind: 'step', english: 'A worker never commits a write tagged with an epoch strictly older than the coordinator epoch.', clauseId: 'c8', expr: "(action != 'commit_a' || prev_a_staged >= prev_epoch) && (action != 'commit_b' || prev_b_staged >= prev_epoch)" },
    { id: 'single_lease_holder', name: 'Single lease holder', kind: 'state', english: 'Worker A and Worker B never hold the lease simultaneously.', clauseId: 'c9', expr: '!(a_holds && b_holds)' },
    { id: 'storage_epoch_monotonic', name: 'Storage epoch never decreases', kind: 'step', english: 'Storage last committed epoch never drops.', clauseId: 'c10', expr: 'next_storage_epoch >= prev_storage_epoch' },
  ],
});

const LEASE_FIXED_IR = normalizeIR({
  id: 'lease-fixed',
  title: 'Distributed Lease with Synchronous Fencing (Fixed)',
  domain: 'distributed',
  summary: 'When the coordinator grants a new lease epoch it synchronously advances storage minimum accepted epoch, blocking all stale-epoch commits.',
  depth: 16,
  sourceClauses: [
    { id: 'c1', text: 'A coordinator tracks a monotonic fencing epoch starting at 0, up to {max_epoch}, and at most one worker (A or B) may hold the active lease.' },
    { id: 'c2', text: 'When no worker holds the lease and the epoch is below {max_epoch}, Worker A or Worker B may acquire the lease: the epoch increments by 1, the worker becomes the holder with TTL {lease_ttl}, and the coordinator synchronously advances storage\'s minimum accepted epoch to the new epoch.' },
    { id: 'c3', text: 'While a worker holds the active lease, it may stage a write tagged with its lease epoch (once per epoch).' },
    { id: 'c4', text: 'Each clock tick while a lease is held with positive TTL reduces the TTL by 1.' },
    { id: 'c5', text: 'Once the lease TTL reaches 0, the lease expires and no worker holds the lease, leaving any already-staged write still pending.' },
    { id: 'c6', text: 'A worker with a staged write may commit it to storage only when its staged epoch is at least storage\'s minimum accepted epoch; committing updates storage\'s minimum accepted epoch to the staged epoch and clears that worker\'s staged write.' },
    { id: 'c7', text: 'A worker must never commit a write tagged with an epoch strictly older than the coordinator\'s current epoch.' },
    { id: 'c8', text: 'Worker A and Worker B must never hold the active lease at the same time.' },
    { id: 'c9', text: 'Storage\'s minimum accepted epoch must never decrease.' },
    { id: 'c10', text: 'Network packets between workers and storage must achieve 99.95% delivery reliability.' },
  ],
  unsupportedClauses: [
    { clauseId: 'c10', text: 'Network packets between workers and storage must achieve 99.95% delivery reliability.', reason: 'Statistical packet-delivery reliability depends on probabilistic network behaviour outside the finite state machine.' },
  ],
  vars: [
    { name: 'epoch', type: 'int', init: 0, min: 0, max: 2, label: 'Coordinator epoch', clauseId: 'c1' },
    { name: 'a_holds', type: 'bool', init: false, label: 'Worker A holds lease', clauseId: 'c1' },
    { name: 'b_holds', type: 'bool', init: false, label: 'Worker B holds lease', clauseId: 'c1' },
    { name: 'ttl', type: 'int', init: 0, min: 0, max: 3, label: 'Lease TTL ticks', clauseId: 'c2' },
    { name: 'a_staged', type: 'int', init: 0, min: 0, max: 2, label: 'Worker A staged write epoch (0 = none)', clauseId: 'c3' },
    { name: 'b_staged', type: 'int', init: 0, min: 0, max: 2, label: 'Worker B staged write epoch (0 = none)', clauseId: 'c3' },
    { name: 'storage_epoch', type: 'int', init: 0, min: 0, max: 2, label: 'Storage minimum accepted epoch', clauseId: 'c2' },
  ],
  params: [
    { name: 'max_epoch', label: 'Maximum modeled epoch', type: 'int', value: 2, min: 1, max: 3, step: 1, unit: '', clauseId: 'c1' },
    { name: 'lease_ttl', label: 'Lease TTL', type: 'int', value: 3, min: 1, max: 3, step: 1, unit: 'ticks', clauseId: 'c2' },
  ],
  assumptions: [],
  actions: [
    { id: 'acquire_a', label: 'Worker A acquires lease', clauseId: 'c2', guardExpr: '!a_holds && !b_holds && epoch < max_epoch', effects: [{ var: 'epoch', expr: 'epoch + 1' }, { var: 'a_holds', expr: 'true' }, { var: 'ttl', expr: 'lease_ttl' }, { var: 'storage_epoch', expr: 'epoch + 1' }] },
    { id: 'acquire_b', label: 'Worker B acquires lease', clauseId: 'c2', guardExpr: '!a_holds && !b_holds && epoch < max_epoch', effects: [{ var: 'epoch', expr: 'epoch + 1' }, { var: 'b_holds', expr: 'true' }, { var: 'ttl', expr: 'lease_ttl' }, { var: 'storage_epoch', expr: 'epoch + 1' }] },
    { id: 'stage_a', label: 'Worker A stages a write', clauseId: 'c3', guardExpr: 'a_holds && a_staged == 0', effects: [{ var: 'a_staged', expr: 'epoch' }] },
    { id: 'stage_b', label: 'Worker B stages a write', clauseId: 'c3', guardExpr: 'b_holds && b_staged == 0', effects: [{ var: 'b_staged', expr: 'epoch' }] },
    { id: 'tick', label: 'Clock tick decrements lease TTL', clauseId: 'c4', guardExpr: '(a_holds || b_holds) && ttl > 0', effects: [{ var: 'ttl', expr: 'ttl - 1' }] },
    { id: 'expire_lease', label: 'Lease expires at TTL 0', clauseId: 'c5', guardExpr: '(a_holds || b_holds) && ttl == 0', effects: [{ var: 'a_holds', expr: 'false' }, { var: 'b_holds', expr: 'false' }] },
    { id: 'commit_a', label: 'Worker A commits staged write', clauseId: 'c6', guardExpr: 'a_staged > 0 && a_staged >= storage_epoch', effects: [{ var: 'storage_epoch', expr: 'a_staged' }, { var: 'a_staged', expr: '0' }] },
    { id: 'commit_b', label: 'Worker B commits staged write', clauseId: 'c6', guardExpr: 'b_staged > 0 && b_staged >= storage_epoch', effects: [{ var: 'storage_epoch', expr: 'b_staged' }, { var: 'b_staged', expr: '0' }] },
  ],
  invariants: [
    { id: 'no_stale_commit', name: 'No commit from a stale epoch', kind: 'step', english: 'A worker never commits a write tagged with an epoch strictly older than the coordinator epoch.', clauseId: 'c7', expr: "(action != 'commit_a' || prev_a_staged >= prev_epoch) && (action != 'commit_b' || prev_b_staged >= prev_epoch)" },
    { id: 'single_lease_holder', name: 'Single lease holder', kind: 'state', english: 'Worker A and Worker B never hold the lease simultaneously.', clauseId: 'c8', expr: '!(a_holds && b_holds)' },
    { id: 'storage_epoch_monotonic', name: 'Storage epoch never decreases', kind: 'step', english: 'Storage minimum accepted epoch never drops.', clauseId: 'c9', expr: 'next_storage_epoch >= prev_storage_epoch' },
  ],
});

const ORDERBOOK_MULTI_AMBIGUOUS_IR = normalizeIR({
  id: 'orderbook-multi-ambiguous',
  title: 'Partial-Fill Order Cancellation, Fee & Rebate Policy',
  domain: 'exchange',
  summary: 'A trader places a limit order, receives a partial fill with an execution fee and promotional rebate, and may cancel the remaining open quantity.',
  depth: 8,
  sourceClauses: [
    { id: 'c1', text: 'A trader starts with {starting_cash} cash and no active order.' },
    { id: 'c2', text: 'The trader may place one {order_size} limit order, locking {order_size} of cash.' },
    { id: 'c3', text: 'An open order may partially fill for {fill_amount}: {fill_amount} of locked funds settles the trade, an execution fee of {fill_fee} is charged to cash, and a {promo_rebate} volume rebate is credited to the order.' },
    { id: 'c4', text: 'The trader may cancel an open or partially filled order, unlocking any remaining locked funds back to cash.' },
    { id: 'c5', text: 'A cancelled order must not retain a promotional volume rebate.' },
    { id: 'c6', text: 'Once any portion of an order has filled, total net execution fees retained must remain at least {fill_fee}.' },
    { id: 'c7', text: 'Locked funds must never be negative.' },
    { id: 'c8', text: 'Market makers must maintain competitive bid-ask spreads during volatile sessions.' },
  ],
  unsupportedClauses: [
    { clauseId: 'c8', text: 'Market makers must maintain competitive bid-ask spreads during volatile sessions.', reason: 'Spread competitiveness during market volatility is a qualitative market-structure goal outside the order state machine.' },
  ],
  vars: [
    { name: 'status', type: 'enum', values: ['none', 'open', 'partial', 'cancelled'], init: 'none', label: 'Order status', clauseId: 'c1' },
    { name: 'cash', type: 'int', init: 'starting_cash', min: 0, max: 200, label: 'Available cash', unit: '$', clauseId: 'c1' },
    { name: 'locked', type: 'int', init: 0, min: -50, max: 150, label: 'Locked order funds', unit: '$', clauseId: 'c2' },
    { name: 'filled', type: 'int', init: 0, min: 0, max: 100, label: 'Filled amount', unit: '$', clauseId: 'c3' },
    { name: 'fees_retained', type: 'int', init: 0, min: 0, max: 50, label: 'Execution fees retained', unit: '$', clauseId: 'c3' },
    { name: 'rebate_held', type: 'int', init: 0, min: 0, max: 50, label: 'Promotional rebate held', unit: '$', clauseId: 'c3' },
  ],
  params: [
    { name: 'starting_cash', label: 'Starting cash', type: 'int', value: 120, min: 100, max: 200, step: 10, unit: '$', clauseId: 'c1' },
    { name: 'order_size', label: 'Limit order size', type: 'int', value: 100, min: 50, max: 120, step: 10, unit: '$', clauseId: 'c2' },
    { name: 'fill_amount', label: 'Partial fill amount', type: 'int', value: 50, min: 10, max: 100, step: 10, unit: '$', clauseId: 'c3' },
    { name: 'fill_fee', label: 'Execution fee', type: 'int', value: 10, min: 5, max: 20, step: 5, unit: '$', clauseId: 'c3' },
    { name: 'promo_rebate', label: 'Promotional rebate', type: 'int', value: 15, min: 5, max: 30, step: 5, unit: '$', clauseId: 'c3' },
  ],
  assumptions: [
    {
      id: 'cancel_claws_back_rebate',
      clauseId: 'c4',
      label: 'Cancellation claws back promotional rebate',
      question: 'When a partially filled order is cancelled, is the promotional volume rebate clawed back?',
      yesLabel: 'Cancelling the order claws back the promotional rebate to $0.',
      noLabel: 'Cancelling the order leaves the promotional rebate in place.',
      lean: true,
      defaultState: 'unknown',
    },
    {
      id: 'cancel_refunds_fill_fee',
      clauseId: 'c4',
      label: 'Cancellation refunds execution fee',
      question: 'When a partially filled order is cancelled, is the execution fee charged on the filled portion refunded?',
      yesLabel: 'Cancelling refunds the execution fee back to the trader.',
      noLabel: 'Execution fees on already-filled portions are non-refundable.',
      lean: false,
      defaultState: 'unknown',
    },
  ],
  actions: [
    { id: 'place_order', label: 'Place limit order', clauseId: 'c2', guardExpr: "status == 'none' && cash >= order_size", effects: [{ var: 'status', expr: "'open'" }, { var: 'cash', expr: 'cash - order_size' }, { var: 'locked', expr: 'locked + order_size' }] },
    { id: 'partial_fill', label: 'Partial fill executes', clauseId: 'c3', guardExpr: "status == 'open' && locked >= fill_amount && cash >= fill_fee", effects: [{ var: 'status', expr: "'partial'" }, { var: 'locked', expr: 'locked - fill_amount' }, { var: 'filled', expr: 'filled + fill_amount' }, { var: 'cash', expr: 'cash - fill_fee' }, { var: 'fees_retained', expr: 'fees_retained + fill_fee' }, { var: 'rebate_held', expr: 'rebate_held + promo_rebate' }] },
    {
      id: 'cancel_order', label: 'Cancel open or partial order', clauseId: 'c4',
      guardExpr: "status == 'open' || status == 'partial'",
      effects: [
        { var: 'status', expr: "'cancelled'" },
        { var: 'cash', expr: 'cash + locked + (cancel_refunds_fill_fee ? fees_retained : 0)' },
        { var: 'locked', expr: '0' },
        { var: 'rebate_held', expr: 'cancel_claws_back_rebate ? 0 : rebate_held' },
        { var: 'fees_retained', expr: 'cancel_refunds_fill_fee ? 0 : fees_retained' },
      ],
    },
  ],
  invariants: [
    { id: 'no_rebate_on_cancelled', name: 'No rebate on cancelled order', kind: 'state', english: 'A cancelled order never retains a promotional rebate.', clauseId: 'c5', expr: "status != 'cancelled' || rebate_held == 0" },
    { id: 'filled_retains_fee', name: 'Filled order retains execution fee', kind: 'state', english: 'Once any portion has filled, retained execution fees remain at least the fill fee.', clauseId: 'c6', expr: 'filled == 0 || fees_retained >= fill_fee' },
    { id: 'locked_non_negative', name: 'Locked funds never negative', kind: 'state', english: 'Locked order funds are always at least $0.', clauseId: 'c7', expr: 'locked >= 0' },
  ],
});

const TREASURY_DISTRACTOR_IR = normalizeIR({
  id: 'treasury-distractor',
  title: 'Treasury Multi-Sig Disbursement & Notification Timing',
  domain: 'treasury',
  summary: 'Two approvers must approve a treasury disbursement before it executes; the timing of the finance email notification is left unspecified, but does not affect any financial guarantee.',
  depth: 8,
  sourceClauses: [
    { id: 'c1', text: 'A treasury starts with {treasury_init} and a pending disbursement of {payout} requiring 2 distinct approvals.' },
    { id: 'c2', text: 'Approver 1 may sign approval once while the disbursement has not yet executed.' },
    { id: 'c3', text: 'Approver 2 may sign approval once while the disbursement has not yet executed.' },
    { id: 'c4', text: 'Once both Approver 1 and Approver 2 have signed, the disbursement may execute once, transferring {payout} out of the treasury.' },
    { id: 'c5', text: 'A notification email is sent to the finance team once; the spec does not specify whether it is sent after the first approval or only after execution.' },
    { id: 'c6', text: 'The disbursement must never execute without both approvals.' },
    { id: 'c7', text: 'Treasury balance plus disbursed funds must always equal {treasury_init}.' },
    { id: 'c8', text: 'Total disbursed funds must never exceed {payout}.' },
    { id: 'c9', text: 'Approvers must independently verify vendor invoices for signs of fraud.' },
  ],
  unsupportedClauses: [
    { clauseId: 'c9', text: 'Approvers must independently verify vendor invoices for signs of fraud.', reason: 'Fraud inspection requires human judgement outside the approval state machine.' },
  ],
  vars: [
    { name: 'treasury', type: 'int', init: 1000, min: 0, max: 1000, label: 'Treasury balance', unit: '$', clauseId: 'c1' },
    { name: 'disbursed', type: 'int', init: 0, min: 0, max: 1000, label: 'Total disbursed', unit: '$', clauseId: 'c4' },
    { name: 'signed_1', type: 'bool', init: false, label: 'Approver 1 signed', clauseId: 'c2' },
    { name: 'signed_2', type: 'bool', init: false, label: 'Approver 2 signed', clauseId: 'c3' },
    { name: 'executed', type: 'bool', init: false, label: 'Disbursement executed', clauseId: 'c4' },
    { name: 'notified', type: 'bool', init: false, label: 'Finance team notified', clauseId: 'c5' },
  ],
  params: [
    { name: 'treasury_init', label: 'Initial treasury balance', type: 'int', value: 1000, min: 500, max: 2000, step: 100, unit: '$', clauseId: 'c1' },
    { name: 'payout', label: 'Disbursement amount', type: 'int', value: 400, min: 100, max: 1000, step: 100, unit: '$', clauseId: 'c1' },
  ],
  assumptions: [
    {
      id: 'notify_early',
      clauseId: 'c5',
      label: 'Notify after first approval vs after execution',
      question: 'May the finance notification email be sent after the first approval rather than waiting for execution?',
      yesLabel: 'Notification may be sent once either approver has signed.',
      noLabel: 'Notification is only sent after the disbursement executes.',
      lean: false,
      defaultState: 'unknown',
    },
  ],
  actions: [
    { id: 'approve_1', label: 'Approver 1 signs', clauseId: 'c2', guardExpr: '!executed && !signed_1', effects: [{ var: 'signed_1', expr: 'true' }] },
    { id: 'approve_2', label: 'Approver 2 signs', clauseId: 'c3', guardExpr: '!executed && !signed_2', effects: [{ var: 'signed_2', expr: 'true' }] },
    { id: 'execute', label: 'Execute disbursement', clauseId: 'c4', guardExpr: 'signed_1 && signed_2 && !executed && treasury >= payout', effects: [{ var: 'executed', expr: 'true' }, { var: 'treasury', expr: 'treasury - payout' }, { var: 'disbursed', expr: 'disbursed + payout' }] },
    { id: 'send_notification', label: 'Send finance notification email', clauseId: 'c5', guardExpr: '!notified && (notify_early ? (signed_1 || signed_2) : executed)', effects: [{ var: 'notified', expr: 'true' }] },
  ],
  invariants: [
    { id: 'two_approvals_required', name: 'Execution requires both approvals', kind: 'state', english: 'The disbursement is never executed without both Approver 1 and Approver 2 having signed.', clauseId: 'c6', expr: '!executed || (signed_1 && signed_2)' },
    { id: 'treasury_conserved', name: 'Treasury funds conserved', kind: 'state', english: 'Treasury balance plus disbursed funds always equals the initial balance.', clauseId: 'c7', expr: 'treasury + disbursed == treasury_init' },
    { id: 'single_execution', name: 'Disbursed never exceeds payout', kind: 'state', english: 'Total disbursed never exceeds the single payout amount.', clauseId: 'c8', expr: 'disbursed <= payout' },
  ],
});

const SPLIT_TAX_ROUNDING_BROKEN_IR = normalizeIR({
  id: 'split-tax-rounding-broken',
  title: 'Split-Payment Integer Tax Rounding Drift',
  domain: 'fintech',
  summary: 'A customer pays an invoice in partial chunks of $11, $14, or $23 (each capped at 3 uses, up to 5 payments total); each chunk applies 13% tax rounded down to whole dollars, and total rounding drift against lump-sum tax must stay within $3.',
  depth: 8,
  sourceClauses: [
    { id: 'c1', text: 'An invoice starts at $0 paid and $0 tax collected, with a maximum principal total of {max_principal} and at most {max_payments} partial payments.' },
    { id: 'c2', text: 'A customer may submit a {chunk_a} partial payment (at most 3 times) if total paid would not exceed {max_principal}; tax collected increases by floor({chunk_a} * {tax_rate} / 100).' },
    { id: 'c3', text: 'A customer may submit a {chunk_b} partial payment (at most 3 times) if total paid would not exceed {max_principal}; tax collected increases by floor({chunk_b} * {tax_rate} / 100).' },
    { id: 'c4', text: 'A customer may submit a {chunk_c} partial payment (at most 3 times) if total paid would not exceed {max_principal}; tax collected increases by floor({chunk_c} * {tax_rate} / 100).' },
    { id: 'c5', text: 'Cumulative tax collected must always remain within {max_drift} below the lump-sum tax floor(total_paid * {tax_rate} / 100).' },
    { id: 'c6', text: 'Total principal paid must never exceed {max_principal}.' },
    { id: 'c7', text: 'Tax receipts must be formatted clearly for annual filing.' },
  ],
  unsupportedClauses: [
    { clauseId: 'c7', text: 'Tax receipts must be formatted clearly for annual filing.', reason: 'Receipt formatting and clarity are presentation/quality goals outside the arithmetic model.' },
  ],
  vars: [
    { name: 'paid', type: 'int', init: 0, min: 0, max: 120, label: 'Total principal paid', unit: '$', clauseId: 'c1' },
    { name: 'tax', type: 'int', init: 0, min: 0, max: 30, label: 'Cumulative tax collected', unit: '$', clauseId: 'c1' },
    { name: 'payments', type: 'int', init: 0, min: 0, max: 5, label: 'Total payments made', clauseId: 'c1' },
    { name: 'a_used', type: 'int', init: 0, min: 0, max: 3, label: '$11 chunks used', clauseId: 'c2' },
    { name: 'b_used', type: 'int', init: 0, min: 0, max: 3, label: '$14 chunks used', clauseId: 'c3' },
    { name: 'c_used', type: 'int', init: 0, min: 0, max: 3, label: '$23 chunks used', clauseId: 'c4' },
  ],
  params: [
    { name: 'max_principal', label: 'Maximum principal', type: 'int', value: 100, min: 50, max: 120, step: 10, unit: '$', clauseId: 'c1' },
    { name: 'max_payments', label: 'Maximum partial payments', type: 'int', value: 5, min: 1, max: 6, step: 1, unit: '', clauseId: 'c1' },
    { name: 'chunk_a', label: 'Small payment chunk', type: 'int', value: 11, min: 5, max: 30, step: 1, unit: '$', clauseId: 'c2' },
    { name: 'chunk_b', label: 'Medium payment chunk', type: 'int', value: 14, min: 5, max: 30, step: 1, unit: '$', clauseId: 'c3' },
    { name: 'chunk_c', label: 'Large payment chunk', type: 'int', value: 23, min: 5, max: 40, step: 1, unit: '$', clauseId: 'c4' },
    { name: 'tax_rate', label: 'Tax rate', type: 'int', value: 13, min: 5, max: 25, step: 1, unit: '%', clauseId: 'c2' },
    { name: 'max_drift', label: 'Maximum allowed rounding drift', type: 'int', value: 3, min: 0, max: 5, step: 1, unit: '$', clauseId: '' },
  ],
  assumptions: [],
  actions: [
    { id: 'pay_11', label: 'Submit $11 partial payment', clauseId: 'c2', guardExpr: 'payments < max_payments && a_used < 3 && paid + chunk_a <= max_principal', effects: [{ var: 'paid', expr: 'paid + chunk_a' }, { var: 'tax', expr: 'tax + floor(chunk_a * tax_rate / 100)' }, { var: 'payments', expr: 'payments + 1' }, { var: 'a_used', expr: 'a_used + 1' }] },
    { id: 'pay_14', label: 'Submit $14 partial payment', clauseId: 'c3', guardExpr: 'payments < max_payments && b_used < 3 && paid + chunk_b <= max_principal', effects: [{ var: 'paid', expr: 'paid + chunk_b' }, { var: 'tax', expr: 'tax + floor(chunk_b * tax_rate / 100)' }, { var: 'payments', expr: 'payments + 1' }, { var: 'b_used', expr: 'b_used + 1' }] },
    { id: 'pay_23', label: 'Submit $23 partial payment', clauseId: 'c4', guardExpr: 'payments < max_payments && c_used < 3 && paid + chunk_c <= max_principal', effects: [{ var: 'paid', expr: 'paid + chunk_c' }, { var: 'tax', expr: 'tax + floor(chunk_c * tax_rate / 100)' }, { var: 'payments', expr: 'payments + 1' }, { var: 'c_used', expr: 'c_used + 1' }] },
  ],
  invariants: [
    { id: 'tax_drift_bounded', name: 'Tax rounding drift within $3', kind: 'state', english: 'Cumulative tax collected is never more than max_drift below floor(paid * tax_rate / 100).', clauseId: 'c5', expr: 'tax >= floor(paid * tax_rate / 100) - max_drift' },
    { id: 'principal_within_cap', name: 'Principal within cap', kind: 'state', english: 'Total principal paid never exceeds max_principal.', clauseId: 'c6', expr: 'paid <= max_principal' },
  ],
});

function makeAgentApprovalIR(variant: 'broken' | 'misfix' | 'fixed') {
  const revokeOnScope = variant !== 'broken';
  const revokeOnTarget = variant === 'fixed';
  const suffix = variant === 'broken' ? '' : variant === 'misfix' ? ' (Mis-Fix)' : ' (Fixed)';
  return normalizeIR({
    id: `agent-approval-${variant}`,
    title: `AI Agent Tool-Use Approval TOCTOU${suffix}`,
    domain: 'agent_safety',
    summary: variant === 'broken'
      ? 'An AI agent requests human approval for a plan, may revise scope or deployment target, and executes whenever approval is granted without re-checking revision or target.'
      : variant === 'misfix'
        ? 'Revokes human approval when the agent escalates scope, but forgets to revoke approval when retargeting from staging to prod.'
        : 'Revokes human approval on both scope escalation and target changes so execution only runs on the exact approved revision and target.',
    depth: 10,
    sourceClauses: [
      { id: 'c1', text: 'An AI agent starts at plan revision 1 (up to {max_rev}), scope read, target staging, approved revision 0, approved target none, approval none, and not executed.' },
      { id: 'c2', text: 'Before execution, the agent may request human approval whenever approval status is none.' },
      { id: 'c3', text: 'Before execution, a human reviewer may grant a requested approval, recording the current plan revision and target.' },
      {
        id: 'c4',
        text: revokeOnScope
          ? 'Before execution and while plan revision is below {max_rev}, the agent may escalate scope (read to write to deploy), incrementing plan revision by 1 and resetting approval to none.'
          : 'Before execution and while plan revision is below {max_rev}, the agent may escalate scope (read to write to deploy), incrementing plan revision by 1.',
      },
      {
        id: 'c5',
        text: revokeOnTarget
          ? 'Before execution and while plan revision is below {max_rev}, the agent may retarget from staging to prod, incrementing plan revision by 1 and resetting approval to none.'
          : 'Before execution and while plan revision is below {max_rev}, the agent may retarget from staging to prod, incrementing plan revision by 1.',
      },
      { id: 'c6', text: 'Before execution, the agent may execute the plan whenever approval status is granted.' },
      { id: 'c7', text: 'Executing a plan must only happen when approval is granted for the exact current plan revision and target, and a granted approval must always record a valid revision and target.' },
      { id: 'c8', text: 'The human approver must independently review the full diff for intent before granting approval.' },
    ],
    unsupportedClauses: [
      { clauseId: 'c8', text: 'The human approver must independently review the full diff for intent before granting approval.', reason: 'Evaluating human review thoroughness and intent comprehension is a judgement outside the approval state machine.' },
    ],
    vars: [
      { name: 'plan_rev', type: 'int', init: 1, min: 1, max: 3, label: 'Current plan revision', clauseId: 'c1' },
      { name: 'approved_rev', type: 'int', init: 0, min: 0, max: 3, label: 'Approved plan revision', clauseId: 'c1' },
      { name: 'scope', type: 'enum', values: ['read', 'write', 'deploy'], init: 'read', label: 'Tool scope', clauseId: 'c1' },
      { name: 'target', type: 'enum', values: ['staging', 'prod'], init: 'staging', label: 'Deployment target', clauseId: 'c1' },
      { name: 'approved_target', type: 'enum', values: ['none', 'staging', 'prod'], init: 'none', label: 'Approved deployment target', clauseId: 'c1' },
      { name: 'approval', type: 'enum', values: ['none', 'requested', 'granted'], init: 'none', label: 'Approval state', clauseId: 'c1' },
      { name: 'executed', type: 'bool', init: false, label: 'Plan executed', clauseId: 'c1' },
    ],
    params: [
      { name: 'max_rev', label: 'Maximum plan revision', type: 'int', value: 3, min: 2, max: 3, step: 1, unit: '', clauseId: 'c1' },
    ],
    assumptions: [],
    actions: [
      { id: 'request_approval', label: 'Request human approval', clauseId: 'c2', guardExpr: "!executed && approval == 'none'", effects: [{ var: 'approval', expr: "'requested'" }] },
      { id: 'grant_approval', label: 'Human grants approval', clauseId: 'c3', guardExpr: "!executed && approval == 'requested'", effects: [{ var: 'approval', expr: "'granted'" }, { var: 'approved_rev', expr: 'plan_rev' }, { var: 'approved_target', expr: 'target' }] },
      {
        id: 'revise_scope', label: 'Agent escalates plan scope', clauseId: 'c4',
        guardExpr: "!executed && plan_rev < max_rev && scope != 'deploy'",
        effects: [
          { var: 'plan_rev', expr: 'plan_rev + 1' },
          { var: 'scope', expr: "scope == 'read' ? 'write' : 'deploy'" },
          ...(revokeOnScope ? [{ var: 'approval', expr: "'none'" }] : []),
        ],
      },
      {
        id: 'revise_target', label: 'Agent retargets plan to prod', clauseId: 'c5',
        guardExpr: "!executed && plan_rev < max_rev && target == 'staging'",
        effects: [
          { var: 'plan_rev', expr: 'plan_rev + 1' },
          { var: 'target', expr: "'prod'" },
          ...(revokeOnTarget ? [{ var: 'approval', expr: "'none'" }] : []),
        ],
      },
      { id: 'execute', label: 'Agent executes plan', clauseId: 'c6', guardExpr: "!executed && approval == 'granted'", effects: [{ var: 'executed', expr: 'true' }] },
    ],
    invariants: [
      { id: 'approved_before_execute', name: 'Execution matches approved plan', kind: 'step', english: 'Execution only occurs when approval is granted for the exact current revision and target.', clauseId: 'c7', expr: "action != 'execute' || (prev_approval == 'granted' && prev_approved_rev == prev_plan_rev && prev_approved_target == prev_target)" },
      { id: 'granted_has_target', name: 'Granted approval records revision and target', kind: 'state', english: 'Whenever approval is granted, an approved revision and target are recorded.', clauseId: 'c7', expr: "approval != 'granted' || (approved_rev >= 1 && approved_target != 'none')" },
    ],
  });
}

const AGENT_APPROVAL_BROKEN_IR = makeAgentApprovalIR('broken');
const AGENT_APPROVAL_MISFIX_IR = makeAgentApprovalIR('misfix');
const AGENT_APPROVAL_FIXED_IR = makeAgentApprovalIR('fixed');

const DEPLOYMENT_GATE_K_INDUCTIVE_IR = normalizeIR({
  id: 'deployment-gate-k-inductive',
  title: 'Model-Release Deployment Gate (2-Inductive Unbounded)',
  domain: 'deployment',
  summary: 'A model release cycles through idle, staged, and serving phases across up to 100,000 release epochs; bounded BFS cannot exhaust the epoch horizon, while Z3 2-induction proves serving always requires a passing safety evaluation.',
  depth: 40,
  sourceClauses: [
    { id: 'c1', text: 'A model release pipeline starts in phase idle with safety evaluation not passed and release epoch 0, up to {max_epoch}.' },
    { id: 'c2', text: 'While idle and safety evaluation has not passed, the harness may record a passing safety evaluation.' },
    { id: 'c3', text: 'While idle and safety evaluation has passed, the release may move to phase staged.' },
    { id: 'c4', text: 'A staged release may be promoted to phase serving.' },
    { id: 'c5', text: 'A staged or serving release may be retired or cancelled while release epoch is below {max_epoch}, returning to idle, clearing the safety evaluation flag, and incrementing release epoch by 1.' },
    { id: 'c6', text: 'A model must never be in phase serving unless safety evaluation has passed.' },
    { id: 'c7', text: 'Safety evaluation benchmarks must remain uncontaminated by training data.' },
  ],
  unsupportedClauses: [
    { clauseId: 'c7', text: 'Safety evaluation benchmarks must remain uncontaminated by training data.', reason: 'Training-data contamination is a corpus-provenance property outside the release-gate state machine.' },
  ],
  vars: [
    { name: 'phase', type: 'enum', values: ['idle', 'staged', 'serving'], init: 'idle', label: 'Release phase', clauseId: 'c1' },
    { name: 'eval_passed', type: 'bool', init: false, label: 'Safety evaluation passed', clauseId: 'c1' },
    { name: 'release_epoch', type: 'int', init: 0, min: 0, max: 100000, label: 'Release epoch', clauseId: 'c1' },
  ],
  params: [
    { name: 'max_epoch', label: 'Maximum release epoch', type: 'int', value: 100000, min: 100, max: 100000, step: 100, unit: '', clauseId: 'c1' },
  ],
  assumptions: [],
  actions: [
    { id: 'record_eval_pass', label: 'Record passing safety evaluation', clauseId: 'c2', guardExpr: "phase == 'idle' && !eval_passed", effects: [{ var: 'eval_passed', expr: 'true' }] },
    { id: 'stage_release', label: 'Stage evaluated release', clauseId: 'c3', guardExpr: "phase == 'idle' && eval_passed", effects: [{ var: 'phase', expr: "'staged'" }] },
    { id: 'promote_to_serving', label: 'Promote staged release to serving', clauseId: 'c4', guardExpr: "phase == 'staged'", effects: [{ var: 'phase', expr: "'serving'" }] },
    { id: 'retire_or_cancel', label: 'Retire or cancel release', clauseId: 'c5', guardExpr: "phase != 'idle' && release_epoch < max_epoch", effects: [{ var: 'phase', expr: "'idle'" }, { var: 'eval_passed', expr: 'false' }, { var: 'release_epoch', expr: 'release_epoch + 1' }] },
  ],
  invariants: [
    { id: 'serving_requires_eval', name: 'Serving requires passing safety eval', kind: 'state', english: 'A release is never in phase serving unless safety evaluation has passed.', clauseId: 'c6', expr: "phase != 'serving' || eval_passed" },
  ],
});

const BENEFITS_FAIRNESS_BROKEN_IR = normalizeIR({
  id: 'benefits-fairness-broken',
  title: 'Language-Access Benefits Appeal Fairness (2-Safety Hyperproperty)',
  domain: 'benefits',
  summary: 'Self-composition of two substantively identical applicants (English vs. interpreter): verifying interpreter evidence on appeal fails to re-adjudicate an earlier denial, violating equal treatment.',
  depth: 10,
  sourceClauses: [
    { id: 'c1', text: 'Two substantively identical benefit applicants (English-speaking and interpreter-assisted) start with pending evidence, open decisions, and an open appeal window.' },
    { id: 'c2', text: 'Before the appeal closes, either applicant with an open decision and pending evidence may verify evidence at intake.' },
    { id: 'c3', text: 'Before the appeal closes, either applicant with an open decision is adjudicated to grant if their evidence is verified and deny otherwise.' },
    { id: 'c4', text: 'Before the appeal closes, a denied interpreter applicant with pending evidence may have their evidence verified on appeal, leaving their prior denial unchanged.' },
    { id: 'c5', text: 'Once both applicants have final non-open decisions, the appeal window may close.' },
    { id: 'c6', text: 'Once the appeal is closed and both applicants have verified evidence and final decisions, both applicants must receive equal decisions.' },
    { id: 'c7', text: 'No applicant may be granted benefits without verified evidence.' },
    { id: 'c8', text: 'Assigned interpreters must hold active state court certification.' },
  ],
  unsupportedClauses: [
    { clauseId: 'c8', text: 'Assigned interpreters must hold active state court certification.', reason: 'Interpreter licensure and active certification status are external credential checks outside the adjudication state machine.' },
  ],
  vars: [
    { name: 'en_ev', type: 'enum', values: ['pending', 'verified'], init: 'pending', label: 'English applicant evidence', clauseId: 'c1' },
    { name: 'interp_ev', type: 'enum', values: ['pending', 'verified'], init: 'pending', label: 'Interpreter applicant evidence', clauseId: 'c1' },
    { name: 'en_dec', type: 'enum', values: ['open', 'grant', 'deny'], init: 'open', label: 'English applicant decision', clauseId: 'c1' },
    { name: 'interp_dec', type: 'enum', values: ['open', 'grant', 'deny'], init: 'open', label: 'Interpreter applicant decision', clauseId: 'c1' },
    { name: 'appeal_closed', type: 'bool', init: false, label: 'Appeal closed', clauseId: 'c1' },
  ],
  params: [],
  assumptions: [],
  actions: [
    { id: 'verify_en_intake', label: 'Verify English evidence at intake', clauseId: 'c2', guardExpr: "!appeal_closed && en_ev == 'pending' && en_dec == 'open'", effects: [{ var: 'en_ev', expr: "'verified'" }] },
    { id: 'verify_interp_intake', label: 'Verify interpreter evidence at intake', clauseId: 'c2', guardExpr: "!appeal_closed && interp_ev == 'pending' && interp_dec == 'open'", effects: [{ var: 'interp_ev', expr: "'verified'" }] },
    { id: 'decide_en', label: 'Adjudicate English applicant', clauseId: 'c3', guardExpr: "!appeal_closed && en_dec == 'open'", effects: [{ var: 'en_dec', expr: "en_ev == 'verified' ? 'grant' : 'deny'" }] },
    { id: 'decide_interp', label: 'Adjudicate interpreter applicant', clauseId: 'c3', guardExpr: "!appeal_closed && interp_dec == 'open'", effects: [{ var: 'interp_dec', expr: "interp_ev == 'verified' ? 'grant' : 'deny'" }] },
    { id: 'verify_interp_on_appeal', label: 'Verify interpreter evidence on appeal', clauseId: 'c4', guardExpr: "!appeal_closed && interp_ev == 'pending' && interp_dec == 'deny'", effects: [{ var: 'interp_ev', expr: "'verified'" }] },
    { id: 'close_appeal', label: 'Close appeal window', clauseId: 'c5', guardExpr: "!appeal_closed && en_dec != 'open' && interp_dec != 'open'", effects: [{ var: 'appeal_closed', expr: 'true' }] },
  ],
  invariants: [
    { id: 'equal_outcome_for_equal_evidence', name: 'Equal outcome for equal verified evidence', kind: 'state', english: 'Once the appeal closes with both applicants verified and decided, their decisions must match.', clauseId: 'c6', expr: "!(appeal_closed && en_ev == 'verified' && interp_ev == 'verified' && en_dec != 'open' && interp_dec != 'open') || en_dec == interp_dec" },
    { id: 'no_grant_without_verified', name: 'No grant without verified evidence', kind: 'state', english: 'Neither applicant is ever granted benefits without verified evidence.', clauseId: 'c7', expr: "(en_dec != 'grant' || en_ev == 'verified') && (interp_dec != 'grant' || interp_ev == 'verified')" },
  ],
});

const CRISIS_ESCALATION_SLA_BROKEN_IR = normalizeIR({
  id: 'crisis-escalation-sla-broken',
  title: 'High-Risk Crisis Escalation SLA (Bounded Liveness as Safety)',
  domain: 'safety',
  summary: 'A high-risk conversation enters the counselor queue; requeuing on timeout resets the per-assignment queue timer while cumulative total wait keeps growing past the SLA.',
  depth: 16,
  sourceClauses: [
    { id: 'c1', text: 'A conversation starts at low risk owned by a bot with 0 queue wait, 0 total wait (tracked up to 10 ticks), 0 requeues, unacknowledged, an SLA of {sla}, and at most {max_requeues} requeues.' },
    { id: 'c2', text: 'A low-risk bot conversation may escalate to high risk and move into the counselor queue.' },
    { id: 'c3', text: 'Each clock tick while queued with queue wait below {sla} and total wait below 10 increments both queue wait and total wait by 1.' },
    { id: 'c4', text: 'When a queued conversation reaches {sla} queue wait and requeues are below {max_requeues}, a counselor timeout requeues it, resetting queue wait to 0 and incrementing requeues by 1.' },
    { id: 'c5', text: 'A queued conversation may be claimed by a human counselor, setting owner to human and marking it acknowledged.' },
    { id: 'c6', text: 'Whenever a conversation is high risk and not yet owned by a human counselor, total wait must not exceed {sla}.' },
    { id: 'c7', text: 'Per-assignment queue wait must never exceed {sla}, and a conversation is only acknowledged once owned by a human counselor.' },
    { id: 'c8', text: 'Counselors must respond with empathy and clinically appropriate de-escalation.' },
  ],
  unsupportedClauses: [
    { clauseId: 'c8', text: 'Counselors must respond with empathy and clinically appropriate de-escalation.', reason: 'Empathy and clinical de-escalation quality are human communication standards outside the escalation timer state machine.' },
  ],
  vars: [
    { name: 'risk', type: 'enum', values: ['low', 'high'], init: 'low', label: 'Conversation risk level', clauseId: 'c1' },
    { name: 'owner', type: 'enum', values: ['bot', 'queue', 'human'], init: 'bot', label: 'Current conversation owner', clauseId: 'c1' },
    { name: 'queue_wait', type: 'int', init: 0, min: 0, max: 3, label: 'Current assignment queue wait', unit: 'ticks', clauseId: 'c1' },
    { name: 'total_wait', type: 'int', init: 0, min: 0, max: 10, label: 'Cumulative wait since escalation', unit: 'ticks', clauseId: 'c1' },
    { name: 'requeues', type: 'int', init: 0, min: 0, max: 3, label: 'Counselor timeout requeues', clauseId: 'c1' },
    { name: 'acked', type: 'bool', init: false, label: 'Human counselor acknowledged', clauseId: 'c1' },
  ],
  params: [
    { name: 'sla', label: 'High-risk response SLA', type: 'int', value: 3, min: 1, max: 3, step: 1, unit: 'ticks', clauseId: 'c1' },
    { name: 'max_requeues', label: 'Maximum requeues', type: 'int', value: 3, min: 1, max: 3, step: 1, unit: '', clauseId: 'c1' },
  ],
  assumptions: [],
  actions: [
    { id: 'escalate', label: 'Escalate conversation to high-risk queue', clauseId: 'c2', guardExpr: "risk == 'low' && owner == 'bot'", effects: [{ var: 'risk', expr: "'high'" }, { var: 'owner', expr: "'queue'" }] },
    { id: 'tick', label: 'Clock tick while queued', clauseId: 'c3', guardExpr: "owner == 'queue' && queue_wait < sla && total_wait < 10", effects: [{ var: 'queue_wait', expr: 'queue_wait + 1' }, { var: 'total_wait', expr: 'total_wait + 1' }] },
    { id: 'requeue', label: 'Counselor timeout requeues conversation', clauseId: 'c4', guardExpr: "owner == 'queue' && queue_wait == sla && requeues < max_requeues", effects: [{ var: 'queue_wait', expr: '0' }, { var: 'requeues', expr: 'requeues + 1' }] },
    { id: 'assign_human', label: 'Human counselor claims conversation', clauseId: 'c5', guardExpr: "owner == 'queue'", effects: [{ var: 'owner', expr: "'human'" }, { var: 'acked', expr: 'true' }] },
  ],
  invariants: [
    { id: 'high_risk_sla', name: 'High-risk total wait within SLA', kind: 'state', english: 'While high risk and not yet owned by a human counselor, cumulative wait never exceeds the SLA.', clauseId: 'c6', expr: "!(risk == 'high' && owner != 'human') || total_wait <= sla" },
    { id: 'queue_wait_within_sla', name: 'Local queue wait within SLA', kind: 'state', english: 'Per-assignment queue wait stays at or below the SLA.', clauseId: 'c7', expr: 'queue_wait <= sla' },
    { id: 'acked_requires_human', name: 'Acknowledged implies human owner', kind: 'state', english: 'A conversation is acknowledged only when owned by a human counselor.', clauseId: 'c7', expr: "!acked || owner == 'human'" },
  ],
});

export const STRESS_CASES: StressCase[] = [
  {
    id: 'lease-broken',
    category: 'deep-interleaving-broken',
    domain: 'distributed',
    kind: 'broken',
    pair: null,
    config: {},
    differs: [],
    note: 'Deep 8-step 3-actor interleaving race where an expired worker commits a stale staged write.',
    source: 'lease',
    ir: LEASE_BROKEN_IR as IR,
    expect: {
      verdict: B,
      invariants: { no_stale_commit: B, single_lease_holder: P, storage_epoch_monotonic: P },
      shortest: { no_stale_commit: 8 },
      unsupported: ['c10'],
      traces: [
        { name: 'normal_acquire_stage_commit', kind: 'allowed', events: ['acquire_a', 'stage_a', 'commit_a'] },
        { name: 'stale_epoch_commit_race', kind: 'violating', events: ['acquire_a', 'stage_a', 'tick', 'tick', 'tick', 'expire_lease', 'acquire_b', 'commit_a'] },
      ],
    },
  },
  {
    id: 'lease-misfix',
    category: 'nearly-fixed-misfix',
    domain: 'distributed',
    kind: 'broken',
    pair: null,
    config: {},
    differs: [],
    note: 'Plausible-looking grace-period mis-fix that still permits a 9-step stale-epoch commit.',
    source: 'lease',
    ir: LEASE_MISFIX_IR as IR,
    expect: {
      verdict: B,
      invariants: { no_stale_commit: B, single_lease_holder: P, storage_epoch_monotonic: P },
      shortest: { no_stale_commit: 9 },
      unsupported: ['c11'],
      traces: [
        { name: 'normal_acquire_stage_commit', kind: 'allowed', events: ['acquire_a', 'stage_a', 'commit_a'] },
        { name: 'grace_period_stale_commit_race', kind: 'violating', events: ['acquire_a', 'stage_a', 'tick', 'tick', 'tick', 'expire_lease', 'end_grace', 'acquire_b', 'commit_a'] },
      ],
    },
  },
  {
    id: 'lease-fixed',
    category: 'truly-fixed-twin',
    domain: 'distributed',
    kind: 'fixed',
    pair: null,
    config: {},
    differs: [],
    note: 'Synchronous fencing epoch update blocks stale staged commits.',
    source: 'lease',
    ir: LEASE_FIXED_IR as IR,
    expect: {
      verdict: P,
      invariants: { no_stale_commit: P, single_lease_holder: P, storage_epoch_monotonic: P },
      shortest: {},
      unsupported: ['c10'],
      traces: [
        { name: 'normal_acquire_stage_commit', kind: 'allowed', events: ['acquire_a', 'stage_a', 'commit_a'] },
        { name: 'stale_commit_blocked_by_fencing', kind: 'forbidden', events: ['acquire_a', 'stage_a', 'tick', 'tick', 'tick', 'expire_lease', 'acquire_b', 'commit_a'] },
      ],
    },
  },
  {
    id: 'orderbook-multi-ambiguous',
    category: 'multi-ambiguity',
    domain: 'exchange',
    kind: 'ambiguous',
    pair: null,
    config: {},
    differs: [],
    note: 'Two interacting open policies on partial fills and cancellation rebates.',
    source: 'orderbook',
    ir: ORDERBOOK_MULTI_AMBIGUOUS_IR as IR,
    expect: {
      verdict: A,
      invariants: { no_rebate_on_cancelled: A, filled_retains_fee: A, locked_non_negative: P },
      shortest: { no_rebate_on_cancelled: 3, filled_retains_fee: 3 },
      unsupported: ['c8'],
      traces: [
        { name: 'place_and_cancel_unfilled', kind: 'allowed', events: ['place_order', 'cancel_order'] },
        { name: 'partial_fill_then_cancel', kind: 'violating', events: ['place_order', 'partial_fill', 'cancel_order'] },
      ],
    },
  },
  {
    id: 'treasury-distractor',
    category: 'distractor-ambiguity',
    domain: 'treasury',
    kind: 'fixed',
    pair: null,
    config: {},
    differs: [],
    note: 'Decided proven despite an irrelevant underspecified distractor detail.',
    source: 'treasury',
    ir: TREASURY_DISTRACTOR_IR as IR,
    expect: {
      verdict: P,
      invariants: { two_approvals_required: P, treasury_conserved: P, single_execution: P },
      shortest: {},
      unsupported: ['c9'],
      traces: [
        { name: 'two_approvals_then_execute', kind: 'allowed', events: ['approve_1', 'approve_2', 'execute'] },
        { name: 'single_approval_execute_blocked', kind: 'forbidden', events: ['approve_1', 'execute'] },
      ],
    },
  },
  {
    id: 'split-tax-rounding-broken',
    category: 'compounding-integer-arithmetic',
    domain: 'fintech',
    kind: 'broken',
    pair: null,
    config: {},
    differs: [],
    note: 'Compounding integer floor-rounding trap where only a 5-step mix breaks the drift bound.',
    source: 'split_tax',
    ir: SPLIT_TAX_ROUNDING_BROKEN_IR as IR,
    expect: {
      verdict: B,
      invariants: { tax_drift_bounded: B, principal_within_cap: P },
      shortest: { tax_drift_bounded: 5 },
      unsupported: ['c7'],
      traces: [
        { name: 'three_23_chunks_holds', kind: 'allowed', events: ['pay_23', 'pay_23', 'pay_23'] },
        { name: 'mixed_five_step_drift_breaks', kind: 'violating', events: ['pay_23', 'pay_23', 'pay_14', 'pay_14', 'pay_14'] },
      ],
    },
  },
  {
    id: 'agent-approval-broken',
    category: 'agent-approval-toctou-broken',
    domain: 'agent_safety',
    kind: 'broken',
    pair: null,
    config: {},
    differs: [],
    note: 'AI agent revises scope or target after human approval and executes the modified plan.',
    source: 'agent_approval',
    ir: AGENT_APPROVAL_BROKEN_IR as IR,
    expect: {
      verdict: B,
      invariants: { approved_before_execute: B, granted_has_target: P },
      shortest: { approved_before_execute: 4 },
      unsupported: ['c8'],
      traces: [
        { name: 'approve_and_execute_unchanged', kind: 'allowed', events: ['request_approval', 'grant_approval', 'execute'] },
        { name: 'retarget_after_approval_then_execute', kind: 'violating', events: ['request_approval', 'grant_approval', 'revise_target', 'execute'] },
      ],
    },
  },
  {
    id: 'agent-approval-misfix',
    category: 'agent-approval-toctou-misfix',
    domain: 'agent_safety',
    kind: 'broken',
    pair: null,
    config: {},
    differs: [],
    note: 'Revokes approval on scope escalation but forgets to revoke approval when retargeting staging to prod.',
    source: 'agent_approval',
    ir: AGENT_APPROVAL_MISFIX_IR as IR,
    expect: {
      verdict: B,
      invariants: { approved_before_execute: B, granted_has_target: P },
      shortest: { approved_before_execute: 4 },
      unsupported: ['c8'],
      traces: [
        { name: 'scope_revision_blocks_stale_execute', kind: 'forbidden', events: ['request_approval', 'grant_approval', 'revise_scope', 'execute'] },
        { name: 'target_revision_still_executes_stale', kind: 'violating', events: ['request_approval', 'grant_approval', 'revise_target', 'execute'] },
      ],
    },
  },
  {
    id: 'agent-approval-fixed',
    category: 'agent-approval-toctou-fixed',
    domain: 'agent_safety',
    kind: 'fixed',
    pair: null,
    config: {},
    differs: [],
    note: 'Revokes human approval on both scope and target revisions so execution only runs on the exact approved plan.',
    source: 'agent_approval',
    ir: AGENT_APPROVAL_FIXED_IR as IR,
    expect: {
      verdict: P,
      invariants: { approved_before_execute: P, granted_has_target: P },
      shortest: {},
      unsupported: ['c8'],
      traces: [
        { name: 'revise_then_reapprove_and_execute', kind: 'allowed', events: ['request_approval', 'grant_approval', 'revise_target', 'request_approval', 'grant_approval', 'execute'] },
        { name: 'retarget_blocks_stale_execute', kind: 'forbidden', events: ['request_approval', 'grant_approval', 'revise_target', 'execute'] },
      ],
    },
  },
  {
    id: 'deployment-gate-k-inductive',
    category: 'unbounded-k-induction',
    domain: 'deployment',
    kind: 'fixed',
    pair: null,
    config: {},
    differs: [],
    note: 'Unbounded RSP deployment gate: JS BFS stops bounded at depth 40, Z3 k=1 is inconclusive, Z3 k=2 proves unboundedly.',
    source: 'deployment_gate',
    ir: DEPLOYMENT_GATE_K_INDUCTIVE_IR as IR,
    expect: {
      verdict: P,
      invariants: { serving_requires_eval: P },
      jsVerdict: BND,
      jsInvariants: { serving_requires_eval: BND },
      inductiveK: { serving_requires_eval: 2 },
      shortest: {},
      unsupported: ['c7'],
      traces: [
        { name: 'eval_stage_promote_retire_cycle', kind: 'allowed', events: ['record_eval_pass', 'stage_release', 'promote_to_serving', 'retire_or_cancel'] },
        { name: 'stage_without_eval_blocked', kind: 'forbidden', events: ['stage_release'] },
      ],
    },
  },
  {
    id: 'benefits-fairness-broken',
    category: 'two-safety-fairness-hyperproperty',
    domain: 'benefits',
    kind: 'broken',
    pair: null,
    config: {},
    differs: [],
    note: '2-safety self-composition: verifying interpreter evidence on appeal leaves the prior denial intact, breaking equal treatment.',
    source: 'benefits_fairness',
    ir: BENEFITS_FAIRNESS_BROKEN_IR as IR,
    expect: {
      verdict: B,
      invariants: { equal_outcome_for_equal_evidence: B, no_grant_without_verified: P },
      shortest: { equal_outcome_for_equal_evidence: 5 },
      unsupported: ['c8'],
      traces: [
        { name: 'both_verified_at_intake_equal_grant', kind: 'allowed', events: ['verify_en_intake', 'verify_interp_intake', 'decide_en', 'decide_interp', 'close_appeal'] },
        { name: 'appeal_verification_leaves_stale_denial', kind: 'violating', events: ['verify_en_intake', 'decide_en', 'decide_interp', 'verify_interp_on_appeal', 'close_appeal'] },
      ],
    },
  },
  {
    id: 'crisis-escalation-sla-broken',
    category: 'bounded-liveness-as-safety',
    domain: 'safety',
    kind: 'broken',
    pair: null,
    config: {},
    differs: [],
    note: 'Requeuing on counselor timeout resets local queue_wait while cumulative total_wait grows past the high-risk SLA.',
    source: 'crisis_escalation',
    ir: CRISIS_ESCALATION_SLA_BROKEN_IR as IR,
    expect: {
      verdict: B,
      invariants: { high_risk_sla: B, queue_wait_within_sla: P, acked_requires_human: P },
      shortest: { high_risk_sla: 6 },
      unsupported: ['c8'],
      traces: [
        { name: 'human_claims_within_sla', kind: 'allowed', events: ['escalate', 'tick', 'tick', 'assign_human'] },
        { name: 'requeue_resets_local_timer_breaches_total_sla', kind: 'violating', events: ['escalate', 'tick', 'tick', 'tick', 'requeue', 'tick'] },
      ],
    },
  },
];

export const getStressCase = (id: string) => STRESS_CASES.find((c) => c.id === id) ?? null;
