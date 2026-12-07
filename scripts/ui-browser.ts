import { statSync, existsSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { VIEWPORT } from './ui-options.ts';
import { spawn } from 'node:child_process';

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
export function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const CDP_CONNECT_TIMEOUT_MS = 15_000;
const CDP_CALL_TIMEOUT_MS = 15_000;
export const PAGE_LOAD_TIMEOUT_MS = 15_000;

export async function launchBrowser(executablePath: string) {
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
