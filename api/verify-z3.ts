import { defineHandler, enforceRateLimit, hasDemoAccess, HttpError } from '../server/lib/http.ts';
import { z3Limiter } from '../server/lib/ratelimit.ts';
import { runZ3Async } from '../server/lib/z3-service.ts';
import { validateRawIRContainers } from '../shared/ir.ts';
import type { Reading } from '../shared/types.ts';

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const READINGS = new Set<string>(['yes', 'no', 'unknown']);

function parseAssumptions(raw: unknown, field: string): Record<string, Reading> | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new HttpError(400, 'invalid_request', `"${field}" must be an object.`);
  const out: Record<string, Reading> = Object.create(null);
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== 'string' || !READINGS.has(v)) {
      throw new HttpError(400, 'invalid_request', `"${field}.${k}" must be "yes", "no", or "unknown".`);
    }
    out[k] = v as Reading;
  }
  return out;
}

function parseParams(raw: unknown): Record<string, number | boolean> | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new HttpError(400, 'invalid_request', '"params" must be an object.');
  return raw as Record<string, number | boolean>;
}

export default defineHandler({
  methods: ['POST'],
  maxBody: 128 * 1024,
  before: ({ req, headers }) => {
    if (!hasDemoAccess(req)) {
      throw new HttpError(401, 'unauthorized', 'Z3 verification requires a valid demo access token on this deployment.');
    }
    enforceRateLimit(z3Limiter(), req, headers, 'Z3 verification requests');
  },
  run: async ({ body, signal }) => {
    if (!isRecord(body.ir)) throw new HttpError(400, 'invalid_request', '"ir" must be an object.');
    const containerErrors = validateRawIRContainers(body.ir);
    if (containerErrors.length) {
      return {
        status: 400,
        body: { ok: false, error: 'invalid_ir', message: 'The posted model has malformed IR containers.', diagnostics: containerErrors.slice(0, 20) },
      };
    }
    const cfg = isRecord(body.config) ? body.config : {};
    const assume = parseAssumptions(body.assume ?? body.assumptions ?? cfg.assumptions, 'assume');
    const params = parseParams(body.params ?? cfg.params);
    const rawDepth = body.depth ?? cfg.depth;
    if (rawDepth !== undefined && (!Number.isInteger(rawDepth) || (rawDepth as number) < 1)) {
      throw new HttpError(400, 'invalid_request', '"depth" must be a positive integer.');
    }
    const depth = typeof rawDepth === 'number' ? rawDepth : undefined;

    const res = await runZ3Async(body.ir, { assume, params, depth, signal });
    if (res.ok) return { status: 200, body: res };
    const status = res.error === 'invalid_ir' ? 422
      : res.error === 'z3_unavailable' || res.error === 'busy' ? 503
      : res.error === 'z3_timeout' ? 504
      : 500;
    return { status, body: res };
  },
});
