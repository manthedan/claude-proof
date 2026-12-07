import {
  resolveConfig, resolveInitValues, inDomain, isInitExpr, MAX_BRANCH_ASSUMPTIONS, validateIR,
  validateParamOverrides,
} from './ir.ts';
import type { Value, VerifyOptions, CheckResult, IR, BranchResult, Trace, CheckedModel, InvariantVerdict, Verdict } from './types.ts';
import { type Expression, toSource, compile, parse, compileExact, ExprError, walk } from './expr.ts';

type Model = ReturnType<typeof prepare>;
type Config = ReturnType<typeof resolveConfig>;
export type Assignment = Record<string, boolean>;
export type State = Record<string, Value>;
export type Invariant = Model['invariants'][number];
interface SearchNode { state: Value[]; parent: SearchNode | null; action: number; depth: number }
type Witness = { node: SearchNode; action?: undefined; post?: undefined } | { node: SearchNode; action: number; post: Value[] };
type Fired = { state: Value[]; blocked?: undefined } | ({ state?: undefined } & (
  { blocked: 'guard' } | { blocked: 'error'; message: string } | { blocked: 'domain'; varName: string; value: Value; rangeClipped: boolean }
));

export const MAX_STATES = 80000;
const MAX_TOTAL_STATES = 1_500_000;

export const now = () => (globalThis.performance?.now ? globalThis.performance.now() : Date.now());
const keyOf = (state: Value[]) => state.join('|');

// ---------------------------------------------------------------------------
// Model preparation
// ---------------------------------------------------------------------------
function topDisjuncts(ast: Expression, out: Expression[] = []) {
  if (ast.t === 'bin' && ast.op === '||') { topDisjuncts(ast.a, out); topDisjuncts(ast.b, out); } else out.push(ast);
  return out;
}

/** Guards that make a conditional invariant only bite when they hold. */
export function vacuityProbes(ast: Expression) {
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

export function prepare(ir: IR, cfg: Config, resolvedInit?: Value[]) {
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

export function stateObject(model: Model, state: Value[]): State {
  const out = Object.create(null);
  for (let i = 0; i < model.names.length; i++) out[model.names[i]] = state[i];
  return out;
}

export function loadState(model: Model, state: Value[]) {
  const { env, names } = model;
  for (let i = 0; i < names.length; i++) env[names[i]] = state[i];
}

export function loadStep(model: Model, pre: Value[], post: Value[], actionId: string) {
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
export function fire(model: Model, state: Value[], action: Model['actions'][number]): Fired {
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
export function referenceCounts(ir: IR) {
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

export function leanScore(ir: IR, assign: Assignment, ids: string[]) {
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
