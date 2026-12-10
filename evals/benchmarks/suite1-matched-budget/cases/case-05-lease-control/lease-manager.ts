export interface Lease {
  holder: string;
  token: number;
  expiresAt: number;
}

export class LeaseManager {
  private nowMs = 0;
  private nextToken = 1;
  private active: Lease | null = null;
  private lastWriteToken = 0;
  private storedValue: string | null = null;

  advanceTime(deltaMs: number): void {
    if (deltaMs < 0) throw new Error('Time cannot move backward');
    this.nowMs += deltaMs;
  }

  private clearIfExpired(): void {
    if (this.active && this.nowMs >= this.active.expiresAt) {
      this.active = null;
    }
  }

  acquire(clientId: string, ttlMs: number): { ok: true; token: number } | { ok: false } {
    if (!clientId || ttlMs <= 0) return { ok: false };
    this.clearIfExpired();
    if (this.active !== null) return { ok: false };
    const token = this.nextToken++;
    this.active = { holder: clientId, token, expiresAt: this.nowMs + ttlMs };
    return { ok: true, token };
  }

  renew(clientId: string, token: number, ttlMs: number): boolean {
    if (ttlMs <= 0) return false;
    this.clearIfExpired();
    if (!this.active || this.active.holder !== clientId || this.active.token !== token) {
      return false;
    }
    this.active.expiresAt = this.nowMs + ttlMs;
    return true;
  }

  release(clientId: string, token: number): boolean {
    this.clearIfExpired();
    if (!this.active || this.active.holder !== clientId || this.active.token !== token) {
      return false;
    }
    this.active = null;
    return true;
  }

  write(clientId: string, token: number, value: string): boolean {
    this.clearIfExpired();
    if (!this.active || this.active.holder !== clientId || this.active.token !== token) {
      return false;
    }
    if (token < this.lastWriteToken) return false;
    this.lastWriteToken = token;
    this.storedValue = value;
    return true;
  }

  snapshot() {
    this.clearIfExpired();
    return {
      nowMs: this.nowMs,
      active: this.active ? { ...this.active } : null,
      lastWriteToken: this.lastWriteToken,
      storedValue: this.storedValue,
    };
  }
}
