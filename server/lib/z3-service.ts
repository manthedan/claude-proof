import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { aborted } from 'node:util';
import { Worker } from 'node:worker_threads';
import { applyConfig, normalizeIR, validateIR, validateParamOverrides, validateRawIRContainers } from '../../shared/ir.ts';
import type { CheckedModel, Diagnostic, IR, Reading, VerifyOptions } from '../../shared/types.ts';
import { MCP_Z3_TIMEOUT_MS, z3TimeoutMessage, reconcileZ3, reconcileZ3Outcome, type Z3Out } from '../../scripts/z3-runner.ts';
import type { Z3WorkerOutput } from './z3-worker.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PROBE = 'import importlib.util as u, json, sys; print(json.dumps({"version": sys.version.split()[0], **{m: u.find_spec(m) is not None for m in ("z3", "hypothesis", "pytest")}}))';
const MAX_CONCURRENT = 2;
const MAX_QUEUE = 4;
const MAX_CACHE = 128;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

export interface PythonEnvInfo {
  python: string;
  version: string;
  source: string;
  z3: boolean;
  hypothesis: boolean;
  pytest: boolean;
}

export interface Z3InvariantSummary {
  id: string;
  name: string;
  jsStatus: string;
  z3Status: string | null;
  reconciled: string;
  basis: string;
  inductiveK: number | null;
  agrees: boolean;
}

export interface Z3VerifySuccess {
  ok: true;
  cached: boolean;
  agrees: boolean;
  horizon: string[];
  strategies: string[];
  inductive: Record<string, number>;
  reconciled: string;
  invariants: Z3InvariantSummary[];
  ms: number;
}

export interface Z3VerifyFailure {
  ok: false;
  error: 'z3_unavailable' | 'busy' | 'invalid_ir' | 'z3_timeout' | 'aborted' | 'z3_error';
  message: string;
  diagnostics?: Diagnostic[];
}

type ModelCheck = NonNullable<Extract<Z3WorkerOutput, { ok: true }>['modelCheck']>;
export type Z3VerifyResult = (Z3VerifySuccess | Z3VerifyFailure) & { modelCheck?: ModelCheck };

export interface RunZ3Options {
  includeModelCheck?: boolean;
  assume?: Record<string, Reading>;
  assumptions?: Record<string, Reading>;
  params?: Record<string, number | boolean>;
  depth?: number;
  timeoutMs?: number;
  signal?: AbortSignal | null;
}

interface SpawnResult {
  ok: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}

function killTree(child: ReturnType<typeof spawn>): boolean {
  if (child.killed && child.exitCode !== null) return false;
  if (process.platform !== 'win32' && child.pid) {
    try {
      process.kill(-child.pid, 'SIGKILL');
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ESRCH') return false;
    }
  }
  try {
    return child.kill('SIGKILL');
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== 'ESRCH' ? false : false;
  }
}

function spawnAsync(
  command: string,
  args: string[],
  { cwd, timeoutMs, signal, env }: { cwd?: string; timeoutMs: number; signal?: AbortSignal | null; env?: NodeJS.ProcessEnv },
): Promise<SpawnResult> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      return resolve({ ok: false, code: null, signal: null, stdout: '', stderr: '', timedOut: false, aborted: true });
    }
    const child = spawn(command, args, {
      cwd,
      detached: process.platform !== 'win32',
      env: env ?? { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONHASHSEED: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const outChunks: Buffer[] = [], errChunks: Buffer[] = [];
    let outBytes = 0, errBytes = 0, settled = false, timedOut = false, aborted = false;

    const finish = (code: number | null, sig: NodeJS.Signals | null, errMsg?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8') || errMsg || '';
      resolve({ ok: code === 0 && !sig && !timedOut && !aborted && !errMsg, code, signal: sig, stdout, stderr, timedOut, aborted });
    };

    const onAbort = () => {
      aborted = true;
      killTree(child);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (outBytes < MAX_OUTPUT_BYTES) {
        outChunks.push(chunk);
        outBytes += chunk.length;
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (errBytes < MAX_OUTPUT_BYTES) {
        errChunks.push(chunk);
        errBytes += chunk.length;
      }
    });
    child.on('error', (err) => finish(null, null, err.message));
    child.on('close', (code, sig) => finish(code, sig));
  });
}

let cachedPythonPromise: Promise<PythonEnvInfo | null> | undefined;
let pythonOverride: PythonEnvInfo | null | undefined;

