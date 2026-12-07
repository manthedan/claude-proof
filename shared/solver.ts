import type { ActionDef, BranchResult, CheckedModel, CheckResult, Edit, IR, InvariantVerdict, ParamDef, Trace, Value, VarDef, Verdict, VerifyOptions } from './types.ts';
// Bounded explicit-state model checker over the declarative IR.
//
// Pure ES module: runs unchanged in Node and in the browser. All expression
// evaluation goes through the safe interpreter in expr.ts.
//
//   verify()                    BFS per assignment of unresolved assumptions,
//                               classifying each invariant proven / broken / ambiguous
//   findDistinguishingQuestion() shortest trace on which one open assumption
//                               decides the verdict
//   checkVacuity()              dead actions, dead models, vacuous invariants
//   findSensitiveGuards()       counterfactual guard-relaxation probe for proven invariants
//   findAtomicFolds()           deferral/atomicity probe for multi-effect step-folding
//   checkSpecTeeth()            mutation sanity check distinguishing real vs tautological proofs
//   proposeFix()                smallest verified set of edits that proves everything
//   createSimulator()           manual stepping for the "walk manually" canvas
//   exploreGraph()              reachable-state graph for drawing

import { parse, compile, compileExact, identifiers, walk, toSource, ExprError } from './expr.ts';
import { validateIR, validateParamOverrides, resolveConfig, inDomain, cloneIR, formatValue, isInitExpr, resolveInitValues, MAX_BRANCH_ASSUMPTIONS } from './ir.ts';

import type { Expression } from './expr.ts';

type Model = ReturnType<typeof prepare>;
type Config = ReturnType<typeof resolveConfig>;
type Assignment = Record<string, boolean>;
type State = Record<string, Value>;
type Invariant = Model['invariants'][number];
interface SearchNode { state: Value[]; parent: SearchNode | null; action: number; depth: number }
type Witness = { node: SearchNode; action?: undefined; post?: undefined } | { node: SearchNode; action: number; post: Value[] };
type Fired = { state: Value[]; blocked?: undefined } | ({ state?: undefined } & (
  { blocked: 'guard' } | { blocked: 'error'; message: string } | { blocked: 'domain'; varName: string; value: Value; rangeClipped: boolean }
));
interface ProbeOptions extends VerifyOptions {
  baseline?: CheckResult;
  maxProbes?: number;
  includeTrivial?: boolean;
  maxMutations?: number;
  maxMs?: number;
  probeMaxStates?: number;
}

export const MAX_STATES = 80000;
const MAX_TOTAL_STATES = 1_500_000;

const now = () => (globalThis.performance?.now ? globalThis.performance.now() : Date.now());
const keyOf = (state: Value[]) => state.join('|');

// ---------------------------------------------------------------------------
// Model preparation
// ---------------------------------------------------------------------------

function topDisjuncts(ast: Expression, out: Expression[] = []) {
  if (ast.t === 'bin' && ast.op === '||') { topDisjuncts(ast.a, out); topDisjuncts(ast.b, out); } else out.push(ast);
  return out;
}

/** Guards that make a conditional invariant only bite when they hold. */
function vacuityProbes(ast: Expression) {
  const probes = [];
  const parts = topDisjuncts(ast);
  if (parts.length > 1) {
    // By convention an implication is written `!guard || obligation`: every
    // disjunct except the last is treated as a guard. A guard that is true in
    // every explored state means the obligation was never put to the test.
    for (const part of parts.slice(0, -1)) probes.push({ text: toSource(part), fn: compile(part), mode: 'disjunct' });
  } else if (ast.t === 'cond' && ast.b.t === 'bool' && ast.b.v === true) {
    probes.push({ text: toSource(ast.c), fn: compile(ast.c), mode: 'antecedent' });
  } else if (ast.t === 'call' && ast.fn === 'if' && ast.args[2].t === 'bool' && ast.args[2].v === true) {
    probes.push({ text: toSource(ast.args[0]), fn: compile(ast.args[0]), mode: 'antecedent' });
  }
  return probes;
}

function prepare(ir: IR, cfg: Config, resolvedInit?: Value[]) {
  const vars = ir.vars;
  const names = vars.map((v) => v.name);
  const index = new Map(names.map((n, i) => [n, i]));
  const env: State = Object.create(null);
  for (const p of ir.params) env[p.name] = cfg.params[p.name];
  let init = resolvedInit;
  if (!init) {
    const r = resolveInitValues(ir, cfg.params);
    if (!r.ok) throw new Error(r.errors[0]?.message ?? 'invalid initial variable expression');
    init = r.values;
  }
  const actions = ir.actions.map((a) => ({
    id: a.id,
    label: a.label || a.id,
    guard: compile(parse(a.guardExpr)),
    effects: a.effects.map((e) => {
      const i = index.get(e.var)!;
      const ast = parse(e.expr);
      const v = vars[i];
      return { i, v, fn: compile(ast), exactFn: v.type === 'int' ? compileExact(ast) : null };
    }),
  }));
  const invariants = ir.invariants.map((v) => {
    const ast = parse(v.expr);
    return { id: v.id, kind: v.kind, fn: compile(ast), probes: vacuityProbes(ast) };
  });
  return {
    ir, vars, names, index, env, actions, invariants,
    prevNames: names.map((n) => `prev_${n}`),
    nextNames: names.map((n) => `next_${n}`),
    init,
  };
}

function stateObject(model: Model, state: Value[]): State {
  const out = Object.create(null);
  for (let i = 0; i < model.names.length; i++) out[model.names[i]] = state[i];
  return out;
}

function loadState(model: Model, state: Value[]) {
  const { env, names } = model;
  for (let i = 0; i < names.length; i++) env[names[i]] = state[i];
}

function loadStep(model: Model, pre: Value[], post: Value[], actionId: string) {
  const { env, names, prevNames, nextNames } = model;
  for (let i = 0; i < names.length; i++) {
    env[names[i]] = post[i];
    env[prevNames[i]] = pre[i];
    env[nextNames[i]] = post[i];
  }
  env.action = actionId;
}

/**
 * Apply one action to the state currently loaded in model.env.
 * Returns { state } when enabled, or { blocked: 'guard' | 'domain' | 'error', ... }.
 */
function fire(model: Model, state: Value[], action: Model['actions'][number]): Fired {
  let ok;
  try {
    ok = action.guard(model.env);
  } catch (e) {
    if (!(e instanceof ExprError)) throw e;
    return { blocked: 'error', message: `guard of "${action.id}": ${e.message}` };
  }
  if (ok !== true) return { blocked: 'guard' };
  const next = state.slice();
  for (const eff of action.effects) {
    if (eff.v.type === 'int') {
      let exact;
      try {
        exact = eff.exactFn!(model.env);
      } catch (e) {
        if (!(e instanceof ExprError)) throw e;
        return { blocked: 'error', message: `effect on "${eff.v.name}" in "${action.id}": ${e.message}` };
      }
      if (exact.kind !== 'rat') {
        return { blocked: 'domain', varName: eff.v.name, value: exact.value, rangeClipped: false };
      }
      if (exact.den !== 1n) {
        // Non-integer rational assignment (e.g. 3/2 or 1 + 1/1e18): block the transition AND
        // mark rangeClipped so silent domain filtering can never certify an invariant `proven`.
        return { blocked: 'domain', varName: eff.v.name, value: `${exact.num}/${exact.den}`, rangeClipped: true };
      }
      const minBig = BigInt(eff.v.min);
      const maxBig = BigInt(eff.v.max);
      if (exact.num < minBig || exact.num > maxBig) {
        const value: Value = (exact.num >= BigInt(Number.MIN_SAFE_INTEGER) && exact.num <= BigInt(Number.MAX_SAFE_INTEGER))
          ? Number(exact.num)
          : exact.num.toString();
        return { blocked: 'domain', varName: eff.v.name, value, rangeClipped: true };
      }
      next[eff.i] = Number(exact.num);
      continue;
    }
    let value;
    try {
      value = eff.fn(model.env);
    } catch (e) {
      if (!(e instanceof ExprError)) throw e;
      return { blocked: 'error', message: `effect on "${eff.v.name}" in "${action.id}": ${e.message}` };
    }
    if (!inDomain(eff.v, value)) {
      return { blocked: 'domain', varName: eff.v.name, value, rangeClipped: eff.v.type === 'enum' };
    }
    next[eff.i] = value;
  }
  return { state: next };
}

// ---------------------------------------------------------------------------
// Exploration
// ---------------------------------------------------------------------------

function explore(model: Model, assign: Assignment, { depth, maxStates, track = false }: { depth: number; maxStates: number; track?: boolean }) {
  const { env, actions, invariants } = model;
  for (const id of Object.keys(assign)) env[id] = assign[id];

  const stateInv = invariants.filter((v) => v.kind === 'state');
  const stepInv = invariants.filter((v) => v.kind === 'step');
  const termInv = invariants.filter((v) => v.kind === 'terminal');
  const violations: Record<string, Witness> = Object.create(null);
  const invErrors: Record<string, Witness & { message: string }> = Object.create(null);
  const evalCounts: Record<string, number> = Object.create(null);
  for (const inv of invariants) evalCounts[inv.id] = 0;
  const enabled = new Array<number>(actions.length).fill(0);
  const clipped = new Map<string, BranchResult['clipped'][number]>();
  const evalErrors = new Map<string, number>();
  const probeStats = track ? new Map(invariants.map((v) => [v.id, { evals: 0, hits: v.probes.map(() => ({ t: 0, f: 0 })) }])) : null;
  const noteError = (message: string) => evalErrors.set(message, (evalErrors.get(message) ?? 0) + 1);

  const evalInv = (inv: Invariant) => {
    evalCounts[inv.id]++;
    let ok;
    try {
      ok = inv.fn(env);
    } catch (e) {
      if (!(e instanceof ExprError)) throw e;
      noteError(`invariant "${inv.id}": ${e.message}`);
      return { status: 'error', message: e.message };
    }
    if (probeStats) {
      const st = probeStats.get(inv.id)!;
      st.evals++;
      inv.probes.forEach((p, i) => {
        try { if (p.fn(env) === true) st.hits[i].t++; else st.hits[i].f++; } catch (e) { if (!(e instanceof ExprError)) throw e; }
      });
    }
    return { status: ok === true ? 'pass' : 'fail', message: null };
  };

  // Every invariant is evaluated in every state, even after its first violation: a later
  // runtime error still has to be noted, because it taints the whole reading (see `sound`).
  // Only the first violation and the first error are kept as witnesses.
  const checkInv = (inv: Invariant, loc: Witness) => {
    const r = evalInv(inv);
    if (r.status === 'fail' && !violations[inv.id]) violations[inv.id] = loc;
    else if (r.status === 'error' && !invErrors[inv.id]) invErrors[inv.id] = { ...loc, message: r.message! };
  };

  const root: SearchNode = { state: model.init, parent: null, action: -1, depth: 0 };
  const seen = new Map([[keyOf(root.state), root]]);
  loadState(model, root.state);
  for (const inv of stateInv) checkInv(inv, { node: root });

  let frontier = [root];
  let transitions = 0;
  let truncated = false;
  let exhaustive = false;
  let rangeClipped = false;
  let terminals = 0;
  let deepest = 0;

  for (let d = 0; ; d++) {
    if (!frontier.length) { exhaustive = !truncated; break; }
    const atBound = d >= depth;
    const next: SearchNode[] = [];
    for (const node of frontier) {
      loadState(model, node.state);
      const succ: [number, Value[]][] = [];
      let blockedByDomainOrError = false;
      for (let ai = 0; ai < actions.length; ai++) {
        const r = fire(model, node.state, actions[ai]);
        if (r.state) { succ.push([ai, r.state]); enabled[ai]++; } else if (r.blocked === 'domain') {
          blockedByDomainOrError = true;
          if (r.rangeClipped) rangeClipped = true;
          const k = `${actions[ai].id}|${r.varName}`;
          const c = clipped.get(k) ?? { actionId: actions[ai].id, varName: r.varName, count: 0, example: r.value };
          c.count++;
          clipped.set(k, c);
        } else if (r.blocked === 'error') {
          blockedByDomainOrError = true;
          noteError(r.message);
        }
      }
      if (!succ.length && !blockedByDomainOrError) {
        terminals++;
        for (const inv of termInv) checkInv(inv, { node });
      }
      if (atBound) continue;
      for (const [ai, state] of succ) {
        transitions++;
        if (stepInv.length) {
          loadStep(model, node.state, state, actions[ai].id);
          for (const inv of stepInv) checkInv(inv, { node, action: ai, post: state });
        }
        const key = keyOf(state);
        if (seen.has(key)) continue;
        if (seen.size >= maxStates) { truncated = true; continue; }
        const child = { state, parent: node, action: ai, depth: d + 1 };
        seen.set(key, child);
        deepest = d + 1;
        loadState(model, state);
        for (const inv of stateInv) checkInv(inv, { node: child });
        next.push(child);
      }
    }
    if (atBound) break;
    frontier = next;
  }

  return {
    states: seen.size, transitions, truncated, complete: !truncated, exhaustive, rangeClipped, terminals, deepest, violations, invErrors, enabled, evalCounts,
    clipped: [...clipped.values()],
    evalErrors: [...evalErrors.entries()].map(([message, count]) => ({ message, count })),
    probeStats, seen,
  };
}

