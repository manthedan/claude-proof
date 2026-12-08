import type { MachineDef, MachineResult } from './types.ts';

const freeze = Object.freeze;
type Outcome<S, F> = { state: S; changed?: boolean; effects?: F[] };

function normalizeOutcome<S extends object, F>(prev: S, raw: S | Outcome<S, F> | null | undefined): MachineResult<S, F> {
  if (raw === null || raw === undefined) return { state: prev, changed: false, effects: [] };
  if (typeof raw === 'object' && 'state' in raw && ('effects' in raw || 'changed' in raw)) {
    const out = raw as Outcome<S, F>, next = out.state ?? prev;
    return { state: next, changed: out.changed ?? next !== prev, effects: Array.isArray(out.effects) ? out.effects : [] };
  }
  return { state: raw as S, changed: raw !== prev, effects: [] };
}

export function defineMachine<S extends Record<string, unknown>, E extends { type: string }, C = void, F = never>(
  { id, stateKey = 'status', states, events, initial, transitions = {}, onAny = {} }: MachineDef<S, E, C, F>,
) {
  if (!id || typeof id !== 'string') throw new Error('defineMachine: id must be a non-empty string');
  if (!Array.isArray(states) || !states.length) throw new Error(`defineMachine(${id}): states must be a non-empty array`);
  if (!Array.isArray(events) || !events.length) throw new Error(`defineMachine(${id}): events must be a non-empty array`);
  if (typeof initial !== 'function') throw new Error(`defineMachine(${id}): initial must be a function`);

  const stateList = freeze([...states]), eventList = freeze([...events]);
  const stateSet = new Set(stateList), eventSet = new Set(eventList);
  const checkTable = (table: Record<string, unknown> | undefined, ctx: string) => {
    for (const [ev, handler] of Object.entries(table ?? {})) {
      if (!eventSet.has(ev)) throw new Error(`defineMachine(${id}): unknown ${ctx === 'wildcard' ? 'wildcard ' : ''}event "${ev}" (${ctx})`);
      if (typeof handler !== 'function') throw new Error(`defineMachine(${id}): handler for ${ctx ? `${ctx}.` : ''}${ev} must be a function`);
    }
  };
  for (const [fromState, table] of Object.entries(transitions)) {
    if (!stateSet.has(fromState)) throw new Error(`defineMachine(${id}): unknown source state "${fromState}"`);
    checkTable(table, fromState);
  }
  checkTable(onAny, 'wildcard');

  const assertValidState = (state: S, context: string) => {
    const tag = state?.[stateKey];
    if (typeof tag !== 'string' || !stateSet.has(tag)) throw new Error(`defineMachine(${id}): ${context} produced illegal ${stateKey} "${String(tag)}"`);
    return state;
  };
  function step(state: S, event: E): MachineResult<S, F> {
    assertValidState(state, 'input');
    const type: E['type'] = event?.type;
    if (!type || !eventSet.has(type)) return { state, changed: false, effects: [] };
    const current = state[stateKey], handler = transitions[current as string]?.[type] ?? onAny[type];
    if (!handler) return { state, changed: false, effects: [] };
    const outcome = normalizeOutcome(state, handler(state, event));
    assertValidState(outcome.state, `transition ${current} + ${type}`);
    return outcome;
  }

  return freeze({
    id, stateKey, states: stateList, events: eventList,
    initial: (ctx: C) => assertValidState(initial(ctx), 'initial()'),
    step, transition: (state: S, event: E) => step(state, event).state,
    can(state: S, eventType: E['type']) {
      const current = state?.[stateKey];
      return typeof current === 'string' && stateSet.has(current) && eventSet.has(eventType) && Boolean(transitions[current]?.[eventType] ?? onAny[eventType]);
    },
    describe() {
      const map: Record<string, readonly string[]> = {};
      for (const st of stateList) map[st] = freeze([...new Set([...Object.keys(onAny), ...Object.keys(transitions[st] ?? {})])]);
      return freeze({ id, stateKey, states: stateList, events: eventList, transitions: freeze(map) });
    },
  });
}