async function probePythonEnv(): Promise<PythonEnvInfo | null> {
  const candidates = [
    ...(process.env.PYTHON ? [{ python: process.env.PYTHON, source: '$PYTHON' }] : []),
    ...['.venv/bin/python', '.venv/Scripts/python.exe']
      .map((rel) => path.join(ROOT, rel))
      .filter((p) => existsSync(p))
      .map((python) => ({ python, source: 'project .venv' })),
    { python: 'python3', source: 'system python3' },
    { python: 'python', source: 'system python' },
  ];
  let best: PythonEnvInfo | null = null;
  const score = (x: PythonEnvInfo) => Number(x.z3) + Number(x.hypothesis && x.pytest);
  for (const c of candidates) {
    const r = await spawnAsync(c.python, ['-c', PROBE], { timeoutMs: 10_000 });
    if (!r.ok || !r.stdout) continue;
    try {
      const found: PythonEnvInfo = { ...c, ...JSON.parse(r.stdout.trim()) };
      if (!best || score(found) > score(best)) best = found;
      if (score(best) === 2) break;
    } catch {
      continue;
    }
  }
  return best;
}

export function detectPythonEnv(): Promise<PythonEnvInfo | null> {
  if (pythonOverride !== undefined) return Promise.resolve(pythonOverride);
  return (cachedPythonPromise ??= probePythonEnv());
}

export async function isZ3Available(): Promise<boolean> {
  return Boolean((await detectPythonEnv())?.z3);
}

export function setZ3PythonOverride(info: PythonEnvInfo | null | undefined) {
  pythonOverride = info;
}

let activeJobs = 0;
const waiters: Array<{ grant: () => void; cancel: (reason: 'aborted') => void; cleanup: () => void }> = [];

function acquireSlot(signal?: AbortSignal | null): Promise<'acquired' | 'busy' | 'aborted'> {
  if (signal?.aborted) return Promise.resolve('aborted');
  if (activeJobs < MAX_CONCURRENT) {
    activeJobs++;
    return Promise.resolve('acquired');
  }
  if (waiters.length >= MAX_QUEUE) return Promise.resolve('busy');
  return new Promise((resolve) => {
    const onAbort = () => {
      const idx = waiters.indexOf(entry);
      if (idx >= 0) waiters.splice(idx, 1);
      resolve('aborted');
    };
    const entry = {
      grant: () => {
        signal?.removeEventListener('abort', onAbort);
        activeJobs++;
        resolve('acquired');
      },
      cancel: () => {
        signal?.removeEventListener('abort', onAbort);
        resolve('aborted');
      },
      cleanup: () => signal?.removeEventListener('abort', onAbort),
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    waiters.push(entry);
  });
}

function releaseSlot() {
  activeJobs = Math.max(0, activeJobs - 1);
  const next = waiters.shift();
  if (next) next.grant();
}

type CacheEntry = Omit<Z3VerifySuccess, 'cached' | 'ms'>;
const lruCache = new Map<string, CacheEntry>();

export function clearZ3Cache() {
  lruCache.clear();
}

function cacheGet(key: string): CacheEntry | undefined {
  const hit = lruCache.get(key);
  if (!hit) return undefined;
  lruCache.delete(key);
  lruCache.set(key, hit);
  return hit;
}

function cacheSet(key: string, value: CacheEntry) {
  lruCache.delete(key);
  lruCache.set(key, value);
  if (lruCache.size > MAX_CACHE) {
    const oldest = lruCache.keys().next().value;
    if (oldest !== undefined) lruCache.delete(oldest);
  }
}

export function z3CacheKey(ir: unknown, opts: { assumptions?: Record<string, Reading>; params?: Record<string, number | boolean>; depth?: number }) {
  return createHash('sha256')
    .update(JSON.stringify(normalizeIR(ir)))
    .update(JSON.stringify({ assumptions: opts.assumptions ?? null, params: opts.params ?? null, depth: opts.depth ?? null }))
    .digest('hex');
}

const WORKER_URL = new URL('./z3-worker.ts', import.meta.url);
type MkdtempFn = (prefix: string) => Promise<string>;
let mkdtempImpl: MkdtempFn = mkdtemp;

export function setZ3MkdtempOverride(fn: MkdtempFn | undefined) {
  mkdtempImpl = fn ?? mkdtemp;
}

type WorkerPrepResult =
  | Extract<Z3WorkerOutput, { ok: true }>
  | { ok: false; kind: 'invalid_ir'; errors: Diagnostic[] }
  | { ok: false; kind: 'aborted' | 'timeout' | 'error'; message: string };

function prepareZ3InWorker(
  ir: IR,
  scriptPath: string | null,
  includeModelCheck: boolean,
  timeoutMs: number,
  signal?: AbortSignal | null,
): Promise<WorkerPrepResult> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({ ok: false, kind: 'aborted', message: 'Z3 verification was canceled.' });
    const worker = new Worker(WORKER_URL, { workerData: { ir, scriptPath, includeModelCheck } });
    let settled = false;
    const finish = (res: WorkerPrepResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(res);
    };
    const onAbort = () => {
      void worker.terminate().catch(() => null);
      finish({ ok: false, kind: 'aborted', message: 'Z3 verification was canceled.' });
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      void worker.terminate().catch(() => null);
      finish({ ok: false, kind: 'timeout', message: 'Z3 verification timed out.' });
    }, timeoutMs);
    timer.unref?.();
    worker.once('message', (msg: Z3WorkerOutput) => {
      finish(msg.ok ? msg : { ok: false, kind: 'invalid_ir', errors: msg.errors });
    });
    worker.once('error', (err) => {
      finish({ ok: false, kind: 'error', message: err instanceof Error ? err.message : String(err) });
    });
    worker.once('exit', (code) => {
      if (!settled) {
        finish({ ok: false, kind: 'error', message: `Z3 worker exited unexpectedly (code ${code}).` });
      }
    });
  });
}

