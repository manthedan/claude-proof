import { verify as checkModel } from './solver-core.ts';
import type { CheckedModel, CheckResult, VerifyOptions } from './types.ts';

export { MAX_STATES, createSimulator, replay, narrate, exploreGraph, twinBranch, isProvenSound, stepActionIds } from './solver-core.ts';
export { findDistinguishingQuestion, checkVacuity } from './solver-diagnostics.ts';
export { applyEdits, describeEdit, bundleKey, findNewDeadActions, createRepairSoundnessCheck, proposeFix } from './repairs.ts';
export { topConjuncts, joinConjuncts, findSensitiveGuards, findAtomicFolds, checkSpecTeeth } from './probes.ts';

export function verify(input: unknown, opts: VerifyOptions & { skipValidation: true }): CheckedModel;
export function verify(input: unknown, opts?: VerifyOptions): CheckResult;
export function verify(input: unknown, opts?: VerifyOptions): CheckResult {
  return checkModel(input, opts);
}
