import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { IR, VerifyOptions } from '../../shared/types.ts';
import { normalizeIR, validateIR, applyConfig } from '../../shared/ir.ts';
import { ClaudeError, isLive } from './claude.ts';
import { claudeLimiter, clientIp, z3Limiter, type createRateLimiter } from './ratelimit.ts';

const DEMO_COOKIE = 'cp_demo', DEMO_COOKIE_MAX_AGE = 604800;
const demoAccessToken = () => (process.env.DEMO_ACCESS_TOKEN ?? '').trim();
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest();
const tokenMatches = (supplied: string, expected: string) => timingSafeEqual(sha(supplied), sha(expected));

export const signDemoCookie = (secret: string, expiresAtSec: number) => {
  const exp = String(Math.floor(expiresAtSec));
  return `${exp}.${createHmac('sha256', secret).update(`claude-proof:demo-cookie:v2:${exp}`, 'utf8').digest('hex')}`;
};

function verifyDemoCookie(cookie: string, secret: string, nowSec = Math.floor(Date.now() / 1000)): boolean {
  const m = /^(\d{1,16})\.([0-9a-f]{64})$/.exec(cookie), exp = m ? Number.parseInt(m[1], 10) : NaN;
  return Boolean(m && Number.isSafeInteger(exp) && tokenMatches(cookie, signDemoCookie(secret, exp)) && exp > nowSec);
}

function parseCookie(header: string | undefined, name: string): string | null {
  for (const part of (header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0 || part.slice(0, eq).trim() !== name) continue;
    const raw = part.slice(eq + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return null;
}

export function demoCookieHeader(req: Pick<IncomingMessage, 'url' | 'headers' | 'socket'>): string | null {
  const expected = demoAccessToken();
  if (!expected || !req.url) return null;
  let supplied: string | null = null;
  try {
    supplied = new URL(req.url, 'http://localhost').searchParams.get('demo');
  } catch {
    return null;
  }
  if (!supplied || !tokenMatches(supplied, expected)) return null;
  const proto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase();
  const isHttps = proto === 'https' || Boolean(req.socket && 'encrypted' in req.socket && req.socket.encrypted);
  const exp = Math.floor(Date.now() / 1000) + DEMO_COOKIE_MAX_AGE;
  return `${DEMO_COOKIE}=${signDemoCookie(expected, exp)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${DEMO_COOKIE_MAX_AGE}${isHttps ? '; Secure' : ''}`;
}

export function hasDemoAccess(req: Pick<IncomingMessage, 'url' | 'headers'>): boolean {
  const expected = demoAccessToken();
  if (!expected) return true;
  const cookie = parseCookie(req.headers.cookie, DEMO_COOKIE);
  if (cookie && verifyDemoCookie(cookie, expected)) return true;
  const headerTok = typeof req.headers['x-demo-token'] === 'string' ? req.headers['x-demo-token'] : null;
  return Boolean(headerTok && tokenMatches(headerTok, expected));
}

type Request = IncomingMessage & { body?: unknown };
type Headers = Record<string, string>;
type ErrorDetails = Record<string, unknown> & { headers?: Headers };
interface HandlerOptions {
  methods?: string[]; claude?: boolean; maxBody?: number;
  before?: (context: { req: Request; headers: Headers }) => void | Promise<void>;
  run: (context: { req: Request; res: ServerResponse; body: Record<string, unknown>; headers: Headers; signal: AbortSignal }) =>
    Promise<{ status?: number; body: unknown; headers?: Headers } | void> | { status?: number; body: unknown; headers?: Headers } | void;
}

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly extra: ErrorDetails;
  constructor(status: number, code: string, message: string, extra: ErrorDetails = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers });
  res.end(JSON.stringify(body));
}

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const tooLarge = (maxBytes: number) => new HttpError(413, 'payload_too_large', `Request body is larger than ${maxBytes} bytes.`);

function parseJsonObject(raw: string): Record<string, unknown> {
  if (!raw.trim()) throw new HttpError(400, 'invalid_json', 'Request body is empty; expected a JSON object.');
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'invalid_json', 'Request body is not valid JSON.');
  }
  if (!isRecord(value)) throw new HttpError(400, 'invalid_json', 'Request body must be a JSON object.');
  return value;
}

export async function readBody<T>(
  req: Pick<Request, 'headers' | 'body'> & (AsyncIterable<string | Uint8Array> & { resume(): unknown } | { body: {} | null }),
  maxBytes: number,
  parse: (raw: string) => T,
): Promise<T> {
  if (req.body !== undefined) {
    if (typeof req.body === 'string' || Buffer.isBuffer(req.body)) {
      const raw = typeof req.body === 'string' ? req.body : req.body.toString('utf8');
      if (Buffer.byteLength(raw) > maxBytes) throw tooLarge(maxBytes);
      return parse(raw);
    }
    const raw = JSON.stringify(req.body);
    if (Buffer.byteLength(raw) > maxBytes) throw tooLarge(maxBytes);
    return parse(raw);
  }
  if (!(Symbol.asyncIterator in req)) throw new HttpError(400, 'invalid_json', 'Missing request body.');
  const declared = Number.parseInt(req.headers['content-length'] ?? '', 10);
  if (Number.isFinite(declared) && declared > maxBytes) {
    req.resume();
    throw tooLarge(maxBytes);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) {
      req.resume();
      throw tooLarge(maxBytes);
    }
    chunks.push(buf);
  }
  return parse(Buffer.concat(chunks).toString('utf8'));
}

export const readJson = (req: Parameters<typeof readBody>[0], maxBytes: number) => readBody(req, maxBytes, parseJsonObject);

