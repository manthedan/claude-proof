import type { IR, InvariantDef, Reading, CheckResult, CheckedModel, Provenance, Verdict } from '../shared/types.ts';
// Application state and every mutation of it. Views only read S and call the
// functions exported here; each mutation re-runs the real model checker and
// transitions the pure state machines in ./machines.ts.
import { verify, findDistinguishingQuestion, replay, applyEdits, describeEdit, proposeFix } from '../shared/solver.ts';
import { cloneIR, normalizeIR, validateIR, renderClause, formatValue, LIMITS } from '../shared/ir.ts';
import { PRESETS } from '../shared/presets/index.ts';
import { runGate, uncoveredSentences } from '../shared/gate.ts';
import { getStatus, getSpecs, post } from './api.ts';
import {
  CANVAS_MODES,
  serverStatusMachine,
  normalizeServerStatus,
  fixMachine,
  backtranslateMachine,
  isBackStale,
  compareMachine,
  isCompareStale,
  composerMachine,
  overlayMachine,
  canvasMachine,
  effectiveCanvasMode,
  pageMachine,
} from './machines.ts';

export { CANVAS_MODES, isBackStale, isCompareStale };

const STORE_KEY = 'claude-proof.custom.v1';

let canvasState = canvasMachine.initial();
let overlayState = overlayMachine.initial();
let pageState = pageMachine.initial();

interface RevisionNote {
  kind: 'amended' | 'clarified'; clauseId: string; text: string;
  param?: string; assumptionId?: string; from?: string; to?: string; formal?: boolean;
}
type Snapshot = { label: string; mergeKey: string | null; ir: IR; notes: RevisionNote[] };
type Receipt = {
  assumptionId: string; label: string; clauseId: string; value: Reading; via: string; text: string;
  before: CheckedModel['counts']; after: CheckedModel['counts']; ms: number; states: number;
};
type Compilation = {
  via?: string; model?: string; passes?: number; ms?: number; acceptedPass?: number;
  omitted?: string[]; abstained?: string[]; diagnostics?: import('../shared/types.ts').Diagnostic[];
  repairLog?: NonNullable<ReturnType<typeof composerMachine.initial>['log']>;
};
type WorkspaceRecord = {
  id: string; title: string; domain?: string; ir: IR;
  provenance?: Provenance | null; sourceText?: string; meta?: Compilation | null;
};

export const S = {
  live: serverStatusMachine.initial(),
  catalog: PRESETS.map((ir): WorkspaceRecord => ({ id: ir.id, title: ir.title, domain: ir.domain, ir, provenance: { kind: 'reference_fixture' } })),
  custom: [] as WorkspaceRecord[],
  // True only when the server opted in to storing specs. Otherwise a spec the
  // user writes is never uploaded: it lives in this browser's localStorage.
  specsWritable: false,
  // Whether the browser kept the user's specs. `message` is shown when it did not.
  storage: { ok: true, message: null as string | null, skipped: 0 },
  specId: null as string | null,
  origin: 'preset',
  provenance: null as Provenance | null,
  base: null as IR | null,
  ir: null as IR | null,
  compiled: null as Compilation | null,
  result: null as CheckResult | null,
  question: null as ReturnType<typeof findDistinguishingQuestion>,
  notes: [] as RevisionNote[],
  receipt: null as Receipt | null,
  undo: [] as Snapshot[],
  sel: null as string | null,
  view: { source: canvasState.source, invId: canvasState.invId, path: canvasState.path, world: canvasState.world, step: canvasState.step },
  run: null as ReturnType<typeof replay> | null,
  // How the canvas draws the trace: on the spec's own system map ('map', when the IR carries a
  // diagram), as one card per step ('trace'), or marked on every explored state ('all').
  mode: canvasState.mode,
  playing: canvasState.playing,
  dockTab: canvasState.dockTab,
  fix: null as ReturnType<typeof fixMachine.initial> | null,
  back: backtranslateMachine.initial(),
  compare: compareMachine.initial(),
  draft: null as { clauses: IR['sourceClauses'] } | null,
  composer: composerMachine.initial(),
  overlay: null as string | null,
  handoffTab: overlayState.handoffTab,
  handoffView: overlayState.handoffView,
  // Which subpage is on screen, which top-bar menu is open, and the guarantee the evidence column shows.
  page: pageState.page,
  menu: pageState.menu,
  sheet: pageState.sheet,
  adding: pageState.adding,
  focus: null as string | null,
};

export function activeIR(): IR {
  if (!S.ir) throw new Error('No specification is loaded.');
  return S.ir;
}

export function activeResult() {
  if (!S.result?.ok) throw new Error('No checked model is loaded.');
  return S.result;
}

const listeners = new Set<(scope: string) => void>();
export const subscribe = (fn: (scope: string) => void) => listeners.add(fn);
export const emit = (scope = 'all') => { for (const fn of listeners) fn(scope); };

// --- derived helpers -----------------------------------------------------------

export const formalSig = (ir: IR) => JSON.stringify([ir.actions.map((a) => [a.id, a.guardExpr, a.effects]), ir.invariants.map((v) => [v.id, v.expr])]);
export const configSig = (ir: IR) => JSON.stringify([ir.params.map((p) => p.value), ir.assumptions.map((a) => a.defaultState), ir.depth, formalSig(ir)]);
export const backSig = (ir: IR = activeIR(), specId = S.specId) => `${specId ?? ''}|${configSig(ir)}`;
export const specText = (ir: IR) => ir.sourceClauses.map((c) => renderClause(ir, c.text)).join('\n');
export const openAssumptions = () => activeIR().assumptions.filter((a) => a.defaultState === 'unknown');
export const allSpecs = () => [
  ...S.catalog.map((p) => ({ id: p.id, title: p.title, domain: p.domain, tagline: p.ir.tagline, origin: p.id.startsWith('custom_') ? 'saved' : 'preset' })),
  ...S.custom.map((c) => ({ id: c.id, title: c.title, tagline: 'Your spec', group: 'custom', origin: 'custom' })),
];

