#!/usr/bin/env node
import http from 'node:http';
import path from 'node:path';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import mcp from '../api/mcp.ts';
import specs from '../api/specs.ts';
import status from '../api/status.ts';
import formalize from '../api/formalize.ts';
import backtranslate from '../api/backtranslate.ts';
import naiveCheck from '../api/naive-check.ts';
import proposeFix from '../api/propose-fix.ts';
import verifyZ3 from '../api/verify-z3.ts';
import { demoCookieHeader, sendJson } from './lib/http.ts';
import { isLive, modelName } from './lib/claude.ts';
import { detectPythonEnv } from './lib/z3-service.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'dist'), SHARED_DIR = path.join(PUBLIC_DIR, 'shared');
const API: Record<string, typeof specs> = {
  '/mcp': mcp, '/api/specs': specs, '/api/status': status, '/api/formalize': formalize,
  '/api/backtranslate': backtranslate, '/api/naive-check': naiveCheck, '/api/propose-fix': proposeFix,
  '/api/verify-z3': verifyZ3,
};
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
};
export const SECURITY_HEADERS = {
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cross-origin-opener-policy': 'same-origin',
};
const sendText = (res: http.ServerResponse, code: number, text: string, extra: Record<string, string> = {}) => {
  res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS, ...extra });
  res.end(text);
};

export function resolveStatic(urlPath: string, { publicDir = PUBLIC_DIR, sharedDir = SHARED_DIR } = {}) {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const isShared = decoded === '/shared' || decoded.startsWith('/shared/');
  const base = isShared ? sharedDir : publicDir;
  let rel = isShared ? decoded.slice('/shared'.length) : decoded;
  if (rel === '' || rel.endsWith('/')) rel += 'index.html';
  const file = path.resolve(base, `.${path.posix.normalize(`/${rel}`)}`);
  const relFromBase = path.relative(base, file);
  if ((file !== base && !file.startsWith(base + path.sep)) || !relFromBase || relFromBase.startsWith('..') || relFromBase.split(path.sep).some((p) => p.startsWith('.'))) return null;
  return MIME[path.extname(file)] ? file : null;
}

async function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, urlPath: string) {
  const file = resolveStatic(urlPath), info = file ? await stat(file).catch(() => null) : null;
  if (!file || !info?.isFile()) return sendText(res, 404, 'Not found');
  const demoCookie = req.method === 'GET' ? demoCookieHeader(req) : null;
  res.writeHead(200, {
    'content-type': MIME[path.extname(file)], 'content-length': info.size, 'cache-control': 'no-cache',
    ...(demoCookie ? { 'set-cookie': demoCookie } : {}), ...SECURITY_HEADERS,
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  createReadStream(file).on('error', () => res.destroy()).pipe(res);
}

export function createServer() {
  void detectPythonEnv();
  return http.createServer((req, res) => {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      return sendText(res, 400, 'Bad request');
    }
    if (url.pathname === '/mcp' || url.pathname.startsWith('/api/')) {
      const handler = API[url.pathname.replace(/\/+$/, '')];
      if (!handler) return sendJson(res, 404, { error: 'not_found', message: `No such endpoint: ${url.pathname}` });
      Promise.resolve(handler(req, res)).catch((err) => {
        console.error('[claude-proof] api handler error:', err);
        if (!res.headersSent) sendJson(res, 500, { error: 'internal_error', message: 'Unexpected server error.' });
        else if (!res.writableEnded) res.end();
      });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, 'Method not allowed', { allow: 'GET, HEAD' });
    serveStatic(req, res, url.pathname).catch((err) => {
      console.error('[claude-proof] static error:', err);
      if (!res.headersSent) sendText(res, 500, 'Server error');
      else res.end();
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    process.loadEnvFile?.(path.join(ROOT, '.env'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
  const port = Number.parseInt(process.env.PORT ?? '', 10) || 3000, host = process.env.HOST || '127.0.0.1';
  const server = createServer();
  server.on('error', (err) => {
    console.error('code' in err && err.code === 'EADDRINUSE' ? `Port ${port} is already in use. Set PORT to another value.` : err);
    process.exit(1);
  });
  server.listen(port, host, () => {
    console.log(`Claude Proof running at http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
    console.log(isLive()
      ? `Live Claude features: ON (model ${modelName()})`
      : 'Live Claude features: OFF (ANTHROPIC_API_KEY is not set). Presets, model checking and code generation work without it.');
  });
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
}