export function enforceRateLimit(limiter: ReturnType<typeof createRateLimiter>, req: Request, headers: Headers, verb = 'requests', units = 1) {
  const verdict = limiter.check(clientIp(req), units);
  headers['x-ratelimit-limit'] = String(verdict.limit);
  headers['x-ratelimit-remaining'] = String(verdict.remaining);
  if (!verdict.ok) {
    const seconds = Math.ceil(verdict.retryAfterMs / 1000);
    throw new HttpError(429, 'rate_limited', `Too many ${verb}. Try again in ${seconds}s.`, { headers: { 'retry-after': String(seconds) }, retryAfter: seconds });
  }
}

export function enforceZ3Access(req: Request, headers: Headers) {
  if (!hasDemoAccess(req)) throw new HttpError(401, 'unauthorized', 'Z3 verification requires a valid demo access token on this deployment.');
  enforceRateLimit(z3Limiter(), req, headers, 'Z3 verification requests');
}

/**
 * Build a handler.
 *
 *   methods   allowed HTTP methods
 *   claude    true for endpoints that call Claude: rate limited per client IP,
 *             and answered with 503 `no_api_key` when the server has no key
 *   maxBody   body size limit in bytes
 *   before    optional async ({ req, headers }) run after the method check and
 *             before the body is read: refuse or rate limit here so a rejected
 *             request costs nothing. It may add response headers.
 *   run       async ({ body, req, signal }) -> { status?, body, headers? }
 */
export function defineHandler({ methods = ['POST'], claude = false, maxBody = 64 * 1024, before, run }: HandlerOptions) {
  return async function handler(req: Request, res: ServerResponse) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    const headers: Headers = {}, ac = new AbortController();
    const onResClose = () => { if (!res.writableEnded) ac.abort(); };
    const onReqClose = () => { if (!req.complete && !res.writableEnded) ac.abort(); };
    res.on?.('close', onResClose);
    req.on?.('close', onReqClose);
    try {
      if (!methods.includes(req.method ?? '')) {
        throw new HttpError(405, 'method_not_allowed', `Use ${methods.join(' or ')}.`, { headers: { allow: methods.join(', ') } });
      }
      if (claude) {
        if (!hasDemoAccess(req)) {
          throw new HttpError(403, 'demo_access_required', 'Live Claude features require a valid demo access link on this deployment. Presets, the model checker, and code generation all run locally without it.');
        }
        enforceRateLimit(claudeLimiter(), req, headers);
        if (!isLive()) {
          throw new HttpError(503, 'no_api_key', 'ANTHROPIC_API_KEY is not set on the server, so live Claude features are off. Presets, the model checker, the scrubber and code generation all run locally without it.');
        }
      }
      if (before) await before({ req, headers });
      const body = req.method === 'POST' ? await readJson(req, maxBody) : {};
      const out = await run({ body, req, res, headers, signal: ac.signal });
      if (out && !res.writableEnded) sendJson(res, out.status ?? 200, out.body, { ...headers, ...(out.headers ?? {}) });
    } catch (err) {
      if (res.writableEnded) return;
      if (res.headersSent) {
        res.end();
        return;
      }
      if (!req.readableEnded) req.resume?.();
      if (err instanceof HttpError) {
        const { headers: h = {}, ...rest } = err.extra;
        sendJson(res, err.status, { error: err.code, message: err.message, ...rest }, { ...headers, ...h });
      } else if (err instanceof ClaudeError) {
        sendJson(res, err.status, { error: err.code, message: err.message }, { ...headers, ...('retryAfter' in err && err.retryAfter ? { 'retry-after': String(err.retryAfter) } : {}) });
      } else {
        console.error('[claude-proof] unhandled error:', err);
        sendJson(res, 500, { error: 'internal_error', message: 'Unexpected server error.' }, headers);
      }
    } finally {
      res.off?.('close', onResClose);
      req.off?.('close', onReqClose);
    }
  };
}

export function requireString(value: unknown, name: string, { max, min = 1 }: { max?: number; min?: number } = {}) {
  if (typeof value !== 'string') throw new HttpError(400, 'invalid_request', `"${name}" must be a string.`);
  const trimmed = value.trim();
  if (trimmed.length < min) throw new HttpError(400, 'invalid_request', `"${name}" is ${min > 1 ? `too short (at least ${min} characters)` : 'empty'}.`);
  if (max && trimmed.length > max) throw new HttpError(413, 'payload_too_large', `"${name}" is longer than ${max} characters.`);
  return trimmed;
}

export function readIR(body: Record<string, unknown>): IR {
  if (!isRecord(body.ir)) throw new HttpError(400, 'invalid_request', '"ir" must be an object.');
  const ir = normalizeIR(body.ir), check = validateIR(ir);
  if (!check.ok) throw new HttpError(422, 'invalid_ir', 'The posted model does not validate.', { diagnostics: check.errors.slice(0, 20) });
  const cfg = body.config && typeof body.config === 'object' ? (body.config as Record<string, unknown>) : {};
  const applied = applyConfig(ir as IR, {
    params: cfg.params && typeof cfg.params === 'object' ? cfg.params : undefined,
    assumptions: cfg.assumptions && typeof cfg.assumptions === 'object' ? cfg.assumptions : undefined,
    depth: Number.isInteger(cfg.depth) ? cfg.depth : undefined,
  } as VerifyOptions);
  const again = validateIR(applied);
  if (!again.ok) throw new HttpError(422, 'invalid_ir', 'The posted configuration does not validate.', { diagnostics: again.errors.slice(0, 20) });
  return applied;
}
