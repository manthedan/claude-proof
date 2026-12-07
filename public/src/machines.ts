// Pure, declarative frontend state machines for Claude Proof.
//
// Each machine models one lifecycle with explicit states, events, guards, and
// declarative side-effect descriptors — zero DOM, zero timers, zero network.
// `state.ts` dispatches into these machines and executes the returned effects.

import { defineMachine } from '../shared/fsm.ts';

import type { CheckResult, InvariantVerdict, Trace, EventHandlers, Diagnostic, Verdict } from '../shared/types.ts';
import type { findDistinguishingQuestion, proposeFix, replay } from '../shared/solver.ts';

type Events<Payloads> = { [K in keyof Payloads]: { type: K } & Payloads[K] }[keyof Payloads];
type Effect = { type: string };
type StatusResponse = { reachable: boolean; live: boolean; model?: string | null; limits?: { specChars: number } | null };
type ServerState = StatusResponse & { status: string; known: boolean };
type ServerEvent = Events<{ RECEIVED: StatusResponse }>;
type RequestId = { reqId: number };
type RequestStart = RequestId & { sig: string };
type Resolution = RequestStart & { currentSig: string };
type Question = ReturnType<typeof findDistinguishingQuestion>;
type Repair = Omit<Extract<ReturnType<typeof proposeFix>, { found: true }>['fix'], 'result'>;
type Rejection = { label: string; reason: string };
type RepairMetrics = { ms?: number; tried?: number; proposals?: number; model?: string; rejected?: Rejection[] };
type Counts = Record<Verdict, number>;
type FixState = RequestId & RepairMetrics & {
  status: string; sig?: string; via?: 'search' | 'claude'; fix?: Repair; alternatives?: Repair[];
  message?: string; reason?: string; before?: Counts; after?: Counts; verdict?: Verdict;
};
type FixStart = RequestStart & { alreadyProven?: boolean };
type FixResolution = RequestId & RepairMetrics & { currentSig: string };
type FixEvent = Events<{
  START_SEARCH: FixStart; START_CLAUDE: FixStart; FAIL: RequestId & { currentSig: string; message: string };
  RESOLVE_FOUND: FixResolution & { fix: Repair; alternatives?: Repair[] };
  RESOLVE_NONE: FixResolution & { reason: string }; INVALIDATE: object;
  APPLY: { fix: Repair; before: Counts; after: Counts; verdict: Verdict };
}>;
type BackItem = { kind: string; id: string; english: string; formal: string; clauseId: string };
type BackState = {
  on: boolean; status: string; items: BackItem[] | null; missing: string[]; error: string | null;
  sig: string | null; pendingSig: string | null; model: string | null; reqId: number;
};
type BackEvent = Events<{
  TOGGLE: { currentSig: string; live: boolean }; LOAD_SPEC: { live?: boolean };
  SPEC_CHANGED: { currentSig: string; live: boolean }; LIVE_CHANGED: { live: boolean; currentSig?: string | null };
  FETCH_START: RequestStart & { live: boolean }; FETCH_ERROR: Resolution & { error: string };
  FETCH_SUCCESS: Resolution & { items: BackItem[]; missing?: string[]; model?: string };
}>;
type CompareMeta = { model: string; ms: number; usage?: { output: number }; truncated?: boolean };
type CompareState = RequestId & {
  status: string; text: string | null; prompt: string | null; error: string | null;
  sig: string | null; meta: CompareMeta | null;
};
type CompareEvent = Events<{
  ASK_START: RequestStart; ASK_SUCCESS: Resolution & { text: string; prompt: string; meta: CompareMeta };
  ASK_ERROR: Resolution & { error: string }; SPEC_CHANGED: { currentSig: string }; LOAD_SPEC: object;
}>;
type RepairPass = {
  kind: string; pass: number; clean?: boolean; diagnostics?: Diagnostic[]; blocking?: number;
  reason?: string; candidates?: number; converted?: number; unresolved?: number;
};
type ComposerState = RequestId & {
  mode: string; phase: string; text: string; json: string; startedAt: number;
  error: string | null; diagnostics: Diagnostic[] | null; log: RepairPass[] | null; busy: boolean;
};
type ComposerEvent = Events<{
  SET_MODE: { mode: string }; SET_TEXT: { text: string }; SET_JSON: { json: string }; PREFILL: { mode?: string; text?: string; json?: string };
  UPLOAD_OK: { text: string }; UPLOAD_ERROR: { error: string }; CLEAR_ERROR: object; LOAD_JSON_OK: object;
  LOAD_JSON_ERROR: { error: string; diagnostics?: Diagnostic[] | null }; START_FORMALIZE: RequestId & { startedAt?: number };
  ENTER_SAVING: RequestId; COMPLETE_FORMALIZE: RequestId; CANCEL_FORMALIZE: object;
  FAIL_FORMALIZE: RequestId & { error?: string | null; diagnostics?: Diagnostic[] | null; log?: RepairPass[] | null };
}>;
type OverlayState = { kind: string; handoffTab: string; handoffView: string };
type OverlayEvent = Events<{ OPEN: { name: string }; CLOSE: object; SET_HANDOFF_TAB: { tab: string }; SET_HANDOFF_VIEW: { view: string } }>;
type Assignment = Record<string, boolean>;
type CanvasState = { source: string; mode: string; dockTab: string; invId: string | null; path: string[]; world: Assignment; step: number; playing: boolean };
type CanvasFocus = { result: CheckResult | null; question: Question; defaultWorld?: Assignment; openAssumptionIds?: string[] };
type CanvasEvent = Events<{
  LOAD_SPEC: { hasDiagram?: boolean }; RECOMPUTE: CanvasFocus; SYNC_RUN: { run: ReturnType<typeof replay> | null };
  FOCUS_INVARIANT: { inv: InvariantVerdict | undefined }; SHOW_QUESTION_TRACE: { question: Question; reading?: string | null };
  WALK: { actionId: string }; JUMP_TO: { path: string[] }; BACK_TO_TRACE: object; SET_WORLD: { id: string; value: boolean };
  SET_STEP: { step: number; maxStep: number }; PLAY_START: { maxStep: number }; PLAY_TICK: { maxStep: number }; PLAY_STOP: object;
  SET_MODE: { mode: string; hasDiagram?: boolean }; SHOW_BRANCHES: { step: number; maxStep: number }; SET_DOCK_TAB: { tab: string };
}>;

