// Pure, declarative frontend state machines — zero DOM, timers, or network.
import { defineMachine } from '../shared/fsm.ts';
import type { CheckResult, InvariantVerdict, Trace, EventHandlers, Diagnostic, Verdict } from '../shared/types.ts';
import { stepActionIds, type findDistinguishingQuestion, type proposeFix, type replay } from '../shared/solver.ts';

type Events<P> = { [K in keyof P]: { type: K } & P[K] }[keyof P];
type Effect = { type: string };
type StatusResp = { reachable: boolean; live: boolean; z3Available?: boolean; model?: string | null; limits?: { specChars: number } | null };
type ServerState = StatusResp & { status: string; known: boolean };
type ReqDone = { reqId: number; sig: string; currentSig: string };
type Question = ReturnType<typeof findDistinguishingQuestion>;
type Repair = Omit<Extract<ReturnType<typeof proposeFix>, { found: true }>['fix'], 'result'>;
type RepairMeta = { ms?: number; tried?: number; proposals?: number; model?: string; rejected?: { label: string; reason: string }[] };
type Counts = Record<Verdict, number>;
type FixState = RepairMeta & { status: string; reqId: number; sig?: string; via?: 'search' | 'claude'; fix?: Repair; alternatives?: Repair[]; message?: string; reason?: string; before?: Counts; after?: Counts; verdict?: Verdict };
type FixEvent = Events<{
  START_SEARCH: { reqId: number; sig: string; alreadyProven?: boolean }; START_CLAUDE: { reqId: number; sig: string; alreadyProven?: boolean };
  FAIL: { reqId: number; currentSig: string; message: string }; INVALIDATE: object; APPLY: { fix: Repair; before: Counts; after: Counts; verdict: Verdict };
  RESOLVE_FOUND: RepairMeta & { reqId: number; currentSig: string; fix: Repair; alternatives?: Repair[] };
  RESOLVE_NONE: RepairMeta & { reqId: number; currentSig: string; reason: string };
}>;
type BackItem = { kind: string; id: string; english: string; formal: string; clauseId: string };
type BackState = { on: boolean; status: string; items: BackItem[] | null; missing: string[]; error: string | null; sig: string | null; pendingSig: string | null; model: string | null; reqId: number };
type BackEvent = Events<{
  TOGGLE: { currentSig: string; live: boolean }; LOAD_SPEC: { live?: boolean }; SPEC_CHANGED: { currentSig: string; live: boolean };
  LIVE_CHANGED: { live: boolean; currentSig?: string | null }; FETCH_START: { reqId: number; sig: string; live: boolean };
  FETCH_ERROR: ReqDone & { error: string }; FETCH_SUCCESS: ReqDone & { items: BackItem[]; missing?: string[]; model?: string };
}>;
type CompareMeta = { model: string; ms: number; usage?: { output: number }; truncated?: boolean };
type CompareState = { status: string; reqId: number; text: string | null; prompt: string | null; error: string | null; sig: string | null; meta: CompareMeta | null };
type CompareEvent = Events<{ ASK_START: { reqId: number; sig: string }; ASK_SUCCESS: ReqDone & { text: string; prompt: string; meta: CompareMeta }; ASK_ERROR: ReqDone & { error: string }; SPEC_CHANGED: { currentSig: string }; LOAD_SPEC: object }>;
type RepairPass = { kind: string; pass: number; clean?: boolean; diagnostics?: Diagnostic[]; blocking?: number; reason?: string; candidates?: number; converted?: number; unresolved?: number };
export type ComposerPhase = { phase: string; pass: number; blocking: number; ms: number; detail?: string };
type ComposerState = { mode: string; phase: string; text: string; json: string; startedAt: number; reqId: number; error: string | null; diagnostics: Diagnostic[] | null; log: RepairPass[] | null; phases: ComposerPhase[]; busy: boolean };
type ComposerEvent = Events<{
  SET_MODE: { mode: string }; SET_TEXT: { text: string }; SET_JSON: { json: string }; PREFILL: { mode?: string; text?: string; json?: string };
  UPLOAD_OK: { text: string }; UPLOAD_ERROR: { error: string }; CLEAR_ERROR: object; LOAD_JSON_OK: object;
  LOAD_JSON_ERROR: { error: string; diagnostics?: Diagnostic[] | null }; START_FORMALIZE: { reqId: number; startedAt?: number };
  FORMALIZE_PROGRESS: ComposerPhase & { reqId: number };
  ENTER_SAVING: { reqId: number }; COMPLETE_FORMALIZE: { reqId: number }; CANCEL_FORMALIZE: object;
  FAIL_FORMALIZE: { reqId: number; error?: string | null; diagnostics?: Diagnostic[] | null; log?: RepairPass[] | null };
}>;
export type Z3InvariantResult = {
  id: string; name: string; jsStatus: string; z3Status: string | null;
  reconciled: string; basis: string; inductiveK: number | null; agrees: boolean;
};
export type Z3Receipt = {
  cached: boolean; agrees: boolean; strategies: string[]; inductive: Record<string, number>;
  reconciled: string; invariants: Z3InvariantResult[]; ms: number;
};
export type Z3State = {
  status: 'idle' | 'checking' | 'ready' | 'error';
  irHash: string | null;
  reqId: number;
  trigger: 'auto' | 'manual' | null;
  receipt: Z3Receipt | null;
  error: string | null;
};
type Z3Event = Events<{
  START: { reqId: number; irHash: string; trigger: 'auto' | 'manual' };
  RESOLVE: { reqId: number; irHash: string; currentHash: string; receipt: Z3Receipt };
  FAIL: { reqId: number; irHash: string; currentHash: string; error: string };
  INVALIDATE: { currentHash?: string | null };
}>;
type Assignment = Record<string, boolean>;
type CanvasState = { source: string; mode: string; dockTab: string; dockAuto: boolean; invId: string | null; path: string[]; world: Assignment; step: number; playing: boolean };
type CanvasFocus = { result: CheckResult | null; question: Question; defaultWorld?: Assignment; openAssumptionIds?: string[] };
type CanvasEvent = Events<{
  LOAD_SPEC: { hasDiagram?: boolean }; RECOMPUTE: CanvasFocus; SYNC_RUN: { run: ReturnType<typeof replay> | null };
  FOCUS_INVARIANT: { inv: InvariantVerdict | undefined }; SHOW_QUESTION_TRACE: { question: Question; reading?: string | null };
  WALK: { actionId: string }; JUMP_TO: { path: string[] }; BACK_TO_TRACE: object; SET_WORLD: { id: string; value: boolean };
  SET_STEP: { step: number; maxStep: number }; PLAY_START: { maxStep: number }; PLAY_TICK: { maxStep: number }; PLAY_STOP: object;
  SET_MODE: { mode: string; hasDiagram?: boolean }; SHOW_BRANCHES: { step: number; maxStep: number }; SET_DOCK_TAB: { tab: string };
}>;
type ShellState = { view: string; drawer: boolean; editing: string | null };
type ShellEvent = Events<{ NEW_CHECK: { editing?: string | null }; OPEN_SPEC: object; TOGGLE_DRAWER: object; CLOSE_DRAWER: object }>;
type PageState = { page: string; menu: string | null; sheet: boolean; adding: boolean };
type PageEvent = Events<{ GO: { page: string }; TOGGLE_MENU: { menu: string }; CLOSE_MENU: object; OPEN_SHEET: object; CLOSE_SHEET: object; SET_ADDING: { open: boolean }; LOAD_SPEC: object }>;