const isAlreadyProven = () => Boolean(S.result?.ok && S.result.verdict === 'proven' && S.result.complete && !S.result.hasEvalErrors);

/** Worst verdict among the invariants attached to a clause, plus what else hangs off it. */
export function clauseStatus(clauseId: string) {
  const invs = (S.result?.invariants ?? []).filter((v) => v.clauseId === clauseId);
  const order = { broken: 6, error: 5, ambiguous: 4, incomplete: 3, bounded: 2, proven: 1 };
  let status: Verdict | null = null;
  for (const v of invs) if (!status || (order[v.status] ?? 0) > (order[status] ?? 0)) status = v.status;
  return {
    status,
    invariants: invs,
    open: activeIR().assumptions.some((a) => a.clauseId === clauseId && a.defaultState === 'unknown'),
    unsupported: activeIR().unsupportedClauses.find((u) => u.clauseId === clauseId) ?? null,
    actions: activeIR().actions.filter((a) => a.clauseId === clauseId),
  };
}

// --- machine dispatch & side-effect runners ------------------------------------

let backReqId = 0;
let backAbort: AbortController | null = null;
let plainReqId = 0;
let plainAbort: AbortController | null = null;
let fixReqId = 0;
let fixAbort: AbortController | null = null;
let searchTimer: ReturnType<typeof setTimeout> | null = null;
let formalizeReqId = 0;
let formalizeAbort: AbortController | null = null;
let playTimer: ReturnType<typeof setInterval> | null = null;

function stopPlayTimer() {
  if (playTimer) clearInterval(playTimer);
  playTimer = null;
}

function startPlayTimer() {
  stopPlayTimer();
  playTimer = setInterval(() => {
    if (!S.run) { dispatchCanvas({ type: 'PLAY_STOP' }); emit('canvas'); return; }
    const { changed } = dispatchCanvas({ type: 'PLAY_TICK', maxStep: S.run.steps.length - 1 });
    if (changed) emit('canvas');
  }, 950);
}

function abortFixEffect() {
  fixReqId++;
  if (searchTimer) { clearTimeout(searchTimer); searchTimer = null; }
  fixAbort?.abort();
  fixAbort = null;
}

function abortBackEffect() {
  backReqId++;
  backAbort?.abort();
  backAbort = null;
}

function abortPlainEffect() {
  plainReqId++;
  plainAbort?.abort();
  plainAbort = null;
}

function abortFormalizeEffect() {
  formalizeReqId++;
  formalizeAbort?.abort();
  formalizeAbort = null;
}

function syncCanvas() {
  S.view = {
    source: canvasState.source,
    invId: canvasState.invId,
    path: canvasState.path,
    world: canvasState.world,
    step: canvasState.step,
  };
  S.mode = canvasState.mode;
  S.playing = canvasState.playing;
  S.dockTab = canvasState.dockTab;
}

function syncOverlay() {
  S.overlay = overlayState.kind === 'closed' ? null : overlayState.kind;
  S.handoffTab = overlayState.handoffTab;
  S.handoffView = overlayState.handoffView;
}

function runEffects(effects: { type: string }[], { deferFetchBack = false } = {}) {
  let pendingFetchBack = false;
  for (const eff of effects) {
    if (eff.type === 'abortFix') abortFixEffect();
    else if (eff.type === 'abortBack') abortBackEffect();
    else if (eff.type === 'abortPlain') abortPlainEffect();
    else if (eff.type === 'abortFormalize') abortFormalizeEffect();
    else if (eff.type === 'stopPlayTimer') stopPlayTimer();
    else if (eff.type === 'startPlayTimer') startPlayTimer();
    else if (eff.type === 'fetchBack') {
      if (deferFetchBack) pendingFetchBack = true;
      else fetchBack();
    } else if (eff.type === 'cancelFormalizeIfBusy') {
      if (S.composer.busy) dispatchComposer({ type: 'CANCEL_FORMALIZE' });
    } else if (eff.type === 'clearComposerError') {
      dispatchComposer({ type: 'CLEAR_ERROR' });
    }
  }
  return { pendingFetchBack };
}

function dispatchCanvas(event: Parameters<typeof canvasMachine.step>[1]) {
  const out = canvasMachine.step(canvasState, event);
  canvasState = out.state;
  syncCanvas();
  runEffects(out.effects);
  return out;
}

function dispatchFix(event: Parameters<typeof fixMachine.step>[1]) {
  const cur = S.fix ?? fixMachine.initial();
  const out = fixMachine.step(cur, event);
  S.fix = out.state.status === 'idle' ? null : out.state;
  runEffects(out.effects);
  return out;
}

function dispatchBack(event: Parameters<typeof backtranslateMachine.step>[1], opts = {}) {
  const out = backtranslateMachine.step(S.back, event);
  S.back = out.state;
  const eff = runEffects(out.effects, opts);
  return { ...out, ...eff };
}

function dispatchCompare(event: Parameters<typeof compareMachine.step>[1]) {
  const out = compareMachine.step(S.compare, event);
  S.compare = out.state;
  runEffects(out.effects);
  return out;
}

function dispatchComposer(event: Parameters<typeof composerMachine.step>[1]) {
  const out = composerMachine.step(S.composer, event);
  S.composer = out.state;
  runEffects(out.effects);
  return out;
}

function dispatchOverlay(event: Parameters<typeof overlayMachine.step>[1]) {
  const out = overlayMachine.step(overlayState, event);
  overlayState = out.state;
  syncOverlay();
  runEffects(out.effects);
  return out;
}

