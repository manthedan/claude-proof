// The open spec's live open-problem tally and model warnings: computed once per configuration, read by Spec, Audit, and the header.
import { checkVacuity } from '../shared/solver.ts';
import { tallyOpenProblems, describeOpenProblems, describeUntested, type OpenProblems } from '../shared/codegen.ts';
import { activeIR, S, configSig } from './state.ts';

let memo: { key: string; issues: ReturnType<typeof checkVacuity>['issues'] } | null = null;

/** Model warnings for the current values: which guarantees hold only vacuously, which merely repeat a rule's own condition. */
export function liveWarnings() {
  const ir = activeIR(), key = `${S.specId}|${configSig(ir)}`;
  if (memo?.key !== key) memo = { key, issues: checkVacuity(ir, { probeBudget: 0 }).issues };
  return memo.issues;
}

/** The same tally the hand-off files state, so every screen names one count. Null while the rules cannot be checked. */
export const liveProblems = (): OpenProblems | null => (S.result?.ok ? tallyOpenProblems(activeIR(), S.result, { issues: liveWarnings() }, S.provenance) : null);

const sentence = (s: string) => (s ? `${s[0].toUpperCase()}${s.slice(1)}.` : '');
/** On-screen wording of a tally: the blocking count with its breakdown, then what was not stress-tested (never blocking). */
export const problemLines = (p: OpenProblems) => ({
  open: p.total ? sentence(describeOpenProblems(p, 'guarantee')) : '',
  untested: p.untested ? sentence(`${describeUntested(p, 'guarantee')}${p.total ? ' (not blocking)' : ''}`) : '',
});
