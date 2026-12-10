// Standard interface conventions:
// - Invalid or disallowed events MUST return { ok: false, state } without mutating state.
// - Valid events MUST return { ok: true, state } with the updated state.

export type Operator = 'alice' | 'bob' | 'carol';
export type TransferStatus = 'draft' | 'approved' | 'executed';

export interface PolicyState {
  status: TransferStatus;
  createdBy: Operator | null;
  approvedBy: Operator | null;
  revoked: Operator[];
  executed: boolean;
}

export type PolicyEvent =
  | { type: 'revoke'; user: Operator }
  | { type: 'createDraft'; user: Operator }
  | { type: 'approve'; user: Operator }
  | { type: 'execute'; user: Operator };

export interface PolicyEngine {
  step(event: PolicyEvent): { ok: boolean; state: PolicyState };
  getState(): PolicyState;
}
