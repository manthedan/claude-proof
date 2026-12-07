import type { Value } from './types.ts';

type Token = ({ k: 'num'; v: number; raw: string } | { k: 'kw' | 'id' | 'op' | 'str' | 'eof'; v: string }) & { pos: number };
export type Expression =
  | { t: 'num'; v: number; raw?: string }
  | { t: 'bool'; v: boolean }
  | { t: 'str'; v: string }
  | { t: 'id'; name: string; pos?: number }
  | { t: 'un'; op: string; a: Expression }
  | { t: 'bin'; op: string; a: Expression; b: Expression }
  | { t: 'cond'; c: Expression; a: Expression; b: Expression }
  | { t: 'call'; fn: string; args: Expression[] };

type ExpressionType = 'num' | 'bool' | 'str';
type TypeEnvironment = Map<string, ExpressionType> | Record<string, ExpressionType>;
type Evaluator = (environment: Record<string, unknown>) => Value;
interface Rat { readonly num: bigint; readonly den: bigint }
export type ExactValue =
  | { readonly kind: 'rat'; readonly num: bigint; readonly den: bigint }
  | { readonly kind: 'bool'; readonly value: boolean }
  | { readonly kind: 'str'; readonly value: string };
type ExactEvaluator = (environment: Record<string, unknown>) => ExactValue;
type InternalValue = Rat | boolean | string;
type InternalEvaluator = (environment: Record<string, unknown>) => InternalValue;

// Safe expression language for Claude Proof.
//
// A hand-written tokenizer, recursive-descent parser, static type checker and
// closure-based evaluator. Nothing here ever touches eval() or new Function():
// expressions written by a person or by a model are only ever *interpreted*.
//
// Grammar (lowest to highest precedence):
//   ternary   := or ('?' ternary ':' ternary)?
//   or        := and (('||' | 'or') and)*
//   and       := not (('&&' | 'and') not)*
//   not       := 'not' not | equality
//   equality  := relation (('==' | '!=') relation)*
//   relation  := additive (('<' | '<=' | '>' | '>=') additive)*
//   additive  := term (('+' | '-') term)*
//   term      := unary (('*' | '/' | '%') unary)*
//   unary     := ('-' | '!') unary | primary
//   primary   := number | string | 'true' | 'false' | ident | call | '(' ternary ')'
//   call      := ('min'|'max'|'abs'|'floor'|'ceil'|'if') '(' args ')'
//
// Values are numbers, booleans or strings (strings exist only to name enum
// members and are compared with == / !=).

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

// name -> [minArity, maxArity]
export const FUNCTIONS: Readonly<Record<string, readonly [number, number]>> = Object.freeze({
  min: [2, 8],
  max: [2, 8],
  abs: [1, 1],
  floor: [1, 1],
  ceil: [1, 1],
  if: [3, 3],
});

