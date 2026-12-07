import type { Expression } from '../shared/expr.ts';
import type { Value } from '../shared/types.ts';
type State = Record<string, Value>;
type Step = { state: State; actionId: string | null; violated?: string[] };
// Which values a violated guarantee is violated through, and which of those are the violation
// itself. Read off the guarantee's own condition and the state it failed in: nothing here knows a
// preset. The map, the state diff, the banner and the guarantee cards all ask the same question
// here, so they never disagree about what is at fault.
import { parse, evaluate, identifiers } from '../shared/expr.ts';
import { activeIR, S } from './state.ts';

/** The world an expression is read in at a step: the state, the spec's numbers, and each open question as `world` settles it. */
export function envAt(state: State, prev: State | null = null, actionId: string | null = null, world: Record<string, boolean> = S.view.world) {
  const env = { ...state };
  for (const p of activeIR().params) env[p.name] = p.value;
  for (const a of activeIR().assumptions) {
    env[a.id] = a.defaultState === 'yes' ? true : a.defaultState === 'no' ? false : typeof world?.[a.id] === 'boolean' ? world[a.id] : a.lean !== false;
  }
  if (prev) for (const v of activeIR().vars) { env[`prev_${v.name}`] = prev[v.name]; env[`next_${v.name}`] = state[v.name]; }
  if (actionId) env.action = actionId;
  return env;
}

/**
 * A violated guarantee at a step, taken apart:
 *
 *  - `through`: every variable in the parts of its condition that came out wrong. "The contractor
 *    is not revoked, or neither the agent nor the sub-agent is active" fails through the contractor
 *    and the agent when the sub-agent never had access.
 *  - `offending`: of those, the ones that hold the forbidden state. A rule of the shape "whenever
 *    A, then B" is broken *by* B: A is only the occasion. That shape is read off how the rule is
 *    written, never off which operand comes last: exactly one side of the disjunction is an
 *    "unless" (`!A || B`, `x != 'expired' || B`, or `!(A && !B)`). So the contractor's expiry is
 *    what triggers the failure, and the agent still being active is the failure. Where a condition
 *    has no such shape (`debits == credits`, `a >= 0 && b >= 0`, `a || b`, `!(a && b)`,
 *    `x != 1 || y != 2`), neither side is merely the occasion: every part that came out wrong
 *    offends.
 *
 * When the condition cannot be taken apart, every variable it names is both.
 */
// How a condition reads when it is wanted `want`: 'not' for a negative ("the token has not
// expired"), 'is' for a positive, null where the wording has no such sense (`a >= b`, a compound).
function reads(node: Expression, want: boolean) {
  const sense = node.t === 'un' && node.op === '!' ? false
    : node.t === 'bin' && node.op === '!=' ? false
      : (node.t === 'bin' && node.op === '==') || node.t === 'id' ? true : null;
  return sense === null ? null : sense === want ? 'is' : 'not';
}

export function blame(inv: { expr: string }, st: Step, prev: State | null = null, world: Record<string, boolean> = S.view.world) {
  const names = new Set(activeIR().vars.map((v) => v.name));
  const through = new Set<string>();
  const offending = new Set<string>();
  const collect = (node: Expression, ...sets: Set<string>[]) => { for (const id of identifiers(node)) { const n = id.replace(/^(prev|next)_/, ''); if (names.has(n)) sets.forEach((set) => set.add(n)); } };
  let ast;
  try { ast = parse(inv.expr); } catch { return { through, offending }; }
  try {
    const env = envAt(st.state, prev, st.actionId, world);
    // `node` was wanted `want` and is not: follow the operands that are not, down to the comparisons.
    // `fault` is whether this branch can still be the violation itself, rather than its occasion.
    (function follow(node: Expression, want: boolean, fault: boolean) {
      if (node.t === 'un' && node.op === '!') { follow(node.a, !want, fault); return; }
      if (node.t === 'cond') {
        collect(node.c, through);
        follow(evaluate(node.c, env) ? node.a : node.b, want, fault);
        return;
      }
      if (node.t === 'bin' && (node.op === '&&' || node.op === '||')) {
        const off = [node.a, node.b].filter((part) => evaluate(part, env) !== want);
        // An "or" that had to hold, or an "and" that had to fail: both sides went wrong together.
        // Where exactly one of them is an "unless", that one is the condition the rule applies
        // under and the other is what it then demands. Otherwise the two stand side by side
        // and both are the violation; position alone never decides it.
        if (off.length === 2 && (node.op === '||') === want) {
          const unlessA = reads(node.a, want) === 'not';
          const unlessB = reads(node.b, want) === 'not';
          const implication = unlessA !== unlessB;
          follow(node.a, want, implication && unlessA ? false : fault);
          follow(node.b, want, implication && unlessB ? false : fault);
          return;
        }
        if (off.length) { off.forEach((part) => follow(part, want, fault)); return; }
      }
      if (fault) collect(node, through, offending); else collect(node, through);
    }(ast, true, true));
  } catch { through.clear(); offending.clear(); }
  if (!through.size) collect(ast, through);
  if (!offending.size) for (const n of through) offending.add(n);
  return { through, offending };
}

/** The same, for every guarantee a step violates at once. */
export function blameStep(st: Step, prev: State | null = null, world: Record<string, boolean> = S.view.world) {
  const through = new Set<string>();
  const offending = new Set<string>();
  for (const id of st.violated ?? []) {
    const inv = activeIR().invariants.find((v) => v.id === id);
    if (!inv) continue;
    const b = blame(inv, st, prev, world);
    b.through.forEach((n) => through.add(n));
    b.offending.forEach((n) => offending.add(n));
  }
  return { through, offending };
}
