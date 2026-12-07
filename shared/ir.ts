import type { IR, Value, Reading, DiagramDef, Diagnostic, VarDef, ValidationResult, VerifyOptions } from './types.ts';
import type { Expression } from './expr.ts';
// Declarative transition-system IR: schema, normalisation and deterministic
// validation. Every preset and every live-compiled spec goes through this file.
//
//   vars        state variables (int | bool | enum) with bounded domains
//   params      tunable constants the spec text mentions (limits, rates, flags)
//   assumptions questions the text leaves open: yes | no | unknown
//   actions     guarded simultaneous assignments
//   invariants  state | step | terminal properties
//
// Expressions may reference vars, params (by name) and assumptions (by id, as
// booleans). Step invariants additionally see prev_<var>, next_<var> and
// `action` (the id of the action taken); a bare <var> there means the
// post-state value.

import { check, parse, walk, evalExprExact, RESERVED_WORDS, ExprError } from './expr.ts';

export const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,47}$/;
export const MAX_BRANCH_ASSUMPTIONS = 6;
export const DEFAULT_DEPTH = 10;
export const LIMITS = Object.freeze({
  vars: 16, params: 16, assumptions: 10, actions: 24, invariants: 20,
  clauses: 60, effects: 16, enumValues: 16, depthMin: 1, depthMax: 40, intSpan: 1_000_000,
});

interface NormalizedVariable {
  name: string; label: string; type: string; init?: unknown; min?: number; max?: number;
  values?: string[]; unit?: string; clauseId?: string;
}
interface NormalizedParameter {
  id: string; name: string; label: string; type: string; clauseId: string;
  value?: unknown; min?: unknown; max?: unknown; step?: number; unit?: string;
}
const isBoolean = (value: unknown): boolean => typeof value === 'boolean';
const safeInteger = (value: unknown): value is number => Number.isSafeInteger(value);

const VAR_TYPES = ['int', 'bool', 'enum'];
const PARAM_TYPES = ['int', 'bool'];
const INV_KINDS = ['state', 'step', 'terminal'];
const ASSUME_STATES = ['unknown', 'yes', 'no'];

const str = { type: 'string' };
const int = { type: 'integer' };
const obj = <P extends Record<string, object>>(properties: P) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const arr = <T extends object>(items: T) => ({ type: 'array', items });

/**
 * JSON schema handed to the model as a structured-output format. It is kept
 * strictly flat with zero optional fields and no unions, numeric bounds or
 * recursion, so its compiled grammar stays inside Anthropic's supported
 * structured-output limit. Typed values (var init, param value) travel as
 * strings and are coerced by normalizeIR().
 */
export const WIRE_SCHEMA = obj({
  title: str,
  domain: str,
  summary: str,
  depth: int,
  sourceClauses: arr(obj({ id: str, text: str })),
  unsupportedClauses: arr(obj({ clauseId: str, text: str, reason: str })),
  vars: arr(obj({
    name: str, type: { type: 'string', enum: VAR_TYPES }, init: str,
    min: int, max: int, values: arr(str), label: str, clauseId: str,
  })),
  params: arr(obj({
    name: str, label: str, type: { type: 'string', enum: PARAM_TYPES }, value: str,
    min: int, max: int, step: int, unit: str, clauseId: str,
  })),
  assumptions: arr(obj({
    id: str, clauseId: str, label: str, question: str, yesLabel: str, noLabel: str, lean: { type: 'boolean' },
  })),
  actions: arr(obj({
    id: str, label: str, clauseId: str, guardExpr: str,
    effects: arr(obj({ var: str, expr: str })), description: str,
  })),
  invariants: arr(obj({
    id: str, name: str, kind: { type: 'string', enum: INV_KINDS }, english: str, clauseId: str, expr: str,
  })),
});

/** Separate structured-output schema for the post-gate system diagram step. */
export const DIAGRAM_SCHEMA = obj({
  entities: arr(obj({ id: str, label: str, vars: arr(str) })),
  edges: arr(obj({ action: str, from: str, to: str, label: str })),
});

const safeStr = (v: unknown, fallback = '') => (
  typeof v === 'string' ? v
    : typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint' ? String(v)
      : fallback
);
const slug = (s: unknown) => safeStr(s).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'spec';
const text = (v: unknown, fallback = '') => safeStr(v, fallback);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});

function coerceBool(v: unknown) {
  if (typeof v === 'boolean') return v;
  if (v === 'true') return true;
  if (v === 'false') return false;
  return v;
}
function coerceInt(v: unknown) {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return Number(v.trim());
  return v;
}

/**
 * Turn loosely-typed input (model wire output, hand-written presets, edited
 * JSON) into the canonical IR shape. Never throws; validateIR() reports what
 * is still wrong.
 */
