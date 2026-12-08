import {
  resolveConfig, resolveInitValues, inDomain, fitExactInt, eachIRExpr, MAX_BRANCH_ASSUMPTIONS,
  validateIR, validateParamOverrides, formatValue,
} from './ir.ts';
import type { Value, VerifyOptions, CheckResult, IR, BranchResult, Trace, CheckedModel, InvariantVerdict, Verdict, Diagnostic } from './types.ts';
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
export const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const keyOf = (state: Value[]) => state.join('|');
export const isProvenSound = (r: CheckResult | null | undefined) =>
  Boolean(r?.ok && r.verdict === 'proven' && r.exhaustive && r.complete && !r.hasEvalErrors);
export const stepActionIds = (steps: Trace['steps']) => steps.slice(1).map((s) => s.actionId).filter((id): id is string => id !== null);
export const twinBranch = (branches: BranchResult[], b: BranchResult, id: string, open: string[]) =>
  branches.find((o) => o.assign[id] !== b.assign[id] && open.every((x) => x === id || o.assign[x] === b.assign[x])) ?? null;

function topDisjuncts(ast: Expression, out: Expression[] = []) {
  if (ast.t === 'bin' && ast.op === '||') {
    topDisjuncts(ast.a, out);
    topDisjuncts(ast.b, out);
  } else out.push(ast);
  return out;
}

export function vacuityProbes(ast: Expression) {
  const parts = topDisjuncts(ast);
  if (parts.length > 1) return parts.slice(0, -1).map((part) => ({ text: toSource(part), fn: compile(part), mode: 'disjunct' as const }));
  const ante = ast.t === 'cond' && ast.b.t === 'bool' && ast.b.v === true ? ast.c
    : ast.t === 'call' && ast.fn === 'if' && ast.args[2].t === 'bool' && ast.args[2].v === true ? ast.args[0] : null;
  return ante ? [{ text: toSource(ante), fn: compile(ante), mode: 'antecedent' as const }] : [];
}

export function prepare(ir: IR, cfg: Config, resolvedInit?: Value[]) {
  const { vars } = ir, names = vars.map((v) => v.name), index = new Map(names.map((n, i) => [n, i]));
  const env: State = Object.create(null);
  for (const p of ir.params) env[p.name] = cfg.params[p.name];
  let init = resolvedInit;
  if (!init) {
    const r = resolveInitValues(ir, cfg.params);
    if (!r.ok) throw new Error(r.errors[0]?.message ?? 'invalid initial variable expression');
    init = r.values;
  }
  const actions = ir.actions.map((a) => ({
    id: a.id, label: a.label || a.id, guard: compile(parse(a.guardExpr)),
    effects: a.effects.map((e) => {
      const i = index.get(e.var)!, ast = parse(e.expr), v = vars[i];
      return { i, v, fn: compile(ast), exactFn: v.type === 'int' ? compileExact(ast) : null };
    }),
  }));
  const invariants = ir.invariants.map((v) => {
    const ast = parse(v.expr);
    return { id: v.id, kind: v.kind, fn: compile(ast), probes: vacuityProbes(ast) };
  });
  return { ir, vars, names, index, env, actions, invariants, prevNames: names.map((n) => `prev_${n}`), nextNames: names.map((n) => `next_${n}`), init };
}

export function stateObject(model: Model, state: Value[]): State {
  const out = Object.create(null);
  for (let i = 0; i < model.names.length; i++) out[model.names[i]] = state[i];
  return out;
}

export function loadState(model: Model, state: Value[]) {
  for (let i = 0; i < model.names.length; i++) model.env[model.names[i]] = state[i];
}

export function loadStep(model: Model, pre: Value[], post: Value[], actionId: string) {
  for (let i = 0; i < model.names.length; i++) {
    model.env[model.names[i]] = model.env[model.nextNames[i]] = post[i];
    model.env[model.prevNames[i]] = pre[i];
  }
  model.env.action = actionId;
}