export const CANVAS_MODES = Object.freeze(['map', 'trace', 'all']);
export const DOCK_TABS = Object.freeze(['diff', 'walk']);
export const OVERLAY_KINDS = Object.freeze(['closed', 'handoff', 'compare']);
export const SHELL_VIEWS = Object.freeze(['compose', 'spec']);
export const PAGES = ['spec', 'diagram', 'audit'];
const MENUS = ['more'];
const eff = <S>(state: S, ...types: string[]) => ({ state, effects: types.map((type) => ({ type })) });
const clampStep = (step: number, maxStep: number) => Math.max(0, Math.min(maxStep, step));
const isStale = (m: { status: string; sig: string | null } | null | undefined, currentSig: string) => m?.status === 'ready' && m.sig !== currentSig;

export const serverStatusMachine = defineMachine<ServerState, Events<{ RECEIVED: StatusResp }>, void, Effect>({
  id: 'serverStatus', stateKey: 'status', states: ['unknown', 'offline', 'local', 'live'], events: ['RECEIVED'],
  initial: () => ({ status: 'unknown', known: false, reachable: false, live: false, z3Available: false, model: null, limits: null }),
  onAny: {
    RECEIVED: (_s, { reachable, live, z3Available = false, model = null, limits = null }) => ({
      status: !reachable ? 'offline' : live ? 'live' : 'local', known: true, reachable: Boolean(reachable),
      live: Boolean(reachable && live), z3Available: Boolean(reachable && z3Available),
      model: reachable ? model : null, limits: reachable ? limits : null,
    }),
  },
});

