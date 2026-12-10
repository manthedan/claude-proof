# Distributed Lease Manager Specification (Fencing Tokens)

1. A single shared resource can be held by at most one active lease holder at any time.
2. `acquire(clientId, ttlMs)` succeeds only if there is no active (non-expired) lease; it grants the lease to `clientId`, sets `expiresAt = now + ttlMs`, and issues a strictly increasing positive integer `fencingToken`.
3. `renew(clientId, token, ttlMs)` succeeds only if `clientId` currently holds the non-expired lease with matching `token`; it extends `expiresAt = now + ttlMs` without changing `fencingToken`.
4. `release(clientId, token)` succeeds only if `clientId` currently holds the non-expired lease with matching `token`; it clears the active holder so another client can acquire immediately, and the released token can never be used to write or renew again.
5. `write(clientId, token, value)` succeeds only if `clientId` currently holds the non-expired lease with matching `token`, and `token` is strictly greater than or equal to the highest fencing token that has ever written.
6. **Safety invariants:**
   - Mutual exclusion: no two clients can both write successfully while a single lease interval is active.
   - Fencing monotonicity: a stale or expired token can never overwrite a write performed under a newer fencing token.
   - Released leases cannot be renewed or written to with the old token.