export const CANVAS_MODES = Object.freeze(['map', 'trace', 'all']);
export const DOCK_TABS = Object.freeze(['diff', 'walk']);
export const OVERLAY_KINDS = Object.freeze(['closed', 'handoff', 'compare', 'composer']);

// --- 1. Server connectivity status ------------------------------------------------
// Replaces 3 independent booleans (known, reachable, live) with 4 legal states:
//   unknown -> offline | local | live

export const serverStatusMachine = defineMachine<ServerState, ServerEvent, void, Effect>({
  id: 'serverStatus',
  stateKey: 'status',
  states: ['unknown', 'offline', 'local', 'live'],
  events: ['RECEIVED'],
  initial: () => ({ status: 'unknown', known: false, reachable: false, live: false, model: null, limits: null }),
  onAny: {
    RECEIVED: (_state, { reachable, live, model = null, limits = null }) => {
      if (!reachable) return { status: 'offline', known: true, reachable: false, live: false, model: null, limits: null };
      if (!live) return { status: 'local', known: true, reachable: true, live: false, model, limits };
      return { status: 'live', known: true, reachable: true, live: true, model, limits };
    },
  },
});

export function normalizeServerStatus(raw: Partial<ServerState> | null | undefined): ServerState {
  if (raw?.status && serverStatusMachine.states.includes(raw.status)) return raw as ServerState;
  if (!raw || !raw.known) return serverStatusMachine.initial();
  return serverStatusMachine.transition(serverStatusMachine.initial(), {
    type: 'RECEIVED',
    reachable: Boolean(raw.reachable),
    live: Boolean(raw.live),
    model: raw.model ?? null,
    limits: raw.limits ?? null,
  });
}

// --- 2. Repair / fix lifecycle ----------------------------------------------------
// Explicit async + result states with request token (`reqId`) and config signature
// (`sig`) embedded in active states so stale completions are rejected purely.