export function fire(model: Model, state: Value[], action: Model['actions'][number]): Fired {
  try {
    if (action.guard(model.env) !== true) return { blocked: 'guard' };
  } catch (e) {
    if (!(e instanceof ExprError)) throw e;
    return { blocked: 'error', message: `guard of "${action.id}": ${e.message}` };
  }
  const next = state.slice();
  for (const eff of action.effects) {
    try {
      if (eff.v.type === 'int') {
        const fit = fitExactInt(eff.v, eff.exactFn!(model.env));
        if (!fit.ok) return { blocked: 'domain', varName: eff.v.name, value: fit.value, rangeClipped: fit.rangeClipped };
        next[eff.i] = fit.value;
      } else {
        const value = eff.fn(model.env);
        if (!inDomain(eff.v, value)) return { blocked: 'domain', varName: eff.v.name, value, rangeClipped: eff.v.type === 'enum' };
        next[eff.i] = value;
      }
    } catch (e) {
      if (!(e instanceof ExprError)) throw e;
      return { blocked: 'error', message: `effect on "${eff.v.name}" in "${action.id}": ${e.message}` };
    }
  }
  return { state: next };
}

function explore(model: Model, assign: Assignment, { depth, maxStates, track = false }: { depth: number; maxStates: number; track?: boolean }) {
  const { env, actions, invariants } = model;
  Object.assign(env, assign);
  const byKind = (k: Invariant['kind']) => invariants.filter((v) => v.kind === k);
  const stateInv = byKind('state'), stepInv = byKind('step'), termInv = byKind('terminal');
  const violations: Record<string, Witness> = Object.create(null);
  const invErrors: Record<string, Witness & { message: string }> = Object.create(null);
  const evalCounts: Record<string, number> = Object.assign(Object.create(null), Object.fromEntries(invariants.map((v) => [v.id, 0])));
  const enabled = new Array<number>(actions.length).fill(0);
  const clipped = new Map<string, BranchResult['clipped'][number]>(), evalErrors = new Map<string, number>();
  const probeStats = track ? new Map(invariants.map((v) => [v.id, { evals: 0, hits: v.probes.map(() => ({ t: 0, f: 0 })) }])) : null;
  const noteError = (msg: string) => evalErrors.set(msg, (evalErrors.get(msg) ?? 0) + 1);

  const checkInv = (inv: Invariant, loc: Witness) => {
    evalCounts[inv.id]++;
    let ok;
    try { ok = inv.fn(env); }
    catch (e) {
      if (!(e instanceof ExprError)) throw e;
      noteError(`invariant "${inv.id}": ${e.message}`);
      invErrors[inv.id] ??= { ...loc, message: e.message };
      return;
    }
    if (probeStats) {
      const st = probeStats.get(inv.id)!;
      st.evals++;
      inv.probes.forEach((p, i) => {
        try { if (p.fn(env) === true) st.hits[i].t++; else st.hits[i].f++; } catch (e) { if (!(e instanceof ExprError)) throw e; }
      });
    }
    if (ok !== true && !violations[inv.id]) violations[inv.id] = loc;
  };

  const root: SearchNode = { state: model.init, parent: null, action: -1, depth: 0 };
  const seen = new Map([[keyOf(root.state), root]]);
  loadState(model, root.state);
  for (const inv of stateInv) checkInv(inv, { node: root });

  let frontier = [root], transitions = 0, truncated = false, exhaustive = false, rangeClipped = false, terminals = 0, deepest = 0;
  for (let d = 0; ; d++) {
    if (!frontier.length) {
      exhaustive = !truncated;
      break;
    }
    const atBound = d >= depth, next: SearchNode[] = [];
    for (const node of frontier) {
      loadState(model, node.state);
      const succ: [number, Value[]][] = [];
      let blockedByDomainOrError = false;
      for (let ai = 0; ai < actions.length; ai++) {
        const r = fire(model, node.state, actions[ai]);
        if (r.state) {
          succ.push([ai, r.state]);
          enabled[ai]++;
        } else if (r.blocked === 'domain') {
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
        if (seen.size >= maxStates) {
          truncated = true;
          continue;
        }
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
    states: seen.size, transitions, truncated, complete: !truncated, exhaustive, rangeClipped, terminals, deepest,
    violations, invErrors, enabled, evalCounts, clipped: [...clipped.values()],
    evalErrors: [...evalErrors.entries()].map(([message, count]) => ({ message, count })), probeStats, seen,
  };
}

function buildTrace(model: Model, rec: Witness, inv: Invariant, assign: Assignment): Trace {
  const chain: SearchNode[] = [];
  for (let n: SearchNode | null = rec.node; n; n = n.parent) chain.push(n);
  chain.reverse();
  const steps: Trace['steps'] = [];
  let prev: Value[] | null = null;
  const push = (state: Value[], actionIdx: number) => {
    const action = actionIdx >= 0 ? model.actions[actionIdx] : null;
    steps.push({
      index: steps.length, actionId: action ? action.id : null, actionLabel: action ? action.label : null,
      state: stateObject(model, state), changed: prev ? model.names.filter((_, i) => prev![i] !== state[i]) : [],
    });
    prev = state;
  };
  for (const n of chain) push(n.state, n.action);
  if (rec.post) push(rec.post, rec.action);
  return { invariantId: inv.id, kind: inv.kind, assign: Object.assign(Object.create(null), assign), steps, violatedAt: steps.length - 1 };
}

export function referenceCounts(ir: IR) {
  const counts = new Map<string, number>();
  eachIRExpr(ir, (src) => walk(parse(src), (n) => { if (n.t === 'id') counts.set(n.name, (counts.get(n.name) ?? 0) + 1); }));
  return counts;
}

function planBranches(ir: IR, cfg: Config) {
  const counts = referenceCounts(ir), fixed: Assignment = Object.create(null), open = [], unreferenced: string[] = [];
  for (const a of ir.assumptions) {
    const st = cfg.assume[a.id];
    if (st === 'yes' || st === 'no') fixed[a.id] = st === 'yes';
    else if (!counts.get(a.id)) {
      fixed[a.id] = a.lean !== false;
      unreferenced.push(a.id);
    } else open.push(a);
  }
  const ranked = open.map((a, i) => ({ a, i, n: counts.get(a.id) ?? 0 })).sort((x, y) => y.n - x.n || x.i - y.i);
  const branchOn = ranked.slice(0, MAX_BRANCH_ASSUMPTIONS).map((x) => x.a).sort((x, y) => ir.assumptions.indexOf(x) - ir.assumptions.indexOf(y));
  const dropped = ranked.slice(MAX_BRANCH_ASSUMPTIONS).map((x) => x.a);
  for (const a of dropped) fixed[a.id] = a.lean !== false;
  const assignments = Array.from({ length: 1 << branchOn.length }, (_, mask) => {
    const assign = Object.assign(Object.create(null), fixed);
    branchOn.forEach((a, bit) => { assign[a.id] = Boolean(mask & (1 << bit)); });
    return assign;
  });
  return { assignments, branchOn: branchOn.map((a) => a.id), dropped: dropped.map((a) => a.id), unreferenced };
}

export const leanScore = (ir: IR, assign: Assignment, ids: string[]) =>
  ir.assumptions.reduce((s, a) => s + (ids.includes(a.id) && assign[a.id] === (a.lean !== false) ? 1 : 0), 0);

const invalidResult = (errors: Diagnostic[]): CheckResult => ({ ok: false, errors, invariants: [], branches: [], warnings: [], statesExplored: 0, ms: 0 });

export function verify(input: unknown, opts: VerifyOptions & { skipValidation: true }): CheckedModel;
export function verify(input: unknown, opts?: VerifyOptions): CheckResult;
export function verify(input: unknown, opts: VerifyOptions = {}): CheckResult {
  const t0 = now();
  const validation = opts.skipValidation ? { ok: true, errors: [], warnings: [] } : validateIR(input);
  if (!validation.ok) return invalidResult(validation.errors);
  const ir = input as IR, paramErrors = validateParamOverrides(ir, opts.params);
  if (paramErrors.length) return invalidResult(paramErrors);
  const cfg = resolveConfig(ir, opts), initRes = resolveInitValues(ir, cfg.params);
  if (!initRes.ok) return invalidResult(initRes.errors);

  const model = prepare(ir, cfg, initRes.values), plan = planBranches(ir, cfg);
  const perBranch = Math.max(100, Math.min(opts.maxStates ?? MAX_STATES, Math.floor((opts.maxTotalStates ?? MAX_TOTAL_STATES) / plan.assignments.length)));
  const branches: BranchResult[] = plan.assignments.map((assign) => {
    const run = explore(model, assign, { depth: cfg.depth, maxStates: perBranch, track: Boolean(opts.track) });
    const traces: BranchResult['traces'] = Object.create(null), errorTraces: BranchResult['errorTraces'] = Object.create(null);
    for (const inv of model.invariants) {
      traces[inv.id] = run.violations[inv.id] ? buildTrace(model, run.violations[inv.id], inv, assign) : null;
      errorTraces[inv.id] = run.invErrors[inv.id] ? { ...buildTrace(model, run.invErrors[inv.id], inv, assign), message: run.invErrors[inv.id].message } : null;
    }
    return {
      assign, traces, errorTraces, states: run.states, transitions: run.transitions, truncated: run.truncated,
      complete: run.complete, exhaustive: run.exhaustive, rangeClipped: run.rangeClipped, terminals: run.terminals, deepest: run.deepest,
      enabled: run.enabled, evalCounts: run.evalCounts, clipped: run.clipped, evalErrors: run.evalErrors, probeStats: run.probeStats,
      // Closure only covers the declared graph. Clipped edges and failed evaluations can hide violations.
      sound: run.exhaustive && !run.evalErrors.length && !run.rangeClipped,
    };
  });

  const open = plan.branchOn, truncated = branches.some((b) => b.truncated), assumptionsTruncated = plan.dropped.length > 0;
  const complete = !truncated && !assumptionsTruncated, rangeClipped = branches.some((b) => b.rangeClipped);
  const exhaustive = complete && branches.every((b) => b.exhaustive && !b.rangeClipped);
  const depthTruncated = branches.some((b) => !b.truncated && !b.exhaustive), hasEvalErrors = branches.some((b) => b.evalErrors.length > 0);
  const better = <T extends { lean: number; len: number }>(cur: T | null, cand: T) =>
    (!cur || cand.lean > cur.lean || (cand.lean === cur.lean && cand.len < cur.len) ? cand : cur);

  const invariants: InvariantVerdict[] = ir.invariants.map((inv) => {
    const violated = branches.map((b) => Boolean(b.traces[inv.id]));
    const errored = branches.map((b) => Boolean(b.errorTraces[inv.id]));
    const evaluated = branches.map((b) => (b.evalCounts[inv.id] ?? 0) > 0);
    const brokenIn = violated.filter(Boolean).length, errorIn = errored.filter(Boolean).length, evaluatedIn = evaluated.filter(Boolean).length;
    // Step and terminal guarantees need an actual transition or terminal observation in the holding world.
    const hasSoundHolding = branches.some((b, i) => !violated[i] && !errored[i] && evaluated[i] && b.sound);
    const anyUnevaluatedHolding = branches.some((_, i) => !violated[i] && !errored[i] && !evaluated[i]);
    const taintedHolding = branches.find((b, i) => !violated[i] && b.evalErrors.length > 0) ?? null;

    const status: Verdict = errorIn > 0
      ? (brokenIn > 0 && !hasSoundHolding ? (assumptionsTruncated ? 'incomplete' : 'broken') : 'error')
      : brokenIn === branches.length ? (assumptionsTruncated ? 'incomplete' : 'broken')
        : brokenIn > 0 ? (hasSoundHolding ? 'ambiguous' : (assumptionsTruncated ? 'incomplete' : 'broken'))
          : taintedHolding ? 'error' : !complete ? 'incomplete' : !exhaustive ? 'bounded' : anyUnevaluatedHolding ? 'incomplete' : 'proven';

    const hinges: InvariantVerdict['hinges'] = [];
    if (status === 'ambiguous') {
      for (const id of open) {
        let yes = 0, no = 0;
        for (const b of branches) {
          if (b.assign[id] !== true) continue;
          const twin = twinBranch(branches, b, id, open);
          if (!twin || Boolean(b.traces[inv.id]) === Boolean(twin.traces[inv.id])) continue;
          const hold = b.traces[inv.id] ? twin : b;
          if (!hold.sound || hold.errorTraces[inv.id] || !(hold.evalCounts[inv.id] > 0)) continue;
          if (b.traces[inv.id]) yes++; else no++;
        }
        if (yes || no) hinges.push({ id, breaksIf: yes && no ? 'either' : yes ? 'yes' : 'no', pairs: yes + no });
      }
      hinges.sort((a, b) => b.pairs - a.pairs);
    }
    let best: { trace: Trace; lean: number; len: number } | null = null;
    let bestErr: { trace: Trace; message: string; lean: number; len: number } | null = null;
    for (const b of branches) {
      const lean = leanScore(ir, b.assign, open), t = b.traces[inv.id], et = b.errorTraces[inv.id];
      if (t) best = better(best, { trace: t, lean, len: t.steps.length });
      if (et) bestErr = better(bestErr, { trace: et, message: et.message, lean, len: et.steps.length });
    }
    return {
      id: inv.id, name: inv.name, kind: inv.kind, english: inv.english, clauseId: inv.clauseId, expr: inv.expr,
      status, hinges, brokenIn, errorIn, evaluatedIn, vacuous: anyUnevaluatedHolding, branches: branches.length,
      counterexample: best ? best.trace : bestErr ? bestErr.trace : null, violation: best ? best.trace : null,
      error: bestErr ? { message: bestErr.message, trace: bestErr.trace }
        : (status === 'error' || (status === 'broken' && brokenIn < branches.length)) && taintedHolding
          ? { message: taintedHolding.evalErrors[0].message, trace: null, tainted: true } : null,
    };
  });

  const warnings: { code: string; message: string }[] = [];
  const warn = (code: string, message: string) => warnings.push({ code, message });
  if (assumptionsTruncated) {
    warn('assumptions_truncated',
      `More than ${MAX_BRANCH_ASSUMPTIONS} open assumptions: branching on the ${MAX_BRANCH_ASSUMPTIONS} most referenced; ${plan.dropped.join(', ')} held at their leaning answer.`);
  }
  if (truncated) warn('state_limit', `State limit of ${perBranch.toLocaleString('en-US')} per branch reached: results cover only the explored part of the state space.`);
  if (depthTruncated) warn('depth_truncated', `Depth bound of ${cfg.depth} steps reached before exhausting reachable states: results cover only runs up to ${cfg.depth} steps.`);
  if (rangeClipped) {
    const varsByName = new Map(ir.vars.map((v) => [v.name, v])), sites = new Map<string, string>();
    for (const b of branches) for (const c of b.clipped) {
      const v = varsByName.get(c.varName);
      if (!v) continue;
      const k = `${c.actionId}|${c.varName}`;
      if (v.type === 'int') {
        if (typeof c.example === 'string' && c.example.includes('/')) sites.set(k, `${c.actionId} → ${c.varName}=${c.example} (non-integer)`);
        else if ((typeof c.example === 'string' && /^-?\d+$/.test(c.example)) || (typeof c.example === 'number' && Number.isSafeInteger(c.example) && (c.example < v.min || c.example > v.max))) {
          sites.set(k, `${c.actionId} → ${c.varName}=${c.example} (outside ${v.min}..${v.max})`);
        }
      } else if (v.type === 'enum') sites.set(k, `${c.actionId} → ${c.varName}=${JSON.stringify(c.example)} (outside ${v.values.join('|')})`);
    }
    warn('range_clipped',
      `An effect was blocked by its declared domain (${[...sites.values()].join(', ')}): `
      + 'transitions blocked by tight ranges, non-integer assignments, or out-of-domain enum values cannot certify proven, so non-violated invariants are bounded.');
  }
  if (hasEvalErrors) for (const msg of new Set(branches.flatMap((b) => b.evalErrors.map((e) => e.message)))) warn('eval_error', `Runtime evaluation error: ${msg}.`);
  const partialBroken = invariants.filter((v) => v.status === 'broken' && v.brokenIn < v.branches);
  if (partialBroken.length) {
    warn('partial_assumption_violation',
      `${partialBroken.map((v) => `"${v.name}"`).join(', ')} violated in at least one assumption reading while alternate reading(s) were bounded or unproven (not certified safe).`);
  }
  for (const inv of invariants) {
    if (!inv.vacuous || !complete || !exhaustive) continue;
    warn('vacuous_invariant', inv.evaluatedIn === 0
      ? (inv.kind === 'terminal' ? `Terminal invariant "${inv.id}" was never evaluated: no terminal state was reached.` : `Step invariant "${inv.id}" was never evaluated: no transition fired.`)
      : `Invariant "${inv.id}" was never evaluated in ${inv.branches - inv.evaluatedIn} of ${inv.branches} explored reading(s), so it cannot be certified proven.`);
  }

  const counts = { proven: 0, bounded: 0, broken: 0, ambiguous: 0, error: 0, incomplete: 0 };
  for (const v of invariants) counts[v.status]++;
  const verdict: Verdict = counts.broken ? 'broken' : counts.error ? 'error' : counts.ambiguous ? 'ambiguous' : counts.incomplete ? 'incomplete' : counts.bounded ? 'bounded' : hasEvalErrors ? 'error' : 'proven';

  return {
    ok: true, depth: cfg.depth,
    config: { assume: Object.assign(Object.create(null), cfg.assume), params: Object.assign(Object.create(null), cfg.params) },
    invariants, counts, verdict, branches, branchOn: plan.branchOn, droppedAssumptions: plan.dropped, unreferencedAssumptions: plan.unreferenced,
    statesExplored: branches.reduce((s, b) => s + b.states, 0), maxBranchStates: Math.max(...branches.map((b) => b.states)),
    transitions: branches.reduce((s, b) => s + b.transitions, 0),
    exhaustive, complete, incomplete: !complete, depthTruncated, rangeClipped, truncated, assumptionsTruncated, hasEvalErrors,
    actionStats: ir.actions.map((a, i) => ({ id: a.id, enabled: branches.reduce((s, b) => s + b.enabled[i], 0) })),
    warnings, ms: Math.round((now() - t0) * 100) / 100,
  };
}

export function createSimulator(ir: IR, opts: VerifyOptions = {}, assign: Assignment = {}) {
  const cfg = resolveConfig(ir, opts), model = prepare(ir, cfg), world: Assignment = Object.create(null);
  for (const a of ir.assumptions) {
    const st = cfg.assume[a.id];
    world[a.id] = model.env[a.id] = st === 'yes' ? true : st === 'no' ? false : typeof assign[a.id] === 'boolean' ? assign[a.id] : a.lean !== false;
  }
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
      const reason = r.blocked === 'guard' ? 'guard is false' : r.blocked === 'domain' ? `would push ${r.varName} out of range (${r.value})` : r.message;
      return { actionId: action.id, label: action.label, enabled: false as const, blocked: r.blocked, reason };
    });
  };
  const inspectInvariants = (stateObj: State, via: { prev: State; actionId: string } | null = null) => {
    const state = toArray(stateObj), violated: string[] = [], evalErrors: string[] = [];
    let terminal: boolean | null = null;
    for (const inv of model.invariants) {
      if (inv.kind === 'state') loadState(model, state);
      else if (inv.kind === 'step') {
        if (!via) continue;
        loadStep(model, toArray(via.prev), state, via.actionId);
      } else {
        terminal ??= options(stateObj).every((o) => !o.enabled && o.blocked === 'guard');
        if (!terminal) continue;
        loadState(model, state);
      }
      try { if (inv.fn(model.env) !== true) violated.push(inv.id); }
      catch (e) {
        if (!(e instanceof ExprError)) throw e;
        evalErrors.push(inv.id);
      }
    }
    return { violated, evalErrors };
  };
  return {
    world: Object.assign(Object.create(null), world), initial: () => stateObject(model, model.init), options, inspectInvariants,
    violated: (stateObj: State, via: { prev: State; actionId: string } | null = null) => inspectInvariants(stateObj, via).violated,
    apply(stateObj: State, actionId: string) {
      const opt = options(stateObj).find((o) => o.actionId === actionId);
      return opt?.enabled ? opt.next : null;
    },
  };
}

