export { CANVAS_MODES, isBackStale, isCompareStale, isZ3Current } from './machines.ts';
export { uniqueId, mergeCatalog } from './storage.ts';
export type { EffectiveVerdict } from './verdict.ts';
import {
  canvasMachine, overlayMachine, pageMachine, shellMachine, composerMachine, serverStatusMachine, fixMachine,
  backtranslateMachine, compareMachine, z3Machine, isZ3Current, normalizeServerStatus, effectiveCanvasMode, effectiveDockTab,
} from './machines.ts';
import {
  SESSION_ONLY, uniqueId, mergeCatalog, saveCustomRecords, loadCustomRecords, buildFormalizeRecord, mergeDoneMetadata,
  type Compilation, type WorkspaceRecord,
} from './storage.ts';
import { receiptHasDisagreement, resolveInvStatus, resolveEffectiveVerdict, type EffectiveVerdict } from './verdict.ts';
import type { IR, Reading, CheckedModel, Provenance, CheckResult, InvariantDef, InvariantVerdict, Diagnostic } from '../shared/types.ts';
import { PRESETS } from '../shared/presets/index.ts';
import { findDistinguishingQuestion, replay, verify, proposeFix, applyEdits, isProvenSound } from '../shared/solver.ts';
import { LIMITS, renderClause, cloneIR, normalizeIR, validateIR } from '../shared/ir.ts';
import { post, postStream, getStatus, getSpecs, reqSlot } from './api.ts';
import { statusOf, storedResult, listSpecs } from './shell.ts';
import { notesAfterFix, type RevisionNote } from './notes.ts';
import { runGate, uncoveredSentences } from '../shared/gate.ts';

let canvasState = canvasMachine.initial(), overlayState = overlayMachine.initial(), pageState = pageMachine.initial(), shellState = shellMachine.initial();
let searchTimer: ReturnType<typeof setTimeout> | null = null, playTimer: ReturnType<typeof setInterval> | null = null, z3Timer: ReturnType<typeof setTimeout> | null = null;

type Snapshot = { label: string; mergeKey: string | null; ir: IR; notes: RevisionNote[] };
type Receipt = { assumptionId: string; label: string; clauseId: string; value: Reading; via: string; text: string; before: CheckedModel['counts']; after: CheckedModel['counts']; ms: number; states: number };
type Repair = NonNullable<ReturnType<typeof fixMachine.initial>['fix']>;

export const S = {
  live: serverStatusMachine.initial(),
  catalog: PRESETS.map((ir): WorkspaceRecord => ({ id: ir.id, title: ir.title, domain: ir.domain, ir, provenance: { kind: 'reference_fixture' } })),
  custom: [] as WorkspaceRecord[], specsWritable: false,
  storage: { ok: true, message: null as string | null, skipped: 0 },
  specId: null as string | null, origin: 'preset', provenance: null as Provenance | null,
  base: null as IR | null, ir: null as IR | null, compiled: null as Compilation | null,
  result: null as CheckResult | null, question: null as ReturnType<typeof findDistinguishingQuestion>,
  notes: [] as RevisionNote[], receipt: null as Receipt | null, undo: [] as Snapshot[],
  sel: null as string | null, focus: null as string | null,
  view: { source: canvasState.source, invId: canvasState.invId, path: canvasState.path, world: canvasState.world, step: canvasState.step },
  run: null as ReturnType<typeof replay> | null, mode: canvasState.mode, playing: canvasState.playing, dockTab: canvasState.dockTab,
  fix: null as ReturnType<typeof fixMachine.initial> | null,
  back: backtranslateMachine.initial(), compare: compareMachine.initial(), composer: composerMachine.initial(), z3: z3Machine.initial(),
  overlay: null as string | null, handoffTab: overlayState.handoffTab, handoffView: overlayState.handoffView,
  page: pageState.page, menu: pageState.menu, sheet: pageState.sheet, adding: pageState.adding,
  shell: shellState.view, drawer: shellState.drawer, editing: shellState.editing,
};

const requireState = <T>(v: T | null | undefined, msg: string): T => {
  if (!v) throw new Error(msg);
  return v;
};
export const activeIR = () => requireState(S.ir, 'No specification is loaded.');
export const activeResult = () => requireState(S.result?.ok ? S.result : null, 'No checked model is loaded.');

