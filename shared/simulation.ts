import type { IR, VerifyOptions, Trace } from './types.ts';
import { type Assignment, prepare, type State, loadState, fire, stateObject, type Invariant, loadStep } from './solver-core.ts';
import { resolveConfig, formatValue } from './ir.ts';
import { ExprError } from './expr.ts';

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
export const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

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
