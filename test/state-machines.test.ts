import { normalizeIR } from '../shared/ir.ts';
import { runGate } from '../shared/gate.ts';
import { checked, fixture, present } from './helpers.ts';
// Exhaustive unit & integration tests for every explicit state machine in Claude Proof:
//   - shared/fsm.ts (declarative machine core)
//   - public/src/machines.ts (7 frontend machines)
//   - server/lib/formalize-machine.ts (backend CEGIS formalization pipeline machine)
//   - public/src/state.ts (cross-machine invariants & stale async cancellation)

import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('../shared/') && context.parentURL?.includes('/public/src/')) {
      return { url: pathToFileURL(path.join(ROOT, 'shared', specifier.slice('../shared/'.length))).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

import { defineMachine } from '../shared/fsm.ts';
import { formalizeMachine, buildFormalizeOutcome, isBetterGate } from '../server/lib/formalize-machine.ts';
const {
  FRONTEND_MACHINES,
  serverStatusMachine,
  normalizeServerStatus,
  fixMachine,
  backtranslateMachine,
  isBackStale,
  compareMachine,
  isCompareStale,
  composerMachine,
  z3Machine,
  isZ3Current,
  overlayMachine,
  shellMachine,
  canvasMachine,
  effectiveCanvasMode,
  effectiveDockTab,
} = await import('../public/src/machines.ts');
const {
  S, activeResult, loadSpec, resetSpec, setParam, setAssumption, undo, setStep, togglePlay, stopPlaying,
  walk, backToTrace, setMode, setDockTab, openOverlay, closeOverlay, setHandoffTab, setHandoffView,
  toggleBack, askPlain, askClaudeFix, formalize, loadIRJson, runZ3Check, backSig, effectiveInvStatus,
  effectiveVerdict, hasZ3Disagreement, newCheck, editRules, backToSpec, toggleDrawer, closeDrawer, removeCustom, specStatus, allSpecs, applyFix,
} = await import('../public/src/state.ts');
const { STORE_KEY } = await import('../public/src/storage.ts');
import { FORMALIZE_EXAMPLE } from '../server/lib/prompts.ts';
import { getPreset } from '../shared/presets/index.ts';
import { proposeFix } from '../shared/solver.ts';
import { getCase } from '../evals/cases.ts';
import { getStressCase } from '../evals/stress-cases.ts';

const savedFetch = globalThis.fetch;
const savedStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
const builtInCatalog = [...S.catalog];

const deferred = () => Promise.withResolvers<Response>();

function fakeStorage() {
  const data = new Map();
  const store = {
    getItem: (k: string) => (data.get(k) ?? null),
    setItem: (k: string, v: string) => data.set(k, String(v)),
    removeItem: (k: string) => data.delete(k),
  };
  Object.defineProperty(globalThis, 'localStorage', { value: store, configurable: true, writable: true });
}

beforeEach(() => {
  fakeStorage();
  S.catalog = [...builtInCatalog];
  S.custom = [];
  S.specsWritable = false;
  S.live = serverStatusMachine.transition(serverStatusMachine.initial(), {
    type: 'RECEIVED', reachable: true, live: true, model: 'test-model', limits: null,
  });
  S.back = backtranslateMachine.initial();
  closeOverlay();
  loadSpec('payments');
});

after(() => {
  stopPlaying();
  globalThis.fetch = savedFetch;
  if (savedStorage) Object.defineProperty(globalThis, 'localStorage', savedStorage);
  else Reflect.deleteProperty(globalThis, 'localStorage');
});

// --- 1. shared/fsm.ts core -------------------------------------------------------

test('defineMachine validates machine definitions eagerly and enforces legal states', () => {
  assert.throws(() => defineMachine({ id: 'bad', states: ['a'], events: ['E'], initial: () => ({ status: 'a' }), transitions: { ghost: {} } }), /unknown source state/);
  assert.throws(() => defineMachine({ id: 'bad', states: ['a'], events: ['E'], initial: () => ({ status: 'a' }), transitions: { a: { NOPE: () => null } } }), /unknown event/);
  assert.throws(() => defineMachine({ id: 'bad', states: ['a'], events: ['E'], initial: () => ({ status: 'a' }), onAny: { NOPE: () => null } }), /unknown wildcard event/);

  const broken = defineMachine({
    id: 'illegal_out',
    states: ['a'],
    events: ['GO'],
    initial: () => ({ status: 'a' }),
    transitions: { a: { GO: () => ({ status: 'bogus' }) } },
  });
  assert.throws(() => broken.step(broken.initial(), { type: 'GO' }), /illegal status "bogus"/);

  const m = defineMachine<{ status: string; count: number }, { type: string }, void, { type: string }>({
    id: 'toggle',
    states: ['off', 'on'],
    events: ['FLIP', 'RESET'],
    initial: () => ({ status: 'off', count: 0 }),
    transitions: {
      off: { FLIP: (s) => ({ state: { status: 'on', count: s.count + 1 }, effects: [{ type: 'beep' }] }) },
      on: { FLIP: (s) => ({ status: 'off', count: s.count + 1 }) },
    },
    onAny: { RESET: () => ({ status: 'off', count: 0 }) },
  });

  const s0 = m.initial();
  assert.equal(m.can(s0, 'FLIP'), true);
  assert.equal(m.can(s0, 'RESET'), true);
  assert.equal(m.can(s0, 'UNKNOWN'), false);

  const noop = m.step(s0, { type: 'UNKNOWN' });
  assert.equal(noop.changed, false);
  assert.equal(noop.state, s0);
  assert.deepEqual(noop.effects, []);

  const step1 = m.step(s0, { type: 'FLIP' });
  assert.equal(step1.changed, true);
  assert.equal(step1.state.status, 'on');
  assert.equal(step1.state.count, 1);
  assert.deepEqual(step1.effects, [{ type: 'beep' }]);

  const desc = m.describe();
  assert.equal(desc.id, 'toggle');
  assert.deepEqual(desc.states, ['off', 'on']);
  assert.deepEqual(desc.events, ['FLIP', 'RESET']);
  assert.ok(desc.transitions.off.includes('FLIP'));
  assert.ok(desc.transitions.off.includes('RESET'));
});

test('every registered machine exposes a valid self-description manifest', () => {
  for (const machine of [...Object.values(FRONTEND_MACHINES), formalizeMachine]) {
    const desc = machine.describe();
    assert.ok(desc.id && desc.states.length > 0 && desc.events.length > 0, desc.id);
    const init = machine.initial(undefined);
    assert.ok(desc.states.includes(Reflect.get(init, desc.stateKey)), `${desc.id} initial state is legal`);
  }
});

// --- 2. serverStatusMachine -------------------------------------------------------

test('serverStatusMachine makes illegal boolean combinations unrepresentable', () => {
  const s0 = serverStatusMachine.initial();
  assert.equal(s0.status, 'unknown');
  assert.equal(s0.known, false);

  // Even if caller passes live: true while reachable: false, machine enforces offline.
  const offline = serverStatusMachine.transition(s0, { type: 'RECEIVED', reachable: false, live: true, model: 'm' });
  assert.equal(offline.status, 'offline');
  assert.equal(offline.reachable, false);
  assert.equal(offline.live, false);
  assert.equal(offline.model, null);

  const local = serverStatusMachine.transition(offline, { type: 'RECEIVED', reachable: true, live: false, model: 'm' });
  assert.equal(local.status, 'local');
  assert.equal(local.known, true);
  assert.equal(local.reachable, true);
  assert.equal(local.live, false);

  const live = serverStatusMachine.transition(local, { type: 'RECEIVED', reachable: true, live: true, model: 'claude', limits: { specChars: 6000 } });
  assert.equal(live.status, 'live');
  assert.equal(live.live, true);
  assert.equal(live.model, 'claude');

  // normalizeServerStatus upgrades legacy plain objects cleanly
  assert.equal(normalizeServerStatus({ known: true, reachable: true, live: true, model: 'x' }).status, 'live');
  assert.equal(normalizeServerStatus({ known: false }).status, 'unknown');
});

// --- 3. fixMachine ----------------------------------------------------------------

test('fixMachine guards already-proven specs, rejects stale completions, and invalidates cleanly', () => {
  const repair = { source: 'search', label: 'Fix', english: 'Fix', edits: [], changes: [], newDeadActions: [] };
  const counts = checked(getPreset('payments')).counts;
  const s0 = fixMachine.initial();
  assert.equal(s0.status, 'idle');

  // Guard: alreadyProven blocks both local search and Claude fix.
  assert.equal(fixMachine.step(s0, { type: 'START_SEARCH', reqId: 1, sig: 'A', alreadyProven: true }).changed, false);
  assert.equal(fixMachine.step(s0, { type: 'START_CLAUDE', reqId: 1, sig: 'A', alreadyProven: true }).changed, false);

  // Invalid events in idle are no-ops.
  assert.equal(fixMachine.step(s0, { type: 'RESOLVE_FOUND', reqId: 1, currentSig: 'A', fix: repair }).changed, false);
  assert.equal(fixMachine.step(s0, { type: 'INVALIDATE' }).changed, false);

  // Start local search -> searching
  const s1 = fixMachine.step(s0, { type: 'START_SEARCH', reqId: 1, sig: 'A' });
  assert.equal(s1.state.status, 'searching');
  assert.deepEqual(s1.effects, [{ type: 'abortFix' }]);

  // Stale reqId or changed sig is rejected cleanly.
  assert.equal(fixMachine.step(s1.state, { type: 'RESOLVE_FOUND', reqId: 99, currentSig: 'A', fix: { ...repair, label: 'x' } }).changed, false);
  assert.equal(fixMachine.step(s1.state, { type: 'RESOLVE_FOUND', reqId: 1, currentSig: 'B', fix: { ...repair, label: 'x' } }).changed, false);

  // Matching reqId + sig resolves to found.
  const s2 = fixMachine.step(s1.state, { type: 'RESOLVE_FOUND', reqId: 1, currentSig: 'A', fix: repair, alternatives: [], tried: 12, ms: 4 });
  assert.equal(s2.state.status, 'found');
  assert.equal(s2.state.via, 'search');

  // Supersede with Claude fix request -> asking
  const s3 = fixMachine.step(s2.state, { type: 'START_CLAUDE', reqId: 2, sig: 'A' });
  assert.equal(s3.state.status, 'asking');
  assert.deepEqual(s3.effects, [{ type: 'abortFix' }]);

  // Fail with matching token -> error
  const s4 = fixMachine.step(s3.state, { type: 'FAIL', reqId: 2, currentSig: 'A', message: 'timeout' });
  assert.equal(s4.state.status, 'error');
  assert.equal(s4.state.message, 'timeout');

  // Apply -> applied, then INVALIDATE -> idle
  const s5 = fixMachine.step(s4.state, { type: 'APPLY', fix: { ...repair, label: 'F' }, before: counts, after: counts, verdict: 'proven' });
  assert.equal(s5.state.status, 'applied');
  const s6 = fixMachine.step(s5.state, { type: 'INVALIDATE' });
  assert.equal(s6.state.status, 'idle');
  assert.deepEqual(s6.effects, [{ type: 'abortFix' }]);
});

// --- 4. backtranslateMachine ------------------------------------------------------

test('backtranslateMachine prevents stuck loading on toggle-off and mid-flight spec edits, and preserves fresh cache', () => {
  let st = backtranslateMachine.initial();

  // Toggle ON while live -> requests fetchBack
  let out = backtranslateMachine.step(st, { type: 'TOGGLE', currentSig: 'sig1', live: true });
  st = out.state;
  assert.equal(st.on, true);
  assert.deepEqual(out.effects, [{ type: 'fetchBack' }]);

  // Start fetch -> loading
  st = backtranslateMachine.transition(st, { type: 'FETCH_START', reqId: 1, sig: 'sig1', live: true });
  assert.equal(st.status, 'loading');

  // Toggle OFF mid-flight -> aborts and resets status to idle (NEVER stuck in loading!)
  out = backtranslateMachine.step(st, { type: 'TOGGLE', currentSig: 'sig1', live: true });
  st = out.state;
  assert.equal(st.on, false);
  assert.equal(st.status, 'idle');
  assert.deepEqual(out.effects, [{ type: 'abortBack' }]);

  // Stale FETCH_SUCCESS after toggle-off is ignored.
  assert.equal(backtranslateMachine.step(st, { type: 'FETCH_SUCCESS', reqId: 1, sig: 'sig1', currentSig: 'sig1', items: [] }).changed, false);

  // Toggle ON, start fetch, then edit spec mid-flight -> aborts stale fetch and re-fetches!
  st = backtranslateMachine.transition(st, { type: 'TOGGLE', currentSig: 'sig1', live: true });
  st = backtranslateMachine.transition(st, { type: 'FETCH_START', reqId: 2, sig: 'sig1', live: true });
  out = backtranslateMachine.step(st, { type: 'SPEC_CHANGED', currentSig: 'sig2', live: true });
  st = out.state;
  assert.equal(st.status, 'idle');
  assert.deepEqual(out.effects, [{ type: 'abortBack' }, { type: 'fetchBack' }]);

  // Fetch completes cleanly for sig2 -> ready
  st = backtranslateMachine.transition(st, { type: 'FETCH_START', reqId: 3, sig: 'sig2', live: true });
  st = backtranslateMachine.transition(st, { type: 'FETCH_SUCCESS', reqId: 3, sig: 'sig2', currentSig: 'sig2', items: [{ id: 'a', kind: 'action', formal: '', english: '', clauseId: 'c1' }], missing: [], model: 'm' });
  assert.equal(st.status, 'ready');
  assert.equal(isBackStale(st, 'sig2'), false);

  // Toggle OFF then ON on same sig2 -> cache hit, no re-fetch!
  out = backtranslateMachine.step(st, { type: 'TOGGLE', currentSig: 'sig2', live: true });
  st = out.state;
  assert.equal(st.on, false);
  assert.equal(st.status, 'ready');
  out = backtranslateMachine.step(st, { type: 'TOGGLE', currentSig: 'sig2', live: true });
  st = out.state;
  assert.equal(st.on, true);
  assert.deepEqual(out.effects, []);

  // Spec edit while ready keeps items and marks stale (not cleared!)
  out = backtranslateMachine.step(st, { type: 'SPEC_CHANGED', currentSig: 'sig3', live: true });
  assert.equal(out.changed, false);
  assert.equal(isBackStale(st, 'sig3'), true);

  // Recovery from `off` when server status transitions to live: true
  st = backtranslateMachine.transition(backtranslateMachine.initial(), { type: 'TOGGLE', currentSig: 'sig3', live: false });
  assert.equal(st.on, true);
  assert.equal(st.status, 'off');
  out = backtranslateMachine.step(st, { type: 'LIVE_CHANGED', live: true, currentSig: 'sig3' });
  assert.equal(out.state.status, 'idle');
  assert.deepEqual(out.effects, [{ type: 'fetchBack' }]);
});

// --- 5. compareMachine ------------------------------------------------------------

test('compareMachine aborts mid-flight loading on spec mutation while keeping ready replies as stale', () => {
  let st = compareMachine.initial();
  let out = compareMachine.step(st, { type: 'ASK_START', reqId: 1, sig: 'sig1' });
  st = out.state;
  assert.equal(st.status, 'loading');
  assert.deepEqual(out.effects, [{ type: 'abortPlain' }]);

  // Spec edit mid-loading resets to idle with abortPlain (never stuck loading!)
  out = compareMachine.step(st, { type: 'SPEC_CHANGED', currentSig: 'sig2' });
  st = out.state;
  assert.equal(st.status, 'idle');
  assert.deepEqual(out.effects, [{ type: 'abortPlain' }]);

  // Start again and resolve -> ready
  st = compareMachine.transition(st, { type: 'ASK_START', reqId: 2, sig: 'sig2' });
  // Wrong token ignored
  assert.equal(compareMachine.step(st, { type: 'ASK_SUCCESS', reqId: 1, sig: 'sig2', currentSig: 'sig2', text: 'old', prompt: 'p', meta: { model: 'm', ms: 1 } }).changed, false);
  st = compareMachine.transition(st, { type: 'ASK_SUCCESS', reqId: 2, sig: 'sig2', currentSig: 'sig2', text: 'fresh', prompt: 'p', meta: { model: 'm', ms: 1 } });
  assert.equal(st.status, 'ready');
  assert.equal(isCompareStale(st, 'sig2'), false);

  // Spec edit while ready preserves reply so UI shows stale banner
  out = compareMachine.step(st, { type: 'SPEC_CHANGED', currentSig: 'sig3' });
  assert.equal(out.changed, false);
  assert.equal(isCompareStale(st, 'sig3'), true);

  // LOAD_SPEC resets cleanly
  out = compareMachine.step(st, { type: 'LOAD_SPEC' });
  assert.equal(out.state.status, 'idle');
  assert.deepEqual(out.effects, [{ type: 'abortPlain' }]);
});

// --- 6. composerMachine -----------------------------------------------------------

test('composerMachine keeps busy true across formalizing -> saving and guards edits while busy', () => {
  let st = composerMachine.initial();
  assert.equal(st.phase, 'idle');
  assert.equal(st.busy, false);

  st = composerMachine.transition(st, { type: 'SET_TEXT', text: 'A rule.' });
  assert.equal(st.text, 'A rule.');

  // Start formalize -> formalizing (busy: true)
  let out = composerMachine.step(st, { type: 'START_FORMALIZE', reqId: 1, startedAt: 1000 });
  st = out.state;
  assert.equal(st.phase, 'formalizing');
  assert.equal(st.busy, true);

  // Mode switch, upload, and JSON load are rejected while busy
  assert.equal(composerMachine.step(st, { type: 'SET_MODE', mode: 'json' }).changed, false);
  assert.equal(composerMachine.step(st, { type: 'UPLOAD_OK', text: 'hijack' }).changed, false);
  assert.equal(composerMachine.step(st, { type: 'LOAD_JSON_OK' }).changed, false);

  // Transition to saving keeps busy: true continuously (no flicker)
  st = composerMachine.transition(st, { type: 'ENTER_SAVING', reqId: 1 });
  assert.equal(st.phase, 'saving');
  assert.equal(st.busy, true);

  // Wrong reqId cannot complete or fail saving
  assert.equal(composerMachine.step(st, { type: 'COMPLETE_FORMALIZE', reqId: 99 }).changed, false);
  assert.equal(composerMachine.step(st, { type: 'FAIL_FORMALIZE', reqId: 99, error: 'stale' }).changed, false);

  // Matching reqId completes -> idle and clears text
  st = composerMachine.transition(st, { type: 'COMPLETE_FORMALIZE', reqId: 1 });
  assert.equal(st.phase, 'idle');
  assert.equal(st.busy, false);
  assert.equal(st.text, '');

  // Failed upload preserves existing draft text
  st = composerMachine.transition(st, { type: 'SET_TEXT', text: 'Keep me' });
  st = composerMachine.transition(st, { type: 'UPLOAD_ERROR', error: 'Binary file' });
  assert.equal(st.phase, 'error');
  assert.equal(st.text, 'Keep me');
  assert.equal(st.error, 'Binary file');
});

// --- 7. overlayMachine ------------------------------------------------------------

test('overlayMachine opens only handoff or compare (the composer is a page, not an overlay) and manages handoff view/tabs', () => {
  let st = overlayMachine.initial();
  assert.equal(st.kind, 'closed');
  assert.equal(overlayMachine.step(st, { type: 'CLOSE' }).changed, false);
  assert.equal(overlayMachine.step(st, { type: 'OPEN', name: 'bogus' }).changed, false);
  assert.equal(overlayMachine.step(st, { type: 'OPEN', name: 'composer' }).changed, false, 'there is no composer overlay any more');
  assert.equal(overlayMachine.step(st, { type: 'OPEN', name: 'closed' }).changed, false);

  let out = overlayMachine.step(st, { type: 'OPEN', name: 'compare' });
  st = out.state;
  assert.equal(st.kind, 'compare');
  assert.deepEqual(out.effects, []);

  out = overlayMachine.step(st, { type: 'OPEN', name: 'handoff' });
  st = out.state;
  assert.equal(st.kind, 'handoff');

  // Handoff tab & view switching
  st = overlayMachine.transition(st, { type: 'SET_HANDOFF_TAB', tab: 'model_z3.py' });
  assert.equal(st.handoffTab, 'model_z3.py');
  assert.equal(overlayMachine.step(st, { type: 'SET_HANDOFF_TAB', tab: 'model_z3.py' }).changed, false);

  st = overlayMachine.transition(st, { type: 'SET_HANDOFF_VIEW', view: 'markdown' });
  assert.equal(st.handoffView, 'markdown');
  assert.equal(overlayMachine.step(st, { type: 'SET_HANDOFF_VIEW', view: 'html' }).changed, false);

  out = overlayMachine.step(st, { type: 'CLOSE' });
  assert.equal(out.state.kind, 'closed');
  assert.equal(out.state.handoffTab, 'model_z3.py', 'closing keeps the chosen file tab');
});

test('shellMachine lands on + New check, cancels busy formalization when a spec opens, and owns the drawer', () => {
  let st = shellMachine.initial();
  assert.deepEqual(st, { view: 'compose', drawer: false, editing: null }, 'boot lands on + New check');
  assert.equal(shellMachine.step(st, { type: 'NEW_CHECK' }).changed, false);
  assert.equal(shellMachine.step(st, { type: 'CLOSE_DRAWER' }).changed, false);

  // Opening a spec from the composer cancels any in-flight formalization.
  let out = shellMachine.step(st, { type: 'OPEN_SPEC' });
  st = out.state;
  assert.equal(st.view, 'spec');
  assert.deepEqual(out.effects, [{ type: 'cancelFormalizeIfBusy' }]);
  assert.equal(shellMachine.step(st, { type: 'OPEN_SPEC' }).changed, false);

  // The drawer toggles, and picking a spec or + New check closes it.
  st = shellMachine.transition(st, { type: 'TOGGLE_DRAWER' });
  assert.equal(st.drawer, true);
  out = shellMachine.step(st, { type: 'OPEN_SPEC' });
  assert.equal(out.state.drawer, false);
  assert.deepEqual(out.effects, [], 'switching between specs has nothing to cancel');
  st = shellMachine.transition(st, { type: 'TOGGLE_DRAWER' });
  assert.equal(st.drawer, false);
  st = shellMachine.transition(st, { type: 'TOGGLE_DRAWER' });
  out = shellMachine.step(st, { type: 'NEW_CHECK' });
  st = out.state;
  assert.deepEqual(st, { view: 'compose', drawer: false, editing: null });
  assert.deepEqual(out.effects, [{ type: 'clearComposerError' }]);

  // Edit rules remembers which spec to go back to; a plain + New check forgets it.
  st = shellMachine.transition(shellMachine.transition(st, { type: 'OPEN_SPEC' }), { type: 'NEW_CHECK', editing: 'payments' });
  assert.deepEqual(st, { view: 'compose', drawer: false, editing: 'payments' });
  assert.equal(shellMachine.transition(st, { type: 'NEW_CHECK' }).editing, null);
  assert.equal(shellMachine.transition(st, { type: 'OPEN_SPEC' }).editing, null);
});

// --- 8. canvasMachine -------------------------------------------------------------

test('canvasMachine handles playback, manual step pausing, mode diagram guard, and dockTab transitions', () => {
  let st = canvasMachine.initial();
  st = canvasMachine.transition(st, { type: 'LOAD_SPEC', hasDiagram: false });
  assert.equal(st.mode, 'trace');
  assert.equal(st.dockTab, 'diff');

  // Cannot enter 'map' mode when spec has no diagram
  assert.equal(canvasMachine.step(st, { type: 'SET_MODE', mode: 'map', hasDiagram: false }).changed, false);
  assert.equal(effectiveCanvasMode('map', false), 'trace');

  // With diagram, 'map' is allowed
  st = canvasMachine.transition(st, { type: 'SET_MODE', mode: 'map', hasDiagram: true });
  assert.equal(st.mode, 'map');

  // Playback: start from end wraps to 0, ticks advance and auto-stop at maxStep
  st = canvasMachine.transition(st, { type: 'SET_STEP', step: 2, maxStep: 2 });
  let out = canvasMachine.step(st, { type: 'PLAY_START', maxStep: 2 });
  st = out.state;
  assert.equal(st.playing, true);
  assert.equal(st.step, 0);
  assert.deepEqual(out.effects, [{ type: 'startPlayTimer' }]);

  out = canvasMachine.step(st, { type: 'PLAY_TICK', maxStep: 2 });
  st = out.state;
  assert.equal(st.step, 1);
  assert.equal(st.playing, true);

  // Manual SET_STEP during playback pauses playback!
  out = canvasMachine.step(st, { type: 'SET_STEP', step: 0, maxStep: 2 });
  st = out.state;
  assert.equal(st.step, 0);
  assert.equal(st.playing, false);
  assert.deepEqual(out.effects, [{ type: 'stopPlayTimer' }]);

  // Auto-stop when PLAY_TICK reaches maxStep
  st = canvasMachine.transition(st, { type: 'PLAY_START', maxStep: 1 });
  out = canvasMachine.step(st, { type: 'PLAY_TICK', maxStep: 1 });
  assert.equal(out.state.step, 1);
  assert.equal(out.state.playing, false);
  assert.deepEqual(out.effects, [{ type: 'stopPlayTimer' }]);

  // Dock tab switches cleanly and resets on LOAD_SPEC
  st = canvasMachine.transition(st, { type: 'SET_DOCK_TAB', tab: 'walk' });
  assert.equal(st.dockTab, 'walk');
  assert.equal(canvasMachine.step(st, { type: 'SET_DOCK_TAB', tab: 'invalid' }).changed, false);
  st = canvasMachine.transition(st, { type: 'LOAD_SPEC', hasDiagram: true });
  assert.equal(st.dockTab, 'diff');
  assert.equal(st.mode, 'map');

  // With no walk yet the empty State diff yields to Walk manually; the first walk or an explicit tab choice pins it.
  assert.equal(effectiveDockTab(st), 'walk');
  assert.equal(effectiveDockTab(canvasMachine.transition(st, { type: 'SET_DOCK_TAB', tab: 'diff' })), 'diff');
  assert.equal(effectiveDockTab(canvasMachine.transition(st, { type: 'WALK', actionId: 'x' })), 'walk', 'a walk keeps the tab it started from');
});

// --- 9. Backend formalizeMachine --------------------------------------------------

test('formalizeMachine drives clean pass 0, repair degradation keeping best, budget skips, and audit failure degradation', () => {
  const ir = getPreset('payments');
  const gate = runGate(ir);
  const specTeeth = { checked: 0, truncated: false, withTeeth: [], survivedMutations: [], inconclusive: [], ms: 0 };
  const mkGate = (ok: boolean, clean: boolean, blocking: number, total = blocking) => ({
    ...gate, ok,
    clean,
    diagnostics: [
      ...Array.from({ length: blocking }, (_, i) => ({ code: `b${i}`, path: '', message: 'block', blocking: true })),
      ...Array.from({ length: total - blocking }, (_, i) => ({ code: `w${i}`, path: '', message: 'warn', blocking: false })),
    ],
    result: ok ? gate.result : null,
  });

  // isBetterGate prefers fewer blocking, then fewer total
  assert.equal(isBetterGate(mkGate(true, false, 0, 1), mkGate(false, false, 1, 1)), true);
  assert.equal(isBetterGate(mkGate(true, true, 0, 0), mkGate(true, false, 0, 1)), true);

  // Path 1: clean pass 0 -> abstain -> spec_teeth -> succeeded
  let st = formalizeMachine.initial({ maxRepairs: 2, checkFaithfulness: false });
  assert.equal(st.phase, 'formalize');
  st = formalizeMachine.transition(st, {
    type: 'PASS_RESULT',
    wire: { id: 'w' },
    ir: normalizeIR(ir),
    gate: mkGate(true, true, 0, 0),
    reply: { model: 'm', usage: { input: 10, output: 5 }, ms: 2 },
  });
  assert.equal(st.phase, 'abstain');
  assert.equal(present(st.best).pass, 0);

  st = formalizeMachine.transition(st, {
    type: 'ABSTAIN_RESULT',
    ir: fixture(present(st.best).ir),
    finalGate: present(st.best).gate,
    added: [],
    omitted: [],
    canProbe: false,
  });
  assert.equal(st.phase, 'spec_teeth');
  st = formalizeMachine.transition(st, {
    type: 'TEETH_RESULT',
    specTeeth: { checked: 1, truncated: false, withTeeth: ['i1'], survivedMutations: [], inconclusive: [], ms: 1 },
    diagnostics: [],
    ir: { ...present(st.ir), id: 'custom_x' },
  });
  assert.equal(st.phase, 'succeeded');
  const okOut = buildFormalizeOutcome(st, 10);
  assert.equal(okOut.ok, true);
  assert.equal(okOut.passes, 1);

  // Path 2: pass 0 warned (ok), pass 1 skipped due to budget -> keeps best, enters probe -> audit fails -> degrades to spec_teeth -> succeeded
  let s2 = formalizeMachine.initial({ maxRepairs: 2, checkFaithfulness: true });
  s2 = formalizeMachine.transition(s2, {
    type: 'PASS_RESULT',
    wire: { id: 'w0' },
    ir: normalizeIR(ir),
    gate: mkGate(true, false, 0, 1),
    reply: { model: 'm', usage: { input: 10, output: 10 }, ms: 3 },
  });
  assert.equal(s2.phase, 'repair');
  assert.equal(s2.pass, 1);
  s2 = formalizeMachine.transition(s2, { type: 'PASS_SKIPPED', reason: 'time budget used up' });
  assert.equal(s2.phase, 'abstain');
  s2 = formalizeMachine.transition(s2, {
    type: 'ABSTAIN_RESULT', ir: fixture(present(s2.best).ir), finalGate: present(s2.best).gate, added: [], omitted: [], canProbe: true,
  });
  assert.equal(s2.phase, 'faithfulness_probe');
  s2 = formalizeMachine.transition(s2, {
    type: 'PROBE_RESULT',
    candidates: [{ candidateId: 'g1', kind: 'guard_drop', actionId: 'pay', actionIds: ['pay'], actionLabel: 'Pay', actionClauseId: 'c1', guardExpr: 'ok', multiSite: false, selfLifecycle: false, shortestWitness: 1, flippedInvariants: [], droppedConjunct: 'ok' }],
    guardCandidates: 1,
    foldCandidates: 0,
    beyondAudit: [],
    probeTruncated: false,
  });
  assert.equal(s2.phase, 'faithfulness_audit');
  s2 = formalizeMachine.transition(s2, { type: 'AUDIT_FAILED', reason: 'timeout', logReason: 'timeout' });
  assert.equal(s2.phase, 'spec_teeth');
  assert.equal(s2.faithfulnessProbe.ran, false);
  assert.equal(s2.faithfulnessProbe.unresolvedCount, 1);
  assert.equal(s2.faithfulnessProbe.unresolved[0].reason, 'audit_failed');

  // Path 3: pass 0 invalid + pass 1 skipped -> failed terminal state; further events are no-ops
  let s3 = formalizeMachine.initial({ maxRepairs: 1, checkFaithfulness: false });
  s3 = formalizeMachine.transition(s3, {
    type: 'PASS_RESULT', wire: {}, ir: normalizeIR({}), gate: mkGate(false, false, 2, 2), reply: { model: 'm' },
  });
  assert.equal(s3.phase, 'repair');
  s3 = formalizeMachine.transition(s3, { type: 'PASS_SKIPPED', reason: 'time budget used up' });
  assert.equal(s3.phase, 'failed');
  assert.equal(formalizeMachine.step(s3, { type: 'TEETH_RESULT', specTeeth, diagnostics: [], ir }).changed, false);
  const failOut = buildFormalizeOutcome(s3, 5);
  assert.equal(failOut.ok, false);
  assert.equal(failOut.error, 'formalization_failed');

  // Path 4: checkRoundTrip=true routes faithfulness_audit -> round_trip -> spec_teeth -> succeeded
  let s4 = formalizeMachine.initial({ maxRepairs: 1, checkFaithfulness: true, checkRoundTrip: true });
  s4 = formalizeMachine.transition(s4, {
    type: 'PASS_RESULT', wire: { id: 'w0' }, ir: normalizeIR(ir), gate: mkGate(true, true, 0, 0), reply: { model: 'm0', usage: { input: 5, output: 5 }, ms: 1 },
  });
  assert.equal(s4.phase, 'abstain');
  s4 = formalizeMachine.transition(s4, {
    type: 'ABSTAIN_RESULT', ir: fixture(present(s4.best).ir), finalGate: present(s4.best).gate, added: [], omitted: [], canProbe: true,
  });
  assert.equal(s4.phase, 'faithfulness_probe');
  s4 = formalizeMachine.transition(s4, {
    type: 'PROBE_RESULT', candidates: [], guardCandidates: 0, foldCandidates: 0, beyondAudit: [], probeTruncated: false,
  });
  assert.equal(s4.phase, 'round_trip', 'round_trip must run after faithfulness_probe/audit');
  const adoptedIr = fixture(present(s4.ir));
  const adoptedGate = mkGate(true, true, 0, 0);
  s4 = formalizeMachine.transition(s4, {
    type: 'ROUNDTRIP_RESULT',
    roundTripCheck: { ran: true, discrepanciesFound: 1, repaired: true, unresolved: [] },
    extraUsage: { input: 20, output: 10 },
    extraCalls: 3,
    adopted: { ir: adoptedIr, gate: adoptedGate, added: [], omitted: [], reply: { model: 'm-rt', ms: 4 } },
  });
  assert.equal(s4.phase, 'spec_teeth');
  assert.equal(s4.model, 'm-rt');
  assert.equal(s4.repairLog.at(-1)?.kind, 'roundtrip_repair');
  s4 = formalizeMachine.transition(s4, { type: 'TEETH_RESULT', specTeeth, diagnostics: [], ir: adoptedIr });
  assert.equal(s4.phase, 'succeeded');
  const rtOut = buildFormalizeOutcome(s4, 15);
  assert.equal(rtOut.ok, true);
  assert.equal(rtOut.acceptedPass, 1);
  assert.equal(rtOut.totalCalls, 4);
});

// --- 10. Cross-machine integration invariants in state.ts -------------------------

test('mutating a spec mid-flight aborts in-flight compare & backtranslate instead of leaving them stuck loading', async () => {
  const pending: { url?: RequestInfo | URL; signal: AbortSignal; d: ReturnType<typeof deferred> }[] = [];
  globalThis.fetch = (url, init) => {
    const d = deferred();
    pending.push({ url, signal: present(init?.signal), d });
    init?.signal?.addEventListener('abort', () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      d.reject(err);
    });
    return d.promise;
  };

  // Start compare + back-translate on payments
  const pPlain = askPlain();
  toggleBack();
  assert.equal(S.compare.status, 'loading');
  assert.equal(S.back.status, 'loading');
  assert.equal(pending.length, 2);

  // Edit a parameter while BOTH requests are still in flight
  setParam('price', 110);

  // Both previous requests must be aborted; compare resets to idle, back re-fetches for the new config
  assert.equal(pending[0].signal.aborted, true, 'compare aborted on spec mutation');
  assert.equal(pending[1].signal.aborted, true, 'stale backtranslate aborted on spec mutation');
  assert.equal(S.compare.status, 'idle', 'compare never stays stuck loading');
  assert.equal(pending.length, 3, 'active backtranslate automatically re-fetched for mutated spec');
  assert.equal(S.back.status, 'loading');

  // Toggle backtranslate OFF mid-flight -> cleanly aborts and resets to idle
  toggleBack();
  assert.equal(pending[2].signal.aborted, true);
  assert.equal(S.back.on, false);
  assert.equal(S.back.status, 'idle', 'toggling off mid-flight never leaves status=loading');

  await pPlain;
});

test('opening a spec from the busy composer cancels formalization and prevents loadIRJson while busy', async () => {
  const pending: { url?: RequestInfo | URL; signal: AbortSignal; d: ReturnType<typeof deferred> }[] = [];
  globalThis.fetch = (_url, init) => {
    const d = deferred();
    pending.push({ signal: present(init?.signal), d });
    init?.signal?.addEventListener('abort', () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      d.reject(err);
    });
    return d.promise;
  };

  newCheck();
  assert.equal(S.shell, 'compose');
  openOverlay('handoff');
  assert.equal(S.overlay, null, 'no overlay opens over + New check');
  const p = formalize(FORMALIZE_EXAMPLE.spec);
  assert.equal(S.composer.busy, true);
  assert.equal(S.composer.phase, 'formalizing');

  // Attempting loadIRJson while formalizing is safely ignored
  const beforeSpec = S.specId;
  loadIRJson(JSON.stringify(getPreset('iam')));
  assert.equal(S.specId, beforeSpec);
  assert.equal(S.composer.busy, true);

  // + New check again keeps the run going; opening a spec cancels it cleanly
  newCheck();
  assert.equal(S.composer.busy, true);
  loadSpec('iam');
  assert.equal(S.shell, 'spec');
  assert.equal(S.specId, 'iam');
  assert.equal(S.composer.busy, false);
  assert.equal(S.composer.phase, 'idle');
  assert.equal(pending[0].signal.aborted, true);

  await p;
});

