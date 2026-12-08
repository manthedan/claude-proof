import type { Value } from './types.ts';

type Token = ({ k: 'num'; v: number; raw: string } | { k: 'kw' | 'id' | 'op' | 'str' | 'eof'; v: string }) & { pos: number };
export type Expression =
  | { t: 'num'; v: number; raw?: string } | { t: 'bool'; v: boolean } | { t: 'str'; v: string } | { t: 'id'; name: string; pos?: number }
  | { t: 'un'; op: string; a: Expression } | { t: 'bin'; op: string; a: Expression; b: Expression }
  | { t: 'cond'; c: Expression; a: Expression; b: Expression } | { t: 'call'; fn: string; args: Expression[] };

type ExpressionType = 'num' | 'bool' | 'str';
type TypeEnvironment = Map<string, ExpressionType> | Record<string, ExpressionType>;
type Evaluator = (environment: Record<string, unknown>) => Value;
interface Rat { readonly num: bigint; readonly den: bigint }
export type ExactValue = { readonly kind: 'rat'; readonly num: bigint; readonly den: bigint } | { readonly kind: 'bool'; readonly value: boolean } | { readonly kind: 'str'; readonly value: string };
type ExactEvaluator = (environment: Record<string, unknown>) => ExactValue;
type InternalValue = Rat | boolean | string;
type InternalEvaluator = (environment: Record<string, unknown>) => InternalValue;

export class ExprError extends Error {
  readonly pos: number | null;
  constructor(message: string, pos: number | null = null) {
    super(message);
    this.name = 'ExprError';
    this.pos = pos;
  }
}

export const MAX_EXPR_LENGTH = 4000;
const MAX_DEPTH = 80;
export const FUNCTIONS: Readonly<Record<string, readonly [number, number]>> = Object.freeze({
  min: [2, 8], max: [2, 8], abs: [1, 1], floor: [1, 1], ceil: [1, 1], if: [3, 3],
});
const KEYWORDS = new Set(['true', 'false', 'and', 'or', 'not']);
export const PROTO_WORDS = Object.freeze([
  ...new Set([
    '__proto__', 'prototype', 'constructor', 'toString', 'valueOf', 'hasOwnProperty',
    'isPrototypeOf', 'propertyIsEnumerable', 'toLocaleString',
    '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__',
    ...Object.getOwnPropertyNames(Object.prototype),
  ]),
]);
export const RESERVED_WORDS = Object.freeze([...new Set([...KEYWORDS, ...Object.keys(FUNCTIONS), 'action', ...PROTO_WORDS])]);

const TWO_CHAR = new Set(['&&', '||', '==', '!=', '<=', '>=']);
const ONE_CHAR = new Set(['+', '-', '*', '/', '%', '<', '>', '!', '?', ':', '(', ')', ',']);
const isDigit = (c: string) => c >= '0' && c <= '9';
const isIdStart = (c: string) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_';
const isIdPart = (c: string) => isIdStart(c) || isDigit(c);
const describe = (t: Token) => (t.k === 'eof' ? 'end of expression' : t.k === 'str' ? `string "${t.v}"` : `"${t.v}"`);