export const fixMachine = defineMachine<FixState, FixEvent, void, Effect>({
  id: 'fix',
  stateKey: 'status',
  states: ['idle', 'searching', 'asking', 'found', 'none', 'error', 'applied'],
  events: ['START_SEARCH', 'START_CLAUDE', 'RESOLVE_FOUND', 'RESOLVE_NONE', 'FAIL', 'APPLY', 'INVALIDATE'],
  initial: () => ({ status: 'idle', reqId: 0 }),
  transitions: {
    searching: {
      RESOLVE_FOUND: (state, ev) => {
        if (ev.reqId !== state.reqId || ev.currentSig !== state.sig) return null;
        return {
          status: 'found', via: 'search', reqId: state.reqId, sig: state.sig,
          fix: ev.fix, alternatives: ev.alternatives ?? [], tried: ev.tried, ms: ev.ms, rejected: ev.rejected ?? [],
        };
      },
      RESOLVE_NONE: (state, ev) => {
        if (ev.reqId !== state.reqId || ev.currentSig !== state.sig) return null;
        return {
          status: 'none', via: 'search', reqId: state.reqId, sig: state.sig,
          reason: ev.reason, tried: ev.tried, ms: ev.ms, rejected: ev.rejected ?? [],
        };
      },
      FAIL: (state, ev) => {
        if (ev.reqId !== state.reqId || ev.currentSig !== state.sig) return null;
        return { status: 'error', via: 'search', reqId: state.reqId, sig: state.sig, message: ev.message };
      },
    },
    asking: {
      RESOLVE_FOUND: (state, ev) => {
        if (ev.reqId !== state.reqId || ev.currentSig !== state.sig) return null;
        return {
          status: 'found', via: 'claude', reqId: state.reqId, sig: state.sig,
          fix: ev.fix, alternatives: ev.alternatives ?? [], proposals: ev.proposals,
          rejected: ev.rejected ?? [], model: ev.model, ms: ev.ms,
        };
      },
      RESOLVE_NONE: (state, ev) => {
        if (ev.reqId !== state.reqId || ev.currentSig !== state.sig) return null;
        return {
          status: 'none', via: 'claude', reqId: state.reqId, sig: state.sig,
          reason: ev.reason, proposals: ev.proposals ?? 0, rejected: ev.rejected ?? [],
          model: ev.model, ms: ev.ms,
        };
      },
      FAIL: (state, ev) => {
        if (ev.reqId !== state.reqId || ev.currentSig !== state.sig) return null;
        return { status: 'error', via: 'claude', reqId: state.reqId, sig: state.sig, message: ev.message };
      },
    },
  },
  onAny: {
    START_SEARCH: (_state, { reqId, sig, alreadyProven = false }) => {
      if (alreadyProven) return null;
      return { state: { status: 'searching', via: 'search', reqId, sig }, effects: [{ type: 'abortFix' }] };
    },
    START_CLAUDE: (_state, { reqId, sig, alreadyProven = false }) => {
      if (alreadyProven) return null;
      return { state: { status: 'asking', via: 'claude', reqId, sig }, effects: [{ type: 'abortFix' }] };
    },
    APPLY: (state, { fix, before, after, verdict }) => ({
      state: { status: 'applied', fix, before, after, verdict, reqId: state.reqId },
      effects: [{ type: 'abortFix' }],
    }),
    INVALIDATE: (state) => {
      if (state.status === 'idle') return null;
      return { state: { status: 'idle', reqId: state.reqId }, effects: [{ type: 'abortFix' }] };
    },
  },
});

// --- 3. Faithfulness back-translation lifecycle -----------------------------------
// Coordinates toggle (`on`) + async status (`idle | off | loading | ready | error`)
// + request token + signature. Eliminates stuck `loading` on toggle-off or mid-flight
// spec edits, and preserves cached `ready` results across off -> on on the same spec.

const emptyBack = (on = false, status = 'idle', reqId = 0): BackState => ({
  on, status, items: null, missing: [], error: null, sig: null, pendingSig: null, model: null, reqId,
});

