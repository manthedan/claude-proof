import { normalizeIR } from '../shared/ir.ts';
import { present } from './helpers.ts';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { registerHooks } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('../shared/') && context.parentURL?.includes('/public/src/')) {
      return { url: pathToFileURL(path.join(ROOT, 'shared', specifier.slice('../shared/'.length))).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { serverStatusMachine, backtranslateMachine, composerMachine, z3Machine, isZ3Current } = await import('../public/src/machines.ts');
const {
  S, activeResult, loadSpec, resetSpec, setParam, setAssumption, undo, setStep, togglePlay, stopPlaying,
  walk, backToTrace, setMode, setDockTab, openOverlay, closeOverlay, setHandoffTab, setHandoffView,
  toggleBack, askPlain, askClaudeFix, formalize, loadIRJson, runZ3Check, backSig, effectiveInvStatus,
  effectiveVerdict, hasZ3Disagreement, newCheck, editRules, backToSpec, toggleDrawer, closeDrawer,
  removeCustom, specStatus, allSpecs, applyFix,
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
