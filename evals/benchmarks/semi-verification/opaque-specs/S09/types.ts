// Standard interface conventions:
// - Invalid or disallowed events MUST return { ok: false, state } without mutating state.
// - Valid events MUST return { ok: true, state } with the updated state.

export type PatientStatus = 'active' | 'held' | 'discontinued';

export interface PolicyState {
  cycle: number;
  doseLevel: 1 | 2 | 3;
  status: PatientStatus;
  washoutComplete: boolean;
}

export type PolicyEvent =
  | { type: 'completeCleanCycle' }
  | { type: 'recordGrade2' }
  | { type: 'recordGrade3' }
  | { type: 'completeWashout' }
  | { type: 'resumeReducedDose' };

export interface PolicyEngine {
  /** Initial state: cycle=1, doseLevel=3, status='active', washoutComplete=false.
   *  While 'active', completeCleanCycle and recordGrade2 advance cycle by 1 at the current doseLevel.
   *  While 'held', completeWashout sets washoutComplete=true; resumeReducedDose requires
   *  washoutComplete===true and decrements doseLevel by 1, advances cycle by 1, resets
   *  washoutComplete=false, and returns status to 'active'.
   *  Once 'discontinued', all events return { ok: false, state }. */
  step(event: PolicyEvent): { ok: boolean; state: PolicyState };
  getState(): PolicyState;
}
