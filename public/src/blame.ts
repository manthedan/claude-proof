// Identifies which state variables a violated guarantee failed through vs. which hold the forbidden value.
import { type Expression, parse, evaluate, identifiers } from '../shared/expr.ts';
import type { Value } from '../shared/types.ts';
import { activeIR, S } from './state.ts';

type State = Record<string, Value>;
type Step = { state: State; actionId: string | null; violated?: string[] };

export function envAt(state: State, prev: State | null = null, actionId: string | null = null, world: Record<string, boolean> = S.view.world) {
  const ir = activeIR(), env = { ...state };
  for (const p of ir.params) env[p.name] = p.value;
  for (const a of ir.assumptions) {
    env[a.id] = a.defaultState === 'yes' ? true : a.defaultState === 'no' ? false : typeof world?.[a.id] === 'boolean' ? world[a.id] : a.lean !== false;
  }
  if (prev) {
    for (const v of ir.vars) {
      env[`prev_${v.name}`] = prev[v.name];
      env[`next_${v.name}`] = state[v.name];
    }
  }
  if (actionId) env.action = actionId;
  return env;
}

const isNegated = (node: Expression, want: boolean) => {
  const sense = (node.t === 'un' && node.op === '!') || (node.t === 'bin' && node.op === '!=') ? false
    : (node.t === 'bin' && node.op === '==') || node.t === 'id' ? true : null;
  return sense !== null && sense !== want;
};

export function blame(inv: { expr: string }, st: Step, prev: State | null = null, world: Record<string, boolean> = S.view.world) {
  const names = new Set(activeIR().vars.map((v) => v.name)), through = new Set<string>(), offending = new Set<string>();
  const collect = (node: Expression, ...sets: Set<string>[]) => {
    for (const id of identifiers(node)) {
      const n = id.replace(/^(prev|next)_/, '');
      if (names.has(n)) sets.forEach((set) => set.add(n));
    }
  };
  let ast: Expression;
  try { ast = parse(inv.expr); } catch { return { through, offending }; }
  try {
    const env = envAt(st.state, prev, st.actionId, world);
    const follow = (node: Expression, want: boolean, fault: boolean): void => {
      if (node.t === 'un' && node.op === '!') return follow(node.a, !want, fault);
      if (node.t === 'cond') {
        collect(node.c, through);
        return follow(evaluate(node.c, env) ? node.a : node.b, want, fault);
      }
      if (node.t === 'bin' && (node.op === '&&' || node.op === '||')) {
        const off = [node.a, node.b].filter((part) => evaluate(part, env) !== want);
        if (off.length === 2 && (node.op === '||') === want) {
          const unlessA = isNegated(node.a, want), unlessB = isNegated(node.b, want), imp = unlessA !== unlessB;
          follow(node.a, want, imp && unlessA ? false : fault);
          return follow(node.b, want, imp && unlessB ? false : fault);
        }
        if (off.length) {
          off.forEach((part) => follow(part, want, fault));
          return;
        }
      }
      collect(node, ...(fault ? [through, offending] : [through]));
    };
    follow(ast, true, true);
  } catch {
    through.clear();
    offending.clear();
  }
  if (!through.size) collect(ast, through);
  if (!offending.size) through.forEach((n) => offending.add(n));
  return { through, offending };
}

export function blameStep(st: Step, prev: State | null = null, world: Record<string, boolean> = S.view.world) {
  const through = new Set<string>(), offending = new Set<string>();
  for (const id of st.violated ?? []) {
    const inv = activeIR().invariants.find((v) => v.id === id);
    if (!inv) continue;
    const b = blame(inv, st, prev, world);
    b.through.forEach((n) => through.add(n));
    b.offending.forEach((n) => offending.add(n));
  }
  return { through, offending };
}
