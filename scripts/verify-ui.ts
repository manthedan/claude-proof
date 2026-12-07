#!/usr/bin/env node
// Claude Proof — deterministic headless UI verification & seeded property-based fuzzer.
//
// Zero runtime dependencies: boots server/server.ts ephemerally on a free local
// port and drives local headless Chromium over Chrome DevTools Protocol (CDP)
// using Node's built-in WebSocket client.
//
// Usage:
//   npm run verify:ui
//   node scripts/verify-ui.ts --steps 40 --seed 1337
//   node scripts/verify-ui.ts --shots        (also writes PNGs to evals/.out/ui-verify/shots/)
//   CHROMIUM_PATH=/path/to/chrome node scripts/verify-ui.ts

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createServer } from '../server/server.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_OUT = path.join(ROOT, 'evals', '.out', 'ui-verify', 'report.json');
const VIEWPORT = { width: 1440, height: 900 };
const SHOTS_DIR = path.join(ROOT, 'evals', '.out', 'ui-verify', 'shots');

// ---------------------------------------------------------------------------
// CLI args & deterministic PRNG (Mulberry32)
// ---------------------------------------------------------------------------

function parseArgs(argv: string[]) {
  let steps = 40;
  let seed = 1337;
  let out = DEFAULT_OUT;
  let strict = false;
  let shots: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--steps' && argv[i + 1]) steps = Math.max(1, Number.parseInt(argv[++i], 10) || 40);
    else if (arg.startsWith('--steps=')) steps = Math.max(1, Number.parseInt(arg.slice(8), 10) || 40);
    else if (arg === '--seed' && argv[i + 1]) seed = Number.parseInt(argv[++i], 10) || 1337;
    else if (arg.startsWith('--seed=')) seed = Number.parseInt(arg.slice(7), 10) || 1337;
    else if (arg === '--out' && argv[i + 1]) out = path.resolve(argv[++i]);
    else if (arg.startsWith('--out=')) out = path.resolve(arg.slice(6));
    else if (arg === '--strict') strict = true;
    else if (arg === '--shots') shots = SHOTS_DIR;
  }
  return { steps, seed, out, strict, shots };
}

function createRng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Headless Chromium discovery
// ---------------------------------------------------------------------------