const listeners = new Set<(scope: string) => void>();
export const subscribe = (fn: (scope: string) => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
export const emit = (scope = 'all') => listeners.forEach((fn) => fn(scope));
const emitIf = (changed: boolean, scope = 'all') => { if (changed) emit(scope); };
export const formalSig = (ir: IR) => JSON.stringify([ir.actions.map((a) => [a.id, a.guardExpr, a.effects]), ir.invariants.map((v) => [v.id, v.expr])]);
export const configSig = (ir: IR) => JSON.stringify([ir.params.map((p) => p.value), ir.assumptions.map((a) => a.defaultState), ir.depth, formalSig(ir)]);
export const backSig = (ir: IR = activeIR(), specId = S.specId) => `${specId ?? ''}|${configSig(ir)}`;
export const specText = (ir: IR) => ir.sourceClauses.map((c) => renderClause(ir, c.text)).join('\n');
export const openAssumptions = () => activeIR().assumptions.filter((a) => a.defaultState === 'unknown');
export const allSpecs = () => listSpecs(S.custom, S.catalog, S.specId);
export const hasSpec = (id: string | null) => [...S.catalog, ...S.custom].some((r) => r.id === id);

const backSlot = reqSlot(emit), plainSlot = reqSlot(emit), formalizeSlot = reqSlot(emit);
const z3Slot = reqSlot(emit, () => {
  if (z3Timer) clearTimeout(z3Timer);
  z3Timer = null;
});
const fixSlot = reqSlot(emit, () => {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = null;
});
const stopPlayTimer = () => {
  if (playTimer) clearInterval(playTimer);
  playTimer = null;
};
const startPlayTimer = () => {
  stopPlayTimer();
  playTimer = setInterval(() => {
    if (!S.run) {
      dCanvas({ type: 'PLAY_STOP' });
      return emit('canvas');
    }
    emitIf(dCanvas({ type: 'PLAY_TICK', maxStep: S.run.steps.length - 1 }).changed, 'canvas');
  }, 950);
};

function runEffects(effects: { type: string }[], { deferFetchBack = false } = {}) {
  let pendingFetchBack = false;
  const fx: Record<string, () => void> = {
    abortFix: () => fixSlot.abort(), abortBack: () => backSlot.abort(), abortPlain: () => plainSlot.abort(),
    abortFormalize: () => formalizeSlot.abort(), abortZ3: () => z3Slot.abort(), stopPlayTimer, startPlayTimer,
    fetchBack: () => { if (deferFetchBack) pendingFetchBack = true; else void fetchBack(); },
    cancelFormalizeIfBusy: () => { if (S.composer.busy) dComposer({ type: 'CANCEL_FORMALIZE' }); },
    clearComposerError: () => { dComposer({ type: 'CLEAR_ERROR' }); },
  };
  for (const { type } of effects) fx[type]?.();
  return { pendingFetchBack };
}

const dispatcher = <St, Ev>(
  machine: { step(state: St, event: Ev): { state: St; effects: { type: string }[]; changed: boolean } },
  get: () => St, set: (next: St) => void,
) => (event: Ev, opts?: { deferFetchBack?: boolean }) => {
  const out = machine.step(get(), event);
  set(out.state);
  return { ...out, ...runEffects(out.effects, opts) };
};

const syncCanvas = () => {
  const { source, invId, path, world, step, mode, playing } = canvasState;
  Object.assign(S, { view: { source, invId, path, world, step }, mode, playing, dockTab: effectiveDockTab(canvasState) });
};
const dCanvas = dispatcher(canvasMachine, () => canvasState, (st) => {
  canvasState = st;
  syncCanvas();
});
const dFix = dispatcher(fixMachine, () => S.fix ?? fixMachine.initial(), (st) => { S.fix = st.status === 'idle' ? null : st; });
const dBack = dispatcher(backtranslateMachine, () => S.back, (st) => { S.back = st; });
const dCompare = dispatcher(compareMachine, () => S.compare, (st) => { S.compare = st; });
const dComposer = dispatcher(composerMachine, () => S.composer, (st) => { S.composer = st; });
const dZ3 = dispatcher(z3Machine, () => S.z3, (st) => { S.z3 = st; });
const dOverlay = dispatcher(overlayMachine, () => overlayState, (st) => {
  overlayState = st;
  Object.assign(S, { overlay: st.kind === 'closed' ? null : st.kind, handoffTab: st.handoffTab, handoffView: st.handoffView });
});
const dShell = dispatcher(shellMachine, () => shellState, (st) => {
  shellState = st;
  Object.assign(S, { shell: st.view, drawer: st.drawer, editing: st.editing });
});
const dPage = dispatcher(pageMachine, () => pageState, (st) => {
  pageState = st;
  Object.assign(S, { page: st.page, menu: st.menu, sheet: st.sheet, adding: st.adding });
});

const defaultWorld = () =>
  Object.fromEntries(activeIR().assumptions.map((a) => [a.id, a.defaultState === 'yes' ? true : a.defaultState === 'no' ? false : a.lean !== false]));
const refocus = () => dCanvas({
  type: 'RECOMPUTE', result: S.result, question: S.question,
  defaultWorld: S.result?.ok ? defaultWorld() : {}, openAssumptionIds: S.result?.ok ? openAssumptions().map((a) => a.id) : [],
});
const rerun = () => {
  S.run = S.result?.ok ? replay(activeIR(), {}, S.view.world, S.view.path) : null;
  if (S.run) dCanvas({ type: 'SYNC_RUN', run: S.run });
};
function syncFocus() {
  const invs = S.result?.ok ? S.result.invariants : [];
  const cur = invs.find((v) => v.id === S.focus) ?? invs.find((v) => v.status === 'broken') ?? invs.find((v) => v.status === 'ambiguous')
    ?? invs.find((v) => v.status !== 'proven') ?? invs[0] ?? null;
  S.focus = cur?.id ?? null;
  if (cur?.counterexample && canvasState.source !== 'walk' && canvasState.invId !== cur.id) dCanvas({ type: 'FOCUS_INVARIANT', inv: cur });
}
function recompute() {
  S.result = verify(S.ir);
  S.question = S.result.ok ? findDistinguishingQuestion(activeIR(), {}, S.result) : null;
  refocus();
  syncFocus();
  rerun();
}
function snapshot(label: string, mergeKey: string | null = null) {
  if (mergeKey && S.undo.at(-1)?.mergeKey === mergeKey) return;
  S.undo.push({ label, mergeKey, ir: cloneIR(activeIR()), notes: S.notes.map((n) => ({ ...n })) });
  if (S.undo.length > 60) S.undo.shift();
}
function commitWithBack(pendingFetchBack: boolean, afterRecompute?: () => void) {
  recompute();
  afterRecompute?.();
  emit();
  if (pendingFetchBack) fetchBack();
  maybeAutoZ3();
}
function finishMutation({ invalidateFix = true, afterRecompute }: { invalidateFix?: boolean; afterRecompute?: () => void } = {}) {
  if (invalidateFix) dFix({ type: 'INVALIDATE' });
  S.receipt = null;
  stopPlaying();
  const sig = backSig(activeIR());
  dZ3({ type: 'INVALIDATE', currentHash: sig });
  dCompare({ type: 'SPEC_CHANGED', currentSig: sig });
  commitWithBack(dBack({ type: 'SPEC_CHANGED', currentSig: sig, live: Boolean(S.live.live) }, { deferFetchBack: true }).pendingFetchBack, afterRecompute);
}

export function loadSpec(id: string | null) {
  const preset = S.catalog.find((p) => p.id === id), custom = S.custom.find((c) => c.id === id), source = preset?.ir ?? custom?.ir;
  S.provenance = preset?.provenance ?? custom?.provenance ?? null;
  if (!source) return;
  if (id !== S.specId) { dOverlay({ type: 'CLOSE' }); dPage({ type: 'GO', page: 'spec' }); } // a different check opens on Spec, never on a leftover subpage
  dFix({ type: 'INVALIDATE' });
  dZ3({ type: 'INVALIDATE' });
  dCompare({ type: 'LOAD_SPEC' });
  const { pendingFetchBack } = dBack({ type: 'LOAD_SPEC', live: Boolean(S.live.live) }, { deferFetchBack: true });
  Object.assign(S, {
    specId: id, origin: preset ? 'preset' : 'custom', compiled: preset?.meta ?? custom?.meta ?? null,
    base: cloneIR(custom?.baseline ?? source), ir: cloneIR(source), notes: [], undo: [], receipt: null, sel: null, focus: null,
  });
  dPage({ type: 'LOAD_SPEC' });
  dShell({ type: 'OPEN_SPEC' });
  dCanvas({ type: 'LOAD_SPEC', hasDiagram: Boolean(activeIR().diagram) });
  commitWithBack(pendingFetchBack);
}
export const resetSpec = () => loadSpec(S.specId);
export function undo() {
  const snap = S.undo.pop();
  if (!snap) return;
  S.ir = snap.ir;
  S.notes = snap.notes;
  finishMutation();
}

function persistCustom() {
  if (saveCustomRecords(S.custom)) {
    if (!S.storage.ok) {
      S.storage = { ...S.storage, ok: true, message: null };
      emit('notice');
    }
    return true;
  }
  S.storage = { ...S.storage, ok: false, message: SESSION_ONLY };
  emit('notice');
  return false;
}

function restoreCustom() {
  const { records, skipped } = loadCustomRecords(S.catalog);
  for (const r of records) {
    if (!S.custom.some((c) => c.id === r.id)) S.custom.push(r);
  }
  if (skipped) {
    S.storage = { ...S.storage, skipped, message: `${skipped} saved ${skipped === 1 ? 'spec' : 'specs'} in this browser could not be read and ${skipped === 1 ? 'was' : 'were'} skipped.` };
    emit('notice');
  }
}

const assignWorkspaceId = (ir: { id: string }) =>
  (ir.id = uniqueId(ir.id || 'custom_spec', new Set([...S.catalog, ...S.custom].map((r) => r.id)), 48));

export function removeCustom(id: string) {
  S.custom = S.custom.filter((c) => c.id !== id);
  persistCustom();
  if (S.specId === id) {
    runEffects(['abortFix', 'abortBack', 'abortPlain', 'abortZ3', 'stopPlayTimer'].map((type) => ({ type })));
    Object.assign(S, { specId: null, ir: null, base: null, result: null, question: null, run: null, provenance: null, compiled: null, notes: [], undo: [] });
    dOverlay({ type: 'CLOSE' });
    dShell({ type: 'NEW_CHECK' });
  }
  emit();
}

let burst = { name: '', at: 0, n: 0 };
/** Rapid repeats on one value (held arrow key, stepper mashing) share a merge key, so they undo as one edit. */
function burstKey(name: string) {
  const now = Date.now();
  burst = burst.name === name && now - burst.at < 600 ? { ...burst, at: now } : { name, at: now, n: burst.n + 1 };
  return `burst-${burst.n}`;
}
export function setParam(name: string, value: number | boolean, { merge = null }: { merge?: string | null } = {}) {
  const p = activeIR().params.find((x) => x.name === name);
  if (!p || p.value === value || (p.type === 'int' && (typeof value !== 'number' || !Number.isInteger(value) || value < p.min || value > p.max))) return;
  snapshot(`change ${p.label}`, merge ?? (p.type === 'int' ? burstKey(name) : null));
  p.value = value;
  S.notes = S.notes.filter((n) => n.param !== name);
  finishMutation();
}

export function setAssumption(id: string, value: Reading, via = 'card') {
  const a = activeIR().assumptions.find((x) => x.id === id);
  if (!a || a.defaultState === value || !S.result?.ok) return;
  const before = { ...S.result.counts }, text = value === 'yes' ? a.yesLabel : a.noLabel;
  snapshot(`answer “${a.label}”`);
  a.defaultState = value;
  S.notes = S.notes.filter((n) => n.assumptionId !== id);
  if (value !== 'unknown') S.notes.push({ kind: 'clarified', clauseId: a.clauseId, assumptionId: id, text });
  finishMutation({
    afterRecompute: () => {
      if (value !== 'unknown' && S.result?.ok) {
        S.receipt = { assumptionId: id, label: a.label, clauseId: a.clauseId, value, via, text, before, after: { ...S.result.counts }, ms: S.result.ms, states: S.result.statesExplored };
      }
    },
  });
}

export function setDepth(depth: number) {
  const d = Math.max(LIMITS.depthMin, Math.min(LIMITS.depthMax, depth));
  if (d === activeIR().depth) return;
  snapshot('change search depth');
  activeIR().depth = d;
  finishMutation();
}

export function addInvariant({ name, kind, expr }: Pick<InvariantDef, 'name' | 'kind' | 'expr'>) {
  const base = (name || 'custom').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 30) || 'custom';
  const id = uniqueId(`custom_${base}`, new Set(activeIR().invariants.map((v) => v.id)), 48), candidate = cloneIR(activeIR());
  candidate.invariants.push({ id, name: name || 'Custom guarantee', kind, english: name || 'Custom guarantee', clauseId: '', expr, custom: true });
  const check = validateIR(candidate);
  if (!check.ok) return { ok: false as const, errors: check.errors.map((e) => e.message) };
  snapshot('add a guarantee');
  S.ir = candidate;
  canvasState = { ...canvasState, source: 'invariant', invId: id };
  S.focus = id;
  syncCanvas();
  finishMutation();
  return { ok: true as const, id };
}