export const normalizeServerStatus = (raw: Partial<ServerState> | null | undefined): ServerState =>
  raw?.status && serverStatusMachine.states.includes(raw.status) ? ({ z3Available: false, ...raw } as ServerState)
    : !raw?.known ? serverStatusMachine.initial()
      : serverStatusMachine.transition(serverStatusMachine.initial(), {
        type: 'RECEIVED', reachable: Boolean(raw.reachable), live: Boolean(raw.live), z3Available: Boolean(raw.z3Available), model: raw.model ?? null, limits: raw.limits ?? null,
      });

const fixMeta = (s: FixState, ev: RepairMeta) => (s.via === 'claude' ? { proposals: ev.proposals, model: ev.model } : { tried: ev.tried });
const fixPending: EventHandlers<FixState, FixEvent, Effect> = {
  RESOLVE_FOUND: (s, ev) => (ev.reqId !== s.reqId || ev.currentSig !== s.sig ? null
    : { status: 'found', via: s.via, reqId: s.reqId, sig: s.sig, fix: ev.fix, alternatives: ev.alternatives ?? [], rejected: ev.rejected ?? [], ms: ev.ms, ...fixMeta(s, ev) }),
  RESOLVE_NONE: (s, ev) => (ev.reqId !== s.reqId || ev.currentSig !== s.sig ? null
    : { status: 'none', via: s.via, reqId: s.reqId, sig: s.sig, reason: ev.reason, rejected: ev.rejected ?? [], ms: ev.ms, ...fixMeta(s, { ...ev, proposals: ev.proposals ?? 0 }) }),
  FAIL: (s, ev) => (ev.reqId !== s.reqId || ev.currentSig !== s.sig ? null : { status: 'error', via: s.via, reqId: s.reqId, sig: s.sig, message: ev.message }),
};
const startFix = (status: 'searching' | 'asking', via: 'search' | 'claude') =>
  (_s: FixState, { reqId, sig, alreadyProven }: { reqId: number; sig: string; alreadyProven?: boolean }) =>
    (alreadyProven ? null : eff({ status, via, reqId, sig }, 'abortFix'));

export const fixMachine = defineMachine<FixState, FixEvent, void, Effect>({
  id: 'fix', stateKey: 'status', states: ['idle', 'searching', 'asking', 'found', 'none', 'error', 'applied'],
  events: ['START_SEARCH', 'START_CLAUDE', 'RESOLVE_FOUND', 'RESOLVE_NONE', 'FAIL', 'APPLY', 'INVALIDATE'],
  initial: () => ({ status: 'idle', reqId: 0 }),
  transitions: { searching: fixPending, asking: fixPending },
  onAny: {
    START_SEARCH: startFix('searching', 'search'), START_CLAUDE: startFix('asking', 'claude'),
    APPLY: (s, { fix, before, after, verdict }) => eff({ status: 'applied', fix, before, after, verdict, reqId: s.reqId }, 'abortFix'),
    INVALIDATE: (s) => (s.status === 'idle' ? null : eff({ status: 'idle', reqId: s.reqId }, 'abortFix')),
  },
});

const emptyBack = (on = false, status = 'idle', reqId = 0): BackState =>
  ({ on, status, items: null, missing: [], error: null, sig: null, pendingSig: null, model: null, reqId });