function dispatchPage(event: Parameters<typeof pageMachine.step>[1]) {
  const out = pageMachine.step(pageState, event);
  pageState = out.state;
  S.page = pageState.page;
  S.menu = pageState.menu;
  S.sheet = pageState.sheet;
  S.adding = pageState.adding;
  return out;
}

// --- recompute -------------------------------------------------------------------

function defaultWorld() {
  const w: Record<string, boolean> = {};
  for (const a of activeIR().assumptions) w[a.id] = a.defaultState === 'yes' ? true : a.defaultState === 'no' ? false : a.lean !== false;
  return w;
}

function refocus() {
  dispatchCanvas({
    type: 'RECOMPUTE',
    result: S.result,
    question: S.question,
    defaultWorld: S.result?.ok ? defaultWorld() : {},
    openAssumptionIds: S.result?.ok ? openAssumptions().map((a) => a.id) : [],
  });
}

function rerun() {
  if (!S.result?.ok) { S.run = null; return; }
  S.run = replay(activeIR(), {}, S.view.world, S.view.path);
  dispatchCanvas({ type: 'SYNC_RUN', run: S.run });
}

function recompute() {
  S.result = verify(S.ir);
  S.question = S.result.ok ? findDistinguishingQuestion(activeIR(), {}, S.result) : null;
  refocus();
  syncFocus();
  rerun();
}

/**
 * The guarantee the evidence column shows. It stays on the one the reader chose for as long as
 * that guarantee exists; otherwise it opens on the first that is violated, then the first that
 * is ambiguous. Where that guarantee has a counterexample, the trace on screen is its own.
 */
function syncFocus() {
  const invs = S.result?.ok ? S.result.invariants : [];
  const cur = invs.find((v) => v.id === S.focus)
    ?? invs.find((v) => v.status === 'broken') ?? invs.find((v) => v.status === 'ambiguous')
    ?? invs.find((v) => v.status !== 'proven') ?? invs[0] ?? null;
  S.focus = cur?.id ?? null;
  if (cur?.counterexample && canvasState.source !== 'walk' && canvasState.invId !== cur.id) dispatchCanvas({ type: 'FOCUS_INVARIANT', inv: cur });
}

/** Record an undo point. Consecutive snapshots sharing a `mergeKey` (one drag of a value) collapse into the first. */
function snapshot(label: string, mergeKey: string | null = null) {
  if (mergeKey && S.undo[S.undo.length - 1]?.mergeKey === mergeKey) return;
  S.undo.push({ label, mergeKey, ir: cloneIR(activeIR()), notes: S.notes.map((n) => ({ ...n })) });
  if (S.undo.length > 60) S.undo.shift();
}

function notifySpecMutated() {
  const sig = backSig(activeIR());
  dispatchCompare({ type: 'SPEC_CHANGED', currentSig: sig });
  const { pendingFetchBack } = dispatchBack({ type: 'SPEC_CHANGED', currentSig: sig, live: Boolean(S.live.live) }, { deferFetchBack: true });
  return pendingFetchBack;
}

function changed({ keepFix = false, keepReceipt = false } = {}) {
  if (!keepFix) dispatchFix({ type: 'INVALIDATE' });
  if (!keepReceipt) S.receipt = null;
  stopPlaying();
  const shouldRefetchBack = notifySpecMutated();
  recompute();
  emit();
  if (shouldRefetchBack) fetchBack();
}

// --- loading specs -----------------------------------------------------------------

export function loadSpec(id: string | null) {
  const preset = S.catalog.find((p) => p.id === id);
  const custom = S.custom.find((c) => c.id === id);
  const source = preset?.ir ?? custom?.ir;
  S.provenance = preset?.provenance ?? custom?.provenance ?? null;
  if (!source) return;
  dispatchFix({ type: 'INVALIDATE' });
  dispatchCompare({ type: 'LOAD_SPEC' });
  const { pendingFetchBack } = dispatchBack({ type: 'LOAD_SPEC', live: Boolean(S.live.live) }, { deferFetchBack: true });
  S.specId = id;
  S.origin = preset ? 'preset' : 'custom';
  S.compiled = preset?.meta ?? custom?.meta ?? null;
  S.base = cloneIR(source);
  S.ir = cloneIR(source);
  S.notes = [];
  S.undo = [];
  S.receipt = null;
  S.sel = null;
  S.draft = null;
  S.focus = null;
  dispatchPage({ type: 'LOAD_SPEC' });
  dispatchCanvas({ type: 'LOAD_SPEC', hasDiagram: Boolean(activeIR().diagram) });
  recompute();
  emit();
  if (pendingFetchBack) fetchBack();
}

export function resetSpec() { loadSpec(S.specId); }

export function undo() {
  const snap = S.undo.pop();
  if (!snap) return;
  S.ir = snap.ir;
  S.notes = snap.notes;
  changed();
}

const SESSION_ONLY = 'This browser could not save your specs (storage is full or blocked). They stay open in this tab only and will be gone after a reload.';

/** Write the user's specs to localStorage. A failure is said out loud, never swallowed. */
function persistCustom() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(S.custom));
    if (!S.storage.ok) { S.storage = { ...S.storage, ok: true, message: null }; emit('notice'); }
    return true;
  } catch {
    S.storage = { ...S.storage, ok: false, message: SESSION_ONLY };
    emit('notice');
    return false;
  }
}

/** One stored entry -> a workspace record, or null when it is unusable. Throws on malformed input. */
function restoreRecord(input: unknown): WorkspaceRecord | null {
  if (!input || typeof input !== 'object') return null;
  const item = input as Partial<WorkspaceRecord>;
  const ir = normalizeIR(item?.ir);
  if (!validateIR(ir).ok) return null;
  const meta = item.meta && typeof item.meta === 'object' ? item.meta : null;
  const provenance = item.provenance && typeof item.provenance === 'object' ? item.provenance
    : meta?.via === 'claude' ? { kind: 'live_generated' as const, model: meta.model as string | undefined, prompt: item.sourceText, passes: meta.passes as number | undefined } : null;
  return { id: ir.id, title: ir.title, ir: ir as IR, sourceText: String(item.sourceText ?? ''), meta, provenance };
}

