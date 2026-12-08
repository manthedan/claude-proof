import { verify } from '../shared/solver.ts';
import { Z3_SYMBOLIC_BUDGET_S, generateZ3 } from '../shared/codegen.ts';
import type { CheckedModel, InvariantVerdict, IR } from '../shared/types.ts';
import { findPython, runPython } from './python-env.ts';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { reconcile, type BackendResult, type ReconcileVerdict } from '../shared/algebra.ts';

export const MCP_Z3_TIMEOUT_MS = Z3_SYMBOLIC_BUDGET_S * 1000 + 10_000;

export function z3TimeoutMessage(timeout: number, worlds?: number) {
  const scope = worlds === undefined ? '' : ` across ${worlds} world${worlds === 1 ? '' : 's'}`;
  const advice = worlds !== undefined && worlds > 1 ? 'try settling open questions first' : 'try reducing depth or simplifying nested arithmetic or the state space';
  return `Z3 timed out after ${timeout / 1000}s${scope} — ${advice}.`;
}

export interface Z3Out {
  agrees?: boolean;
  verdicts: Record<string, ReconcileVerdict>;
  inductive?: Record<string, number>;
  horizon?: string[];
  depth_limited_worlds?: number;
  range_clipped_worlds?: number;
  strategies?: string[];
}

export const overallVerdict = (list: string[]): ReconcileVerdict =>
  (['broken', 'ambiguous', 'incomplete', 'bounded'] as const).find((k) => list.includes(k)) ?? 'proven';

export function runZ3InductiveCheck(ir: IR, timeout = MCP_Z3_TIMEOUT_MS) {
  const py = findPython();
  if (!py?.z3) return { available: false as const, reason: 'z3-solver is not installed.' };
  const dir = mkdtempSync(path.join(tmpdir(), 'claude-proof-z3-'));
  try {
    const verified = verify(ir);
    if (!verified.ok) throw new Error('Invalid IR');
    const worlds = verified.branches.length;
    writeFileSync(path.join(dir, 'model_z3.py'), generateZ3(ir, { verified }));
    const r = runPython(py, ['model_z3.py', '--inductive'], { cwd: dir, timeout });
    if (r.timedOut) return { available: true as const, ok: false as const, reason: z3TimeoutMessage(timeout, worlds) };
    const m = /^RESULT (.*)$/m.exec(r.stdout);
    if (!m) return { available: true as const, ok: false as const, reason: (r.stderr || r.stdout || 'Z3 returned no RESULT line.').slice(0, 400) };
    return { available: true as const, ok: true as const, exitedCleanly: r.ok, out: JSON.parse(m[1]) as Z3Out };
  } catch (err) {
    return { available: true as const, ok: false as const, reason: err instanceof Error ? err.message : String(err) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function reconcileZ3(result: CheckedModel, invariant: InvariantVerdict | null, z3: BackendResult, jsExhaustive: boolean) {
  const status = invariant?.status ?? result.verdict;
  const broken = invariant ? [invariant] : result.invariants.filter((v) => v.status === 'broken');
  const partiallyBroken = status === 'broken' && broken.length > 0 && broken.every((v) => v.brokenIn < v.branches)
    && !result.assumptionsTruncated && !result.rangeClipped && !result.hasEvalErrors;
  return reconcile([{
    backend: 'js-bfs', verdict: status as ReconcileVerdict, basis: jsExhaustive ? 'exhaustive' : 'bounded',
    ...(partiallyBroken ? { partiallyBroken: true } : {}),
    ...(invariant?.violation ? { witness: invariant.violation.steps } : {}),
  }, z3]);
}

export function reconcileZ3Outcome(result: CheckedModel, out: Z3Out, { inductiveOnly = false } = {}) {
  const z3Bounded = Boolean(out.horizon?.includes('recorded') || (out.depth_limited_worlds ?? 0) > 0 || (out.range_clipped_worlds ?? 0) > 0);
  const jsExhaustive = result.exhaustive && !result.rangeClipped && !result.hasEvalErrors;
  const statuses = result.invariants.map((inv) => {
    const z3v = out.verdicts?.[inv.id];
    const isInd = Boolean(out.inductive && Object.hasOwn(out.inductive, inv.id));
    if (!z3v || inv.status === 'error' || (inductiveOnly && !isInd)) return inv.status as string;
    return reconcileZ3(result, inv, {
      backend: isInd ? 'z3-kinduction' : 'z3-bmc', verdict: z3v, basis: isInd ? 'inductive' : z3Bounded ? 'bounded' : 'exhaustive',
    }, jsExhaustive).verdict;
  });
  let verdict: string;
  if (statuses.includes('disagreement')) verdict = 'disagreement';
  else if (!inductiveOnly && (statuses.includes('error') || result.hasEvalErrors)) verdict = statuses.includes('broken') ? 'broken' : 'error';
  else {
    const z3Overall = overallVerdict(statuses);
    const anyInd = Boolean(out.inductive && Object.keys(out.inductive).length > 0);
    const basis = inductiveOnly ? (z3Overall === 'proven' || z3Overall === 'ambiguous' ? 'inductive' : 'bounded') : (anyInd ? 'inductive' : z3Bounded ? 'bounded' : 'exhaustive');
    verdict = reconcileZ3(result, null, { backend: inductiveOnly || anyInd ? 'z3-kinduction' : 'z3-bmc', verdict: z3Overall, basis }, jsExhaustive).verdict;
  }
  return { statuses, verdict };
}