test('manual setStep pauses active playback, and askClaudeFix is guarded when spec is already proven', async () => {
  loadSpec('payments');
  assert.ok(present(S.run).steps.length >= 2);
  togglePlay();
  assert.equal(S.playing, true);
  setStep(0);
  assert.equal(S.playing, false, 'manual scrub pauses playback');

  // Dock tab + handoff controls route cleanly through state
  setDockTab('walk');
  assert.equal(S.dockTab, 'walk');
  setHandoffTab('model_z3.py');
  setHandoffView('markdown');
  assert.equal(S.handoffTab, 'model_z3.py');
  assert.equal(S.handoffView, 'markdown');

  // Walk + backToTrace roundtrip
  const firstAction = present(S.ir).actions[0].id;
  walk(firstAction);
  assert.equal(S.view.source, 'walk');
  backToTrace();
  assert.notEqual(S.view.source, 'walk');

  // Make payments proven -> askClaudeFix must no-op without calling fetch
  setParam('dedupe_webhooks', true);
  setAssumption('promo_clawback', 'yes');
  assert.equal(activeResult().verdict, 'proven');
  let called = false;
  globalThis.fetch = () => { called = true; throw new Error('should not fetch'); };
  await askClaudeFix();
  assert.equal(called, false);
  assert.equal(S.fix, null);

  // Undo restores previous state and clears receipt
  undo();
  assert.equal(S.receipt, null);
  setMode('all');
  assert.equal(S.mode, 'all');
});

