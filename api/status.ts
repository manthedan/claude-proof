import { defineHandler, demoCookieHeader, hasDemoAccess } from '../server/lib/http.ts';
import { isLive, modelName } from '../server/lib/claude.ts';
import { claudeLimiter } from '../server/lib/ratelimit.ts';
import { MAX_SPEC_CHARS, MAX_REPAIR_PASSES } from '../server/lib/formalize.ts';
import { isZ3Available } from '../server/lib/z3-service.ts';

export default defineHandler({
  methods: ['GET'],
  run: async ({ req }) => {
    const limiter = claudeLimiter();
    const demoCookie = demoCookieHeader(req);
    const hasAccess = hasDemoAccess(req) || Boolean(demoCookie);
    const z3Available = hasAccess && await isZ3Available();
    return {
      headers: demoCookie ? { 'set-cookie': demoCookie } : undefined,
      body: {
        live: isLive() && hasAccess,
        z3Available,
        model: modelName(),
        rateLimit: { max: limiter.limit, windowMs: limiter.windowMs },
        limits: { specChars: MAX_SPEC_CHARS, repairPasses: MAX_REPAIR_PASSES },
      },
    };
  },
});