export function removeInvariant(id: string) {
  if (!activeIR().invariants.some((v) => v.id === id && v.custom)) return;
  snapshot('remove a guarantee');
  activeIR().invariants = activeIR().invariants.filter((v) => v.id !== id);
  finishMutation();
}

const decorateFix = (fix: Repair, source: string) => ({
  ...fix, source: fix.source ?? source,
  english: fix.english || fix.changes.map((c) => c?.english).join(' '),
  label: fix.label || (fix.edits.length === 1 ? 'One-edit repair' : `${fix.edits.length}-edit repair`),
});

export function searchFix() {
  const reqId = fixSlot.id + 1, sig = backSig(activeIR());
  if (!dFix({ type: 'START_SEARCH', reqId, sig, alreadyProven: isProvenSound(S.result) }).changed) return;
  fixSlot.id = reqId;
  emit();
  searchTimer = setTimeout(() => {
    searchTimer = null;
    if (reqId !== fixSlot.id || backSig(activeIR()) !== sig) return;
    const out = proposeFix(activeIR(), {}, { maxMs: 5000 }), currentSig = backSig(activeIR());
    emitIf(dFix(out.found
      ? { type: 'RESOLVE_FOUND', reqId, currentSig, fix: decorateFix(out.fix, 'search'), alternatives: out.alternatives.map((f) => decorateFix(f, 'search')), tried: out.tried, ms: out.ms, rejected: [] }
      : { type: 'RESOLVE_NONE', reqId, currentSig, reason: out.reason, tried: out.tried, ms: out.ms, rejected: [] }).changed);
  }, 40);
}