export const backtranslateMachine = defineMachine<BackState, BackEvent, void, Effect>({
  id: 'backtranslate', stateKey: 'status', states: ['idle', 'off', 'loading', 'ready', 'error'],
  events: ['TOGGLE', 'LOAD_SPEC', 'SPEC_CHANGED', 'LIVE_CHANGED', 'FETCH_START', 'FETCH_SUCCESS', 'FETCH_ERROR'],
  initial: () => emptyBack(),
  transitions: {
    loading: {
      FETCH_SUCCESS: (s, { reqId, sig, currentSig, items, missing, model }) => (reqId !== s.reqId || sig !== currentSig ? null
        : { ...s, status: 'ready', items, missing: missing ?? [], sig, pendingSig: null, model: model ?? null, error: null }),
      FETCH_ERROR: (s, { reqId, sig, currentSig, error }) => (reqId !== s.reqId || sig !== currentSig ? null : { ...s, status: 'error', error, items: null, pendingSig: null }),
      SPEC_CHANGED: (s, { currentSig, live }) => (s.pendingSig === currentSig ? null
        : s.on && live ? eff({ ...s, status: 'idle', error: null, pendingSig: null }, 'abortBack', 'fetchBack')
        : eff({ ...s, status: s.on ? 'off' : 'idle', items: s.on ? null : s.items, error: null, pendingSig: null }, 'abortBack')),
      LIVE_CHANGED: (s, { live }) => (live || !s.on ? null : eff({ ...s, status: 'off', items: null, error: null, pendingSig: null }, 'abortBack')),
    },
    off: { LIVE_CHANGED: (s, { live }) => (!live || !s.on ? null : eff({ ...s, status: 'idle', error: null }, 'fetchBack')) },
    error: { SPEC_CHANGED: (s) => ({ ...s, status: 'idle', error: null }) },
  },
  onAny: {
    TOGGLE: (s, { currentSig, live }) => (s.on
      ? (s.status === 'ready' ? eff({ ...s, on: false }) : eff({ ...s, on: false, status: 'idle', error: null, pendingSig: null }, 'abortBack'))
      : s.status === 'ready' && s.sig === currentSig ? eff({ ...s, on: true })
      : live ? eff({ ...s, on: true }, 'fetchBack') : eff({ ...s, on: true, status: 'off', items: null, missing: [], error: null, pendingSig: null })),
    LOAD_SPEC: (s, { live = false }) => eff(emptyBack(s.on, s.on && !live ? 'off' : 'idle', s.reqId ?? 0), 'abortBack', ...(s.on && live ? ['fetchBack'] : [])),
    FETCH_START: (s, { reqId, sig, live }) => (live
      ? eff({ ...s, status: 'loading', error: null, pendingSig: sig, reqId })
      : eff({ ...s, status: 'off', items: null, error: null, pendingSig: null, reqId }, 'abortBack')),
  },
});

export const isBackStale = isStale;
const emptyCompare = (reqId = 0): CompareState => ({ status: 'idle', text: null, prompt: null, error: null, sig: null, meta: null, reqId });

export const compareMachine = defineMachine<CompareState, CompareEvent, void, Effect>({
  id: 'compare', stateKey: 'status', states: ['idle', 'loading', 'ready', 'error'],
  events: ['ASK_START', 'ASK_SUCCESS', 'ASK_ERROR', 'SPEC_CHANGED', 'LOAD_SPEC'],
  initial: () => emptyCompare(),
  transitions: {
    loading: {
      ASK_SUCCESS: (s, { reqId, sig, currentSig, text, prompt, meta }) => (reqId !== s.reqId || sig !== s.sig || sig !== currentSig ? null : { status: 'ready', text, prompt, error: null, sig, meta, reqId }),
      ASK_ERROR: (s, { reqId, sig, currentSig, error }) => (reqId !== s.reqId || sig !== s.sig || sig !== currentSig ? null : { status: 'error', text: null, prompt: null, error, sig, meta: null, reqId }),
      SPEC_CHANGED: (s, { currentSig }) => (s.sig === currentSig ? null : eff(emptyCompare(s.reqId), 'abortPlain')),
    },
    error: { SPEC_CHANGED: (s, { currentSig }) => (s.sig === currentSig ? null : emptyCompare(s.reqId)) },
  },
  onAny: {
    ASK_START: (_s, { reqId, sig }) => eff({ ...emptyCompare(reqId), status: 'loading', sig }, 'abortPlain'),
    LOAD_SPEC: (s) => eff(emptyCompare(s.reqId ?? 0), 'abortPlain'),
  },
});

export const isCompareStale = isStale;
const withBusy = (s: Omit<ComposerState, 'busy'>): ComposerState => ({ ...s, busy: s.phase === 'formalizing' || s.phase === 'saving' });
const composerIdle = (s: ComposerState, patch: Partial<ComposerState> = {}) => withBusy({ ...s, phase: 'idle', error: null, diagnostics: null, log: null, phases: [], ...patch });

