import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, evaluate, evalExprExact, typecheck, check, toSource, identifiers, tokenize, ExprError, MAX_EXPR_LENGTH } from '../shared/expr.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ev = (src: string, env = {}) => evaluate(src, env);

test('arithmetic follows conventional precedence and associativity', () => {
  assert.equal(ev('1 + 2 * 3'), 7);
  assert.equal(ev('(1 + 2) * 3'), 9);
  assert.equal(ev('10 - 4 - 3'), 3);
  assert.equal(ev('2 * 3 % 4'), 2);
  assert.equal(ev('-2 * -3'), 6);
  assert.equal(ev('7 / 2'), 3.5);
  assert.equal(ev('floor(7 / 2) + ceil(7 / 2)'), 7);
  assert.equal(ev('1.5 * 4'), 6);
});

test('modulo is floored like Python', () => {
  assert.equal(ev('7 % 3'), 1);
  assert.equal(ev('-7 % 3'), 2);
  assert.equal(ev('7 % -3'), -2);
});

test('comparisons and boolean operators, symbolic and keyword forms', () => {
  assert.equal(ev('1 < 2 && 2 <= 2 && 3 > 2 && 3 >= 3 && 1 == 1 && 1 != 2'), true);
  assert.equal(ev('true and not false or false'), true);
  assert.equal(ev('!true || false'), false);
  assert.equal(ev('not 1 > 2'), true, '`not` binds looser than comparison');
  assert.equal(ev('!(1 > 2) == true'), true);
  assert.equal(ev('a && b || c', { a: false, b: true, c: true }), true);
});

test('boolean operators short-circuit', () => {
  assert.equal(ev('x == 0 || 10 / x > 1', { x: 0 }), true);
  assert.equal(ev('x != 0 && 10 / x > 1', { x: 0 }), false);
  assert.equal(ev('x == 0 ? 0 : 10 / x', { x: 0 }), 0);
  assert.equal(ev('if(x == 0, 0, 10 / x)', { x: 0 }), 0);
});

test('ternary is right-associative and nests', () => {
  assert.equal(ev('a ? 1 : b ? 2 : 3', { a: false, b: true }), 2);
  assert.equal(ev('a ? b ? 1 : 2 : 3', { a: true, b: false }), 2);
});

test('whitelisted functions', () => {
  assert.equal(ev('min(3, 1, 2)'), 1);
  assert.equal(ev('max(3, 1, 2)'), 3);
  assert.equal(ev('abs(-4) + abs(4)'), 8);
  assert.equal(ev('floor(-1.5)'), -2);
  assert.equal(ev('ceil(-1.5)'), -1);
  assert.equal(ev("if(true, 'a', 'b')"), 'a');
});

test('enum strings compare by equality only', () => {
  assert.equal(ev("status == 'paid'", { status: 'paid' }), true);
  assert.equal(ev('status != "paid"', { status: 'cart' }), true);
  assert.throws(() => ev("status < 'paid'", { status: 'cart' }), ExprError);
});

test('syntax errors are reported, never executed', () => {
  for (const bad of ['', '   ', '1 +', '(1', '1 2', 'a = 1', 'a & b', 'a | b', 'x.y', 'a[0]', '`x`', 'a; b', '{a: 1}', "'unterminated", "'a\\nb'", '1..2', '3x', 'a ? b', 'min(1)', 'abs(1, 2)', 'if(true, 1)', 'foo(1)', 'min', '=> 1', 'a ?? b', 'a++']) {
    assert.throws(() => parse(bad), ExprError, `should reject: ${JSON.stringify(bad)}`);
  }
});

test('nothing dangerous is reachable through identifiers or calls', () => {
  const env = { x: 1 };
  for (const src of ['constructor', '__proto__', 'toString', 'process', 'globalThis', 'require', 'window']) {
    assert.throws(() => ev(src, env), /unknown identifier/, src);
  }
  for (const src of ['eval(1)', 'Function(1)', 'constructor(1)', 'require(1)', 'import(1)']) {
    assert.throws(() => parse(src), /unknown function/, src);
  }
  assert.throws(() => ev('f', { f: () => 1 }), /unknown identifier/, 'functions in the environment are not values');
  assert.throws(() => ev('o', { o: {} }), /unknown identifier/);
});

test('runtime type errors are strict', () => {
  assert.throws(() => ev('1 + true'), /expects a number/);
  assert.throws(() => ev('1 && true'), /expects a boolean/);
  assert.throws(() => ev('1 ? 2 : 3'), /expects a boolean/);
  assert.throws(() => ev("1 == '1'"), /different types/);
  assert.throws(() => ev('1 / 0'), /division by zero/);
  assert.throws(() => ev('1 % 0'), /modulo by zero/);
});

test('resource limits', () => {
  assert.throws(() => parse('1+'.repeat(MAX_EXPR_LENGTH)), /longer than/);
  assert.throws(() => parse(`${'('.repeat(200)}1${')'.repeat(200)}`), /nested too deeply/);
  assert.throws(() => parse(`${'!'.repeat(200)}true`), /nested too deeply/);
});