export async function askClaudeFix() {
  const reqId = fixSlot.id + 1, sig = backSig(activeIR());
  if (!dFix({ type: 'START_CLAUDE', reqId, sig, alreadyProven: isProvenSound(S.result) }).changed) return;
  fixSlot.id = reqId;
  const { res } = await fixSlot.post('/api/propose-fix', { ir: S.ir });
  if (res.aborted) return;
  const currentSig = backSig(activeIR());
  if (!res.ok) return emitIf(dFix({ type: 'FAIL', reqId, currentSig, message: res.message }).changed);
  const d = res.data;
  const verified = [d.fix, ...(d.alternatives ?? [])].filter(Boolean).filter((f) => {
    try { return isProvenSound(verify(applyEdits(activeIR(), f.edits))); } catch { return false; }
  });
  emitIf(dFix(verified.length
    ? { type: 'RESOLVE_FOUND', reqId, currentSig, fix: decorateFix(verified[0], 'claude'), alternatives: verified.slice(1).map((f) => decorateFix(f, 'claude')), proposals: d.proposals, rejected: d.rejected ?? [], model: d.model, ms: d.ms }
    : { type: 'RESOLVE_NONE', reqId, currentSig, reason: d.reason, proposals: d.proposals ?? 0, rejected: d.rejected ?? [], model: d.model, ms: d.ms }).changed);
}