export async function runZ3Async(rawIr: unknown, opts: RunZ3Options = {}): Promise<Z3VerifyResult> {
  const started = Date.now();
  const totalBudget = opts.timeoutMs ?? MCP_Z3_TIMEOUT_MS;
  const deadlineMs = started + totalBudget;
  const remaining = () => deadlineMs - Date.now();
  const timeout = (): Z3VerifyFailure => ({ ok: false, error: 'z3_timeout', message: z3TimeoutMessage(totalBudget) });
  const assumptions = opts.assumptions ?? opts.assume;
  const verifyOpts: VerifyOptions = {
    ...(assumptions ? { assumptions } : {}),
    ...(opts.params ? { params: opts.params } : {}),
    ...(Number.isInteger(opts.depth) ? { depth: opts.depth } : {}),
  };

  const containerErrors = validateRawIRContainers(rawIr);
  if (containerErrors.length) {
    return { ok: false, error: 'invalid_ir', message: 'The posted model has malformed IR containers.', diagnostics: containerErrors.slice(0, 20) };
  }

  const normalized = normalizeIR(rawIr);
  const baseCheck = validateIR(normalized);
  if (!baseCheck.ok || normalized.vars.length === 0) {
    const diagnostics = baseCheck.ok
      ? [{ path: 'vars', code: 'empty', message: 'Model must define at least one state variable.' }]
      : baseCheck.errors.slice(0, 20);
    return { ok: false, error: 'invalid_ir', message: 'The posted model does not validate.', diagnostics };
  }
  const paramErrors = validateParamOverrides(normalized as IR, verifyOpts.params);
  if (paramErrors.length) {
    return { ok: false, error: 'invalid_ir', message: 'Invalid parameter overrides.', diagnostics: paramErrors.slice(0, 20) };
  }
  const applied = applyConfig(normalized as IR, verifyOpts);
  const effCheck = validateIR(applied);
  if (!effCheck.ok || applied.vars.length === 0) {
    return { ok: false, error: 'invalid_ir', message: 'The configured model does not validate.', diagnostics: effCheck.errors.slice(0, 20) };
  }

  const key = z3CacheKey(applied, {});
  const cached = cacheGet(key);
  if (cached && !opts.includeModelCheck) {
    return { ...cached, cached: true, ms: 0 };
  }

  const budgetLeft = remaining();
  if (budgetLeft <= 0) return timeout();
  const deadline = AbortSignal.timeout(budgetLeft);
  const signal = opts.signal ? AbortSignal.any([opts.signal, deadline]) : deadline;
  const interrupted = (): Z3VerifyFailure => deadline.aborted || remaining() <= 0 ? timeout()
    : { ok: false, error: 'aborted', message: 'Z3 verification was canceled.' };
  const stop = aborted(signal, opts);
  const py = await Promise.race([detectPythonEnv(), stop]);
  if (signal.aborted || remaining() <= 0) return interrupted();
  if (!py?.z3 && !opts.includeModelCheck) {
    return { ok: false, error: 'z3_unavailable', message: 'Z3 solver is not installed or available on this server.' };
  }

  const slot = await acquireSlot(signal);
  if (slot === 'busy') {
    return { ok: false, error: 'busy', message: 'Z3 verification queue is full. Try again shortly.' };
  }
  if (slot === 'aborted') return interrupted();

  let dir: string | null = null;
  try {
    if (remaining() <= 0) return timeout();
    const cachedAfterWait = cacheGet(key);
    if (cachedAfterWait && !opts.includeModelCheck) {
      return { ...cachedAfterWait, cached: true, ms: 0 };
    }
    if (signal.aborted) return interrupted();
    if (!cachedAfterWait && py?.z3) {
      const createDir = mkdtempImpl(path.join(tmpdir(), 'claude-proof-z3-')).then(async path => {
        if (signal.aborted) await rm(path, { recursive: true, force: true });
        else dir = path;
      });
      await Promise.race([createDir, stop]);
    }
    const prepMs = remaining();
    if (signal.aborted || prepMs <= 0) return interrupted();
    const prep = await prepareZ3InWorker(applied, dir && path.join(dir, 'model_z3.py'), Boolean(opts.includeModelCheck), prepMs, signal);
    if (!prep.ok) {
      if (prep.kind === 'aborted') return interrupted();
      if (prep.kind === 'timeout') return { ok: false, error: 'z3_timeout', message: z3TimeoutMessage(totalBudget) };
      if (prep.kind === 'invalid_ir') {
        return { ok: false, error: 'invalid_ir', message: 'The model could not be checked.', diagnostics: prep.errors.slice(0, 20) };
      }
      return { ok: false, error: 'z3_error', message: prep.message };
    }
    const { jsResult, modelCheck } = prep;
    if (cachedAfterWait) return { ...cachedAfterWait, modelCheck, cached: true, ms: 0 };
    if (!py?.z3 || !dir) return { ok: false, modelCheck, error: 'z3_unavailable', message: 'Z3 solver is not installed or available on this server.' };
    const executionMs = remaining();
    if (executionMs <= 0) {
      return { ok: false, modelCheck, error: 'z3_timeout', message: z3TimeoutMessage(totalBudget, jsResult.branches.length) };
    }
    const r = await spawnAsync(py.python, ['model_z3.py', '--inductive'], {
      cwd: dir,
      timeoutMs: executionMs,
      signal,
    });
    if (r.aborted) return { ...interrupted(), modelCheck };
    if (r.timedOut) return { ok: false, modelCheck, error: 'z3_timeout', message: z3TimeoutMessage(totalBudget, jsResult.branches.length) };
    const m = /^RESULT (.*)$/m.exec(r.stdout);
    if (!m) {
      return { ok: false, modelCheck, error: 'z3_error', message: (r.stderr || r.stdout || 'Z3 returned no RESULT line.').slice(0, 400) };
    }
    const out = JSON.parse(m[1]) as Z3Out;
    const entry = z3Receipt(jsResult, out);
    cacheSet(key, entry);
    return { ...entry, modelCheck, cached: false, ms: Date.now() - started };
  } catch (err) {
    return { ok: false, error: 'z3_error', message: err instanceof Error ? err.message : String(err) };
  } finally {
    releaseSlot();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => null);
  }
}