/** Restore the user's specs. Each entry stands alone: a corrupt one is skipped, not fatal. */
function restoreCustom() {
  let raw = null;
  try { raw = JSON.parse(localStorage.getItem(STORE_KEY) ?? 'null'); } catch { raw = null; }
  if (!Array.isArray(raw)) return;
  let skipped = 0;
  for (const item of raw) {
    let rec = null;
    try { rec = restoreRecord(item); } catch { rec = null; }
    if (!rec) { skipped++; continue; }
    if (S.catalog.some((p) => p.id === rec.id) || S.custom.some((c) => c.id === rec.id)) continue;
    S.custom.push(rec);
  }
  if (skipped) {
    S.storage = { ...S.storage, skipped, message: `${skipped} saved ${skipped === 1 ? 'spec' : 'specs'} in this browser could not be read and ${skipped === 1 ? 'was' : 'were'} skipped.` };
    emit('notice');
  }
}

export function uniqueId(baseId: string, taken: Set<string>, maxLen = 48) {
  const base = String(baseId || 'custom_spec').slice(0, maxLen);
  let id = base;
  for (let n = 2; taken.has(id); n++) {
    const suffix = `_${n}`;
    id = `${base.slice(0, Math.max(1, maxLen - suffix.length))}${suffix}`;
  }
  return id;
}

function assignWorkspaceId(ir: { id: string }) {
  const taken = new Set([...S.catalog.map((p) => p.id), ...S.custom.map((c) => c.id)]);
  const id = uniqueId(ir.id || 'custom_spec', taken, 48);
  ir.id = id;
  return id;
}

export function removeCustom(id: string) {
  S.custom = S.custom.filter((c) => c.id !== id);
  persistCustom();
  if (S.specId === id) loadSpec(S.catalog[0].id); else emit();
}

// --- editing the configuration -----------------------------------------------------

export function setParam(name: string, value: number | boolean, { merge = null }: { merge?: string | null } = {}) {
  const p = activeIR().params.find((x) => x.name === name);
  if (!p || p.value === value) return;
  if (p.type === 'int' && (typeof value !== 'number' || !Number.isInteger(value) || value < p.min || value > p.max)) return;
  snapshot(`change ${p.label}`, merge);
  p.value = value;
  S.notes = S.notes.filter((n) => n.param !== name);
  changed();
}

export function setAssumption(id: string, value: Reading, via = 'card') {
  const a = activeIR().assumptions.find((x) => x.id === id);
  if (!a || a.defaultState === value) return;
  if (!S.result?.ok) return;
  const before = { ...S.result.counts };
  snapshot(`answer “${a.label}”`);
  a.defaultState = value;
  S.notes = S.notes.filter((n) => n.assumptionId !== id);
  if (value !== 'unknown') {
    S.notes.push({ kind: 'clarified', clauseId: a.clauseId, assumptionId: id, text: value === 'yes' ? a.yesLabel : a.noLabel });
  }
  dispatchFix({ type: 'INVALIDATE' });
  stopPlaying();
  const shouldRefetchBack = notifySpecMutated();
  recompute();
  S.receipt = value === 'unknown' ? null : {
    assumptionId: id, label: a.label, clauseId: a.clauseId, value, via,
    text: value === 'yes' ? a.yesLabel : a.noLabel,
    before, after: { ...S.result.counts }, ms: S.result.ms, states: S.result.statesExplored,
  };
  emit();
  if (shouldRefetchBack) fetchBack();
}

export function dismissReceipt() { S.receipt = null; emit(); }

export function setDepth(depth: number) {
  const d = Math.max(LIMITS.depthMin, Math.min(LIMITS.depthMax, depth));
  if (d === activeIR().depth) return;
  snapshot('change search depth');
  activeIR().depth = d;
  changed();
}

/** Add a user-written invariant. Returns { ok, errors }. */
export function addInvariant({ name, kind, expr }: Pick<InvariantDef, 'name' | 'kind' | 'expr'>) {
  const base = (name || 'custom').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 30) || 'custom';
  const id = uniqueId(`custom_${base}`, new Set(activeIR().invariants.map((v) => v.id)), 48);
  const candidate = cloneIR(activeIR());
  candidate.invariants.push({ id, name: name || 'Custom guarantee', kind, english: name || 'Custom guarantee', clauseId: '', expr, custom: true });
  const check = validateIR(candidate);
  if (!check.ok) return { ok: false as const, errors: check.errors.map((e) => e.message) };
  snapshot('add a guarantee');
  S.ir = candidate;
  canvasState = { ...canvasState, source: 'invariant', invId: id };
  S.focus = id;
  syncCanvas();
  changed();
  return { ok: true as const, id };
}

export function removeInvariant(id: string) {
  if (!activeIR().invariants.some((v) => v.id === id && v.custom)) return;
  snapshot('remove a guarantee');
  activeIR().invariants = activeIR().invariants.filter((v) => v.id !== id);
  changed();
}

// --- canvas ---------------------------------------------------------------------

export function selectClause(id: string) { S.sel = S.sel === id ? null : id; emit(); }

export function focusInvariant(id: string) {
  const inv = S.result?.invariants.find((v) => v.id === id);
  if (!inv) return false;
  S.sel = inv.clauseId || null;
  if (inv.counterexample) {
    dispatchCanvas({ type: 'FOCUS_INVARIANT', inv });
    rerun();
  }
  emit();
  return Boolean(inv.counterexample);
}

