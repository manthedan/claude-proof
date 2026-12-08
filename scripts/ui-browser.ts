import { statSync, existsSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir, tmpdir } from 'node:os';
import { spawn } from 'node:child_process';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DESKTOP = { width: 1440, height: 900, mobile: false };
export const PHONE = { width: 390, height: 844, mobile: true };
export const PAGE_LOAD_TIMEOUT_MS = 15_000;
const CDP_TIMEOUT_MS = 15_000;
const UI_OUT = path.join(ROOT, 'evals', '.out', 'ui-verify');

export function parseArgs(argv: string[]) {
  let steps = 40, seed = 1337, out = path.join(UI_OUT, 'report.json'), strict = false, shots: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i], equals = arg.indexOf('=');
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    const eqVal = equals < 0 ? undefined : arg.slice(equals + 1);
    const val = () => eqVal ?? argv[++i];
    if (flag === '--steps') steps = Math.max(1, Number.parseInt(val() ?? '', 10) || 40);
    else if (flag === '--seed') seed = Number.parseInt(val() ?? '', 10) || 1337;
    else if (flag === '--out') out = path.resolve(val() ?? out);
    else if (flag === '--strict') strict = true;
    else if (flag === '--shots') shots = path.join(UI_OUT, 'shots');
  }
  return { steps, seed, out, strict, shots };
}

export function createRng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const isExec = (p?: string): p is string => {
  if (!p) return false;
  try {
    const st = statSync(p);
    return st.isFile() && (st.mode & 0o111) !== 0;
  } catch { return false; }
};

const PW_SUFFIXES = [
  ['chrome-linux64', 'chrome'], ['chrome-linux', 'chrome'],
  ['chrome-headless-shell-linux64', 'chrome-headless-shell'], ['chrome-linux', 'headless_shell'],
  ['chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'],
  ['chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'],
];

export function findChromium() {
  for (const key of ['CHROMIUM_PATH', 'CHROME_PATH']) if (isExec(process.env[key])) return process.env[key]!;
  const roots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH, path.join(homedir(), '.cache', 'ms-playwright'),
    path.join(homedir(), 'Library', 'Caches', 'ms-playwright'), '/root/.cache/ms-playwright',
  ].filter((p): p is string => Boolean(p && existsSync(p)));
  for (const dir of roots) {
    let entries: string[];
    try { entries = readdirSync(dir); } catch { continue; }
    const sorted = entries
      .filter((e) => e.startsWith('chromium-') || e.startsWith('chromium_headless_shell-'))
      .sort((a, b) => Number(a.startsWith('chromium-')) - Number(b.startsWith('chromium-')) || b.localeCompare(a, undefined, { numeric: true }));
    for (const entry of sorted) {
      for (const parts of PW_SUFFIXES) {
        const candidate = path.join(dir, entry, ...parts);
        if (isExec(candidate)) return candidate;
      }
    }
  }
  for (const name of ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable']) {
    for (const dir of (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
      const full = path.join(dir, name);
      if (isExec(full)) return full;
    }
  }
  return null;
}

interface Events {
  'Page.loadEventFired': { timestamp: number };
  'Runtime.consoleAPICalled': { type: string; args: { value?: unknown; description?: string; type: string }[] };
  'Log.entryAdded': { entry: { level: string; text: string } };
  'Runtime.exceptionThrown': { exceptionDetails: { text: string; exception?: { description?: string } } };
  'Network.requestWillBeSent': { requestId: string; request: { url: string } };
  'Network.responseReceived': { requestId: string; response: { url: string; status: number } };
  'Network.loadingFailed': { requestId: string; canceled?: boolean; errorText: string };
}

class PortTimeout extends Error {}

export async function launchBrowser(executablePath: string) {
  try { return await launchOnce(executablePath); }
  catch (error) {
    if (!(error instanceof PortTimeout)) throw error;
    return launchOnce(executablePath);
  }
}

