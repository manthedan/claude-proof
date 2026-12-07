import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
// Request plumbing shared by the local server and the serverless handlers.
// A handler is an async (req, res) function over Node's http types, which is
// also the signature Vercel's Node runtime calls.

import { ClaudeError, isLive } from './claude.ts';
import { claudeLimiter, clientIp } from './ratelimit.ts';

const DEMO_COOKIE = 'cp_demo';
const DEMO_COOKIE_MAX_AGE = 604800; // 7 days

function demoAccessToken() {
  return (process.env.DEMO_ACCESS_TOKEN ?? '').trim();
}

export function signDemoCookie(secret: string, expiresAtSec: number) {
  const exp = String(Math.floor(expiresAtSec));
  const sig = createHmac('sha256', secret).update(`claude-proof:demo-cookie:v2:${exp}`, 'utf8').digest('hex');
  return `${exp}.${sig}`;
}

function verifyDemoCookie(cookie: string, secret: string, nowSec = Math.floor(Date.now() / 1000)): boolean {
  const m = /^(\d{1,16})\.([0-9a-f]{64})$/.exec(cookie);
  if (!m) return false;
  const exp = Number.parseInt(m[1], 10);
  if (!Number.isSafeInteger(exp)) return false;
  const expected = signDemoCookie(secret, exp);
  const sigOk = tokenMatches(cookie, expected);
  return sigOk && exp > nowSec;
}

function tokenMatches(supplied: string, expected: string) {
  const a = createHash('sha256').update(supplied, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

function parseCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const raw = part.slice(eq + 1).trim();
    try { return decodeURIComponent(raw); } catch { return raw; }
  }
  return null;
}

function demoQueryToken(req: Pick<IncomingMessage, 'url'>): string | null {
  if (!req.url) return null;
  try {
    return new URL(req.url, 'http://localhost').searchParams.get('demo');
  } catch {
    return null;
  }
}

function isHttpsRequest(req: Pick<IncomingMessage, 'headers' | 'socket'>): boolean {
  const proto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase();
  if (proto === 'https') return true;
  return Boolean(req.socket && 'encrypted' in req.socket && req.socket.encrypted);
}

/**
 * When DEMO_ACCESS_TOKEN is configured and the request carries a matching `?demo=<token>`
 * query parameter, return a Set-Cookie header value establishing the HttpOnly session cookie.
 * Used only on GET / and GET /api/status boot requests (never on POST /api/* mutation routes).
 */
export function demoCookieHeader(req: Pick<IncomingMessage, 'url' | 'headers' | 'socket'>): string | null {
  const expected = demoAccessToken();
  if (!expected) return null;
  const supplied = demoQueryToken(req);
  if (!supplied || !tokenMatches(supplied, expected)) return null;
  const expiresAtSec = Math.floor(Date.now() / 1000) + DEMO_COOKIE_MAX_AGE;
  return `${DEMO_COOKIE}=${signDemoCookie(expected, expiresAtSec)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${DEMO_COOKIE_MAX_AGE}${isHttpsRequest(req) ? '; Secure' : ''}`;
}

/** True when DEMO_ACCESS_TOKEN is unset, or when the request proves access via HttpOnly cookie or x-demo-token header (never ?demo= query string). */
export function hasDemoAccess(req: Pick<IncomingMessage, 'url' | 'headers'>): boolean {
  const expected = demoAccessToken();
  if (!expected) return true;
  const cookie = parseCookie(req.headers.cookie, DEMO_COOKIE);
  if (cookie && verifyDemoCookie(cookie, expected)) return true;
  const headerTok = typeof req.headers['x-demo-token'] === 'string' ? req.headers['x-demo-token'] : null;
  if (headerTok && tokenMatches(headerTok, expected)) return true;
  return false;
}

type Request = IncomingMessage & { body?: unknown };
type Headers = Record<string, string>;
type ErrorDetails = Record<string, unknown> & { headers?: Headers };
interface HandlerOptions {
  methods?: string[];
  claude?: boolean;
  maxBody?: number;
  before?: (context: { req: Request; headers: Headers }) => void | Promise<void>;
  run: (context: { req: Request; body: Record<string, unknown>; signal: AbortSignal }) =>
    Promise<{ status?: number; body: unknown; headers?: Headers }> | { status?: number; body: unknown; headers?: Headers };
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
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  res.end(payload);
}

