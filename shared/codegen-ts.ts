import type { IR, CheckedModel } from './types.ts';
import { verify } from './solver.ts';
import { contractStatementLock, extractSpecDigest, sha256Hex } from './codegen-expressions.ts';
import { parse, type Expression } from './expr.ts';
import { resolvedInits } from './ir.ts';

const literal = JSON.stringify;

// Emit only trusted operators and helper calls. Identifiers and user strings are data.
function expression(node: Expression): string {
  switch (node.t) {
    case 'str': case 'bool': return literal(node.v);
    case 'num': return `decimal(${literal(node.raw ?? String(node.v))})`;
    case 'id': return `value(env[${literal(node.name)}])`;
    case 'un': return node.op === '!' ? `(!${expression(node.a)})` : `op("-", decimal("0"), ${expression(node.a)})`;
    case 'cond': return `(${expression(node.c)} ? ${expression(node.a)} : ${expression(node.b)})`;
    case 'call': {
      const args = node.args.map(expression);
      return node.fn === 'if' ? `(${args[0]} ? ${args[1]} : ${args[2]})` : `${node.fn}(${args.join(', ')})`;
    }
    case 'bin': {
      const a = expression(node.a), b = expression(node.b);
      return ['&&', '||'].includes(node.op) ? `(${a} ${node.op} ${b})` : `op(${literal(node.op)}, ${a}, ${b})`;
    }
  }
}

const arithmetic = `
function rat(n: bigint, d = 1n): Rational {
  if (!d) throw new RangeError('division by zero');
  if (d < 0n) return rat(-n, -d);
  let a = n < 0n ? -n : n, b = d;
  while (b) [a, b] = [b, a % b];
  return { n: n / a, d: d / a };
}
function decimal(text: string) {
  const [whole, frac = ''] = text.split('.');
  return rat(BigInt(whole + frac), 10n ** BigInt(frac.length));
}
const value = (x: State[string]) => typeof x === 'number' ? rat(BigInt(x)) : x;
function numeric(x: Exact) {
  if (typeof x !== 'object') throw new TypeError('Expected a rational');
  return x;
}
function floor(x: Exact) {
  const a = numeric(x);
  return rat(a.n / a.d - (a.n % a.d < 0n ? 1n : 0n));
}
function ceil(x: Exact) {
  const a = numeric(x);
  return rat(a.n / a.d + (a.n % a.d > 0n ? 1n : 0n));
}
function abs(x: Exact) {
  const a = numeric(x);
  return rat(a.n < 0n ? -a.n : a.n, a.d);
}
function op(operator: string, a: Exact, rhs: Exact): Exact {
  if (typeof a !== 'object') return operator === '==' ? a === rhs : a !== rhs;
  const b = numeric(rhs);
  const l = a.n * b.d, r = b.n * a.d;
  switch (operator) {
    case '==': return l === r;
    case '!=': return l !== r;
    case '<': return l < r;
    case '>': return l > r;
    case '<=': return l <= r;
    case '>=': return l >= r;
    case '+': return rat(l + r, a.d * b.d);
    case '-': return rat(l - r, a.d * b.d);
    case '*': return rat(a.n * b.n, a.d * b.d);
    case '/': return rat(l, r);
    case '%': return op('-', a, op('*', b, floor(op('/', a, b))));
    default: throw new Error('Unknown operator ' + operator);
  }
}
const min = (...xs: Exact[]) => xs.reduce((a,b) => op('<', a,b) ? a : b);
const max = (...xs: Exact[]) => xs.reduce((a,b) => op('>', a,b) ? a : b);
`;

interface Statements {
  params: { name: string; value: number | boolean }[];
  actions: { id: string; guardExpr: string; effects: { var: string; expr: string }[] }[];
  invariants: { id: string; kind: string; expr: string }[];
}

export function typescriptDeclarations(ir: Statements) {
  const expr = (src: string) => expression(parse(src));
  const actions = ir.actions.map(a => `  [${literal(a.id)}, env => ${expr(a.guardExpr)}, env => ({${a.effects.map(e => `[${literal(e.var)}]: ${expr(e.expr)}`).join(', ')}})]`);
  const invariants = ir.invariants.map(v => `  [${literal(v.id)}, ${literal(v.kind)}, env => ${expr(v.expr)}]`);
  return [
    `const params = ${literal(Object.fromEntries(ir.params.map(p => [p.name, p.value])))};`,
    `const actions: Action[] = [\n${actions.join(',\n')}\n];`,
    `const invariants: Invariant[] = [\n${invariants.join(',\n')}\n];`,
  ];
}

