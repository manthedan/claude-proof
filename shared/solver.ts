import { verify as checkModel } from './solver-core.ts';
import type { CheckedModel, CheckResult, VerifyOptions } from './types.ts';

export { MAX_STATES } from './solver-core.ts';
export { createSimulator, replay, narrate, exploreGraph } from './simulation.ts';
export { findDistinguishingQuestion, checkVacuity } from './solver-diagnostics.ts';
export { topConjuncts, joinConjuncts, findSensitiveGuards, findAtomicFolds, checkSpecTeeth } from './probes.ts';
export { applyEdits, describeEdit, bundleKey, findNewDeadActions, proposeFix } from './repairs.ts';

export function verify(input: unknown, opts: VerifyOptions & { skipValidation: true }): CheckedModel;
export function verify(input: unknown, opts?: VerifyOptions): CheckResult;
export function verify(input: unknown, opts?: VerifyOptions): CheckResult {
  return checkModel(input, opts);
}