export function tokenize(src: string) {
  if (typeof src !== 'string') throw new ExprError('expression must be a string');
  if (src.length > MAX_EXPR_LENGTH) throw new ExprError(`expression is longer than ${MAX_EXPR_LENGTH} characters`);
  const out: Token[] = [];
  let i = 0;
  const scan = (pred: (c: string) => boolean, start = i) => {
    let j = start;
    while (j < src.length && pred(src[j])) j++;
    return j;
  };
  while (i < src.length) {
    const c = src[i];
    if (' \t\n\r'.includes(c)) i++;
    else if (isDigit(c)) {
      let j = scan(isDigit);
      if (src[j] === '.' && isDigit(src[j + 1] ?? '')) j = scan(isDigit, j + 1);
      if (j < src.length && isIdStart(src[j])) throw new ExprError(`malformed number near "${src.slice(i, j + 1)}"`, i);
      const raw = src.slice(i, j), v = Number(raw);
      if (!Number.isFinite(v)) throw new ExprError(`number literal overflows near "${raw}"`, i);
      out.push({ k: 'num', v, raw, pos: i });
      i = j;
    } else if (isIdStart(c)) {
      const j = scan(isIdPart), word = src.slice(i, j);
      out.push({ k: KEYWORDS.has(word) ? 'kw' : 'id', v: word, pos: i });
      i = j;
    } else if (c === "'" || c === '"') {
      const end = src.indexOf(c, i + 1);
      if (end < 0) throw new ExprError('unterminated string literal', i);
      const text = src.slice(i + 1, end);
      if (text.includes('\\') || text.includes('\n') || text.includes('\r')) throw new ExprError('string literals may not contain backslashes or newlines', i);
      out.push({ k: 'str', v: text, pos: i });
      i = end + 1;
    } else if (TWO_CHAR.has(src.slice(i, i + 2))) {
      out.push({ k: 'op', v: src.slice(i, i + 2), pos: i });
      i += 2;
    } else if (c === '=') throw new ExprError('assignment "=" is not allowed; use "==" to compare', i);
    else if (c === '&' || c === '|') throw new ExprError(`use "${c}${c}" (or "${c === '&' ? 'and' : 'or'}") for boolean logic`, i);
    else if (ONE_CHAR.has(c)) {
      out.push({ k: 'op', v: c, pos: i });
      i++;
    } else throw new ExprError(`unexpected character "${c}"`, i);
  }
  out.push({ k: 'eof', v: '', pos: src.length });
  return out;
}

const BIN_LEVELS = [['==', '!='], ['<', '<=', '>', '>='], ['+', '-'], ['*', '/', '%']];

function parseTokens(toks: Token[]): Expression {
  let i = 0, depth = 0;
  const peek = () => toks[i], eat = () => toks[i++];
  const isOp = (v: string) => peek().k === 'op' && peek().v === v;
  const isKw = (v: string) => peek().k === 'kw' && peek().v === v;
  const expectOp = (v: string) => {
    if (!isOp(v)) throw new ExprError(`expected "${v}" but found ${describe(peek())}`, peek().pos);
    return eat();
  };
  const nested = <T>(fn: () => T): T => {
    if (++depth > MAX_DEPTH) throw new ExprError('expression is nested too deeply');
    const out = fn();
    depth--;
    return out;
  };

  const primary = (): Expression => {
    const t = peek();
    if (t.k === 'num') return (eat(), { t: 'num', v: t.v, raw: t.raw });
    if (t.k === 'str') return (eat(), { t: 'str', v: t.v });
    if (t.k === 'kw' && (t.v === 'true' || t.v === 'false')) return (eat(), { t: 'bool', v: t.v === 'true' });
    if (t.k === 'id') {
      eat();
      if (isOp('(')) {
        if (!Object.hasOwn(FUNCTIONS, t.v)) throw new ExprError(`unknown function "${t.v}" (allowed: ${Object.keys(FUNCTIONS).join(', ')})`, t.pos);
        eat();
        const args: Expression[] = [];
        if (!isOp(')')) do { args.push(ternary()); } while (isOp(',') && eat());
        expectOp(')');
        const [lo, hi] = FUNCTIONS[t.v];
        if (args.length < lo || args.length > hi) {
          throw new ExprError(`${t.v}() takes ${lo === hi ? lo : `${lo}-${hi}`} argument${hi === 1 ? '' : 's'}, got ${args.length}`, t.pos);
        }
        return { t: 'call', fn: t.v, args };
      }
      if (Object.hasOwn(FUNCTIONS, t.v)) throw new ExprError(`"${t.v}" is a function; call it as ${t.v}(...)`, t.pos);
      return { t: 'id', name: t.v, pos: t.pos };
    }
    if (isOp('(')) {
      eat();
      const e = ternary();
      expectOp(')');
      return e;
    }
    throw new ExprError(`unexpected ${describe(t)}`, t.pos);
  };

  const unary = (): Expression => (isOp('-') || isOp('!') ? nested(() => ({ t: 'un', op: String(eat().v), a: unary() })) : primary());
  const bin = (level: number): Expression => {
    if (level >= BIN_LEVELS.length) return unary();
    let a = bin(level + 1);
    while (peek().k === 'op' && BIN_LEVELS[level].includes(String(peek().v))) a = { t: 'bin', op: String(eat().v), a, b: bin(level + 1) };
    return a;
  };
  const notExpr = (): Expression => (isKw('not') ? nested(() => (eat(), { t: 'un', op: '!', a: notExpr() })) : bin(0));
  const logic = (op: '&&' | '||', kw: 'and' | 'or', next: () => Expression): Expression => {
    let a = next();
    while (isOp(op) || isKw(kw)) {
      eat();
      a = { t: 'bin', op, a, b: next() };
    }
    return a;
  };
  const orExpr = () => logic('||', 'or', () => logic('&&', 'and', notExpr));
  const ternary = (): Expression => nested(() => {
    const c = orExpr();
    if (!isOp('?')) return c;
    eat();
    const a = ternary();
    expectOp(':');
    return { t: 'cond', c, a, b: ternary() };
  });

  const ast = ternary();
  if (peek().k !== 'eof') throw new ExprError(`unexpected ${describe(peek())} after end of expression`, peek().pos);
  return ast;
}

