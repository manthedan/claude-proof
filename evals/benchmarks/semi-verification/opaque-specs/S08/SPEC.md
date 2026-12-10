# High-Value Treasury Payout Authorization Policy

1. Only an `admin` may grant or revoke temporary `approver` delegation for an `analyst`.
2. Every high-value payout starts in `draft`, must be approved by an active approver (`admin` or a currently delegated `analyst`), then enqueued, and then executed.
3. If an execution attempt fails transiently, the job enters `failed` and may be retried back to `queued` (up to 2 retries).
4. Revocation rule: Once `admin` revokes `analyst`'s delegation, `analyst` may not approve or trigger execution of any high-value payout without fresh approval from an active approver.
5. An `admin` retains full approval and execution authority at all times.
6. Governance guarantee: No high-value payout may execute on authority that violates the revocation rule above.
