import { Z3_SYMBOLIC_BUDGET_S, generateZ3 } from '../shared/codegen.ts';
import type { CheckedModel, InvariantVerdict, IR } from '../shared/types.ts';
import { findPython, runPython } from './python-env.ts';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { reconcile, type BackendResult, type ReconcileVerdict } from '../shared/algebra.ts';

// Keep the MCP subprocess timeout safely above model_z3.py's internal SYMBOLIC_BUDGET_S
// so Z3 can finish its symbolic budget and fall back to explicit mode cleanly.
export const MCP_Z3_TIMEOUT_MS = Z3_SYMBOLIC_BUDGET_S * 1000 + 10_000;

export function runZ3InductiveCheck(ir: IR, timeout = MCP_Z3_TIMEOUT_MS) {
  const py = findPython();
  if (!py?.z3) return { available: false as const, reason: 'z3-solver is not installed.' };
  const dir = mkdtempSync(path.join(tmpdir(), 'claude-proof-z3-'));
  try {
    writeFileSync(path.join(dir, 'model_z3.py'), generateZ3(ir));
    const r = runPython(py, ['model_z3.py', '--inductive'], { cwd: dir, timeout });
    const m = /^RESULT (.*)$/m.exec(r.stdout);
    if (!m) return { available: true as const, ok: false as const, reason: (r.stderr || r.stdout || 'Z3 returned no RESULT line.').slice(0, 400) };
    const out = JSON.parse(m[1]) as {
      agrees?: boolean;
      verdicts: Record<string, ReconcileVerdict>;
      inductive?: Record<string, number>;
      horizon?: string[];
      depth_limited_worlds?: number;
      range_clipped_worlds?: number;
    };
    return { available: true as const, ok: true as const, exitedCleanly: r.ok, out };
  } catch (err) {
    return { available: true as const, ok: false as const, reason: err instanceof Error ? err.message : String(err) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Reconcile one invariant, or the aggregate when invariant is omitted. Only
 * partial failures from untainted assumption branches may be upgraded. */
export function reconcileZ3(
  result: CheckedModel, invariant: InvariantVerdict | null, z3: BackendResult,
  jsExhaustive: boolean,
) {
  const status = invariant?.status ?? result.verdict;
  const broken = invariant ? [invariant] : result.invariants.filter(v => v.status === 'broken');
  const partiallyBroken = status === 'broken' && broken.length > 0
    && broken.every(v => v.brokenIn < v.branches)
    && !result.assumptionsTruncated && !result.rangeClipped && !result.hasEvalErrors;
  return reconcile([{
    backend: 'js-bfs', verdict: status as ReconcileVerdict,
    basis: jsExhaustive ? 'exhaustive' : 'bounded',
    ...(partiallyBroken ? { partiallyBroken: true } : {}),
    ...(invariant?.violation ? { witness: invariant.violation.steps } : {}),
  }, z3]);
}