export function normalizeIR(raw: unknown) {
  const r = rec(raw);
  const ir = {
    id: text(r.id) || slug(r.title),
    title: text(r.title, 'Untitled spec'),
    domain: text(r.domain, 'custom'),
    summary: text(r.summary),
    depth: typeof r.depth === 'number' && Number.isInteger(r.depth) ? r.depth : DEFAULT_DEPTH,
    sourceClauses: list(r.sourceClauses).map((c, i) => ({ id: text(rec(c).id) || `c${i + 1}`, text: text(rec(c).text) })),
    unsupportedClauses: list(r.unsupportedClauses).map((c) => ({
      clauseId: text(rec(c).clauseId), text: text(rec(c).text), reason: text(rec(c).reason),
    })),
    vars: list(r.vars).map((v0) => {
      const v = rec(v0);
      const type = text(v.type);
      const out: NormalizedVariable = { name: text(v.name), type, label: text(v.label) || text(v.name) };
      if (type === 'int') {
        out.init = coerceInt(v.init);
        out.min = typeof v.min === 'number' ? v.min : 0;
        out.max = typeof v.max === 'number' ? v.max : 0;
      } else if (type === 'bool') {
        out.init = coerceBool(v.init);
      } else {
        out.init = text(v.init);
        out.values = list(v.values).map((x) => text(x));
      }
      if (text(v.unit)) out.unit = text(v.unit);
      if (text(v.clauseId)) out.clauseId = text(v.clauseId);
      return out;
    }),
    params: list(r.params).map((p0) => {
      const p = rec(p0);
      const type = text(p.type);
      const name = text(p.name) || text(p.id);
      const out: NormalizedParameter = { id: text(p.id) || name, name, label: text(p.label) || name, type, clauseId: text(p.clauseId) };
      if (type === 'int') {
        out.value = coerceInt(p.value);
        out.min = typeof p.min === 'number' ? p.min : out.value;
        out.max = typeof p.max === 'number' ? p.max : out.value;
        out.step = safeInteger(p.step) && p.step > 0 ? p.step : 1;
        if (safeInteger(out.value)) {
          if (safeInteger(out.min) && out.min > out.value) out.min = out.value;
          if (safeInteger(out.max) && out.max < out.value) out.max = out.value;
        }
      } else {
        out.value = coerceBool(p.value);
      }
      if (text(p.unit)) out.unit = text(p.unit);
      return out;
    }),
    assumptions: list(r.assumptions).map((a0) => {
      const a = rec(a0);
      return {
        id: text(a.id), clauseId: text(a.clauseId), label: text(a.label) || text(a.id), question: text(a.question),
        yesLabel: text(a.yesLabel, 'Yes'), noLabel: text(a.noLabel, 'No'),
        defaultState: typeof a.defaultState === 'string' && ASSUME_STATES.includes(a.defaultState) ? a.defaultState : 'unknown',
        lean: typeof a.lean === 'boolean' ? a.lean : true,
      };
    }),
    actions: list(r.actions).map((a0) => {
      const a = rec(a0);
      const id = text(a.id) || text(a.name);
      return {
        id, name: text(a.name) || id, label: text(a.label) || id, clauseId: text(a.clauseId),
        guardExpr: text(a.guardExpr, 'true'),
        effects: list(a.effects).map((e) => ({ var: text(rec(e).var), expr: text(rec(e).expr) })),
        description: text(a.description),
      };
    }),
    invariants: list(r.invariants).map((v0) => {
      const v = rec(v0);
      const id = text(v.id) || slug(v.name);
      return {
        id, name: text(v.name) || id, kind: text(v.kind, 'state'), english: text(v.english),
        clauseId: text(v.clauseId), expr: text(v.expr),
        ...(v.custom ? { custom: true } : {}),
      };
    }),
  };
  return {
    ...ir,
    ...(Array.isArray(r.suggestedFixes) ? { suggestedFixes: r.suggestedFixes } : {}),
    ...(r.group ? { group: text(r.group) } : {}),
    ...(r.tagline ? { tagline: text(r.tagline) } : {}),
    diagram: normalizeDiagram(r.diagram, ir),
  };
}

const DIAGRAM_MAX_ENTITIES = 12;
export const DIAGRAM_MAX_EDGES = 48;

/**
 * Optional presentation metadata: who the spec is about (`entities`, each holding some of the
 * state variables) and which action moves something from one to another (`edges`). The checker
 * never reads it; the canvas draws its system map from it. Anything that does not name a real
 * variable, action or entity is dropped, so a stale diagram can only lose detail, never mislead.
 * Null when absent or when nothing usable is left.
 */
function normalizeDiagram(raw: unknown, ir: { vars: { name: string }[]; actions: { id: string }[] }): DiagramDef | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const vars = new Set(ir.vars.map((v) => v.name));
  const actions = new Set(ir.actions.map((a) => a.id));
  const cell = (n: unknown) => (typeof n === 'number' && Number.isInteger(n) && n >= 0 && n < DIAGRAM_MAX_ENTITIES ? n : null);
  const ids = new Set<string>();
  const entities = [];
  for (const e0 of list(rec(raw).entities)) {
    const e = rec(e0);
    const id = text(e.id).trim();
    if (!id || ids.has(id) || entities.length >= DIAGRAM_MAX_ENTITIES) continue;
    ids.add(id);
    const out: DiagramDef['entities'][number] = {
      id, label: text(e.label).trim() || id, role: text(e.role).trim(),
      vars: [...new Set(list(e.vars).map((n) => text(n)).filter((n) => vars.has(n)))],
    };
    const row = cell(e.row);
    const col = cell(e.col);
    if (row !== null && col !== null) { out.row = row; out.col = col; }
    entities.push(out);
  }
  if (!entities.length) return null;
  const edges = [];
  for (const g0 of list(rec(raw).edges)) {
    const g = rec(g0);
    const edge: DiagramDef['edges'][number] = {
      actionId: text(g.actionId ?? g.action), from: text(g.from).trim(), to: text(g.to).trim(),
      label: text(g.label).trim(), kind: g.kind === 'retry' ? 'retry' : 'flow',
    };
    if (!actions.has(edge.actionId) || !ids.has(edge.from) || !ids.has(edge.to) || edges.length >= DIAGRAM_MAX_EDGES) continue;
    edges.push(edge);
  }
  return { entities, edges };
}