export function renderTypescriptBody(ir: IR, specMd: string, result?: CheckedModel) {
  const spec = extractSpecDigest(specMd);
  if (!spec.ok) throw new Error(spec.reason);
  const checked = result ?? verify(ir);
  if (!checked.ok) throw new Error('Cannot export an invalid IR');
  const specSha = sha256Hex(spec.canonicalSpec), lock = contractStatementLock(ir);
  const init = resolvedInits(ir);
  const traces = checked.branches.flatMap(b => [...Object.values(b.traces), ...Object.values(b.errorTraces)].filter(t => t !== null));
  return `import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { SystemUnderTest } from './sut_adapter.ts';

const CONTRACT_STATEMENTS_B64 = "${lock.b64}";
const SPEC_MD_SHA256 = "${specSha}";
type Rational = { n: bigint; d: bigint };
type Exact = Rational | boolean | string;
type State = Record<string, number | boolean | string>;
type World = Record<string, boolean>;
type ActionId = ${ir.actions.map(a => literal(a.id)).join(' | ') || 'never'};
type Action = [ActionId, (env: State) => Exact, (env: State) => Record<string, Exact>];
type Invariant = [string, string, (env: State) => Exact];
type Trace = { invariantId: string; assign: World; violatedAt: number; message?: string;
  steps: { actionId: ActionId | null; state: State }[] };
type Domain = { type: 'int'; min: number; max: number } | { type: 'enum'; values: string[] } | { type: 'bool' };

${typescriptDeclarations(ir).join('\n')}
const initial: State = ${literal(Object.fromEntries(ir.vars.map((v,i) => [v.name, init[i]])))};
const domains: Record<string, Domain> = ${literal(Object.fromEntries(ir.vars.map(v => [v.name, v.type === 'int' ? { type: v.type, min: v.min, max: v.max } : v.type === 'enum' ? { type: v.type, values: v.values } : { type: v.type }])))};
const worlds: World[] = ${literal(checked.branches.map(b => b.assign))};
const traces: Trace[] = ${literal(traces.map(t => ({
    invariantId: t.invariantId, assign: t.assign, violatedAt: t.violatedAt, ...('message' in t ? { message: t.message } : {}),
    steps: t.steps.map(({ actionId, state }) => ({ actionId, state })),
  })))};
${arithmetic}
function transition(state: State, world: World, [, guard, effects]: Action) {
  const env = { ...params, ...world, ...state };
  try {
    if (!guard(env)) return null;
    const next = { ...state };
    for (const [key, x] of Object.entries(effects(env))) {
      const dom = domains[key];
      if (dom.type === 'int') {
        if (typeof x !== 'object' || x.d !== 1n || x.n < dom.min || x.n > dom.max) return undefined;
        next[key] = Number(x.n);
      } else {
        if (typeof x === 'object') return undefined;
        if (dom.type === 'bool' ? typeof x !== 'boolean' : typeof x !== 'string' || !dom.values.includes(x)) return undefined;
        next[key] = x;
      }
    }
    return next;
  } catch (err) {
    if (err instanceof RangeError) return undefined;
    throw err;
  }
}
export function reference(world: World) {
  let state = { ...initial };
  const next = (id: ActionId) => transition(state, world, actions.find(a => a[0] === id)!);
  return {
    reset() { state = { ...initial }; },
    isEnabled(id: ActionId) { return !!next(id); },
    step(id: ActionId) { state = next(id) ?? state; },
    readState() { return { ...state }; }
  };
}
test('contract and SPEC.md digests', () => {
  const read = (url: URL) => readFileSync(url, 'utf8').replaceAll('\\r\\n', '\\n');
  const text = read(new URL(import.meta.url));
  const split = text.indexOf('\\n'), bodyHash = createHash('sha256').update(text.slice(split + 1)).digest('hex');
  assert.equal(text.slice(0, split), '// CONTRACT_SHA256: ' + bodyHash);
  const spec = read(new URL('./SPEC.md', import.meta.url));
  const marker = 'Contract digest: ' + String.fromCharCode(96) + bodyHash.slice(0,16) + String.fromCharCode(96);
  assert.ok(spec.split('\\n').some(line => line.startsWith(marker)));
  assert.equal(createHash('sha256').update(spec.replace(marker, marker.replace(bodyHash.slice(0,16), '<CONTRACT_DIGEST>'))).digest('hex'), SPEC_MD_SHA256);
});

function walk(world: World, choose: (enabled: ActionId[], step: number) => ActionId | undefined, replay?: Trace) {
  const sut = new SystemUnderTest({ ...world });
  sut.reset();
  let state = { ...initial }, prev: State | undefined, action: ActionId | undefined, step = 0;
  const known = new Set(traces.filter(t => Object.keys(world).every(k => t.assign[k] === world[k])).map(t => t.invariantId));
  for (;;) {
    assert.deepEqual(sut.readState(), state, 'state after ' + (action ?? 'reset'));
    if (replay) assert.deepEqual(state, replay.steps[step].state);
    const options = actions.map(a => transition(state, world, a));
    for (const [i, [id]] of actions.entries()) {
      assert.equal(sut.isEnabled(id), !!options[i], 'enabled: ' + id);
      if (!options[i]) {
        try { sut.step(id); } catch { /* A disabled action may reject without mutating state. */ }
        assert.deepEqual(sut.readState(), state, 'disabled action: ' + id);
      }
    }
    const env: State = { ...params, ...world, ...state };
    if (action !== undefined) env.action = action;
    if (prev) for (const key of Object.keys(state)) {
      env['prev_' + key] = prev[key];
      env['next_' + key] = state[key];
    }
    let reproduced = false;
    for (const [id, kind, holds] of invariants) {
      if (kind === 'step' && !prev || kind === 'terminal' && !options.every(x => x === null)) continue;
      if (!known.has(id)) assert.equal(holds(env), true, id);
      else if (replay?.invariantId === id && step === replay.violatedAt) {
        try {
          const result = holds(env);
          reproduced = !replay.message && result === false;
        } catch (err) { reproduced = !!replay.message && err instanceof RangeError; }
      }
    }
    if (replay && step === replay.steps.length - 1) {
      assert.ok(reproduced, 'counterexample must violate ' + replay.invariantId);
      return;
    }
    const enabled = actions.filter((_,i) => options[i]).map(a => a[0]);
    action = choose(enabled, step++);
    if (action === undefined) return;
    assert.ok(enabled.includes(action), 'replay action enabled');
    prev = state;
    state = options[actions.findIndex(a => a[0] === action)]!;
    sut.step(action);
  }
}
for (const [i, trace] of traces.entries()) test('counterexample ' + i + ': ' + trace.invariantId, () => {
  walk(trace.assign, (_, i) => trace.steps[i + 1].actionId!, trace);
});
test('160 seeded stateful walks', () => {
  let seed = 0x9e3779b9;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  for (let run = 0; run < 160; run++) {
    const world = worlds[run % worlds.length];
    let path: ActionId[] = [];
    try {
      walk(world, (enabled, i) => {
        if (!enabled.length || i >= ${Math.min(25, checked.depth)}) return;
        const id = enabled[Math.floor(random() / 2**32 * enabled.length)];
        path.push(id);
        return id;
      });
    } catch (cause) {
      for (let i = path.length - 1; i >= 0; i--) {
        const shorter = path.filter((_, j) => j !== i);
        try { walk(world, (enabled, j) => enabled.includes(shorter[j]) ? shorter[j] : undefined); }
        catch (err) { if (err instanceof Error && cause instanceof Error && err.message === cause.message) path = shorter; }
      }
      throw new Error('Failed walk ' + JSON.stringify({ run, world, path }), { cause });
    }
  }
});
`;
}

export function typescriptAdapter(ir: IR) {
  const ids = ir.actions.map(a => literal(a.id)).join(' | ');
  return `// Replace the reference calls with calls to your implementation.
import { reference } from './test_model.test.ts';
type Action = ${ids || 'never'};
type State = Record<string, number | boolean | string>;

export class SystemUnderTest {
  private model: ReturnType<typeof reference>;
  constructor(world: Record<string, boolean> = {}) { this.model = reference(world); }
  reset() { this.model.reset(); }
  isEnabled(id: Action): boolean { return this.model.isEnabled(id); }
  readState(): State { return this.model.readState(); }
  step(id: Action) {
    switch (id) {
${ir.actions.map(a => `      case ${literal(a.id)}: return this[${literal("action_" + a.id)}]();`).join('\n')}
    }
  }
${ir.actions.map(a => `  [${literal("action_" + a.id)}]() { this.model.step(${literal(a.id)}); }`).join('\n')}
}
`;
}
