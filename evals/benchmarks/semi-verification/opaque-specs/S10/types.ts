// Standard interface conventions:
// - Invalid or disallowed events MUST return { ok: false, state } without mutating state.
// - Valid events MUST return { ok: true, state } with the updated state.

export type MemberStatus = 'active' | 'renewed' | 'terminated';

export interface PolicyState {
  parent: MemberStatus;
  child: MemberStatus;
  formMailed: boolean;
  closed: boolean;
}

export type PolicyEvent =
  | { type: 'runExParte'; parentConfirmed: boolean; childConfirmed: boolean }
  | { type: 'returnForm'; parentEligible: boolean; childEligible: boolean }
  | { type: 'expireWindow' };

export interface PolicyEngine {
  /** Initial state: parent='active', child='active', formMailed=false, closed=false.
   *  runExParte runs once at start; if a form is mailed and cycle is open,
   *  returnForm or expireWindow closes the cycle (closed=true). */
  step(event: PolicyEvent): { ok: boolean; state: PolicyState };
  getState(): PolicyState;
}
