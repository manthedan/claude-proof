import { str, int, requiredObject as obj, arrayOf as arr } from './schema.ts';
import type { IR, Value, Reading, DiagramDef, Diagnostic, VarDef, ValidationResult, VerifyOptions } from './types.ts';
import { type Expression, type ExactValue, check, parse, walk, evalExprExact, matchIdStr, RESERVED_WORDS, ExprError } from './expr.ts';

export const MAX_ID_LEN = 48;
export const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,47}$/;
export const MAX_BRANCH_ASSUMPTIONS = 6;
export const DEFAULT_DEPTH = 10;
export const DIAGRAM_MAX_EDGES = 48;
export const DIAGRAM_MAX_ENTITIES = 12;
export const LIMITS = Object.freeze({
  vars: 16, params: 16, assumptions: 10, actions: 24, invariants: 20,
  clauses: 60, effects: 16, enumValues: 16, depthMin: 1, depthMax: 40, intSpan: 1_000_000,
});

const VAR_TYPES = ['int', 'bool', 'enum'];
const PARAM_TYPES = ['int', 'bool'];
const INV_KINDS = ['state', 'step', 'terminal'];
const ASSUME_STATES = ['unknown', 'yes', 'no'];

export const WIRE_SCHEMA = obj({
  title: str, domain: str, summary: str, depth: int,
  sourceClauses: arr(obj({ id: str, text: str })),
  unsupportedClauses: arr(obj({ clauseId: str, text: str, reason: str })),
  vars: arr(obj({ name: str, type: { type: 'string', enum: VAR_TYPES }, init: str, min: int, max: int, values: arr(str), label: str, clauseId: str })),
  params: arr(obj({ name: str, label: str, type: { type: 'string', enum: PARAM_TYPES }, value: str, min: int, max: int, step: int, unit: str, clauseId: str })),
  assumptions: arr(obj({ id: str, clauseId: str, label: str, question: str, yesLabel: str, noLabel: str, lean: { type: 'boolean' } })),
  actions: arr(obj({ id: str, label: str, clauseId: str, guardExpr: str, effects: arr(obj({ var: str, expr: str })), description: str })),
  invariants: arr(obj({ id: str, name: str, kind: { type: 'string', enum: INV_KINDS }, english: str, clauseId: str, expr: str })),
});
export const DIAGRAM_SCHEMA = obj({
  entities: arr(obj({ id: str, label: str, vars: arr(str) })),
  edges: arr(obj({ action: str, from: str, to: str, label: str })),
});

const text = (v: unknown, fallback = '') => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint' ? String(v) : fallback);
const slug = (s: unknown) => text(s).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'spec';
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const coerceBool = (v: unknown) => (typeof v === 'boolean' ? v : v === 'true' ? true : v === 'false' ? false : v);
const coerceInt = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' && /^-?\d+$/.test(v.trim()) ? Number(v.trim()) : v);
const safeInt = (v: unknown): v is number => Number.isSafeInteger(v);
const exprType = (t: string): 'num' | 'bool' | 'str' => (t === 'int' ? 'num' : t === 'bool' ? 'bool' : 'str');

function normalizeDiagram(raw: unknown, ir: { vars: { name: string }[]; actions: { id: string }[] }): DiagramDef | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const vars = new Set(ir.vars.map((v) => v.name)), actions = new Set(ir.actions.map((a) => a.id));
  const cell = (n: unknown) => (typeof n === 'number' && Number.isInteger(n) && n >= 0 && n < DIAGRAM_MAX_ENTITIES ? n : null);
  const ids = new Set<string>(), entities: DiagramDef['entities'] = [];
  for (const e0 of list(rec(raw).entities)) {
    const e = rec(e0), id = text(e.id).trim();
    if (!id || ids.has(id) || entities.length >= DIAGRAM_MAX_ENTITIES) continue;
    ids.add(id);
    const row = cell(e.row), col = cell(e.col);
    entities.push({
      id, label: text(e.label).trim() || id, role: text(e.role).trim(),
      vars: [...new Set(list(e.vars).map((n) => text(n)).filter((n) => vars.has(n)))],
      ...(row !== null && col !== null ? { row, col } : {}),
    });
  }
  if (!entities.length) return null;
  const edges: DiagramDef['edges'] = [];
  for (const g0 of list(rec(raw).edges)) {
    const g = rec(g0);
    const edge: DiagramDef['edges'][number] = {
      actionId: text(g.actionId ?? g.action), from: text(g.from).trim(), to: text(g.to).trim(),
      label: text(g.label).trim(), kind: g.kind === 'retry' ? 'retry' : 'flow',
    };
    if (actions.has(edge.actionId) && ids.has(edge.from) && ids.has(edge.to) && edges.length < DIAGRAM_MAX_EDGES) edges.push(edge);
  }
  return { entities, edges };
}