/** Show one guarantee in the evidence column, with its own counterexample as the trace on screen. */
export function selectGuarantee(id: string, { sheet = false } = {}) {
  const inv = S.result?.invariants.find((v) => v.id === id);
  if (!inv) return;
  S.focus = id;
  S.sel = null;
  if (sheet) dispatchPage({ type: 'OPEN_SHEET' });
  if (inv.counterexample) {
    dispatchCanvas({ type: 'FOCUS_INVARIANT', inv });
    rerun();
  }
  emit('canvas');
}

/** Preview one reading of the open question: the evidence column plays it without locking anything. */
export function previewReading(reading: string, { sheet = false } = {}) {
  const q = S.question;
  if (!q) return;
  const refocused = S.focus !== q.invariantId;
  S.focus = q.invariantId;
  const opened = sheet && dispatchPage({ type: 'OPEN_SHEET' }).changed;
  const { changed: moved } = dispatchCanvas({ type: 'SHOW_QUESTION_TRACE', question: q, reading });
  if (moved) {
    rerun();
    if (S.run) dispatchCanvas({ type: 'SET_STEP', step: S.run.steps.length - 1, maxStep: S.run.steps.length - 1 });
  }
  if (moved || refocused || opened) emit('canvas');
}

export function showQuestionTrace(reading: string | null = null) {
  const q = S.question;
  if (!q) return;
  const { changed: moved } = dispatchCanvas({ type: 'SHOW_QUESTION_TRACE', question: q, reading });
  if (!moved) return;
  rerun();
  if (S.run) {
    dispatchCanvas({ type: 'SET_STEP', step: S.run.steps.length - 1, maxStep: S.run.steps.length - 1 });
  }
  emit('canvas');
}

export function setStep(i: number) {
  if (!S.run) return;
  const { changed: moved } = dispatchCanvas({ type: 'SET_STEP', step: i, maxStep: S.run.steps.length - 1 });
  if (moved) emit('canvas');
}
export const stepBy = (d: number) => setStep(S.view.step + d);

export function stopPlaying() {
  dispatchCanvas({ type: 'PLAY_STOP' });
  stopPlayTimer();
}

export function togglePlay() {
  if (S.playing) {
    dispatchCanvas({ type: 'PLAY_STOP' });
    emit('canvas');
    return;
  }
  if (!S.run || S.run.steps.length < 2) return;
  const { changed: started } = dispatchCanvas({ type: 'PLAY_START', maxStep: S.run.steps.length - 1 });
  if (started) emit('canvas');
}

/** Take an action from the step currently shown, discarding any later steps. */
export function walk(actionId: string) {
  dispatchCanvas({ type: 'WALK', actionId });
  rerun();
  emit('canvas');
}

export function jumpTo(path: string[]) {
  dispatchCanvas({ type: 'JUMP_TO', path });
  rerun();
  emit('canvas');
}

export function restartWalk() { jumpTo([]); }

/** The canvas mode on screen: a spec without a diagram has no system map to draw, so it falls back to the trace. */
export const canvasMode = () => effectiveCanvasMode(S.mode, Boolean(S.ir?.diagram));

/** Switch between the system map, the trace on its own and the whole explored graph. */
export function setMode(mode: string) {
  const { changed: moved } = dispatchCanvas({ type: 'SET_MODE', mode, hasDiagram: Boolean(S.ir?.diagram) });
  if (moved) emit('canvas');
}

/** Switch between State diff and Walk manually in the dock under the scrubber. */
export function setDockTab(tab: string) {
  const { changed: moved } = dispatchCanvas({ type: 'SET_DOCK_TAB', tab });
  if (moved) emit('dock');
  return moved;
}

/** Open the whole explored graph on one step of the trace: that is where its branches are drawn. */
export function showBranches(step: number) {
  if (!S.run) return;
  dispatchCanvas({ type: 'SHOW_BRANCHES', step, maxStep: S.run.steps.length - 1 });
  emit('canvas');
}

export function backToTrace() {
  dispatchCanvas({ type: 'BACK_TO_TRACE' });
  refocus();
  rerun();
  emit('canvas');
}

export function setWorld(id: string, value: boolean) {
  dispatchCanvas({ type: 'SET_WORLD', id, value });
  rerun();
  if (S.run) {
    dispatchCanvas({ type: 'SET_STEP', step: S.run.steps.length - 1, maxStep: S.run.steps.length - 1 });
  }
  emit('canvas');
}

// --- fixes ------------------------------------------------------------------------

type Repair = NonNullable<ReturnType<typeof fixMachine.initial>['fix']>;
const englishOf = (fix: Repair) => fix.english || fix.changes.map((c) => c?.english).join(' ');

function decorateFix(fix: Repair, source: string) {
  return { ...fix, source: fix.source ?? source, english: englishOf(fix), label: fix.label || (fix.edits.length === 1 ? 'One-edit repair' : `${fix.edits.length}-edit repair`) };
}

export function searchFix() {
  const reqId = fixReqId + 1;
  const sig = backSig(activeIR());
  const { changed: started } = dispatchFix({ type: 'START_SEARCH', reqId, sig, alreadyProven: isAlreadyProven() });
  if (!started) return;
  fixReqId = reqId;
  emit();
  searchTimer = setTimeout(() => {
    searchTimer = null;
    if (reqId !== fixReqId || backSig(activeIR()) !== sig) return;
    const out = proposeFix(activeIR(), {}, { maxMs: 5000 });
    const currentSig = backSig(activeIR());
    const { changed: resolved } = out.found
      ? dispatchFix({
          type: 'RESOLVE_FOUND', reqId, currentSig,
          fix: decorateFix(out.fix, 'search'),
          alternatives: out.alternatives.map((f) => decorateFix(f, 'search')),
          tried: out.tried, ms: out.ms, rejected: [],
        })
      : dispatchFix({
          type: 'RESOLVE_NONE', reqId, currentSig,
          reason: out.reason, tried: out.tried, ms: out.ms, rejected: [],
        });
    if (resolved) emit();
  }, 40);
}

