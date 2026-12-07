#!/usr/bin/env node
// Claude Proof — local server.
//
//   npm start            http://127.0.0.1:3000
//   PORT=8080 HOST=0.0.0.0 npm start
//
// Serves the compiled front end and shared engine modules from dist/, along
// with the same /api/* handlers that are deployed
// as serverless functions. The Anthropic key is read from the environment here
// and never leaves the server.

import http from 'node:http';
import path from 'node:path';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import specs from '../api/specs.ts';
import status from '../api/status.ts';
import formalize from '../api/formalize.ts';
import backtranslate from '../api/backtranslate.ts';
import naiveCheck from '../api/naive-check.ts';
import proposeFix from '../api/propose-fix.ts';
import { demoCookieHeader, sendJson } from './lib/http.ts';
import { isLive, modelName } from './lib/claude.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'dist');
const SHARED_DIR = path.join(PUBLIC_DIR, 'shared');

const API: Record<string, typeof specs> = {
  '/api/specs': specs,
  '/api/status': status,
  '/api/formalize': formalize,
  '/api/backtranslate': backtranslate,
  '/api/naive-check': naiveCheck,
  '/api/propose-fix': proposeFix,
};

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

export const SECURITY_HEADERS = {
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
};

/** Map a URL path onto a file inside one of the two served roots, or null. */
export function resolveStatic(urlPath: string, { publicDir = PUBLIC_DIR, sharedDir = SHARED_DIR } = {}) {
  let decoded;
  try { decoded = decodeURIComponent(urlPath); } catch { return null; }
  if (decoded.includes('\0')) return null;
  let base = publicDir;
  let rel = decoded;
  if (decoded === '/shared' || decoded.startsWith('/shared/')) {
    base = sharedDir;
    rel = decoded.slice('/shared'.length);
  }
  if (rel === '' || rel.endsWith('/')) rel += 'index.html';
  const file = path.resolve(base, `.${path.posix.normalize(`/${rel}`)}`);
  if (file !== base && !file.startsWith(base + path.sep)) return null;
  // No dotfiles inside the served root, and only known file types.
  const relFromBase = path.relative(base, file);
  if (!relFromBase || relFromBase.startsWith('..') || relFromBase.split(path.sep).some((part) => part.startsWith('.'))) return null;
  if (!MIME[path.extname(file)]) return null;
  return file;
}

async function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, urlPath: string) {
  const file = resolveStatic(urlPath);
  const notFound = () => {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
    res.end('Not found');
  };
  if (!file) return notFound();
  let info;
  try { info = await stat(file); } catch { return notFound(); }
  if (!info.isFile()) return notFound();
  const demoCookie = req.method === 'GET' ? demoCookieHeader(req) : null;
  res.writeHead(200, {
    'content-type': MIME[path.extname(file)],
    'content-length': info.size,
    'cache-control': 'no-cache',
    ...(demoCookie ? { 'set-cookie': demoCookie } : {}),
    ...SECURITY_HEADERS,
  });
  if (req.method === 'HEAD') { res.end(); return undefined; }
  createReadStream(file).on('error', () => res.destroy()).pipe(res);
  return undefined;
}

export function createServer() {
  return http.createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
      res.end('Bad request');
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      const handler = API[url.pathname.replace(/\/+$/, '')];
      if (!handler) { sendJson(res, 404, { error: 'not_found', message: `No such endpoint: ${url.pathname}` }); return; }
      Promise.resolve(handler(req, res)).catch((err) => {
        console.error('[claude-proof] api handler error:', err);
        if (!res.headersSent) sendJson(res, 500, { error: 'internal_error', message: 'Unexpected server error.' });
        else if (!res.writableEnded) res.end();
      });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
      res.end('Method not allowed');
      return;
    }
    serveStatic(req, res, url.pathname).catch((err) => {
      console.error('[claude-proof] static error:', err);
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
      res.end('Server error');
    });
  });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  try { process.loadEnvFile?.(path.join(ROOT, '.env')); } catch (err) { if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err; }
  const port = Number.parseInt(process.env.PORT ?? '', 10) || 3000;
  const host = process.env.HOST || '127.0.0.1';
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
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
}