export const cloneIR = <T>(ir: T): T => JSON.parse(JSON.stringify(ir));

const exprType = (t: string) => (t === 'int' ? 'num' : t === 'bool' ? 'bool' : 'str');

/** Identifier -> expression type for declared parameters only (used for vars[].init expressions). */
export function paramTypeEnv(ir: { params: IR['params'] }) {
  const env: Record<string, 'bool' | 'num'> = Object.create(null);
  for (const p of ir.params) {
    if (p.type === 'int' || p.type === 'bool') env[p.name] = p.type === 'int' ? 'num' : 'bool';
  }
  return env;
}

/** True when a variable's initial value is an expression rather than a direct domain literal. */
export function isInitExpr(v: VarDef): boolean {
  if (v.type === 'int') return typeof v.init === 'string';
  if (v.type === 'bool') return typeof v.init === 'string';
  return typeof v.init === 'string' && (!Array.isArray(v.values) || !v.values.includes(v.init));
}

/** Evaluate a variable's literal or param-expression initial value with exact rational checks and domain verification. */
export function evalVarInit(v: VarDef, paramValues: Record<string, number | boolean>): { ok: true; value: Value } | { ok: false; code: string; message: string } {
  if (v.type === 'int') {
    if (typeof v.init === 'number') {
      if (!Number.isSafeInteger(v.init)) return { ok: false, code: 'schema', message: `init of int variable "${v.name}" must be a safe integer` };
      if (v.init < v.min || v.init > v.max) return { ok: false, code: 'domain', message: `init ${v.init} of "${v.name}" is outside [${v.min}, ${v.max}]` };
      return { ok: true, value: v.init };
    }
    if (typeof v.init !== 'string' || !v.init.trim()) {
      return { ok: false, code: 'schema', message: `init of int variable "${v.name}" must be a safe integer or parameter expression` };
    }
    let exact;
    try {
      exact = evalExprExact(v.init, paramValues);
    } catch (e) {
      if (!(e instanceof ExprError)) throw e;
      return { ok: false, code: 'eval_error', message: `init expression "${v.init}" of "${v.name}": ${e.message}` };
    }
    if (exact.kind !== 'rat') {
      return { ok: false, code: 'type', message: `init expression "${v.init}" of int variable "${v.name}" must produce a number` };
    }
    if (exact.den !== 1n) {
      return { ok: false, code: 'domain', message: `init expression "${v.init}" of int variable "${v.name}" evaluates to non-integer ${exact.num}/${exact.den}` };
    }
    if (exact.num < BigInt(Number.MIN_SAFE_INTEGER) || exact.num > BigInt(Number.MAX_SAFE_INTEGER)) {
      return { ok: false, code: 'domain', message: `init expression "${v.init}" (${exact.num}) of "${v.name}" exceeds safe integer range` };
    }
    const n = Number(exact.num);
    if (n < v.min || n > v.max) {
      return { ok: false, code: 'domain', message: `init expression "${v.init}" (${n}) of "${v.name}" is outside [${v.min}, ${v.max}]` };
    }
    return { ok: true, value: n };
  }
  if (v.type === 'bool') {
    if (typeof v.init === 'boolean') return { ok: true, value: v.init };
    if (typeof v.init !== 'string' || !v.init.trim()) {
      return { ok: false, code: 'schema', message: `init of bool variable "${v.name}" must be true, false, or a parameter expression` };
    }
    let exact;
    try {
      exact = evalExprExact(v.init, paramValues);
    } catch (e) {
      if (!(e instanceof ExprError)) throw e;
      return { ok: false, code: 'eval_error', message: `init expression "${v.init}" of "${v.name}": ${e.message}` };
    }
    if (exact.kind !== 'bool') {
      return { ok: false, code: 'type', message: `init expression "${v.init}" of bool variable "${v.name}" must produce a boolean` };
    }
    return { ok: true, value: exact.value };
  }
  if (typeof v.init === 'string' && Array.isArray(v.values) && v.values.includes(v.init)) {
    return { ok: true, value: v.init };
  }
  if (typeof v.init !== 'string' || !v.init.trim()) {
    return { ok: false, code: 'domain', message: `init "${v.init}" of "${v.name}" is not one of its values` };
  }
  let exact;
  try {
    exact = evalExprExact(v.init, paramValues);
  } catch (e) {
    if (!(e instanceof ExprError)) throw e;
    return { ok: false, code: 'eval_error', message: `init expression "${v.init}" of "${v.name}": ${e.message}` };
  }
  if (exact.kind !== 'str') {
    return { ok: false, code: 'type', message: `init expression "${v.init}" of enum variable "${v.name}" must produce an enum value` };
  }
  if (!v.values.includes(exact.value)) {
    return { ok: false, code: 'domain', message: `init expression "${v.init}" ("${exact.value}") of "${v.name}" is not one of its values` };
  }
  return { ok: true, value: exact.value };
}

