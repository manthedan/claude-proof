import type { IR, VarDef } from './types.ts';
import { type Expression, parse } from './expr.ts';

function referenceEmitter(ir: IR, previous: string, action: string) {
  const kindOf = classify(ir);
  return (name: string) => {
    const k = kindOf(name);
    switch (k.kind) {
      case 'var': return `s[${pyStr(name)}]`;
      case 'param': return `P[${pyStr(name)}]`;
      case 'assumption': return `A[${pyStr(name)}]`;
      case 'prev': return `${previous}[${pyStr(k.v.name)}]`;
      case 'next': return `s[${pyStr(k.v.name)}]`;
      case 'action': return action;
      default: throw new Error(`cannot generate code for unknown identifier "${name}"`);
    }
  };
}

// ---------------------------------------------------------------------------
// Small emit helpers
// ---------------------------------------------------------------------------
export function pyStr(s: unknown) {
  let out = '"';
  for (const ch of String(s)) {
    const cp = ch.codePointAt(0)!;
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (cp < 0x20 || cp === 0x7f) out += `\\x${cp.toString(16).padStart(2, '0')}`;
    else if (cp < 0x7f) out += ch;
    else if (cp <= 0xffff) out += `\\u${cp.toString(16).padStart(4, '0')}`;
    else out += `\\U${cp.toString(16).padStart(8, '0')}`;
  }
  return `${out}"`;
}
export const pyVal = (v: unknown) => (typeof v === 'boolean' ? (v ? 'True' : 'False') : typeof v === 'number' ? String(v) : pyStr(v));
export const pyName = (id: string) => String(id).replace(/[^A-Za-z0-9_]/g, '_');
export const oneLine = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim();
export const mdCell = (s: unknown) => String(s ?? '').replace(/\r?\n+/g, ' ').replace(/\|/g, '\\|').trim();
export const mdLine = (s: unknown) => String(s ?? '').replace(/\r?\n+/g, ' ').trim();
export const comment = (s: unknown, indent = '') => (oneLine(s) ? `${indent}# ${oneLine(s)}` : null);
export const pyDict = (obj: Record<string, unknown>) => `{${Object.entries(obj).map(([k, v]) => `${pyStr(k)}: ${pyVal(v)}`).join(', ')}}`;
export const pyTuple = (items: string[]) => (items.length === 1 ? `(${items[0]},)` : `(${items.join(', ')})`);
const unwrap = (code: string) => {
  if (!code.startsWith('(') || !code.endsWith(')')) return code;
  let depth = 0;
  for (let i = 0; i < code.length; i++) {
    if (code[i] === '(') depth++;
    else if (code[i] === ')') { depth--; if (depth === 0 && i < code.length - 1) return code; }
  }
  return code.slice(1, -1);
};

function classify(ir: IR) {
  type Reference = { kind: 'var' | 'prev' | 'next'; v: VarDef } | { kind: 'param' | 'assumption' | 'action' | 'unknown' };
  const kinds = new Map<string, Reference>();
  for (const v of ir.vars) kinds.set(v.name, { kind: 'var', v });
  for (const p of ir.params) kinds.set(p.name, { kind: 'param' });
  for (const a of ir.assumptions) kinds.set(a.id, { kind: 'assumption' });
  return (name: string): Reference => {
    if (name === 'action') return { kind: 'action' };
    const direct = kinds.get(name);
    if (direct) return direct;
    const m = /^(prev|next)_(.+)$/.exec(name);
    const base = m && kinds.get(m[2]);
    if (m && base?.kind === 'var') return { kind: m[1] === 'prev' ? 'prev' : 'next', v: base.v };
    return { kind: 'unknown' };
  };
}

// ---------------------------------------------------------------------------
// Expression -> plain Python (reference model)
// ---------------------------------------------------------------------------

/**
 * Translate a DSL expression into a Python expression with identical
 * semantics: true division, floored modulo, short-circuit boolean operators.
 * `step` selects the naming used inside step invariants.
 */
function numericLiteral(n: Extract<Expression, { t: 'num' }>, constructor: 'Fraction' | 'RealVal') {
  const raw = n.raw ?? String(n.v);
  if (/^-?[0-9]+$/.test(raw)) return BigInt(raw).toString();
  return `${constructor}(${pyStr(raw)})`;
}

export function toPython(src: string, ir: IR, { step = false } = {}) {
  const ref = referenceEmitter(ir, 'prev', 'action');
  const e = (n: Expression): string => {
    switch (n.t) {
      case 'num': return numericLiteral(n, 'Fraction');
      case 'bool': return n.v ? 'True' : 'False';
      case 'str': return pyStr(n.v);
      case 'id': return ref(n.name);
      case 'un': return n.op === '-' ? `(-${e(n.a)})` : `(not ${e(n.a)})`;
      case 'bin': {
        const a = e(n.a);
        const b = e(n.b);
        if (n.op === '&&') return `(${a} and ${b})`;
        if (n.op === '||') return `(${a} or ${b})`;
        if (n.op === '/') return `(Fraction(${unwrap(a)}) / Fraction(${unwrap(b)}))`;
        return `(${a} ${n.op} ${b})`;
      }
      case 'cond': return `(${e(n.a)} if ${e(n.c)} else ${e(n.b)})`;
      case 'call': {
        const args = n.args.map(e);
        if (n.fn === 'if') return `(${args[1]} if ${args[0]} else ${args[2]})`;
        if (n.fn === 'floor' || n.fn === 'ceil') return `math.${n.fn}(${unwrap(args[0])})`;
        return `${n.fn}(${args.map(unwrap).join(', ')})`;
      }
      default: throw new Error('malformed expression node');
    }
  };
  void step;
  return unwrap(e(parse(src)));
}