const astCache = new Map<string, Expression>();
export function parse(src: string) {
  if (typeof src !== 'string') throw new ExprError('expression must be a string');
  const hit = astCache.get(src);
  if (hit) return hit;
  if (!src.trim()) throw new ExprError('expression is empty');
  const ast = parseTokens(tokenize(src));
  if (astCache.size > 5000) astCache.clear();
  astCache.set(src, ast);
  return ast;
}

export function walk(ast: Expression, fn: (node: Expression) => void) {
  fn(ast);
  if (ast.t === 'un') walk(ast.a, fn);
  else if (ast.t === 'bin') [ast.a, ast.b].forEach((c) => walk(c, fn));
  else if (ast.t === 'cond') [ast.c, ast.a, ast.b].forEach((c) => walk(c, fn));
  else if (ast.t === 'call') ast.args.forEach((c) => walk(c, fn));
}

export function mapAst(node: Expression, fn: (n: Expression) => Expression): Expression {
  const next: Expression = node.t === 'un' ? { t: 'un', op: node.op, a: mapAst(node.a, fn) }
    : node.t === 'bin' ? { t: 'bin', op: node.op, a: mapAst(node.a, fn), b: mapAst(node.b, fn) }
      : node.t === 'cond' ? { t: 'cond', c: mapAst(node.c, fn), a: mapAst(node.a, fn), b: mapAst(node.b, fn) }
        : node.t === 'call' ? { t: 'call', fn: node.fn, args: node.args.map((arg) => mapAst(arg, fn)) }
          : node;
  return fn(next);
}

export function matchIdStr(n: Expression, ops: readonly string[]): [string, string] | null {
  if (n.t !== 'bin' || !ops.includes(n.op)) return null;
  if (n.a.t === 'id' && n.b.t === 'str') return [n.a.name, n.b.v];
  return n.b.t === 'id' && n.a.t === 'str' ? [n.b.name, n.a.v] : null;
}

export function identifiers(ast: Expression) {
  const out = new Set<string>();
  walk(ast, (n) => { if (n.t === 'id') out.add(n.name); });
  return out;
}

export function stringLiterals(ast: Expression) {
  const out = new Set<string>();
  walk(ast, (n) => { if (n.t === 'str') out.add(n.v); });
  return out;
}

const ARITH = new Set(['+', '-', '*', '/', '%']);
const RELOP = new Set(['<', '<=', '>', '>=']);
const label = (t: ExpressionType) => (t === 'num' ? 'a number' : t === 'bool' ? 'a boolean' : 'an enum value');

