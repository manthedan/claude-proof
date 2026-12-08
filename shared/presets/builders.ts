export const cl = (texts: string[]) => texts.map((text, i) => ({ id: `c${i + 1}`, text }));
export const iv = (name: string, init: number, min: number, max: number, label: string, unit?: string) =>
  ({ name, type: 'int' as const, init, min, max, label, ...(unit ? { unit } : {}) });
export const bv = (name: string, init: boolean, label: string, clauseId?: string) => ({ name, type: 'bool' as const, init, label, ...(clauseId ? { clauseId } : {}) });
export const ev = (name: string, values: string[], init: string, label: string, clauseId?: string) => ({ name, type: 'enum' as const, values, init, label, ...(clauseId ? { clauseId } : {}) });
export const ip = (name: string, label: string, value: number, min: number, max: number, step: number, clauseId: string, unit?: string) =>
  ({ id: name, name, label, type: 'int' as const, value, min, max, step, clauseId, ...(unit ? { unit } : {}) });
export const bp = (name: string, label: string, value: boolean, clauseId: string) => ({ id: name, name, label, type: 'bool' as const, value, clauseId });
export const assume = (id: string, clauseId: string, label: string, question: string, yesLabel: string, noLabel: string, lean = true) =>
  ({ id, clauseId, label, question, yesLabel, noLabel, defaultState: 'unknown' as const, lean });
export const act = (id: string, label: string, clauseId: string, guardExpr: string, effects: [string, string][], description = '') =>
  ({ id, name: id, label, clauseId, guardExpr, effects: effects.map(([v, expr]) => ({ var: v, expr })), description });
export const inv = (id: string, name: string, kind: 'state' | 'step' | 'terminal', clauseId: string, expr: string, english: string) =>
  ({ id, name, kind, english, clauseId, expr });
export const ent = (id: string, label: string, role: string, vars: string[], row: number, col: number) => ({ id, label, role, vars, row, col });
export const edge = (actionId: string, from: string, to: string, label: string, kind: 'flow' | 'retry' = 'flow') => ({ actionId, from, to, label, kind });
