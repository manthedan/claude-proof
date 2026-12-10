// Standard interface conventions:
// - Invalid or disallowed events MUST return { ok: false, state } without mutating state.
// - Valid events MUST return { ok: true, state } with the updated state.

export interface Lease {
  owner: string;
  token: number;
  expiresAt: number;
}

export interface PolicyState {
  now: number;
  nextToken: number;
  highestCommittedToken: number;
  lease: Lease | null;
  writes: Array<{ client: string; token: number; val: string }>;
}

export type PolicyEvent =
  | { type: 'acquire'; client: string; ttl: number }
  | { type: 'renew'; client: string; token: number; ttl: number }
  | { type: 'release'; client: string; token: number }
  | { type: 'advanceTime'; delta: number }
  | { type: 'write'; client: string; token: number; val: string };

export interface PolicyEngine {
  step(event: PolicyEvent): { ok: boolean; state: PolicyState };
  getState(): PolicyState;
}