const composerEditable: EventHandlers<ComposerState, ComposerEvent, Effect> = {
  SET_MODE: (s, { mode }) => ((mode !== 'english' && mode !== 'json') || (s.mode === mode && s.phase === 'idle' && !s.error) ? null : composerIdle(s, { mode })),
  SET_TEXT: (s, { text }) => withBusy({ ...s, text: String(text ?? '') }),
  SET_JSON: (s, { json }) => withBusy({ ...s, json: String(json ?? '') }),
  PREFILL: (s, { mode, text, json }) => composerIdle(s, {
    mode: mode === 'json' || mode === 'english' ? mode : s.mode,
    text: text !== undefined ? String(text) : s.text, json: json !== undefined ? String(json) : s.json,
  }),
  UPLOAD_OK: (s, { text }) => composerIdle(s, { text: String(text ?? '') }),
  UPLOAD_ERROR: (s, { error }) => withBusy({ ...s, phase: 'error', error: String(error ?? 'Could not read file.'), diagnostics: null, log: null, phases: [] }),
  CLEAR_ERROR: (s) => (s.phase === 'idle' && !s.error && !s.diagnostics && !s.log ? null : composerIdle(s)),
  LOAD_JSON_OK: (s) => composerIdle(s, { json: '' }),
  LOAD_JSON_ERROR: (s, { error, diagnostics = null }) => withBusy({ ...s, phase: 'error', error: String(error ?? 'Invalid IR JSON.'), diagnostics, log: null, phases: [] }),
};
const composerPending: EventHandlers<ComposerState, ComposerEvent, Effect> = {
  COMPLETE_FORMALIZE: (s, { reqId }) => (reqId !== s.reqId ? null : composerIdle(s, { text: '' })),
  FAIL_FORMALIZE: (s, { reqId, error = null, diagnostics = null, log = null }) => (reqId !== s.reqId ? null : withBusy({ ...s, phase: error ? 'error' : 'idle', error, diagnostics, log, phases: [] })),
  CANCEL_FORMALIZE: (s) => eff(withBusy({ ...s, phase: 'idle', phases: [] }), 'abortFormalize'),
};

export const composerMachine = defineMachine<ComposerState, ComposerEvent, void, Effect>({
  id: 'composer', stateKey: 'phase', states: ['idle', 'formalizing', 'saving', 'error'],
  events: ['SET_MODE', 'SET_TEXT', 'SET_JSON', 'PREFILL', 'UPLOAD_OK', 'UPLOAD_ERROR', 'CLEAR_ERROR', 'START_FORMALIZE', 'FORMALIZE_PROGRESS', 'ENTER_SAVING', 'COMPLETE_FORMALIZE', 'FAIL_FORMALIZE', 'CANCEL_FORMALIZE', 'LOAD_JSON_OK', 'LOAD_JSON_ERROR'],
  initial: () => withBusy({ mode: 'english', phase: 'idle', text: '', json: '', startedAt: 0, error: null, diagnostics: null, log: null, phases: [], reqId: 0 }),
  transitions: {
    idle: composerEditable, error: composerEditable, saving: composerPending,
    formalizing: {
      FORMALIZE_PROGRESS: (s, { reqId, phase, pass, blocking, ms, detail }) => {
        if (reqId !== s.reqId) return null;
        const entry: ComposerPhase = { phase, pass, blocking, ms, ...(detail ? { detail } : {}) };
        const last = s.phases.at(-1);
        const phases = last && last.phase === phase && last.pass === pass ? [...s.phases.slice(0, -1), entry] : [...s.phases, entry];
        return withBusy({ ...s, phases });
      },
      ENTER_SAVING: (s, { reqId }) => (reqId !== s.reqId ? null : withBusy({ ...s, phase: 'saving' })),
      ...composerPending,
    },
  },
  onAny: { START_FORMALIZE: (s, { reqId, startedAt = Date.now() }) => eff(composerIdle(s, { phase: 'formalizing', startedAt, reqId }), 'abortFormalize') },
});

const emptyZ3 = (reqId = 0): Z3State => ({ status: 'idle', irHash: null, reqId, trigger: null, receipt: null, error: null });