function isExecutableFile(p: string) {
  try {
    const st = statSync(p);
    return st.isFile() && (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function findPlaywrightBinaries() {
  const roots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(homedir(), '.cache', 'ms-playwright'),
    path.join(homedir(), 'Library', 'Caches', 'ms-playwright'),
    '/root/.cache/ms-playwright',
  ].filter((p): p is string => Boolean(p));
  const found = [];
  for (const dir of roots) {
    if (!existsSync(dir)) continue;
    let entries;
    try { entries = readdirSync(dir); } catch { continue; }
    // Prefer chromium_headless_shell (faster, lighter) over full chromium, newest revision first.
    const sorted = entries
      .filter((e) => e.startsWith('chromium-') || e.startsWith('chromium_headless_shell-'))
      .sort((a, b) => {
        const aShell = a.startsWith('chromium_headless_shell-') ? 0 : 1;
        const bShell = b.startsWith('chromium_headless_shell-') ? 0 : 1;
        if (aShell !== bShell) return aShell - bShell;
        return b.localeCompare(a, undefined, { numeric: true });
      });
    for (const entry of sorted) {
      const base = path.join(dir, entry);
      const candidates = [
        path.join(base, 'chrome-linux64', 'chrome'),
        path.join(base, 'chrome-linux', 'chrome'),
        path.join(base, 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
        path.join(base, 'chrome-linux', 'headless_shell'),
        path.join(base, 'chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
        path.join(base, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
      ];
      for (const c of candidates) {
        if (isExecutableFile(c)) found.push(c);
      }
    }
  }
  return found;
}

export function findChromium() {
  for (const envKey of ['CHROMIUM_PATH', 'CHROME_PATH']) {
    const p = process.env[envKey];
    if (p && isExecutableFile(p)) return p;
  }
  const pw = findPlaywrightBinaries();
  if (pw.length) return pw[0];

  const pathDirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const names = ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable'];
  for (const name of names) {
    for (const dir of pathDirs) {
      const full = path.join(dir, name);
      if (isExecutableFile(full)) return full;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Minimal CDP client over native WebSocket
// ---------------------------------------------------------------------------

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const CDP_CONNECT_TIMEOUT_MS = 15_000;
const CDP_CALL_TIMEOUT_MS = 15_000;
const PAGE_LOAD_TIMEOUT_MS = 15_000;

async function launchBrowser(executablePath: string) {
  // Keep socket path short on Linux (POSIX sun_path limit is 108 bytes).
  const shortTmp = process.platform !== 'win32' && tmpdir().length > 40 && existsSync('/tmp') ? '/tmp' : tmpdir();
  const userDataDir = mkdtempSync(path.join(shortTmp, 'cp-ui-'));
  const isShell = path.basename(executablePath).includes('headless');
  const args = [
    isShell ? '--headless' : '--headless=new',
    '--remote-debugging-port=0',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--disable-extensions',
    '--disable-background-networking',
    '--no-first-run',
    '--no-default-browser-check',
    `--window-size=${VIEWPORT.width},${VIEWPORT.height}`,
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ];
  const env = shortTmp === '/tmp' ? { ...process.env, TMPDIR: '/tmp' } : process.env;
  const proc = spawn(executablePath, args, { stdio: ['ignore', 'ignore', 'pipe'], env });

  let debugPort: number | null = null;
  let stderrBuf = '';
  const portReady = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Chromium did not open a DevTools port within 15s.\n${stderrBuf.slice(-500)}`)), 15000);
    proc.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
      const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderrBuf);
      if (m && !debugPort) {
        debugPort = Number.parseInt(m[1], 10);
        clearTimeout(timer);
        resolve(debugPort);
      }
    });
    proc.once('exit', (code, signal) => {
      clearTimeout(timer);
      if (!debugPort) reject(new Error(`Chromium exited early (code=${code}, signal=${signal}).\n${stderrBuf.slice(-500)}`));
    });
  });

  const port = await portReady;
  let pageTarget = null;
  for (let i = 0; i < 30; i++) {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) });
    const list: { type: string; webSocketDebuggerUrl: string }[] = await res.json();
    pageTarget = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (pageTarget) break;
    await sleep(50);
  }
  if (!pageTarget) throw new Error('Chromium started, but no page target was found.');

  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      try { ws.close(); } catch { /* ignore */ }
      reject(new Error(`CDP WebSocket did not open within ${CDP_CONNECT_TIMEOUT_MS}ms`));
    }, CDP_CONNECT_TIMEOUT_MS);
    const finish = (err?: Error) => {
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };
    ws.addEventListener('open', () => finish(), { once: true });
    ws.addEventListener('error', (e) => finish(new Error(`CDP WebSocket error: ${('message' in e ? e.message : null) ?? 'connection failed'}`)), { once: true });
    ws.addEventListener('close', () => finish(new Error('CDP WebSocket closed before opening')), { once: true });
  });

  let nextId = 1;
  let closedError: Error | null = null;
  const pending = new Map<number, { method: string; timer: ReturnType<typeof setTimeout>; resolve(result: unknown): void; reject(error: Error): void }>();
  const listeners = new Map<string, Set<(params: unknown) => void>>();
  const disconnectHandlers = new Set<(error: Error) => void>();

  const failAllPending = (err: Error) => {
    if (closedError) return;
    closedError = err;
    for (const [id, p] of pending.entries()) {
      clearTimeout(p.timer);
      pending.delete(id);
      p.reject(err);
    }
    for (const fn of [...disconnectHandlers]) {
      disconnectHandlers.delete(fn);
      fn(err);
    }
  };

  ws.addEventListener('close', (ev) => {
    failAllPending(new Error(`CDP WebSocket closed (code=${ev.code}${ev.reason ? `, reason=${ev.reason}` : ''})`));
  });
  ws.addEventListener('error', (e) => {
    failAllPending(new Error(`CDP WebSocket error: ${('message' in e ? e.message : null) ?? 'connection failed'}`));
  });
  proc.once('exit', (code, signal) => {
    failAllPending(new Error(`Chromium exited unexpectedly (code=${code}, signal=${signal})`));
  });

  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id) {
      const p = pending.get(msg.id);
      if (!p) return;
      clearTimeout(p.timer);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(`CDP ${p.method}: ${msg.error.message}`));
      else p.resolve(msg.result);
    } else if (msg.method) {
      const fns = listeners.get(msg.method);
      if (fns) for (const fn of [...fns]) fn(msg.params);
    }
  });

  const send = <T = unknown>(method: string, params = {}, timeoutMs = CDP_CALL_TIMEOUT_MS) => new Promise<T>((resolve, reject) => {
    if (closedError) { reject(closedError); return; }
    if (ws.readyState !== WebSocket.OPEN) { reject(new Error(`CDP ${method}: WebSocket is not open (state=${ws.readyState})`)); return; }
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    pending.set(id, { resolve: result => resolve(result as T), reject, method, timer });
    try {
      ws.send(JSON.stringify({ id, method, params }));
    } catch (err) {
      clearTimeout(timer);
      pending.delete(id);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });

  interface Events {
    'Page.loadEventFired': { timestamp: number };
    'Runtime.consoleAPICalled': { type: string; args: { value?: unknown; description?: string; type: string }[] };
    'Log.entryAdded': { entry: { level: string; text: string } };
    'Runtime.exceptionThrown': { exceptionDetails: { text: string; exception?: { description?: string } } };
    'Network.requestWillBeSent': { requestId: string; request: { url: string } };
    'Network.responseReceived': { requestId: string; response: { url: string; status: number } };
    'Network.loadingFailed': { requestId: string; canceled?: boolean; errorText: string };
  }
  const on = <K extends keyof Events>(method: K, fn: (event: Events[K]) => void) => {
    if (!listeners.has(method)) listeners.set(method, new Set());
    const wrapped = (params: unknown) => fn(params as Events[K]);
    listeners.get(method)!.add(wrapped);
    return () => { listeners.get(method)?.delete(wrapped); };
  };

  const waitForEvent = <K extends keyof Events>(method: K, timeoutMs = PAGE_LOAD_TIMEOUT_MS) => new Promise<Events[K]>((resolve, reject) => {
    if (closedError) { reject(closedError); return; }
    const cleanup = () => {
      clearTimeout(timer);
      off();
      disconnectHandlers.delete(onDisconnect);
    };
    const onDisconnect = (err: Error) => {
      cleanup();
      reject(err);
    };
    const off = on(method, (ev) => {
      cleanup();
      resolve(ev);
    });
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`CDP event ${method} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    disconnectHandlers.add(onDisconnect);
  });

  const evaluate = async <T = unknown>(expression: string) => {
    const res = await send<{ exceptionDetails?: { text?: string; exception?: { description: string } }; result: { value: T } }>('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      const text = res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'evaluation failed';
      throw new Error(`Page eval error: ${text}`);
    }
    return res.result.value;
  };

  const close = async () => {
    failAllPending(new Error('CDP browser closed'));
    try { ws.close(); } catch { /* ignore */ }
    if (!proc.killed) {
      proc.kill('SIGTERM');
      await Promise.race([
        new Promise((resolve) => proc.once('exit', resolve)),
        sleep(2000).then(() => { if (!proc.killed) proc.kill('SIGKILL'); }),
      ]);
    }
    try { rmSync(userDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  };

  return { send, on, waitForEvent, evaluate, close };
}

// ---------------------------------------------------------------------------
// Universal UI invariant checker (executed in-page after every action)
// ---------------------------------------------------------------------------

const INVARIANT_CHECK_EXPR = `(() => {
  const issues = [];
  const doc = document.documentElement;
  const body = document.body;
  const wide = window.innerWidth > 900;
  const shown = (el) => Boolean(el && el.getClientRects().length);

  // 1. Never a horizontal scrollbar, at either size.
  if (doc.scrollWidth > window.innerWidth + 1 || body.scrollWidth > window.innerWidth + 1) {
    issues.push(\`horizontal overflow: doc=\${doc.scrollWidth}, body=\${body.scrollWidth}, innerWidth=\${window.innerWidth}\`);
  }

  // 2. The quiet top bar: spec switcher, three tabs, overflow menu, one Hand off button.
  for (const id of ['specBtn', 'nav-spec', 'nav-diagram', 'nav-audit', 'moreBtn', 'btnHandoff']) {
    if (!shown(document.getElementById(id))) issues.push('top bar is missing #' + id);
  }
  if (document.querySelectorAll('#tabs [role="tab"]').length !== 3) issues.push('top bar does not have exactly 3 page tabs');

  // 3. Exactly one page is on screen, and the tab strip agrees with it.
  const pages = ['spec', 'diagram', 'audit', 'handoff'].filter((p) => !document.getElementById('page-' + p)?.hidden);
  const page = pages[0] ?? null;
  if (pages.length !== 1) issues.push('expected exactly one visible page, got [' + pages.join(', ') + ']');
  if (body.dataset.page !== page) issues.push(\`body[data-page]=\${body.dataset.page} disagrees with visible page \${page}\`);
  const onTabs = [...document.querySelectorAll('#tabs .tab.on')].map((t) => t.id);
  if (page === 'handoff' ? onTabs.length !== 0 : onTabs.join() !== 'nav-' + page) issues.push(\`tab strip [\${onTabs}] disagrees with page \${page}\`);
  if (page !== 'handoff' && document.getElementById('page-handoff').childElementCount) issues.push('handoff page kept content while closed');

  // 4. A scrim exists only while a sheet is open, and the handoff never uses one.
  const scrims = document.querySelectorAll('.scrim').length;
  const overlayOpen = Boolean(document.querySelector('#overlay [role="dialog"]'));
  if (scrims !== (overlayOpen ? 1 : 0)) issues.push(\`\${scrims} .scrim node(s) with overlayOpen=\${overlayOpen}\`);
  if (page === 'handoff' && scrims) issues.push('handoff page rendered behind a scrim');

  // 5. Plain copy: nothing on screen narrates the machinery or the environment.
  // The exported files are quoted verbatim, so their text is not the page's own voice.
  const voice = body.cloneNode(true);
  voice.querySelector('#viewer')?.remove();
  const leak = /ANTHROPIC_API_KEY|API key|runs? in (your|the) browser|fresh Claude context|Local solver|exact rational|model checker/i.exec(voice.textContent);
  if (leak) issues.push('context-leakage copy on screen: "' + leak[0] + '"');

  // 6. The Spec page: one document, one selected guarantee, and the evidence for exactly that one.
  if (page === 'spec') {
    if (!document.querySelector('#doc h1')) issues.push('spec document has no title');
    if (!document.getElementById('verdict')) issues.push('spec document has no verdict lead');
    const rows = [...document.querySelectorAll('#doc .g[data-inv]')];
    const sel = rows.filter((g) => g.classList.contains('sel'));
    if (rows.length && sel.length !== 1) issues.push(\`\${sel.length} selected guarantees out of \${rows.length}\`);
    for (const g of rows) {
      const mark = g.querySelector('.mark')?.textContent ?? '';
      const want = { bad: '✕', warn: '?', part: '✓', ok: '✓' };
      const cls = Object.keys(want).find((c) => g.classList.contains(c));
      if (!cls || mark !== want[cls]) issues.push(\`guarantee \${g.dataset.inv} has mark "\${mark}" for class \${cls}\`);
      if (cls === 'part' && !/to \\d+ steps?/.test(g.textContent)) issues.push(\`bounded guarantee \${g.dataset.inv} does not say how deep it was checked\`);
    }
    const ev = document.getElementById('evidence');
    const title = document.getElementById('evTitle');
    if (sel.length === 1 && wide) {
      if (!shown(title)) issues.push('evidence column is empty while a guarantee is selected');
      else if (!sel[0].querySelector('.txt')?.textContent.includes(title.textContent.trim().slice(0, 24)) && !title.textContent) issues.push('evidence heading is blank');
      const st = document.getElementById('evStatus');
      if (st && st.dataset.status !== sel[0].dataset.status) issues.push(\`evidence status \${st.dataset.status} disagrees with selected guarantee \${sel[0].dataset.status}\`);
    }
    if (!wide) {
      const open = ev.classList.contains('open');
      if (shown(ev) !== open) issues.push('evidence sheet visibility disagrees with its open state');
      if (open && ev.getBoundingClientRect().bottom > window.innerHeight + 1) issues.push('evidence sheet runs below the viewport');
      const q = document.getElementById('question');
      if (q && !document.getElementById('doc').contains(q)) issues.push('open question left the document on a narrow screen');
    }
    const now = document.querySelectorAll('#story .st.now').length;
    if (document.getElementById('story') && now !== 1) issues.push(now + ' current steps in the trace story');
    for (const el of document.querySelectorAll('#doc .clauses li, #doc .g .txt')) {
      const clone = el.cloneNode(true);
      clone.querySelectorAll('.steppers').forEach((s) => s.remove());
      const dup = /\\b\\d+\\s+([A-Za-z]{2,})\\s+\\1\\b/i.exec(clone.textContent ?? '');
      if (dup) issues.push(\`doubled parameter unit word in rendered clause: "\${dup[0]}"\`);
    }
  }

  // 7. The Diagram page: a valid SVG (non-zero box, no NaN/Infinity attributes, no clipped labels at full width).
  let svgClass = null;
  if (page === 'diagram') {
    const svg = document.querySelector('#stage .graph-scroll svg.graph');
    if (!svg) {
      if (!document.querySelector('#stage')?.textContent.trim()) issues.push('diagram page is empty');
    } else {
      svgClass = svg.getAttribute('class');
      const rect = svg.getBoundingClientRect();
      if (!(rect.width > 0 && rect.height > 0)) issues.push(\`svg.graph has zero bounding box (\${rect.width}x\${rect.height})\`);
      const BAD_ATTR = /(?:^|[^A-Za-z])(?:NaN|Infinity|undefined)(?:$|[^A-Za-z])/;
      for (const el of [svg, ...svg.querySelectorAll('*')]) {
        for (const attr of el.attributes) {
          if (BAD_ATTR.test(attr.value)) issues.push(\`invalid SVG attr \${el.tagName}.\${attr.name}="\${attr.value.slice(0, 80)}"\`);
        }
        if (issues.length > 10) break;
      }
      if (window.innerWidth >= 1440) {
        const cut = [...svg.querySelectorAll('.node text, .ent text')].filter((t) => /…|\\.\\.\\.$/.test(t.textContent ?? ''));
        if (cut.length) issues.push(\`\${cut.length} truncated SVG node label(s), e.g. "\${cut[0].textContent}"\`);
      }
      if (svg.classList.contains('map')) {
        for (const row of svg.querySelectorAll('g.ent .ent-row')) {
          const isTall = row.classList.contains('tall');
          const entW = row.querySelector('text.ent-w');
          const wasSpan = row.querySelector('tspan.was');
          const toSpan = row.querySelector('tspan.to');
          const raw = [...row.querySelectorAll('text.ent-v')].map((t) => t.textContent ?? '').join(' ').trim();
          if (entW && !toSpan) issues.push(\`orphaned before-value "\${entW.textContent}" without arrow in System map row\`);
          if (toSpan) {
            const beforeText = (isTall ? entW?.textContent : wasSpan?.textContent)?.trim() ?? '';
            if (!beforeText) issues.push(\`arrow missing before-value in System map row ("\${raw}")\`);
            const afterPart = (toSpan.parentElement?.textContent?.trim() ?? '').split('→').slice(1).join('→').trim();
            if (!afterPart) issues.push(\`arrow missing after-value in System map row ("\${raw}")\`);
          } else if (raw.includes('→')) issues.push(\`raw arrow outside transition markup in System map row ("\${raw}")\`);
        }
      }
    }
  }

  // 8. The Audit page always shows the read-back table, provenance, and an honest read-back state.
  if (page === 'audit') {
    if (!document.querySelector('#auditTable tbody tr')) issues.push('audit table has no rows');
    if (!document.getElementById('provenance')) issues.push('audit page has no provenance');
    if (!document.getElementById('backState')?.dataset.state) issues.push('audit read-back has no state');
    if (!document.getElementById('scopeNone') && !document.getElementById('scopeList')) issues.push('audit page does not state what is out of scope');
    for (const cell of document.querySelectorAll('#auditTable tbody td:first-child')) {
      const dup = /\\b\\d+\\s+([A-Za-z]{2,})\\s+\\1\\b/i.exec(cell.textContent ?? '');
      if (dup) issues.push(\`doubled parameter unit word in audit clause: "\${dup[0]}"\`);
    }
  }

  // 9. The Handoff page always shows file tabs and a viewer (or Run & MCP).
  if (page === 'handoff') {
    if (document.querySelectorAll('#fileTabs .tab').length < 5) issues.push('handoff page has fewer than 5 file tabs');
    if (!document.getElementById('viewer') && !document.getElementById('mcpSetup')) issues.push('handoff page has no viewer');
    if (!document.getElementById('handoffReady') && !document.getElementById('handoffIssues')) issues.push('handoff page does not state readiness');
  }

  return { ok: issues.length === 0, issues, page, svgClass, overlayOpen, viewport: { w: window.innerWidth, h: window.innerHeight, docW: doc.scrollWidth } };
})()`;

const SETTLE_EXPR = `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`;

/** In-page helpers shared by the smoke pass and the fuzzer. Installed once after boot. */
const HELPERS_EXPR = `(() => {
  const q = (s) => document.querySelector(s);
  const qa = (s) => [...document.querySelectorAll(s)];
  window.__v = {
    q, qa,
    specs() { if (!q('#specMenu')) q('#specBtn').click(); const ids = qa('#specMenu [data-spec]').map((b) => b.dataset.spec); q('#specBtn').click(); return ids; },
    load(id) { if (!q('#specMenu')) q('#specBtn').click(); const b = qa('#specMenu [data-spec]').find((x) => x.dataset.spec === id); if (!b) return false; b.click(); return true; },
    go(page) { q('#nav-' + page).click(); },
    menu(id) { if (!q('#moreMenu')) q('#moreBtn').click(); const b = q('#' + id); if (!b || b.disabled) { q('#moreBtn').click(); return false; } b.click(); return true; },
    center(el) { el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; },
    keep() { window.__vScrim = q('#overlay > .scrim'); window.__vDialog = q('#overlay [role="dialog"]'); return Boolean(window.__vScrim && window.__vDialog); },
    kept() { return q('#overlay > .scrim') === window.__vScrim && q('#overlay [role="dialog"]') === window.__vDialog; },
    key(el, key) { el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); },
  };
  return true;
})()`;

const DESKTOP = { width: 1440, height: 900, mobile: false };
const PHONE = { width: 390, height: 844, mobile: true };

// ---------------------------------------------------------------------------
// Smoke + Fuzzer runner
// ---------------------------------------------------------------------------

async function runVerification({ steps, seed, out, strict, shots }: ReturnType<typeof parseArgs>) {
  const started = Date.now();
  const chromium = findChromium();
  if (!chromium) {
    const msg = strict
      ? 'No headless Chromium binary found (checked CHROMIUM_PATH, CHROME_PATH, Playwright browser caches, and PATH). Failing because --strict is set.'
      : 'No headless Chromium binary found (checked CHROMIUM_PATH, CHROME_PATH, Playwright browser caches, and PATH). Skipping browser UI verification cleanly.';
    if (strict) console.error(msg);
    else console.log(msg);
    const skippedReport = { ok: !strict, skipped: true as const, strict, reason: msg, generatedAt: new Date().toISOString(), seed, steps };
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, JSON.stringify(skippedReport, null, 2));
    return skippedReport;
  }

  // Boot the real app server on an ephemeral port using live data/specs/*.json.
  // Keep ANTHROPIC_API_KEY unset so verify:ui is 100% deterministic and never makes paid API calls.
  const prevApiKey = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;

  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(undefined));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  let browser = null;

  try {
    browser = await launchBrowser(chromium);
    const { send, on, waitForEvent, evaluate } = browser;

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const failedRequests: string[] = [];
    const reqUrls = new Map<string, string>();

    on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error') {
        const text = (p.args ?? []).map((a) => a.value ?? a.description ?? a.type).join(' ');
        consoleErrors.push(text || 'console.error');
      }
    });
    on('Log.entryAdded', (p) => {
      if (p.entry?.level === 'error') consoleErrors.push(p.entry.text ?? 'log error');
    });
    on('Runtime.exceptionThrown', (p) => {
      pageErrors.push(p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? 'uncaught exception');
    });
    on('Network.requestWillBeSent', (p) => {
      reqUrls.set(p.requestId, p.request?.url ?? '');
    });
    on('Network.responseReceived', (p) => {
      const url = p.response?.url ?? reqUrls.get(p.requestId) ?? '';
      if (url.startsWith(baseUrl) && p.response.status >= 400) failedRequests.push(`${p.response.status} ${url}`);
    });
    on('Network.loadingFailed', (p) => {
      const url = reqUrls.get(p.requestId) ?? '';
      if (url.startsWith(baseUrl) && !p.canceled) failedRequests.push(`${p.errorText || 'failed'} ${url}`);
    });

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Log.enable');
    await send('Network.enable');

    let viewport = DESKTOP;
    const setViewport = async (v: typeof DESKTOP) => {
      viewport = v;
      await send('Emulation.setDeviceMetricsOverride', { width: v.width, height: v.height, deviceScaleFactor: 1, mobile: v.mobile });
      await evaluate(SETTLE_EXPR);
    };
    await send('Emulation.setDeviceMetricsOverride', { width: DESKTOP.width, height: DESKTOP.height, deviceScaleFactor: 1, mobile: false });

    const loaded = waitForEvent('Page.loadEventFired', PAGE_LOAD_TIMEOUT_MS);
    await send('Page.navigate', { url: baseUrl });
    await loaded;

    // Wait for the async /api/specs + /api/status boot and the first document render.
    let booted = false;
    for (let i = 0; i < 100; i++) {
      const ready = await evaluate<boolean>(`Boolean(document.querySelector('#main[data-ready="true"]') && document.querySelector('#doc h1') && document.getElementById('specBtn'))`);
      if (ready) { booted = true; break; }
      await sleep(50);
    }
    if (!booted) throw new Error('Workspace did not finish booting within 5s after Page.loadEventFired');
    await evaluate(HELPERS_EXPR);
    await evaluate(SETTLE_EXPR);

    const invariantViolations: { context: string; issues: string[] }[] = [];
    let checksRun = 0;

    const assertInvariants = async (context: string) => {
      await evaluate(SETTLE_EXPR);
      checksRun++;
      const res = await evaluate<{ issues: string[]; page: string | null }>(INVARIANT_CHECK_EXPR);
      const stepIssues = [...(res?.issues ?? [])];
      if (consoleErrors.length) stepIssues.push(`console errors (${consoleErrors.length}): ${consoleErrors[0]}`);
      if (pageErrors.length) stepIssues.push(`page errors (${pageErrors.length}): ${pageErrors[0]}`);
      if (failedRequests.length) stepIssues.push(`failed requests (${failedRequests.length}): ${failedRequests[0]}`);
      if (stepIssues.length) invariantViolations.push({ context: `${context} @${viewport.width}x${viewport.height}`, issues: stepIssues });
      return res;
    };

    const shotsTaken: string[] = [];
    const shot = async (name: string) => {
      if (!shots) return;
      mkdirSync(shots, { recursive: true });
      await evaluate(SETTLE_EXPR);
      const { data } = await send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
      const file = path.join(shots, `${name}-${viewport.width}.png`);
      writeFileSync(file, Buffer.from(data, 'base64'));
      shotsTaken.push(file);
    };

    const mouse = (type: string, x: number, y: number, buttons = 0) =>
      send('Input.dispatchMouseEvent', { type, x, y, button: buttons || type === 'mouseReleased' ? 'left' : 'none', buttons, clickCount: type === 'mouseMoved' ? 0 : 1 });
    const hover = async (selector: string, index = 0) => {
      const at = await evaluate<{ x: number; y: number }>(`__v.center(__v.qa(${JSON.stringify(selector)})[${index}])`);
      await mouse('mouseMoved', at.x, at.y);
      await evaluate(SETTLE_EXPR);
    };
    const waitFor = async (expr: string, what: string, ms = 4000) => {
      for (let t = 0; t < ms; t += 40) {
        if (await evaluate<boolean>(`Boolean(${expr})`)) return;
        await sleep(40);
      }
      throw new Error(`Timed out waiting for ${what}`);
    };
    const closeOverlays = () => evaluate(`(() => {
      document.querySelector('#overlay .close')?.click();
      if (document.body.dataset.page === 'handoff') document.getElementById('btnHandoff').click();
      if (document.getElementById('evidence').classList.contains('open')) document.getElementById('sheetClose')?.click();
      if (document.querySelector('.menu')) document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    })()`);

    const specIds = await evaluate<string[]>(`__v.specs()`);

    // -----------------------------------------------------------------------
    // Pass 1: Structured Smoke Pass
    // -----------------------------------------------------------------------
    const smokeChecks: { name: string; ok: boolean; detail: string }[] = [];
    const runSmoke = async (name: string, fn: () => Promise<string>) => {
      const before = invariantViolations.length;
      const detail = await fn();
      await assertInvariants(`smoke:${name}`);
      const ok = invariantViolations.length === before;
      smokeChecks.push({ name, ok, detail: detail ?? 'ok' });
    };

    await runSmoke('Initial render: top bar, Spec page, first unresolved guarantee selected', async () => {
      if (specIds.length < 5) throw new Error(`Expected >=5 specs in the switcher, got ${specIds.length}`);
      const first = await evaluate<{ page: string; sel: string | null; firstOpen: string | null; solid: boolean; unresolved: number }>(`(() => {
        const rows = __v.qa('#doc .g[data-inv]');
        const open = rows.find((g) => g.classList.contains('bad')) ?? rows.find((g) => g.classList.contains('warn'));
        return { page: document.body.dataset.page, sel: __v.q('#doc .g.sel')?.dataset.inv ?? null, firstOpen: open?.dataset.inv ?? null,
          solid: __v.q('#btnHandoff').classList.contains('solid'), unresolved: rows.filter((g) => !g.classList.contains('ok')).length };
      })()`);
      if (first.page !== 'spec') throw new Error(`Default page is ${first.page}, expected spec`);
      if (first.firstOpen && first.sel !== first.firstOpen) throw new Error(`Selected ${first.sel} on load, expected first unresolved ${first.firstOpen}`);
      if (first.solid !== (first.unresolved === 0)) throw new Error('Hand off button weight disagrees with the guarantees');
      await shot('spec');
      return `${specIds.length} specs in the switcher, ${first.sel} selected`;
    });

    await runSmoke('Spec switcher: every spec on Spec, Diagram (modes + dock), and Audit', async () => {
      let modeSwitches = 0;
      let dockSwitches = 0;
      const last = await evaluate<string>(`(() => { __v.q('#specBtn').click(); const m = __v.q('#specMenu'); const t = m.lastElementChild.id; __v.q('#specBtn').click(); return t; })()`);
      if (last !== 'newSpec') throw new Error(`Spec menu ends with #${last}, expected New spec…`);
      for (const id of specIds) {
        if (!await evaluate<boolean>(`__v.load(${JSON.stringify(id)})`)) throw new Error(`Spec ${id} is not in the switcher`);
        const title = await evaluate<{ bar: string; doc: string; menu: boolean }>(`({ bar: __v.q('#specBtn .spec-t').textContent, doc: __v.q('#doc h1').textContent, menu: Boolean(__v.q('#specMenu')) })`);
        if (title.bar !== title.doc) throw new Error(`Switcher says "${title.bar}" but the document is "${title.doc}"`);
        if (title.menu) throw new Error('Spec menu stayed open after choosing a spec');
        await assertInvariants(`smoke:spec:${id}`);
        await evaluate(`__v.go('diagram')`);
        await assertInvariants(`smoke:spec:${id}:diagram`);
        const modeIds = await evaluate<string[]>(`__v.qa('#stageHead .modes button').map((b) => b.id)`);
        for (const mode of [...modeIds, modeIds[0]]) {
          if (!mode) continue;
          await evaluate(`document.getElementById(${JSON.stringify(mode)})?.click()`);
          await assertInvariants(`smoke:spec:${id}:${mode}`);
          modeSwitches++;
        }
        for (const tabId of ['tab-walk', 'tab-diff']) {
          await evaluate(`document.getElementById(${JSON.stringify(tabId)})?.click()`);
          await assertInvariants(`smoke:spec:${id}:${tabId}`);
          dockSwitches++;
        }
        await evaluate(`__v.go('audit')`);
        await assertInvariants(`smoke:spec:${id}:audit`);
        await evaluate(`__v.go('spec')`);
      }
      return `${specIds.length} specs, ${modeSwitches} mode switches, ${dockSwitches} dock switches`;
    });

    await runSmoke('Guarantees: select each, evidence follows, trace steps by click and arrow keys', async () => {
      let selected = 0;
      let stepped = 0;
      for (const id of specIds) {
        await evaluate(`__v.load(${JSON.stringify(id)})`);
        const invs = await evaluate<string[]>(`__v.qa('#doc .g[data-inv]').map((g) => g.dataset.inv)`);
        for (const inv of invs) {
          const res = await evaluate<{ sel: boolean; title: string; status: string; want: string; steps: number }>(`(() => {
            const g = __v.q('#doc .g[data-inv="${inv}"]');
            g.querySelector('.g-b').click();
            return { sel: g.classList.contains('sel'), title: __v.q('#evTitle')?.textContent ?? '', status: __v.q('#evStatus')?.textContent ?? '', want: g.dataset.status, steps: __v.qa('#story .st').length };
          })()`);
          if (!res.sel || !res.title) throw new Error(`Clicking guarantee ${inv} did not select it and fill the evidence column`);
          const phrase: Record<string, RegExp> = { violated: /^Broken in \d+ steps?/, ambiguous: /^Depends on (an |the )?open question/, proven: /^Holds across every reachable state/, bounded: /^Checked \d+ steps? deep/ };
          if (phrase[res.want] && !phrase[res.want].test(res.status)) throw new Error(`Status "${res.status}" does not read as ${res.want}`);
          selected++;
          await assertInvariants(`smoke:guarantee:${id}:${inv}`);
          if (res.steps > 1) {
            const walk = await evaluate<{ first: number; afterKey: number; afterClick: number; viol: boolean }>(`(() => {
              const at = () => __v.qa('#story .st').findIndex((s) => s.classList.contains('now'));
              __v.q('#story .st .st-b').click();
              const first = at();
              __v.key(document.body, 'ArrowRight');
              const afterKey = at();
              __v.qa('#story .st').at(-1).querySelector('.st-b').click();
              return { first, afterKey, afterClick: at(), viol: Boolean(__v.q('#violation')) };
            })()`);
            if (walk.first !== 0 || walk.afterKey !== 1 || walk.afterClick !== res.steps - 1) throw new Error(`Trace stepping went ${walk.first} → ${walk.afterKey} → ${walk.afterClick} over ${res.steps} steps`);
            if (res.want === 'violated' && !walk.viol) throw new Error(`Broken guarantee ${inv} does not end on the violated value`);
            stepped++;
            await assertInvariants(`smoke:guarantee:${id}:${inv}:stepped`);
          }
        }
      }
      await evaluate(`__v.load(${JSON.stringify(specIds[0])})`);
      const played = await evaluate<boolean>(`(() => { const b = __v.q('#evPlay'); if (!b || b.disabled) return false; b.click(); return true; })()`);
      if (played) { await sleep(120); await evaluate(`__v.q('#evPlay')?.click()`); }
      return `${selected} guarantees selected, ${stepped} traces stepped${played ? ', Play toggled' : ''}`;
    });

    let questionSpec: string | null = null;
    await runSmoke('Inline question: hover previews in the evidence column, click locks, Undo reopens', async () => {
      for (const id of specIds) {
        await evaluate(`__v.load(${JSON.stringify(id)})`);
        if (await evaluate<boolean>(`__v.qa('#question .reading').length >= 2`)) { questionSpec = id; break; }
      }
      if (!questionSpec) throw new Error('No spec surfaced an inline open question');
      const where = await evaluate<{ inDoc: boolean; lead: string; rail: boolean }>(`({ inDoc: __v.q('#doc').contains(__v.q('#question')), lead: __v.q('#question .q-lead').textContent, rail: Boolean(__v.q('#assumptions, .receipt, #qdock')) })`);
      if (!where.inDoc || where.rail) throw new Error('The open question is not inline in the document');
      if (!where.lead.startsWith('These rules don’t say:')) throw new Error(`Question lead reads "${where.lead.slice(0, 40)}"`);
      const seen: string[] = [];
      for (const i of [0, 1]) {
        await hover('#question .reading', i);
        const p = await evaluate<{ on: number; reading: string; title: string }>(`({ on: __v.qa('#question .reading').findIndex((b) => b.classList.contains('on')), reading: __v.q('#evReading')?.textContent ?? '', title: __v.q('#evTitle')?.textContent ?? '' })`);
        if (p.on !== i) throw new Error(`Hovering reading ${i} previewed reading ${p.on}`);
        if (!p.reading) throw new Error(`Hovering reading ${i} did not show its preview in the evidence column`);
        seen.push(p.reading);
        await assertInvariants(`smoke:question:preview-${i}`);
        if (i === 0) await shot('question');
      }
      if (seen[0] === seen[1]) throw new Error('Both readings previewed the same evidence');
      const assumption = await evaluate<string>(`__v.q('#question').dataset.assumption`);
      await evaluate(`__v.q('#question .reading').click()`);
      const locked = await evaluate<{ note: string; same: boolean }>(`({ note: __v.q('#doc [data-note="clarified"]')?.textContent ?? '', same: __v.q('#question')?.dataset.assumption === ${JSON.stringify(assumption)} })`);
      if (!locked.note.startsWith('Clarified:') || locked.same) throw new Error('Locking a reading did not collapse the question into a Clarified note');
      await assertInvariants('smoke:question:locked');
      await evaluate(`__v.q('#doc [data-undo]').click()`);
      const reopened = await evaluate<boolean>(`__v.q('#question')?.dataset.assumption === ${JSON.stringify(assumption)} && !__v.q('#doc [data-note="clarified"]')`);
      if (!reopened) throw new Error('Undo did not reopen the question');
      return `previewed 2 readings on ${questionSpec}, locked to a Clarified note, undone`;
    });

    await runSmoke('Live values: arrow keys, steppers, sideways drag, switches, then Reset edits', async () => {
      let nums = 0;
      let switches = 0;
      let dragged = 0;
      for (const id of specIds) {
        await evaluate(`__v.load(${JSON.stringify(id)})`);
        const before = await evaluate<string>(`__v.q('#doc').textContent`);
        const num = await evaluate<{ name: string; v0: number; step: number; canInc: boolean; cobalt: string; bg: string } | null>(`(() => {
          const el = __v.qa('#doc .live.num').find((e) => !e.querySelector('.step.inc').disabled && !e.querySelector('.step.dec').disabled) ?? __v.q('#doc .live.num');
          if (!el) return null;
          const cs = getComputedStyle(el);
          return { name: el.dataset.param, v0: Number(el.getAttribute('aria-valuenow')), step: 0, canInc: !el.querySelector('.step.inc').disabled, cobalt: cs.color, bg: cs.backgroundColor };
        })()`);
        if (num) {
          if (num.cobalt !== 'rgb(36, 64, 230)') throw new Error(`Live value ${num.name} is ${num.cobalt}, expected cobalt`);
          if (viewport === DESKTOP && num.bg !== 'rgba(0, 0, 0, 0)') throw new Error(`Live value ${num.name} has a tinted background ${num.bg}`);
          const sel = `#doc .live.num[data-param="${num.name}"]`;
          const now = () => evaluate<number>(`Number(__v.q('${sel}').getAttribute('aria-valuenow'))`);
          const key = num.canInc ? 'ArrowRight' : 'ArrowLeft';
          await evaluate(`(() => { const el = __v.q('${sel}'); el.focus(); __v.key(el, '${key}'); })()`);
          const v1 = await now();
          if (v1 === num.v0) throw new Error(`Arrow key did not change live value ${num.name}`);
          await assertInvariants(`smoke:live:${id}:key`);
          await evaluate(`__v.q('${sel} .step.${num.canInc ? 'dec' : 'inc'}').click()`);
          const v2 = await now();
          if (v2 !== num.v0) throw new Error(`Stepper did not bring ${num.name} back (${num.v0} → ${v1} → ${v2})`);
          const at = await evaluate<{ x: number; y: number }>(`__v.center(__v.q('${sel} .live-v'))`);
          await mouse('mousePressed', at.x, at.y, 1);
          for (const dx of [12, 30, 60]) await mouse('mouseMoved', at.x + (num.canInc ? dx : -dx), at.y, 1);
          await mouse('mouseReleased', at.x + (num.canInc ? 60 : -60), at.y, 0);
          await evaluate(SETTLE_EXPR);
          if (await now() !== num.v0) dragged++;
          if (await evaluate<boolean>(`document.documentElement.classList.contains('scrubbing')`)) throw new Error('Drag left the page in scrubbing mode');
          await assertInvariants(`smoke:live:${id}:drag`);
          nums++;
        }
        const sw = await evaluate<string | null>(`__v.q('#doc .live.sw')?.dataset.param ?? null`);
        if (sw) {
          const flipped = await evaluate<boolean>(`(() => { const el = __v.q('#doc .live.sw[data-param="${sw}"]'); const a = el.getAttribute('aria-checked'); el.click(); return __v.q('#doc .live.sw[data-param="${sw}"]').getAttribute('aria-checked') !== a; })()`);
          if (!flipped) throw new Error(`Switch ${sw} did not flip`);
          await assertInvariants(`smoke:live:${id}:switch`);
          switches++;
        }
        if (num || sw) {
          if (await evaluate<boolean>(`__v.menu('menuReset')`)) {
            const after = await evaluate<string>(`__v.q('#doc').textContent`);
            if (after !== before) throw new Error(`Reset edits did not restore the document for ${id}`);
          }
        }
      }
      if (!nums) throw new Error('No spec has a live numeric value in its prose');
      if (!dragged) throw new Error('Sideways drag never changed a live value');
      return `${nums} numeric values edited (${dragged} by drag), ${switches} switches flipped, edits reset`;
    });

    await runSmoke('Propose a fix: inline del/ins diff, Discard, Apply, Reset', async () => {
      for (const id of specIds) {
        await evaluate(`__v.load(${JSON.stringify(id)})`);
        const has = await evaluate<boolean>(`(() => { const g = __v.q('#doc .g.bad .g-b'); if (!g) return false; g.click(); const b = __v.q('#proposeFix'); if (!b || b.disabled) return false; b.click(); return true; })()`);
        if (!has) continue;
        await waitFor(`['ready', 'none', 'error'].includes(__v.q('#fixState')?.dataset.state)`, 'a proposed fix', 9000);
        if (!await evaluate<boolean>(`Boolean(__v.q('#fixState [data-fix="apply"]'))`)) continue;
        const diff = await evaluate<{ del: number; ins: number }>(`({ del: __v.qa('#fixState del').length, ins: __v.qa('#fixState ins').length })`);
        if (!diff.del && !diff.ins) throw new Error('The proposed fix shows no del/ins diff');
        const seen = await evaluate<{ by: string; raw: string[]; bottom: number; h: number }>(`({ by: __v.q('#fixBy')?.textContent ?? '', raw: __v.qa('#fixState del, #fixState ins').map((e) => e.textContent).filter((t) => /^(unknown|true|false)$/.test(t)),
          bottom: __v.q('#fixState [data-fix="apply"]').getBoundingClientRect().bottom, h: window.innerHeight })`);
        if (!/^(Found by|Suggested by)/.test(seen.by)) throw new Error(`The fix does not say where it came from ("${seen.by}")`);
        if (seen.raw.length) throw new Error(`The fix diff shows raw values: ${seen.raw.join(', ')}`);
        if (seen.bottom > seen.h) throw new Error(`Apply is below the fold (${Math.round(seen.bottom)} > ${seen.h})`);
        await assertInvariants(`smoke:fix:${id}:proposed`);
        await shot('fix');
        await evaluate(`__v.q('#fixState [data-fix="discard"]').click()`);
        if (await evaluate<boolean>(`Boolean(__v.q('#fixState [data-fix="apply"]'))`)) throw new Error('Discard left the proposed fix on screen');
        await evaluate(`__v.q('#proposeFix').click()`);
        await waitFor(`__v.q('#fixState [data-fix="apply"]')`, 'the fix to be proposed again');
        const bad = await evaluate<number>(`__v.qa('#doc .g.bad').length`);
        await evaluate(`__v.q('#fixState [data-fix="apply"]').click()`);
        await evaluate(SETTLE_EXPR);
        const after = await evaluate<number>(`__v.qa('#doc .g.bad').length`);
        if (after >= bad) throw new Error(`Applying the fix left ${after} of ${bad} guarantees broken`);
        await assertInvariants(`smoke:fix:${id}:applied`);
        await evaluate(`__v.menu('menuReset')`);
        return `${id}: ${diff.del} removed / ${diff.ins} added, applied (${bad} → ${after} broken), reset`;
      }
      throw new Error('No broken guarantee produced a fix to propose');
    });

    await runSmoke('Add a guarantee: form opens from the ⋯ menu, validates, adds, removes', async () => {
      await evaluate(`__v.load(${JSON.stringify(specIds[0])})`);
      if (!await evaluate<boolean>(`__v.menu('menuAdd')`)) throw new Error('Add a guarantee is not available');
      await waitFor(`__v.q('#addForm')`, 'the guarantee form');
      const count = await evaluate<number>(`__v.qa('#doc .g[data-inv]').length`);
      await evaluate(`(() => {
        const set = (el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
        set(__v.q('#addName'), 'Verifier probe');
        set(__v.q('#addExpr'), '1 +');
      })()`);
      const invalid = await evaluate<boolean>(`Boolean(__v.q('#addForm .form-status.bad'))`);
      if (!invalid) throw new Error('A malformed expression was not flagged');
      await evaluate(`(() => { const el = __v.q('#addExpr'); el.value = '1 >= 0'; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await assertInvariants('smoke:add:valid');
      await evaluate(`__v.q('#addForm').requestSubmit()`);
      await evaluate(SETTLE_EXPR);
      const added = await evaluate<{ n: number; sel: string }>(`({ n: __v.qa('#doc .g[data-inv]').length, sel: __v.q('#doc .g.sel .txt')?.textContent ?? '' })`);
      if (added.n !== count + 1 || !added.sel.includes('Verifier probe')) throw new Error(`Adding a guarantee gave ${added.n} rows (was ${count}), selected "${added.sel}"`);
      await assertInvariants('smoke:add:added');
      await evaluate(`__v.q('#doc .g.sel .g-x')?.click()`);
      const removed = await evaluate<number>(`__v.qa('#doc .g[data-inv]').length`);
      if (removed !== count) throw new Error('Removing the added guarantee did not restore the list');
      await evaluate(`__v.menu('menuReset')`);
      return 'malformed expression flagged, guarantee added and selected, removed';
    });

    await runSmoke('Authoring loops: Edit rules, inline Add a guarantee, step-by-step Undo, other assumptions', async () => {
      await evaluate(`__v.load(${JSON.stringify(specIds[0])})`);
      const before = await evaluate<{ doc: string; first: string }>(`({ doc: __v.q('#doc').textContent, first: __v.q('#doc .clause .txt').textContent.slice(0, 24) })`);
      for (const how of ['inline', 'menu']) {
        await evaluate(how === 'inline' ? `__v.q('#editRules').click()` : `__v.menu('menuEdit')`);
        await evaluate(SETTLE_EXPR);
        const sheet = await evaluate<{ open: boolean; text: string }>(`({ open: Boolean(__v.q('#overlay #specInput')), text: __v.q('#specInput')?.value ?? '' })`);
        if (!sheet.open || !sheet.text.includes(before.first.slice(0, 12))) throw new Error(`Edit rules (${how}) did not open the sheet holding the current sentences`);
        if (sheet.text.split('\n').length < 2) throw new Error('Edit rules did not put one sentence per line');
        await assertInvariants(`smoke:authoring:edit-${how}`);
        await evaluate(`__v.q('#overlay .sheet-foot .lk').click()`);
        if (await evaluate<string>(`__v.q('#doc').textContent`) !== before.doc) throw new Error('Cancelling Edit rules changed the spec on screen');
      }
      await evaluate(`__v.q('#addGuarantee').click()`);
      await waitFor(`__v.q('#addForm') && !__v.q('#addGuarantee')`, 'the inline guarantee form');
      await assertInvariants('smoke:authoring:add-inline');
      await evaluate(`__v.q('#addForm .add-row.end .lk').click()`);
      if (!await evaluate<boolean>(`Boolean(__v.q('#addGuarantee')) && !__v.q('#addForm')`)) throw new Error('Cancel did not put the Add a guarantee link back');

      if (await evaluate<boolean>(`Boolean(__v.q('#edits'))`)) throw new Error('An untouched spec says it has edits');
      const texts: string[] = [before.doc];
      await evaluate(`(() => { const el = __v.q('#doc .live.num'); el.focus(); __v.key(el, el.querySelector('.step.inc').disabled ? 'ArrowLeft' : 'ArrowRight'); })()`);
      texts.push(await evaluate<string>(`__v.q('#doc').textContent`));
      await evaluate(`__v.q('#doc .live.sw').click()`);
      const two = await evaluate<string>(`__v.q('#edits')?.textContent ?? ''`);
      if (!two.startsWith('2 edits')) throw new Error(`After two edits the document says "${two}"`);
      await assertInvariants('smoke:authoring:two-edits');
      await evaluate(`__v.q('#undoEdit').click()`);
      const one = await evaluate<{ line: string; doc: string }>(`({ line: __v.q('#edits')?.textContent ?? '', doc: __v.q('#doc').textContent })`);
      if (!one.line.startsWith('1 edit ') || one.doc !== texts[1]) throw new Error(`Undo did not go back exactly one edit ("${one.line}")`);
      if (!await evaluate<boolean>(`__v.menu('menuUndo')`)) throw new Error('Undo last edit is not available in the ⋯ menu');
      const zero = await evaluate<{ line: boolean; doc: string }>(`({ line: Boolean(__v.q('#edits')), doc: __v.q('#doc').textContent })`);
      if (zero.line || zero.doc !== before.doc) throw new Error('The second Undo did not restore the loaded spec');
      if (await evaluate<boolean>(`__v.menu('menuUndo')`)) throw new Error('Undo is offered with nothing to undo');

      let toggled = 0;
      for (const id of specIds) {
        await evaluate(`__v.load(${JSON.stringify(id)})`);
        const n = await evaluate<number>(`__v.qa('#otherAssumptions li[data-assumption]').length`);
        if (!n) continue;
        const res = await evaluate<{ summary: string; closed: boolean; flipped: boolean; kept: boolean }>(`(() => {
          const d = __v.q('#otherAssumptions');
          const summary = d.querySelector('summary').textContent;
          const closed = !d.open;
          d.open = true;
          const li = d.querySelector('li[data-assumption]');
          const aid = li.dataset.assumption;
          const want = [...li.querySelectorAll('.seg-b')].find((b) => !b.classList.contains('on'));
          const value = want.dataset.value;
          want.click();
          const now = __v.q('#otherAssumptions li[data-assumption="' + aid + '"] .seg-b.on');
          const promoted = Boolean(__v.q('#question') || __v.q('.note') || __v.q('#edits'));
          const dAfter = __v.q('#otherAssumptions');
          return { summary, closed, flipped: now?.dataset.value === value || (!now && promoted), kept: dAfter ? dAfter.open : true };
        })()`);
        if (res.summary !== `Other assumptions (${n})` || !res.closed) throw new Error(`Other assumptions reads "${res.summary}" (closed by default: ${res.closed})`);
        if (!res.flipped) throw new Error(`Changing another assumption on ${id} did not take`);
        await assertInvariants(`smoke:authoring:assumption:${id}`);
        await evaluate(`__v.menu('menuReset')`);
        toggled++;
      }
      return `Edit rules prefilled twice and cancelled, inline Add a guarantee, 2 edits undone one at a time, ${toggled} other assumptions changed`;
    });

    await runSmoke('Diagram: scrubber, Diagram → link, zero truncated labels at 1440px', async () => {
      let scrubbed = 0;
      for (const id of specIds) {
        await evaluate(`__v.load(${JSON.stringify(id)})`);
        const link = await evaluate<boolean>(`(() => { const a = __v.q('#toDiagram'); if (!a) return false; a.click(); return true; })()`);
        if (!link) await evaluate(`__v.go('diagram')`);
        if (await evaluate<string>(`document.body.dataset.page`) !== 'diagram') throw new Error('Diagram → did not open the Diagram page');
        await assertInvariants(`smoke:diagram:${id}`);
        if (id === specIds[0]) await shot('diagram');
        const modeIds = await evaluate<string[]>(`__v.qa('#stageHead .modes button').map((b) => b.id)`);
        for (const mode of modeIds) {
          await evaluate(`document.getElementById(${JSON.stringify(mode)})?.click()`);
          const n = await evaluate<number>(`__v.qa('#scrub .dot, #scrub .fstep').length`);
          for (let i = 0; i < Math.min(n, 4); i++) {
            await evaluate(`__v.qa('#scrub .dot, #scrub .fstep')[${i}]?.click()`);
            await assertInvariants(`smoke:diagram:${id}:${mode}:scrub-${i}`);
            scrubbed++;
          }
          for (const btn of ['nextBtn', 'prevBtn']) {
            await evaluate(`document.getElementById('${btn}')?.click()`);
            await assertInvariants(`smoke:diagram:${id}:${mode}:${btn}`);
          }
        }
        await evaluate(`__v.go('spec')`);
      }
      await evaluate(`__v.load(${JSON.stringify(specIds[0])}); __v.go('diagram')`);
      const picker = await evaluate<{ options: string[]; value: string }>(`({ options: __v.qa('#stageInv option').map((o) => o.value).filter(Boolean), value: __v.q('#stageInv')?.value ?? '' })`);
      if (!picker.options.length) throw new Error('The Diagram page has no guarantee selector');
      const other = picker.options.find((o) => o !== picker.value);
      if (other) {
        const head = await evaluate<{ before: string; after: string; page: string; value: string }>(`(() => {
          const before = __v.q('#stageHead h1').textContent;
          const sel = __v.q('#stageInv'); sel.value = ${JSON.stringify(other)}; sel.dispatchEvent(new Event('change', { bubbles: true }));
          return { before, after: __v.q('#stageHead h1').textContent, page: document.body.dataset.page, value: __v.q('#stageInv').value };
        })()`);
        if (head.page !== 'diagram' || head.value !== other || head.before === head.after) throw new Error(`Choosing another guarantee on the Diagram did not switch the trace (${JSON.stringify(head)})`);
        await assertInvariants('smoke:diagram:picker');
      }
      await evaluate(`document.getElementById('nextBtn')?.click(); document.getElementById('prevBtn')?.click()`);
      for (let i = 0; i < 8 && !await evaluate<boolean>(`Boolean(__v.q('#caption .ref'))`); i++) await evaluate(`document.getElementById(${i ? "'nextBtn'" : "'prevBtn'"})?.click()`);
      const cite = await evaluate<{ ref: string; page: string; cited: string | null; inView: boolean } | null>(`(() => {
        const ref = __v.q('#caption .ref');
        if (!ref) return null;
        const id = ref.textContent.trim();
        ref.click();
        const el = __v.q('#doc .cited');
        const r = el?.getBoundingClientRect();
        return { ref: id, page: document.body.dataset.page, cited: el?.dataset.clause ?? null, inView: Boolean(r && r.top >= 0 && r.bottom <= window.innerHeight) };
      })()`);
      if (!cite) throw new Error('No step on the Diagram cites the sentence it comes from');
      if (cite.page !== 'spec' || cite.cited !== cite.ref || !cite.inView) throw new Error(`The clause reference did not lead to its sentence on the Spec page (${JSON.stringify(cite)})`);
      await assertInvariants('smoke:diagram:ref');
      return `${specIds.length} specs, ${scrubbed} scrubber stops, no clipped labels, guarantee selector${other ? ' switched' : ''}, ${cite.ref} cited on Spec`;
    });

    await runSmoke('Audit: read-back table, honest offline notice, provenance, out of scope', async () => {
      const kinds = new Set<string>();
      let sets = 0;
      for (const id of specIds) {
        await evaluate(`__v.load(${JSON.stringify(id)})`);
        const withValues = await evaluate<string[]>(`__v.qa('#doc .clause[data-clause]').filter((c) => c.querySelector('.loose .live[data-param]')).map((c) => c.dataset.clause)`);
        await evaluate(`__v.go('audit')`);
        const mapped = await evaluate<{ sets: string[]; mixed: string[]; texts: string[] }>(`(() => {
          const rows = __v.qa('#auditTable tbody tr');
          return { sets: rows.filter((r) => r.querySelector('[data-modeled="sets"]')).map((r) => r.dataset.clause),
            mixed: rows.filter((r) => r.querySelector('[data-modeled="none"]') && r.querySelector('.back-m, .back-item')).map((r) => r.dataset.clause),
            texts: __v.qa('#auditTable [data-modeled="sets"]').map((e) => e.textContent) };
        })()`);
        const lost = withValues.filter((c) => !mapped.sets.includes(c));
        if (lost.length) throw new Error(`Audit calls ${id} clause ${lost[0]} context-only although it sets a value`);
        if (mapped.mixed.length) throw new Error(`Audit row ${mapped.mixed[0]} of ${id} is both context-only and modeled`);
        if (mapped.texts.some((t) => !/^Sets: \w+ = \S/.test(t))) throw new Error(`Audit "Sets" line reads "${mapped.texts[0]}"`);
        sets += mapped.sets.length;
        const a = await evaluate<{ rows: number; clauses: number; state: string; note: string; run: boolean; kind: string }>(`({
          rows: __v.qa('#auditTable tbody tr').length, clauses: 0, state: __v.q('#backState').dataset.state, note: __v.q('#backState').textContent,
          run: Boolean(__v.q('#runBack') && !__v.q('#runBack').disabled), kind: __v.q('#provenance').dataset.kind })`);
        if (!a.rows) throw new Error(`Audit table for ${id} is empty`);
        if (a.state !== 'unavailable' || !/unavailable in this mode/.test(a.note)) throw new Error(`Offline read-back state is "${a.state}": ${a.note.slice(0, 60)}`);
        if (a.run) throw new Error('Read-back can be requested while live features are unavailable');
        kinds.add(a.kind);
        await assertInvariants(`smoke:audit:${id}`);
        if (id === specIds[0]) await shot('audit');
      }
      await evaluate(`__v.go('spec')`);
      if (!sets) throw new Error('No audit row shows the values a sentence sets');
      return `${specIds.length} specs audited, ${sets} value-setting sentences mapped, read-back plainly unavailable, provenance: ${[...kinds].join(', ')}`;
    });

    await runSmoke('Handoff page: file tabs, Rendered/Markdown, Run & MCP, Copy prompt, no scrim', async () => {
      await evaluate(`__v.load(${JSON.stringify(specIds[0])}); document.getElementById('btnHandoff').click()`);
      await waitFor(`document.body.dataset.page === 'handoff' && __v.q('#fileTabs')`, 'the handoff page');
      await assertInvariants('smoke:handoff:open');
      await shot('handoff');
      const tabs = await evaluate<string[]>(`__v.qa('#fileTabs .tab').map((b) => b.textContent.trim())`);
      for (const want of ['SPEC.md', 'model_z3.py', 'test_model.py', 'sut_adapter.py', 'Run & MCP']) {
        if (!tabs.includes(want)) throw new Error(`Handoff is missing the ${want} tab`);
      }
      const visit = [...tabs, 'SPEC.md'];
      for (const t of visit) {
        await evaluate(`__v.qa('#fileTabs .tab').find((b) => b.textContent.trim() === ${JSON.stringify(t)}).click()`);
        const body = await evaluate<number>(`(__v.q('#viewer') ?? __v.q('#mcpSetup')).textContent.length`);
        if (body < 40) throw new Error(`The ${t} tab is empty`);
        if (!await evaluate<boolean>(`__v.q('.file-actions #copyPrompt')?.textContent === 'Copy prompt for Claude Code'`)) throw new Error(`The ${t} tab has no Copy prompt for Claude Code`);
        if (t === 'Run & MCP' && !await evaluate<boolean>(`__v.q('#mcpSetup').textContent.includes('diff_specs')`)) throw new Error('Run & MCP does not list diff_specs');
        await assertInvariants(`smoke:handoff:${t}`);
      }
      for (const view of ['markdown', 'rendered']) {
        await evaluate(`__v.q('.seg-b[data-view="${view}"]')?.click()`);
        await assertInvariants(`smoke:handoff:view:${view}`);
      }
      const actions = await evaluate<boolean>(`Boolean(__v.q('#copyFile') && __v.q('#downloadFile') && __v.q('#downloadAll'))`);
      if (!actions) throw new Error('Handoff is missing Copy / Download');
      const callout = await evaluate<{ issues: boolean; solid: boolean; label: string }>(`({ issues: Boolean(__v.q('#handoffIssues')), solid: __v.q('#btnHandoff').classList.contains('solid'), label: __v.q('#btnHandoff').getAttribute('aria-label') })`);
      if (callout.issues === callout.solid) throw new Error('Unresolved-issues callout disagrees with the Hand off button');
      if (callout.label !== (callout.solid ? 'Hand off' : 'Hand off (draft)')) throw new Error(`Hand off button is labelled "${callout.label}"`);
      await evaluate(`document.getElementById('btnHandoff').click()`);
      if (await evaluate<string>(`document.body.dataset.page`) !== 'spec') throw new Error('Closing the handoff did not return to the spec');
      return `${tabs.length} file tabs, 2 views, ${callout.issues ? 'unresolved-issues callout shown' : 'ready to hand off'}`;
    });

    await runSmoke('New spec sheet: starters, upload, Advanced (zero .scrim flash)', async () => {
      await evaluate(`(() => { __v.q('#specBtn').click(); __v.q('#newSpec').click(); })()`);
      await evaluate(SETTLE_EXPR);
      if (!await evaluate<boolean>(`__v.keep()`)) throw new Error('New spec sheet did not mount');
      await assertInvariants('smoke:composer:open');
      await shot('new-spec');
      const starters = await evaluate<number>(`__v.qa('#overlay .starter').length`);
      if (starters !== 3) throw new Error(`Expected 3 starter links, got ${starters}`);
      for (let i = 0; i < starters; i++) {
        const len = await evaluate<number>(`(() => { __v.qa('#overlay .starter')[${i}].click(); return __v.q('#specInput').value.length; })()`);
        if (len < 40) throw new Error(`Starter ${i} did not fill the textarea`);
        await assertInvariants(`smoke:composer:starter-${i}`);
        if (!await evaluate<boolean>(`__v.kept()`)) throw new Error(`.scrim or dialog DOM node re-mounted on starter ${i}`);
      }
      const offline = await evaluate<{ note: string; disabled: boolean; upload: string }>(`({ note: __v.q('#composerOffline')?.textContent ?? '', disabled: __v.q('#formalizeBtn').disabled, upload: __v.q('#specFile')?.accept ?? '' })`);
      if (!/unavailable in this mode/.test(offline.note) || !offline.disabled) throw new Error('Offline drafting is not plainly unavailable');
      if (!offline.upload.includes('.md') || !offline.upload.includes('.txt')) throw new Error(`Upload accepts "${offline.upload}"`);
      for (const open of [true, false, true]) {
        await evaluate(`(() => { const d = __v.q('#advanced'); d.open = ${open}; })()`);
        await sleep(30);
        await assertInvariants(`smoke:composer:advanced-${open}`);
        if (!await evaluate<boolean>(`__v.kept()`)) throw new Error('.scrim or dialog DOM node re-mounted when toggling Advanced');
      }
      const loadedJson = await evaluate<boolean>(`(() => { __v.q('#jsonFromSpec')?.click(); return (__v.q('#jsonInput')?.value.length ?? 0) > 100 && __v.kept(); })()`);
      if (!loadedJson) throw new Error('Advanced did not offer the current model as JSON');
      await evaluate(`__v.key(document.body, 'Escape')`);
      if (await evaluate<boolean>(`Boolean(__v.q('.scrim'))`)) throw new Error('Escape did not close the New spec sheet');
      return `${starters} starters + 3 Advanced toggles, .scrim & dialog identity preserved, Escape closes`;
    });

    await runSmoke('Compare with plain Claude: opens from ⋯, plainly unavailable offline', async () => {
      if (!await evaluate<boolean>(`__v.menu('menuCompare')`)) throw new Error('Compare is not in the ⋯ menu');
      await evaluate(SETTLE_EXPR);
      const c = await evaluate<{ state: string; note: string; cols: number }>(`({ state: __v.q('#compareState')?.dataset.state ?? '', note: __v.q('#compareState')?.textContent ?? '', cols: __v.qa('#overlay .col').length })`);
      if (c.cols !== 2) throw new Error(`Compare shows ${c.cols} columns`);
      if (!/unavailable in this mode/.test(c.note)) throw new Error(`Compare offline state "${c.state}" reads: ${c.note.slice(0, 60)}`);
      await assertInvariants('smoke:compare:open');
      await evaluate(`__v.q('#overlay .close').click()`);
      return `two columns, state "${c.state}", no canned reply`;
    });

    await runSmoke('390×844: one column, evidence bottom sheet, zero horizontal overflow', async () => {
      await setViewport(PHONE);
      let sheets = 0;
      for (const id of specIds) {
        await evaluate(`__v.load(${JSON.stringify(id)})`);
        await assertInvariants(`smoke:phone:${id}:spec`);
        if (id === specIds[0]) await shot('spec');
        const row = await evaluate<boolean>(`(() => { const g = __v.q('#doc .g[data-inv] .g-b'); if (!g) return false; g.scrollIntoView({ block: 'center' }); g.click(); return true; })()`);
        if (row) {
          const open = await evaluate<{ open: boolean; back: boolean; w: number }>(`({ open: __v.q('#evidence').classList.contains('open'), back: !__v.q('#sheetBack').hidden, w: __v.q('#evidence').getBoundingClientRect().width })`);
          if (!open.open || !open.back || open.w > 390) throw new Error(`Tapping a guarantee did not open the evidence sheet (${JSON.stringify(open)})`);
          await assertInvariants(`smoke:phone:${id}:sheet`);
          if (id === specIds[0]) await shot('sheet');
          await evaluate(`__v.q('#sheetClose').click()`);
          if (await evaluate<boolean>(`__v.q('#evidence').classList.contains('open')`)) throw new Error('The evidence sheet did not close');
          sheets++;
        }
        for (const page of ['diagram', 'audit']) {
          await evaluate(`__v.go('${page}')`);
          await assertInvariants(`smoke:phone:${id}:${page}`);
          if (id === specIds[0]) await shot(page);
        }
        await evaluate(`document.getElementById('btnHandoff').click()`);
        await assertInvariants(`smoke:phone:${id}:handoff`);
        if (id === specIds[0]) await shot('handoff');
        await evaluate(`document.getElementById('btnHandoff').click(); __v.go('spec')`);
      }
      if (questionSpec) {
        await evaluate(`__v.load(${JSON.stringify(questionSpec)})`);
        const touch = await evaluate<{ inDoc: boolean; steppers: boolean }>(`({ inDoc: __v.q('#doc').contains(__v.q('#question')), steppers: __v.qa('#doc .live.num .steppers').every((s) => s.getClientRects().length > 0) })`);
        if (!touch.inDoc) throw new Error('The open question is not in the document on a phone');
        if (!touch.steppers) throw new Error('Touch steppers are not visible on a phone');
        const ink = await evaluate<{ wrap: string; value: string; hint: string }>(`({ wrap: getComputedStyle(__v.q('#doc .live.num')).borderBottomStyle, value: getComputedStyle(__v.q('#doc .live.num .live-v')).borderBottomStyle, hint: __v.q('#question .q-hint').innerText.trim() })`);
        if (ink.wrap !== 'none' || ink.value !== 'dotted') throw new Error(`The dotted underline runs under the steppers (${JSON.stringify(ink)})`);
        if (/Point at/.test(ink.hint)) throw new Error(`The question hint on a phone reads "${ink.hint}"`);
        const assumption = await evaluate<string>(`__v.q('#question').dataset.assumption`);
        const tap = (i: number) => evaluate(`(() => { const b = __v.qa('#question .reading')[${i}]; b.scrollIntoView({ block: 'center' }); b.click(); })()`);
        const state = () => evaluate<{ open: boolean; use: string | null; reading: string; asked: boolean; note: boolean }>(`({ open: __v.q('#evidence').classList.contains('open'), use: __v.q('#useReading')?.dataset.value ?? null,
          reading: __v.q('#evReading')?.textContent ?? '', asked: __v.q('#question')?.dataset.assumption === ${JSON.stringify(assumption)}, note: Boolean(__v.q('#doc [data-note="clarified"]')) })`);
        await tap(0);
        const first = await state();
        if (!first.open || !first.use || !first.reading || !first.asked || first.note) throw new Error(`Tapping a reading did not preview it in the evidence sheet (${JSON.stringify(first)})`);
        await assertInvariants('smoke:phone:question:preview');
        await shot('question-sheet');
        await evaluate(`__v.q('#sheetClose').click()`);
        const closed = await state();
        if (closed.open || !closed.asked || closed.note) throw new Error('Closing the evidence sheet settled the question');
        await tap(1);
        const second = await state();
        if (!second.open || second.use === first.use) throw new Error('Tapping the other reading did not preview it');
        await evaluate(`__v.q('#useReading').click()`);
        const used = await state();
        if (used.open || used.asked || !used.note) throw new Error(`Use this reading did not settle the question (${JSON.stringify(used)})`);
        await assertInvariants('smoke:phone:question:used');
        await evaluate(`__v.q('#doc [data-undo]').click()`);
        if (!(await state()).asked) throw new Error('Undo did not reopen the question on a phone');
        await evaluate(`__v.q('#question').scrollIntoView({ block: 'center' })`);
        await shot('question');
      }
      for (const open of [`(() => { __v.q('#specBtn').click(); __v.q('#newSpec').click(); })()`, `__v.menu('menuCompare')`]) {
        await evaluate(open);
        await assertInvariants('smoke:phone:sheet');
        await evaluate(`__v.q('#overlay .close').click()`);
      }
      await setViewport(DESKTOP);
      return `${specIds.length} specs × 4 pages, ${sheets} evidence sheets opened and closed`;
    });

    // -----------------------------------------------------------------------
    // Pass 2: Seeded Property-Based UI Fuzzer
    // -----------------------------------------------------------------------
    const rng = createRng(seed);
    const actionCounts: Record<string, number> = {};
    const fuzzTrace: { step: number; action: string; detail: string }[] = [];
    const pickInt = (n: number) => Math.floor(rng() * n);

    for (let step = 1; step <= steps; step++) {
      const available = await evaluate<string[]>(`(() => {
        const page = document.body.dataset.page;
        if (__v.q('#overlay [role="dialog"]')) return ['close_sheet', ...(__v.q('#overlay .starter') ? ['starter', 'toggle_advanced'] : [])];
        if (__v.q('#evidence').classList.contains('open')) return ['close_evidence', 'step_trace', ...(__v.q('#useReading') ? ['use_reading'] : [])];
        if (page === 'handoff') return ['file_tab', 'file_tab', 'file_view', 'close_handoff'];
        const a = ['switch_spec', 'switch_spec', 'go_page', 'go_page', 'resize', 'open_handoff', 'new_spec', 'compare', 'edit_rules', 'undo_edit'];
        a.push('reset_edits');
        if (page === 'spec') {
          if (__v.q('#doc .g[data-inv]')) a.push('select_guarantee', 'select_guarantee', 'step_trace');
          if (__v.q('#question .reading')) a.push('hover_reading', 'lock_reading');
          if (__v.q('#doc [data-undo]')) a.push('undo_reading');
          if (__v.q('#doc .live.num')) a.push('nudge_value', 'nudge_value');
          if (__v.q('#doc .live.sw')) a.push('flip_switch');
          if (__v.q('#doc .lead-lk')) a.push('lead_jump');
          if (__v.q('#addGuarantee, #addForm')) a.push('add_inline');
          if (__v.q('#otherAssumptions')) a.push('other_assumption');
        }
        if (page === 'diagram') {
          if (__v.q('#stageHead .modes button')) a.push('diagram_mode', 'diagram_mode');
          if (__v.q('#scrub .dot, #scrub .fstep')) a.push('scrub');
          if (__v.q('#stage svg .node, #stage svg .ent.go')) a.push('click_node');
          if (__v.q('#dock .dock-tab')) a.push('dock_tab');
          if (__v.qa('#stageInv option').length > 1) a.push('stage_pick');
          if (__v.q('#caption .ref')) a.push('cap_ref');
          if (__v.q('#dockPanel button.ev.on')) a.push('walk_action');
        }
        return a;
      })()`);
      const pick = available[pickInt(available.length)];
      actionCounts[pick] = (actionCounts[pick] ?? 0) + 1;
      const r = pickInt(1 << 16);
      let detail = '';

      if (pick === 'resize') {
        await setViewport(viewport === DESKTOP ? PHONE : DESKTOP);
        detail = `${viewport.width}x${viewport.height}`;
      } else if (pick === 'hover_reading' && viewport === DESKTOP) {
        const n = await evaluate<number>(`__v.qa('#question .reading').length`);
        await hover('#question .reading', r % n);
        detail = `reading ${r % n}`;
      } else {
        detail = await evaluate<string>(`(() => {
          const r = ${r};
          const any = (list) => list[r % list.length];
          const click = (list) => { const el = any(list); if (!el) return 'none'; el.scrollIntoView?.({ block: 'center' }); if (el.dispatchEvent && el instanceof SVGElement) el.dispatchEvent(new MouseEvent('click', { bubbles: true })); else el.click(); return (el.id || el.dataset?.inv || el.dataset?.param || el.textContent || '').trim().slice(0, 40); };
          switch (${JSON.stringify(pick)}) {
            case 'switch_spec': { const ids = ${JSON.stringify(specIds)}; const id = any(ids); __v.load(id); return id; }
            case 'go_page': { const p = any(['spec', 'diagram', 'audit']); __v.go(p); return p; }
            case 'open_handoff': case 'close_handoff': __v.q('#btnHandoff').click(); return '';
            case 'file_tab': return click(__v.qa('#fileTabs .tab'));
            case 'file_view': return click(__v.qa('.seg-b'));
            case 'new_spec': __v.q('#specBtn').click(); __v.q('#newSpec').click(); __v.keep(); return '';
            case 'compare': __v.menu('menuCompare'); __v.keep(); return '';
            case 'starter': { const d = click(__v.qa('#overlay .starter')); return d + (__v.kept() ? '' : ' !remounted'); }
            case 'toggle_advanced': { const d = __v.q('#advanced'); d.open = !d.open; return String(d.open) + (__v.kept() ? '' : ' !remounted'); }
            case 'close_sheet': if (r % 2) __v.key(document.body, 'Escape'); else __v.q('#overlay .close').click(); return r % 2 ? 'Escape' : 'close';
            case 'close_evidence': if (r % 2) __v.q('#sheetBack').click(); else __v.q('#sheetClose').click(); return '';
            case 'reset_edits': return String(__v.menu('menuReset'));
            case 'undo_edit': return String(__v.menu('menuUndo'));
            case 'edit_rules': __v.menu('menuEdit'); __v.keep(); return '';
            case 'use_reading': return click(__v.qa('#useReading'));
            case 'add_inline': return click(__v.qa('#addGuarantee, #addForm .add-row.end .lk'));
            case 'other_assumption': { __v.q('#otherAssumptions').open = true; return click(__v.qa('#otherAssumptions .seg-b')); }
            case 'stage_pick': { const sel = __v.q('#stageInv'); const o = any([...sel.options].filter((x) => x.value)); sel.value = o.value; sel.dispatchEvent(new Event('change', { bubbles: true })); return o.value; }
            case 'cap_ref': return click(__v.qa('#caption .ref'));
            case 'select_guarantee': return click(__v.qa('#doc .g[data-inv] .g-b'));
            case 'step_trace': return click(__v.qa('#story .st-b, #evNext, #evPrev').filter((b) => !b.disabled));
            case 'hover_reading': { const el = any(__v.qa('#question .reading')); el.dispatchEvent(new MouseEvent('mouseenter')); return el.dataset.value; }
            case 'lock_reading': return click(__v.qa('#question .reading'));
            case 'undo_reading': return click(__v.qa('#doc [data-undo]'));
            case 'nudge_value': { const el = any(__v.qa('#doc .live.num')); el.focus(); __v.key(el, r % 3 ? 'ArrowRight' : 'ArrowLeft'); return el.dataset.param; }
            case 'flip_switch': return click(__v.qa('#doc .live.sw'));
            case 'lead_jump': return click(__v.qa('#doc .lead-lk'));
            case 'diagram_mode': return click(__v.qa('#stageHead .modes button'));
            case 'scrub': return click(__v.qa('#scrub .dot, #scrub .fstep, #prevBtn, #nextBtn').filter((b) => !b.disabled));
            case 'click_node': return click(__v.qa('#stage svg .node, #stage svg .ent.go'));
            case 'dock_tab': return click(__v.qa('#dock .dock-tab'));
            case 'walk_action': return click(__v.qa('#dockPanel button.ev.on'));
          }
          return 'unknown';
        })()`);
      }
      if (detail.includes('!remounted')) invariantViolations.push({ context: `fuzz:${step}:${pick}`, issues: ['.scrim DOM node was re-mounted inside an open sheet'] });
      await assertInvariants(`fuzz:${step}:${pick}(${detail})`);
      fuzzTrace.push({ step, action: pick, detail });
    }

    // Leave the page calm: no playback, no sheet, desktop size.
    await closeOverlays();
    await setViewport(DESKTOP);
    await assertInvariants('fuzz:teardown');

    const ok = invariantViolations.length === 0 && consoleErrors.length === 0 && pageErrors.length === 0 && failedRequests.length === 0;
    const report = {
      ok,
      skipped: false as const,
      generatedAt: new Date().toISOString(),
      durationMs: Date.now() - started,
      browser: path.basename(chromium),
      viewports: [DESKTOP, PHONE],
      seed,
      steps,
      invariantChecksRun: checksRun,
      errors: { console: consoleErrors, page: pageErrors, network: failedRequests },
      smoke: smokeChecks,
      fuzzer: { stepsExecuted: fuzzTrace.length, actionCounts, trace: fuzzTrace, violations: invariantViolations },
      screenshots: shotsTaken.map((f) => path.relative(ROOT, f)),
    };

    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, JSON.stringify(report, null, 2));
    return report;
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    });
    if (prevApiKey !== undefined) process.env.ANTHROPIC_API_KEY = prevApiKey;
  }
}

function printReport(report: Awaited<ReturnType<typeof runVerification>>, outPath: string) {
  if (report.skipped) return;
  const sizes = report.viewports.map((v) => `${v.width}x${v.height}`).join(' + ');
  console.log('');
  console.log(`Claude Proof UI Verification (${report.browser}, ${sizes}, seed=${report.seed}, steps=${report.steps})`);
  console.log('─'.repeat(84));
  console.log('Pass 1 — Structured Smoke');
  for (const s of report.smoke) {
    console.log(`  ${s.ok ? 'PASS' : 'FAIL'}  ${s.name}\n        ${s.detail}`);
  }
  console.log('Pass 2 — Seeded Property-Based UI Fuzzer');
  const dist = Object.entries(report.fuzzer.actionCounts)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k}=${v}`)
    .join(', ');
  console.log(`  ${report.ok ? 'PASS' : 'FAIL'}  ${report.fuzzer.stepsExecuted} seeded actions (${report.invariantChecksRun} invariant checks)\n        ${dist}`);
  console.log('Universal Invariants');
  console.log(`  console errors: ${report.errors.console.length} | page errors: ${report.errors.page.length} | failed same-origin requests: ${report.errors.network.length} | DOM/SVG violations: ${report.fuzzer.violations.length}`);
  console.log('─'.repeat(84));
  if (!report.ok) {
    for (const v of report.fuzzer.violations.slice(0, 12)) {
      console.error(`  [${v.context}] ${v.issues.join('; ')}`);
    }
  }
  const relOut = path.relative(ROOT, outPath);
  console.log(`Result: ${report.ok ? 'PASS' : 'FAIL'} in ${report.durationMs}ms · artifact: ${relOut}`);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  try {
    const report = await runVerification(args);
    printReport(report, args.out);
    if (!report.ok) process.exit(1);
  } catch (err) {
    console.error(`[verify:ui] ${err instanceof Error ? err.stack ?? err : err}`);
    process.exit(1);
  }
}