// --- 9. z3Machine stale-hash rejection & composerMachine live phase progress ----

test('z3Machine drops stale responses whose irHash or reqId does not match the active spec', () => {
  const receipt = {
    cached: false, agrees: true, strategies: ['kinduction'], inductive: { inv1: 2 },
    reconciled: 'proven',
    invariants: [{ id: 'inv1', name: 'Inv 1', jsStatus: 'bounded', z3Status: 'proven', reconciled: 'proven', basis: 'inductive', inductiveK: 2, agrees: true }],
    ms: 42,
  };
  let st = z3Machine.initial();
  assert.equal(st.status, 'idle');

  // INVALIDATE while idle still emits abortZ3 so any pending debounce timer is canceled
  const idleInv = z3Machine.step(st, { type: 'INVALIDATE', currentHash: 'hash-B' });
  assert.equal(idleInv.changed, false);
  assert.deepEqual(idleInv.effects, [{ type: 'abortZ3' }]);

  const started = z3Machine.step(st, { type: 'START', reqId: 1, irHash: 'hash-A', trigger: 'auto' });
  assert.equal(started.changed, true);
  assert.equal(started.state.status, 'checking');
  assert.deepEqual(started.effects, [{ type: 'abortZ3' }]);
  st = started.state;

  // Stale currentHash (user edited spec while Z3 was running) -> dropped cleanly!
  const staleHash = z3Machine.step(st, { type: 'RESOLVE', reqId: 1, irHash: 'hash-A', currentHash: 'hash-B', receipt });
  assert.equal(staleHash.changed, false);
  assert.equal(staleHash.state.status, 'checking');
  assert.equal(staleHash.state.receipt, null);

  // Stale reqId -> dropped cleanly!
  const staleReq = z3Machine.step(st, { type: 'RESOLVE', reqId: 99, irHash: 'hash-A', currentHash: 'hash-A', receipt });
  assert.equal(staleReq.changed, false);

  // Stale FAIL with wrong hash -> dropped cleanly!
  const staleFail = z3Machine.step(st, { type: 'FAIL', reqId: 1, irHash: 'hash-A', currentHash: 'hash-B', error: 'timeout' });
  assert.equal(staleFail.changed, false);

  // Matching reqId + irHash + currentHash -> resolves cleanly!
  const ok = z3Machine.step(st, { type: 'RESOLVE', reqId: 1, irHash: 'hash-A', currentHash: 'hash-A', receipt });
  assert.equal(ok.changed, true);
  assert.equal(ok.state.status, 'ready');
  assert.equal(isZ3Current(ok.state, 'hash-A'), true);
  assert.equal(isZ3Current(ok.state, 'hash-B'), false);

  // INVALIDATE with a new hash clears receipt and aborts any in-flight request
  const inv = z3Machine.step(ok.state, { type: 'INVALIDATE', currentHash: 'hash-B' });
  assert.equal(inv.changed, true);
  assert.equal(inv.state.status, 'idle');
  assert.equal(inv.state.receipt, null);
  assert.deepEqual(inv.effects, [{ type: 'abortZ3' }]);
});