function buildTrace(model: Model, rec: Witness, inv: Invariant, assign: Assignment): Trace {
  const chain = [];
  for (let n: SearchNode | null = rec.node; n; n = n.parent) chain.push(n);
  chain.reverse();
  const steps: Trace['steps'] = [];
  let prev: Value[] | null = null;
  const push = (state: Value[], actionIdx: number) => {
    const action = actionIdx >= 0 ? model.actions[actionIdx] : null;
    const changed = prev ? model.names.filter((_, i) => prev![i] !== state[i]) : [];
    steps.push({
      index: steps.length,
      actionId: action ? action.id : null,
      actionLabel: action ? action.label : null,
      state: stateObject(model, state),
      changed,
    });
    prev = state;
  };
  for (const n of chain) push(n.state, n.action);
  if (rec.post) push(rec.post, rec.action);
  return { invariantId: inv.id, kind: inv.kind, assign: Object.assign(Object.create(null), assign), steps, violatedAt: steps.length - 1 };
}

// ---------------------------------------------------------------------------
// verify
// ---------------------------------------------------------------------------

function referenceCounts(ir: IR) {
  const counts = new Map<string, number>();
  const add = (src: string) => {
    walk(parse(src), (n) => {
      if (n.t === 'id') counts.set(n.name, (counts.get(n.name) ?? 0) + 1);
    });
  };
  for (const v of ir.vars) if (isInitExpr(v)) add(String(v.init));
  for (const a of ir.actions) { add(a.guardExpr); for (const e of a.effects) add(e.expr); }
  for (const v of ir.invariants) add(v.expr);
  return counts;
}

function planBranches(ir: IR, cfg: Config) {
  const counts = referenceCounts(ir);
  const fixed: Assignment = Object.create(null);
  const open = [];
  const unreferenced = [];
  for (const a of ir.assumptions) {
    const st = cfg.assume[a.id];
    if (st === 'yes') fixed[a.id] = true;
    else if (st === 'no') fixed[a.id] = false;
    else if (!counts.get(a.id)) { fixed[a.id] = a.lean !== false; unreferenced.push(a.id); } else open.push(a);
  }
  const ranked = open
    .map((a, i) => ({ a, i, n: counts.get(a.id) ?? 0 }))
    .sort((x, y) => y.n - x.n || x.i - y.i);
  const branchOn = ranked.slice(0, MAX_BRANCH_ASSUMPTIONS).map((x) => x.a).sort((x, y) => ir.assumptions.indexOf(x) - ir.assumptions.indexOf(y));
  const dropped = ranked.slice(MAX_BRANCH_ASSUMPTIONS).map((x) => x.a);
  for (const a of dropped) fixed[a.id] = a.lean !== false;
  const assignments: Assignment[] = [];
  const k = branchOn.length;
  for (let mask = 0; mask < 1 << k; mask++) {
    const assign = Object.assign(Object.create(null), fixed);
    branchOn.forEach((a, bit) => { assign[a.id] = Boolean(mask & (1 << bit)); });
    assignments.push(assign);
  }
  return { assignments, branchOn: branchOn.map((a) => a.id), dropped: dropped.map((a) => a.id), unreferenced };
}

function leanScore(ir: IR, assign: Assignment, ids: string[]) {
  let score = 0;
  for (const a of ir.assumptions) if (ids.includes(a.id) && assign[a.id] === (a.lean !== false)) score++;
  return score;
}

/**
 * Model-check the IR.
 *
 * opts.assumptions  { id: 'yes' | 'no' | 'unknown' } overrides
 * opts.params       { name: value } overrides
 * opts.depth        BFS depth bound (defaults to ir.depth)
 * opts.maxStates    per-branch state cap (defaults to MAX_STATES)
 */
export function verify(input: unknown, opts: VerifyOptions & { skipValidation: true }): CheckedModel;
export function verify(input: unknown, opts?: VerifyOptions): CheckResult;
export function verify(input: unknown, opts: VerifyOptions = {}): CheckResult {
  const t0 = now();
  const validation = opts.skipValidation ? { ok: true, errors: [], warnings: [] } : validateIR(input);
  if (!validation.ok) {
    return { ok: false, errors: validation.errors, invariants: [], branches: [], warnings: [], statesExplored: 0, ms: 0 };
  }
  const ir = input as IR;
  const paramErrors = validateParamOverrides(ir, opts.params);
  if (paramErrors.length) {
    return { ok: false, errors: paramErrors, invariants: [], branches: [], warnings: [], statesExplored: 0, ms: 0 };
  }
  const cfg = resolveConfig(ir, opts);
  const initRes = resolveInitValues(ir, cfg.params);
  if (!initRes.ok) {
    return { ok: false, errors: initRes.errors, invariants: [], branches: [], warnings: [], statesExplored: 0, ms: 0 };
  }
  const model = prepare(ir, cfg, initRes.values);
  const plan = planBranches(ir, cfg);
  const perBranch = Math.max(100, Math.min(opts.maxStates ?? MAX_STATES, Math.floor((opts.maxTotalStates ?? MAX_TOTAL_STATES) / plan.assignments.length)));

  const branches = plan.assignments.map((assign) => {
    const run = explore(model, assign, { depth: cfg.depth, maxStates: perBranch, track: Boolean(opts.track) });
    const traces = Object.create(null);
    const errorTraces = Object.create(null);
    for (const inv of model.invariants) {
      const rec = run.violations[inv.id];
      traces[inv.id] = rec ? buildTrace(model, rec, inv, assign) : null;
      const errRec = run.invErrors[inv.id];
      errorTraces[inv.id] = errRec ? { ...buildTrace(model, errRec, inv, assign), message: errRec.message } : null;
    }
    return {
      assign, traces, errorTraces, states: run.states, transitions: run.transitions, truncated: run.truncated,
      complete: run.complete, exhaustive: run.exhaustive, rangeClipped: run.rangeClipped, terminals: run.terminals, deepest: run.deepest,
      enabled: run.enabled, evalCounts: run.evalCounts, clipped: run.clipped, evalErrors: run.evalErrors, probeStats: run.probeStats,
      // A reading may back a "holds" claim only if it was explored to closure, nothing in it
      // failed to evaluate, and no integer effect was silently blocked by a declared [min, max]
      // range bound: a clipped range acts as a hidden guard and cannot certify `proven`.
      sound: run.exhaustive && run.evalErrors.length === 0 && !run.rangeClipped,
    };
  });

  const open = plan.branchOn;
  const truncated = branches.some((b) => b.truncated);
  const assumptionsTruncated = plan.dropped.length > 0;
  const complete = !truncated && !assumptionsTruncated;
  const rangeClipped = branches.some((b) => b.rangeClipped);
  const exhaustive = complete && branches.every((b) => b.exhaustive && !b.rangeClipped);
  const depthTruncated = branches.some((b) => !b.truncated && !b.exhaustive);
  const hasEvalErrors = branches.some((b) => b.evalErrors.length > 0);

  const invariants: InvariantVerdict[] = ir.invariants.map((inv) => {
    const violated = branches.map((b) => Boolean(b.traces[inv.id]));
    const errored = branches.map((b) => Boolean(b.errorTraces[inv.id]));
    const evaluated = branches.map((b) => (b.evalCounts[inv.id] ?? 0) > 0);
    const brokenIn = violated.filter(Boolean).length;
    const errorIn = errored.filter(Boolean).length;
    const evaluatedIn = evaluated.filter(Boolean).length;
    // A branch certifies an invariant as holding only when it was explored soundly AND evaluated it at least once.
    const hasSoundHolding = branches.some((b, i) => !violated[i] && !errored[i] && evaluated[i] && b.sound);
    const anyUnevaluatedHolding = branches.some((_, i) => !violated[i] && !errored[i] && !evaluated[i]);
    // A reading where this invariant was never violated, but something else failed to evaluate.
    const taintedHolding = branches.find((b, i) => !violated[i] && b.evalErrors.length > 0) ?? null;
    let status: Verdict;
    if (errorIn > 0) status = brokenIn > 0 && !hasSoundHolding ? (assumptionsTruncated ? 'incomplete' : 'broken') : 'error';
    else if (brokenIn === branches.length) status = assumptionsTruncated ? 'incomplete' : 'broken';
    else if (brokenIn > 0) status = hasSoundHolding ? 'ambiguous' : (assumptionsTruncated ? 'incomplete' : 'broken');
    else if (taintedHolding) status = 'error';
    else if (!complete) status = 'incomplete';
    else if (!exhaustive) status = 'bounded';
    else if (anyUnevaluatedHolding) status = 'incomplete';
    else status = 'proven';

    const hinges: InvariantVerdict['hinges'] = [];
    if (status === 'ambiguous') {
      for (const id of open) {
        let yes = 0;
        let no = 0;
        branches.forEach((b, i) => {
          if (b.assign[id] !== true) return;
          const j = branches.findIndex((o) => o.assign[id] === false && open.every((x) => x === id || o.assign[x] === b.assign[x]));
          if (j < 0 || violated[i] === violated[j]) return;
          // Soundness: only count a hinge pair when the holding branch finished exhaustively,
          // evaluated this invariant at least once, and had zero runtime evaluation errors.
          const holdingIdx = violated[i] ? j : i;
          if (!branches[holdingIdx].sound || errored[holdingIdx] || !evaluated[holdingIdx]) return;
          if (violated[i]) yes++; else no++;
        });
        if (yes || no) hinges.push({ id, breaksIf: yes && no ? 'either' : yes ? 'yes' : 'no', pairs: yes + no });
      }
      hinges.sort((a, b) => b.pairs - a.pairs);
    }
    let best = null;
    let bestError = null;
    for (const b of branches) {
      const trace = b.traces[inv.id];
      if (trace) {
        const cand = { trace, lean: leanScore(ir, b.assign, open), len: trace.steps.length };
        if (!best || cand.lean > best.lean || (cand.lean === best.lean && cand.len < best.len)) best = cand;
      }
      const errTrace = b.errorTraces[inv.id];
      if (errTrace) {
        const cand = { trace: errTrace, message: errTrace.message, lean: leanScore(ir, b.assign, open), len: errTrace.steps.length };
        if (!bestError || cand.lean > bestError.lean || (cand.lean === bestError.lean && cand.len < bestError.len)) bestError = cand;
      }
    }
    return {
      id: inv.id, name: inv.name, kind: inv.kind, english: inv.english, clauseId: inv.clauseId, expr: inv.expr,
      status, hinges, brokenIn, errorIn, evaluatedIn, vacuous: anyUnevaluatedHolding, branches: branches.length,
      counterexample: best ? best.trace : bestError ? bestError.trace : null,
      // `violation` is always a concrete violating run (never an error trace): existential
      // evidence that stays valid even when other readings were cut short.
      violation: best ? best.trace : null,
      error: bestError ? { message: bestError.message, trace: bestError.trace }
        : (status === 'error' || (status === 'broken' && brokenIn < branches.length)) && taintedHolding
          ? { message: taintedHolding.evalErrors[0].message, trace: null, tainted: true }
          : null,
    };
  });

  const warnings = [];
  if (assumptionsTruncated) {
    warnings.push({
      code: 'assumptions_truncated',
      message: `More than ${MAX_BRANCH_ASSUMPTIONS} open assumptions: branching on the ${MAX_BRANCH_ASSUMPTIONS} most referenced; ${plan.dropped.join(', ')} held at their leaning answer.`,
    });
  }
  if (truncated) {
    warnings.push({ code: 'state_limit', message: `State limit of ${perBranch.toLocaleString('en-US')} per branch reached: results cover only the explored part of the state space.` });
  }
  if (depthTruncated) {
    warnings.push({ code: 'depth_truncated', message: `Depth bound of ${cfg.depth} steps reached before exhausting reachable states: results cover only runs up to ${cfg.depth} steps.` });
  }
  if (rangeClipped) {
    const varsByName = new Map(ir.vars.map((v) => [v.name, v]));
    const sites = new Map<string, string>();
    for (const b of branches) {
      for (const c of b.clipped) {
        const v = varsByName.get(c.varName);
        if (!v) continue;
        if (v.type === 'int') {
          if (typeof c.example === 'string' && c.example.includes('/')) {
            sites.set(`${c.actionId}|${c.varName}`, `${c.actionId} → ${c.varName}=${c.example} (non-integer)`);
          } else if (typeof c.example === 'string' && /^-?\d+$/.test(c.example)) {
            sites.set(`${c.actionId}|${c.varName}`, `${c.actionId} → ${c.varName}=${c.example} (outside ${v.min}..${v.max})`);
          } else if (typeof c.example === 'number' && Number.isSafeInteger(c.example) && (c.example < v.min || c.example > v.max)) {
            sites.set(`${c.actionId}|${c.varName}`, `${c.actionId} → ${c.varName}=${c.example} (outside ${v.min}..${v.max})`);
          }
        } else if (v.type === 'enum') {
          sites.set(`${c.actionId}|${c.varName}`, `${c.actionId} → ${c.varName}=${JSON.stringify(c.example)} (outside ${v.values.join('|')})`);
        }
      }
    }
    warnings.push({
      code: 'range_clipped',
      message: `An effect was blocked by its declared domain (${[...sites.values()].join(', ')}): transitions blocked by tight ranges, non-integer assignments, or out-of-domain enum values cannot certify proven, so non-violated invariants are bounded.`,
    });
  }
  if (hasEvalErrors) {
    const seenErrs = new Map<string, number>();
    for (const b of branches) {
      for (const e of b.evalErrors) seenErrs.set(e.message, (seenErrs.get(e.message) ?? 0) + e.count);
    }
    for (const [message] of seenErrs) {
      warnings.push({ code: 'eval_error', message: `Runtime evaluation error: ${message}.` });
    }
  }
  const partialBroken = invariants.filter((v) => v.status === 'broken' && v.brokenIn < v.branches);
  if (partialBroken.length) {
    warnings.push({
      code: 'partial_assumption_violation',
      message: `${partialBroken.map((v) => `"${v.name}"`).join(', ')} violated in at least one assumption reading while alternate reading(s) were bounded or unproven (not certified safe).`,
    });
  }
  for (const inv of invariants) {
    if (!inv.vacuous || !complete || !exhaustive) continue;
    warnings.push({
      code: 'vacuous_invariant',
      message: inv.evaluatedIn === 0
        ? (inv.kind === 'terminal'
          ? `Terminal invariant "${inv.id}" was never evaluated: no terminal state was reached.`
          : `Step invariant "${inv.id}" was never evaluated: no transition fired.`)
        : `Invariant "${inv.id}" was never evaluated in ${inv.branches - inv.evaluatedIn} of ${inv.branches} explored reading(s), so it cannot be certified proven.`,
    });
  }
  const enabledTotals = ir.actions.map((a, i) => ({ id: a.id, enabled: branches.reduce((s, b) => s + b.enabled[i], 0) }));
  const counts = { proven: 0, bounded: 0, broken: 0, ambiguous: 0, error: 0, incomplete: 0 };
  for (const v of invariants) counts[v.status]++;
  const verdict: Verdict = counts.broken ? 'broken'
    : counts.error ? 'error'
      : counts.ambiguous ? 'ambiguous'
        : counts.incomplete ? 'incomplete'
          : counts.bounded ? 'bounded'
            : hasEvalErrors ? 'error'
              : 'proven';

  return {
    ok: true,
    depth: cfg.depth,
    config: { assume: Object.assign(Object.create(null), cfg.assume), params: Object.assign(Object.create(null), cfg.params) },
    invariants,
    counts,
    verdict,
    branches,
    branchOn: plan.branchOn,
    droppedAssumptions: plan.dropped,
    unreferencedAssumptions: plan.unreferenced,
    statesExplored: branches.reduce((s, b) => s + b.states, 0),
    maxBranchStates: Math.max(...branches.map((b) => b.states)),
    transitions: branches.reduce((s, b) => s + b.transitions, 0),
    exhaustive,
    complete,
    incomplete: !complete,
    depthTruncated,
    rangeClipped,
    truncated,
    assumptionsTruncated,
    hasEvalErrors,
    actionStats: enabledTotals,
    warnings,
    ms: Math.round((now() - t0) * 100) / 100,
  };
}

