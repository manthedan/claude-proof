// Standard interface conventions:
// - Invalid or disallowed events MUST return { ok: false, state } without mutating state.
// - Valid events MUST return { ok: true, state } with the updated state.

export type ContractStatus = 'active' | 'terminated';

export interface PolicyState {
  status: ContractStatus;
  cureNoticeActive: boolean;
  forceMajeureActive: boolean;
  daysSinceNotice: number;
}

export type PolicyEvent =
  | { type: 'missDelivery' }
  | { type: 'sendCureNotice' }
  | { type: 'completeDelivery' }
  | { type: 'startForceMajeure' }
  | { type: 'endForceMajeure' }
  | { type: 'advanceDay' };

export interface PolicyEngine {
  /** Initial state: status='active', cureNoticeActive=false, forceMajeureActive=false, daysSinceNotice=0.
   *  sendCureNotice requires a prior un-cured missDelivery and !cureNoticeActive.
   *  completeDelivery cures an active cure notice (cureNoticeActive=false, daysSinceNotice=0) while active.
   *  advanceDay advances calendar time by 1 day (incrementing daysSinceNotice while cureNoticeActive).
   *  Once 'terminated', all events return { ok: false, state }. */
  step(event: PolicyEvent): { ok: boolean; state: PolicyState };
  getState(): PolicyState;
}