test('composerMachine tracks live formalization phase progress and clears it on completion or cancel', () => {
  let st = composerMachine.initial();
  assert.deepEqual(st.phases, []);

  // FORMALIZE_PROGRESS outside formalizing is ignored
  assert.equal(composerMachine.step(st, { type: 'FORMALIZE_PROGRESS', reqId: 1, phase: 'formalize', pass: 0, blocking: 0, ms: 0 }).changed, false);

  st = composerMachine.transition(st, { type: 'START_FORMALIZE', reqId: 3, startedAt: 100 });
  assert.equal(st.phase, 'formalizing');
  assert.deepEqual(st.phases, []);

  // Wrong reqId ignored
  assert.equal(composerMachine.step(st, { type: 'FORMALIZE_PROGRESS', reqId: 2, phase: 'formalize', pass: 0, blocking: 0, ms: 5 }).changed, false);

  // Matching reqId appends distinct phases and updates identical (phase, pass)
  st = composerMachine.transition(st, { type: 'FORMALIZE_PROGRESS', reqId: 3, phase: 'formalize', pass: 0, blocking: 0, ms: 5 });
  st = composerMachine.transition(st, { type: 'FORMALIZE_PROGRESS', reqId: 3, phase: 'repair', pass: 1, blocking: 2, ms: 120, detail: '2 blocking issues' });
  st = composerMachine.transition(st, { type: 'FORMALIZE_PROGRESS', reqId: 3, phase: 'abstain', pass: 1, blocking: 0, ms: 200 });
  assert.deepEqual(st.phases.map((p) => p.phase), ['formalize', 'repair', 'abstain']);
  assert.equal(st.phases[1].detail, '2 blocking issues');

  // COMPLETE_FORMALIZE resets phases
  const done = composerMachine.transition(st, { type: 'COMPLETE_FORMALIZE', reqId: 3 });
  assert.equal(done.phase, 'idle');
  assert.deepEqual(done.phases, []);
});