// ---------------------------------------------------------------------------
// Simulation (manual walking, replay)
// ---------------------------------------------------------------------------

/**
 * Deterministic single-world simulator. `assign` gives a boolean for every
 * assumption that is still unknown; missing ones fall back to their lean.
 */
export function createSimulator(ir: IR, opts: VerifyOptions = {}, assign: Assignment = {}) {
  const cfg = resolveConfig(ir, opts);
  const model = prepare(ir, cfg);
  const world: Assignment = Object.create(null);
  for (const a of ir.assumptions) {
    const st = cfg.assume[a.id];
    world[a.id] = st === 'yes' ? true : st === 'no' ? false : typeof assign[a.id] === 'boolean' ? assign[a.id] : a.lean !== false;
  }
  for (const id of Object.keys(world)) model.env[id] = world[id];
  const toArray = (obj: State) => model.names.map((n) => obj[n]);

  const options = (stateObj: State) => {
    const state = toArray(stateObj);
    return model.actions.map((action) => {
      loadState(model, state);
      const r = fire(model, state, action);
      if (r.state) {
        const next = stateObject(model, r.state);
        return { actionId: action.id, label: action.label, enabled: true as const, next, changed: model.names.filter((n) => next[n] !== stateObj[n]) };
      }
      const reason = r.blocked === 'guard' ? 'guard is false'
        : r.blocked === 'domain' ? `would push ${r.varName} out of range (${r.value})`
          : r.message;
      return { actionId: action.id, label: action.label, enabled: false as const, blocked: r.blocked, reason };
    });
  };

  /** Classify invariants in `stateObj` into concrete violations vs runtime evaluation errors. */
  const inspectInvariants = (stateObj: State, via: { prev: State; actionId: string } | null = null) => {
    const state = toArray(stateObj);
    const violated: string[] = [];
    const evalErrors: string[] = [];
    const evalInv = (inv: Invariant): 'pass' | 'fail' | 'error' => {
      try { return inv.fn(model.env) === true ? 'pass' : 'fail'; } catch (e) { if (!(e instanceof ExprError)) throw e; return 'error'; }
    };
    let terminal: boolean | null = null;
    for (const inv of model.invariants) {
      if (inv.kind === 'state') {
        loadState(model, state);
      } else if (inv.kind === 'step') {
        if (!via) continue;
        loadStep(model, toArray(via.prev), state, via.actionId);
      } else {
        if (terminal === null) terminal = options(stateObj).every((o) => !o.enabled && o.blocked === 'guard');
        if (!terminal) continue;
        loadState(model, state);
      }
      const status = evalInv(inv);
      if (status === 'fail') violated.push(inv.id);
      else if (status === 'error') evalErrors.push(inv.id);
    }
    return { violated, evalErrors };
  };

  /** Invariant ids violated by being in `stateObj` (optionally having arrived via a step). */
  const violated = (stateObj: State, via: { prev: State; actionId: string } | null = null) => inspectInvariants(stateObj, via).violated;

  return {
    world: Object.assign(Object.create(null), world),
    initial: () => stateObject(model, model.init),
    options,
    violated,
    inspectInvariants,
    apply(stateObj: State, actionId: string) {
      const opt = options(stateObj).find((o) => o.actionId === actionId);
      return opt && opt.enabled ? opt.next : null;
    },
  };
}

/**
 * Replay a fixed action sequence in one world. Stops at the first action that
 * is not enabled. Returns { steps, blockedAt, blockedReason, violations, evalErrors }.
 */
export function replay(ir: IR, opts: VerifyOptions, assign: Assignment, actionIds: string[]): {
  steps: (Trace['steps'][number] & { violated: string[]; evalErrors: string[] })[]; blockedAt: number | null;
  blockedKind: 'guard' | 'domain' | 'error' | 'unknown' | null;
  blockedReason: string | null; violations: string[]; evalErrors: string[]; world: Assignment;
} {
  const sim = createSimulator(ir, opts, assign);
  const names = ir.vars.map((v) => v.name);
  const labels = new Map(ir.actions.map((a) => [a.id, a.label || a.id]));
  let state = sim.initial();
  const rootCheck = sim.inspectInvariants(state);
  const steps: (Trace['steps'][number] & { violated: string[]; evalErrors: string[] })[] = [{
    index: 0, actionId: null, actionLabel: null, state, changed: [],
    violated: rootCheck.violated, evalErrors: rootCheck.evalErrors,
  }];
  let blockedAt: number | null = null;
  let blockedKind: 'guard' | 'domain' | 'error' | 'unknown' | null = null;
  let blockedReason: string | null = null;
  actionIds.forEach((actionId, i) => {
    if (blockedAt !== null) return;
    const opt = sim.options(state).find((o) => o.actionId === actionId);
    if (!opt || !opt.enabled) {
      blockedAt = i + 1;
      blockedKind = opt ? opt.blocked : 'unknown';
      blockedReason = opt ? opt.reason : `unknown action "${actionId}"`;
      return;
    }
    const prev = state;
    state = opt.next;
    const stepCheck = sim.inspectInvariants(state, { prev, actionId });
    steps.push({
      index: i + 1, actionId, actionLabel: labels.get(actionId) ?? null, state,
      changed: names.filter((n) => prev[n] !== state[n]),
      violated: stepCheck.violated,
      evalErrors: stepCheck.evalErrors,
    });
  });
  const violations = [...new Set(steps.flatMap((s) => s.violated))];
  const evalErrors = [...new Set(steps.flatMap((s) => s.evalErrors))];
  return { steps, blockedAt, blockedKind, blockedReason, violations, evalErrors, world: sim.world };
}

// ---------------------------------------------------------------------------
// One sharp question
// ---------------------------------------------------------------------------

const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

function describeChanges(ir: IR, prev: State, state: State, changed: string[]) {
  const byName = new Map(ir.vars.map((v) => [v.name, v]));
  return changed.map((n) => {
    const v = byName.get(n)!;
    return `${v.label || n}: ${formatValue(prev[n], v.unit)} → ${formatValue(state[n], v.unit)}`;
  });
}

