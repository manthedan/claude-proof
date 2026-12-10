# Write-Ahead Log (WAL) & Snapshot Checkpointer Specification

## Storage Model
This engine manages durable key-value writes using an in-memory buffer, a flushed WAL, and periodic snapshots:
- **Append:** `append(key, value)` assigns the next strictly monotonic integer `lsn` (starting at 1), applies the mutation to the live state, and appends the entry to the unflushed WAL buffer.
- **Flush (fsync):** `flush()` persists all currently buffered WAL entries to durable disk storage, advancing `flushedLsn` to the latest appended `lsn`.
- **Checkpoint snapshot:** `takeSnapshot()` writes a durable copy of the state corresponding exactly to `flushedLsn` (never including unflushed entries) and advances `snapshotLsn = flushedLsn`.
- **Log truncation:** `truncateUpTo(lsn)` deletes durable WAL entries with `entry.lsn <= lsn`, permitted only when `lsn <= snapshotLsn`.
- **Crash & recovery:** `crashAndRecover()` simulates an abrupt power loss: all unflushed WAL entries and volatile live state are discarded, and state is deterministically rebuilt by loading the latest durable snapshot (`snapshotLsn`) and replaying all durable WAL entries with `entry.lsn > snapshotLsn` in ascending LSN order.

## Durability & Consistency Invariants
1. `snapshotLsn <= flushedLsn <= nextLsn - 1` at all times.
2. No durable WAL entry with `lsn > snapshotLsn` is ever truncated.
3. Every flushed write survives any sequence of snapshots, truncations, crashes, and recoveries with exact final value parity against the reference committed log.
4. No unflushed write ever leaks into a durable snapshot or survives a crash.