test('SSE formalize() unlocks spec on ir_ready and attaches late diagram without resetting user edits', async () => {
  const ir = normalizeIR(FORMALIZE_EXAMPLE.ir);
  const diagram = {
    entities: [
      { id: 'card', label: 'Gift card', vars: ['balance'] },
      { id: 'merchant', label: 'Merchant', vars: ['purchases', 'refunds'] },
    ],
    edges: [
      { action: 'purchase', from: 'card', to: 'merchant', label: 'spend' },
      { action: 'refund', from: 'merchant', to: 'card', label: 'refund' },
    ],
  };
  const gateRelease = Promise.withResolvers<void>();
  const enc = new TextEncoder();
  const sseBody = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(enc.encode(`event: phase\ndata: ${JSON.stringify({ type: 'phase', phase: 'formalize', pass: 0, blocking: 0, ms: 1 })}\n\n`));
      controller.enqueue(enc.encode(`event: ir_ready\ndata: ${JSON.stringify({ type: 'ir_ready', ok: true, ir, model: 'test-model', passes: 1, acceptedPass: 0, repairLog: [], abstained: [], diagnostics: [], ms: 10 })}\n\n`));
      await gateRelease.promise;
      controller.enqueue(enc.encode(`event: diagram\ndata: ${JSON.stringify({ type: 'diagram', diagram, ms: 25 })}\n\n`));
      controller.enqueue(enc.encode(`event: done\ndata: ${JSON.stringify({ type: 'done', ok: true, ir: { ...ir, diagram }, model: 'test-model', passes: 1, acceptedPass: 0, repairLog: [], abstained: [], diagnostics: [], ms: 25 })}\n\n`));
      controller.close();
    },
  });
  globalThis.fetch = async () => new Response(sseBody, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } });

  newCheck();
  const task = formalize(FORMALIZE_EXAMPLE.spec);
  // Wait until ir_ready has opened the verified spec
  for (let i = 0; i < 30 && S.shell !== 'spec'; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(S.shell, 'spec', 'the composer hands over to the verified spec upon ir_ready, before the diagram arrives');
  assert.equal(S.ir?.diagram, null, 'diagram has not arrived yet');
  // User edits a parameter while diagram is still generating!
  setParam('price', 30);
  assert.equal(S.ir?.params.find((p) => p.name === 'price')?.value, 30);

  // Now release the late diagram event
  gateRelease.resolve();
  await task;
  assert.ok(S.ir?.diagram, 'late diagram attached seamlessly to active spec');
  assert.equal(S.ir?.params.find((p) => p.name === 'price')?.value, 30, 'user parameter edit is preserved when late diagram attaches');
});