/** Resolve all initial variable values against the given parameter map (defaulting to ir.params). */
export function resolveInitValues(ir: IR, paramValues?: Record<string, number | boolean>): { ok: true; values: Value[] } | { ok: false; errors: Diagnostic[] } {
  const params: Record<string, number | boolean> = Object.create(null);
  for (const p of ir.params) {
    params[p.name] = paramValues && Object.hasOwn(paramValues, p.name) ? paramValues[p.name] : p.value;
  }
  const values: Value[] = [];
  const errors: Diagnostic[] = [];
  ir.vars.forEach((v, i) => {
    const res = evalVarInit(v, params);
    if (res.ok) values.push(res.value);
    else errors.push({ path: `vars[${i}].init`, code: res.code, message: res.message });
  });
  return errors.length ? { ok: false, errors } : { ok: true, values };
}

/** Identifier -> expression type for guards, effects and state invariants. */
export function typeEnv(ir: IR, { step = false } = {}) {
  const env: Record<string, 'bool' | 'num' | 'str'> = Object.create(null);
  for (const v of ir.vars) env[v.name] = exprType(v.type);
  for (const p of ir.params) env[p.name] = exprType(p.type);
  for (const a of ir.assumptions) env[a.id] = 'bool';
  if (step) {
    for (const v of ir.vars) {
      env[`prev_${v.name}`] = exprType(v.type);
      env[`next_${v.name}`] = exprType(v.type);
    }
    env.action = 'str';
  }
  return env;
}

export function inDomain(v: VarDef, value: unknown) {
  if (v.type === 'int') return typeof value === 'number' && Number.isSafeInteger(value) && value >= v.min && value <= v.max;
  if (v.type === 'bool') return typeof value === 'boolean';
  return typeof value === 'string' && v.values.includes(value);
}

/** Validate optional parameter overrides before running verify(). */
export function validateParamOverrides(ir: IR, overrides?: VerifyOptions['params']): Diagnostic[] {
  if (overrides === undefined) return [];
  const errors: Diagnostic[] = [];
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
    errors.push({ path: 'params', code: 'schema', message: 'params overrides must be a plain object' });
    return errors;
  }
  const declared = new Map(ir.params.map((p) => [p.name, p]));
  const desc = (val: unknown) => (val && typeof val === 'object' ? '[object]' : String(val));
  for (const key of Object.keys(overrides)) {
    const val = (overrides as Record<string, unknown>)[key];
    if (val === undefined) continue;
    const p = declared.get(key);
    if (!p) {
      errors.push({ path: `params.${key}`, code: 'unknown_parameter', message: `unknown parameter override "${key}"` });
      continue;
    }
    if (p.type === 'int') {
      if (typeof val !== 'number' || !Number.isSafeInteger(val)) {
        errors.push({ path: `params.${p.name}`, code: 'schema', message: `override for int parameter "${p.name}" must be a safe integer (got ${desc(val)})` });
      } else if ((Number.isSafeInteger(p.min) && val < p.min) || (Number.isSafeInteger(p.max) && val > p.max)) {
        errors.push({ path: `params.${p.name}`, code: 'domain', message: `override ${val} for parameter "${p.name}" is outside [${p.min}, ${p.max}]` });
      }
    } else if (p.type === 'bool') {
      if (typeof val !== 'boolean') {
        errors.push({ path: `params.${p.name}`, code: 'schema', message: `override for bool parameter "${p.name}" must be true or false (got ${desc(val)})` });
      }
    }
  }
  return errors;
}

/**
 * Resolve the effective configuration: per-assumption state, parameter values
 * and depth, after applying optional overrides.
 */
export function resolveConfig(ir: IR, opts: VerifyOptions = {}) {
  const assume: Record<string, Reading> = Object.create(null);
  for (const a of ir.assumptions) {
    const o = opts.assumptions && Object.hasOwn(opts.assumptions, a.id) ? opts.assumptions[a.id] : undefined;
    assume[a.id] = o !== undefined && ASSUME_STATES.includes(o) ? o : a.defaultState ?? 'unknown';
  }
  const params: Record<string, number | boolean> = Object.create(null);
  for (const p of ir.params) {
    const o = opts.params && Object.hasOwn(opts.params, p.name) ? opts.params[p.name] : undefined;
    params[p.name] = o !== undefined ? o : p.value;
  }
  const depth = opts.depth !== undefined && Number.isSafeInteger(opts.depth) ? opts.depth : ir.depth ?? DEFAULT_DEPTH;
  return { assume, params, depth: Math.max(LIMITS.depthMin, Math.min(LIMITS.depthMax, depth)) };
}

/** Return a copy of the IR with overrides baked into params / assumptions. */
export function applyConfig(ir: IR, opts: VerifyOptions = {}) {
  const out = cloneIR(ir);
  const cfg = resolveConfig(ir, opts);
  for (const p of out.params) p.value = cfg.params[p.name];
  for (const a of out.assumptions) a.defaultState = cfg.assume[a.id];
  out.depth = cfg.depth;
  return out;
}