/** Plain-English rendering of a trace, one line per step. */
export function narrate(ir: IR, steps: Trace['steps']) {
  const byId = new Map(ir.actions.map((a) => [a.id, a]));
  return steps.map((s, i) => {
    if (i === 0) return { index: 0, title: 'Start', detail: 'Initial state.', changes: [] };
    const action = byId.get(s.actionId!);
    return {
      index: i,
      title: action?.label || s.actionId,
      detail: action?.description || '',
      changes: describeChanges(ir, steps[i - 1].state, s.state, s.changed),
    };
  });
}

/**
 * Rank the open assumptions by how many ambiguous invariants hinge on them,
 * then extract the shortest concrete trace on which the top assumption's
 * answer flips an invariant between safe and violated.
 */
export function findDistinguishingQuestion(ir: IR, opts: VerifyOptions = {}, result: CheckResult | null = null) {
  const res = result ?? verify(ir, opts);
  if (!res.ok) return null;
  const ambiguous = res.invariants.filter((v) => v.status === 'ambiguous');
  if (!ambiguous.length) return null;

  const tally = new Map<string, number>();
  for (const inv of ambiguous) for (const h of inv.hinges) tally.set(h.id, (tally.get(h.id) ?? 0) + 1);
  const order = ir.assumptions.map((a) => a.id);
  const ranked = [...tally.entries()]
    .map(([id, hinges]) => ({ id, hinges }))
    .sort((a, b) => b.hinges - a.hinges || order.indexOf(a.id) - order.indexOf(b.id));
  if (!ranked.length) return null;
  const top = ranked[0].id;
  const assumption = ir.assumptions.find((a) => a.id === top)!;
  const open = res.branchOn;

  let best = null;
  for (const inv of ambiguous) {
    if (!inv.hinges.some((h) => h.id === top)) continue;
    for (const b of res.branches) {
      const trace = b.traces[inv.id];
      if (!trace) continue;
      const twin = res.branches.find((o) => o.assign[top] !== b.assign[top] && open.every((x) => x === top || o.assign[x] === b.assign[x]));
      if (!twin || twin.traces[inv.id] || twin.errorTraces[inv.id] || !twin.sound || !(twin.evalCounts[inv.id] > 0)) continue;
      const cand = { inv, breaking: b, safe: twin, trace, len: trace.steps.length, lean: leanScore(ir, b.assign, open.filter((x) => x !== top)) };
      if (!best || cand.len < best.len || (cand.len === best.len && cand.lean > best.lean)) best = cand;
    }
  }
  if (!best) return null;

  const breaksIf = best.breaking.assign[top] ? 'yes' : 'no';
  const actionIds = best.trace.steps.slice(1).map((s) => s.actionId!);
  const alt = replay(ir, opts, best.safe.assign, actionIds);
  const main = replay(ir, opts, best.breaking.assign, actionIds);
  const safeLabel = breaksIf === 'yes' ? assumption.noLabel : assumption.yesLabel;
  const breakLabel = breaksIf === 'yes' ? assumption.yesLabel : assumption.noLabel;
  const byId = new Map(ir.actions.map((a) => [a.id, a]));
  const byVar = new Map(ir.vars.map((v) => [v.name, v]));

  let divergence;
  if (alt.blockedAt !== null) {
    const action = byId.get(actionIds[alt.blockedAt - 1])!;
    divergence = {
      type: 'blocked', step: alt.blockedAt, actionId: action.id,
      text: `Step ${alt.blockedAt} (“${action.label}”) is not allowed, so the scenario stops before the violation.`,
    };
  } else {
    let at = -1;
    let diffVars: string[] = [];
    for (let i = 0; i < main.steps.length && at < 0; i++) {
      const d = ir.vars.map((v) => v.name).filter((n) => main.steps[i].state[n] !== alt.steps[i].state[n]);
      if (d.length) { at = i; diffVars = d; }
    }
    if (at >= 0) {
      const parts = diffVars.map((n) => {
        const v = byVar.get(n)!;
        return `${v.label || n} becomes ${formatValue(alt.steps[at].state[n], v.unit)} instead of ${formatValue(main.steps[at].state[n], v.unit)}`;
      });
      divergence = {
        type: 'state', step: at, vars: diffVars, actionId: main.steps[at].actionId,
        text: `At step ${at} (“${main.steps[at].actionLabel}”) ${parts.join('; ')}, and the guarantee holds.`,
      };
    } else {
      divergence = { type: 'verdict', step: main.steps.length - 1, text: 'Every step plays out identically; the answer alone decides whether the final state is acceptable.' };
    }
  }

  const others = Object.fromEntries(open.filter((x) => x !== top).map((x) => [x, best.breaking.assign[x]]));
  const n = actionIds.length;
  const lastAction = byId.get(actionIds[actionIds.length - 1]);
  const answer = (value: 'yes' | 'no') => {
    const breaks = value === breaksIf;
    return {
      value,
      label: value === 'yes' ? assumption.yesLabel : assumption.noLabel,
      verdict: breaks ? 'violated' : 'holds',
      consequence: breaks
        ? `“${best.inv.name}” is violated at step ${best.trace.violatedAt}.`
        : cap(divergence.text),
    };
  };

  return {
    assumptionId: top,
    assumption,
    invariantId: best.inv.id,
    invariant: { id: best.inv.id, name: best.inv.name, english: best.inv.english, kind: best.inv.kind, expr: best.inv.expr },
    hinges: ranked[0].hinges,
    ranked,
    breaksIf,
    others,
    trace: { ...best.trace, steps: main.steps },
    altTrace: { steps: alt.steps, blockedAt: alt.blockedAt, blockedReason: alt.blockedReason, assign: Object.assign(Object.create(null), best.safe.assign) },
    divergence,
    narrative: narrate(ir, main.steps),
    altNarrative: narrate(ir, alt.steps),
    headline: assumption.question,
    question: `In this ${n}-step scenario ending with “${lastAction?.label ?? 'the last step'}”: ${assumption.question}`,
    answers: [answer('yes'), answer('no')],
    labels: { breaking: breakLabel, safe: safeLabel },
  };
}

// ---------------------------------------------------------------------------
// Vacuity
// ---------------------------------------------------------------------------

/**
 * Report models that verify for the wrong reason: actions that never fire,
 * state spaces that never move, invariants that reference nothing real or
 * hold only because their precondition is never met.
 * Returns { ok, issues: [{ code, severity, target, message }] }.
 */
export function checkVacuity(ir: IR, opts: VerifyOptions = {}) {
  const issues: { severity: string; code: string; target: string; message: string }[] = [];
  const push = (severity: string, code: string, target: string, message: string) => issues.push({ severity, code, target, message });

  const validation = validateIR(ir);
  for (const e of validation.errors) {
    if (e.code === 'unknown_identifier') push('error', 'unknown_identifier', e.path, e.message);
  }
  if (!validation.ok) {
    if (!issues.length) push('error', 'invalid_ir', '', 'IR failed validation; vacuity could not be assessed.');
    return { ok: false, issues, result: null };
  }

  const res = verify(ir, { ...opts, track: true, skipValidation: true }) as CheckResult;
  if (!res.ok) {
    for (const e of res.errors) push('error', e.code, e.path, e.message);
    if (!issues.length) push('error', 'invalid_config', '', 'Verification failed; vacuity could not be assessed.');
    return { ok: false, issues, result: null };
  }
  const stateful = new Set(ir.vars.map((v) => v.name));

  if (res.maxBranchStates <= 1) {
    push('error', 'dead_model', '', 'The state space has a single state: no action is ever enabled from the initial state, so every invariant holds vacuously.');
  }
  const paramByName = new Map(ir.params.map((p) => [p.name, p]));
  let probesLeft = Number.isFinite(opts.probeBudget) ? Math.max(0, opts.probeBudget!) : Infinity;
  const isParamGated = (actionIndex: number) => {
    if (res.maxBranchStates <= 1) return false;
    const act = ir.actions[actionIndex];
    const guardIds = identifiers(parse(act.guardExpr));
    const probes: [string, number | boolean][] = [];
    for (const name of guardIds) {
      const p = paramByName.get(name);
      if (!p) continue;
      const cur = res.config.params[p.name];
      if (p.type === 'bool') probes.push([p.name, !cur]);
      else if (p.type === 'int') {
        if (Number.isSafeInteger(p.min) && p.min !== cur) probes.push([p.name, p.min]);
        if (Number.isSafeInteger(p.max) && p.max !== cur) probes.push([p.name, p.max]);
      }
    }
    const probeMax = Math.min(opts.maxStates ?? MAX_STATES, 4000);
    for (const [name, val] of probes.slice(0, 4)) {
      // opts.probeBudget bounds how many extra model-checking runs one call may spend.
      if (probesLeft <= 0) return false;
      const nextParams = { ...res.config.params, [name]: val };
      if (!resolveInitValues(ir, nextParams).ok) continue;
      probesLeft--;
      const alt = verify(ir, { ...opts, params: nextParams, maxStates: probeMax, skipValidation: true });
      if (alt.ok && alt.actionStats[actionIndex]?.enabled > 0) return true;
    }
    return false;
  };
  res.actionStats.forEach((a, idx) => {
    if (a.enabled !== 0) return;
    if (isParamGated(idx)) {
      push('info', 'parameter_gated_action', `action:${a.id}`, `Action "${a.id}" is disabled under the current parameter values, but becomes enabled when a parameter in its guard is adjusted.`);
    } else {
      push('warning', 'dead_action', `action:${a.id}`, `Action "${a.id}" is never enabled in any explored state (its guard is unsatisfiable under the current parameters, or its effects always leave a variable's range).`);
    }
  });
  const clipped = new Map<string, BranchResult['clipped'][number]>();
  for (const b of res.branches) for (const c of b.clipped) clipped.set(`${c.actionId}|${c.varName}`, c);
  for (const c of clipped.values()) {
    push('warning', 'range_clipped', `action:${c.actionId}`, `Action "${c.actionId}" was blocked because it would push "${c.varName}" out of its declared range (e.g. to ${c.example}). Widen the range if that outcome should be reachable.`);
  }
  const errs = new Map<string, BranchResult['evalErrors'][number]>();
  for (const b of res.branches) for (const e of b.evalErrors) errs.set(e.message, e);
  for (const e of errs.values()) push('warning', 'eval_error', '', `Runtime evaluation error: ${e.message}.`);

  const terminalsSeen = res.branches.some((b) => b.terminals > 0);
  ir.invariants.forEach((inv, i) => {
    const target = `invariant:${inv.id}`;
    const ids = [...identifiers(parse(inv.expr))].map((n) => n.replace(/^(prev|next)_/, ''));
    if (!ids.some((n) => stateful.has(n))) {
      push('warning', 'trivial_invariant', target, `Invariant "${inv.id}" does not reference any state variable, so it cannot depend on what the system does.`);
    }
    const verdict = res.invariants[i];
    if (inv.kind === 'terminal' && !terminalsSeen) {
      push('warning', 'vacuous_invariant', target, `Terminal invariant "${inv.id}" was never evaluated: no state without enabled actions was reached within depth ${res.depth}.`);
      return;
    }
    if (inv.kind === 'step' && res.transitions === 0) {
      push('warning', 'vacuous_invariant', target, `Step invariant "${inv.id}" was never evaluated: the model has no transitions.`);
      return;
    }
    if (verdict.vacuous) {
      push('warning', 'vacuous_invariant', target, `Invariant "${inv.id}" was never evaluated in ${verdict.branches - verdict.evaluatedIn} of ${verdict.branches} explored reading(s).`);
      return;
    }
    if (verdict.status !== 'proven') return;
    const parsed = parse(inv.expr);
    const probes = vacuityProbes(parsed);
    probes.forEach((p, pi) => {
      let t = 0;
      let f = 0;
      for (const b of res.branches) { const h = b.probeStats!.get(inv.id)!.hits[pi]; t += h.t; f += h.f; }
      if (p.mode === 'disjunct' && t > 0 && f === 0) {
        push('warning', 'vacuous_invariant', target, `Invariant "${inv.id}" holds vacuously: "${p.text}" is true in every explored state, so the obligation after it is never tested.`);
      }
      if (p.mode === 'antecedent' && t === 0 && f > 0) {
        push('warning', 'vacuous_invariant', target, `Invariant "${inv.id}" holds vacuously: its precondition "${p.text}" is never true in any explored state.`);
      }
    });
  });

  const used = referenceCounts(ir);
  for (const v of ir.vars) if (!used.get(v.name) && !used.get(`prev_${v.name}`) && !used.get(`next_${v.name}`)) {
    push('info', 'unused', `var:${v.name}`, `Variable "${v.name}" is never read by a guard, effect or invariant.`);
  }
  for (const p of ir.params) if (!used.get(p.name)) push('info', 'unused', `param:${p.name}`, `Parameter "${p.name}" is never referenced.`);
  for (const a of ir.assumptions) if (!used.get(a.id)) {
    push('warning', 'unused_assumption', `assumption:${a.id}`, `Assumption "${a.id}" is never referenced, so answering it cannot change any verdict.`);
  }

  return { ok: !issues.some((x) => x.severity === 'error'), issues, result: res };
}

