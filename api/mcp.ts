import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleRpc, SUPPORTED_PROTOCOL_VERSIONS } from '../scripts/mcp-server.ts';
import { mcpLimiter } from '../server/lib/ratelimit.ts';
import { enforceRateLimit, HttpError, readBody, sendJson } from '../server/lib/http.ts';

export default async function mcp(req: IncomingMessage, res: ServerResponse) {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version');
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
  const empty = (status: number) => { res.writeHead(status); res.end(); };
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== 'https://claude.ai' && !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(origin)) return empty(403);
  const version = req.headers['mcp-protocol-version'];
  if (version !== undefined && !(SUPPORTED_PROTOCOL_VERSIONS as readonly unknown[]).includes(version)) return empty(400);
  if (req.method === 'OPTIONS' || req.method === 'DELETE') return empty(204);
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    return empty(405);
  }
  const headers: Record<string, string> = {};
  try {
    enforceRateLimit(mcpLimiter, req, headers);
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    req.resume?.();
    return sendJson(res, err.status, { error: err.code, message: err.message }, { ...headers, ...err.extra.headers });
  }
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
  let body: unknown;
  try {
    body = await readBody(req, 512 * 1024, JSON.parse);
  } catch (err) {
    return sendJson(res, err instanceof HttpError ? err.status : 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: err instanceof HttpError ? err.message : 'Parse error' } });
  }
  const batch = Array.isArray(body) && body.length > 0;
  if (Array.isArray(body) && body.length > 32) return sendJson(res, 413, { error: 'Batch exceeds 32 messages.' });
  const replies = [];
  for (const message of batch ? body as unknown[] : [body]) {
    const reply = await handleRpc(message, { remote: true });
    if (reply) replies.push(reply);
  }
  if (!replies.length) return empty(202);
  sendJson(res, 200, batch ? replies : replies[0]);
}
