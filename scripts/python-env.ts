// Locate a Python interpreter and report which optional modules it has.
// Used by the test suite and by `npm run eval:local` to execute generated
// z3 / pytest code when the environment allows it, and to say so when not.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROBE = 'import importlib.util as u, json, sys; print(json.dumps({"version": sys.version.split()[0], **{m: u.find_spec(m) is not None for m in ("z3", "hypothesis", "pytest")}}))';

interface PythonInfo {
  python: string;
  version: string;
  source: string;
  z3: boolean;
  hypothesis: boolean;
  pytest: boolean;
}
let cached: PythonInfo | null | undefined;

/**
 * Returns { python, version, z3, hypothesis, pytest, source } for the most
 * capable interpreter found, or null when there is no Python at all.
 * Order: $PYTHON, the project's .venv, python3, python.
 */
export function findPython() {
  if (cached !== undefined) return cached;
  const candidates = [];
  if (process.env.PYTHON) candidates.push({ python: process.env.PYTHON, source: '$PYTHON' });
  for (const rel of ['.venv/bin/python', '.venv/Scripts/python.exe']) {
    const p = path.join(ROOT, rel);
    if (existsSync(p)) candidates.push({ python: p, source: 'project .venv' });
  }
  candidates.push({ python: 'python3', source: 'system python3' }, { python: 'python', source: 'system python' });

  let best: PythonInfo | null = null;
  for (const c of candidates) {
    const r = spawnSync(c.python, ['-c', PROBE], { encoding: 'utf8', timeout: 15000 });
    if (r.status !== 0 || !r.stdout) continue;
    let info;
    try { info = JSON.parse(r.stdout.trim()); } catch { continue; }
    const found: PythonInfo = { ...c, ...info };
    const score = (x: PythonInfo) => Number(x.z3) + Number(x.hypothesis && x.pytest);
    if (!best || score(found) > score(best)) best = found;
    if (score(best) === 2) break;
  }
  cached = best;
  return cached;
}

/** Run a Python command in `cwd`; returns { ok, status, stdout, stderr, timedOut, error, signal }. */
export function runPython(
  py: { python: string },
  args: string[],
  {
    cwd,
    timeout = 180000,
    input,
    strippedEnv = false,
    killSignal,
  }: {
    cwd?: string;
    timeout?: number;
    input?: string;
    strippedEnv?: boolean;
    killSignal?: NodeJS.Signals | number;
  } = {},
) {
  let env: NodeJS.ProcessEnv;
  if (strippedEnv) {
    env = {
      PYTHONDONTWRITEBYTECODE: '1',
      PYTHONHASHSEED: '0',
      PYTHONNOUSERSITE: '1',
    };
    if (process.env.PATH !== undefined) env.PATH = process.env.PATH;
    if (process.env.TMPDIR !== undefined) env.TMPDIR = process.env.TMPDIR;
    if (process.env.HOME !== undefined) env.HOME = process.env.HOME;
  } else {
    env = { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONHASHSEED: '0' };
  }
  const r = spawnSync(py.python, args, {
    cwd,
    encoding: 'utf8',
    timeout,
    maxBuffer: 16 * 1024 * 1024,
    env,
    ...(input !== undefined ? { input } : {}),
    ...(killSignal !== undefined ? { killSignal } : {}),
  });
  const errCode = (r.error as NodeJS.ErrnoException | undefined)?.code;
  const timedOut = errCode === 'ETIMEDOUT';
  const error = r.error ? (r.error.message || String(r.error)) : null;
  return {
    ok: r.status === 0 && !r.error && !r.signal,
    status: r.status,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    timedOut,
    error,
    signal: r.signal ?? null,
  };
}

export function describePython(py: PythonInfo | null) {
  if (!py) return 'no Python interpreter found';
  const mods = (['z3', 'hypothesis', 'pytest'] as const).map((m) => `${m} ${py[m] ? 'yes' : 'no'}`).join(', ');
  return `Python ${py.version} (${py.source}): ${mods}`;
}