export function normalizeIR(raw: unknown) {
  const r = rec(raw);
  const ir = {
    id: text(r.id) || slug(r.title), title: text(r.title, 'Untitled spec'), domain: text(r.domain, 'custom'), summary: text(r.summary),
    depth: typeof r.depth === 'number' && Number.isInteger(r.depth) ? r.depth : DEFAULT_DEPTH,
    sourceClauses: list(r.sourceClauses).map((c, i) => ({ id: text(rec(c).id) || `c${i + 1}`, text: text(rec(c).text) })),
    unsupportedClauses: list(r.unsupportedClauses).map((c) => ({ clauseId: text(rec(c).clauseId), text: text(rec(c).text), reason: text(rec(c).reason) })),
    vars: list(r.vars).map((v0) => {
      const v = rec(v0), type = text(v.type), name = text(v.name), unit = text(v.unit), clauseId = text(v.clauseId);
      const body = type === 'int'
        ? { init: coerceInt(v.init), min: typeof v.min === 'number' ? v.min : 0, max: typeof v.max === 'number' ? v.max : 0 }
        : type === 'bool' ? { init: coerceBool(v.init) } : { init: text(v.init), values: list(v.values).map((x) => text(x)) };
      return { name, type, label: text(v.label) || name, ...body, ...(unit ? { unit } : {}), ...(clauseId ? { clauseId } : {}) };
    }),
    params: list(r.params).map((p0): { id: string; name: string; label: string; type: string; clauseId: string; value?: unknown; min?: unknown; max?: unknown; step?: number; unit?: string } => {
      const p = rec(p0), type = text(p.type), name = text(p.name) || text(p.id), unit = text(p.unit);
      let body: { value?: unknown; min?: unknown; max?: unknown; step?: number } = { value: coerceBool(p.value) };
      if (type === 'int') {
        const value = coerceInt(p.value);
        let min = typeof p.min === 'number' ? p.min : value, max = typeof p.max === 'number' ? p.max : value;
        if (safeInt(value)) {
          if (safeInt(min) && min > value) min = value;
          if (safeInt(max) && max < value) max = value;
        }
        body = { value, min, max, step: safeInt(p.step) && p.step > 0 ? p.step : 1 };
      }
      return { id: text(p.id) || name, name, label: text(p.label) || name, type, clauseId: text(p.clauseId), ...body, ...(unit ? { unit } : {}) };
    }),
    assumptions: list(r.assumptions).map((a0) => {
      const a = rec(a0), id = text(a.id);
      return {
        id, clauseId: text(a.clauseId), label: text(a.label) || id, question: text(a.question),
        yesLabel: text(a.yesLabel, 'Yes'), noLabel: text(a.noLabel, 'No'),
        defaultState: typeof a.defaultState === 'string' && ASSUME_STATES.includes(a.defaultState) ? a.defaultState : 'unknown',
        lean: typeof a.lean === 'boolean' ? a.lean : true,
      };
    }),
    actions: list(r.actions).map((a0) => {
      const a = rec(a0), id = text(a.id) || text(a.name);
      return {
        id, name: text(a.name) || id, label: text(a.label) || id, clauseId: text(a.clauseId),
        guardExpr: text(a.guardExpr, 'true'),
        effects: list(a.effects).map((e) => ({ var: text(rec(e).var), expr: text(rec(e).expr) })),
        description: text(a.description),
      };
    }),
    invariants: list(r.invariants).map((v0) => {
      const v = rec(v0), id = text(v.id) || slug(v.name);
      return {
        id, name: text(v.name) || id, kind: text(v.kind, 'state'), english: text(v.english),
        clauseId: text(v.clauseId), expr: text(v.expr), ...(v.custom ? { custom: true } : {}),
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

export const cloneIR = <T>(ir: T): T => JSON.parse(JSON.stringify(ir));

export function paramTypeEnv(ir: { params: IR['params'] }) {
  const env: Record<string, 'bool' | 'num'> = Object.create(null);
  for (const p of ir.params) if (p.type === 'int' || p.type === 'bool') env[p.name] = p.type === 'int' ? 'num' : 'bool';
  return env;
}

export const isInitExpr = (v: VarDef): boolean =>
  (v.type === 'enum' ? typeof v.init === 'string' && (!Array.isArray(v.values) || !v.values.includes(v.init)) : typeof v.init === 'string');

export function fitExactInt(v: Extract<VarDef, { type: 'int' }>, exact: ExactValue):
  | { ok: true; value: number }
  | { ok: false; kind: 'type' | 'nonint' | 'unsafe' | 'range'; value: Value; rangeClipped: boolean } {
  if (exact.kind !== 'rat') return { ok: false, kind: 'type', value: exact.value, rangeClipped: false };
  if (exact.den !== 1n) return { ok: false, kind: 'nonint', value: `${exact.num}/${exact.den}`, rangeClipped: true };
  if (exact.num < BigInt(Number.MIN_SAFE_INTEGER) || exact.num > BigInt(Number.MAX_SAFE_INTEGER)) {
    return { ok: false, kind: 'unsafe', value: exact.num.toString(), rangeClipped: true };
  }
  const n = Number(exact.num);
  return n < v.min || n > v.max ? { ok: false, kind: 'range', value: n, rangeClipped: true } : { ok: true, value: n };
}

export function evalVarInit(v: VarDef, paramValues: Record<string, number | boolean>): { ok: true; value: Value } | { ok: false; code: string; message: string } {
  const fail = (code: string, message: string) => ({ ok: false as const, code, message });
  if (v.type === 'int' && typeof v.init === 'number') {
    if (!safeInt(v.init)) return fail('schema', `init of int variable "${v.name}" must be a safe integer`);
    if (v.init < v.min || v.init > v.max) return fail('domain', `init ${v.init} of "${v.name}" is outside [${v.min}, ${v.max}]`);
    return { ok: true, value: v.init };
  }
  if (v.type === 'bool' && typeof v.init === 'boolean') return { ok: true, value: v.init };
  if (v.type === 'enum' && typeof v.init === 'string' && Array.isArray(v.values) && v.values.includes(v.init)) return { ok: true, value: v.init };
  if (typeof v.init !== 'string' || !v.init.trim()) {
    return v.type === 'enum'
      ? fail('domain', `init "${v.init}" of "${v.name}" is not one of its values`)
      : fail('schema', `init of ${v.type} variable "${v.name}" must be ${v.type === 'int' ? 'a safe integer' : 'true, false,'} or a parameter expression`);
  }
  let exact: ExactValue;
  try { exact = evalExprExact(v.init, paramValues); }
  catch (e) {
    if (!(e instanceof ExprError)) throw e;
    return fail('eval_error', `init expression "${v.init}" of "${v.name}": ${e.message}`);
  }
  if (v.type === 'int') {
    const fit = fitExactInt(v, exact);
    if (fit.ok) return fit;
    const msgs = {
      type: `init expression "${v.init}" of int variable "${v.name}" must produce a number`,
      nonint: `init expression "${v.init}" of int variable "${v.name}" evaluates to non-integer ${fit.value}`,
      unsafe: `init expression "${v.init}" (${fit.value}) of "${v.name}" exceeds safe integer range`,
      range: `init expression "${v.init}" (${fit.value}) of "${v.name}" is outside [${v.min}, ${v.max}]`,
    };
    return fail(fit.kind === 'type' ? 'type' : 'domain', msgs[fit.kind]);
  }
  if (v.type === 'bool') {
    return exact.kind === 'bool' ? { ok: true, value: exact.value } : fail('type', `init expression "${v.init}" of bool variable "${v.name}" must produce a boolean`);
  }
  if (exact.kind !== 'str') return fail('type', `init expression "${v.init}" of enum variable "${v.name}" must produce an enum value`);
  return v.values.includes(exact.value)
    ? { ok: true, value: exact.value }
    : fail('domain', `init expression "${v.init}" ("${exact.value}") of "${v.name}" is not one of its values`);
}

export function resolveInitValues(ir: IR, paramValues?: Record<string, number | boolean>): { ok: true; values: Value[] } | { ok: false; errors: Diagnostic[] } {
  const params: Record<string, number | boolean> = Object.create(null);
  for (const p of ir.params) params[p.name] = paramValues && Object.hasOwn(paramValues, p.name) ? paramValues[p.name] : p.value;
  const values: Value[] = [], errors: Diagnostic[] = [];
  ir.vars.forEach((v, i) => {
    const res = evalVarInit(v, params);
    if (res.ok) values.push(res.value);
    else errors.push({ path: `vars[${i}].init`, code: res.code, message: res.message });
  });
  return errors.length ? { ok: false, errors } : { ok: true, values };
}

export function resolvedInits(ir: IR): Value[] {
  const res = resolveInitValues(ir);
  return res.ok ? res.values : ir.vars.map((v) => v.init as Value);
}

export function typeEnv(ir: IR, { step = false } = {}) {
  const env: Record<string, 'bool' | 'num' | 'str'> = Object.create(null);
  for (const v of ir.vars) env[v.name] = exprType(v.type);
  for (const p of ir.params) env[p.name] = exprType(p.type);
  for (const a of ir.assumptions) env[a.id] = 'bool';
  if (step) {
    for (const v of ir.vars) env[`prev_${v.name}`] = env[`next_${v.name}`] = exprType(v.type);
    env.action = 'str';
  }
  return env;
}

export const inDomain = (v: VarDef, value: unknown) =>
  (v.type === 'int' ? typeof value === 'number' && safeInt(value) && value >= v.min && value <= v.max
    : v.type === 'bool' ? typeof value === 'boolean' : typeof value === 'string' && v.values.includes(value));

export function validateParamOverrides(ir: IR, overrides?: VerifyOptions['params']): Diagnostic[] {
  if (overrides === undefined) return [];
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
    return [{ path: 'params', code: 'schema', message: 'params overrides must be a plain object' }];
  }
  const errors: Diagnostic[] = [], declared = new Map(ir.params.map((p) => [p.name, p]));
  const desc = (val: unknown) => (val && typeof val === 'object' ? '[object]' : String(val));
  for (const key of Object.keys(overrides)) {
    const val = (overrides as Record<string, unknown>)[key];
    if (val === undefined) continue;
    const p = declared.get(key);
    if (!p) errors.push({ path: `params.${key}`, code: 'unknown_parameter', message: `unknown parameter override "${key}"` });
    else if (p.type === 'int') {
      if (typeof val !== 'number' || !safeInt(val)) {
        errors.push({ path: `params.${p.name}`, code: 'schema', message: `override for int parameter "${p.name}" must be a safe integer (got ${desc(val)})` });
      } else if ((safeInt(p.min) && val < p.min) || (safeInt(p.max) && val > p.max)) {
        errors.push({ path: `params.${p.name}`, code: 'domain', message: `override ${val} for parameter "${p.name}" is outside [${p.min}, ${p.max}]` });
      }
    } else if (typeof val !== 'boolean') {
      errors.push({ path: `params.${p.name}`, code: 'schema', message: `override for bool parameter "${p.name}" must be true or false (got ${desc(val)})` });
    }
  }
  return errors;
}

export function resolveConfig(ir: IR, opts: VerifyOptions = {}) {
  const assume: Record<string, Reading> = Object.create(null);
  for (const a of ir.assumptions) {
    const o = opts.assumptions && Object.hasOwn(opts.assumptions, a.id) ? opts.assumptions[a.id] : undefined;
    assume[a.id] = o !== undefined && ASSUME_STATES.includes(o) ? o : a.defaultState ?? 'unknown';
  }
  const params: Record<string, number | boolean> = Object.create(null);
  for (const p of ir.params) params[p.name] = opts.params && Object.hasOwn(opts.params, p.name) ? opts.params[p.name]! : p.value;
  const depth = opts.depth !== undefined && safeInt(opts.depth) ? opts.depth : ir.depth ?? DEFAULT_DEPTH;
  return { assume, params, depth: Math.max(LIMITS.depthMin, Math.min(LIMITS.depthMax, depth)) };
}

export function applyConfig(ir: IR, opts: VerifyOptions = {}) {
  const out = cloneIR(ir), cfg = resolveConfig(ir, opts);
  for (const p of out.params) p.value = cfg.params[p.name];
  for (const a of out.assumptions) a.defaultState = cfg.assume[a.id];
  out.depth = cfg.depth;
  return out;
}

function enumLiteralIssues(ast: Expression, ir: IR, step: boolean) {
  const issues: string[] = [], enums = new Map<string, string[]>();
  for (const v of ir.vars) {
    if (v.type !== 'enum') continue;
    enums.set(v.name, v.values);
    if (step) {
      enums.set(`prev_${v.name}`, v.values);
      enums.set(`next_${v.name}`, v.values);
    }
  }
  if (step) enums.set('action', ir.actions.map((a) => a.id));
  walk(ast, (n) => {
    const pair = matchIdStr(n, ['==', '!=']);
    const allowed = pair ? enums.get(pair[0]) : undefined;
    if (allowed && !allowed.includes(pair![1])) {
      issues.push(`'${pair![1]}' is not a possible value of ${pair![0]} (allowed: ${allowed.map((x) => `'${x}'`).join(', ')})`);
    }
  });
  return issues;
}

function resultLiterals(ast: Expression, out: string[] = []) {
  if (ast.t === 'str') out.push(ast.v);
  else if (ast.t === 'cond') {
    resultLiterals(ast.a, out);
    resultLiterals(ast.b, out);
  } else if (ast.t === 'call' && ast.fn === 'if') {
    resultLiterals(ast.args[1], out);
    resultLiterals(ast.args[2], out);
  }
  return out;
}

export function validateRawIRContainers(input: unknown): Diagnostic[] {
  const errors: Diagnostic[] = [];
  const err = (path: string, message: string) => { errors.push({ path, code: 'schema', message }); };
  const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));
  if (!isObj(input)) {
    err('', 'IR must be a JSON object');
    return errors;
  }
  for (const key of ['vars', 'actions', 'invariants'] as const) {
    if (!Array.isArray(input[key])) err(key, `"${key}" must be an array`);
  }
  for (const key of ['params', 'assumptions', 'sourceClauses', 'unsupportedClauses'] as const) {
    if (input[key] !== undefined && !Array.isArray(input[key])) err(key, `"${key}" must be an array`);
  }
  for (const key of ['vars', 'params', 'assumptions', 'actions', 'invariants', 'sourceClauses', 'unsupportedClauses'] as const) {
    const items = input[key];
    if (!Array.isArray(items)) continue;
    items.forEach((item, i) => {
      if (!isObj(item)) {
        err(`${key}[${i}]`, `"${key}[${i}]" must be an object`);
        return;
      }
      if (key === 'actions') {
        if (!Array.isArray(item.effects)) err(`actions[${i}].effects`, `"actions[${i}].effects" must be an array`);
        else item.effects.forEach((e, j) => {
          if (!isObj(e)) err(`actions[${i}].effects[${j}]`, `"actions[${i}].effects[${j}]" must be an object`);
        });
      } else if (key === 'vars' && item.values !== undefined && !Array.isArray(item.values)) {
        err(`vars[${i}].values`, `"vars[${i}].values" must be an array`);
      }
    });
  }
  if (input.diagram !== undefined && input.diagram !== null) {
    if (!isObj(input.diagram)) err('diagram', '"diagram" must be an object or null');
    else {
      if (input.diagram.entities !== undefined && !Array.isArray(input.diagram.entities)) err('diagram.entities', '"diagram.entities" must be an array');
      if (input.diagram.edges !== undefined && !Array.isArray(input.diagram.edges)) err('diagram.edges', '"diagram.edges" must be an array');
    }
  }
  return errors;
}

export function validateIR(input: unknown): ValidationResult {
  const errors: Diagnostic[] = [], warnings: Diagnostic[] = [];
  const err = (path: string, code: string, message: string): void => {
    errors.push({ path, code, message });
  };
  const warn = (path: string, code: string, message: string): void => {
    warnings.push({ path, code, message });
  };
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
  for (const [key, max] of [
    ['vars', LIMITS.vars], ['params', LIMITS.params], ['assumptions', LIMITS.assumptions],
    ['actions', LIMITS.actions], ['invariants', LIMITS.invariants], ['sourceClauses', LIMITS.clauses],
  ] as const) if (ir[key].length > max) err(key, 'limit', `at most ${max} ${key} are supported (got ${ir[key].length})`);
  if (!ir.vars.length) err('vars', 'empty', 'the model needs at least one state variable');
  if (!ir.actions.length) err('actions', 'empty', 'the model needs at least one action');
  if (!ir.invariants.length) err('invariants', 'empty', 'the model needs at least one invariant to check');

  const clauseIds = new Set<string>();
  ir.sourceClauses.forEach((c, i) => {
    if (!c.id) err(`sourceClauses[${i}].id`, 'schema', 'clause id is required');
    else if (clauseIds.has(c.id)) err(`sourceClauses[${i}].id`, 'duplicate', `duplicate clause id "${c.id}"`);
    clauseIds.add(c.id);
    if (!c.text?.trim()) err(`sourceClauses[${i}].text`, 'schema', 'clause text is required');
  });
  const checkClause = (path: string, cid?: string) => {
    if (cid && !clauseIds.has(cid)) warn(path, 'unknown_clause', `references clause "${cid}" which is not in sourceClauses`);
  };
  ir.unsupportedClauses.forEach((u, i) => {
    if (!u.reason?.trim()) err(`unsupportedClauses[${i}].reason`, 'schema', 'an unsupported clause needs a reason');
    if (!u.text?.trim()) err(`unsupportedClauses[${i}].text`, 'schema', 'an unsupported clause needs its text');
    checkClause(`unsupportedClauses[${i}].clauseId`, u.clauseId);
  });

  const names = new Map<string, string>();
  const validIdent = (path: string, id: string, label: string) => {
    if (typeof id !== 'string' || !IDENT_RE.test(id)) err(path, 'identifier', `${label} "${id}" must match ${IDENT_RE.source}`);
    else if (RESERVED_WORDS.includes(id)) err(path, 'identifier', `"${id}" is a reserved word`);
    else return true;
    return false;
  };
  const claim = (path: string, name: string, kind: string) => {
    if (!validIdent(path, name, `${kind} name`)) return;
    if (name.startsWith('prev_') || name.startsWith('next_')) err(path, 'identifier', `"${name}" may not start with prev_ or next_ (reserved for step invariants)`);
    else if (names.has(name)) err(path, 'duplicate', `"${name}" is already used as a ${names.get(name)}`);
    else names.set(name, kind);
  };
  const checkScopedId = (path: string, id: string, kind: string, seen: Set<string>) => {
    if (validIdent(path, id, `${kind} id`) && seen.has(id)) err(path, 'duplicate', `duplicate ${kind} id "${id}"`);
    seen.add(id);
  };

  ir.vars.forEach((v, i) => {
    const p = `vars[${i}]`;
    claim(`${p}.name`, v.name, 'variable');
    if (!VAR_TYPES.includes(v.type)) return err(`${p}.type`, 'schema', `variable type must be one of ${VAR_TYPES.join(', ')}`);
    if (v.type === 'int') {
      if (!safeInt(v.min) || !safeInt(v.max)) err(p, 'schema', `int variable "${v.name}" needs safe integer min and max`);
      else if (v.min > v.max) err(p, 'schema', `variable "${v.name}" has min > max`);
      else if (v.max - v.min > LIMITS.intSpan) err(p, 'limit', `variable "${v.name}" spans more than ${LIMITS.intSpan} values; tighten min/max`);
      if (typeof v.init !== 'string') {
        if (!safeInt(v.init)) err(`${p}.init`, 'schema', `init of int variable "${v.name}" must be a safe integer`);
        else if (safeInt(v.min) && safeInt(v.max) && (v.init < v.min || v.init > v.max)) err(`${p}.init`, 'domain', `init ${v.init} of "${v.name}" is outside [${v.min}, ${v.max}]`);
      }
    } else if (v.type === 'bool') {
      if (typeof v.init !== 'string' && typeof v.init !== 'boolean') err(`${p}.init`, 'schema', `init of bool variable "${v.name}" must be true or false`);
    } else if (!Array.isArray(v.values) || !v.values.length) {
      err(`${p}.values`, 'schema', `enum variable "${v.name}" needs a non-empty values list`);
    } else {
      if (v.values.length > LIMITS.enumValues) err(`${p}.values`, 'limit', `enum "${v.name}" has more than ${LIMITS.enumValues} values`);
      if (new Set(v.values).size !== v.values.length) err(`${p}.values`, 'duplicate', `enum "${v.name}" has duplicate values`);
      if (v.values.some((x) => typeof x !== 'string' || !/^[A-Za-z0-9_ .-]{1,40}$/.test(x))) err(`${p}.values`, 'schema', `enum "${v.name}" values must be short plain strings`);
    }
  });

  ir.params.forEach((q, i) => {
    const p = `params[${i}]`;
    claim(`${p}.name`, q.name, 'parameter');
    if (!PARAM_TYPES.includes(q.type)) return err(`${p}.type`, 'schema', `parameter type must be one of ${PARAM_TYPES.join(', ')}`);
    if (q.type === 'int') {
      if (!safeInt(q.value)) err(`${p}.value`, 'schema', `value of int parameter "${q.name}" must be a safe integer`);
      if ((q.min !== undefined && !safeInt(q.min)) || (q.max !== undefined && !safeInt(q.max))) err(p, 'schema', `int parameter "${q.name}" min and max must be safe integers`);
      else if (safeInt(q.min) && safeInt(q.max)) {
        if (q.min > q.max) err(p, 'schema', `parameter "${q.name}" has min > max`);
        else if (safeInt(q.value) && (q.value < q.min || q.value > q.max)) err(`${p}.value`, 'domain', `value ${q.value} of "${q.name}" is outside [${q.min}, ${q.max}]`);
      }
      if (q.step !== undefined && (!safeInt(q.step) || q.step <= 0)) err(`${p}.step`, 'schema', `step of int parameter "${q.name}" must be a positive safe integer`);
    } else if (typeof (q.value as unknown) !== 'boolean') err(`${p}.value`, 'schema', `value of bool parameter "${q.name}" must be true or false`);
    checkClause(`${p}.clauseId`, q.clauseId);
  });

  const pEnv = paramTypeEnv(ir), pVals: Record<string, number | boolean> = Object.create(null);
  let paramsValid = true;
  for (const q of ir.params) {
    if ((q.type === 'int' && safeInt(q.value)) || (q.type === 'bool' && typeof q.value === 'boolean')) pVals[q.name] = q.value;
    else paramsValid = false;
  }
  const pushCheckErrors = (path: string, res: ReturnType<typeof check>, hintStep = false) => {
    for (const m of res.errors) {
      const hint = hintStep && /^unknown identifier "((?:prev|next)_[^"]+|action)"/.test(m) ? ' — prev_/next_/action are only available in step invariants' : '';
      err(path, res.ast ? (m.startsWith('unknown identifier') ? 'unknown_identifier' : 'type') : 'parse', `${m}${hint}`);
    }
  };
  const checkEnumResult = (path: string, ast: Expression | null, v: Extract<VarDef, { type: 'enum' }>) => {
    if (ast) for (const lit of resultLiterals(ast)) if (!v.values.includes(lit)) err(path, 'enum_literal', `'${lit}' is not a possible value of ${v.name}`);
  };

  ir.vars.forEach((v, i) => {
    const p = `vars[${i}].init`;
    if (!VAR_TYPES.includes(v.type) || typeof v.init !== 'string') return;
    if (v.type === 'enum') {
      if (!Array.isArray(v.values) || !v.values.length || v.values.includes(v.init)) return;
      if (!v.init.trim() || (IDENT_RE.test(v.init.trim()) && !Object.hasOwn(pEnv, v.init.trim()))) {
        return err(p, 'domain', `init "${v.init}" of "${v.name}" is not one of its values`);
      }
    } else if (!v.init.trim()) return err(p, 'schema', `init of ${v.type} variable "${v.name}" cannot be empty`);
    const res = check(v.init, pEnv, exprType(v.type));
    pushCheckErrors(p, res);
    if (v.type === 'enum') checkEnumResult(p, res.ast, v);
    if (res.ok && paramsValid && (v.type !== 'int' || (safeInt(v.min) && safeInt(v.max) && v.min <= v.max))) {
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

  const plainEnv = typeEnv(ir), stepEnv = typeEnv(ir, { step: true }), varByName = new Map(ir.vars.map((v) => [v.name, v]));
  const checkExpr = (path: string, src: string, env: ReturnType<typeof typeEnv>, expected: 'num' | 'bool' | 'str', step: boolean) => {
    if (typeof src !== 'string' || !src.trim()) {
      err(path, 'parse', 'expression is empty');
      return null;
    }
    const res = check(src, env, expected);
    pushCheckErrors(path, res, !step);
    if (res.ast) for (const m of enumLiteralIssues(res.ast, ir, step)) err(path, 'enum_literal', m);
    return res.ast;
  };

  const actionIds = new Set<string>();
  ir.actions.forEach((a, i) => {
    const p = `actions[${i}]`;
    checkScopedId(`${p}.id`, a.id, 'action', actionIds);
    checkExpr(`${p}.guardExpr`, a.guardExpr, plainEnv, 'bool', false);
    if (!Array.isArray(a.effects)) return err(`${p}.effects`, 'schema', 'effects must be an array');
    if (!a.effects.length) warn(`${p}.effects`, 'no_effect', `action "${a.id}" has no effects and can never change the state`);
    if (a.effects.length > LIMITS.effects) err(`${p}.effects`, 'limit', `action "${a.id}" has more than ${LIMITS.effects} effects`);
    const seen = new Set<string>();
    a.effects.forEach((e, j) => {
      const ep = `${p}.effects[${j}]`, target = varByName.get(e.var);
      if (!target) return err(`${ep}.var`, 'unknown_identifier', `effect assigns to unknown variable "${e.var}"`);
      if (seen.has(e.var)) err(`${ep}.var`, 'duplicate', `action "${a.id}" assigns "${e.var}" twice`);
      seen.add(e.var);
      const ast = checkExpr(`${ep}.expr`, e.expr, plainEnv, exprType(target.type), false);
      if (target.type === 'enum') checkEnumResult(`${ep}.expr`, ast, target);
    });
    checkClause(`${p}.clauseId`, a.clauseId);
  });

  const invIds = new Set<string>();
  ir.invariants.forEach((v, i) => {
    const p = `invariants[${i}]`;
    checkScopedId(`${p}.id`, v.id, 'invariant', invIds);
    if (!INV_KINDS.includes(v.kind)) return err(`${p}.kind`, 'schema', `invariant kind must be one of ${INV_KINDS.join(', ')}`);
    checkExpr(`${p}.expr`, v.expr, v.kind === 'step' ? stepEnv : plainEnv, 'bool', v.kind === 'step');
    checkClause(`${p}.clauseId`, v.clauseId);
  });
  return { ok: errors.length === 0, errors, warnings };
}

export function eachIRExpr(ir: IR, fn: (src: string) => void) {
  for (const v of ir.vars) if (isInitExpr(v)) fn(String(v.init));
  for (const a of ir.actions) {
    fn(a.guardExpr);
    for (const e of a.effects) fn(e.expr);
  }
  for (const v of ir.invariants) fn(v.expr);
}

export function referencedIdentifiers(ir: IR) {
  const used = new Set<string>();
  eachIRExpr(ir, (src) => {
    try { walk(parse(src), (n) => { if (n.t === 'id') used.add(n.name.replace(/^(prev|next)_/, '')); }); }
    catch (e) { if (!(e instanceof ExprError)) throw e; }
  });
  return used;
}

export const formatDiagnostics = (items: Diagnostic[]) =>
  items.map((d, i) => `${i + 1}. [${d.code}] ${d.path ? `${d.path}: ` : ''}${d.message}`).join('\n');

const SAFE_UNIT_RE = /^[$%€£¥]$|^[A-Za-z][A-Za-z0-9/_-]{0,11}$/;
export function sanitizeUnit(unit?: string): string | undefined {
  const trimmed = typeof unit === 'string' ? unit.trim() : '';
  return trimmed && trimmed.length <= 12 && SAFE_UNIT_RE.test(trimmed) ? trimmed : undefined;
}

/** A count of exactly one takes the unit's singular ("1 sample", never "1 samples"); short symbols (ms, bps) are left alone. */
const singularUnit = (unit: string) => (/[A-Za-z]{4}$/.test(unit) && !/(?:ss|us|is|[bfkmr]ps)$/i.test(unit)
  ? unit.replace(/ies$/, 'y').replace(/(?<=[sxz]|ch|sh)es$/, '').replace(/s$/, '') : unit);

export function formatValue(value: unknown, unit?: string) {
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value !== 'number') return String(value);
  if (unit === '$') return `${value < 0 ? '−' : ''}$${Math.abs(value).toLocaleString('en-US')}`;
  if (unit === '%') return `${value}%`;
  return unit ? `${value} ${Math.abs(value) === 1 ? singularUnit(unit) : unit}` : String(value);
}

export function clauseParts<P extends { name: string }>(ir: { params: P[] }, srcText: string) {
  const byName = new Map(ir.params.map((p) => [p.name, p]));
  const parts: ({ t: 'text'; v: string } | { t: 'param'; name: string; param: P })[] = [];
  let last = 0;
  const src = String(srcText ?? '');
  for (const m of src.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
    const param = byName.get(m[1]);
    if (!param) continue;
    if (m.index > last) parts.push({ t: 'text', v: src.slice(last, m.index) });
    parts.push({ t: 'param', name: param.name, param });
    last = m.index + m[0].length;
  }
  if (last < src.length) parts.push({ t: 'text', v: src.slice(last) });
  return parts;
}

const UNIT_STOP = new Set(['a', 'an', 'the', 'of', 'per', 'in', 'on', 'at', 'to', 'for', 'from', 'by', 'with', 'within', 'after', 'before', 'each', 'every', 'is', 'are', 'that', 'which']);
const unitStem = (w: string) => w.toLowerCase().replace(/ies$/, 'y').replace(/(?<=[sxz]|ch|sh)es$/, '').replace(/s$/, '');

export function hasTrailingUnit(unit: string | undefined, nextText: string | undefined): boolean {
  const trimmed = unit && unit !== '$' && unit !== '%' && nextText ? unit.trim() : '';
  if (!trimmed || !/^[A-Za-z][A-Za-z0-9/_-]*(?:\s+[A-Za-z][A-Za-z0-9/_-]*)*$/.test(trimmed)) return false;
  const pattern = trimmed.split(/\s+/).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
  if (new RegExp(`^\\s+${pattern}(?![A-Za-z0-9_/])`, 'i').test(nextText!)) return true;
  // The prose may already name the unit in another form ("{n} service token", "{n} repeat samples", "{n} times").
  const ahead: string[] = [], word = /\s+([A-Za-z][A-Za-z'’-]*)(?![A-Za-z0-9_/])/y;
  for (let m = word.exec(nextText!); m && !UNIT_STOP.has(m[1].toLowerCase()); m = word.exec(nextText!)) if (ahead.push(m[1]) === 2) break;
  const head = unitStem(trimmed.split(/\s+/).at(-1)!);
  return /^times?$/i.test(ahead[0] ?? '') || ahead.some((w) => unitStem(w) === head);
}

export function renderClause(ir: { params: { name: string; value?: unknown; unit?: string }[] }, srcText: string, params: Record<string, Value> | null = null) {
  const parts = clauseParts(ir, srcText);
  return parts.map((part, i) => {
    if (part.t === 'text') return part.v;
    const val = params && Object.hasOwn(params, part.name) ? params[part.name] : part.param.value;
    const next = parts[i + 1];
    return formatValue(val, typeof val === 'number' && next?.t === 'text' && hasTrailingUnit(part.param.unit, next.v) ? undefined : part.param.unit);
  }).join('');
}

const looseText = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
/** The parts of a source clause left out of the check (empty when none), or 'all' when nothing in the checked model comes from it. */
export function uncheckedParts(ir: IR, c: IR['sourceClauses'][number]): 'all' | IR['unsupportedClauses'] {
  const outs = ir.unsupportedClauses.filter((u) => u.clauseId === c.id);
  if (!outs.length) return [];
  const whole = new RegExp(`^${clauseParts(ir, c.text).map((part) => (part.t === 'text' ? looseText(part.v) : '.*')).join('\\s*')}$`);
  const used = [ir.actions, ir.invariants, ir.assumptions, ir.params].some((list) => list.some((x) => x.clauseId === c.id));
  return !used || outs.some((u) => whole.test(looseText(u.text))) ? 'all' : outs;
}