export function typecheck(ast: Expression, types: TypeEnvironment) {
  const errors: string[] = [];
  const lookup = types instanceof Map ? (n: string) => types.get(n) : (n: string) => (Object.hasOwn(types, n) ? types[n] : undefined);
  const want = (node: Expression, expected: ExpressionType, what: string) => {
    const got = go(node);
    if (got && got !== expected) errors.push(`${what} must be ${label(expected)} but is ${label(got)}`);
    return got;
  };
  const checkBranches = (aNode: Expression, bNode: Expression, where: string) => {
    const a = go(aNode), b = go(bNode);
    if (a && b && a !== b) errors.push(`branches of ${where} have different types (${label(a)} vs ${label(b)})`);
    return a ?? b;
  };
  function go(n: Expression): ExpressionType | null {
    if (n.t === 'num' || n.t === 'bool' || n.t === 'str') return n.t;
    if (n.t === 'id') {
      const ty = lookup(n.name);
      if (!ty) errors.push(`unknown identifier "${n.name}"`);
      return ty ?? null;
    }
    if (n.t === 'un') {
      const ty = n.op === '-' ? 'num' : 'bool';
      want(n.a, ty, n.op === '-' ? 'operand of unary "-"' : 'operand of "!"');
      return ty;
    }
    if (n.t === 'bin') {
      if (ARITH.has(n.op) || RELOP.has(n.op) || n.op === '&&' || n.op === '||') {
        const ty = n.op === '&&' || n.op === '||' ? 'bool' : 'num';
        want(n.a, ty, `left side of "${n.op}"`);
        want(n.b, ty, `right side of "${n.op}"`);
        return ARITH.has(n.op) ? 'num' : 'bool';
      }
      const a = go(n.a), b = go(n.b);
      if (a && b && a !== b) errors.push(`"${n.op}" compares ${label(a)} with ${label(b)}`);
      return 'bool';
    }
    if (n.t === 'cond') {
      want(n.c, 'bool', 'condition of "? :"');
      return checkBranches(n.a, n.b, '"? :"');
    }
    if (n.t === 'call') {
      if (n.fn === 'if') {
        want(n.args[0], 'bool', 'first argument of if()');
        return checkBranches(n.args[1], n.args[2], 'if()');
      }
      n.args.forEach((arg, idx) => want(arg, 'num', `argument ${idx + 1} of ${n.fn}()`));
      return 'num';
    }
    errors.push('malformed expression node');
    return null;
  }
  return { type: go(ast), errors };
}

// Exact BigInt rationals (parity with Z3 RealVal & Python Fraction)
const isRat = (v: unknown): v is Rat => typeof v === 'object' && v !== null;
function gcdBig(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a, y = b < 0n ? -b : b;
  while (y !== 0n) [x, y] = [y, x % y];
  return x;
}

export function reduceRational(num: bigint, den = 1n): Rat {
  if (den === 0n) throw new ExprError('division by zero');
  if (num === 0n) return { num: 0n, den: 1n };
  const [n, d] = den < 0n ? [-num, -den] : [num, den];
  if (d === 1n) return { num: n, den: 1n };
  const g = gcdBig(n, d);
  return { num: n / g, den: d / g };
}

function ratFromString(raw: string): Rat {
  const m = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(raw.trim());
  if (!m) throw new ExprError(`invalid number "${raw}"`);
  const frac = m[3] ?? '', exp = m[4] ? Number.parseInt(m[4], 10) : 0;
  if (Math.abs(exp) > 1000) throw new ExprError('arithmetic overflowed or produced a non-number');
  const digits = (m[1] === '-' ? -1n : 1n) * BigInt(m[2] + frac), shift = exp - frac.length;
  return shift >= 0 ? { num: digits * (10n ** BigInt(shift)), den: 1n } : reduceRational(digits, 10n ** BigInt(-shift));
}

function ratFromNumber(v: number): Rat {
  if (!Number.isFinite(v)) throw new ExprError('arithmetic overflowed or produced a non-number');
  return Number.isSafeInteger(v) ? { num: BigInt(v), den: 1n } : ratFromString(String(v));
}

const ratAddSub = (a: Rat, b: Rat, sign: 1n | -1n): Rat =>
  (a.den === 1n && b.den === 1n ? { num: a.num + sign * b.num, den: 1n } : reduceRational(a.num * b.den + sign * b.num * a.den, a.den * b.den));
const ratMul = (a: Rat, b: Rat): Rat =>
  (a.den === 1n && b.den === 1n ? { num: a.num * b.num, den: 1n } : reduceRational(a.num * b.num, a.den * b.den));
const ratDiv = (a: Rat, b: Rat): Rat => {
  if (b.num === 0n) throw new ExprError('division by zero');
  return reduceRational(a.num * b.den, a.den * b.num);
};
const ratRound = (a: Rat, up: boolean): bigint => {
  if (a.den === 1n) return a.num;
  const q = a.num / a.den, r = a.num % a.den;
  return up ? (r > 0n ? q + 1n : q) : (r < 0n ? q - 1n : q);
};
const ratMod = (a: Rat, b: Rat): Rat => {
  if (b.num === 0n) throw new ExprError('modulo by zero');
  return ratAddSub(a, ratMul(b, { num: ratRound(ratDiv(a, b), false), den: 1n }), -1n);
};
const ratCmp = (a: Rat, b: Rat): number => {
  const diff = a.den === 1n && b.den === 1n ? a.num - b.num : a.num * b.den - b.num * a.den;
  return diff < 0n ? -1 : diff > 0n ? 1 : 0;
};

