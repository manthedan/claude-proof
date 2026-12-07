import type { IR, VerifyOptions } from '../types.ts';
// All built-in presets, written purely in the shared IR. Nothing here is
// special-cased anywhere else: the solver, canvas and code generator treat a
// preset exactly like a spec compiled live from plain English.
import { normalizeIR } from '../ir.ts';
import payments from './payments.ts';
import iam from './iam.ts';
import benefits from './benefits.ts';
import accounting from './accounting.ts';
import contract from './contract.ts';

export const PRESETS = [payments, iam, benefits, accounting, contract].map(normalizeIR) as IR[];

export const PRESET_GROUPS = {
  primary: PRESETS.filter((p) => p.group === 'primary').map((p) => p.id),
  secondary: PRESETS.filter((p) => p.group === 'secondary').map((p) => p.id),
};

type PresetId = typeof payments.id | typeof iam.id | typeof benefits.id | typeof accounting.id | typeof contract.id;
export function getPreset(id: PresetId): IR;
export function getPreset(id: string): IR | null;
export function getPreset(id: string): IR | null {
  const p = PRESETS.find((x) => x.id === id);
  return p ? JSON.parse(JSON.stringify(p)) : null;
}

/** The first suggested fix of a preset as solver overrides: its "fixed twin". */
export function fixedOverrides(preset: IR) {
  const fix = preset.suggestedFixes?.[0];
  const out: Required<Pick<VerifyOptions, 'params' | 'assumptions'>> = { params: {}, assumptions: {} };
  for (const e of fix?.edits ?? []) {
    if (e.kind === 'param') out.params[e.name] = e.value;
    if (e.kind === 'assumption') out.assumptions[e.id] = e.value;
  }
  return out;
}