function enumLiteralIssues(ast: Expression, ir: IR, step: boolean) {
  const issues: string[] = [];
  const enums = new Map<string, string[]>();
  for (const v of ir.vars) {
    if (v.type !== 'enum') continue;
    enums.set(v.name, v.values);
    if (step) { enums.set(`prev_${v.name}`, v.values); enums.set(`next_${v.name}`, v.values); }
  }
  if (step) enums.set('action', ir.actions.map((a) => a.id));
  walk(ast, (n) => {
    if (n.t !== 'bin' || (n.op !== '==' && n.op !== '!=')) return;
    const pairs = [[n.a, n.b], [n.b, n.a]];
    for (const [idNode, strNode] of pairs) {
      if (idNode.t === 'id' && strNode.t === 'str' && enums.has(idNode.name)) {
        const allowed = enums.get(idNode.name)!;
        if (!allowed.includes(strNode.v)) {
          issues.push(`'${strNode.v}' is not a possible value of ${idNode.name} (allowed: ${allowed.map((x) => `'${x}'`).join(', ')})`);
        }
      }
    }
  });
  return issues;
}

function resultLiterals(ast: Expression, out: string[] = []) {
  if (ast.t === 'str') out.push(ast.v);
  else if (ast.t === 'cond') { resultLiterals(ast.a, out); resultLiterals(ast.b, out); }
  else if (ast.t === 'call' && ast.fn === 'if') { resultLiterals(ast.args[1], out); resultLiterals(ast.args[2], out); }
  return out;
}

/** Deterministic validation: structure, identifiers, expression parsing and
 * typing. Returns diagnostics with the path, code and message for each issue. */