async function launchOnce(executablePath: string) {
  const shortTmp = process.platform !== 'win32' && tmpdir().length > 40 && existsSync('/tmp') ? '/tmp' : tmpdir();
  const userDataDir = mkdtempSync(path.join(shortTmp, 'cp-ui-'));
  const env = { ...process.env };
  delete env.DBUS_SESSION_BUS_ADDRESS;
  if (shortTmp === '/tmp') env.TMPDIR = shortTmp;
  const proc = spawn(executablePath, [
    path.basename(executablePath).includes('headless') ? '--headless' : '--headless=new',
    '--remote-debugging-port=0', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-extensions',
    '--disable-background-networking', '--no-first-run', '--no-default-browser-check',
    `--window-size=${DESKTOP.width},${DESKTOP.height}`, `--user-data-dir=${userDataDir}`, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'], env });

  const port = await new Promise<number>((resolve, reject) => {
    let buf = '', debugPort: number | null = null;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill('SIGKILL');
    }, 30_000);
    proc.stderr.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(buf);
      if (m && !debugPort && !timedOut) {
        debugPort = Number.parseInt(m[1], 10);
        clearTimeout(timer);
        resolve(debugPort);
      }
    });
    proc.once('exit', (code, signal) => {
      clearTimeout(timer);
      if (!debugPort) rmSync(userDataDir, { recursive: true, force: true, maxRetries: 3 });
      if (timedOut) return reject(new PortTimeout(`Chromium did not open a DevTools port within 30s.\n${buf.slice(-500)}`));
      if (!debugPort) reject(new Error(`Chromium exited early (code=${code}, signal=${signal}).\n${buf.slice(-500)}`));
    });
  });

  let target: { type: string; webSocketDebuggerUrl: string } | undefined;
  for (let i = 0; i < 30 && !target; i++) {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) });
    target = ((await res.json()) as { type: string; webSocketDebuggerUrl: string }[]).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (!target) await sleep(50);
  }
  if (!target) throw new Error('Chromium started, but no page target was found.');

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  const wsErr = (e: Event) => new Error(`CDP WebSocket error: ${('message' in e ? e.message : null) ?? 'connection failed'}`);
  await new Promise<void>((resolve, reject) => {
    const done = (err?: Error) => {
      clearTimeout(timer);
      return err ? reject(err) : resolve();
    };
    const timer = setTimeout(() => {
      try { ws.close(); } catch { /* closing */ }
      done(new Error(`CDP WebSocket did not open within ${CDP_TIMEOUT_MS}ms`));
    }, CDP_TIMEOUT_MS);
    ws.addEventListener('open', () => done(), { once: true });
    ws.addEventListener('error', (e) => done(wsErr(e)), { once: true });
    ws.addEventListener('close', () => done(new Error('CDP WebSocket closed before opening')), { once: true });
  });

  let nextId = 1, closedError: Error | null = null;
  const pending = new Map<number, { method: string; timer: ReturnType<typeof setTimeout>; resolve(r: unknown): void; reject(e: Error): void }>();
  const listeners = new Map<string, Set<(p: unknown) => void>>();
  const disconnects = new Set<(e: Error) => void>();
  const failAll = (err: Error) => {
    if (closedError) return;
    closedError = err;
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      pending.delete(id);
      p.reject(err);
    }
    for (const fn of [...disconnects]) {
      disconnects.delete(fn);
      fn(err);
    }
  };
  ws.addEventListener('close', (ev) => failAll(new Error(`CDP WebSocket closed (code=${ev.code}${ev.reason ? `, reason=${ev.reason}` : ''})`)));
  ws.addEventListener('error', (e) => failAll(wsErr(e)));
  proc.once('exit', (code, signal) => failAll(new Error(`Chromium exited unexpectedly (code=${code}, signal=${signal})`)));
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id) {
      const p = pending.get(msg.id);
      if (!p) return;
      clearTimeout(p.timer);
      pending.delete(msg.id);
      return msg.error ? p.reject(new Error(`CDP ${p.method}: ${msg.error.message}`)) : p.resolve(msg.result);
    }
    if (msg.method) for (const fn of [...(listeners.get(msg.method) ?? [])]) fn(msg.params);
  });

  const send = <T = unknown>(method: string, params = {}, timeoutMs = CDP_TIMEOUT_MS) => new Promise<T>((resolve, reject) => {
    if (closedError) return reject(closedError);
    if (ws.readyState !== WebSocket.OPEN) return reject(new Error(`CDP ${method}: WebSocket is not open (state=${ws.readyState})`));
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    pending.set(id, { resolve: (r) => resolve(r as T), reject, method, timer });
    try { ws.send(JSON.stringify({ id, method, params })); } catch (err) {
      clearTimeout(timer);
      pending.delete(id);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
  const on = <K extends keyof Events>(method: K, fn: (event: Events[K]) => void) => {
    const set = listeners.get(method) ?? listeners.set(method, new Set()).get(method)!;
    const wrapped = (params: unknown) => fn(params as Events[K]);
    set.add(wrapped);
    return () => { set.delete(wrapped); };
  };
  const waitForEvent = <K extends keyof Events>(method: K, timeoutMs = PAGE_LOAD_TIMEOUT_MS) => new Promise<Events[K]>((resolve, reject) => {
    if (closedError) return reject(closedError);
    const done = (err: Error | null, ev?: Events[K]) => {
      clearTimeout(timer);
      off();
      disconnects.delete(onDrop);
      return err ? reject(err) : resolve(ev!);
    };
    const onDrop = (err: Error) => done(err);
    const off = on(method, (ev) => done(null, ev));
    const timer = setTimeout(() => done(new Error(`CDP event ${method} timed out after ${timeoutMs}ms`)), timeoutMs);
    disconnects.add(onDrop);
  });
  const evaluate = async <T = unknown>(expression: string) => {
    const res = await send<{ exceptionDetails?: { text?: string; exception?: { description: string } }; result: { value: T } }>(
      'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(`Page eval error: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'evaluation failed'}`);
    return res.result.value;
  };
  const close = async () => {
    failAll(new Error('CDP browser closed'));
    try { ws.close(); } catch { /* closing */ }
    if (!proc.killed) {
      proc.kill('SIGTERM');
      await Promise.race([
        new Promise((resolve) => proc.once('exit', resolve)),
        sleep(2000).then(() => { if (!proc.killed) proc.kill('SIGKILL'); }),
      ]);
    }
    try { rmSync(userDataDir, { recursive: true, force: true }); } catch { /* cleanup */ }
  };
  return { send, on, waitForEvent, evaluate, close };
}
