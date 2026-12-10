# Multi-Tenant HTTP Session Pool Specification

1. The server maintains an in-memory session table capped at `MAX_SESSIONS = 256` concurrent sessions with a 30-minute idle timeout.
2. Each session stores up to 64 handle entries in LRU order; expired sessions are evicted when capacity is reached.
3. **Multi-tenant fairness invariant:** No single client (identified by `clientKey`) should be able to monopolize or exhaust the global session pool and cause legitimate requests from other clients to fail with capacity errors.
4. Batched initialization requests (`openBatchSessions`) must not allow a single client to bypass per-client session caps.