export function applyFix(fix: Repair) {
  if (!S.result?.ok) return;
  const before = { ...S.result.counts };
  snapshot(`apply fix “${fix.label}”`);
  S.notes = notesAfterFix(activeIR(), S.notes, fix.edits);
  S.ir = applyEdits(activeIR(), fix.edits);
  dCanvas({ type: 'BACK_TO_TRACE' });
  finishMutation({
    invalidateFix: false,
    afterRecompute: () => { if (S.result?.ok) dFix({ type: 'APPLY', fix, before, after: { ...S.result.counts }, verdict: S.result.verdict }); },
  });
}
export const discardFix = () => emitIf(dFix({ type: 'INVALIDATE' }).changed);

export const activeZ3 = () => (S.ir && isZ3Current(S.z3, backSig(S.ir)) ? S.z3.receipt : null);
export const z3ForInvariant = (id: string) => activeZ3()?.invariants.find((x) => x.id === id) ?? null;
export const hasZ3Disagreement = () => receiptHasDisagreement(activeZ3());
export const effectiveInvStatus = (v: InvariantVerdict): EffectiveVerdict => resolveInvStatus(v, activeZ3());
export const effectiveVerdict = (): EffectiveVerdict | null => resolveEffectiveVerdict(S.result?.ok ? S.result : null, activeZ3());

export async function runZ3Check(trigger: 'auto' | 'manual' = 'manual') {
  if (!S.ir || !S.result?.ok || !S.live.z3Available) return;
  const irHash = backSig(S.ir), reqId = z3Slot.id + 1;
  dZ3({ type: 'START', reqId, irHash, trigger });
  z3Slot.id = reqId;
  const c = new AbortController();
  z3Slot.attach(c);
  if (trigger === 'manual') emit();
  const res = await post('/api/verify-z3', { ir: S.ir }, { signal: c.signal });
  z3Slot.release(c);
  if (res.aborted) return;
  const currentHash = S.ir ? backSig(S.ir) : '';
  emitIf(dZ3(res.ok && res.data?.ok
    ? { type: 'RESOLVE', reqId, irHash, currentHash, receipt: res.data }
    : { type: 'FAIL', reqId, irHash, currentHash, error: res.message || 'Independent Z3 check failed.' }).changed);
}

const isAutoZ3Eligible = () => Boolean(S.live.z3Available && S.ir && S.result?.ok && !isProvenSound(S.result)
  && (S.result.verdict === 'bounded' || S.result.verdict === 'incomplete'));
function maybeAutoZ3() {
  if (!isAutoZ3Eligible()) {
    if (z3Timer) clearTimeout(z3Timer);
    z3Timer = null;
    return;
  }
  const irHash = backSig(S.ir!);
  if (S.z3.irHash === irHash && (S.z3.status === 'checking' || S.z3.status === 'ready')) return;
  if (z3Timer) clearTimeout(z3Timer);
  z3Timer = setTimeout(() => {
    z3Timer = null;
    if (!isAutoZ3Eligible() || !S.ir || backSig(S.ir) !== irHash) return;
    if (S.z3.irHash === irHash && (S.z3.status === 'checking' || S.z3.status === 'ready')) return;
    void runZ3Check('auto');
  }, 60);
}

export async function refreshStatus(demoToken: string | null = null) {
  const st = await getStatus(demoToken);
  S.live = serverStatusMachine.transition(normalizeServerStatus(S.live), {
    type: 'RECEIVED', reachable: Boolean(st.reachable), live: Boolean(st.live), z3Available: Boolean(st.z3Available), model: st.model ?? null, limits: st.limits ?? null,
  });
  const { pendingFetchBack } = dBack({ type: 'LIVE_CHANGED', live: S.live.live, currentSig: S.ir ? backSig(activeIR()) : null }, { deferFetchBack: true });
  emit();
  if (pendingFetchBack) fetchBack();
  maybeAutoZ3();
}

export function toggleBack() {
  const { pendingFetchBack } = dBack({ type: 'TOGGLE', currentSig: backSig(activeIR()), live: Boolean(S.live.live) }, { deferFetchBack: true });
  emit();
  if (pendingFetchBack) fetchBack();
}

export async function fetchBack() {
  backSlot.abort();
  const reqId = backSlot.id, sig = backSig(activeIR());
  dBack({ type: 'FETCH_START', reqId, sig, live: Boolean(S.live.live) });
  if (!S.live.live) return emit();
  const { res } = await backSlot.post('/api/backtranslate', { ir: S.ir });
  if (res.aborted) return;
  const currentSig = backSig(activeIR());
  emitIf(dBack(res.ok
    ? { type: 'FETCH_SUCCESS', reqId, sig, currentSig, items: res.data.items, missing: res.data.missing ?? [], model: res.data.model }
    : { type: 'FETCH_ERROR', reqId, sig, currentSig, error: res.message }).changed);
}

export async function askPlain() {
  const reqId = plainSlot.id + 1, sig = backSig(activeIR());
  dCompare({ type: 'ASK_START', reqId, sig });
  plainSlot.id = reqId;
  const { res } = await plainSlot.post('/api/naive-check', { ir: S.ir, mode: 'review' }, 'overlay');
  if (res.aborted) return;
  const currentSig = backSig(activeIR());
  emitIf(dCompare(res.ok
    ? { type: 'ASK_SUCCESS', reqId, sig, currentSig, text: res.data.text, prompt: res.data.prompt, meta: { model: res.data.model, ms: res.data.ms, usage: res.data.usage, truncated: res.data.truncated } }
    : { type: 'ASK_ERROR', reqId, sig, currentSig, error: res.message }).changed, 'overlay');
}