export const z3Machine = defineMachine<Z3State, Z3Event, void, Effect>({
  id: 'z3', stateKey: 'status', states: ['idle', 'checking', 'ready', 'error'],
  events: ['START', 'RESOLVE', 'FAIL', 'INVALIDATE'],
  initial: () => emptyZ3(),
  transitions: {
    checking: {
      RESOLVE: (s, { reqId, irHash, currentHash, receipt }) =>
        (reqId !== s.reqId || irHash !== s.irHash || irHash !== currentHash ? null
          : { status: 'ready', irHash, reqId, trigger: s.trigger, receipt, error: null }),
      FAIL: (s, { reqId, irHash, currentHash, error }) =>
        (reqId !== s.reqId || irHash !== s.irHash || irHash !== currentHash ? null
          : { status: 'error', irHash, reqId, trigger: s.trigger, receipt: null, error }),
    },
  },
  onAny: {
    START: (_s, { reqId, irHash, trigger }) => eff({ status: 'checking', irHash, reqId, trigger, receipt: null, error: null }, 'abortZ3'),
    INVALIDATE: (s, { currentHash = null }) =>
      (currentHash !== null && s.irHash === currentHash ? null
        : s.status === 'idle' ? eff(s, 'abortZ3')
          : eff(emptyZ3(s.reqId), 'abortZ3')),
  },
});

export const isZ3Current = (z3: Z3State, currentHash: string) => z3.status === 'ready' && z3.irHash === currentHash && z3.receipt !== null;

export const overlayMachine = defineMachine<
  { kind: string; handoffTab: string; handoffView: string },
  Events<{ OPEN: { name: string }; CLOSE: object; SET_HANDOFF_TAB: { tab: string }; SET_HANDOFF_VIEW: { view: string } }>,
  void, Effect
>({
  id: 'overlay', stateKey: 'kind', states: OVERLAY_KINDS, events: ['OPEN', 'CLOSE', 'SET_HANDOFF_TAB', 'SET_HANDOFF_VIEW'],
  initial: () => ({ kind: 'closed', handoffTab: 'SPEC.md', handoffView: 'rendered' }),
  transitions: { closed: { CLOSE: () => null } },
  onAny: {
    OPEN: (s, { name }) => (name === 'closed' || !OVERLAY_KINDS.includes(name) || name === s.kind ? null : { ...s, kind: name }),
    CLOSE: (s) => ({ ...s, kind: 'closed' }),
    SET_HANDOFF_TAB: (s, { tab }) => (typeof tab !== 'string' || !tab || tab === s.handoffTab ? null : { ...s, handoffTab: tab }),
    SET_HANDOFF_VIEW: (s, { view }) => ((view !== 'rendered' && view !== 'markdown') || view === s.handoffView ? null : { ...s, handoffView: view }),
  },
});

// Workspace shell: the full-page `+ New check` composer or an open spec, plus the narrow-screen sidebar drawer.
export const shellMachine = defineMachine<ShellState, ShellEvent, void, Effect>({
  id: 'shell', stateKey: 'view', states: SHELL_VIEWS, events: ['NEW_CHECK', 'OPEN_SPEC', 'TOGGLE_DRAWER', 'CLOSE_DRAWER'],
  initial: () => ({ view: 'compose', drawer: false, editing: null }),
  transitions: {
    compose: { OPEN_SPEC: () => eff({ view: 'spec', drawer: false, editing: null }, 'cancelFormalizeIfBusy') },
    spec: { OPEN_SPEC: (s) => (s.drawer ? { ...s, drawer: false } : null) },
  },
  onAny: {
    NEW_CHECK: (s, { editing = null }) => (s.view === 'compose' && !s.drawer && s.editing === editing ? null
      : eff({ view: 'compose', drawer: false, editing }, 'clearComposerError')),
    TOGGLE_DRAWER: (s) => ({ ...s, drawer: !s.drawer }),
    CLOSE_DRAWER: (s) => (s.drawer ? { ...s, drawer: false } : null),
  },
});

const pathOf = (trace: Trace) => stepActionIds(trace.steps);
const stopPlay = (s: CanvasState, patch: Partial<CanvasState> = {}) => eff({ ...s, ...patch, playing: false }, 'stopPlayTimer');
const focusInvState = (s: CanvasState, inv: InvariantVerdict, source: string): CanvasState =>
  ({ ...s, source, invId: inv.id, path: pathOf(inv.counterexample!), world: { ...inv.counterexample!.assign }, step: inv.counterexample!.violatedAt, playing: false });