export function validateIR(input: unknown): ValidationResult {
  const errors: Diagnostic[] = [];
  const warnings: Diagnostic[] = [];
  const err = (path: string, code: string, message: string) => errors.push({ path, code, message });
  const warn = (path: string, code: string, message: string) => warnings.push({ path, code, message });

  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    err('', 'schema', 'IR must be a JSON object');
    return { ok: false, errors, warnings };
  }
  for (const key of ['sourceClauses', 'unsupportedClauses', 'vars', 'params', 'assumptions', 'actions', 'invariants']) {
    if (!Array.isArray(rec(input)[key])) err(key, 'schema', `"${key}" must be an array`);
  }
  if (errors.length) return { ok: false, errors, warnings };

  const ir = input as IR;
  if (typeof ir.title !== 'string' || !ir.title.trim()) err('title', 'schema', 'title must be a non-empty string');
  if (!Number.isInteger(ir.depth) || ir.depth < LIMITS.depthMin || ir.depth > LIMITS.depthMax) {
    err('depth', 'schema', `depth must be an integer between ${LIMITS.depthMin} and ${LIMITS.depthMax}`);
  }
  const cap = (key: 'vars' | 'params' | 'assumptions' | 'actions' | 'invariants' | 'sourceClauses', max: number) => { if (ir[key].length > max) err(key, 'limit', `at most ${max} ${key} are supported (got ${ir[key].length})`); };
  cap('vars', LIMITS.vars); cap('params', LIMITS.params); cap('assumptions', LIMITS.assumptions);
  cap('actions', LIMITS.actions); cap('invariants', LIMITS.invariants); cap('sourceClauses', LIMITS.clauses);

  if (!ir.vars.length) err('vars', 'empty', 'the model needs at least one state variable');
  if (!ir.actions.length) err('actions', 'empty', 'the model needs at least one action');
  if (!ir.invariants.length) err('invariants', 'empty', 'the model needs at least one invariant to check');

  // --- clauses -------------------------------------------------------------
  const clauseIds = new Set<string>();
  ir.sourceClauses.forEach((c, i) => {
    if (!c.id) err(`sourceClauses[${i}].id`, 'schema', 'clause id is required');
    else if (clauseIds.has(c.id)) err(`sourceClauses[${i}].id`, 'duplicate', `duplicate clause id "${c.id}"`);
    clauseIds.add(c.id);
    if (!c.text?.trim()) err(`sourceClauses[${i}].text`, 'schema', 'clause text is required');
  });
  const checkClause = (path: string, clauseId?: string) => {
    if (!clauseId) return;
    if (!clauseIds.has(clauseId)) warn(path, 'unknown_clause', `references clause "${clauseId}" which is not in sourceClauses`);
  };
  ir.unsupportedClauses.forEach((u, i) => {
    if (!u.reason?.trim()) err(`unsupportedClauses[${i}].reason`, 'schema', 'an unsupported clause needs a reason');
    if (!u.text?.trim()) err(`unsupportedClauses[${i}].text`, 'schema', 'an unsupported clause needs its text');
    checkClause(`unsupportedClauses[${i}].clauseId`, u.clauseId);
  });

  // --- identifiers ---------------------------------------------------------
  const names = new Map<string, string>();
  const claim = (path: string, name: string, kind: string) => {
    if (typeof name !== 'string' || !IDENT_RE.test(name)) {
      err(path, 'identifier', `${kind} name "${name}" must match ${IDENT_RE.source}`);
      return false;
    }
    if (RESERVED_WORDS.includes(name)) { err(path, 'identifier', `"${name}" is a reserved word`); return false; }
    if (name.startsWith('prev_') || name.startsWith('next_')) {
      err(path, 'identifier', `"${name}" may not start with prev_ or next_ (reserved for step invariants)`);
      return false;
    }
    if (names.has(name)) { err(path, 'duplicate', `"${name}" is already used as a ${names.get(name)}`); return false; }
    names.set(name, kind);
    return true;
  };

  ir.vars.forEach((v, i) => {
    const p = `vars[${i}]`;
    claim(`${p}.name`, v.name, 'variable');
    if (!VAR_TYPES.includes(v.type)) { err(`${p}.type`, 'schema', `variable type must be one of ${VAR_TYPES.join(', ')}`); return; }
    if (v.type === 'int') {
      if (!Number.isSafeInteger(v.min) || !Number.isSafeInteger(v.max)) err(p, 'schema', `int variable "${v.name}" needs safe integer min and max`);
      else if (v.min > v.max) err(p, 'schema', `variable "${v.name}" has min > max`);
      else if (v.max - v.min > LIMITS.intSpan) err(p, 'limit', `variable "${v.name}" spans more than ${LIMITS.intSpan} values; tighten min/max`);
      if (typeof v.init !== 'string') {
        if (!Number.isSafeInteger(v.init)) err(`${p}.init`, 'schema', `init of int variable "${v.name}" must be a safe integer`);
        else if (Number.isSafeInteger(v.min) && Number.isSafeInteger(v.max) && (v.init < v.min || v.init > v.max)) {
          err(`${p}.init`, 'domain', `init ${v.init} of "${v.name}" is outside [${v.min}, ${v.max}]`);
        }
      }
    } else if (v.type === 'bool') {
      if (typeof v.init !== 'string' && !isBoolean(v.init)) err(`${p}.init`, 'schema', `init of bool variable "${v.name}" must be true or false`);
    } else {
      if (!Array.isArray(v.values) || !v.values.length) err(`${p}.values`, 'schema', `enum variable "${v.name}" needs a non-empty values list`);
      else {
        if (v.values.length > LIMITS.enumValues) err(`${p}.values`, 'limit', `enum "${v.name}" has more than ${LIMITS.enumValues} values`);
        if (new Set(v.values).size !== v.values.length) err(`${p}.values`, 'duplicate', `enum "${v.name}" has duplicate values`);
        if (v.values.some((x) => typeof x !== 'string' || !/^[A-Za-z0-9_ .-]{1,40}$/.test(x))) {
          err(`${p}.values`, 'schema', `enum "${v.name}" values must be short plain strings`);
        }
      }
    }
  });

  ir.params.forEach((q, i) => {
    const p = `params[${i}]`;
    claim(`${p}.name`, q.name, 'parameter');
    if (!PARAM_TYPES.includes(q.type)) { err(`${p}.type`, 'schema', `parameter type must be one of ${PARAM_TYPES.join(', ')}`); return; }
    if (q.type === 'int') {
      if (!Number.isSafeInteger(q.value)) err(`${p}.value`, 'schema', `value of int parameter "${q.name}" must be a safe integer`);
      if ((q.min !== undefined && !Number.isSafeInteger(q.min)) || (q.max !== undefined && !Number.isSafeInteger(q.max))) {
        err(p, 'schema', `int parameter "${q.name}" min and max must be safe integers`);
      } else if (Number.isSafeInteger(q.min) && Number.isSafeInteger(q.max)) {
        if (q.min > q.max) err(p, 'schema', `parameter "${q.name}" has min > max`);
        else if (Number.isSafeInteger(q.value) && (q.value < q.min || q.value > q.max)) {
          err(`${p}.value`, 'domain', `value ${q.value} of "${q.name}" is outside [${q.min}, ${q.max}]`);
        }
      }
      if (q.step !== undefined && (!Number.isSafeInteger(q.step) || q.step <= 0)) {
        err(`${p}.step`, 'schema', `step of int parameter "${q.name}" must be a positive safe integer`);
      }
    } else if (!isBoolean(q.value)) {
      err(`${p}.value`, 'schema', `value of bool parameter "${q.name}" must be true or false`);
    }
    checkClause(`${p}.clauseId`, q.clauseId);
  });

  // Validate vars[].init string expressions (with declared params in scope).
  const pEnv = paramTypeEnv(ir);
  const pVals: Record<string, number | boolean> = Object.create(null);
  let paramsValid = true;
  for (const q of ir.params) {
    if (q.type === 'int' && Number.isSafeInteger(q.value)) pVals[q.name] = q.value;
    else if (q.type === 'bool' && typeof q.value === 'boolean') pVals[q.name] = q.value;
    else paramsValid = false;
  }
  ir.vars.forEach((v, i) => {
    const p = `vars[${i}].init`;
    if (!VAR_TYPES.includes(v.type)) return;
    if (v.type === 'enum') {
      if (!Array.isArray(v.values) || !v.values.length) return;
      if (typeof v.init === 'string' && v.values.includes(v.init)) return;
      if (typeof v.init !== 'string' || !v.init.trim() || (IDENT_RE.test(v.init.trim()) && !Object.hasOwn(pEnv, v.init.trim()))) {
        err(p, 'domain', `init "${v.init}" of "${v.name}" is not one of its values`);
        return;
      }
      const res = check(v.init, pEnv, 'str');
      for (const m of res.errors) err(p, res.ast ? (m.startsWith('unknown identifier') ? 'unknown_identifier' : 'type') : 'parse', m);
      if (res.ast) {
        for (const lit of resultLiterals(res.ast)) {
          if (!v.values.includes(lit)) err(p, 'enum_literal', `'${lit}' is not a possible value of ${v.name}`);
        }
      }
      if (res.ok && paramsValid) {
        const ev = evalVarInit(v, pVals);
        if (!ev.ok) err(p, ev.code, ev.message);
      }
      return;
    }
    if (typeof v.init !== 'string') return;
    if (!v.init.trim()) {
      err(p, 'schema', `init of ${v.type} variable "${v.name}" cannot be empty`);
      return;
    }
    const res = check(v.init, pEnv, exprType(v.type));
    for (const m of res.errors) err(p, res.ast ? (m.startsWith('unknown identifier') ? 'unknown_identifier' : 'type') : 'parse', m);
    if (res.ok && paramsValid && (v.type !== 'int' || (Number.isSafeInteger(v.min) && Number.isSafeInteger(v.max) && v.min <= v.max))) {
      const ev = evalVarInit(v, pVals);
      if (!ev.ok) err(p, ev.code, ev.message);
    }
  });

  ir.assumptions.forEach((a, i) => {
    const p = `assumptions[${i}]`;
    claim(`${p}.id`, a.id, 'assumption');
    if (!ASSUME_STATES.includes(a.defaultState)) err(`${p}.defaultState`, 'schema', `defaultState must be one of ${ASSUME_STATES.join(', ')}`);
    if (!a.question?.trim()) err(`${p}.question`, 'schema', `assumption "${a.id}" needs a question`);
    if (typeof a.lean !== 'boolean') err(`${p}.lean`, 'schema', `assumption "${a.id}" needs a boolean lean`);
    checkClause(`${p}.clauseId`, a.clauseId);
  });

  // --- expressions ---------------------------------------------------------
  const plainEnv = typeEnv(ir);
  const stepEnv = typeEnv(ir, { step: true });
  const varByName = new Map(ir.vars.map((v) => [v.name, v]));
  const checkExpr = (path: string, src: string, env: ReturnType<typeof typeEnv>, expected: 'num' | 'bool' | 'str', step: boolean) => {
    if (typeof src !== 'string' || !src.trim()) { err(path, 'parse', 'expression is empty'); return null; }
    const res = check(src, env, expected);
    for (const m of res.errors) {
      const unknown = /^unknown identifier "((?:prev|next)_[^"]+|action)"/.exec(m);
      const hint = unknown && !step ? ' — prev_/next_/action are only available in step invariants' : '';
      err(path, res.ast ? (m.startsWith('unknown identifier') ? 'unknown_identifier' : 'type') : 'parse', `${m}${hint}`);
    }
    if (res.ast) for (const m of enumLiteralIssues(res.ast, ir, step)) err(path, 'enum_literal', m);
    return res.ast;
  };

  const actionIds = new Set<string>();
  ir.actions.forEach((a, i) => {
    const p = `actions[${i}]`;
    if (typeof a.id !== 'string' || !IDENT_RE.test(a.id)) err(`${p}.id`, 'identifier', `action id "${a.id}" must match ${IDENT_RE.source}`);
    else if (RESERVED_WORDS.includes(a.id)) err(`${p}.id`, 'identifier', `"${a.id}" is a reserved word`);
    else if (actionIds.has(a.id)) err(`${p}.id`, 'duplicate', `duplicate action id "${a.id}"`);
    actionIds.add(a.id);
    checkExpr(`${p}.guardExpr`, a.guardExpr, plainEnv, 'bool', false);
    if (!Array.isArray(a.effects)) { err(`${p}.effects`, 'schema', 'effects must be an array'); return; }
    if (!a.effects.length) warn(`${p}.effects`, 'no_effect', `action "${a.id}" has no effects and can never change the state`);
    if (a.effects.length > LIMITS.effects) err(`${p}.effects`, 'limit', `action "${a.id}" has more than ${LIMITS.effects} effects`);
    const seen = new Set<string>();
    a.effects.forEach((e, j) => {
      const ep = `${p}.effects[${j}]`;
      const target = varByName.get(e.var);
      if (!target) { err(`${ep}.var`, 'unknown_identifier', `effect assigns to unknown variable "${e.var}"`); return; }
      if (seen.has(e.var)) err(`${ep}.var`, 'duplicate', `action "${a.id}" assigns "${e.var}" twice`);
      seen.add(e.var);
      const ast = checkExpr(`${ep}.expr`, e.expr, plainEnv, exprType(target.type), false);
      if (ast && target.type === 'enum') {
        for (const lit of resultLiterals(ast)) {
          if (!target.values.includes(lit)) err(`${ep}.expr`, 'enum_literal', `'${lit}' is not a possible value of ${target.name}`);
        }
      }
    });
    checkClause(`${p}.clauseId`, a.clauseId);
  });

  const invIds = new Set<string>();
  ir.invariants.forEach((v, i) => {
    const p = `invariants[${i}]`;
    if (typeof v.id !== 'string' || !IDENT_RE.test(v.id)) err(`${p}.id`, 'identifier', `invariant id "${v.id}" must match ${IDENT_RE.source}`);
    else if (RESERVED_WORDS.includes(v.id)) err(`${p}.id`, 'identifier', `"${v.id}" is a reserved word`);
    else if (invIds.has(v.id)) err(`${p}.id`, 'duplicate', `duplicate invariant id "${v.id}"`);
    invIds.add(v.id);
    if (!INV_KINDS.includes(v.kind)) { err(`${p}.kind`, 'schema', `invariant kind must be one of ${INV_KINDS.join(', ')}`); return; }
    const step = v.kind === 'step';
    checkExpr(`${p}.expr`, v.expr, step ? stepEnv : plainEnv, 'bool', step);
    checkClause(`${p}.clauseId`, v.clauseId);
  });

  return { ok: errors.length === 0, errors, warnings };
}

