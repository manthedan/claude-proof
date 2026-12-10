export type ChargebackState = 'none' | 'open' | 'bank_won' | 'merchant_won';

export interface LedgerState {
  captured: number;
  pendingRefund: number;
  settledRefund: number;
  chargeback: ChargebackState;
  chargebackPayout: number;
}

export class PaymentLedger {
  private state: LedgerState;

  constructor(captured = 100) {
    this.state = {
      captured,
      pendingRefund: 0,
      settledRefund: 0,
      chargeback: 'none',
      chargebackPayout: 0,
    };
  }

  snapshot(): LedgerState {
    return { ...this.state };
  }

  totalReturned(): number {
    return this.state.settledRefund + this.state.chargebackPayout;
  }

  initiateRefund(amount: number): boolean {
    if (amount <= 0) return false;
    if (this.state.chargeback === 'bank_won') return false;
    if (this.state.settledRefund + this.state.pendingRefund + amount > this.state.captured) {
      return false;
    }
    this.state.pendingRefund += amount;
    return true;
  }

  settleRefund(): boolean {
    if (this.state.pendingRefund <= 0) return false;
    this.state.settledRefund += this.state.pendingRefund;
    this.state.pendingRefund = 0;
    return true;
  }

  cancelPendingRefund(): boolean {
    if (this.state.pendingRefund <= 0) return false;
    this.state.pendingRefund = 0;
    return true;
  }

  openChargeback(): boolean {
    if (this.state.chargeback !== 'none') return false;
    if (this.state.settledRefund >= this.state.captured) return false;
    this.state.chargeback = 'open';
    return true;
  }

  resolveChargeback(winner: 'bank' | 'merchant'): boolean {
    if (this.state.chargeback !== 'open') return false;
    if (winner === 'bank') {
      this.state.chargeback = 'bank_won';
      this.state.chargebackPayout = this.state.captured;
    } else {
      this.state.chargeback = 'merchant_won';
    }
    return true;
  }
}
