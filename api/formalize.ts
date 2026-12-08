import { defineHandler, requireString } from '../server/lib/http.ts';
import { callClaude, ClaudeError } from '../server/lib/claude.ts';
import { formalizePipeline, MAX_SPEC_CHARS } from '../server/lib/formalize.ts';

const KEEPALIVE_MS = 15_000;

export default defineHandler({
  claude: true,
  maxBody: 32 * 1024,
  run: async ({ req, res, body, headers, signal }) => {
    const spec = requireString(body.spec, 'spec', { min: 20, max: MAX_SPEC_CHARS });
    const includeDiagram = body.includeDiagram !== false;
    const roundTrip = typeof body.roundTrip === 'boolean' ? body.roundTrip : undefined;
    const wantsSse = /\btext\/event-stream\b/i.test(String(req.headers.accept ?? ''));

    if (!wantsSse) {
      const out = await formalizePipeline({ spec, callModel: callClaude, includeDiagram, roundTrip, signal });
      return { status: out.ok ? 200 : 422, body: out };
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'x-content-type-options': 'nosniff',
      ...headers,
    });
    res.flushHeaders?.();

    const sendEvent = (event: string, data: unknown) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const keepalive = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) res.write(': keepalive\n\n');
    }, KEEPALIVE_MS);
    keepalive.unref?.();
    const stopKeepalive = () => clearInterval(keepalive);
    res.on?.('close', stopKeepalive);
    res.on?.('finish', stopKeepalive);

    try {
      await formalizePipeline({
        spec, callModel: callClaude, includeDiagram, roundTrip, signal,
        onProgress: (ev) => sendEvent(ev.type, ev),
      });
    } catch (err) {
      if (!signal.aborted && !res.writableEnded && !res.destroyed) {
        const error = err instanceof ClaudeError ? err.code : 'internal_error';
        const message = err instanceof ClaudeError ? err.message : 'Unexpected server error.';
        sendEvent('error', { ok: false, error, message });
      }
    } finally {
      stopKeepalive();
      res.off?.('close', stopKeepalive);
      res.off?.('finish', stopKeepalive);
      if (!res.writableEnded) res.end();
    }
    return undefined;
  },
});