export const setComposerMode = (mode: string) => emitIf(dComposer({ type: 'SET_MODE', mode }).changed, 'compose');
export const setComposerText = (text: string) => void dComposer({ type: 'SET_TEXT', text });
export const setComposerJson = (json: string) => void dComposer({ type: 'SET_JSON', json });
export const prefillComposer = (patch: { mode?: string; text?: string; json?: string }) => emitIf(dComposer({ type: 'PREFILL', ...patch }).changed, 'compose');
export const cancelFormalize = () => emitIf(dComposer({ type: 'CANCEL_FORMALIZE' }).changed, 'compose');
export function applyComposerUpload({ text = null, error = null }: { text?: string | null; error?: string | null }) {
  dComposer(error ? { type: 'UPLOAD_ERROR', error } : { type: 'UPLOAD_OK', text: text ?? '' });
  emit('compose');
}

type LoadedFormalize = { id: string; record: WorkspaceRecord; onServer: boolean };

function attachDiagram(loaded: LoadedFormalize, rawDiagram: unknown) {
  const withDiag = normalizeIR({ ...loaded.record.ir, diagram: rawDiagram });
  if (!withDiag.diagram || !validateIR(withDiag).ok) return;
  loaded.record.ir = { ...loaded.record.ir, diagram: withDiag.diagram };
  if (!loaded.onServer) persistCustom();
  if (S.specId === loaded.id && S.ir) {
    S.ir.diagram = withDiag.diagram;
    if (S.base) S.base.diagram = withDiag.diagram;
    for (const snap of S.undo) snap.ir.diagram = withDiag.diagram;
    emit('canvas');
  }
}

function applyDoneMeta(loaded: LoadedFormalize, ev: Record<string, unknown>) {
  const { record } = loaded, evIr = ev.ir as { diagram?: unknown } | undefined;
  if (evIr?.diagram && !record.ir.diagram) attachDiagram(loaded, evIr.diagram);
  mergeDoneMetadata(record, ev);
  if (!loaded.onServer) persistCustom();
  if (S.specId === loaded.id) {
    if (record.provenance) S.provenance = record.provenance;
    if (record.meta) S.compiled = record.meta;
    emit();
  }
}

async function commitFormalized(d: Record<string, unknown>, spec: string, reqId: number, controller: AbortController, { deferDiskSave = false } = {}) {
  const ir = normalizeIR(d.ir), gate = runGate(ir, { sourceText: spec });
  if (!gate.ok) {
    dComposer({ type: 'FAIL_FORMALIZE', reqId, error: 'The server returned a model that does not pass the local gate. Nothing was loaded.', diagnostics: gate.diagnostics, log: null });
    emit('compose');
    return null;
  }
  const id = assignWorkspaceId(ir);
  const { baseRec, meta } = buildFormalizeRecord(d, ir as IR, id, spec, uncoveredSentences(ir, spec));
  let onServer = false;
  if (S.specsWritable && !deferDiskSave) {
    dComposer({ type: 'ENTER_SAVING', reqId });
    const saved = await post('/api/specs', baseRec, { signal: controller.signal });
    onServer = saved.ok && saved.data?.persisted === 'disk';
    if (reqId !== formalizeSlot.id) {
      if (onServer) S.catalog.push({ ...baseRec, meta });
      emit();
      return null;
    }
  }
  const stored: WorkspaceRecord = onServer ? { ...baseRec, meta } : { ...baseRec, meta, sourceText: spec };
  if (onServer) S.catalog.push(stored);
  else {
    S.custom.push(stored);
    persistCustom();
  }
  dComposer({ type: 'COMPLETE_FORMALIZE', reqId });
  loadSpec(id);
  return { id, record: stored, onServer };
}