export function refocusCanvas(prev: CanvasState, { result, question, defaultWorld = {}, openAssumptionIds = [] }: CanvasFocus): CanvasState {
  if (!result?.ok) return { ...prev, source: 'walk', invId: null, path: [], world: {}, step: 0, playing: false };
  if (prev.source === 'walk') {
    const kept = Object.fromEntries(openAssumptionIds.filter((id) => typeof prev.world?.[id] === 'boolean').map((id) => [id, prev.world[id]]));
    return { ...prev, world: { ...defaultWorld, ...kept }, playing: false };
  }
  const sticky = prev.source === 'invariant' && prev.invId ? result.invariants.find((v) => v.id === prev.invId && v.counterexample) : null;
  if (sticky) return focusInvState(prev, sticky, 'invariant');
  if (question) return { ...prev, source: 'question', invId: question.invariantId, path: pathOf(question.trace), world: { ...question.trace.assign }, step: question.trace.steps.length - 1, playing: false };
  const inv = result.invariants.find((v) => v.status === 'broken' && v.counterexample) ?? result.invariants.find((v) => v.counterexample);
  return inv ? focusInvState(prev, inv, 'auto') : { ...prev, source: 'auto', invId: null, path: [], world: { ...defaultWorld }, step: 0, playing: false };
}

export const effectiveCanvasMode = (mode: string, hasDiagram: boolean) => (mode === 'map' && !hasDiagram ? 'trace' : mode);
/** Until the user picks a dock tab, a path with no steps ("Step 0 of 0", an empty State diff) opens on Walk manually instead. */
export const effectiveDockTab = (s: Pick<CanvasState, 'dockTab' | 'dockAuto' | 'path'>) => (s.dockAuto && !s.path.length ? 'walk' : s.dockTab);

export const canvasMachine = defineMachine<CanvasState, CanvasEvent, void, Effect>({
  id: 'canvas', stateKey: 'source', states: ['auto', 'question', 'invariant', 'walk'],
  events: ['LOAD_SPEC', 'RECOMPUTE', 'SYNC_RUN', 'FOCUS_INVARIANT', 'SHOW_QUESTION_TRACE', 'WALK', 'JUMP_TO', 'BACK_TO_TRACE', 'SET_WORLD', 'SET_STEP', 'PLAY_START', 'PLAY_TICK', 'PLAY_STOP', 'SET_MODE', 'SHOW_BRANCHES', 'SET_DOCK_TAB'],
  initial: () => ({ source: 'auto', invId: null, path: [], world: {}, step: 0, mode: 'trace', playing: false, dockTab: 'diff', dockAuto: true }),
  onAny: {
    LOAD_SPEC: (_s, { hasDiagram = false }) => eff({ source: 'auto', invId: null, path: [], world: {}, step: 0, mode: hasDiagram ? 'map' : 'trace', playing: false, dockTab: 'diff', dockAuto: true }, 'stopPlayTimer'),
    RECOMPUTE: (s, payload) => eff(refocusCanvas(s, payload), 'stopPlayTimer'),
    SYNC_RUN: (s, { run }) => {
      if (!run) return null;
      const path = run.blockedAt !== null && s.source === 'walk' ? s.path.slice(0, run.steps.length - 1) : s.path, step = clampStep(s.step, run.steps.length - 1);
      return path === s.path && step === s.step ? null : { ...s, path, step };
    },
    FOCUS_INVARIANT: (s, { inv }) => (inv?.counterexample ? eff(focusInvState(s, inv, 'invariant'), 'stopPlayTimer') : null),
    SHOW_QUESTION_TRACE: (s, { question, reading = null }) => {
      if (!question) return null;
      const world = { ...question.trace.assign, ...(reading ? { [question.assumptionId]: reading === 'yes' } : {}) }, path = pathOf(question.trace);
      return s.source === 'question' && s.world[question.assumptionId] === world[question.assumptionId] && s.path.join() === path.join()
        ? null : stopPlay(s, { source: 'question', invId: question.invariantId, path, world, step: question.trace.steps.length - 1 });
    },
    WALK: (s, { actionId }) => {
      const path = s.path.slice(0, s.step).concat(actionId);
      return stopPlay(s, { source: 'walk', path, step: path.length, dockTab: effectiveDockTab(s), dockAuto: false });
    },
    JUMP_TO: (s, { path }) => stopPlay(s, { source: 'walk', path: path.slice(), step: path.length }),
    BACK_TO_TRACE: (s) => stopPlay(s, { source: 'auto', path: [], world: {}, step: 0 }),
    SET_WORLD: (s, { id, value }) => stopPlay(s, { world: { ...s.world, [id]: value } }),
    SET_STEP: (s, { step, maxStep }) => {
      const next = clampStep(step, maxStep);
      return next === s.step && !s.playing ? null : eff({ ...s, step: next, playing: false }, ...(s.playing ? ['stopPlayTimer'] : []));
    },
    PLAY_START: (s, { maxStep }) => (s.playing || maxStep < 1 ? null : eff({ ...s, step: s.step >= maxStep ? 0 : s.step, playing: true }, 'startPlayTimer')),
    PLAY_TICK: (s, { maxStep }) => (!s.playing ? null : s.step + 1 >= maxStep ? stopPlay(s, { step: Math.min(maxStep, s.step + 1) }) : eff({ ...s, step: s.step + 1 })),
    PLAY_STOP: (s) => (s.playing ? stopPlay(s) : null),
    SET_MODE: (s, { mode, hasDiagram = false }) => (!CANVAS_MODES.includes(mode) || (mode === 'map' && !hasDiagram) || mode === s.mode ? null : { ...s, mode }),
    SHOW_BRANCHES: (s, { step, maxStep }) => stopPlay(s, { mode: 'all', step: clampStep(step, maxStep) }),
    SET_DOCK_TAB: (s, { tab }) => (!DOCK_TABS.includes(tab) || (tab === s.dockTab && !s.dockAuto) ? null : { ...s, dockTab: tab, dockAuto: false }),
  },
});

