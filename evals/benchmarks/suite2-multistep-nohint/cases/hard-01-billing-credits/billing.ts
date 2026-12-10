export type PlanTier = 'none' | 'basic' | 'pro';
export type AccountStatus = 'inactive' | 'active' | 'canceled';

export interface BillingSnapshot {
  status: AccountStatus;
  plan: PlanTier;
  cyclesCompleted: number;
  cardCharged: number;
  cardRefunded: number;
  creditBalance: number;
  creditCashedOut: number;
  promoClaimed: boolean;
  downgradedThisCycle: boolean;
  serviceValueDelivered: number;
}

const PLAN_PRICE: Record<Exclude<PlanTier, 'none'>, number> = {
  basic: 40,
  pro: 100,
};

export class SaasBillingEngine {
  private s: BillingSnapshot = {
    status: 'inactive',
    plan: 'none',
    cyclesCompleted: 0,
    cardCharged: 0,
    cardRefunded: 0,
    creditBalance: 0,
    creditCashedOut: 0,
    promoClaimed: false,
    downgradedThisCycle: false,
    serviceValueDelivered: 0,
  };

  snapshot(): BillingSnapshot {
    return { ...this.s };
  }

  totalCashReturnedToCard(): number {
    return this.s.cardRefunded + this.s.creditCashedOut;
  }

  subscribePro(): boolean {
    if (this.s.status !== 'inactive') return false;
    this.s.status = 'active';
    this.s.plan = 'pro';
    this.s.cardCharged += PLAN_PRICE.pro;
    this.s.serviceValueDelivered += PLAN_PRICE.pro;
    return true;
  }

  claimLoyaltyPromo(): boolean {
    if (this.s.status !== 'active' || this.s.promoClaimed) return false;
    this.s.promoClaimed = true;
    this.s.creditBalance += 30;
    return true;
  }

  downgradeProToBasic(): boolean {
    if (this.s.status !== 'active' || this.s.plan !== 'pro' || this.s.downgradedThisCycle) {
      return false;
    }
    this.s.plan = 'basic';
    this.s.downgradedThisCycle = true;
    this.s.creditBalance += 60;
    this.s.serviceValueDelivered -= 60;
    return true;
  }

  renewCycle(): boolean {
    if (this.s.status !== 'active' || this.s.plan === 'none') return false;
    const price = PLAN_PRICE[this.s.plan];
    const fromCredit = Math.min(this.s.creditBalance, price);
    const fromCard = price - fromCredit;
    this.s.creditBalance -= fromCredit;
    this.s.cardCharged += fromCard;
    this.s.cyclesCompleted += 1;
    this.s.downgradedThisCycle = false;
    this.s.serviceValueDelivered += price;
    return true;
  }

  cashOutCredit(): boolean {
    if (this.s.creditBalance <= 0) return false;
    const payout = this.s.creditBalance;
    this.s.creditBalance = 0;
    this.s.creditCashedOut += payout;
    return true;
  }

  refundCardCharge(amount: number): boolean {
    if (!Number.isFinite(amount) || amount <= 0) return false;
    if (this.s.cyclesCompleted > 1) return false;
    const refundable = this.s.cardCharged - this.s.cardRefunded;
    if (amount > refundable) return false;
    this.s.cardRefunded += amount;
    return true;
  }

  cancelSubscription(): boolean {
    if (this.s.status !== 'active') return false;
    this.s.status = 'canceled';
    return true;
  }
}
