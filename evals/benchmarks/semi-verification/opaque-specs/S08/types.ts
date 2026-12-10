// Standard interface conventions:
// - Invalid or disallowed events MUST return { ok: false, state } without mutating state.
// - Valid events MUST return { ok: true, state } with the updated state.

export type Actor = 'admin' | 'analyst';
export type JobStatus = 'draft' | 'approved' | 'queued' | 'failed' | 'executed';

export interface PolicyState {
  status: JobStatus;
  analystDelegated: boolean;
  retriesUsed: number;
}

export type PolicyEvent =
  | { type: 'grantDelegation'; actor: Actor }
  | { type: 'revokeDelegation'; actor: Actor }
  | { type: 'approve'; actor: Actor }
  | { type: 'enqueue'; actor: Actor }
  | { type: 'execute'; actor: Actor; transientFailure?: boolean }
  | { type: 'retry'; actor: Actor };

export interface PolicyEngine {
  /** Initial state: status='draft', analystDelegated=false, retriesUsed=0.
   *  grantDelegation / revokeDelegation require actor==='admin'.
   *  approve may approve a 'draft' payout or freshly re-approve a non-executed payout
   *  (moving status to 'approved').
   *  execute with transientFailure=true transitions 'queued'->'failed'; otherwise 'queued'->'executed'.
   *  retry transitions 'failed'->'queued' up to 2 retries total. */
  step(event: PolicyEvent): { ok: boolean; state: PolicyState };
  getState(): PolicyState;
}