// ---------------------------------------------------------------------------
// Counterfactual guard-relaxation probe & spec mutation sanity check
// ---------------------------------------------------------------------------

export function topConjuncts(ast: Expression, out: Expression[] = []) {
  if (ast.t === 'bin' && ast.op === '&&') {
    topConjuncts(ast.a, out);
    topConjuncts(ast.b, out);
  } else {
    out.push(ast);
  }
  return out;
}

export function joinConjuncts(asts: Expression[]) {
  if (!asts.length) return 'true';
  return asts.map((a) => toSource(a, 2)).join(' && ');
}

const COMP_OPS = new Set(['<', '<=', '>', '>=']);

function isBoolLiteral(expr: string, expected: boolean) {
  try {
    const ast = parse(expr);
    return ast.t === 'bool' && ast.v === expected;
  } catch (e) {
    if (!(e instanceof ExprError)) throw e;
    return false;
  }
}

function isSelfLifecycleGuard(conj: Expression, action: ActionDef, varByName: Map<string, VarDef>) {
  if (conj.t === 'un' && conj.op === '!' && conj.a.t === 'id') {
    const v = varByName.get(conj.a.name);
    if (v && v.type === 'bool' && v.init === false) {
      const eff = action.effects.find((e) => e.var === v.name);
      if (eff && isBoolLiteral(eff.expr, true)) return true;
    }
  }
  if (conj.t === 'id') {
    const v = varByName.get(conj.name);
    if (v && v.type === 'bool' && v.init === true) {
      const eff = action.effects.find((e) => e.var === v.name);
      if (eff && isBoolLiteral(eff.expr, false)) return true;
    }
  }
  return false;
}

/**
 * Strictly skip only conjuncts that are NOT plausible unstated policy guards:
 *  1. Conjuncts already gated on an explicit assumption.
 *  2. Pure parameter/literal conjuncts referencing no state variable (explicit boolean switches).
 *  3. Pure finite-horizon loop-overflow bounds (`c < c.max` or `c <= K` where `c` is an int
 *     counter not referenced in any invariant and incremented by this action toward its domain max).
 */
function isTrivialGuardConjunct(conj: Expression, action: ActionDef, { varByName, assumptionIds, invVarNames }: { varByName: Map<string, VarDef>; assumptionIds: Set<string>; invVarNames: Set<string> }) {
  const ids = [...identifiers(conj)];
  if (ids.some((id) => assumptionIds.has(id))) return true;
  const stateIds = ids.filter((id) => varByName.has(id));
  if (stateIds.length === 0) return true;

  if (conj.t === 'bin' && COMP_OPS.has(conj.op)) {
    const isOverflowCap = (varNode: Expression, numNode: Expression, op: string) => {
      if (varNode.t !== 'id' || numNode.t !== 'num') return false;
      const v = varByName.get(varNode.name);
      if (!v || v.type !== 'int' || invVarNames.has(v.name)) return false;
      const eff = action.effects.find((e) => e.var === v.name);
      if (!eff) return false;
      // Upper cap on an incremented finite-horizon counter (e.g. `shifts < 3` with `shifts.max === 3`).
      if ((op === '<' || op === '<=') && numNode.v === v.max) return true;
      // Lower floor on a decremented finite-horizon counter (e.g. `remaining > 0` with `remaining.min === 0` not in any invariant).
      if ((op === '>' || op === '>=') && numNode.v === v.min && eff.expr.includes('-')) return true;
      return false;
    };
    const flip: Record<string, string> = { '<': '>', '<=': '>=', '>': '<', '>=': '<=' };
    if (isOverflowCap(conj.a, conj.b, conj.op) || isOverflowCap(conj.b, conj.a, flip[conj.op])) return true;
  }

  return false;
}

/**
 * A mutant run that found no violation of `inv` only counts as "the invariant survived" when
 * the model's own depth horizon was covered: a state-cap cut or a runtime evaluation error
 * leaves part of that horizon unchecked. (A violation, by contrast, always counts.)
 */
function leftUnresolved(inv: InvariantVerdict) {
  return !inv.violation && (inv.status === 'incomplete' || inv.status === 'error');
}

/** Invariants left unresolved by a probe and not falsified by any other probe. */
function inconclusiveIds(unresolved: Set<string>, findings: { flippedInvariantId: string }[]) {
  const flipped = new Set(findings.map((f) => f.flippedInvariantId));
  return [...unresolved].filter((id) => !flipped.has(id)).sort();
}

/**
 * Counterfactual guard-relaxation probe.
 * Splits each action's guardExpr into top-level `&&` conjuncts, drops each
 * non-trivial conjunct one at a time (plus multi-site drops for identical
 * conjuncts shared across ≥2 actions), and runs bounded BFS to find guards
 * whose removal flips a `proven` invariant into a violated invariant.
 *
 * Returns { ok, findings, probesRun, truncated, ms, baseline }.
 */
export function findSensitiveGuards(ir: IR, opts: ProbeOptions = {}) {
  const t0 = now();
  const validation = opts.skipValidation ? { ok: true, errors: [], warnings: [] } : validateIR(ir);
  if (!validation.ok) return { ok: false, errors: validation.errors, findings: [], inconclusive: [], probesRun: 0, truncated: false, ms: 0, baseline: null };

  const baseline = opts.baseline ?? verify(ir, { ...opts, skipValidation: true });
  if (!baseline.ok) return { ok: false, errors: baseline.errors ?? [], findings: [], inconclusive: [], probesRun: 0, truncated: false, ms: Math.round(now() - t0), baseline };

  const provenIds = new Set(baseline.invariants.filter((v) => v.status === 'proven').map((v) => v.id));
  if (!provenIds.size) {
    return { ok: true, findings: [], inconclusive: [], probesRun: 0, truncated: false, ms: Math.round(now() - t0), baseline };
  }

  const varByName = new Map(ir.vars.map((v) => [v.name, v]));
  const assumptionIds = new Set(ir.assumptions.map((a) => a.id));
  const invVarNames = new Set<string>();
  for (const inv of ir.invariants) {
    for (const id of identifiers(parse(inv.expr))) invVarNames.add(id.replace(/^(prev|next)_/, ''));
  }
  const invById = new Map(ir.invariants.map((v) => [v.id, v]));

  const maxProbes = opts.maxProbes ?? 60;
  const maxMs = opts.maxMs ?? 3000;
  const probeMaxStates = Math.min(opts.maxStates ?? MAX_STATES, opts.probeMaxStates ?? 6000);
  const ctx = { varByName, assumptionIds, invVarNames };

  const findings = [];
  // Invariants some probe could neither falsify nor soundly re-prove (state cap, depth
  // bound or a runtime error in the mutant): reported as inconclusive, never as "insensitive".
  const unresolved = new Set<string>();
  let probesRun = 0;
  let truncated = false;
  const parsedActions = ir.actions.map((action, ai) => {
    try {
      return { ai, action, conjuncts: topConjuncts(parse(action.guardExpr)) };
    } catch {
      return { ai, action, conjuncts: [] };
    }
  });

  // Track identical non-trivial conjuncts appearing across >=2 actions for multi-site relaxation.
  const sitesByConjunct = new Map<string, { ai: number; ci: number; action: ActionDef; conj: Expression }[]>();
  const singleSiteFlipped = new Set<string>();

  for (const { ai, action, conjuncts } of parsedActions) {
    for (let ci = 0; ci < conjuncts.length; ci++) {
      const conj = conjuncts[ci];
      if (!opts.includeTrivial && isTrivialGuardConjunct(conj, action, ctx)) continue;
      const droppedConjunct = toSource(conj);
      const list = sitesByConjunct.get(droppedConjunct) ?? [];
      list.push({ ai, ci, action, conj });
      sitesByConjunct.set(droppedConjunct, list);

      if (probesRun >= maxProbes || now() - t0 > maxMs) { truncated = true; continue; }

      const remaining = conjuncts.filter((_, idx) => idx !== ci);
      const remainingGuard = joinConjuncts(remaining);
      const selfLifecycle = isSelfLifecycleGuard(conj, action, varByName);

      const mutated = cloneIR(ir);
      mutated.actions[ai].guardExpr = remainingGuard;
      probesRun++;
      const res = verify(mutated, { ...opts, maxStates: probeMaxStates, skipValidation: true });
      if (!res.ok) continue;

      for (const inv of res.invariants) {
        if (!provenIds.has(inv.id)) continue;
        if (!inv.violation) { if (leftUnresolved(inv)) unresolved.add(inv.id); continue; }
        const origInv = invById.get(inv.id);
        const witnessTrace = inv.violation.steps.slice(1).map((s) => s.actionId).filter(id => id !== null);
        singleSiteFlipped.add(`${droppedConjunct}::${inv.id}`);
        findings.push({
          kind: 'guard_drop',
          actionId: action.id,
          actionIds: [action.id],
          multiSite: false,
          actionLabel: action.label || action.id,
          actionClauseId: action.clauseId || '',
          guardExpr: action.guardExpr,
          droppedConjunct,
          conjunctIndex: ci,
          remainingGuard,
          selfLifecycle,
          flippedInvariantId: inv.id,
          flippedInvariantName: origInv?.name || inv.id,
          flippedInvariantEnglish: origInv?.english || '',
          flippedInvariantClauseId: origInv?.clauseId || '',
          witnessTrace,
          witnessLength: witnessTrace.length,
          witnessFinalState: inv.violation.steps.at(-1)?.state ?? null,
        });
      }
    }
  }

  // Multi-site relaxation: drop identical conjuncts shared by >=2 actions simultaneously
  // to catch invariants jointly protected by two guarded transitions.
  for (const [droppedConjunct, sites] of sitesByConjunct.entries()) {
    const distinctActions = [...new Map(sites.map((s) => [s.ai, s])).values()];
    if (distinctActions.length < 2) continue;
    if (probesRun >= maxProbes || now() - t0 > maxMs) { truncated = true; break; }

    const mutated = cloneIR(ir);
    for (const s of distinctActions) {
      const conjs = parsedActions[s.ai].conjuncts;
      const remaining = conjs.filter((c) => toSource(c) !== droppedConjunct);
      mutated.actions[s.ai].guardExpr = joinConjuncts(remaining);
    }
    probesRun++;
    const res = verify(mutated, { ...opts, maxStates: probeMaxStates, skipValidation: true });
    if (!res.ok) continue;

    for (const inv of res.invariants) {
      if (!provenIds.has(inv.id)) continue;
      if (!inv.violation) { if (leftUnresolved(inv)) unresolved.add(inv.id); continue; }
      if (singleSiteFlipped.has(`${droppedConjunct}::${inv.id}`)) continue;
      const origInv = invById.get(inv.id);
      const witnessTrace = inv.violation.steps.slice(1).map((s) => s.actionId).filter(id => id !== null);
      const first = distinctActions[0].action;
      findings.push({
        kind: 'guard_drop',
        actionId: first.id,
        actionIds: distinctActions.map((s) => s.action.id),
        multiSite: true,
        actionLabel: distinctActions.map((s) => s.action.label || s.action.id).join(' + '),
        actionClauseId: first.clauseId || '',
        guardExpr: distinctActions.map((s) => `${s.action.id}: ${s.action.guardExpr}`).join(' ; '),
        droppedConjunct,
        conjunctIndex: -1,
        remainingGuard: '',
        selfLifecycle: distinctActions.every((s) => isSelfLifecycleGuard(s.conj, s.action, varByName)),
        flippedInvariantId: inv.id,
        flippedInvariantName: origInv?.name || inv.id,
        flippedInvariantEnglish: origInv?.english || '',
        flippedInvariantClauseId: origInv?.clauseId || '',
        witnessTrace,
        witnessLength: witnessTrace.length,
        witnessFinalState: inv.violation.steps.at(-1)?.state ?? null,
      });
    }
  }

  findings.sort((a, b) => Number(a.selfLifecycle) - Number(b.selfLifecycle) || a.witnessLength - b.witnessLength || a.actionId.localeCompare(b.actionId));
  return { ok: true, findings, inconclusive: inconclusiveIds(unresolved, findings), probesRun, truncated, ms: Math.round(now() - t0), baseline };
}

