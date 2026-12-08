// Pure UI verdict reconciliation combining JS BFS results with a matching-hash Z3 receipt.
import type { CheckedModel, InvariantVerdict, Verdict } from '../shared/types.ts';
import { isProvenSound } from '../shared/solver.ts';
import type { Z3Receipt } from './machines.ts';

export type EffectiveVerdict = Verdict | 'disagreement';

export const receiptHasDisagreement = (receipt: Z3Receipt | null): boolean => Boolean(
  receipt && (receipt.agrees === false || receipt.reconciled === 'disagreement'
    || receipt.invariants.some((x) => x.agrees === false || x.reconciled === 'disagreement')),
);

export function resolveInvStatus(v: InvariantVerdict, receipt: Z3Receipt | null): EffectiveVerdict {
  const z = receipt?.invariants.find((x) => x.id === v.id) ?? null;
  if (z) {
    if (z.reconciled === 'disagreement' || z.agrees === false) return 'disagreement';
    if (z.reconciled === 'broken') return 'broken';
    if ((v.status === 'bounded' || v.status === 'incomplete') && z.reconciled === 'proven') return 'proven';
    if (z.reconciled === 'ambiguous' && (v.status === 'bounded' || v.status === 'incomplete' || v.status === 'broken')) return 'ambiguous';
  }
  return v.status;
}

export function resolveEffectiveVerdict(result: CheckedModel | null, receipt: Z3Receipt | null): EffectiveVerdict | null {
  if (!result?.ok) return null;
  if (receiptHasDisagreement(receipt)) return 'disagreement';
  const list = result.invariants.map((v) => resolveInvStatus(v, receipt));
  if (list.includes('disagreement')) return 'disagreement';
  const worst = (['broken', 'error', 'ambiguous', 'incomplete', 'bounded'] as const).find((k) => list.includes(k));
  return worst ?? (isProvenSound(result) || (list.length > 0 && list.every((st) => st === 'proven')) ? 'proven' : result.verdict);
}