const KEYWORDS = new Set(['true', 'false', 'and', 'or', 'not']);
export const PROTO_WORDS = Object.freeze([
  ...new Set([
    '__proto__', 'prototype', 'constructor', 'toString', 'valueOf',
    'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable', 'toLocaleString',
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

export function tokenize(src: string) {
  if (typeof src !== 'string') throw new ExprError('expression must be a string');
  if (src.length > MAX_EXPR_LENGTH) throw new ExprError(`expression is longer than ${MAX_EXPR_LENGTH} characters`);
  const out: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { i++; continue; }
    if (isDigit(c)) {
      let j = i;
      while (j < src.length && isDigit(src[j])) j++;
      if (src[j] === '.' && isDigit(src[j + 1] ?? '')) {
        j++;
        while (j < src.length && isDigit(src[j])) j++;
      }
      if (j < src.length && isIdStart(src[j])) throw new ExprError(`malformed number near "${src.slice(i, j + 1)}"`, i);
      const raw = src.slice(i, j);
      const v = Number(raw);
      if (!Number.isFinite(v)) throw new ExprError(`number literal overflows near "${raw}"`, i);
      out.push({ k: 'num', v, raw, pos: i });
      i = j;
      continue;
    }
    if (isIdStart(c)) {
      let j = i;
      while (j < src.length && isIdPart(src[j])) j++;
      const word = src.slice(i, j);
      out.push(KEYWORDS.has(word) ? { k: 'kw', v: word, pos: i } : { k: 'id', v: word, pos: i });
      i = j;
      continue;
    }
    if (c === "'" || c === '"') {
      const end = src.indexOf(c, i + 1);
      if (end < 0) throw new ExprError('unterminated string literal', i);
      const text = src.slice(i + 1, end);
      if (text.includes('\\') || text.includes('\n') || text.includes('\r')) throw new ExprError('string literals may not contain backslashes or newlines', i);
      out.push({ k: 'str', v: text, pos: i });
      i = end + 1;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (TWO_CHAR.has(two)) { out.push({ k: 'op', v: two, pos: i }); i += 2; continue; }
    if (c === '=') throw new ExprError('assignment "=" is not allowed; use "==" to compare', i);
    if (c === '&' || c === '|') throw new ExprError(`use "${c}${c}" (or "${c === '&' ? 'and' : 'or'}") for boolean logic`, i);
    if (ONE_CHAR.has(c)) { out.push({ k: 'op', v: c, pos: i }); i++; continue; }
    throw new ExprError(`unexpected character "${c}"`, i);
  }
  out.push({ k: 'eof', v: '', pos: src.length });
  return out;
}

class Parser {
  readonly toks: Token[];
  i: number;
  depth: number;
  constructor(tokens: Token[]) {
    this.toks = tokens;
    this.i = 0;
    this.depth = 0;
  }
  peek() { return this.toks[this.i]; }
  isOp(v: string) { const t = this.peek(); return t.k === 'op' && t.v === v; }
  isKw(v: string) { const t = this.peek(); return t.k === 'kw' && t.v === v; }
  eat() { return this.toks[this.i++]; }
  expectOp(v: string) {
    if (!this.isOp(v)) {
      const t = this.peek();
      throw new ExprError(`expected "${v}" but found ${describe(t)}`, t.pos);
    }
    return this.eat();
  }
  enter() { if (++this.depth > MAX_DEPTH) throw new ExprError('expression is nested too deeply'); }
  leave() { this.depth--; }

  ternary(): Expression {
    this.enter();
    const c = this.or();
    let node = c;
    if (this.isOp('?')) {
      this.eat();
      const a = this.ternary();
      this.expectOp(':');
      const b = this.ternary();
      node = { t: 'cond', c, a, b };
    }
    this.leave();
    return node;
  }
  or(): Expression {
    let a = this.and();
    while (this.isOp('||') || this.isKw('or')) { this.eat(); a = { t: 'bin', op: '||', a, b: this.and() }; }
    return a;
  }
  and(): Expression {
    let a = this.not();
    while (this.isOp('&&') || this.isKw('and')) { this.eat(); a = { t: 'bin', op: '&&', a, b: this.not() }; }
    return a;
  }
  not(): Expression {
    if (this.isKw('not')) {
      this.enter();
      this.eat();
      const a = this.not();
      this.leave();
      return { t: 'un', op: '!', a };
    }
    return this.equality();
  }
  equality(): Expression {
    let a = this.relation();
    while (this.isOp('==') || this.isOp('!=')) { const op = String(this.eat().v); a = { t: 'bin', op, a, b: this.relation() }; }
    return a;
  }
  relation(): Expression {
    let a = this.additive();
    while (this.isOp('<') || this.isOp('<=') || this.isOp('>') || this.isOp('>=')) {
      const op = String(this.eat().v);
      a = { t: 'bin', op, a, b: this.additive() };
    }
    return a;
  }
  additive(): Expression {
    let a = this.term();
    while (this.isOp('+') || this.isOp('-')) { const op = String(this.eat().v); a = { t: 'bin', op, a, b: this.term() }; }
    return a;
  }
  term(): Expression {
    let a = this.unary();
    while (this.isOp('*') || this.isOp('/') || this.isOp('%')) { const op = String(this.eat().v); a = { t: 'bin', op, a, b: this.unary() }; }
    return a;
  }
  unary(): Expression {
    if (this.isOp('-') || this.isOp('!')) {
      this.enter();
      const op = String(this.eat().v);
      const a = this.unary();
      this.leave();
      return { t: 'un', op, a };
    }
    return this.primary();
  }
  primary(): Expression {
    const t = this.peek();
    if (t.k === 'num') { this.eat(); return { t: 'num', v: t.v, raw: t.raw }; }
    if (t.k === 'str') { this.eat(); return { t: 'str', v: t.v }; }
    if (t.k === 'kw' && (t.v === 'true' || t.v === 'false')) { this.eat(); return { t: 'bool', v: t.v === 'true' }; }
    if (t.k === 'id') {
      this.eat();
      if (this.isOp('(')) {
        if (!Object.hasOwn(FUNCTIONS, t.v)) {
          throw new ExprError(`unknown function "${t.v}" (allowed: ${Object.keys(FUNCTIONS).join(', ')})`, t.pos);
        }
        this.eat();
        const args = [];
        if (!this.isOp(')')) {
          args.push(this.ternary());
          while (this.isOp(',')) { this.eat(); args.push(this.ternary()); }
        }
        this.expectOp(')');
        const [lo, hi] = FUNCTIONS[t.v];
        if (args.length < lo || args.length > hi) {
          const want = lo === hi ? `${lo}` : `${lo}-${hi}`;
          throw new ExprError(`${t.v}() takes ${want} argument${hi === 1 ? '' : 's'}, got ${args.length}`, t.pos);
        }
        return { t: 'call', fn: t.v, args };
      }
      if (Object.hasOwn(FUNCTIONS, t.v)) throw new ExprError(`"${t.v}" is a function; call it as ${t.v}(...)`, t.pos);
      return { t: 'id', name: t.v, pos: t.pos };
    }
    if (t.k === 'op' && t.v === '(') {
      this.eat();
      const e = this.ternary();
      this.expectOp(')');
      return e;
    }
    throw new ExprError(`unexpected ${describe(t)}`, t.pos);
  }
}

function describe(t: Token) {
  if (t.k === 'eof') return 'end of expression';
  if (t.k === 'str') return `string "${t.v}"`;
  return `"${t.v}"`;
}

const astCache = new Map<string, Expression>();

/** Parse source text into an AST. Throws ExprError with a position on failure. */
export function parse(src: string) {
  if (typeof src !== 'string') throw new ExprError('expression must be a string');
  const hit = astCache.get(src);
  if (hit) return hit;
  if (!src.trim()) throw new ExprError('expression is empty');
  const p = new Parser(tokenize(src));
  const ast = p.ternary();
  const t = p.peek();
  if (t.k !== 'eof') throw new ExprError(`unexpected ${describe(t)} after end of expression`, t.pos);
  if (astCache.size > 5000) astCache.clear();
  astCache.set(src, ast);
  return ast;
}

/** Walk every node of an AST. */
export function walk(ast: Expression, fn: (node: Expression) => void) {
  fn(ast);
  switch (ast.t) {
    case 'un': walk(ast.a, fn); break;
    case 'bin': walk(ast.a, fn); walk(ast.b, fn); break;
    case 'cond': walk(ast.c, fn); walk(ast.a, fn); walk(ast.b, fn); break;
    case 'call': ast.args.forEach((a) => walk(a, fn)); break;
    default: break;
  }
}

/** Set of identifier names referenced by an AST. */
export function identifiers(ast: Expression) {
  const out = new Set<string>();
  walk(ast, (n) => { if (n.t === 'id') out.add(n.name); });
  return out;
}

/** String literals used in an AST. */
export function stringLiterals(ast: Expression) {
  const out = new Set<string>();
  walk(ast, (n) => { if (n.t === 'str') out.add(n.v); });
  return out;
}

const ARITH = new Set(['+', '-', '*', '/', '%']);
const RELOP = new Set(['<', '<=', '>', '>=']);

/**
 * Static type check. `types` maps identifier -> 'num' | 'bool' | 'str'
 * (plain object or Map). Returns { type, errors } and never throws.
 */
export function typecheck(ast: Expression, types: TypeEnvironment) {
  const errors: string[] = [];
  const lookup = types instanceof Map ? (n: string) => types.get(n) : (n: string) => (Object.hasOwn(types, n) ? types[n] : undefined);
  const want = (node: Expression, expected: ExpressionType, what: string) => {
    const got = go(node);
    if (got && got !== expected) errors.push(`${what} must be ${label(expected)} but is ${label(got)}`);
    return got;
  };
  function go(n: Expression): ExpressionType | null {
    switch (n.t) {
      case 'num': return 'num';
      case 'bool': return 'bool';
      case 'str': return 'str';
      case 'id': {
        const ty = lookup(n.name);
        if (!ty) { errors.push(`unknown identifier "${n.name}"`); return null; }
        return ty;
      }
      case 'un':
        if (n.op === '-') { want(n.a, 'num', 'operand of unary "-"'); return 'num'; }
        want(n.a, 'bool', 'operand of "!"');
        return 'bool';
      case 'bin': {
        if (ARITH.has(n.op)) {
          want(n.a, 'num', `left side of "${n.op}"`);
          want(n.b, 'num', `right side of "${n.op}"`);
          return 'num';
        }
        if (RELOP.has(n.op)) {
          want(n.a, 'num', `left side of "${n.op}"`);
          want(n.b, 'num', `right side of "${n.op}"`);
          return 'bool';
        }
        if (n.op === '&&' || n.op === '||') {
          want(n.a, 'bool', `left side of "${n.op}"`);
          want(n.b, 'bool', `right side of "${n.op}"`);
          return 'bool';
        }
        const a = go(n.a);
        const b = go(n.b);
        if (a && b && a !== b) errors.push(`"${n.op}" compares ${label(a)} with ${label(b)}`);
        return 'bool';
      }
      case 'cond': {
        want(n.c, 'bool', 'condition of "? :"');
        const a = go(n.a);
        const b = go(n.b);
        if (a && b && a !== b) errors.push(`branches of "? :" have different types (${label(a)} vs ${label(b)})`);
        return a ?? b;
      }
      case 'call': {
        if (n.fn === 'if') {
          want(n.args[0], 'bool', 'first argument of if()');
          const a = go(n.args[1]);
          const b = go(n.args[2]);
          if (a && b && a !== b) errors.push(`branches of if() have different types (${label(a)} vs ${label(b)})`);
          return a ?? b;
        }
        n.args.forEach((arg, i) => want(arg, 'num', `argument ${i + 1} of ${n.fn}()`));
        return 'num';
      }
      default:
        errors.push('malformed expression node');
        return null;
    }
  }
  const type = go(ast);
  return { type, errors };
}

function label(t: ExpressionType) {
  return t === 'num' ? 'a number' : t === 'bool' ? 'a boolean' : t === 'str' ? 'an enum value' : 'unknown';
}

// Exact rational arithmetic (normalized { num, den } with den > 0n, gcd(|num|, den) == 1n).
// Keeps intermediate arithmetic bit-for-bit identical to Z3 RealVal and Python fractions.Fraction.
const isRat = (v: unknown): v is Rat => typeof v === 'object' && v !== null;

function gcdBig(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

export function reduceRational(num: bigint, den = 1n): Rat {
  if (den === 0n) throw new ExprError('division by zero');
  if (num === 0n) return { num: 0n, den: 1n };
  let n = num;
  let d = den;
  if (d < 0n) { n = -n; d = -d; }
  if (d === 1n) return { num: n, den: 1n };
  const g = gcdBig(n, d);
  return { num: n / g, den: d / g };
}

function ratFromString(raw: string): Rat {
  const m = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(raw.trim());
  if (!m) throw new ExprError(`invalid number "${raw}"`);
  const neg = m[1] === '-';
  const fracPart = m[3] ?? '';
  const exp = m[4] ? Number.parseInt(m[4], 10) : 0;
  if (Math.abs(exp) > 1000) throw new ExprError('arithmetic overflowed or produced a non-number');
  let digits = BigInt(m[2] + fracPart);
  if (neg) digits = -digits;
  const shift = exp - fracPart.length;
  if (shift >= 0) return { num: digits * (10n ** BigInt(shift)), den: 1n };
  return reduceRational(digits, 10n ** BigInt(-shift));
}

function ratFromNumber(v: number): Rat {
  if (!Number.isFinite(v)) throw new ExprError('arithmetic overflowed or produced a non-number');
  if (Number.isSafeInteger(v)) return { num: BigInt(v), den: 1n };
  return ratFromString(String(v));
}

function ratAdd(a: Rat, b: Rat): Rat {
  if (a.den === 1n && b.den === 1n) return { num: a.num + b.num, den: 1n };
  return reduceRational(a.num * b.den + b.num * a.den, a.den * b.den);
}

function ratSub(a: Rat, b: Rat): Rat {
  if (a.den === 1n && b.den === 1n) return { num: a.num - b.num, den: 1n };
  return reduceRational(a.num * b.den - b.num * a.den, a.den * b.den);
}

function ratMul(a: Rat, b: Rat): Rat {
  if (a.den === 1n && b.den === 1n) return { num: a.num * b.num, den: 1n };
  return reduceRational(a.num * b.num, a.den * b.den);
}

function ratDiv(a: Rat, b: Rat): Rat {
  if (b.num === 0n) throw new ExprError('division by zero');
  return reduceRational(a.num * b.den, a.den * b.num);
}

function ratFloorBig(a: Rat): bigint {
  if (a.den === 1n) return a.num;
  const q = a.num / a.den;
  const r = a.num % a.den;
  return r < 0n ? q - 1n : q;
}

function ratCeilBig(a: Rat): bigint {
  if (a.den === 1n) return a.num;
  const q = a.num / a.den;
  const r = a.num % a.den;
  return r > 0n ? q + 1n : q;
}

function ratMod(a: Rat, b: Rat): Rat {
  if (b.num === 0n) throw new ExprError('modulo by zero');
  const q = ratFloorBig(ratDiv(a, b));
  return ratSub(a, ratMul(b, { num: q, den: 1n }));
}

function ratCmp(a: Rat, b: Rat): number {
  if (a.den === 1n && b.den === 1n) return a.num < b.num ? -1 : a.num > b.num ? 1 : 0;
  const diff = a.num * b.den - b.num * a.den;
  return diff < 0n ? -1 : diff > 0n ? 1 : 0;
}

function ratToNumber(r: Rat): number {
  if (r.den === 1n) {
    const v = Number(r.num);
    if (!Number.isFinite(v)) throw new ExprError('arithmetic overflowed or produced a non-number');
    return v;
  }
  let v = Number(r.num) / Number(r.den);
  if (!Number.isFinite(v)) {
    const bits = Math.max(r.num.toString(2).length, r.den.toString(2).length);
    const shift = BigInt(Math.max(0, bits - 1000));
    if (shift > 0n) v = Number(r.num >> shift) / Number(r.den >> shift);
  }
  if (!Number.isFinite(v)) throw new ExprError('arithmetic overflowed or produced a non-number');
  return v;
}

const show = (v: unknown) => (typeof v === 'string' ? `"${v}"` : isRat(v) ? (v.den === 1n ? String(v.num) : `${v.num}/${v.den}`) : String(v));
const rat = (v: InternalValue, what: string): Rat => {
  if (!isRat(v)) throw new ExprError(`${what} expects a number, got ${show(v)}`);
  return v;
};
const bool = (v: InternalValue, what: string) => {
  if (typeof v !== 'boolean') throw new ExprError(`${what} expects a boolean, got ${show(v)}`);
  return v;
};

const compiledInternal = new WeakMap<Expression, InternalEvaluator>();
const compiled = new WeakMap<Expression, Evaluator>();
const compiledExact = new WeakMap<Expression, ExactEvaluator>();

function buildCached(ast: Expression): InternalEvaluator {
  let fn = compiledInternal.get(ast);
  if (!fn) {
    fn = build(ast);
    compiledInternal.set(ast, fn);
  }
  return fn;
}

/**
 * Compile an AST into a closure `(env) => value`. `env` is a plain object of
 * identifier -> value. Evaluation is strictly typed, uses exact rationals
 * internally, and never coerces.
 */
export function compile(ast: Expression) {
  let fn = compiled.get(ast);
  if (!fn) {
    const inner = buildCached(ast);
    fn = (env) => {
      const v = inner(env);
      return isRat(v) ? ratToNumber(v) : v;
    };
    compiled.set(ast, fn);
  }
  return fn;
}

/**
 * Compile an AST into an exact-rational closure `(env) => ExactValue` that
 * never rounds rationals through IEEE-754 `Number` before returning.
 */
export function compileExact(ast: Expression): ExactEvaluator {
  let fn = compiledExact.get(ast);
  if (!fn) {
    const inner = buildCached(ast);
    fn = (env) => {
      const v = inner(env);
      if (isRat(v)) return { kind: 'rat', num: v.num, den: v.den };
      if (typeof v === 'boolean') return { kind: 'bool', value: v };
      return { kind: 'str', value: v };
    };
    compiledExact.set(ast, fn);
  }
  return fn;
}

function build(n: Expression): InternalEvaluator {
  switch (n.t) {
    case 'num': {
      const v = n.raw ? ratFromString(n.raw) : ratFromNumber(n.v);
      return () => v;
    }
    case 'bool':
    case 'str': {
      const v = n.v;
      return () => v;
    }
    case 'id': {
      const name = n.name;
      return (env) => {
        if (!env || !Object.hasOwn(env, name)) throw new ExprError(`unknown identifier "${name}"`);
        const v = env[name];
        // Only plain data may flow out of the environment: this also keeps
        // inherited properties such as "constructor" unreachable.
        if (typeof v === 'number') return ratFromNumber(v);
        if (typeof v === 'boolean' || typeof v === 'string') return v;
        throw new ExprError(`unknown identifier "${name}"`);
      };
    }
    case 'un': {
      const a = build(n.a);
      if (n.op === '-') return (env) => { const x = rat(a(env), 'unary "-"'); return { num: -x.num, den: x.den }; };
      return (env) => !bool(a(env), '"!"');
    }
    case 'bin': {
      const a = build(n.a);
      const b = build(n.b);
      switch (n.op) {
        case '+': return (env) => ratAdd(rat(a(env), '"+"'), rat(b(env), '"+"'));
        case '-': return (env) => ratSub(rat(a(env), '"-"'), rat(b(env), '"-"'));
        case '*': return (env) => ratMul(rat(a(env), '"*"'), rat(b(env), '"*"'));
        case '/': return (env) => ratDiv(rat(a(env), '"/"'), rat(b(env), '"/"'));
        case '%': return (env) => ratMod(rat(a(env), '"%"'), rat(b(env), '"%"'));
        case '<': return (env) => ratCmp(rat(a(env), '"<"'), rat(b(env), '"<"')) < 0;
        case '<=': return (env) => ratCmp(rat(a(env), '"<="'), rat(b(env), '"<="')) <= 0;
        case '>': return (env) => ratCmp(rat(a(env), '">"'), rat(b(env), '">"')) > 0;
        case '>=': return (env) => ratCmp(rat(a(env), '">="'), rat(b(env), '">="')) >= 0;
        case '==': return (env) => same(a(env), b(env), '==');
        case '!=': return (env) => !same(a(env), b(env), '!=');
        case '&&': return (env) => bool(a(env), '"&&"') && bool(b(env), '"&&"');
        case '||': return (env) => bool(a(env), '"||"') || bool(b(env), '"||"');
        default: throw new ExprError(`unknown operator "${n.op}"`);
      }
    }
    case 'cond': {
      const c = build(n.c);
      const a = build(n.a);
      const b = build(n.b);
      return (env) => (bool(c(env), '"? :"') ? a(env) : b(env));
    }
    case 'call': {
      const args = n.args.map(build);
      switch (n.fn) {
        case 'if': return (env) => (bool(args[0](env), 'if()') ? args[1](env) : args[2](env));
        case 'min': return (env) => {
          let best = rat(args[0](env), 'min()');
          for (let i = 1; i < args.length; i++) {
            const cur = rat(args[i](env), 'min()');
            if (ratCmp(cur, best) < 0) best = cur;
          }
          return best;
        };
        case 'max': return (env) => {
          let best = rat(args[0](env), 'max()');
          for (let i = 1; i < args.length; i++) {
            const cur = rat(args[i](env), 'max()');
            if (ratCmp(cur, best) > 0) best = cur;
          }
          return best;
        };
        case 'abs': return (env) => {
          const x = rat(args[0](env), 'abs()');
          return x.num < 0n ? { num: -x.num, den: x.den } : x;
        };
        case 'floor': return (env) => ({ num: ratFloorBig(rat(args[0](env), 'floor()')), den: 1n });
        case 'ceil': return (env) => ({ num: ratCeilBig(rat(args[0](env), 'ceil()')), den: 1n });
        default: throw new ExprError(`unknown function "${n.fn}"`);
      }
    }
    default:
      throw new ExprError('malformed expression node');
  }
}

function same(x: InternalValue, y: InternalValue, op: string) {
  if (isRat(x) && isRat(y)) return x.num === y.num && x.den === y.den;
  if (typeof x !== typeof y || isRat(x) !== isRat(y)) {
    throw new ExprError(`"${op}" compares ${show(x)} with ${show(y)} (different types)`);
  }
  return x === y;
}

/** Parse (if needed) and evaluate against an environment object. */
export function evaluate(srcOrAst: string | Expression, env: Record<string, unknown>) {
  const ast = typeof srcOrAst === 'string' ? parse(srcOrAst) : srcOrAst;
  return compile(ast)(env);
}

/** Parse (if needed) and evaluate to an exact rational/bool/string without IEEE-754 rounding. */
export function evalExprExact(srcOrAst: string | Expression, env: Record<string, unknown>): ExactValue {
  const ast = typeof srcOrAst === 'string' ? parse(srcOrAst) : srcOrAst;
  return compileExact(ast)(env);
}

const PREC: Record<string, number> = { '||': 1, '&&': 2, '==': 4, '!=': 4, '<': 5, '<=': 5, '>': 5, '>=': 5, '+': 6, '-': 6, '*': 7, '/': 7, '%': 7 };

/** Print an AST back to canonical source text. */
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
      const p = PREC[ast.op];
      const s = `${toSource(ast.a, p)} ${ast.op} ${toSource(ast.b, p + 1)}`;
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

/**
 * Convenience used by validators and the UI: parse + typecheck in one call
 * without throwing. Returns { ok, ast, type, errors }.
 */
export function check(src: string, types: TypeEnvironment, expected: ExpressionType | null = null) {
  let ast;
  try {
    ast = parse(src);
  } catch (e) {
    return { ok: false, ast: null, type: null, errors: [(e instanceof Error ? e.message : String(e)) + (e instanceof ExprError && e.pos != null ? ` (at column ${e.pos + 1})` : '')] };
  }
  const { type, errors } = typecheck(ast, types);
  const all = [...errors];
  if (expected && type && type !== expected && !errors.length) all.push(`expression must produce ${label(expected)} but produces ${label(type)}`);
  return { ok: all.length === 0, ast, type, errors: all };
}