test('P1-2: matching-hash Z3 disagreement overrides JS proven in effectiveVerdict(), effectiveInvStatus(), and hasZ3Disagreement()', async () => {
  S.live = serverStatusMachine.transition(serverStatusMachine.initial(), {
    type: 'RECEIVED', reachable: true, live: false, z3Available: true, model: null, limits: null,
  });
  const paymentsFixed = present(getCase('payments-fixed')).ir;
  loadIRJson(JSON.stringify(paymentsFixed));
  assert.equal(activeResult().verdict, 'proven');
  assert.equal(effectiveVerdict(), 'proven');

  const firstInv = activeResult().invariants[0];
  globalThis.fetch = async () => Response.json({
    ok: true,
    cached: false,
    agrees: false,
    strategies: ['symbolic'],
    inductive: {},
    reconciled: 'disagreement',
    invariants: activeResult().invariants.map((inv, idx) => ({
      id: inv.id,
      name: inv.name,
      jsStatus: inv.status,
      z3Status: idx === 0 ? 'broken' : 'proven',
      reconciled: idx === 0 ? 'disagreement' : 'proven',
      basis: 'exhaustive',
      inductiveK: null,
      agrees: idx !== 0,
    })),
    ms: 15,
  });

  await runZ3Check('manual');
  assert.equal(S.z3.status, 'ready');
  assert.equal(hasZ3Disagreement(), true);
  assert.notEqual(effectiveVerdict(), 'proven', 'matching-hash Z3 disagreement must NOT return proven');
  assert.equal(effectiveVerdict(), 'disagreement');
  assert.equal(effectiveInvStatus(firstInv), 'disagreement');

  // Editing the spec invalidates the receipt so a stale disagreement no longer masks the new check
  setParam('price', 120);
  assert.equal(S.z3.status, 'idle');
  assert.equal(hasZ3Disagreement(), false);
  assert.equal(effectiveVerdict(), 'proven');
});

