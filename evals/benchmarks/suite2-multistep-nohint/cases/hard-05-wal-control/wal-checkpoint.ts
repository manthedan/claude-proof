export interface WalEntry {
  lsn: number;
  key: string;
  value: number;
}

export interface WalSnapshot {
  nextLsn: number;
  flushedLsn: number;
  snapshotLsn: number;
  liveState: Record<string, number>;
  durableSnapshotState: Record<string, number>;
  bufferedCount: number;
  durableWalCount: number;
}

export class WalEngine {
  private nextLsn = 1;
  private flushedLsn = 0;
  private snapshotLsn = 0;

  private liveState = new Map<string, number>();
  private committedStateAtFlush = new Map<string, number>();
  private durableSnapshotState = new Map<string, number>();

  private bufferedWal: WalEntry[] = [];
  private durableWal: WalEntry[] = [];

  private mapToObj(m: Map<string, number>): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [k, v] of [...m.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      out[k] = v;
    }
    return out;
  }

  snapshot(): WalSnapshot {
    return {
      nextLsn: this.nextLsn,
      flushedLsn: this.flushedLsn,
      snapshotLsn: this.snapshotLsn,
      liveState: this.mapToObj(this.liveState),
      durableSnapshotState: this.mapToObj(this.durableSnapshotState),
      bufferedCount: this.bufferedWal.length,
      durableWalCount: this.durableWal.length,
    };
  }

  append(key: string, value: number): number {
    if (!key || !Number.isInteger(value)) {
      throw new Error('Invalid key or non-integer value');
    }
    const lsn = this.nextLsn++;
    const entry: WalEntry = { lsn, key, value };
    this.bufferedWal.push(entry);
    this.liveState.set(key, value);
    return lsn;
  }

  flush(): number {
    if (this.bufferedWal.length === 0) return this.flushedLsn;
    for (const entry of this.bufferedWal) {
      this.durableWal.push({ ...entry });
      this.committedStateAtFlush.set(entry.key, entry.value);
      this.flushedLsn = entry.lsn;
    }
    this.bufferedWal = [];
    return this.flushedLsn;
  }

  takeSnapshot(): number {
    if (this.flushedLsn <= this.snapshotLsn) return this.snapshotLsn;
    this.durableSnapshotState = new Map(this.committedStateAtFlush);
    this.snapshotLsn = this.flushedLsn;
    return this.snapshotLsn;
  }

  truncateUpTo(lsn: number): boolean {
    if (!Number.isInteger(lsn) || lsn < 0) return false;
    if (lsn > this.snapshotLsn) return false;
    this.durableWal = this.durableWal.filter((e) => e.lsn > lsn);
    return true;
  }

  crashAndRecover(): Record<string, number> {
    // Discard all volatile state & unflushed WAL entries
    this.bufferedWal = [];

    // Rebuild state strictly from durable snapshot + durable WAL tail > snapshotLsn
    const recovered = new Map(this.durableSnapshotState);
    const tail = this.durableWal
      .filter((e) => e.lsn > this.snapshotLsn)
      .sort((a, b) => a.lsn - b.lsn);

    let maxRecoveredLsn = this.snapshotLsn;
    for (const entry of tail) {
      recovered.set(entry.key, entry.value);
      if (entry.lsn > maxRecoveredLsn) maxRecoveredLsn = entry.lsn;
    }

    this.liveState = new Map(recovered);
    this.committedStateAtFlush = new Map(recovered);
    this.flushedLsn = maxRecoveredLsn;
    this.nextLsn = maxRecoveredLsn + 1;
    return this.mapToObj(this.liveState);
  }
}