/** Identifiers referenced anywhere in variable initializers, guards, effects and invariants. */
export function referencedIdentifiers(ir: IR) {
  const used = new Set<string>();
  const add = (src: string) => {
    try { walk(parse(src), (n) => { if (n.t === 'id') used.add(n.name.replace(/^(prev|next)_/, '')); }); } catch (e) {
      if (!(e instanceof ExprError)) throw e;
    }
  };
  for (const v of ir.vars) if (isInitExpr(v)) add(String(v.init));
  for (const a of ir.actions) { add(a.guardExpr); for (const e of a.effects) add(e.expr); }
  for (const v of ir.invariants) add(v.expr);
  return used;
}

/** Render diagnostics as a compact numbered list (fed back to the model). */
export function formatDiagnostics(items: Diagnostic[]) {
  return items.map((d, i) => `${i + 1}. [${d.code}] ${d.path ? `${d.path}: ` : ''}${d.message}`).join('\n');
}

const SAFE_UNIT_RE = /^[$%€£¥]$|^[A-Za-z][A-Za-z0-9/_-]{0,11}$/;

/** Return a short, prose-free unit token safe for blind back-translation, or undefined if prose-like. */
export function sanitizeUnit(unit?: string): string | undefined {
  if (typeof unit !== 'string') return undefined;
  const trimmed = unit.trim();
  if (!trimmed || trimmed.length > 12 || !SAFE_UNIT_RE.test(trimmed)) return undefined;
  return trimmed;
}

