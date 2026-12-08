import { isIPv6 } from 'node:net';
import type { IncomingHttpHeaders } from 'node:http';

export function envInt(name: string, fallback: number) {
  const n = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function quotaKey(key: string) {
  const address = key.split('%', 1)[0];
  if (!isIPv6(address)) return key;
  // URL parsing canonicalizes zero compression and dotted IPv4 suffixes.
  const canonical = new URL(`http://[${address}]`).hostname.slice(1, -1);
  if (canonical.startsWith('::ffff:') && /^::ffff:[a-f0-9]+:[a-f0-9]+$/.test(canonical)) return canonical;
  const [head, tail] = canonical.split('::');
  const left = head ? head.split(':') : [], right = tail ? tail.split(':') : [];
  const words = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  return words.slice(0, 4).join(':') + '::/64';
}

export function createRateLimiter({ limit = 20, windowMs = 60_000, now = Date.now, maxKeys = 5000 } = {}) {
  const cap = Math.max(1, maxKeys), hits = new Map<string, number[]>();
  const prune = (list: number[], t: number) => {
    let i = 0;
    while (i < list.length && list[i] <= t - windowMs) i++;
    if (i) list.splice(0, i);
  };
  const sweep = (t: number) => {
    for (const [key, list] of hits) {
      prune(list, t);
      if (!list.length) hits.delete(key);
    }

  };
  return {
    limit, windowMs,
    check(key: string, units = 1) {
      key = quotaKey(key);
      const t = now();
      if (hits.size >= cap && !hits.has(key)) {
        sweep(t);
        if (hits.size >= cap) return { ok: false, limit, remaining: 0, retryAfterMs: windowMs, resetMs: windowMs };
      }
      const list = hits.get(key) ?? [];
      if (!hits.has(key)) hits.set(key, list);
      prune(list, t);
      if (list.length + units > limit) {
        const retryAfterMs = Math.max(1, (list[Math.min(list.length - 1, list.length + units - limit - 1)] ?? t) + windowMs - t);
        return { ok: false, limit, remaining: 0, retryAfterMs, resetMs: retryAfterMs };
      }
      for (let i = 0; i < units; i++) list.push(t);
      return { ok: true, limit, remaining: limit - list.length, retryAfterMs: 0, resetMs: list[0] + windowMs - t };
    },
    size: () => hits.size,
    reset: () => hits.clear(),
  };
}

let shared: ReturnType<typeof createRateLimiter> | undefined;
export const claudeLimiter = () => (shared ??= createRateLimiter({ limit: envInt('RATE_LIMIT_MAX', 20), windowMs: envInt('RATE_LIMIT_WINDOW_MS', 60_000) }));
export const resetClaudeLimiter = () => { shared = undefined; };

export const mcpLimiter = createRateLimiter({ limit: 60 });

let z3Shared: ReturnType<typeof createRateLimiter> | undefined;
export const z3Limiter = () => (z3Shared ??= createRateLimiter({ limit: envInt('Z3_RATE_LIMIT_MAX', 30), windowMs: envInt('Z3_RATE_LIMIT_WINDOW_MS', 60_000) }));
export const resetZ3Limiter = () => { z3Shared = undefined; };

function parseForwardedRight(header: string | string[] | undefined, hops: number) {
  if (!header) return null;
  const parts = (Array.isArray(header) ? header.join(',') : String(header)).split(',').map((s) => s.trim()).filter(Boolean);
  return parts[Math.max(0, parts.length - hops)] || null;
}

export function clientIp(req: { headers?: IncomingHttpHeaders; socket?: { remoteAddress?: string } }) {
  const h = req?.headers ?? {}, real = typeof h['x-real-ip'] === 'string' ? h['x-real-ip'].trim() : '';
  const fallback = req?.socket?.remoteAddress || 'unknown', hops = envInt('TRUST_PROXY_HOPS', 1);
  // Forwarding headers are client-controlled unless a trusted proxy rewrites them.
  if (process.env.VERCEL) return parseForwardedRight(h['x-vercel-forwarded-for'], 1) || real || parseForwardedRight(h['x-forwarded-for'], hops) || fallback;
  if (process.env.TRUST_PROXY === '1') return parseForwardedRight(h['x-forwarded-for'], hops) || real || fallback;
  return fallback;
}