export const backtranslateMachine = defineMachine<BackState, BackEvent, void, Effect>({
  id: 'backtranslate',
  stateKey: 'status',
  states: ['idle', 'off', 'loading', 'ready', 'error'],
  events: ['TOGGLE', 'LOAD_SPEC', 'SPEC_CHANGED', 'LIVE_CHANGED', 'FETCH_START', 'FETCH_SUCCESS', 'FETCH_ERROR'],
  initial: () => emptyBack(false, 'idle', 0),
  transitions: {
    loading: {
      FETCH_SUCCESS: (state, { reqId, sig, currentSig, items, missing, model }) => {
        if (reqId !== state.reqId || sig !== currentSig) return null;
        return {
          ...state, status: 'ready', items, missing: missing ?? [], sig, pendingSig: null,
          model: model ?? null, error: null,
        };
      },
      FETCH_ERROR: (state, { reqId, sig, currentSig, error }) => {
        if (reqId !== state.reqId || sig !== currentSig) return null;
        return { ...state, status: 'error', error, items: null, pendingSig: null };
      },
      SPEC_CHANGED: (state, { currentSig, live }) => {
        if (state.pendingSig === currentSig) return null;
        if (state.on && live) {
          return {
            state: { ...state, status: 'idle', error: null, pendingSig: null },
            effects: [{ type: 'abortBack' }, { type: 'fetchBack' }],
          };
        }
        return {
          state: { ...state, status: state.on ? 'off' : 'idle', items: state.on ? null : state.items, error: null, pendingSig: null },
          effects: [{ type: 'abortBack' }],
        };
      },
      LIVE_CHANGED: (state, { live }) => {
        if (live || !state.on) return null;
        return {
          state: { ...state, status: 'off', items: null, error: null, pendingSig: null },
          effects: [{ type: 'abortBack' }],
        };
      },
    },
    off: {
      LIVE_CHANGED: (state, { live }) => {
        if (!live || !state.on) return null;
        return { state: { ...state, status: 'idle', error: null }, effects: [{ type: 'fetchBack' }] };
      },
    },
    error: {
      SPEC_CHANGED: (state) => ({ ...state, status: 'idle', error: null }),
    },
  },
  onAny: {
    TOGGLE: (state, { currentSig, live }) => {
      if (state.on) {
        if (state.status === 'ready') return { state: { ...state, on: false }, effects: [] };
        return {
          state: { ...state, on: false, status: 'idle', error: null, pendingSig: null },
          effects: [{ type: 'abortBack' }],
        };
      }
      // Turning on: reuse fresh ready result if signature still matches.
      if (state.status === 'ready' && state.sig === currentSig) {
        return { state: { ...state, on: true }, effects: [] };
      }
      if (!live) {
        return { state: { ...state, on: true, status: 'off', items: null, missing: [], error: null, pendingSig: null }, effects: [] };
      }
      return { state: { ...state, on: true }, effects: [{ type: 'fetchBack' }] };
    },
    LOAD_SPEC: (state, { live = false }) => {
      const next = emptyBack(state.on, state.on && !live ? 'off' : 'idle', state.reqId ?? 0);
      const effects = [{ type: 'abortBack' }];
      if (state.on && live) effects.push({ type: 'fetchBack' });
      return { state: next, effects };
    },
    FETCH_START: (state, { reqId, sig, live }) => {
      if (!live) {
        return {
          state: { ...state, status: 'off', items: null, error: null, pendingSig: null, reqId },
          effects: [{ type: 'abortBack' }],
        };
      }
      return { state: { ...state, status: 'loading', error: null, pendingSig: sig, reqId }, effects: [] };
    },
  },
});

export const isBackStale = (back: BackState, currentSig: string) => back?.status === 'ready' && back.sig !== currentSig;

// --- 4. Plain-Claude comparison lifecycle -----------------------------------------
// Fixes stuck `loading` when the spec is mutated while a request is in flight,
// while preserving `ready` replies as stale so the UI can offer "Ask again".

const emptyCompare = (reqId = 0): CompareState => ({
  status: 'idle', text: null, prompt: null, error: null, sig: null, meta: null, reqId,
});

export const compareMachine = defineMachine<CompareState, CompareEvent, void, Effect>({
  id: 'compare',
  stateKey: 'status',
  states: ['idle', 'loading', 'ready', 'error'],
  events: ['ASK_START', 'ASK_SUCCESS', 'ASK_ERROR', 'SPEC_CHANGED', 'LOAD_SPEC'],
  initial: () => emptyCompare(0),
  transitions: {
    loading: {
      ASK_SUCCESS: (state, { reqId, sig, currentSig, text, prompt, meta }) => {
        if (reqId !== state.reqId || sig !== state.sig || sig !== currentSig) return null;
        return { status: 'ready', text, prompt, error: null, sig, meta, reqId };
      },
      ASK_ERROR: (state, { reqId, sig, currentSig, error }) => {
        if (reqId !== state.reqId || sig !== state.sig || sig !== currentSig) return null;
        return { status: 'error', text: null, prompt: null, error, sig, meta: null, reqId };
      },
      SPEC_CHANGED: (state, { currentSig }) => {
        if (state.sig === currentSig) return null;
        return { state: emptyCompare(state.reqId), effects: [{ type: 'abortPlain' }] };
      },
    },
    error: {
      SPEC_CHANGED: (state, { currentSig }) => {
        if (state.sig === currentSig) return null;
        return emptyCompare(state.reqId);
      },
    },
  },
  onAny: {
    ASK_START: (_state, { reqId, sig }) => ({
      state: { status: 'loading', text: null, prompt: null, error: null, sig, meta: null, reqId },
      effects: [{ type: 'abortPlain' }],
    }),
    LOAD_SPEC: (state) => ({ state: emptyCompare(state.reqId ?? 0), effects: [{ type: 'abortPlain' }] }),
  },
});