/** Read and parse a JSON body, refusing anything larger than maxBytes. */
export async function readJson(req: Pick<Request, 'headers' | 'body'> & (AsyncIterable<string | Uint8Array> & { resume(): unknown } | { body: {} | null }), maxBytes: number): Promise<Record<string, unknown>> {
  // Serverless runtimes may have parsed the body already.
  if (req.body !== undefined) {
    if (req.body === null) throw new HttpError(400, 'invalid_json', 'Request body must be a JSON object.');
    if (typeof req.body === 'string' || Buffer.isBuffer(req.body)) {
      const raw = typeof req.body === 'string' ? req.body : req.body.toString('utf8');
      if (Buffer.byteLength(raw) > maxBytes) throw new HttpError(413, 'payload_too_large', `Request body is larger than ${maxBytes} bytes.`);
      return parse(raw);
    }
    if (typeof req.body !== 'object' || Array.isArray(req.body)) {
      throw new HttpError(400, 'invalid_json', 'Request body must be a JSON object.');
    }
    if (Buffer.byteLength(JSON.stringify(req.body)) > maxBytes) throw new HttpError(413, 'payload_too_large', `Request body is larger than ${maxBytes} bytes.`);
    return req.body as Record<string, unknown>;
  }
  if (!(Symbol.asyncIterator in req)) throw new HttpError(400, 'invalid_json', 'Missing request body.');
  const declared = Number.parseInt(req.headers['content-length'] ?? '', 10);
  if (Number.isFinite(declared) && declared > maxBytes) {
    req.resume();
    throw new HttpError(413, 'payload_too_large', `Request body is larger than ${maxBytes} bytes.`);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) {
      req.resume();
      throw new HttpError(413, 'payload_too_large', `Request body is larger than ${maxBytes} bytes.`);
    }
    chunks.push(buf);
  }
  return parse(Buffer.concat(chunks).toString('utf8'));
}

function parse(raw: string): Record<string, unknown> {
  if (!raw.trim()) throw new HttpError(400, 'invalid_json', 'Request body is empty; expected a JSON object.');
  let value;
  try { value = JSON.parse(raw); } catch { throw new HttpError(400, 'invalid_json', 'Request body is not valid JSON.'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'invalid_json', 'Request body must be a JSON object.');
  return value;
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
 *   run       async ({ body, req }) -> { status?, body, headers? }
 */
export function defineHandler({ methods = ['POST'], claude = false, maxBody = 64 * 1024, before, run }: HandlerOptions) {
  return async function handler(req: Request, res: ServerResponse) {
    const headers: Headers = {};
    const ac = new AbortController();
    const onClose = () => { if (!res.writableEnded) ac.abort(); };
    res.on?.('close', onClose);
    try {
      if (!methods.includes(req.method ?? '')) {
        throw new HttpError(405, 'method_not_allowed', `Use ${methods.join(' or ')}.`, { headers: { allow: methods.join(', ') } });
      }
      if (claude) {
        if (!hasDemoAccess(req)) {
          throw new HttpError(403, 'demo_access_required', 'Live Claude features require a valid demo access link on this deployment. Presets, the model checker, and code generation all run locally without it.');
        }
        const verdict = claudeLimiter().check(clientIp(req));
        headers['x-ratelimit-limit'] = String(verdict.limit);
        headers['x-ratelimit-remaining'] = String(verdict.remaining);
        if (!verdict.ok) {
          const seconds = Math.ceil(verdict.retryAfterMs / 1000);
          throw new HttpError(429, 'rate_limited', `Too many requests. Try again in ${seconds}s.`, { headers: { 'retry-after': String(seconds) }, retryAfter: seconds });
        }
        if (!isLive()) {
          throw new HttpError(503, 'no_api_key', 'ANTHROPIC_API_KEY is not set on the server, so live Claude features are off. Presets, the model checker, the scrubber and code generation all run locally without it.');
        }
      }
      if (before) await before({ req, headers });
      const body = req.method === 'POST' ? await readJson(req, maxBody) : {};
      const out = await run({ body, req, signal: ac.signal });
      if (!res.writableEnded) sendJson(res, out.status ?? 200, out.body, { ...headers, ...(out.headers ?? {}) });
    } catch (err) {
      if (res.writableEnded) return;
      if (res.headersSent) { res.end(); return; }
      // Refused before the body was read: discard whatever the client is still sending.
      if (!req.readableEnded) req.resume?.();
      if (err instanceof HttpError) {
        const { headers: h = {}, ...rest } = err.extra;
        sendJson(res, err.status, { error: err.code, message: err.message, ...rest }, { ...headers, ...h });
      } else if (err instanceof ClaudeError) {
        const h: Headers = 'retryAfter' in err && err.retryAfter ? { 'retry-after': String(err.retryAfter) } : {};
        sendJson(res, err.status, { error: err.code, message: err.message }, { ...headers, ...h });
      } else {
        console.error('[claude-proof] unhandled error:', err);
        sendJson(res, 500, { error: 'internal_error', message: 'Unexpected server error.' }, headers);
      }
    } finally {
      res.off?.('close', onClose);
    }
  };
}

export const requireString = (value: unknown, name: string, { max, min = 1 }: {max?: number, min?: number} = {}) => {
  if (typeof value !== 'string') throw new HttpError(400, 'invalid_request', `"${name}" must be a string.`);
  const trimmed = value.trim();
  if (trimmed.length < min) throw new HttpError(400, 'invalid_request', `"${name}" is ${min > 1 ? `too short (at least ${min} characters)` : 'empty'}.`);
  if (max && trimmed.length > max) throw new HttpError(413, 'payload_too_large', `"${name}" is longer than ${max} characters.`);
  return trimmed;
};
