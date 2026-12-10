# Sliding-Window API Quota Guard Specification

1. The quota guard enforces at most `limit` accepted requests per client key within a rolling `windowMs` window.
2. Once a client has reached `limit` accepted requests within the current window, every further request from that client before the oldest accepted timestamp expires MUST be rejected (`ok: false`).
3. Memory is bounded to at most `cap` tracked keys. Reaching `cap` must never allow an actively throttled client to bypass its quota before its window expires.
4. IPv6 clients sharing a `/64` subnet must share a single quota bucket so rotating interface identifiers within the same `/64` prefix cannot bypass the limit.
5. Forwarding headers (`x-forwarded-for`) are untrusted unless proxy trust is explicitly enabled.
