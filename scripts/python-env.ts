import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROBE = 'import importlib.util as u, json, sys; print(json.dumps({"version": sys.version.split()[0], **{m: u.find_spec(m) is not None for m in ("z3", "hypothesis", "pytest")}}))';

interface PythonInfo { python: string; version: string; source: string; z3: boolean; hypothesis: boolean; pytest: boolean }
let cached: PythonInfo | null | undefined;

export function findPython() {
  if (cached !== undefined) return cached;
  const candidates = [
    ...(process.env.PYTHON ? [{ python: process.env.PYTHON, source: '$PYTHON' }] : []),
    ...['.venv/bin/python', '.venv/Scripts/python.exe']
      .map((rel) => path.join(ROOT, rel))
      .filter((p) => existsSync(p))
      .map((python) => ({ python, source: 'project .venv' })),
    { python: 'python3', source: 'system python3' },
    { python: 'python', source: 'system python' },
  ];
  let best: PythonInfo | null = null;
  const score = (x: PythonInfo) => Number(x.z3) + Number(x.hypothesis && x.pytest);
  for (const c of candidates) {
    const r = spawnSync(c.python, ['-c', PROBE], { encoding: 'utf8', timeout: 15000 });
    if (r.status !== 0 || !r.stdout) continue;
    try {
      const found: PythonInfo = { ...c, ...JSON.parse(r.stdout.trim()) };
      if (!best || score(found) > score(best)) best = found;
      if (score(best) === 2) break;
    } catch { continue; }
  }
  return (cached = best);
}

export function runPython(
  py: { python: string },
  args: string[],
  { cwd, timeout = 180000, input, strippedEnv = false, killSignal }: {
    cwd?: string; timeout?: number; input?: string; strippedEnv?: boolean; killSignal?: NodeJS.Signals | number;
  } = {},
) {
  const baseEnv: NodeJS.ProcessEnv = strippedEnv
    ? {
        PYTHONDONTWRITEBYTECODE: '1', PYTHONHASHSEED: '0', PYTHONNOUSERSITE: '1',
        ...Object.fromEntries((['PATH', 'TMPDIR', 'HOME'] as const).filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]])),
      }
    : { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONHASHSEED: '0' };
  const r = spawnSync(py.python, args, {
    cwd, encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024, env: baseEnv,
    ...(input !== undefined ? { input } : {}),
    ...(killSignal !== undefined ? { killSignal } : {}),
  });
  return {
    ok: r.status === 0 && !r.error && !r.signal, status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '',
    timedOut: (r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT',
    error: r.error ? (r.error.message || String(r.error)) : null, signal: r.signal ?? null,
  };
}

export const describePython = (py: PythonInfo | null) =>
  py ? `Python ${py.version} (${py.source}): ${(['z3', 'hypothesis', 'pytest'] as const).map((m) => `${m} ${py[m] ? 'yes' : 'no'}`).join(', ')}` : 'no Python interpreter found';