export const pageMachine = defineMachine<PageState, PageEvent>({
  id: 'page', stateKey: 'page', states: PAGES,
  events: ['GO', 'TOGGLE_MENU', 'CLOSE_MENU', 'OPEN_SHEET', 'CLOSE_SHEET', 'SET_ADDING', 'LOAD_SPEC'],
  initial: () => ({ page: 'spec', menu: null, sheet: false, adding: false }),
  onAny: {
    GO: (s, { page }) => (!PAGES.includes(page) || (page === s.page && !s.menu && !s.sheet) ? null : { ...s, page, menu: null, sheet: false }),
    TOGGLE_MENU: (s, { menu }) => (!MENUS.includes(menu) ? null : { ...s, menu: s.menu === menu ? null : menu }),
    CLOSE_MENU: (s) => (s.menu ? { ...s, menu: null } : null),
    OPEN_SHEET: (s) => (s.sheet || s.page !== 'spec' ? null : { ...s, sheet: true }),
    CLOSE_SHEET: (s) => (s.sheet ? { ...s, sheet: false } : null),
    SET_ADDING: (s, { open }) => (s.adding === Boolean(open) && !s.menu ? null : { ...s, adding: Boolean(open), menu: null }),
    LOAD_SPEC: (s) => (s.menu || s.sheet || s.adding ? { ...s, menu: null, sheet: false, adding: false } : null),
  },
});

export const FRONTEND_MACHINES = Object.freeze({
  serverStatus: serverStatusMachine, fix: fixMachine, backtranslate: backtranslateMachine,
  compare: compareMachine, composer: composerMachine, z3: z3Machine, overlay: overlayMachine, shell: shellMachine, canvas: canvasMachine, page: pageMachine,
});

export const hostConnection = defineMachine<{ status: 'connecting' | 'ready' | 'failed' | 'closed' }, { type: 'ACCEPT' | 'FAIL' | 'CLOSE' }>({
  id: 'mcpHost', states: ['connecting', 'ready', 'failed', 'closed'], events: ['ACCEPT', 'FAIL', 'CLOSE'],
  initial: () => ({ status: 'connecting' }),
  transitions: { connecting: { ACCEPT: () => ({ status: 'ready' }), FAIL: () => ({ status: 'failed' }), CLOSE: () => ({ status: 'closed' }) },
    ready: { CLOSE: () => ({ status: 'closed' }) } },
});
