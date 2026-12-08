import { issueSession, hasSession, closeSession } from '../scripts/mcp-sessions.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleRpc, SUPPORTED_PROTOCOL_VERSIONS } from '../scripts/mcp-server.ts';
import { clientIp, mcpLimiter } from '../server/lib/ratelimit.ts';
import { enforceRateLimit, enforceZ3Access, hasDemoAccess, HttpError, readBody, sendJson } from '../server/lib/http.ts';

export default async function mcp(req: IncomingMessage, res: ServerResponse) {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept, X-Demo-Token, Mcp-Session-Id, Mcp-Protocol-Version');
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
  const empty = (status: number) => { res.writeHead(status); res.end(); };
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== 'https://claude.ai' && !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(origin)) return empty(403);
  const version = req.headers['mcp-protocol-version'];
  if (version !== undefined && !(SUPPORTED_PROTOCOL_VERSIONS as readonly unknown[]).includes(version)) return empty(400);
  if (req.method === 'DELETE' && typeof req.headers['mcp-session-id'] === 'string') closeSession(req.headers['mcp-session-id']);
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
  if (Array.isArray(body) && body.length > 8) return sendJson(res, 413, { error: 'Batch exceeds 8 messages.' });
  const messages = batch ? body as unknown[] : [body];
  if (messages.length > 1) {
    try { enforceRateLimit(mcpLimiter, req, headers, 'requests', messages.length - 1); }
    catch (err) {
      if (!(err instanceof HttpError)) throw err;
      return sendJson(res, err.status, { error: err.code, message: err.message }, { ...headers, ...err.extra.headers });
    }
  }
  if (messages.filter(msg => (msg as { method?: string } | null)?.method === 'initialize').length > 1) {
    return sendJson(res, 200, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Only one initialize request is allowed per batch.' } });
  }
  let scenarios = 0;
  for (const raw of messages) {
    const msg = raw as { method?: string; params?: { name?: string; arguments?: { scenarios?: unknown } } } | null;
    const list = msg?.params?.arguments?.scenarios;
    if (msg?.method === 'tools/call' && msg.params?.name === 'verify_ir' && Array.isArray(list)) scenarios += list.length;
  }
  if (scenarios > 24) return sendJson(res, 413, { error: 'Batch exceeds 24 scenarios.' });
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  req.once('aborted', () => controller.abort());
  req.once('close', () => { if (!req.complete) controller.abort(); });
  let session = req.headers['mcp-session-id'];
  if (session !== undefined && (typeof session !== 'string' || !hasSession(session))) return empty(404);
  const replies = [];
  for (const message of messages) {
    if (res.destroyed || controller.signal.aborted) return;
    const init = (message as { method?: string } | null)?.method === 'initialize';
    const reply = await handleRpc(message, {
      remote: true, namespace: session ? 'session:' + session : 'ip:' + clientIp(req), signal: controller.signal,
      demoAccess: hasDemoAccess(req), chargeZ3: () => enforceZ3Access(req, headers),
    });
    if (init && reply?.result) {
      try { session = issueSession(clientIp(req)); }
      catch (error) { return sendJson(res, 503, { error: String(error) }); }
      res.setHeader('Mcp-Session-Id', session);
    }
    if (reply) replies.push(reply);
  }
  if (res.destroyed || controller.signal.aborted) return;
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
  if (!replies.length) return empty(202);
  sendJson(res, 200, batch ? replies : replies[0]);
}