export async function formalize(text: string) {
  const spec = text.trim(), reqId = formalizeSlot.id + 1;
  dComposer({ type: 'START_FORMALIZE', reqId, startedAt: Date.now() });
  formalizeSlot.id = reqId;
  const controller = new AbortController();
  formalizeSlot.attach(controller);
  emit('compose');

  let loaded: LoadedFormalize | null = null;
  let commitTask: Promise<void> | null = null, tailTask: Promise<void> = Promise.resolve();
  let sawDone = false;

  const res = await postStream('/api/formalize', { spec }, {
    signal: controller.signal,
    onEvent: (event, ev) => {
      if (event === 'phase') {
        if (reqId !== formalizeSlot.id || loaded) return;
        dComposer({
          type: 'FORMALIZE_PROGRESS', reqId, phase: String(ev.phase ?? ''), pass: Number(ev.pass ?? 0),
          blocking: Number(ev.blocking ?? 0), ms: Number(ev.ms ?? 0),
          ...(typeof ev.detail === 'string' ? { detail: ev.detail } : {}),
        });
        emit('compose');
      } else if (event === 'ir_ready' && ev.ok === true) {
        if (reqId !== formalizeSlot.id || loaded) return;
        commitTask = (async () => { loaded = await commitFormalized(ev, spec, reqId, controller, { deferDiskSave: true }); })();
      } else if (event === 'diagram' && ev.diagram) {
        tailTask = tailTask.then(async () => {
          if (commitTask) await commitTask;
          if (loaded) attachDiagram(loaded, ev.diagram);
        });
      } else if (event === 'done' && ev.ok === true) {
        sawDone = true;
        tailTask = tailTask.then(async () => {
          if (commitTask) await commitTask;
          if (loaded) applyDoneMeta(loaded, ev);
        });
      }
    },
  });
  if (commitTask) await commitTask;
  await tailTask;
  if (loaded) {
    const doneLoaded = loaded as LoadedFormalize;
    if (!sawDone && res.ok && res.data?.ok) applyDoneMeta(doneLoaded, res.data);
    if (S.specsWritable && !doneLoaded.onServer && !controller.signal.aborted) {
      const { id, title, domain, provenance, ir } = doneLoaded.record;
      const saved = await post('/api/specs', { id, title, domain, provenance, ir }, { signal: controller.signal });
      if (saved.ok && saved.data?.persisted === 'disk') {
        doneLoaded.onServer = true;
        S.custom = S.custom.filter((c) => c.id !== doneLoaded.id);
        S.catalog.push(doneLoaded.record);
        persistCustom();
        if (S.specId === doneLoaded.id) S.origin = 'preset';
        emit();
      }
    }
    formalizeSlot.release(controller);
    return;
  }
  formalizeSlot.release(controller);
  if (reqId !== formalizeSlot.id) return;
  if (res.ok && res.data?.ok) {
    await commitFormalized(res.data, spec, reqId, controller);
    return;
  }
  dComposer({ type: 'FAIL_FORMALIZE', reqId, error: res.aborted ? null : res.message, diagnostics: res.data?.diagnostics ?? null, log: res.data?.repairLog ?? null });
  emit('compose');
}

export function loadIRJson(text: string, sessionOnly = false, host?: Pick<WorkspaceRecord, 'baseline' | 'provenance'>) {
  if (S.composer.busy) return;
  const fail = (error: string, diagnostics: Diagnostic[] | null = null) => {
    dComposer({ type: 'LOAD_JSON_ERROR', error, diagnostics });
    emit('compose');
  };
  let raw;
  try { raw = JSON.parse(text); } catch (e) { return fail(`Not valid JSON: ${e instanceof Error ? e.message : String(e)}`); }
  const ir = normalizeIR(raw), gate = runGate(ir);
  if (!(sessionOnly ? gate.validation.ok : gate.ok)) return fail('This model does not pass the deterministic gate. Nothing was loaded.', gate.diagnostics);
  if (!ir.id.startsWith('custom_')) ir.id = `custom_${ir.id}`.slice(0, 48);
  const id = assignWorkspaceId(ir);
  S.custom.push({ ...host, transient: sessionOnly, id, title: ir.title, ir: ir as IR, sourceText: specText(ir as IR), meta: { via: 'json', diagnostics: gate.diagnostics } });
  if (!sessionOnly) persistCustom();
  dComposer({ type: 'LOAD_JSON_OK' });
  loadSpec(id);
}

const syncLastStep = () => { if (S.run) dCanvas({ type: 'SET_STEP', step: S.run.steps.length - 1, maxStep: S.run.steps.length - 1 }); };
const rerunCanvas = (ev: Parameters<typeof dCanvas>[0], jumpEnd = false) => {
  dCanvas(ev);
  rerun();
  if (jumpEnd) syncLastStep();
  emit('canvas');
};