// ---------------------------------------------------------------------------
// Expression -> Z3 (python API)
// ---------------------------------------------------------------------------
const and = (...parts: (string | null)[]) => {
  const xs = parts.filter(Boolean);
  if (!xs.length) return null;
  return xs.length === 1 ? xs[0] : `And(${xs.join(', ')})`;
};

/**
 * Translate a DSL expression into z3py. Returns { code, def } where `def` is
 * a z3 condition under which evaluation does not hit a division/modulo by
 * zero (null when the expression can never fail). Short-circuit evaluation is
 * respected, so `d != 0 && n / d > 1` is always defined.
 */
export function toZ3(src: string, ir: IR) {
  const ref = referenceEmitter(ir, 'p', 'act');
  const e = (n: Expression): { code: string; def: string | null } => {
    switch (n.t) {
      case 'num': return { code: numericLiteral(n, 'RealVal'), def: null };
      case 'bool': return { code: `BoolVal(${n.v ? 'True' : 'False'})`, def: null };
      case 'str': return { code: `E(${pyStr(n.v)})`, def: null };
      case 'id': return { code: ref(n.name), def: null };
      case 'un': {
        const a = e(n.a);
        return { code: n.op === '-' ? `(-${a.code})` : `Not(${unwrap(a.code)})`, def: a.def };
      }
      case 'bin': {
        const a = e(n.a);
        const b = e(n.b);
        switch (n.op) {
          case '&&': return { code: `And(${unwrap(a.code)}, ${unwrap(b.code)})`, def: and(a.def, b.def && `Or(Not(${unwrap(a.code)}), ${b.def})`) };
          case '||': return { code: `Or(${unwrap(a.code)}, ${unwrap(b.code)})`, def: and(a.def, b.def && `Or(${unwrap(a.code)}, ${b.def})`) };
          case '/': return { code: `_div(${unwrap(a.code)}, ${unwrap(b.code)})`, def: and(a.def, b.def, `_nonzero(${unwrap(b.code)})`) };
          case '%': return { code: `_mod(${unwrap(a.code)}, ${unwrap(b.code)})`, def: and(a.def, b.def, `_nonzero(${unwrap(b.code)})`) };
          case '==': return { code: `_eq(${unwrap(a.code)}, ${unwrap(b.code)})`, def: and(a.def, b.def) };
          case '!=': return { code: `Not(_eq(${unwrap(a.code)}, ${unwrap(b.code)}))`, def: and(a.def, b.def) };
          default: return { code: `(${a.code} ${n.op} ${b.code})`, def: and(a.def, b.def) };
        }
      }
      case 'cond':
      case 'call': {
        if (n.t === 'cond' || n.fn === 'if') {
          const [c, a, b] = (n.t === 'cond' ? [n.c, n.a, n.b] : n.args).map(e);
          const branchDef = a.def || b.def ? `If(${unwrap(c.code)}, ${a.def ?? 'True'}, ${b.def ?? 'True'})` : null;
          return { code: `_ite(${unwrap(c.code)}, ${unwrap(a.code)}, ${unwrap(b.code)})`, def: and(c.def, branchDef) };
        }
        const args = n.args.map(e);
        return { code: `_${n.fn}(${args.map((x) => unwrap(x.code)).join(', ')})`, def: and(...args.map((x) => x.def)) };
      }
      default: throw new Error('malformed expression node');
    }
  };
  const out = e(parse(src));
  return { code: unwrap(out.code), def: out.def };
}

/**
 * True when the expression multiplies two state-dependent terms, or divides /
 * takes a modulus by one. Parameters are constants, so `rate * income / 100`
 * is linear; `wage * hours` is not.
 */
export function isNonlinear(src: string, ir: IR) {
  const kindOf = classify(ir);
  let nonlinear = false;
  const dependsOnState = (n: Expression): boolean => {
    switch (n.t) {
      case 'id': return !['param', 'assumption'].includes(kindOf(n.name).kind);
      case 'un': return dependsOnState(n.a);
      case 'bin': {
        const a = dependsOnState(n.a);
        const b = dependsOnState(n.b);
        if (n.op === '*' && a && b) nonlinear = true;
        if ((n.op === '/' || n.op === '%') && b) nonlinear = true;
        return a || b;
      }
      case 'cond': return [n.c, n.a, n.b].map(dependsOnState).some(Boolean);
      case 'call': return n.args.map(dependsOnState).some(Boolean);
      default: return false;
    }
  };
  dependsOnState(parse(src));
  return nonlinear;
}

// ---------------------------------------------------------------------------
// model_z3.py
// ---------------------------------------------------------------------------
export function header(lines: string[]) {
  return ['"""', ...lines.map((l) => l.replace(/\\/g, '/').replace(/"""/g, "'''")), '"""'];
}
