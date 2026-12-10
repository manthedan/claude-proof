# Single-Resource Fencing Lease Protocol

1. A lock service manages one resource with an integer clock `now >= 0`, a monotonically increasing integer `nextToken` starting at `1`, a `highestCommittedToken` starting at `0`, and at most one active lease `{ owner, token, expiresAt }` (initially `null`).
2. A lease is **live** if and only if `lease != null && now < lease.expiresAt`. Once `now >= lease.expiresAt`, the lease is **expired**.
3. **Acquire(`client`, `ttl`):** Valid for integer `ttl > 0` if and only if there is no live lease. Grants a new lease `{ owner: client, token: nextToken, expiresAt: now + ttl }` and increments `nextToken` by `1`.
4. **Renew(`client`, `token`, `ttl`):** Valid for integer `ttl > 0` if and only if the lease is live, `lease.owner == client`, and `lease.token == token`. Sets `lease.expiresAt = now + ttl` while keeping `lease.token` unchanged.
5. **Release(`client`, `token`):** Valid if and only if `lease != null && lease.owner == client && lease.token == token`. Sets `lease = null`.
6. **AdvanceTime(`delta`):** Valid for integer `delta > 0`. Increases `now` by `delta`.
7. **Write(`client`, `token`, `val`):** Valid if and only if the lease is live, `lease.owner == client`, `lease.token == token`, AND `token >= highestCommittedToken`. Updates `highestCommittedToken = token` and records the write.
8. **Guarantees:** (a) At most one client holds a live lease at any instant. (b) Every issued token is strictly greater than all previously issued tokens. (c) No write ever succeeds with a token strictly less than `highestCommittedToken`, or with an expired or released lease.