function ratToNumber(r: Rat): number {
  let v = r.den === 1n ? Number(r.num) : Number(r.num) / Number(r.den);
  if (!Number.isFinite(v) && r.den !== 1n) {
    const shift = BigInt(Math.max(0, Math.max(r.num.toString(2).length, r.den.toString(2).length) - 1000));
    if (shift > 0n) v = Number(r.num >> shift) / Number(r.den >> shift);
  }
  if (!Number.isFinite(v)) throw new ExprError('arithmetic overflowed or produced a non-number');
  return v;
}

const show = (v: unknown) => (typeof v === 'string' ? `"${v}"` : isRat(v) ? (v.den === 1n ? String(v.num) : `${v.num}/${v.den}`) : String(v));
const asRat = (v: InternalValue, what: string): Rat => {
  if (!isRat(v)) throw new ExprError(`${what} expects a number, got ${show(v)}`);
  return v;
};
const asBool = (v: InternalValue, what: string) => {
  if (typeof v !== 'boolean') throw new ExprError(`${what} expects a boolean, got ${show(v)}`);
  return v;
};
function same(x: InternalValue, y: InternalValue, op: string) {
  if (isRat(x) && isRat(y)) return x.num === y.num && x.den === y.den;
  if (typeof x !== typeof y || isRat(x) !== isRat(y)) throw new ExprError(`"${op}" compares ${show(x)} with ${show(y)} (different types)`);
  return x === y;
}

const BIN_RAT: Record<string, (a: Rat, b: Rat) => InternalValue> = {
  '+': (a, b) => ratAddSub(a, b, 1n), '-': (a, b) => ratAddSub(a, b, -1n), '*': ratMul, '/': ratDiv, '%': ratMod,
  '<': (a, b) => ratCmp(a, b) < 0, '<=': (a, b) => ratCmp(a, b) <= 0, '>': (a, b) => ratCmp(a, b) > 0, '>=': (a, b) => ratCmp(a, b) >= 0,
};

function build(n: Expression): InternalEvaluator {
  if (n.t === 'num') {
    const v = n.raw ? ratFromString(n.raw) : ratFromNumber(n.v);
    return () => v;
  }
  if (n.t === 'bool' || n.t === 'str') return () => n.v;
  if (n.t === 'id') {
    return (env) => {
      if (!env || !Object.hasOwn(env, n.name)) throw new ExprError(`unknown identifier "${n.name}"`);
      const v = env[n.name];
      if (typeof v === 'number') return ratFromNumber(v);
      if (typeof v === 'boolean' || typeof v === 'string') return v;
      throw new ExprError(`unknown identifier "${n.name}"`);
    };
  }
  if (n.t === 'un') {
    const a = build(n.a);
    return n.op === '-'
      ? (env) => {
          const r = asRat(a(env), 'unary "-"');
          return { num: -r.num, den: r.den };
        }
      : (env) => !asBool(a(env), '"!"');
  }
  if (n.t === 'bin') {
    const a = build(n.a), b = build(n.b), ratOp = BIN_RAT[n.op];
    if (ratOp) return (env) => ratOp(asRat(a(env), `"${n.op}"`), asRat(b(env), `"${n.op}"`));
    if (n.op === '==' || n.op === '!=') return (env) => same(a(env), b(env), n.op) === (n.op === '==');
    if (n.op === '&&') return (env) => asBool(a(env), '"&&"') && asBool(b(env), '"&&"');
    if (n.op === '||') return (env) => asBool(a(env), '"||"') || asBool(b(env), '"||"');
    throw new ExprError(`unknown operator "${n.op}"`);
  }
  if (n.t === 'cond') {
    const [c, a, b] = [build(n.c), build(n.a), build(n.b)];
    return (env) => (asBool(c(env), '"? :"') ? a(env) : b(env));
  }
  if (n.t === 'call') {
    const args = n.args.map(build);
    if (n.fn === 'if') return (env) => (asBool(args[0](env), 'if()') ? args[1](env) : args[2](env));
    if (n.fn === 'min' || n.fn === 'max') {
      const want = n.fn === 'min' ? -1 : 1, tag = `${n.fn}()`;
      return (env) => {
        let best = asRat(args[0](env), tag);
        for (let i = 1; i < args.length; i++) {
          const cur = asRat(args[i](env), tag);
          if (ratCmp(cur, best) === want) best = cur;
        }
        return best;
      };
    }
    if (n.fn === 'abs') return (env) => {
      const r = asRat(args[0](env), 'abs()');
      return r.num < 0n ? { num: -r.num, den: r.den } : r;
    };
    if (n.fn === 'floor' || n.fn === 'ceil') return (env) => ({ num: ratRound(asRat(args[0](env), `${n.fn}()`), n.fn === 'ceil'), den: 1n });
    throw new ExprError(`unknown function "${n.fn}"`);
  }
  throw new ExprError('malformed expression node');
}