export function z3Receipt(jsResult: CheckedModel, out: Z3Out): CacheEntry {
  const z3Bounded = Boolean(out.horizon?.includes('recorded') || (out.depth_limited_worlds ?? 0) > 0 || (out.range_clipped_worlds ?? 0) > 0);
  const jsExhaustive = jsResult.exhaustive && !jsResult.rangeClipped && !jsResult.hasEvalErrors;
  const overall = reconcileZ3Outcome(jsResult, out);

  const invariants: Z3InvariantSummary[] = jsResult.invariants.map((inv) => {
    const z3v = out.verdicts?.[inv.id];
    const isInd = Boolean(out.inductive && Object.hasOwn(out.inductive, inv.id));
    const z3Basis = isInd ? 'inductive' : z3Bounded ? 'bounded' : 'exhaustive';
    if (!z3v || inv.status === 'error') {
      return {
        id: inv.id, name: inv.name, jsStatus: inv.status, z3Status: z3v ?? null,
        reconciled: inv.status, basis: jsExhaustive ? 'exhaustive' : 'bounded',
        inductiveK: isInd ? out.inductive![inv.id] : null, agrees: inv.status !== 'error' && Boolean(z3v),
      };
    }
    const rec = reconcileZ3(jsResult, inv, {
      backend: isInd ? 'z3-kinduction' : 'z3-bmc', verdict: z3v, basis: z3Basis,
    }, jsExhaustive);
    return {
      id: inv.id, name: inv.name, jsStatus: inv.status, z3Status: z3v,
      reconciled: rec.verdict, basis: isInd ? 'inductive' : (rec.verdict === 'proven' && jsExhaustive ? 'exhaustive' : z3Basis),
      inductiveK: isInd ? out.inductive![inv.id] : null, agrees: rec.verdict !== 'disagreement',
    };
  });

  const agrees = overall.verdict !== 'disagreement' && out.agrees !== false && invariants.every((x) => x.agrees);
  return {
    ok: true,
    agrees,
    horizon: out.horizon ?? [],
    strategies: out.strategies ?? [],
    inductive: out.inductive ?? {},
    reconciled: overall.verdict,
    invariants,
  };
}