export function replay(ir: IR, opts: VerifyOptions, assign: Assignment, actionIds: string[]): {
  steps: (Trace['steps'][number] & { violated: string[]; evalErrors: string[] })[];
  blockedAt: number | null; blockedKind: 'guard' | 'domain' | 'error' | 'unknown' | null; blockedReason: string | null;
  violations: string[]; evalErrors: string[]; world: Assignment;
} {
  const sim = createSimulator(ir, opts, assign), names = ir.vars.map((v) => v.name);
  const labels = new Map(ir.actions.map((a) => [a.id, a.label || a.id]));
  let state = sim.initial(), blockedAt: number | null = null;
  let blockedKind: 'guard' | 'domain' | 'error' | 'unknown' | null = null, blockedReason: string | null = null;
  const steps = [{ index: 0, actionId: null as string | null, actionLabel: null as string | null, state, changed: [] as string[], ...sim.inspectInvariants(state) }];
  for (let i = 0; i < actionIds.length; i++) {
    const actionId = actionIds[i], opt = sim.options(state).find((o) => o.actionId === actionId);
    if (!opt || !opt.enabled) {
      blockedAt = i + 1;
      blockedKind = opt ? opt.blocked : 'unknown';
      blockedReason = opt ? opt.reason : `unknown action "${actionId}"`;
      break;
    }
    const prev = state;
    state = opt.next;
    steps.push({ index: i + 1, actionId, actionLabel: labels.get(actionId) ?? null, state, changed: names.filter((n) => prev[n] !== state[n]), ...sim.inspectInvariants(state, { prev, actionId }) });
  }
  return {
    steps, blockedAt, blockedKind, blockedReason, world: sim.world,
    violations: [...new Set(steps.flatMap((s) => s.violated))],
    evalErrors: [...new Set(steps.flatMap((s) => s.evalErrors))],
  };
}

