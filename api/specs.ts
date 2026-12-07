import { defineHandler, hasDemoAccess, HttpError } from '../server/lib/http.ts';
import { clientIp, createRateLimiter } from '../server/lib/ratelimit.ts';
import { createSpecStore } from '../server/lib/spec-store.ts';

const envInt = (name: string, fallback: number) => {
  const n = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

/**
 * GET lists the catalog. POST saves a spec, but only when the operator opted in
 * (CLAUDE_PROOF_WRITABLE_SPECS=1); when DEMO_ACCESS_TOKEN is also configured,
 * POST requires valid demo access (401 otherwise). On a read-only deployment it
 * refuses before reading the body, and the browser keeps the spec in its own
 * storage instead. When writes are on, each client is rate limited before any
 * validation or model checking runs.
 */
export function specsHandler(store = createSpecStore(), {
  limiter = createRateLimiter({ limit: envInt('SPECS_RATE_LIMIT_MAX', 10), windowMs: envInt('SPECS_RATE_LIMIT_WINDOW_MS', 60_000) }),
} = {}) {
  return defineHandler({
    methods: ['GET', 'POST'],
    maxBody: 256 * 1024,
    before: ({ req, headers }) => {
      if (req.method !== 'POST') return;
      if (!store.remoteWritable()) {
        throw new HttpError(403, 'specs_read_only', 'This server does not store specs. Your spec stays in this browser.', { persisted: 'client_only' });
      }
      if (!hasDemoAccess(req)) {
        throw new HttpError(401, 'unauthorized', 'Saving specs requires a valid demo access token on this deployment.');
      }
      const verdict = limiter.check(clientIp(req));
      headers['x-ratelimit-limit'] = String(verdict.limit);
      headers['x-ratelimit-remaining'] = String(verdict.remaining);
      if (!verdict.ok) {
        const seconds = Math.ceil(verdict.retryAfterMs / 1000);
        throw new HttpError(429, 'rate_limited', `Too many saves. Try again in ${seconds}s.`, { headers: { 'retry-after': String(seconds) }, retryAfter: seconds });
      }
    },
    run: async ({ body, req }) => ({
      body: req.method === 'POST' ? await store.save(body)
        : await store.list(new URL(req.url ?? '/', 'http://localhost').searchParams.get('id')),
    }),
  });
}

export default specsHandler();