export const isCompareStale = (compare: CompareState, currentSig: string) => compare?.status === 'ready' && compare.sig !== currentSig;

// --- 5. Spec composer & 2-phase formalization lifecycle ---------------------------
// Explicit phases (`idle | formalizing | saving | error`) with derived `busy` so
// formalizing -> saving never flickers `busy` false, and edits/tab switches/JSON
// loads are guarded while busy.

const withBusy = (s: Omit<ComposerState, 'busy'>): ComposerState => ({ ...s, busy: s.phase === 'formalizing' || s.phase === 'saving' });

const composerEditableHandlers: EventHandlers<ComposerState, ComposerEvent, Effect> = {
  SET_MODE: (state, { mode }) => {
    if (mode !== 'english' && mode !== 'json') return null;
    if (state.mode === mode && state.phase === 'idle' && !state.error) return null;
    return withBusy({ ...state, mode, phase: 'idle', error: null, diagnostics: null, log: null });
  },
  SET_TEXT: (state, { text }) => withBusy({ ...state, text: String(text ?? '') }),
  SET_JSON: (state, { json }) => withBusy({ ...state, json: String(json ?? '') }),
  PREFILL: (state, { mode, text, json }) => withBusy({
    ...state,
    mode: mode === 'json' ? 'json' : mode === 'english' ? 'english' : state.mode,
    text: text !== undefined ? String(text) : state.text,
    json: json !== undefined ? String(json) : state.json,
    phase: 'idle', error: null, diagnostics: null, log: null,
  }),
  UPLOAD_OK: (state, { text }) => withBusy({
    ...state, text: String(text ?? ''), phase: 'idle', error: null, diagnostics: null, log: null,
  }),
  UPLOAD_ERROR: (state, { error }) => withBusy({
    ...state, phase: 'error', error: String(error ?? 'Could not read file.'), diagnostics: null, log: null,
  }),
  CLEAR_ERROR: (state) => {
    if (state.phase === 'idle' && !state.error && !state.diagnostics && !state.log) return null;
    return withBusy({ ...state, phase: 'idle', error: null, diagnostics: null, log: null });
  },
  LOAD_JSON_OK: (state) => withBusy({
    ...state, phase: 'idle', json: '', error: null, diagnostics: null, log: null,
  }),
  LOAD_JSON_ERROR: (state, { error, diagnostics = null }) => withBusy({
    ...state, phase: 'error', error: String(error ?? 'Invalid IR JSON.'), diagnostics, log: null,
  }),
};

export const composerMachine = defineMachine<ComposerState, ComposerEvent, void, Effect>({
  id: 'composer',
  stateKey: 'phase',
  states: ['idle', 'formalizing', 'saving', 'error'],
  events: [
    'SET_MODE', 'SET_TEXT', 'SET_JSON', 'PREFILL', 'UPLOAD_OK', 'UPLOAD_ERROR',
    'CLEAR_ERROR', 'START_FORMALIZE', 'ENTER_SAVING', 'COMPLETE_FORMALIZE',
    'FAIL_FORMALIZE', 'CANCEL_FORMALIZE', 'LOAD_JSON_OK', 'LOAD_JSON_ERROR',
  ],
  initial: () => withBusy({
    mode: 'english', phase: 'idle', text: '', json: '', startedAt: 0,
    error: null, diagnostics: null, log: null, reqId: 0,
  }),
  transitions: {
    idle: composerEditableHandlers,
    error: composerEditableHandlers,
    formalizing: {
      ENTER_SAVING: (state, { reqId }) => {
        if (reqId !== state.reqId) return null;
        return withBusy({ ...state, phase: 'saving' });
      },
      COMPLETE_FORMALIZE: (state, { reqId }) => {
        if (reqId !== state.reqId) return null;
        return withBusy({ ...state, phase: 'idle', text: '', error: null, diagnostics: null, log: null });
      },
      FAIL_FORMALIZE: (state, { reqId, error = null, diagnostics = null, log = null }) => {
        if (reqId !== state.reqId) return null;
        return withBusy({ ...state, phase: error ? 'error' : 'idle', error, diagnostics, log });
      },
      CANCEL_FORMALIZE: (state) => ({
        state: withBusy({ ...state, phase: 'idle' }),
        effects: [{ type: 'abortFormalize' }],
      }),
    },
    saving: {
      COMPLETE_FORMALIZE: (state, { reqId }) => {
        if (reqId !== state.reqId) return null;
        return withBusy({ ...state, phase: 'idle', text: '', error: null, diagnostics: null, log: null });
      },
      FAIL_FORMALIZE: (state, { reqId, error = null, diagnostics = null, log = null }) => {
        if (reqId !== state.reqId) return null;
        return withBusy({ ...state, phase: error ? 'error' : 'idle', error, diagnostics, log });
      },
      CANCEL_FORMALIZE: (state) => ({
        state: withBusy({ ...state, phase: 'idle' }),
        effects: [{ type: 'abortFormalize' }],
      }),
    },
  },
  onAny: {
    START_FORMALIZE: (state, { reqId, startedAt = Date.now() }) => ({
      state: withBusy({ ...state, phase: 'formalizing', startedAt, reqId, error: null, diagnostics: null, log: null }),
      effects: [{ type: 'abortFormalize' }],
    }),
  },
});