export async function askClaudeFix() {
  const reqId = fixReqId + 1;
  const sig = backSig(activeIR());
  const { changed: started } = dispatchFix({ type: 'START_CLAUDE', reqId, sig, alreadyProven: isAlreadyProven() });
  if (!started) return;
  fixReqId = reqId;
  const controller = new AbortController();
  fixAbort = controller;
  emit();
  const res = await post('/api/propose-fix', { ir: S.ir }, { signal: controller.signal });
  if (fixAbort === controller) fixAbort = null;
  if (res.aborted) return;
  const currentSig = backSig(activeIR());
  if (!res.ok) {
    const { changed: failed } = dispatchFix({ type: 'FAIL', reqId, currentSig, message: res.message });
    if (failed) emit();
    return;
  }
  const d = res.data;
  // Never trust the wire: re-verify here before offering anything.
  const verified = [d.fix, ...(d.alternatives ?? [])].filter(Boolean).filter((f) => {
    try {
      const r = verify(applyEdits(activeIR(), f.edits));
      return r.ok && r.verdict === 'proven' && r.complete && !r.hasEvalErrors;
    } catch { return false; }
  });
  const { changed: resolved } = verified.length
    ? dispatchFix({
        type: 'RESOLVE_FOUND', reqId, currentSig,
        fix: decorateFix(verified[0], 'claude'),
        alternatives: verified.slice(1).map((f) => decorateFix(f, 'claude')),
        proposals: d.proposals, rejected: d.rejected ?? [], model: d.model, ms: d.ms,
      })
    : dispatchFix({
        type: 'RESOLVE_NONE', reqId, currentSig,
        reason: d.reason, proposals: d.proposals ?? 0, rejected: d.rejected ?? [], model: d.model, ms: d.ms,
      });
  if (resolved) emit();
}

export function applyFix(fix: Repair) {
  if (!S.result?.ok) return;
  const before = { ...S.result.counts };
  snapshot(`apply fix “${fix.label}”`);
  for (const e of fix.edits) {
    const c = describeEdit(activeIR(), e);
    if (!c) continue;
    if (e.kind === 'assumption') {
      S.notes = S.notes.filter((n) => n.assumptionId !== e.id);
      S.notes.push({ kind: 'clarified', clauseId: c.clauseId, assumptionId: e.id, text: c.english.replace(/^Clarify:\s*/, '') });
    } else if (e.kind === 'param') {
      const p = activeIR().params.find((x) => x.name === e.name);
      if (!p) continue;
      S.notes = S.notes.filter((n) => n.param !== e.name);
      S.notes.push({ kind: 'amended', clauseId: c.clauseId, param: e.name, text: p.label, from: formatValue(p.value, p.unit), to: formatValue(e.value, p.unit) });
    } else {
      S.notes.push({ kind: 'amended', clauseId: c.clauseId, text: c.english, from: c.from, to: c.to, formal: true });
    }
  }
  S.ir = applyEdits(activeIR(), fix.edits);
  S.receipt = null;
  const shouldRefetchBack = notifySpecMutated();
  dispatchCanvas({ type: 'BACK_TO_TRACE' });
  recompute();
  dispatchFix({ type: 'APPLY', fix, before, after: { ...S.result.counts }, verdict: S.result.verdict });
  emit();
  if (shouldRefetchBack) fetchBack();
}

// --- live Claude features ----------------------------------------------------------

export async function refreshStatus(demoToken: string | null = null) {
  const st = await getStatus(demoToken);
  const prev = normalizeServerStatus(S.live);
  S.live = serverStatusMachine.transition(prev, {
    type: 'RECEIVED',
    reachable: Boolean(st.reachable),
    live: Boolean(st.live),
    model: st.model ?? null,
    limits: st.limits ?? null,
  });
  const { pendingFetchBack } = dispatchBack(
    { type: 'LIVE_CHANGED', live: S.live.live, currentSig: S.ir ? backSig(activeIR()) : null },
    { deferFetchBack: true },
  );
  emit();
  if (pendingFetchBack) fetchBack();
}

export function toggleBack() {
  const { pendingFetchBack } = dispatchBack(
    { type: 'TOGGLE', currentSig: backSig(activeIR()), live: Boolean(S.live.live) },
    { deferFetchBack: true },
  );
  emit();
  if (pendingFetchBack) fetchBack();
}

export async function fetchBack() {
  abortBackEffect();
  const reqId = backReqId;
  const sig = backSig(activeIR());
  dispatchBack({ type: 'FETCH_START', reqId, sig, live: Boolean(S.live.live) });
  if (!S.live.live) { emit(); return; }
  const controller = new AbortController();
  backAbort = controller;
  emit();
  const res = await post('/api/backtranslate', { ir: S.ir }, { signal: controller.signal });
  if (backAbort === controller) backAbort = null;
  if (res.aborted) return;
  const currentSig = backSig(activeIR());
  const { changed: updated } = res.ok
    ? dispatchBack({
        type: 'FETCH_SUCCESS', reqId, sig, currentSig,
        items: res.data.items, missing: res.data.missing ?? [], model: res.data.model,
      })
    : dispatchBack({
        type: 'FETCH_ERROR', reqId, sig, currentSig, error: res.message,
      });
  if (updated) emit();
}