test('static type checking', () => {
  const types = { n: 'num', b: 'bool', s: 'str' } as const;
  assert.deepEqual(typecheck(parse('n + 1 > 2 && b'), types), { type: 'bool', errors: [] });
  assert.equal(typecheck(parse('n + b'), types).errors.length, 1);
  assert.match(typecheck(parse('missing > 1'), types).errors[0], /unknown identifier "missing"/);
  assert.match(typecheck(parse("s == 1"), types).errors[0], /compares/);
  assert.match(typecheck(parse("b ? 1 : 's'"), types).errors[0], /different types/);
  assert.equal(check('n >', types).ok, false);
  assert.match(check('n + 1', types, 'bool').errors[0], /must produce a boolean/);
  assert.equal(check("if(b, s, 'x') == 'x'", types, 'bool').ok, true);
});

test('identifiers and tokenizer', () => {
  assert.deepEqual([...identifiers(parse('a + min(b, c) > (d ? 1 : 2)'))].sort(), ['a', 'b', 'c', 'd']);
  assert.deepEqual(tokenize('a>=1').map((t) => t.v), ['a', '>=', 1, '']);
});

test('toSource round-trips to an equivalent expression', () => {
  const env = { a: true, b: false, x: 7, y: -3, s: 'p' };
  const samples = [
    '!(a && b) || x > 2 ? 1 : -2 * (3 + 4)',
    'x - (y - 2) - 1',
    'x / (y * 2) % 5',
    "a ? (b ? 1 : 2) : if(s == 'p', max(x, y), abs(y))",
    'not a or b and x + y * 2 >= 1',
    '-(x + y) * -x',
  ];
  for (const src of samples) {
    const ast = parse(src);
    const printed = toSource(ast);
    assert.deepEqual(evaluate(parse(printed), env), evaluate(ast, env), `${src} => ${printed}`);
  }
});

test('the codebase never uses eval or the Function constructor', () => {
  const offenders: string[] = [];
  const scan = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (['node_modules', '.git', '.venv', 'dist', 'test'].includes(name)) continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) { scan(p); continue; }
      if (!/\.(ts|js|html)$/.test(name)) continue;
      const text = readFileSync(p, 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n');
      if (/\beval\s*\(/.test(text) || /new\s+Function\b/.test(text) || /\bFunction\s*\(/.test(text)) offenders.push(p);
    }
  };
  scan(root);
  assert.deepEqual(offenders, []);
});

test('tokenizer rejects non-finite literals and carriage returns, toSource handles quotes cleanly, and env uses Object.hasOwn', () => {
  assert.throws(() => parse('9'.repeat(400)), /overflows/);
  assert.throws(() => parse("'hello\rworld'"), /newlines/);
  assert.equal(toSource(parse('"can\'t"')), '"can\'t"');
  assert.equal(evaluate(toSource(parse('"can\'t"')), {}), "can't");

  const proto = { leaked: 42 };
  const child = Object.create(proto);
  child.x = 1;
  assert.equal(evaluate('x', child), 1);
  assert.throws(() => evaluate('leaked', child), /unknown identifier "leaked"/);
});

test('exact rational arithmetic avoids IEEE-754 drift', () => {
  assert.equal(ev('0.1 + 0.2 == 0.3'), true);
  assert.equal(ev('0.1 + 0.2 != 0.3'), false);
  assert.equal(ev('0.3 % 0.1 == 0'), true);
  assert.equal(ev('floor((0.1 + 0.2) * 10)'), 3);
  assert.equal(ev('ceil((0.1 + 0.2) * 10)'), 3);
  for (let x = -50; x <= 50; x++) {
    assert.equal(ev('(x / 49) * 49 == x', { x }), true, `x=${x}`);
    assert.equal(ev('(x / 49) * 49', { x }), x, `exact int result for x=${x}`);
  }
  assert.equal(ev('min(1 / 3, 2 / 6) == 1 / 3'), true);
  assert.equal(ev('max(-1 / 3, -2 / 3) == -1 / 3'), true);
  assert.equal(ev('abs(-0.1 - 0.2) == 0.3'), true);
});

test('evalExprExact preserves exact rational denominators without IEEE-754 rounding', () => {
  const tiny = evalExprExact('1 + 1 / (1000000000 * 1000000000)', {});
  assert.deepEqual(tiny, { kind: 'rat', num: 1000000000000000001n, den: 1000000000000000000n });
  assert.deepEqual(evalExprExact('3 / 2', {}), { kind: 'rat', num: 3n, den: 2n });
  assert.deepEqual(evalExprExact('4 / 2', {}), { kind: 'rat', num: 2n, den: 1n });
  assert.deepEqual(evalExprExact('x == 1', { x: 1 }), { kind: 'bool', value: true });
  assert.deepEqual(evalExprExact("'ok'", {}), { kind: 'str', value: 'ok' });
});