export function narrate(ir: IR, steps: Trace['steps']) {
  const byId = new Map(ir.actions.map((a) => [a.id, a])), byVar = new Map(ir.vars.map((v) => [v.name, v]));
  return steps.map((s, i) => {
    if (i === 0) return { index: 0, title: 'Start', detail: 'Initial state.', changes: [] };
    const action = byId.get(s.actionId!), prev = steps[i - 1].state;
    return {
      index: i, title: action?.label || s.actionId, detail: action?.description || '',
      changes: s.changed.map((n) => {
        const v = byVar.get(n)!;
        return `${v.label || n}: ${formatValue(prev[n], v.unit)} → ${formatValue(s.state[n], v.unit)}`;
      }),
    };
  });
}

export function exploreGraph(ir: IR, opts: VerifyOptions = {}, assign: Assignment = {}, { maxNodes = 120 } = {}) {
  const cfg = resolveConfig(ir, opts), sim = createSimulator(ir, opts, assign), names = ir.vars.map((v) => v.name);
  const k = (s: State) => names.map((n) => s[n]).join('|'), init = sim.initial();
  const nodes = [{ key: k(init), state: init, depth: 0, violated: sim.violated(init) }];
  const byKey = new Map([[nodes[0].key, nodes[0]]]), edges: { from: string; to: string; actionId: string }[] = [], edgeSeen = new Set<string>();
  let truncated = false, frontier = [nodes[0]];
  for (let d = 0; d < cfg.depth && frontier.length; d++) {
    const next: typeof nodes = [];
    for (const node of frontier) {
      for (const opt of sim.options(node.state)) {
        if (!opt.enabled) continue;
        const key = k(opt.next);
        let target = byKey.get(key);
        if (!target) {
          if (nodes.length >= maxNodes) {
            truncated = true;
            continue;
          }
          target = { key, state: opt.next, depth: d + 1, violated: sim.violated(opt.next, { prev: node.state, actionId: opt.actionId }) };
          byKey.set(key, target);
          nodes.push(target);
          next.push(target);
        }
        const ek = `${node.key}>${opt.actionId}>${key}`;
        if (!edgeSeen.has(ek)) {
          edgeSeen.add(ek);
          edges.push({ from: node.key, to: key, actionId: opt.actionId });
        }
      }
    }
    frontier = next;
  }
  return { nodes, edges, truncated, world: sim.world };
}
