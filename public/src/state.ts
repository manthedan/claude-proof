export { CANVAS_MODES, isBackStale, isCompareStale } from './machines.ts';
import {
  activeIR, snapshot, S, changed, dispatchFix, stopPlaying, notifySpecMutated, recompute, emit,
  fetchBack, dispatchCanvas, rerun, dispatchPage, refocus, prefillComposer, dispatchOverlay, syncFocus,
} from './workspace-state.ts';
import type { Reading } from '../shared/types.ts';
import { LIMITS, renderClause } from '../shared/ir.ts';
import { effectiveCanvasMode } from './machines.ts';
export {
  S, activeIR, activeResult, subscribe, emit, formalSig, configSig, backSig, specText, openAssumptions,
  allSpecs, loadSpec, resetSpec, undo, uniqueId, removeCustom, addInvariant, stopPlaying, searchFix,
  askClaudeFix, applyFix, refreshStatus, toggleBack, fetchBack, askPlain, setComposerMode,
  setComposerText, setComposerJson, prefillComposer, applyComposerUpload, cancelFormalize, formalize,
  loadIRJson, mergeCatalog, init,
} from './workspace-state.ts';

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

export function setDepth(depth: number) {
  const d = Math.max(LIMITS.depthMin, Math.min(LIMITS.depthMax, depth));
  if (d === activeIR().depth) return;
  snapshot('change search depth');
  activeIR().depth = d;
  changed();
}

export function removeInvariant(id: string) {
  if (!activeIR().invariants.some((v) => v.id === id && v.custom)) return;
  snapshot('remove a guarantee');
  activeIR().invariants = activeIR().invariants.filter((v) => v.id !== id);
  changed();
}

// --- canvas ---------------------------------------------------------------------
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

export function setStep(i: number) {
  if (!S.run) return;
  const { changed: moved } = dispatchCanvas({ type: 'SET_STEP', step: i, maxStep: S.run.steps.length - 1 });
  if (moved) emit('canvas');
}
export const stepBy = (d: number) => setStep(S.view.step + d);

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

/**
 * Rewrite the rules: the New spec sheet opens holding the current sentences. Nothing about the
 * spec on screen changes until a new one has been drafted and checked; cancelling leaves it as it is.
 */
export function editRules() {
  const ir = activeIR();
  const text = ir.sourceClauses.map(clause => renderClause(ir, clause.text).trim()).filter(Boolean).join('\n');
  prefillComposer({ mode: 'english', text });
  openOverlay('composer');
}

function restoreSelectedTrace() {
  if (S.view.source === 'walk' && S.result?.ok) {
    dispatchCanvas({ type: 'BACK_TO_TRACE' });
    refocus();
    syncFocus();
    rerun();
  }
}

/** Go to the sentence a rule came from: the Spec page, with that clause marked for the document to show. */
export function jumpToClause(clauseId: string) {
  S.sel = clauseId;
  dispatchOverlay({ type: 'CLOSE' });
  dispatchPage({ type: 'GO', page: 'spec' });
  restoreSelectedTrace();
  emit();
}

// --- pages, menus, sheet -------------------------------------------------------------

/** Go to a subpage. Leaving the Diagram mid-walk puts the selected guarantee's own trace back on screen. */
export function setPage(page: string) {
  const { changed: closedOverlay } = dispatchOverlay({ type: 'CLOSE' });
  const { changed: moved } = dispatchPage({ type: 'GO', page });
  if (!moved && !closedOverlay) return;
  if (S.page === 'spec') restoreSelectedTrace();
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
