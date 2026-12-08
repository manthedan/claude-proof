import { checkVacuity, findDistinguishingQuestion, verify } from '../../shared/solver.ts';
import type { IR } from '../../shared/types.ts';

export function checkMcpModel(ir: IR) {
  const { result: checked, issues } = checkVacuity(ir);
  const result = checked ?? verify(ir);
  return { result, issues, question: findDistinguishingQuestion(ir, {}, result) };
}
