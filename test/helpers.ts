import assert from 'node:assert/strict';
import { normalizeIR, validateIR } from '../shared/ir.ts';
import { verify } from '../shared/solver.ts';
import type { IR, VerifyOptions } from '../shared/types.ts';

export function checked(input: unknown, options?: VerifyOptions) {
  const result = verify(input, options);
  assert.ok(result.ok, result.ok ? undefined : JSON.stringify(result.errors));
  return result;
}

export function fixture(raw: unknown): IR {
  const model = normalizeIR(raw);
  assert.deepEqual(validateIR(model).errors, []);
  return model as IR;
}

export function present<T>(value: T): NonNullable<T> {
  assert.ok(value !== null && value !== undefined, 'expected a value');
  return value;
}