/** Human-readable value formatting shared by the UI, narratives and codegen. */
export function formatValue(value: unknown, unit?: string) {
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value === 'number') {
    if (unit === '$') return `${value < 0 ? '−' : ''}$${Math.abs(value).toLocaleString('en-US')}`;
    if (unit === '%') return `${value}%`;
    return unit ? `${value} ${unit}` : String(value);
  }
  return String(value);
}

const PLACEHOLDER_RE = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/**
 * Split clause text into literal text and `{param}` placeholders, so that the
 * UI can render placeholders as editable chips and codegen as plain values.
 * Placeholders that do not name a parameter stay literal text.
 */
export function clauseParts<P extends { name: string }>(ir: { params: P[] }, text: string) {
  const byName = new Map(ir.params.map((p) => [p.name, p]));
  const parts: ({ t: 'text'; v: string } | { t: 'param'; name: string; param: P })[] = [];
  let last = 0;
  const src = String(text ?? '');
  for (const m of src.matchAll(PLACEHOLDER_RE)) {
    const param = byName.get(m[1]);
    if (!param) continue;
    if (m.index > last) parts.push({ t: 'text', v: src.slice(last, m.index) });
    parts.push({ t: 'param', name: param.name, param });
    last = m.index + m[0].length;
  }
  if (last < src.length) parts.push({ t: 'text', v: src.slice(last) });
  return parts;
}

/** True when `nextText` immediately starts with the same word-unit that `formatValue` would append (e.g. `{max_notices} times` with unit `"times"`, or `{n} business days` with unit `"business days"`). */
export function hasTrailingUnit(unit: string | undefined, nextText: string | undefined): boolean {
  if (!unit || unit === '$' || unit === '%' || !nextText) return false;
  const trimmed = unit.trim();
  if (!trimmed || !/^[A-Za-z][A-Za-z0-9/_-]*(?:\s+[A-Za-z][A-Za-z0-9/_-]*)*$/.test(trimmed)) return false;
  const pattern = trimmed
    .split(/\s+/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('\\s+');
  return new RegExp(`^\\s+${pattern}(?![A-Za-z0-9_/])`, 'i').test(nextText);
}

/** Clause text with every `{param}` replaced by its formatted current value. */
export function renderClause(ir: { params: { name: string; value?: unknown; unit?: string }[] }, text: string, params: Record<string, Value> | null = null) {
  const parts = clauseParts(ir, text);
  return parts
    .map((part, i) => {
      if (part.t === 'text') return part.v;
      const val = params && Object.hasOwn(params, part.name) ? params[part.name] : part.param.value;
      const next = parts[i + 1];
      const omitUnit = typeof val === 'number' && next?.t === 'text' && hasTrailingUnit(part.param.unit, next.v);
      return formatValue(val, omitUnit ? undefined : part.param.unit);
    })
    .join('');
}