test('P2-5: late SSE diagram and done metadata persist to stored custom/catalog record, localStorage, and survive Reset', async () => {
  const ir = normalizeIR(FORMALIZE_EXAMPLE.ir);
  const diagram = {
    entities: [
      { id: 'card', label: 'Gift card', vars: ['balance'] },
      { id: 'merchant', label: 'Merchant', vars: ['purchases', 'refunds'] },
    ],
    edges: [
      { action: 'purchase', from: 'card', to: 'merchant', label: 'spend' },
      { action: 'refund', from: 'merchant', to: 'card', label: 'refund' },
    ],
  };
  const gateRelease = Promise.withResolvers<void>();
  const enc = new TextEncoder();
  const makeStream = () => new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(enc.encode(`event: ir_ready\ndata: ${JSON.stringify({
        type: 'ir_ready', ok: true, ir, model: 'test-model', passes: 1, acceptedPass: 0,
        repairLog: [], abstained: [], diagnostics: [], usage: { input: 100, output: 200 }, ms: 10,
      })}\n\n`));
      await gateRelease.promise;
      controller.enqueue(enc.encode(`event: diagram\ndata: ${JSON.stringify({ type: 'diagram', diagram, usage: { input: 20, output: 30 }, ms: 42 })}\n\n`));
      controller.enqueue(enc.encode(`event: done\ndata: ${JSON.stringify({
        type: 'done', ok: true, ir: { ...ir, diagram }, model: 'test-model', passes: 1, acceptedPass: 0,
        repairLog: [], abstained: [], diagnostics: [], usage: { input: 120, output: 230 }, ms: 42,
      })}\n\n`));
      controller.close();
    },
  });
  globalThis.fetch = async () => new Response(makeStream(), { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } });

  newCheck();
  const task = formalize(FORMALIZE_EXAMPLE.spec);
  for (let i = 0; i < 30 && S.shell !== 'spec'; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(S.shell, 'spec');
  setParam('price', 30);
  gateRelease.resolve();
  await task;

  // Active IR keeps user edit + late diagram, and final done usage/ms metadata are preserved
  assert.ok(S.ir?.diagram, 'active IR has late diagram');
  assert.equal(S.ir?.params.find((p) => p.name === 'price')?.value, 30, 'active user edit preserved');
  assert.deepEqual(S.provenance?.usage, { input: 120, output: 230 }, 'done usage preserved');
  assert.equal(S.compiled?.ms, 42, 'done elapsed ms preserved');

  // Stored custom record & localStorage both persist the late diagram + done metadata
  const stored = JSON.parse(present(localStorage.getItem(STORE_KEY)));
  assert.equal(stored.length, 1);
  assert.ok(stored[0].ir.diagram, 'localStorage persisted late diagram');
  assert.deepEqual(stored[0].provenance.usage, { input: 120, output: 230 }, 'localStorage persisted done usage');
  assert.equal(stored[0].meta.ms, 42, 'localStorage persisted done ms');

  // Resetting edits reloads from stored record and RETAINS the late diagram!
  resetSpec();
  assert.ok(S.ir?.diagram, 'Reset retains the late diagram');
  assert.equal(S.ir?.params.find((p) => p.name === 'price')?.value, ir.params.find((p) => p.name === 'price')?.value, 'Reset restores initial param value');

  // Writable server mode: defers POST /api/specs until stream completes so disk record gets diagram + final metadata
  const postedToSpecs: { ir: { diagram: unknown }; provenance: { usage: unknown } }[] = [];
  const gate2 = Promise.withResolvers<void>();
  S.specsWritable = true;
  globalThis.fetch = async (url, init) => {
    if (url === '/api/specs') {
      postedToSpecs.push(JSON.parse(String(init?.body)));
      return Response.json({ ok: true, persisted: 'disk' });
    }
    return new Response(new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(enc.encode(`event: ir_ready\ndata: ${JSON.stringify({
          type: 'ir_ready', ok: true, ir, model: 'test-model', passes: 1, acceptedPass: 0,
          repairLog: [], abstained: [], diagnostics: [], usage: { input: 100, output: 200 }, ms: 10,
        })}\n\n`));
        await gate2.promise;
        controller.enqueue(enc.encode(`event: diagram\ndata: ${JSON.stringify({ type: 'diagram', diagram, ms: 55 })}\n\n`));
        controller.enqueue(enc.encode(`event: done\ndata: ${JSON.stringify({
          type: 'done', ok: true, ir: { ...ir, diagram }, model: 'test-model', passes: 1, acceptedPass: 0,
          repairLog: [], abstained: [], diagnostics: [], usage: { input: 130, output: 240 }, ms: 55,
        })}\n\n`));
        controller.close();
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
  };
  newCheck();
  const task2 = formalize(FORMALIZE_EXAMPLE.spec);
  for (let i = 0; i < 30 && S.shell !== 'spec'; i++) await new Promise((r) => setTimeout(r, 10));
  gate2.resolve();
  await task2;
  assert.equal(postedToSpecs.length, 1);
  assert.ok(postedToSpecs[0].ir.diagram, 'disk save includes late diagram');
  assert.deepEqual(postedToSpecs[0].provenance.usage, { input: 130, output: 240 }, 'disk save includes final usage');
  const catEntry = S.catalog.find((c) => c.id === S.specId);
  assert.ok(catEntry?.ir.diagram, 'catalog copy retains late diagram');
  resetSpec();
  assert.ok(S.ir?.diagram, 'Reset from catalog copy retains late diagram');
});

