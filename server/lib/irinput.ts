import type { IR, VerifyOptions } from '../../shared/types.ts';
// Validation of IR documents posted by the browser. The IR is data, but it
// carries expressions, so it is always re-normalised and re-validated here
// before anything is done with it.
import { normalizeIR, validateIR, applyConfig } from '../../shared/ir.ts';
import { HttpError } from './http.ts';

export function readIR(body: Record<string, unknown>): IR {
  if (!body.ir || typeof body.ir !== 'object' || Array.isArray(body.ir)) throw new HttpError(400, 'invalid_request', '"ir" must be an object.');
  const ir = normalizeIR(body.ir);
  const check = validateIR(ir);
  if (!check.ok) {
    throw new HttpError(422, 'invalid_ir', 'The posted model does not validate.', { diagnostics: check.errors.slice(0, 20) });
  }
  const config = body.config && typeof body.config === 'object' ? body.config as Record<string, unknown> : {};
  const safe = {
    params: config.params && typeof config.params === 'object' ? config.params : undefined,
    assumptions: config.assumptions && typeof config.assumptions === 'object' ? config.assumptions : undefined,
    depth: Number.isInteger(config.depth) ? config.depth : undefined,
  };
  const applied = applyConfig(ir as IR, safe as VerifyOptions);
  const again = validateIR(applied);
  if (!again.ok) throw new HttpError(422, 'invalid_ir', 'The posted configuration does not validate.', { diagnostics: again.errors.slice(0, 20) });
  return applied;
}
