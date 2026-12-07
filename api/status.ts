// GET /api/status — tells the UI whether live Claude features are available.
// Never reveals the key, only whether one is configured.
import { defineHandler, demoCookieHeader, hasDemoAccess } from '../server/lib/http.ts';
import { isLive, modelName } from '../server/lib/claude.ts';
import { claudeLimiter } from '../server/lib/ratelimit.ts';
import { MAX_SPEC_CHARS, MAX_REPAIR_PASSES } from '../server/lib/formalize.ts';

export default defineHandler({
  methods: ['GET'],
  run: async ({ req }) => {
    const limiter = claudeLimiter();
    const demoCookie = demoCookieHeader(req);
    // On first load via a Vercel ?demo=<token> magic link, GET /api/status exchanges the
    // query token for the HttpOnly session cookie and unlocks live status on that same response.
    // Mutation endpoints (POST /api/*) still require the cookie or x-demo-token header strictly.
    const allowed = hasDemoAccess(req) || Boolean(demoCookie);
    return {
      headers: demoCookie ? { 'set-cookie': demoCookie } : undefined,
      body: {
        live: isLive() && allowed,
        model: modelName(),
        rateLimit: { max: limiter.limit, windowMs: limiter.windowMs },
        limits: { specChars: MAX_SPEC_CHARS, repairPasses: MAX_REPAIR_PASSES },
      },
    };
  },
});
