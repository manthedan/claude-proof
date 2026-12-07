import type { IncomingHttpHeaders } from 'node:http';
// Per-key sliding-window rate limiter (in memory).
//
// Every accepted request leaves a timestamp; a request is allowed while fewer
// than `limit` timestamps fall inside the trailing window. On serverless
// platforms each warm instance keeps its own counters, so this bounds abuse
// per instance rather than globally — pair it with the platform's own limits
// for a public deployment.

export function createRateLimiter({ limit = 20, windowMs = 60_000, now = Date.now, maxKeys = 5000 } = {}) {
  const cap = Math.max(1, maxKeys);
  const hits = new Map<string, number[]>();

  function prune(list: number[], t: number) {
    const cutoff = t - windowMs;
    let i = 0;
    while (i < list.length && list[i] <= cutoff) i++;
    if (i) list.splice(0, i);
  }

  function sweep(t: number) {
    for (const [key, list] of hits) {
      prune(list, t);
      if (!list.length) hits.delete(key);
    }
    // Still at capacity inside one window: drop the oldest entries so inserting
    // a new key never exceeds `cap`.
    const target = Math.min(cap - 1, Math.floor(cap * 0.9));
    for (const key of hits.keys()) {
      if (hits.size <= target) break;
      hits.delete(key);
    }
  }

  return {
    limit,
    windowMs,
    /** Record a request for `key` and say whether it is allowed. */
    check(key: string) {
      const t = now();
      if (hits.size >= cap && !hits.has(key)) sweep(t);
      let list = hits.get(key);
      if (!list) { list = []; hits.set(key, list); }
      prune(list, t);
      if (list.length >= limit) {
        const retryAfterMs = Math.max(1, list[0] + windowMs - t);
        return { ok: false, limit, remaining: 0, retryAfterMs, resetMs: retryAfterMs };
      }
      list.push(t);
      return { ok: true, limit, remaining: limit - list.length, retryAfterMs: 0, resetMs: list[0] + windowMs - t };
    },
    size: () => hits.size,
    reset: () => hits.clear(),
  };
}

const envInt = (name: string, fallback: number) => {
  const n = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

let shared: ReturnType<typeof createRateLimiter> | undefined;
/** The limiter guarding the Claude-backed endpoints (RATE_LIMIT_MAX per RATE_LIMIT_WINDOW_MS, per client IP). */
export function claudeLimiter() {
  shared ??= createRateLimiter({ limit: envInt('RATE_LIMIT_MAX', 20), windowMs: envInt('RATE_LIMIT_WINDOW_MS', 60_000) });
  return shared;
}
export function resetClaudeLimiter() { shared = undefined; }

function parseForwardedRight(header: string | string[] | undefined, hops: number) {
  if (!header) return null;
  const raw = Array.isArray(header) ? header.join(',') : String(header);
  const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return null;
  const idx = Math.max(0, parts.length - hops);
  return parts[idx] || null;
}

/**
 * Client address for rate limiting. Forwarding headers are only believed when
 * the app is known to sit behind a proxy (Vercel, or TRUST_PROXY=1); otherwise
 * anyone could pick their own bucket by sending the header.
 */
export function clientIp(req: { headers?: IncomingHttpHeaders; socket?: { remoteAddress?: string } }) {
  const headers = req?.headers ?? {};
  if (process.env.VERCEL) {
    const vfwd = parseForwardedRight(headers['x-vercel-forwarded-for'], 1);
    if (vfwd) return vfwd;
    const real = headers['x-real-ip'];
    if (typeof real === 'string' && real.trim()) return real.trim();
    const fwd = parseForwardedRight(headers['x-forwarded-for'], envInt('TRUST_PROXY_HOPS', 1));
    if (fwd) return fwd;
  } else if (process.env.TRUST_PROXY === '1') {
    const hops = envInt('TRUST_PROXY_HOPS', 1);
    const fwd = parseForwardedRight(headers['x-forwarded-for'], hops);
    if (fwd) return fwd;
    const real = headers['x-real-ip'];
    if (typeof real === 'string' && real.trim()) return real.trim();
  }
  return req?.socket?.remoteAddress || 'unknown';
}
