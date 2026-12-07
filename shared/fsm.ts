import type { MachineDef, MachineResult } from './types.ts';
// Minimal, zero-dependency declarative finite state machine helper shared by
// the browser workspace and the server formalization pipeline.
//
// Every machine declares:
//   id          human-readable name
//   stateKey    discriminant property on every state object (default: 'status')
//   states      list of every legal state name
//   events      list of every legal event type
//   initial     (ctx?) => initial state object
//   transitions { [stateName]: { [eventType]: (state, event) => nextState | { state, effects } | null } }
//   onAny       optional { [eventType]: handler } checked when the current state has no specific handler
//
// Transitions are pure: invalid events or failing guards return { state, changed: false, effects: [] }
// without mutating the input state, and every returned state is checked against `states`.

const freeze = Object.freeze;

type Outcome<S, F> = { state: S; changed?: boolean; effects?: F[] };

function normalizeOutcome<S extends object, F>(prev: S, raw: S | Outcome<S, F> | null | undefined): MachineResult<S, F> {
  if (raw === null || raw === undefined) return { state: prev, changed: false, effects: [] };
  if (typeof raw === 'object' && 'state' in raw && ('effects' in raw || 'changed' in raw)) {
    const outcome = raw as Outcome<S, F>;
    const next = outcome.state ?? prev;
    const effects = Array.isArray(outcome.effects) ? outcome.effects : [];
    const changed = outcome.changed ?? (next !== prev);
    return { state: next, changed, effects };
  }
  return { state: raw as S, changed: raw !== prev, effects: [] };
}

export function defineMachine<S extends Record<string, unknown>, E extends { type: string }, C = void, F = never>(
  { id, stateKey = 'status', states, events, initial, transitions = {}, onAny = {} }: MachineDef<S, E, C, F>
) {
  if (!id || typeof id !== 'string') throw new Error('defineMachine: id must be a non-empty string');
  if (!Array.isArray(states) || !states.length) throw new Error(`defineMachine(${id}): states must be a non-empty array`);
  if (!Array.isArray(events) || !events.length) throw new Error(`defineMachine(${id}): events must be a non-empty array`);
  if (typeof initial !== 'function') throw new Error(`defineMachine(${id}): initial must be a function`);

  const stateList = freeze([...states]);
  const eventList = freeze([...events]);
  const stateSet = new Set(stateList);
  const eventSet = new Set(eventList);

  for (const [fromState, table] of Object.entries(transitions)) {
    if (!stateSet.has(fromState)) throw new Error(`defineMachine(${id}): unknown source state "${fromState}"`);
    for (const [ev, handler] of Object.entries(table ?? {})) {
      if (!eventSet.has(ev)) throw new Error(`defineMachine(${id}): unknown event "${ev}" on state "${fromState}"`);
      if (typeof handler !== 'function') throw new Error(`defineMachine(${id}): handler for ${fromState}.${ev} must be a function`);
    }
  }
  for (const [ev, handler] of Object.entries(onAny)) {
    if (!eventSet.has(ev)) throw new Error(`defineMachine(${id}): unknown wildcard event "${ev}"`);
    if (typeof handler !== 'function') throw new Error(`defineMachine(${id}): wildcard handler for ${ev} must be a function`);
  }

  function assertValidState(state: S, context: string) {
    const tag = state?.[stateKey];
    if (typeof tag !== 'string' || !stateSet.has(tag)) {
      throw new Error(`defineMachine(${id}): ${context} produced illegal ${stateKey} "${String(tag)}"`);
    }
    return state;
  }

  function step(state: S, event: E): MachineResult<S, F> {
    assertValidState(state, 'input');
    const type: E['type'] = event?.type;
    if (!type || !eventSet.has(type)) return { state, changed: false, effects: [] };
    const current = state[stateKey];
    const handler = transitions[current as string]?.[type] ?? onAny[type];
    if (!handler) return { state, changed: false, effects: [] };
    const outcome = normalizeOutcome(state, handler(state, event));
    assertValidState(outcome.state, `transition ${current} + ${type}`);
    return outcome;
  }

  function transition(state: S, event: E) {
    return step(state, event).state;
  }

  function can(state: S, eventType: E['type']) {
    const current = state?.[stateKey];
    if (typeof current !== 'string' || !stateSet.has(current) || !eventSet.has(eventType)) return false;
    return Boolean(transitions[current]?.[eventType] ?? onAny[eventType]);
  }

  function describe() {
    const map: Record<string, readonly string[]> = {};
    for (const st of stateList) {
      const handled = new Set([
        ...Object.keys(onAny),
        ...Object.keys(transitions[st] ?? {}),
      ]);
      map[st] = freeze([...handled]);
    }
    return freeze({ id, stateKey, states: stateList, events: eventList, transitions: freeze(map) });
  }

  return freeze({
    id,
    stateKey,
    states: stateList,
    events: eventList,
    initial: (ctx: C) => assertValidState(initial(ctx), 'initial()'),
    step,
    transition,
    can,
    describe,
  });
}