export async function askPlain() {
  const reqId = plainReqId + 1;
  const sig = backSig(activeIR());
  dispatchCompare({ type: 'ASK_START', reqId, sig });
  plainReqId = reqId;
  const controller = new AbortController();
  plainAbort = controller;
  emit('overlay');
  const res = await post('/api/naive-check', { ir: S.ir, mode: 'review' }, { signal: controller.signal });
  if (plainAbort === controller) plainAbort = null;
  if (res.aborted) return;
  const currentSig = backSig(activeIR());
  const { changed: updated } = res.ok
    ? dispatchCompare({
        type: 'ASK_SUCCESS', reqId, sig, currentSig,
        text: res.data.text, prompt: res.data.prompt,
        meta: { model: res.data.model, ms: res.data.ms, usage: res.data.usage, truncated: res.data.truncated },
      })
    : dispatchCompare({
        type: 'ASK_ERROR', reqId, sig, currentSig, error: res.message,
      });
  if (updated) emit('overlay');
}

// --- composer & formalization ------------------------------------------------------

export function setComposerMode(mode: string) {
  const { changed: updated } = dispatchComposer({ type: 'SET_MODE', mode });
  if (updated) emit('overlay');
}

export function setComposerText(text: string, { emitChange = false } = {}) {
  const { changed: updated } = dispatchComposer({ type: 'SET_TEXT', text });
  if (updated && emitChange) emit('overlay');
}

export function setComposerJson(json: string, { emitChange = false } = {}) {
  const { changed: updated } = dispatchComposer({ type: 'SET_JSON', json });
  if (updated && emitChange) emit('overlay');
}

export function prefillComposer({ mode, text, json }: {mode?: string, text?: string, json?: string}) {
  const { changed: updated } = dispatchComposer({ type: 'PREFILL', mode, text, json });
  if (updated) emit('overlay');
}

export function applyComposerUpload({ text = null, error = null }: { text?: string | null; error?: string | null }) {
  dispatchComposer(error ? { type: 'UPLOAD_ERROR', error } : { type: 'UPLOAD_OK', text: text ?? '' });
  emit('overlay');
}

export function cancelFormalize() {
  const { changed: cancelled } = dispatchComposer({ type: 'CANCEL_FORMALIZE' });
  if (cancelled) emit('overlay');
}

export async function formalize(text: string) {
  const spec = text.trim();
  const reqId = formalizeReqId + 1;
  dispatchComposer({ type: 'START_FORMALIZE', reqId, startedAt: Date.now() });
  formalizeReqId = reqId;
  const controller = new AbortController();
  formalizeAbort = controller;
  emit('overlay');
  const res = await post('/api/formalize', { spec }, { signal: controller.signal });
  if (formalizeAbort === controller) formalizeAbort = null;
  if (reqId !== formalizeReqId) return;
  if (res.ok && res.data?.ok) {
    const d = res.data;
    const ir = normalizeIR(d.ir);
    const gate = runGate(ir, { sourceText: spec });
    if (!gate.ok) {
      dispatchComposer({
        type: 'FAIL_FORMALIZE', reqId,
        error: 'The server returned a model that does not pass the local gate. Nothing was loaded.',
        diagnostics: gate.diagnostics, log: null,
      });
      emit('overlay');
      return;
    }
    const provenance: Provenance = {
      kind: 'live_generated', prompt: spec, model: d.model, generatedAt: new Date().toISOString(),
      passes: d.passes, usage: d.usage, faithfulnessAudit: d.faithfulnessProbe,
      ...(d.roundTripCheck ? { roundTripCheck: d.roundTripCheck } : {}),
      specTeeth: d.specTeeth,
    };
    const id = assignWorkspaceId(ir);
    const meta = {
      model: d.model, passes: d.passes, acceptedPass: d.acceptedPass, repairLog: d.repairLog,
      abstained: d.abstained, omitted: uncoveredSentences(ir, spec),
      ms: d.ms, diagnostics: d.diagnostics, via: 'claude',
    };
    const record = { id, title: ir.title, domain: ir.domain, provenance, ir: ir as IR };
    // The prompt and model are the user's own work. They are uploaded only to a
    // server that opted in to storing specs; by default they stay in this browser.
    let onServer = false;
    if (S.specsWritable) {
      dispatchComposer({ type: 'ENTER_SAVING', reqId });
      formalizeAbort = controller;
      const saved = await post('/api/specs', record, { signal: controller.signal });
      onServer = saved.ok && saved.data?.persisted === 'disk';
      if (reqId !== formalizeReqId) {
        if (onServer) S.catalog.push({ ...record, meta });
        emit();
        return;
      }
      formalizeAbort = null;
    }
    if (onServer) S.catalog.push({ ...record, meta });
    else {
      S.custom.push({ ...record, meta, sourceText: spec });
      persistCustom();
    }
    dispatchComposer({ type: 'COMPLETE_FORMALIZE', reqId });
    dispatchOverlay({ type: 'CLOSE' });
    loadSpec(id);
    return;
  }
  dispatchComposer({
    type: 'FAIL_FORMALIZE', reqId,
    error: res.aborted ? null : res.message,
    diagnostics: res.data?.diagnostics ?? null,
    log: res.data?.repairLog ?? null,
  });
  emit('overlay');
}

/** Offline path: load a hand-written IR document through the same gate. */
export function loadIRJson(text: string) {
  if (S.composer.busy) return;
  let raw;
  try { raw = JSON.parse(text); } catch (e) {
    dispatchComposer({ type: 'LOAD_JSON_ERROR', error: `Not valid JSON: ${e instanceof Error ? e.message : String(e)}`, diagnostics: null });
    emit('overlay');
    return;
  }
  const ir = normalizeIR(raw);
  const gate = runGate(ir);
  if (!gate.ok) {
    dispatchComposer({
      type: 'LOAD_JSON_ERROR',
      error: 'This model does not pass the deterministic gate. Nothing was loaded.',
      diagnostics: gate.diagnostics,
    });
    emit('overlay');
    return;
  }
  if (!ir.id.startsWith('custom_')) ir.id = `custom_${ir.id}`.slice(0, 48);
  const id = assignWorkspaceId(ir);
  S.custom.push({ id, title: ir.title, ir: ir as IR, sourceText: specText(ir as IR), meta: { via: 'json', diagnostics: gate.diagnostics } });
  persistCustom();
  dispatchComposer({ type: 'LOAD_JSON_OK' });
  dispatchOverlay({ type: 'CLOSE' });
  loadSpec(id);
}