test('P2-7: pending auto-Z3 debounce timer is canceled on spec change and rechecks hash/eligibility', async () => {
  const z3Calls: string[] = [];
  globalThis.fetch = async (url, init) => {
    if (url === '/api/verify-z3') {
      const body = JSON.parse(String(init?.body));
      z3Calls.push(String(body.ir?.id ?? 'unknown'));
      return Response.json({ ok: true, cached: false, agrees: true, strategies: [], inductive: {}, reconciled: 'bounded', invariants: [], ms: 1 });
    }
    return Response.json({ ok: true });
  };
  S.live = serverStatusMachine.transition(serverStatusMachine.initial(), {
    type: 'RECEIVED', reachable: true, live: false, z3Available: true, model: null, limits: null,
  });

  // Loading a bounded spec schedules the 60ms auto-Z3 debounce timer while S.z3.status is still 'idle'
  const kGate = getStressCase('deployment-gate-k-inductive')!.ir;
  loadIRJson(JSON.stringify(kGate));
  assert.equal(activeResult().verdict, 'bounded');
  assert.equal(S.z3.status, 'idle');

  // Immediately switch to a proven spec before the 60ms debounce fires
  const paymentsFixed = present(getCase('payments-fixed')).ir;
  loadIRJson(JSON.stringify(paymentsFixed));
  assert.equal(activeResult().verdict, 'proven');

  // Wait past the 60ms debounce window: no Z3 call should fire for either spec!
  await new Promise((r) => setTimeout(r, 130));
  assert.deepEqual(z3Calls, [], 'pending auto-Z3 debounce timer must be canceled on spec change');
});

test('runZ3Check drops stale response if user edits spec mid-flight', async () => {
  S.live = serverStatusMachine.transition(serverStatusMachine.initial(), {
    type: 'RECEIVED', reachable: true, live: false, z3Available: true, model: null, limits: null,
  });
  loadSpec('payments');
  const d = deferred();
  globalThis.fetch = (_url, init) => {
    init?.signal?.addEventListener('abort', () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      d.reject(err);
    });
    return d.promise;
  };
  const p = runZ3Check('manual');
  assert.equal(S.z3.status, 'checking');
  const beforeHash = backSig(present(S.ir));
  assert.equal(S.z3.irHash, beforeHash);

  // User edits a param mid-flight -> Z3 request is invalidated & aborted
  setParam('dedupe_webhooks', true);
  assert.equal(S.z3.status, 'idle');
  await p;
  assert.equal(S.z3.status, 'idle');
  assert.equal(effectiveInvStatus(activeResult().invariants[0]), activeResult().invariants[0].status);
});

// --- 10. Workspace shell: + New check, Edit rules, drawer, live status dots ---------

test('workspace shell: Edit rules prefills and returns, + New check clears the edit, and the drawer closes on navigation', () => {
  loadSpec('payments');
  assert.equal(S.shell, 'spec');
  const before = JSON.stringify(S.ir);

  openOverlay('handoff');
  editRules();
  assert.equal(S.shell, 'compose');
  assert.equal(S.overlay, null, 'Edit rules leaves the handoff page');
  assert.equal(S.editing, 'payments');
  assert.ok(S.composer.text.split('\n').length >= 2, 'the rules are prefilled one sentence per line');
  backToSpec();
  assert.equal(S.shell, 'spec');
  assert.equal(S.editing, null);
  assert.equal(S.composer.text, '', 'going back discards the prefilled copy');
  assert.equal(JSON.stringify(S.ir), before, 'cancelling Edit rules leaves the spec untouched');

  editRules();
  newCheck();
  assert.equal(S.shell, 'compose');
  assert.equal(S.editing, null);
  assert.equal(S.composer.text, '', '+ New check starts from an empty composer');
  backToSpec();
  assert.equal(S.shell, 'spec', 'the open spec is still one step away');

  toggleDrawer();
  assert.equal(S.drawer, true);
  closeDrawer();
  assert.equal(S.drawer, false);
  toggleDrawer();
  loadSpec('iam');
  assert.equal(S.drawer, false, 'picking a spec closes the drawer');
  toggleDrawer();
  newCheck();
  assert.equal(S.drawer, false, '+ New check closes the drawer');
});

test('sidebar status dots follow the live verdict of the open spec and the stored verdict of the others', () => {
  loadSpec('payments');
  const row = (id: string) => present(allSpecs().find((sp) => sp.id === id));
  assert.equal(specStatus(row('payments')).tone, 'bad');
  assert.equal(specStatus(row('iam')).tone, 'bad', 'a spec that is not open reports its stored verdict');

  // Repairing the open spec turns its dot green at once, without touching the stored record.
  const out = proposeFix(present(S.ir), {}, { maxMs: 5000 });
  assert.equal(out.found, true);
  if (out.found) applyFix(out.fix);
  assert.equal(effectiveVerdict(), 'proven');
  assert.deepEqual(specStatus(row('payments')), { tone: 'ok', label: 'All hold' });
  loadSpec('iam');
  assert.equal(specStatus(row('payments')).tone, 'bad', 'edits are per session: the stored spec is still broken');

  // A check the user loads themselves is listed first and can be deleted.
  loadIRJson(JSON.stringify({ ...getPreset('payments'), id: 'custom_dot_probe', title: 'Dot probe' }));
  assert.equal(S.specId, 'custom_dot_probe');
  assert.equal(row('custom_dot_probe').origin, 'custom');
  assert.equal(allSpecs()[0].id, 'custom_dot_probe', 'the user\'s own checks are listed first');

  // Deleting the open custom spec lands on + New check with nothing loaded.
  removeCustom('custom_dot_probe');
  assert.equal(S.shell, 'compose');
  assert.equal(S.ir, null);
  assert.equal(allSpecs().some((sp) => sp.id === 'custom_dot_probe'), false);
});
