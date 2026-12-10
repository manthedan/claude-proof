// Standard interface conventions:
// - Invalid or disallowed events MUST return { ok: false, state } without mutating state.
// - Valid events MUST return { ok: true, state } with the updated state.

export type Plan = 'none' | 'pro' | 'basic' | 'canceled';

export interface PolicyState {
  plan: Plan;
  cardCharged: number;
  cardRefunded: number;
  creditBalance: number;
  creditCashedOut: number;
  totalCashReturned: number;
}

export type PolicyEvent =
  | { type: 'subscribePro' }
  | { type: 'claimPromo' }
  | { type: 'downgradeToBasic' }
  | { type: 'requestRefund'; amount: number }
  | { type: 'cancelAndCashOut' };

export interface PolicyEngine {
  /** Single first-cycle lifecycle starting at plan='none' and all balances 0.
   *  subscribePro: allowed once from 'none' ($100 card charge).
   *  claimPromo: allowed once while on 'pro' (+$25 credit).
   *  downgradeToBasic: allowed once while on 'pro' (switches to 'basic', +$60 credit).
   *  requestRefund: allowed while plan !== 'none' for amount > 0 within permissible cap.
   *  cancelAndCashOut: allowed while plan is 'pro' or 'basic'; cancels subscription
   *  and pays out permissible cash-out. totalCashReturned === cardRefunded + creditCashedOut. */
  step(event: PolicyEvent): { ok: boolean; state: PolicyState };
  getState(): PolicyState;
}