// --- clause editor -----------------------------------------------------------------

export function startDraft() {
  S.draft = { clauses: activeIR().sourceClauses.map((c) => ({ id: c.id, text: renderClause(activeIR(), c.text) })) };
  emit();
}
export function cancelDraft() { S.draft = null; emit(); }
export function updateDraftClause(index: number, text: string) {
  if (!S.draft?.clauses[index]) return;
  S.draft.clauses[index].text = text;
}
export function addDraftClause() {
  if (!S.draft) return;
  S.draft.clauses.push({ id: `n${S.draft.clauses.length}`, text: '' });
  emit();
}
export function deleteDraftClause(index: number) {
  if (!S.draft || index < 0 || index >= S.draft.clauses.length) return;
  S.draft.clauses.splice(index, 1);
  emit();
}
export const draftText = () => (S.draft?.clauses ?? []).map((c) => c.text.trim()).filter(Boolean).join('\n');

/**
 * Rewrite the rules: the New spec sheet opens holding the current sentences. Nothing about the
 * spec on screen changes until a new one has been drafted and checked; cancelling leaves it as it is.
 */
export function editRules() {
  startDraft();
  const text = draftText();
  S.draft = null;
  prefillComposer({ mode: 'english', text });
  openOverlay('composer');
}

/** Go to the sentence a rule came from: the Spec page, with that clause marked for the document to show. */
export function jumpToClause(clauseId: string) {
  S.sel = clauseId;
  dispatchOverlay({ type: 'CLOSE' });
  dispatchPage({ type: 'GO', page: 'spec' });
  if (S.view.source === 'walk' && S.result?.ok) {
    dispatchCanvas({ type: 'BACK_TO_TRACE' });
    refocus();
    syncFocus();
    rerun();
  }
  emit();
}

// --- pages, menus, sheet -------------------------------------------------------------

/** Go to a subpage. Leaving the Diagram mid-walk puts the selected guarantee's own trace back on screen. */
export function setPage(page: string) {
  const { changed: closedOverlay } = dispatchOverlay({ type: 'CLOSE' });
  const { changed: moved } = dispatchPage({ type: 'GO', page });
  if (!moved && !closedOverlay) return;
  if (S.page === 'spec' && S.view.source === 'walk' && S.result?.ok) {
    dispatchCanvas({ type: 'BACK_TO_TRACE' });
    refocus();
    syncFocus();
    rerun();
  }
  emit();
}

export function toggleMenu(menu: string) {
  if (dispatchPage({ type: 'TOGGLE_MENU', menu }).changed) emit('top');
}

export function closeMenu() {
  if (dispatchPage({ type: 'CLOSE_MENU' }).changed) emit('top');
}

export function closeSheet() {
  if (dispatchPage({ type: 'CLOSE_SHEET' }).changed) emit('sheet');
}

/** Open or close the form for a guarantee of the reader's own, at the end of the Guarantees. */
export function setAdding(open: boolean) {
  dispatchOverlay({ type: 'CLOSE' });
  dispatchPage({ type: 'GO', page: 'spec' });
  dispatchPage({ type: 'SET_ADDING', open });
  emit();
}

/** Drop a proposed fix without applying it. */
export function discardFix() {
  if (dispatchFix({ type: 'INVALIDATE' }).changed) emit();
}

// --- overlays ----------------------------------------------------------------------

export function openOverlay(name: string) {
  dispatchPage({ type: 'CLOSE_MENU' });
  dispatchPage({ type: 'CLOSE_SHEET' });
  const { changed: opened } = dispatchOverlay({ type: 'OPEN', name });
  if (opened || S.overlay === name) emit('overlay');
}

export function closeOverlay() {
  const { changed: closed } = dispatchOverlay({ type: 'CLOSE' });
  if (closed) emit('overlay');
}

export function setHandoffTab(tab: string) {
  const { changed: updated } = dispatchOverlay({ type: 'SET_HANDOFF_TAB', tab });
  if (updated) emit('overlay');
}

export function setHandoffView(view: string) {
  const { changed: updated } = dispatchOverlay({ type: 'SET_HANDOFF_VIEW', view });
  if (updated) emit('overlay');
}

/**
 * Lay the server's records over the built-in catalog by id. A server record
 * replaces the built-in with the same id and new ones are added, so a server
 * that holds one saved spec never hides the other examples.
 */
export function mergeCatalog(builtIn: WorkspaceRecord[], records: unknown) {
  const byId = new Map(builtIn.map((r) => [r.id, r]));
  const order: string[] = [];
  for (const r of Array.isArray(records) ? records : []) {
    let ok = false;
    try { ok = !!r && typeof r.id === 'string' && validateIR(r.ir).ok; } catch { ok = false; }
    if (!ok) continue;
    if (!order.includes(r.id)) order.push(r.id);
    byId.set(r.id, r);
  }
  return [...order, ...builtIn.map((r) => r.id).filter((id) => !order.includes(id))].map((id) => byId.get(id)!);
}

export async function init(demoToken: string | null = null) {
  const { specs, writable } = await getSpecs();
  S.specsWritable = writable === true;
  S.catalog = mergeCatalog(S.catalog, specs);
  restoreCustom();
  loadSpec(S.catalog[0].id);
  refreshStatus(demoToken);
}