export function stopPlaying() {
  dCanvas({ type: 'PLAY_STOP' });
  stopPlayTimer();
}
export const canvasMode = () => effectiveCanvasMode(S.mode, Boolean(S.ir?.diagram));
export const stepBy = (d: number) => setStep(S.view.step + d);
export const restartWalk = () => jumpTo([]);
export const setStep = (i: number) => { if (S.run) emitIf(dCanvas({ type: 'SET_STEP', step: i, maxStep: S.run.steps.length - 1 }).changed, 'canvas'); };
export const walk = (actionId: string) => rerunCanvas({ type: 'WALK', actionId });
export const jumpTo = (path: string[]) => rerunCanvas({ type: 'JUMP_TO', path });
export const setWorld = (id: string, value: boolean) => rerunCanvas({ type: 'SET_WORLD', id, value }, true);
export const setMode = (mode: string) => emitIf(dCanvas({ type: 'SET_MODE', mode, hasDiagram: Boolean(S.ir?.diagram) }).changed, 'canvas');
export function setDockTab(tab: string) {
  const { changed } = dCanvas({ type: 'SET_DOCK_TAB', tab });
  emitIf(changed, 'dock');
  return changed;
}
export function selectGuarantee(id: string, { sheet = false } = {}) {
  const inv = S.result?.invariants.find((v) => v.id === id);
  if (!inv) return;
  S.focus = id;
  S.sel = null;
  if (sheet) dPage({ type: 'OPEN_SHEET' });
  if (inv.counterexample) {
    dCanvas({ type: 'FOCUS_INVARIANT', inv });
    rerun();
  }
  emit('canvas');
}
export function previewReading(reading: string, { sheet = false } = {}) {
  const q = S.question;
  if (!q) return;
  const refocused = S.focus !== q.invariantId;
  S.focus = q.invariantId;
  const opened = sheet && dPage({ type: 'OPEN_SHEET' }).changed;
  const { changed: moved } = dCanvas({ type: 'SHOW_QUESTION_TRACE', question: q, reading });
  if (moved) {
    rerun();
    syncLastStep();
  }
  emitIf(moved || refocused || opened, 'canvas');
}
export function togglePlay() {
  if (S.playing) {
    dCanvas({ type: 'PLAY_STOP' });
    return emit('canvas');
  }
  if (S.run && S.run.steps.length >= 2) emitIf(dCanvas({ type: 'PLAY_START', maxStep: S.run.steps.length - 1 }).changed, 'canvas');
}
export function showBranches(step: number) {
  if (!S.run) return;
  dCanvas({ type: 'SHOW_BRANCHES', step, maxStep: S.run.steps.length - 1 });
  emit('canvas');
}
export function backToTrace() {
  dCanvas({ type: 'BACK_TO_TRACE' });
  refocus();
  rerun();
  emit('canvas');
}
function restoreSelectedTrace() {
  if (S.view.source !== 'walk' || !S.result?.ok) return;
  dCanvas({ type: 'BACK_TO_TRACE' });
  refocus();
  syncFocus();
  rerun();
}
export function editRules() {
  const ir = activeIR();
  dOverlay({ type: 'CLOSE' });
  dPage({ type: 'LOAD_SPEC' });
  dShell({ type: 'NEW_CHECK', editing: S.specId });
  dComposer({ type: 'PREFILL', mode: 'english', text: ir.sourceClauses.map((c) => renderClause(ir, c.text).trim()).filter(Boolean).join('\n') });
  emit();
}
function leaveEdit(ev: Parameters<typeof dShell>[0]) {
  const wasEditing = S.editing !== null, { changed } = dShell(ev);
  if (wasEditing) dComposer({ type: 'PREFILL', text: '' });
  return changed || wasEditing;
}
export function newCheck() {
  dOverlay({ type: 'CLOSE' });
  dPage({ type: 'LOAD_SPEC' });
  emitIf(leaveEdit({ type: 'NEW_CHECK' }));
}
export const backToSpec = () => { if (S.ir && S.shell === 'compose') emitIf(leaveEdit({ type: 'OPEN_SPEC' })); };
export const toggleDrawer = () => emitIf(dShell({ type: 'TOGGLE_DRAWER' }).changed, 'shell');
export const closeDrawer = () => emitIf(dShell({ type: 'CLOSE_DRAWER' }).changed, 'shell');
export const specStatus = (sp: { id: string; ir: IR }) =>
  (sp.id === S.specId && S.ir ? statusOf(S.result, effectiveVerdict()) : statusOf(storedResult(sp.ir)));
export function jumpToClause(clauseId: string) {
  S.sel = clauseId;
  dOverlay({ type: 'CLOSE' });
  dPage({ type: 'GO', page: 'spec' });
  restoreSelectedTrace();
  emit();
}
export function setPage(page: string) {
  const closedOverlay = dOverlay({ type: 'CLOSE' }).changed;
  if (!dPage({ type: 'GO', page }).changed && !closedOverlay) return;
  if (S.page === 'spec') restoreSelectedTrace();
  emit();
}
export const toggleMenu = (menu: string) => emitIf(dPage({ type: 'TOGGLE_MENU', menu }).changed, 'top');
export const closeMenu = () => emitIf(dPage({ type: 'CLOSE_MENU' }).changed, 'top');
export const closeSheet = () => emitIf(dPage({ type: 'CLOSE_SHEET' }).changed, 'sheet');
export function setAdding(open: boolean) {
  dOverlay({ type: 'CLOSE' });
  dPage({ type: 'GO', page: 'spec' });
  dPage({ type: 'SET_ADDING', open });
  emit();
}
export function openOverlay(name: string) {
  if (S.shell !== 'spec' || !S.ir) return;
  dPage({ type: 'CLOSE_MENU' });
  dPage({ type: 'CLOSE_SHEET' });
  emitIf(dOverlay({ type: 'OPEN', name }).changed || S.overlay === name, 'overlay');
}
export const closeOverlay = () => emitIf(dOverlay({ type: 'CLOSE' }).changed, 'overlay');
export const setHandoffTab = (tab: string) => emitIf(dOverlay({ type: 'SET_HANDOFF_TAB', tab }).changed, 'overlay');
export const setHandoffView = (view: string) => emitIf(dOverlay({ type: 'SET_HANDOFF_VIEW', view }).changed, 'overlay');

export async function init(demoToken: string | null = null, startSpec: string | null = null) {
  const { specs, writable } = await getSpecs();
  S.specsWritable = writable === true;
  S.catalog = mergeCatalog(S.catalog, specs);
  restoreCustom();
  if (startSpec && hasSpec(startSpec)) loadSpec(startSpec);
  else {
    dShell({ type: 'NEW_CHECK' });
    emit();
  }
  refreshStatus(demoToken);
}