/**
 * Deferral / atomicity probe for multi-effect step-folding.
 * For each action A mutating >=2 state variables simultaneously, tests splitting A
 * into a 2-step prepare/commit pair (`A__prepare` + deferred `A`) using a synthetic
 * pending boolean. Reports any case where an intervening action B can now interleave
 * between prepare and commit to flip a `proven` invariant -> `violated`.
 *
 * Returns { ok, findings, probesRun, truncated, ms, baseline }.
 */
export function findAtomicFolds(ir: IR, opts: ProbeOptions = {}) {
  const t0 = now();
  const validation = opts.skipValidation ? { ok: true, errors: [], warnings: [] } : validateIR(ir);
  if (!validation.ok) return { ok: false, errors: validation.errors, findings: [], inconclusive: [], probesRun: 0, truncated: false, ms: 0, baseline: null };

  const baseline = opts.baseline ?? verify(ir, { ...opts, skipValidation: true });
  if (!baseline.ok) return { ok: false, errors: baseline.errors ?? [], findings: [], inconclusive: [], probesRun: 0, truncated: false, ms: Math.round(now() - t0), baseline };

  const provenIds = new Set(baseline.invariants.filter((v) => v.status === 'proven').map((v) => v.id));
  if (!provenIds.size || ir.vars.length >= 16 || ir.actions.length >= 24) {
    return { ok: true, findings: [], inconclusive: [], probesRun: 0, truncated: false, ms: Math.round(now() - t0), baseline };
  }

  const varByName = new Map(ir.vars.map((v) => [v.name, v]));
  const invById = new Map(ir.invariants.map((v) => [v.id, v]));
  const maxProbes = opts.maxProbes ?? 16;
  const maxMs = opts.maxMs ?? 2000;
  const probeMaxStates = Math.min(opts.maxStates ?? MAX_STATES, opts.probeMaxStates ?? 6000);
  const probeDepth = Math.min((opts.depth ?? ir.depth) + 2, 40);

  const isProgressEffect = (eff: ActionDef['effects'][number]) => {
    const v = varByName.get(eff.var);
    if (!v || v.type !== 'int') return false;
    try {
      const ast = parse(eff.expr);
      return ast.t === 'bin' && (ast.op === '+' || ast.op === '-') && (
        (ast.a.t === 'id' && ast.a.name === eff.var) || (ast.b.t === 'id' && ast.b.name === eff.var)
      );
    } catch {
      return false;
    }
  };

  const findings = [];
  const unresolved = new Set<string>();
  let probesRun = 0;
  let truncated = false;

  const takenNames = new Set<string>([
    ...ir.vars.map((v) => v.name),
    ...ir.params.map((p) => p.name),
    ...ir.assumptions.map((a) => a.id),
  ]);
  const takenActionIds = new Set<string>(ir.actions.map((a) => a.id));
  let pendingVar = '__fold_pending';
  for (let suffix = 1; takenNames.has(pendingVar); suffix++) {
    pendingVar = `__fold_pending_${suffix}`;
  }

  for (let ai = 0; ai < ir.actions.length; ai++) {
    const action = ir.actions[ai];
    if (action.effects.length < 2) continue;
    if (probesRun >= maxProbes || now() - t0 > maxMs) { truncated = true; break; }

    // Partition into progress/counter effects (phase 1) vs consequence/lifecycle effects (phase 2).
    // Only probe genuine two-phase step folds that combine a progress/balance/counter update
    // with a lifecycle (enum/bool) consequence — never synthesize an artificial empty-prepare
    // TOCTOU split on single-event atomic state updates (e.g. flipping two flags together).
    const progress = action.effects.filter(isProgressEffect);
    const consequence = action.effects.filter((e) => !isProgressEffect(e));
    const hasLifecycleEffect = consequence.some((e) => {
      const v = varByName.get(e.var);
      return v && (v.type === 'enum' || v.type === 'bool');
    });
    if (!progress.length || !consequence.length || !hasLifecycleEffect) continue;
    const phase1Effects = progress;
    const phase2Effects = consequence;

    let prepId = `${action.id}__prepare`;
    for (let suffix = 1; takenActionIds.has(prepId); suffix++) {
      prepId = `${action.id}__prepare_${suffix}`;
    }
    const mutated = cloneIR(ir);
    mutated.vars.push({ name: pendingVar, type: 'bool', init: false, label: `${action.label} pending`, clauseId: action.clauseId || '' });
    const prepAction = {
      id: prepId,
      name: prepId,
      label: `${action.label} (condition met / pending)`,
      clauseId: action.clauseId || '',
      guardExpr: `(${action.guardExpr}) && !${pendingVar}`,
      effects: [...phase1Effects.map((e) => ({ ...e })), { var: pendingVar, expr: 'true' }],
      description: 'Phase 1 of deferred action split.',
    };
    const commitAction = {
      ...mutated.actions[ai],
      guardExpr: pendingVar,
      effects: [...phase2Effects.map((e) => ({ ...e })), { var: pendingVar, expr: 'false' }],
    };
    mutated.actions.splice(ai, 1, prepAction, commitAction);

    probesRun++;
    const res = verify(mutated, { ...opts, depth: probeDepth, maxStates: probeMaxStates, skipValidation: true });
    if (!res.ok) continue;

    for (const inv of res.invariants) {
      if (!provenIds.has(inv.id)) continue;
      if (!inv.violation) { if (leftUnresolved(inv)) unresolved.add(inv.id); continue; }
      const witnessTrace = inv.violation.steps.slice(1).map((s) => s.actionId).filter(id => id !== null);
      const prepIdx = witnessTrace.indexOf(prepId);
      const commitIdx = witnessTrace.lastIndexOf(action.id);
      if (prepIdx < 0 || commitIdx <= prepIdx) continue;
      // Require at least one genuinely intervening OTHER action between prepare and commit.
      const interveningActions = witnessTrace.slice(prepIdx + 1, commitIdx).filter((id) => id !== prepId && id !== action.id);
      if (!interveningActions.length) continue;

      const origInv = invById.get(inv.id);
      findings.push({
        kind: 'atomic_fold',
        actionId: action.id,
        actionLabel: action.label || action.id,
        actionClauseId: action.clauseId || '',
        guardExpr: action.guardExpr,
        phase1Vars: phase1Effects.map((e) => e.var),
        phase2Vars: phase2Effects.map((e) => e.var),
        interveningActions: [...new Set(interveningActions)],
        flippedInvariantId: inv.id,
        flippedInvariantName: origInv?.name || inv.id,
        flippedInvariantEnglish: origInv?.english || '',
        flippedInvariantClauseId: origInv?.clauseId || '',
        witnessTrace,
        witnessLength: witnessTrace.length,
        witnessFinalState: inv.violation.steps.at(-1)?.state ?? null,
      });
    }
  }

  findings.sort((a, b) => a.witnessLength - b.witnessLength || a.actionId.localeCompare(b.actionId));
  return { ok: true, findings, inconclusive: inconclusiveIds(unresolved, findings), probesRun, truncated, ms: Math.round(now() - t0), baseline };
}

/**
 * Deterministic spec mutation sanity check ("does each proven invariant have teeth?").
 * Allocates dedicated budget across 3 mutation phases:
 *   Phase 1: guard relaxation (dropping top-level conjuncts)
 *   Phase 2: in-domain effect perturbation (including stuttered-effect mutant)
 *   Phase 3: combined guard=true + effect perturbation
 *
 * Per-invariant status:
 *   - 'has_teeth': falsified by at least one mutant
 *   - 'survived_mutations': survived all completed phases (tautological or domain-trapped)
 *   - 'inconclusive': budget ran out before all phases completed, or a mutant could be
 *     neither falsified nor soundly re-proved (never labeled toothless)
 */