const cacheGet = <T>(map: WeakMap<Expression, T>, ast: Expression, make: () => T) => map.get(ast) ?? (map.set(ast, make()), map.get(ast)!);
const compiledInternal = new WeakMap<Expression, InternalEvaluator>();
const compiled = new WeakMap<Expression, Evaluator>();
const compiledExact = new WeakMap<Expression, ExactEvaluator>();
const buildCached = (ast: Expression) => cacheGet(compiledInternal, ast, () => build(ast));

export const compile = (ast: Expression): Evaluator => cacheGet(compiled, ast, () => {
  const inner = buildCached(ast);
  return (env) => {
    const v = inner(env);
    return isRat(v) ? ratToNumber(v) : v;
  };
});

export const compileExact = (ast: Expression): ExactEvaluator => cacheGet(compiledExact, ast, () => {
  const inner = buildCached(ast);
  return (env) => {
    const v = inner(env);
    return isRat(v) ? { kind: 'rat', num: v.num, den: v.den } : typeof v === 'boolean' ? { kind: 'bool', value: v } : { kind: 'str', value: v };
  };
});

export const evaluate = (srcOrAst: string | Expression, env: Record<string, unknown>) => compile(typeof srcOrAst === 'string' ? parse(srcOrAst) : srcOrAst)(env);
export const evalExprExact = (srcOrAst: string | Expression, env: Record<string, unknown>): ExactValue => compileExact(typeof srcOrAst === 'string' ? parse(srcOrAst) : srcOrAst)(env);

const PREC: Record<string, number> = { '||': 1, '&&': 2, '==': 4, '!=': 4, '<': 5, '<=': 5, '>': 5, '>=': 5, '+': 6, '-': 6, '*': 7, '/': 7, '%': 7 };

export function toSource(ast: Expression, parentPrec = 0): string {
  switch (ast.t) {
    case 'num': return ast.raw ?? String(ast.v);
    case 'bool': return String(ast.v);
    case 'str':
      if (!ast.v.includes("'")) return `'${ast.v}'`;
      if (!ast.v.includes('"')) return `"${ast.v}"`;
      throw new ExprError('string literal cannot contain both single and double quotes');
    case 'id': return ast.name;
    case 'un': return `${ast.op}${toSource(ast.a, 8)}`;
    case 'bin': {
      const p = PREC[ast.op], s = `${toSource(ast.a, p)} ${ast.op} ${toSource(ast.b, p + 1)}`;
      return p < parentPrec ? `(${s})` : s;
    }
    case 'cond': {
      const s = `${toSource(ast.c, 1)} ? ${toSource(ast.a, 0)} : ${toSource(ast.b, 0)}`;
      return parentPrec > 0 ? `(${s})` : s;
    }
    case 'call': return `${ast.fn}(${ast.args.map((a) => toSource(a, 0)).join(', ')})`;
    default: return '?';
  }
}

export function check(src: string, types: TypeEnvironment, expected: ExpressionType | null = null) {
  let ast: Expression;
  try { ast = parse(src); }
  catch (e) {
    return { ok: false, ast: null, type: null, errors: [(e instanceof Error ? e.message : String(e)) + (e instanceof ExprError && e.pos != null ? ` (at column ${e.pos + 1})` : '')] };
  }
  const { type, errors } = typecheck(ast, types), all = [...errors];
  if (expected && type && type !== expected && !errors.length) all.push(`expression must produce ${label(expected)} but produces ${label(type)}`);
  return { ok: all.length === 0, ast, type, errors: all };
}