// --- 6. Overlay / modal lifecycle -------------------------------------------------
// Owns which overlay is shown (`closed | handoff | compare | composer`), handoff
// file tab, and SPEC.md rendered/markdown view mode. Leaving `composer` always
// cancels any in-flight formalization so neither network calls nor tickers leak.

export const overlayMachine = defineMachine<OverlayState, OverlayEvent, void, Effect>({
  id: 'overlay',
  stateKey: 'kind',
  states: OVERLAY_KINDS,
  events: ['OPEN', 'CLOSE', 'SET_HANDOFF_TAB', 'SET_HANDOFF_VIEW'],
  initial: () => ({ kind: 'closed', handoffTab: 'SPEC.md', handoffView: 'rendered' }),
  transitions: {
    closed: {
      CLOSE: () => null,
    },
  },
  onAny: {
    OPEN: (state, { name }) => {
      if (!['handoff', 'compare', 'composer'].includes(name)) return null;
      const effects = [];
      if (state.kind === 'composer' && name !== 'composer') effects.push({ type: 'cancelFormalizeIfBusy' });
      if (name === 'composer') effects.push({ type: 'clearComposerError' });
      return { state: { ...state, kind: name }, effects };
    },
    CLOSE: (state) => {
      const effects = state.kind === 'composer' ? [{ type: 'cancelFormalizeIfBusy' }] : [];
      return { state: { ...state, kind: 'closed' }, effects };
    },
    SET_HANDOFF_TAB: (state, { tab }) => {
      if (typeof tab !== 'string' || !tab || tab === state.handoffTab) return null;
      return { ...state, handoffTab: tab };
    },
    SET_HANDOFF_VIEW: (state, { view }) => {
      if ((view !== 'rendered' && view !== 'markdown') || view === state.handoffView) return null;
      return { ...state, handoffView: view };
    },
  },
});

// --- 7. Canvas trace navigation, mode, playback, and dock tab ---------------------
// Coordinates trace source (`auto | question | invariant | walk`), canvas display
// mode (`map | trace | all`), playback (`playing`), step clamping, and dock tab
// (`diff | walk`). Separates user `SET_STEP` (pauses playback) from `PLAY_TICK`.

const pathOf = (trace: Trace) => trace.steps.slice(1).map((s) => s.actionId!);

function pickOpenWorld(world: Assignment, openAssumptionIds: string[]) {
  const out: Assignment = {};
  for (const id of openAssumptionIds ?? []) {
    if (typeof world?.[id] === 'boolean') out[id] = world[id];
  }
  return out;
}

export function refocusCanvas(previous: CanvasState, { result, question, defaultWorld = {}, openAssumptionIds = [] }: CanvasFocus): CanvasState {
  if (!result?.ok) {
    return { ...previous, source: 'walk', invId: null, path: [], world: {}, step: 0, playing: false };
  }
  if (previous.source === 'walk') {
    return { ...previous, world: { ...defaultWorld, ...pickOpenWorld(previous.world, openAssumptionIds) }, playing: false };
  }
  const withTrace = (id: string) => result.invariants.find((v) => v.id === id && v.counterexample);
  const fromInv = (inv: InvariantVerdict, source: string) => ({
    ...previous,
    source,
    invId: inv.id,
    path: pathOf(inv.counterexample!),
    world: { ...inv.counterexample!.assign },
    step: inv.counterexample!.violatedAt,
    playing: false,
  });
  const sticky = previous.source === 'invariant' && previous.invId ? withTrace(previous.invId) : null;
  if (sticky) return fromInv(sticky, 'invariant');
  if (question) {
    return {
      ...previous,
      source: 'question',
      invId: question.invariantId,
      path: pathOf(question.trace),
      world: { ...question.trace.assign },
      step: question.trace.steps.length - 1,
      playing: false,
    };
  }
  const inv = result.invariants.find((v) => v.status === 'broken' && v.counterexample)
    ?? result.invariants.find((v) => v.counterexample);
  return inv
    ? fromInv(inv, 'auto')
    : { ...previous, source: 'auto', invId: null, path: [], world: { ...defaultWorld }, step: 0, playing: false };
}

