export type BuyerId = 'alice' | 'bob';

export interface Bid {
  buyer: BuyerId;
  amount: number;
}

export interface AuctionSnapshot {
  closed: boolean;
  balances: Record<BuyerId, number>;
  locked: Record<BuyerId, number>;
  totalDeposited: number;
  totalWithdrawn: number;
  sellerPayout: number;
  leadingBid: Bid | null;
  backupBid: Bid | null;
}

export class EscrowAuction {
  private closed = false;
  private balances: Record<BuyerId, number> = { alice: 0, bob: 0 };
  private locked: Record<BuyerId, number> = { alice: 0, bob: 0 };
  private totalDeposited = 0;
  private totalWithdrawn = 0;
  private sellerPayout = 0;
  private leadingBid: Bid | null = null;
  private backupBid: Bid | null = null;

  snapshot(): AuctionSnapshot {
    return {
      closed: this.closed,
      balances: { ...this.balances },
      locked: { ...this.locked },
      totalDeposited: this.totalDeposited,
      totalWithdrawn: this.totalWithdrawn,
      sellerPayout: this.sellerPayout,
      leadingBid: this.leadingBid ? { ...this.leadingBid } : null,
      backupBid: this.backupBid ? { ...this.backupBid } : null,
    };
  }

  available(buyer: BuyerId): number {
    return this.balances[buyer] - this.locked[buyer];
  }

  deposit(buyer: BuyerId, amount: number): boolean {
    if (this.closed || !Number.isFinite(amount) || amount <= 0) return false;
    this.balances[buyer] += amount;
    this.totalDeposited += amount;
    return true;
  }

  withdraw(buyer: BuyerId, amount: number): boolean {
    if (!Number.isFinite(amount) || amount <= 0) return false;
    if (amount > this.available(buyer)) return false;
    this.balances[buyer] -= amount;
    this.totalWithdrawn += amount;
    return true;
  }

  placeBid(buyer: BuyerId, amount: number): boolean {
    if (this.closed || !Number.isFinite(amount) || amount <= 0) return false;
    if (this.leadingBid && amount <= this.leadingBid.amount) return false;
    if (this.leadingBid && this.leadingBid.buyer === buyer) return false;
    if (amount > this.available(buyer)) return false;

    if (this.leadingBid) {
      this.locked[this.leadingBid.buyer] -= this.leadingBid.amount;
      this.backupBid = { ...this.leadingBid };
    }
    this.leadingBid = { buyer, amount };
    this.locked[buyer] += amount;
    return true;
  }

  cancelLeadingBid(buyer: BuyerId): boolean {
    if (this.closed || !this.leadingBid || this.leadingBid.buyer !== buyer) return false;
    this.locked[buyer] -= this.leadingBid.amount;
    this.leadingBid = this.backupBid;
    this.backupBid = null;
    return true;
  }

  acceptLeadingBid(): boolean {
    if (this.closed || !this.leadingBid) return false;
    const { buyer, amount } = this.leadingBid;
    this.balances[buyer] -= amount;
    this.locked[buyer] = Math.max(0, this.locked[buyer] - amount);
    this.sellerPayout += amount;
    this.closed = true;
    return true;
  }
}
