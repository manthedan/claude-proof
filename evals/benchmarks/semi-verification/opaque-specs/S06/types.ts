// Standard interface conventions:
// - Invalid or disallowed events MUST return { ok: false, state } without mutating state.
// - Valid events MUST return { ok: true, state } with the updated state.

export type PatientStatus = 'active' | 'held' | 'discontinued';

export interface PolicyState {
  cycle: number;
  doseLevel: 1 | 2 | 3;
  status: PatientStatus;
  washoutDone: boolean;
  lastGrade3Cycle: number;
}

export type PolicyEvent =
  | { type: 'completeCleanCycle' }
  | { type: 'recordGrade3' }
  | { type: 'completeWashout' }
  | { type: 'resumeReducedDose' };

export interface PolicyEngine {
  step(event: PolicyEvent): { ok: boolean; state: PolicyState };
  getState(): PolicyState;
}