export const effectiveCanvasMode = (mode: string, hasDiagram: boolean) => (mode === 'map' && !hasDiagram ? 'trace' : mode);

export const canvasMachine = defineMachine<CanvasState, CanvasEvent, void, Effect>({
  id: 'canvas',
  stateKey: 'source',
  states: ['auto', 'question', 'invariant', 'walk'],
  events: [
    'LOAD_SPEC', 'RECOMPUTE', 'SYNC_RUN', 'FOCUS_INVARIANT', 'SHOW_QUESTION_TRACE',
    'WALK', 'JUMP_TO', 'BACK_TO_TRACE', 'SET_WORLD', 'SET_STEP',
    'PLAY_START', 'PLAY_TICK', 'PLAY_STOP', 'SET_MODE', 'SHOW_BRANCHES', 'SET_DOCK_TAB',
  ],
  initial: () => ({
    source: 'auto', invId: null, path: [], world: {}, step: 0,
    mode: 'trace', playing: false, dockTab: 'diff',
  }),
  onAny: {
    LOAD_SPEC: (_state, { hasDiagram = false }) => ({
      state: {
        source: 'auto', invId: null, path: [], world: {}, step: 0,
        mode: hasDiagram ? 'map' : 'trace', playing: false, dockTab: 'diff',
      },
      effects: [{ type: 'stopPlayTimer' }],
    }),
    RECOMPUTE: (state, payload) => ({
      state: refocusCanvas(state, payload),
      effects: [{ type: 'stopPlayTimer' }],
    }),
    SYNC_RUN: (state, { run }) => {
      if (!run) return null;
      const path = run.blockedAt !== null && state.source === 'walk'
        ? state.path.slice(0, run.steps.length - 1)
        : state.path;
      const step = Math.max(0, Math.min(state.step, run.steps.length - 1));
      if (path === state.path && step === state.step) return null;
      return { ...state, path, step };
    },
    FOCUS_INVARIANT: (state, { inv }) => {
      if (!inv?.counterexample) return null;
      return {
        state: {
          ...state,
          source: 'invariant',
          invId: inv.id,
          path: pathOf(inv.counterexample!),
          world: { ...inv.counterexample!.assign },
          step: inv.counterexample!.violatedAt,
          playing: false,
        },
        effects: [{ type: 'stopPlayTimer' }],
      };
    },
    SHOW_QUESTION_TRACE: (state, { question, reading = null }) => {
      if (!question) return null;
      const world = { ...question.trace.assign };
      if (reading) world[question.assumptionId] = reading === 'yes';
      const path = pathOf(question.trace);
      const same = state.source === 'question'
        && state.world[question.assumptionId] === world[question.assumptionId]
        && state.path.join() === path.join();
      if (same) return null;
      return {
        state: {
          ...state,
          source: 'question',
          invId: question.invariantId,
          path,
          world,
          step: question.trace.steps.length - 1,
          playing: false,
        },
        effects: [{ type: 'stopPlayTimer' }],
      };
    },
    WALK: (state, { actionId }) => {
      const path = state.path.slice(0, state.step).concat(actionId);
      return {
        state: { ...state, source: 'walk', path, step: path.length, playing: false },
        effects: [{ type: 'stopPlayTimer' }],
      };
    },
    JUMP_TO: (state, { path }) => {
      const nextPath = path.slice();
      return {
        state: { ...state, source: 'walk', path: nextPath, step: nextPath.length, playing: false },
        effects: [{ type: 'stopPlayTimer' }],
      };
    },
    BACK_TO_TRACE: (state) => ({
      state: { ...state, source: 'auto', path: [], world: {}, step: 0, playing: false },
      effects: [{ type: 'stopPlayTimer' }],
    }),
    SET_WORLD: (state, { id, value }) => ({
      state: { ...state, world: { ...state.world, [id]: value }, playing: false },
      effects: [{ type: 'stopPlayTimer' }],
    }),
    SET_STEP: (state, { step, maxStep }) => {
      const next = Math.max(0, Math.min(maxStep, step));
      if (next === state.step && !state.playing) return null;
      const effects = state.playing ? [{ type: 'stopPlayTimer' }] : [];
      return { state: { ...state, step: next, playing: false }, effects };
    },
    PLAY_START: (state, { maxStep }) => {
      if (state.playing || maxStep < 1) return null;
      const step = state.step >= maxStep ? 0 : state.step;
      return { state: { ...state, step, playing: true }, effects: [{ type: 'startPlayTimer' }] };
    },
    PLAY_TICK: (state, { maxStep }) => {
      if (!state.playing) return null;
      if (state.step >= maxStep) {
        return { state: { ...state, playing: false }, effects: [{ type: 'stopPlayTimer' }] };
      }
      const next = state.step + 1;
      if (next >= maxStep) {
        return { state: { ...state, step: next, playing: false }, effects: [{ type: 'stopPlayTimer' }] };
      }
      return { state: { ...state, step: next }, effects: [] };
    },
    PLAY_STOP: (state) => {
      if (!state.playing) return null;
      return { state: { ...state, playing: false }, effects: [{ type: 'stopPlayTimer' }] };
    },
    SET_MODE: (state, { mode, hasDiagram = false }) => {
      if (!CANVAS_MODES.includes(mode)) return null;
      if (mode === 'map' && !hasDiagram) return null;
      if (mode === state.mode) return null;
      return { ...state, mode };
    },
    SHOW_BRANCHES: (state, { step, maxStep }) => ({
      state: { ...state, mode: 'all', step: Math.max(0, Math.min(maxStep, step)), playing: false },
      effects: [{ type: 'stopPlayTimer' }],
    }),
    SET_DOCK_TAB: (state, { tab }) => {
      if (!DOCK_TABS.includes(tab) || tab === state.dockTab) return null;
      return { ...state, dockTab: tab };
    },
  },
});