export function checkSpecTeeth(ir: IR, opts: ProbeOptions = {}) {
  const t0 = now();
  const validation = opts.skipValidation ? { ok: true, errors: [], warnings: [] } : validateIR(ir);
  if (!validation.ok) {
    return {
      ok: false, errors: validation.errors, checked: 0, truncated: false,
      withTeeth: [], survivedMutations: [], inconclusive: [], toothless: [],
      invariants: [], mutationsTried: 0, ms: 0, baseline: null,
    };
  }

  const baseline = opts.baseline ?? verify(ir, { ...opts, skipValidation: true });
  if (!baseline.ok) {
    return {
      ok: false, errors: baseline.errors ?? [], checked: 0, truncated: false,
      withTeeth: [], survivedMutations: [], inconclusive: [], toothless: [],
      invariants: [], mutationsTried: 0, ms: Math.round(now() - t0), baseline,
    };
  }

  const proven = baseline.invariants.filter((v) => v.status === 'proven');
  if (!proven.length) {
    return {
      ok: true, checked: 0, truncated: false,
      withTeeth: [], survivedMutations: [], inconclusive: [], toothless: [],
      invariants: [], mutationsTried: 0, ms: Math.round(now() - t0), baseline,
    };
  }

  const invById = new Map(ir.invariants.map((v) => [v.id, v]));
  const varByName = new Map(ir.vars.map((v) => [v.name, v]));
  type Mutation = { kind: string; actionId: string; mutation: string };
  const brokenBy = new Map<string, Mutation & { witnessTrace: string[] }>();
  const remaining = new Set(proven.map((v) => v.id));
  // Invariants some mutant neither violated nor soundly re-proved (state cap, depth bound,
  // runtime error): "survived" would overclaim, so they end up inconclusive.
  const unresolved = new Set<string>();

  const maxMutations = opts.maxMutations ?? 64;
  const maxMs = opts.maxMs ?? 2500;
  const probeMaxStates = Math.min(opts.maxStates ?? MAX_STATES, opts.probeMaxStates ?? 4000);
  let mutationsTried = 0;
  let budgetExhausted = maxMutations <= 0;

  const effectCandidatesFor = (eff: ActionDef['effects'][number]) => {
    const v = varByName.get(eff.var);
    if (!v) return [];
    const out = [];
    // Stuttered-effect mutant: retain prior value instead of applying the effect.
    if (eff.expr.trim() !== eff.var) out.push(eff.var);
    if (v.type === 'int') {
      if (Number.isSafeInteger(v.min) && String(v.min) !== eff.expr.trim()) out.push(String(v.min));
      if (Number.isSafeInteger(v.max) && String(v.max) !== eff.expr.trim()) out.push(String(v.max));
      if (Number.isSafeInteger(v.min) && Number.isSafeInteger(v.max) && v.max > v.min) {
        const osc = `(${eff.var} == ${v.min} ? ${v.min + 1} : ${v.min})`;
        if (osc !== eff.expr.trim()) out.push(osc);
      }
    } else if (v.type === 'bool') {
      out.push(eff.expr.trim() === 'true' ? 'false' : eff.expr.trim() === 'false' ? 'true' : `!(${eff.expr})`);
    } else if (v.type === 'enum') {
      for (const val of v.values) {
        const lit = `'${val}'`;
        if (lit !== eff.expr.trim()) out.push(lit);
      }
    }
    return out;
  };

  const tryMutation = (mutated: IR, desc: Mutation) => {
    if (!remaining.size) return false;
    if (mutationsTried >= maxMutations || now() - t0 > maxMs) {
      budgetExhausted = true;
      return false;
    }
    mutationsTried++;
    const res = verify(mutated, { ...opts, maxStates: probeMaxStates, skipValidation: true });
    if (!res.ok) return true;
    for (const inv of res.invariants) {
      if (!remaining.has(inv.id)) continue;
      // A concrete violating run is existential evidence, whatever happened in other readings.
      if (inv.violation) {
        remaining.delete(inv.id);
        brokenBy.set(inv.id, {
          ...desc,
          witnessTrace: inv.violation.steps.slice(1).map((s) => s.actionId).filter(id => id !== null),
        });
      } else if (leftUnresolved(inv)) unresolved.add(inv.id);
    }
    return true;
  };

  // Dedicated per-phase budgets so guard relaxation cannot starve effect perturbation.
  const phase1Cap = Math.max(1, Math.floor(maxMutations * 0.4));
  const phase2Cap = Math.max(1, Math.floor(maxMutations * 0.4));

  // Phase 1: Guard relaxation (drop each top-level conjunct).
  let p1Used = 0;
  for (let ai = 0; ai < ir.actions.length && remaining.size && !budgetExhausted; ai++) {
    const action = ir.actions[ai];
    let conjuncts;
    try { conjuncts = topConjuncts(parse(action.guardExpr)); } catch { continue; }
    for (let ci = 0; ci < conjuncts.length && remaining.size; ci++) {
      if (p1Used >= phase1Cap) { budgetExhausted = true; break; }
      const kept = conjuncts.filter((_, idx) => idx !== ci);
      const mutated = cloneIR(ir);
      mutated.actions[ai].guardExpr = joinConjuncts(kept);
      p1Used++;
      if (!tryMutation(mutated, {
        kind: 'guard_relaxation',
        actionId: action.id,
        mutation: `drop guard conjunct "${toSource(conjuncts[ci])}"`,
      })) break;
    }
  }

  // Phase 2: In-domain effect perturbation (reserved budget, runs even if Phase 1 hit its cap).
  let p2Used = 0;
  if (remaining.size && maxMutations > 0) {
    for (let ai = 0; ai < ir.actions.length && remaining.size; ai++) {
      const action = ir.actions[ai];
      for (let ei = 0; ei < action.effects.length && remaining.size; ei++) {
        const eff = action.effects[ei];
        for (const expr of effectCandidatesFor(eff)) {
          if (!remaining.size) break;
          if (p2Used >= phase2Cap || mutationsTried >= maxMutations || now() - t0 > maxMs) {
            budgetExhausted = true;
            break;
          }
          const mutated = cloneIR(ir);
          mutated.actions[ai].effects[ei].expr = expr;
          p2Used++;
          tryMutation(mutated, {
            kind: 'effect_perturbation',
            actionId: action.id,
            mutation: `set ${eff.var} = ${expr}`,
          });
        }
        if (p2Used >= phase2Cap || mutationsTried >= maxMutations || now() - t0 > maxMs) break;
      }
      if (p2Used >= phase2Cap || mutationsTried >= maxMutations || now() - t0 > maxMs) break;
    }
  }

  // Phase 3: Combined guard relaxation (`true`) + effect perturbation on the same action
  // (catches invariants guarded by actions whose original guard prevented the perturbed effect from firing).
  if (remaining.size && maxMutations > 0) {
    for (let ai = 0; ai < ir.actions.length && remaining.size; ai++) {
      const action = ir.actions[ai];
      for (let ei = 0; ei < action.effects.length && remaining.size; ei++) {
        const eff = action.effects[ei];
        const cands = effectCandidatesFor(eff).slice(0, 2);
        for (const expr of cands) {
          if (!remaining.size) break;
          if (mutationsTried >= maxMutations || now() - t0 > maxMs) {
            budgetExhausted = true;
            break;
          }
          const mutated = cloneIR(ir);
          mutated.actions[ai].guardExpr = 'true';
          mutated.actions[ai].effects[ei].expr = expr;
          tryMutation(mutated, {
            kind: 'combined_guard_effect',
            actionId: action.id,
            mutation: `set guardExpr = true and ${eff.var} = ${expr}`,
          });
        }
        if (mutationsTried >= maxMutations || now() - t0 > maxMs) break;
      }
      if (mutationsTried >= maxMutations || now() - t0 > maxMs) break;
    }
  }

  const truncated = remaining.size > 0 && budgetExhausted;
  const invariants = proven.map((v) => {
    const orig = invById.get(v.id);
    const hit = brokenBy.get(v.id) ?? null;
    const status = hit !== null ? 'has_teeth' : (truncated || unresolved.has(v.id) ? 'inconclusive' : 'survived_mutations');
    return {
      id: v.id,
      name: orig?.name || v.id,
      status,
      hasTeeth: hit !== null,
      brokenBy: hit,
    };
  });

  const withTeeth = invariants.filter((i) => i.status === 'has_teeth').map((i) => i.id);
  const survivedMutations = invariants.filter((i) => i.status === 'survived_mutations').map((i) => i.id);
  const inconclusive = invariants.filter((i) => i.status === 'inconclusive').map((i) => i.id);

  return {
    ok: true,
    checked: proven.length,
    truncated,
    withTeeth,
    survivedMutations,
    inconclusive,
    toothless: survivedMutations,
    invariants,
    mutationsTried,
    ms: Math.round(now() - t0),
    baseline,
  };
}

// ---------------------------------------------------------------------------
// Edits and fix search
// ---------------------------------------------------------------------------

/** Apply a list of edits to a copy of the IR. Unknown targets are ignored. */
export function applyEdits(ir: IR, edits: Edit[]) {
  const out = cloneIR(ir);
  for (const e of edits) {
    if (e.kind === 'param') {
      const p = out.params.find((x) => x.name === e.name);
      if (p) p.value = e.value;
    } else if (e.kind === 'assumption') {
      const a = out.assumptions.find((x) => x.id === e.id);
      if (a) a.defaultState = e.value;
    } else if (e.kind === 'guard') {
      const a = out.actions.find((x) => x.id === e.actionId);
      if (a) a.guardExpr = e.guardExpr;
    } else if (e.kind === 'effect') {
      const a = out.actions.find((x) => x.id === e.actionId);
      if (!a) continue;
      const eff = a.effects.find((x) => x.var === e.var);
      if (eff) eff.expr = e.expr; else a.effects.push({ var: e.var, expr: e.expr });
    }
  }
  return out;
}

/** English + IR-level description of a single edit against the given IR. */
export function describeEdit(ir: IR, e: Edit) {
  if (e.kind === 'param') {
    const p = ir.params.find((x) => x.name === e.name);
    if (!p) return null;
    const english = p.type === 'bool'
      ? `${e.value ? 'Turn on' : 'Turn off'}: ${p.label}.`
      : `Change “${p.label}” from ${formatValue(p.value, p.unit)} to ${formatValue(e.value, p.unit)}.`;
    return { english, path: `params.${p.name}.value`, from: String(p.value), to: String(e.value), clauseId: p.clauseId };
  }
  if (e.kind === 'assumption') {
    const a = ir.assumptions.find((x) => x.id === e.id);
    if (!a) return null;
    return {
      english: `Clarify: ${e.value === 'yes' ? a.yesLabel : a.noLabel}`,
      path: `assumptions.${a.id}`, from: a.defaultState, to: e.value, clauseId: a.clauseId,
    };
  }
  if (e.kind === 'guard') {
    const a = ir.actions.find((x) => x.id === e.actionId);
    if (!a) return null;
    return {
      english: e.english || `Tighten when “${a.label}” is allowed.`,
      path: `actions.${a.id}.guardExpr`, from: a.guardExpr, to: e.guardExpr, clauseId: a.clauseId,
    };
  }
  if (e.kind === 'effect') {
    const a = ir.actions.find((x) => x.id === e.actionId);
    if (!a) return null;
    const eff = a.effects.find((x) => x.var === e.var);
    return {
      english: e.english || `Change what “${a.label}” does to ${e.var}.`,
      path: `actions.${a.id}.effects.${e.var}`, from: eff ? eff.expr : '(unchanged)', to: e.expr, clauseId: a.clauseId,
    };
  }
  return null;
}

/** Return the set of invariant ids that hold vacuously in a tracked verify() result. */
function vacuousInvariants(ir: IR, res: CheckedModel) {
  const vac = new Set<string>();
  const terminalsSeen = res.branches.some((b) => b.terminals > 0);
  ir.invariants.forEach((inv, i) => {
    if (inv.kind === 'terminal' && !terminalsSeen) { vac.add(inv.id); return; }
    if (inv.kind === 'step' && res.transitions === 0) { vac.add(inv.id); return; }
    if (res.invariants[i]?.status !== 'proven') return;
    const probes = vacuityProbes(parse(inv.expr));
    probes.forEach((p, pi) => {
      let t = 0;
      let f = 0;
      for (const b of res.branches) {
        const h = b.probeStats?.get(inv.id)?.hits[pi];
        if (h) { t += h.t; f += h.f; }
      }
      if ((p.mode === 'disjunct' && t > 0 && f === 0) || (p.mode === 'antecedent' && t === 0 && f > 0)) vac.add(inv.id);
    });
  });
  return vac;
}

function editKey(e: Edit) {
  if (e.kind === 'param') return `p:${e.name}=${e.value}`;
  if (e.kind === 'assumption') return `a:${e.id}=${e.value}`;
  if (e.kind === 'guard') return `g:${e.actionId}=${e.guardExpr}`;
  return `e:${e.actionId}.${e.var}=${e.expr}`;
}
const editTarget = (e: Edit) => (e.kind === 'param' ? `p:${e.name}` : e.kind === 'assumption' ? `a:${e.id}` : e.kind === 'guard' ? `g:${e.actionId}` : `e:${e.actionId}.${e.var}`);
export const bundleKey = (edits: Edit[]) => edits.map(editKey).sort().join(' & ');

function paramCandidates(p: ParamDef) {
  if (p.type === 'bool') return [!p.value];
  const step = p.step || 1;
  const values = [];
  for (let k = 1; k <= 12; k++) {
    for (const v of [p.value - k * step, p.value + k * step]) {
      if (v >= p.min && v <= p.max) values.push(v);
    }
  }
  for (const v of [p.min, p.max]) if (v !== p.value && !values.includes(v)) values.push(v);
  return values.slice(0, 14);
}

/**
 * Action IDs that were enabled in baseline (overall, or in a matching assumption reading)
 * and became completely disabled in `candidate` (overall, or in that same reading).
 */
