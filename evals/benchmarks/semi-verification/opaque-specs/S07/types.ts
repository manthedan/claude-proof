// Standard interface conventions:
// - Invalid or disallowed events MUST return { ok: false, state } without mutating state.
// - Valid events MUST return { ok: true, state } with the updated state.

export type Buyer = 'alice' | 'bob';

export interface PolicyState {
  open: boolean;
  balances: Record<Buyer, number>;
  locked: Record<Buyer, number>;
  leadingBid: { buyer: Buyer; amount: number } | null;
  sellerPayout: number;
  totalDeposited: number;
  totalWithdrawn: number;
}

export type PolicyEvent =
  | { type: 'deposit'; buyer: Buyer; amount: number }
  | { type: 'withdraw'; buyer: Buyer; amount: number }
  | { type: 'placeBid'; buyer: Buyer; amount: number }
  | { type: 'cancelLeadingBid'; buyer: Buyer }
  | { type: 'acceptLeadingBid' };

export interface PolicyEngine {
  step(event: PolicyEvent): { ok: boolean; state: PolicyState };
  getState(): PolicyState;
}