// --- 8. Page navigation, top-bar menus, and the evidence sheet ---------------------
// Owns which subpage is on screen (`spec | diagram | audit`), which of the two
// top-bar menus is open, whether the evidence column is raised as a sheet on a
// narrow screen, and whether the guarantee builder is open. Going to another
// page or loading a spec always closes the menu and the sheet.

export const PAGES = ['spec', 'diagram', 'audit'];
const MENUS = ['specs', 'more'];
type PageState = { page: string; menu: string | null; sheet: boolean; adding: boolean };
type PageEvent = Events<{
  GO: { page: string }; TOGGLE_MENU: { menu: string }; CLOSE_MENU: object;
  OPEN_SHEET: object; CLOSE_SHEET: object; SET_ADDING: { open: boolean }; LOAD_SPEC: object;
}>;

export const pageMachine = defineMachine<PageState, PageEvent>({
  id: 'page',
  stateKey: 'page',
  states: PAGES,
  events: ['GO', 'TOGGLE_MENU', 'CLOSE_MENU', 'OPEN_SHEET', 'CLOSE_SHEET', 'SET_ADDING', 'LOAD_SPEC'],
  initial: () => ({ page: 'spec', menu: null, sheet: false, adding: false }),
  onAny: {
    GO: (state, { page }) => {
      if (!PAGES.includes(page)) return null;
      if (page === state.page && !state.menu && !state.sheet) return null;
      return { ...state, page, menu: null, sheet: false };
    },
    TOGGLE_MENU: (state, { menu }) => {
      if (!MENUS.includes(menu)) return null;
      return { ...state, menu: state.menu === menu ? null : menu };
    },
    CLOSE_MENU: (state) => (state.menu ? { ...state, menu: null } : null),
    OPEN_SHEET: (state) => (state.sheet || state.page !== 'spec' ? null : { ...state, sheet: true }),
    CLOSE_SHEET: (state) => (state.sheet ? { ...state, sheet: false } : null),
    SET_ADDING: (state, { open }) => (state.adding === Boolean(open) && !state.menu ? null : { ...state, adding: Boolean(open), menu: null }),
    LOAD_SPEC: (state) => (state.menu || state.sheet || state.adding ? { ...state, menu: null, sheet: false, adding: false } : null),
  },
});

export const FRONTEND_MACHINES = Object.freeze({
  serverStatus: serverStatusMachine,
  fix: fixMachine,
  backtranslate: backtranslateMachine,
  compare: compareMachine,
  composer: composerMachine,
  overlay: overlayMachine,
  canvas: canvasMachine,
  page: pageMachine,
});