export function findNewDeadActions(ir: IR, baseline: CheckedModel, candidate: CheckedModel): string[] {
  const baseDead = new Set(baseline.actionStats.filter((a) => a.enabled === 0).map((a) => a.id));
  const sameAssign = (a: Assignment, b: Assignment) => {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => a[k] === b[k]);
  };
  const unmatchedCandidateBranch = candidate.branches.some(
    (cb) => !baseline.branches.some((bb) => sameAssign(bb.assign, cb.assign)),
  );
  const dead: string[] = [];
  for (let ai = 0; ai < ir.actions.length; ai++) {
    const id = ir.actions[ai].id;
    const diedInReading = candidate.branches.some((cb) => {
      if ((cb.enabled[ai] ?? 0) > 0) return false;
      const match = baseline.branches.find((bb) => sameAssign(bb.assign, cb.assign));
      return Boolean(match && (match.enabled[ai] ?? 0) > 0);
    });
    if (diedInReading) {
      dead.push(id);
      continue;
    }
    const aggEnabled = candidate.actionStats[ai]?.enabled ?? 0;
    if (unmatchedCandidateBranch && aggEnabled === 0 && !baseDead.has(id)) {
      dead.push(id);
    }
  }
  return dead;
}

/**
 * Search for the smallest set of edits that makes every invariant proven.
 * Every candidate is checked with the real solver; nothing is returned on
 * trust. `extra.bundles` may carry named multi-edit proposals (preset hints or
 * model-proposed guard edits), which are verified exactly the same way.
 *
 * Returns { found, fix, alternatives, tried, ms, exhausted }.
 */
interface RepairBundle { edits: Edit[]; source?: string; label?: string; english?: string; allowDeadActions?: boolean }
interface RepairSearch { maxTried?: number; maxMs?: number; maxSize?: number; search?: boolean; atoms?: Edit[]; bundles?: RepairBundle[]; allowDeadActions?: boolean }
interface VerifiedRepair { edits: Edit[]; source: string; label: string | null; english: string | null; newDeadActions: string[]; result: CheckedModel }

export function proposeFix(ir: IR, opts: VerifyOptions = {}, extra: RepairSearch = {}) {
  const t0 = now();
  const base = applyEdits(ir, []);
  const cfg = resolveConfig(ir, opts);
  for (const p of base.params) p.value = cfg.params[p.name];
  for (const a of base.assumptions) a.defaultState = cfg.assume[a.id];
  base.depth = cfg.depth;

  const maxTried = extra.maxTried ?? 700;
  const maxMs = extra.maxMs ?? 6000;
  const maxSize = extra.maxSize ?? 3;
  const budget: VerifyOptions = {
    ...(opts.maxStates !== undefined ? { maxStates: opts.maxStates } : {}),
    ...(opts.maxTotalStates !== undefined ? { maxTotalStates: opts.maxTotalStates } : {}),
  };
  const baseline = verify(base, { ...budget, track: true });
  if (!baseline.ok) return { found: false as const, reason: 'invalid_ir', tried: 0, ms: 0, alternatives: [] };
  if (baseline.verdict === 'proven' && baseline.exhaustive && baseline.complete && !baseline.hasEvalErrors) {
    return { found: false as const, reason: 'already_proven', tried: 0, ms: 0, alternatives: [] };
  }
  const baseVacuous = vacuousInvariants(base, baseline);
  const baseDeadAssigns = baseline.branches.filter((b) => b.states <= 1 && b.transitions === 0).map((b) => b.assign);
  const wasDeadBranch = (assign: Assignment) => baseDeadAssigns.some((a) => Object.keys(assign).every((k) => a[k] === assign[k]));
  const baseScore = baseline.counts.broken * 2 + baseline.counts.error * 2 + baseline.counts.ambiguous + baseline.counts.incomplete + (baseline.counts.bounded ?? 0);

  const hints = new Map<string, RepairBundle>();
  for (const b of [...(extra.bundles ?? []), ...(ir.suggestedFixes ?? [])]) {
    if (Array.isArray(b?.edits) && b.edits.length) {
      const k = bundleKey(b.edits);
      if (!hints.has(k)) hints.set(k, b);
    }
  }

  let tried = 0;
  let exhausted = false;
  const successes: VerifiedRepair[] = [];
  const seenBundles = new Set<string>();
  const outOfBudget = () => tried >= maxTried || now() - t0 > maxMs;

  const attempt = (edits: Edit[], source: string) => {
    const key = bundleKey(edits);
    if (seenBundles.has(key)) return null;
    seenBundles.add(key);
    const candidate = applyEdits(base, edits);
    if (!validateIR(candidate).ok) return null;
    tried++;
    const res = verify(candidate, { ...budget, skipValidation: true, track: true });
    const score = res.counts.broken * 2 + res.counts.error * 2 + res.counts.ambiguous + res.counts.incomplete + (res.counts.bounded ?? 0);
    const hasLiveBranch = res.branches.some((b) => b.states > 1 || b.transitions > 0);
    const killedBranch = res.branches.some((b) => b.states <= 1 && b.transitions === 0 && !wasDeadBranch(b.assign));
    if (res.verdict === 'proven' && res.exhaustive && res.complete && !res.hasEvalErrors && hasLiveBranch && !killedBranch) {
      const candVacuous = vacuousInvariants(candidate, res);
      const addedVacuous = [...candVacuous].some((id) => !baseVacuous.has(id));
      if (!addedVacuous) {
        const dead = findNewDeadActions(base, baseline, res);
        const rewritesRules = edits.some((e) => e.kind === 'guard' || e.kind === 'effect');
        const hint = hints.get(key);
        // Reject newly dead actions (aggregate or per-reading) by default across all edit
        // kinds, unless explicitly permitted via extra.allowDeadActions === true or an
        // explicitly opted-in non-rule-rewriting bundle when allowDeadActions is not false.
        const allowDead = extra.allowDeadActions === true
          || (extra.allowDeadActions !== false && hint?.allowDeadActions === true && !rewritesRules);
        if (dead.length > 0 && !allowDead) {
          return score;
        }
        successes.push({
          edits, source: hint ? hint.source ?? 'suggested' : source, label: hint?.label ?? null, english: hint?.english ?? null,
          newDeadActions: dead, result: res,
        });
      }
    }
    return score;
  };

  // 1. Named bundles first (cheap, usually the intended repair).
  for (const b of hints.values()) {
    if (outOfBudget()) break;
    attempt(b.edits, b.source ?? 'suggested');
  }

  // 2. Minimal search over parameter / assumption edits.
  const atoms: Edit[] = [];
  for (const a of base.assumptions) {
    const prefer: ('yes' | 'no')[] = a.lean !== false ? ['yes', 'no'] : ['no', 'yes'];
    for (const value of prefer) if (value !== a.defaultState) atoms.push({ kind: 'assumption', id: a.id, value });
  }
  for (const p of base.params) for (const value of paramCandidates(p)) atoms.push({ kind: 'param', name: p.name, value });
  for (const e of extra.atoms ?? []) atoms.push(e);

  const atomScore = new Map<string, number>();
  let foundSize = successes.length ? Math.min(...successes.map((s) => s.edits.length)) : Infinity;

  const singles = () => {
    for (const a of atoms) {
      if (outOfBudget()) { exhausted = true; return; }
      const score = attempt([a], 'search');
      if (score !== null) atomScore.set(editKey(a), score);
    }
  };
  const combos = (size: number, pool: Edit[]) => {
    const pick: Edit[] = [];
    const go = (start: number) => {
      if (exhausted) return;
      if (pick.length === size) {
        if (outOfBudget()) { exhausted = true; return; }
        attempt(pick.slice(), 'search');
        return;
      }
      for (let i = start; i < pool.length; i++) {
        if (pick.some((p) => editTarget(p) === editTarget(pool[i]))) continue;
        pick.push(pool[i]);
        go(i + 1);
        pick.pop();
        if (exhausted) return;
      }
    };
    go(0);
  };

  const minFound = () => {
    const clean = successes.filter((s) => s.newDeadActions.length === 0);
    return clean.length ? Math.min(...clean.map((s) => s.edits.length)) : Infinity;
  };
  // extra.search === false verifies the named bundles only (used to vet edits
  // proposed by a language model without mixing in locally found repairs).
  const searching = extra.search !== false;
  if (searching) singles();
  foundSize = minFound();
  for (let size = 2; searching && size <= maxSize && foundSize > size && !exhausted; size++) {
    // Larger combinations only combine atoms that did not make things worse on their own.
    const pool = atoms
      .filter((a) => (atomScore.get(editKey(a)) ?? Infinity) <= baseScore)
      .sort((x, y) => atomScore.get(editKey(x))! - atomScore.get(editKey(y))!);
    combos(size, size === 2 ? pool : pool.slice(0, 18));
    foundSize = minFound();
  }

  const cleanSuccesses = successes.filter((s) => s.newDeadActions.length === 0);
  const accepted = !extra.allowDeadActions && cleanSuccesses.length ? cleanSuccesses : successes;

  const paramDistance = (edits: Edit[]) => edits.reduce((s: number, e) => {
    if (e.kind !== 'param') return s;
    const p = base.params.find((x) => x.name === e.name);
    return s + (p && p.type === 'int' ? Math.abs(Number(e.value) - p.value) / (p.step || 1) : 0);
  }, 0);
  const leanMatches = (edits: Edit[]) => edits.reduce((s, e) => {
    if (e.kind !== 'assumption') return s;
    const a = base.assumptions.find((x) => x.id === e.id);
    return s + (a && (e.value === 'yes') === (a.lean !== false) ? 1 : 0);
  }, 0);
  // A repair that switches off fewer behaviours beats one that needs fewer edits.
  const rank = (f: VerifiedRepair) => [
    f.newDeadActions.length,
    f.edits.length,
    f.label ? 0 : 1,
    -leanMatches(f.edits),
    paramDistance(f.edits),
  ];
  accepted.sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i];
    return 0;
  });

  const decorate = (f: VerifiedRepair) => ({
    edits: f.edits,
    source: f.source,
    label: f.label,
    english: f.english,
    changes: f.edits.map((e) => describeEdit(base, e)).filter(change => change !== null),
    newDeadActions: f.newDeadActions,
    result: f.result,
  });
  const ms = Math.round(now() - t0);
  if (!accepted.length) return { found: false as const, reason: exhausted ? 'budget' : 'no_fix_in_search_space', tried, ms, exhausted, alternatives: [], baseline };
  return { found: true as const, fix: decorate(accepted[0]), alternatives: accepted.slice(1, 6).map(decorate), tried, ms, exhausted, baseline };
}

// ---------------------------------------------------------------------------
// Graph for the canvas
// ---------------------------------------------------------------------------

/**
 * Reachable-state graph in one world, BFS-layered, capped at maxNodes.
 * Returns { nodes: [{ key, state, depth, violated }], edges: [{ from, to, actionId }], truncated }.
 */
export function exploreGraph(ir: IR, opts: VerifyOptions = {}, assign: Assignment = {}, { maxNodes = 120 } = {}) {
  const cfg = resolveConfig(ir, opts);
  const sim = createSimulator(ir, opts, assign);
  const names = ir.vars.map((v) => v.name);
  const k = (s: State) => names.map((n) => s[n]).join('|');
  const init = sim.initial();
  const nodes = [{ key: k(init), state: init, depth: 0, violated: sim.violated(init) }];
  const byKey = new Map([[nodes[0].key, nodes[0]]]);
  const edges = [];
  const edgeSeen = new Set<string>();
  let truncated = false;
  let frontier = [nodes[0]];
  for (let d = 0; d < cfg.depth && frontier.length; d++) {
    const next: typeof nodes = [];
    for (const node of frontier) {
      for (const opt of sim.options(node.state)) {
        if (!opt.enabled) continue;
        const key = k(opt.next);
        let target = byKey.get(key);
        if (!target) {
          if (nodes.length >= maxNodes) { truncated = true; continue; }
          target = { key, state: opt.next, depth: d + 1, violated: sim.violated(opt.next, { prev: node.state, actionId: opt.actionId }) };
          byKey.set(key, target);
          nodes.push(target);
          next.push(target);
        }
        const ek = `${node.key}>${opt.actionId}>${key}`;
        if (!edgeSeen.has(ek)) { edgeSeen.add(ek); edges.push({ from: node.key, to: key, actionId: opt.actionId }); }
      }
    }
    frontier = next;
  }
  return { nodes, edges, truncated, world: sim.world };
}
