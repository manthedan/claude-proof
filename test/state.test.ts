import { present } from './helpers.ts';
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('../shared/') && context.parentURL?.includes('/public/src/')) {
      const target = pathToFileURL(path.join(ROOT, 'shared', specifier.slice('../shared/'.length))).href;
      return { url: target, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const {
  S, activeResult, loadSpec, setParam, setAssumption, uniqueId, backSig, searchFix, askClaudeFix, applyFix,
  fetchBack, askPlain, formalize, cancelFormalize, loadIRJson, init, mergeCatalog, subscribe,
} = await import('../public/src/state.ts');
import { FORMALIZE_EXAMPLE } from '../server/lib/prompts.ts';
import { getPreset } from '../shared/presets/index.ts';

const savedFetch = globalThis.fetch;

const builtInCatalog = [...S.catalog];
const savedStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
/** An in-memory localStorage; `failWrites` makes setItem throw like a full or blocked store. */
function fakeStorage(initial: Record<string, string> = {}, { failWrites = false } = {}) {
  const data = new Map(Object.entries(initial));
  const store = {
    writes: 0,
    getItem: (k: string) => (data.get(k) ?? null),
    setItem: (k: string, v: string) => {
      if (failWrites) throw Object.assign(new Error('The quota has been exceeded.'), { name: 'QuotaExceededError' });
      store.writes++;
      data.set(k, String(v));
    },
    removeItem: (k: string) => data.delete(k),
  };
  Object.defineProperty(globalThis, 'localStorage', { value: store, configurable: true, writable: true });
  return store;
}
const STORE_KEY = 'claude-proof.custom.v1';
const formalizeReply = (id = 'custom_gift_card_balance') => Response.json({ ok: true, ir: { ...FORMALIZE_EXAMPLE.ir, id }, model: 'm', passes: 1, repairLog: [], abstained: [], diagnostics: [], ms: 1 });

beforeEach(() => {
  S.custom = [];
  S.catalog = [...builtInCatalog];
  S.specsWritable = false;
  S.storage = { ok: true, message: null, skipped: 0 };
  fakeStorage();
  S.live = { status: 'live', known: true, reachable: true, live: true, model: 'test-model', limits: null };
  S.back = { reqId: 0, pendingSig: null, on: false, status: 'idle', items: null, missing: [], error: null, sig: null, model: null };
  loadSpec('payments');
});

after(() => {
  globalThis.fetch = savedFetch;
  if (savedStorage) Object.defineProperty(globalThis, 'localStorage', savedStorage);
  else Reflect.deleteProperty(globalThis, 'localStorage');
});

const deferred = () => Promise.withResolvers<Response>();

test('saving another import keeps host models out of localStorage', () => {
  loadIRJson(JSON.stringify(getPreset('payments')), true);
  const host = S.specId;
  loadIRJson(JSON.stringify(getPreset('iam')));
  assert.notEqual(S.specId, host);
  assert.deepEqual(JSON.parse(localStorage.getItem(STORE_KEY)!).map((r: { id: string }) => r.id), [S.specId]);
});

test('uniqueId never infinite-loops on 48-char duplicate IDs and stays within 48 chars', () => {
  const longBase = `custom_${'a'.repeat(41)}`;
  assert.equal(longBase.length, 48);
  const taken = new Set([longBase]);
  for (let i = 0; i < 15; i++) {
    const next = uniqueId(longBase, taken, 48);
    assert.ok(next.length <= 48, `length ${next.length}`);
    assert.equal(taken.has(next), false);
    taken.add(next);
  }
  assert.equal(taken.size, 16);

  // Also test through loadIRJson with identical 48-char IR loaded twice.
  const base = JSON.parse(JSON.stringify(getPreset('payments')));
  base.id = longBase;
  loadIRJson(JSON.stringify(base));
  loadIRJson(JSON.stringify(base));
  assert.equal(S.custom.length, 2);
  assert.notEqual(S.custom[0].id, S.custom[1].id);
  assert.ok(S.custom.every((c) => c.id.length <= 48));
});

test('backSig includes specId, params, and assumptions (not just expression text)', () => {
  const sig0 = backSig(present(S.ir));
  setParam('price', 110);
  const sig1 = backSig(present(S.ir));
  assert.notEqual(sig0, sig1, 'changing a parameter changes backSig');
  setAssumption('promo_clawback', 'yes');
  const sig2 = backSig(present(S.ir));
  assert.notEqual(sig1, sig2, 'changing an assumption changes backSig');
  loadSpec('iam');
  assert.notEqual(sig2, backSig(present(S.ir)), 'changing specId changes backSig');
});

test('searchFix captures sig before setTimeout so mutations during the delay discard stale search', async () => {
  loadSpec('payments');
  searchFix();
  assert.equal(present(S.fix).status, 'searching');
  // Mutate immediately (within 40ms) so the scheduled search is stale.
  setParam('dedupe_webhooks', true);
  setAssumption('promo_clawback', 'yes');
  assert.equal(activeResult().verdict, 'proven');
  assert.equal(S.fix, null);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(S.fix, null, 'stale timer must not overwrite cleared fix state');
});

test('fetchBack, askPlain, and askClaudeFix abort prior calls and ignore stale out-of-order responses', async () => {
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

  // Start fetchBack on payments, then switch spec to iam before response arrives.
  const pBack = fetchBack();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].url, '/api/backtranslate');
  loadSpec('iam');
  assert.equal(pending[0].signal.aborted, true, 'loadSpec aborts in-flight fetchBack');
  await pBack;
  assert.equal(S.back.status, 'idle');

  // Overlapping askPlain calls: second call aborts first and wins.
  const p1 = askPlain();
  const p2 = askPlain();
  assert.equal(pending[1].signal.aborted, true, 're-trigger aborts prior askPlain');
  pending[2].d.resolve(new Response(JSON.stringify({ text: 'newer reply', prompt: 'p', model: 'm', ms: 1, usage: {} }), { status: 200 }));
  await Promise.all([p1, p2]);
  assert.equal(S.compare.status, 'ready');
  assert.equal(S.compare.text, 'newer reply');

  // askClaudeFix aborted on spec mutation does not clobber S.fix.
  const pFix = askClaudeFix();
  const fixReq = present(pending.at(-1));
  assert.equal(fixReq.url, '/api/propose-fix');
  setParam('cascade_on_revoke', true);
  assert.equal(fixReq.signal.aborted, true);
  await pFix;
  assert.equal(S.fix, null);
});

test('cancelled formalize never clears a newer formalize call busy flag', async () => {
  const pending: { url?: RequestInfo | URL; signal: AbortSignal; d: ReturnType<typeof deferred> }[] = [];
  globalThis.fetch = (_url, init) => {
    if (_url === '/api/specs') return Promise.resolve(Response.json({ ok: true, persisted: 'client_only' }));
    const d = deferred();
    pending.push({ signal: present(init?.signal), d });
    return d.promise;
  };

  const first = formalize(FORMALIZE_EXAMPLE.spec);
  assert.equal(S.composer.busy, true);
  cancelFormalize();
  assert.equal(S.composer.busy, false);
  assert.equal(pending[0].signal.aborted, true);

  // Start a second formalize BEFORE the first promise settles.
  const second = formalize(FORMALIZE_EXAMPLE.spec);
  assert.equal(S.composer.busy, true);

  // Now resolve the stale first request with an error/response.
  pending[0].d.resolve(new Response(JSON.stringify({ ok: false, message: 'stale error' }), { status: 500 }));
  await first;
  assert.equal(S.composer.busy, true, 'stale first formalize must NOT clear second call busy flag');
  assert.equal(S.composer.error, null, 'stale first formalize must NOT write error onto second call');

  // Resolve second request cleanly.
  pending[1].d.resolve(new Response(JSON.stringify({ ok: true, ir: { ...FORMALIZE_EXAMPLE.ir, id: 'custom_gift_card_balance' }, model: 'm', passes: 1, repairLog: [], abstained: [], diagnostics: [], ms: 1 }), { status: 200 }));
  await second;
  assert.equal(S.composer.busy, false);
  assert.match(present(S.specId), /^custom_/);
});

test('applyFix computes describeEdit per edit even when fix.changes is empty or mismatched', () => {
  loadSpec('payments');
  const fix = {
    source: 'search', newDeadActions: [], label: 'Custom wire fix',
    english: 'Enable dedupe and promo clawback.',
    edits: [
      { kind: 'param' as const, name: 'dedupe_webhooks', value: true },
      { kind: 'assumption' as const, id: 'promo_clawback', value: 'yes' as const },
    ],
    changes: [], // intentionally empty to prove applyFix does not rely on fix.changes[i]
  };
  applyFix(fix);
  assert.equal(activeResult().verdict, 'proven');
  assert.equal(S.notes.length, 2);
  assert.ok(S.notes.some((n) => n.param === 'dedupe_webhooks' && n.to === 'yes'));
  assert.ok(S.notes.some((n) => n.assumptionId === 'promo_clawback'));
});

// --- where a user's spec is stored -----------------------------------------------------

test('formalize never uploads a user spec unless the server opted in; it is kept in localStorage', async () => {
  const store = fakeStorage();
  const calls: [RequestInfo | URL, string][] = [];
  globalThis.fetch = (url, init) => {
    calls.push([url, init?.method ?? 'GET']);
    return Promise.resolve(url === '/api/formalize' ? formalizeReply() : Response.json({ ok: true, persisted: 'disk' }));
  };
  await formalize(FORMALIZE_EXAMPLE.spec);
  assert.deepEqual(calls, [['/api/formalize', 'POST']], 'no request carries the prompt or IR to /api/specs');
  assert.equal(S.custom.length, 1);
  assert.equal(S.catalog.length, builtInCatalog.length);
  assert.equal(S.specId, S.custom[0].id);
  const stored = JSON.parse(present(store.getItem(STORE_KEY)));
  assert.equal(stored.length, 1);
  assert.equal(stored[0].provenance.prompt, FORMALIZE_EXAMPLE.spec);
  assert.equal(S.storage.ok, true);
});

test('formalize saves to an opted-in server, and keeps the spec locally when the server declines', async () => {
  const store = fakeStorage();
  let specsReply = () => Response.json({ ok: true, persisted: 'disk' });
  const posts: { provenance: { prompt: string } }[] = [];
  globalThis.fetch = (url, init) => {
    if (url === '/api/specs') { posts.push(JSON.parse(String(init?.body))); return Promise.resolve(specsReply()); }
    return Promise.resolve(formalizeReply());
  };
  S.specsWritable = true;
  await formalize(FORMALIZE_EXAMPLE.spec);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].provenance.prompt, FORMALIZE_EXAMPLE.spec);
  assert.equal(S.catalog.length, builtInCatalog.length + 1);
  assert.equal(S.custom.length, 0);
  assert.equal(store.writes, 0);

  // The id was taken on the server in the meantime: nothing is overwritten, the spec stays here.
  specsReply = () => Response.json({ error: 'spec_exists', message: 'exists' }, { status: 409 });
  await formalize(FORMALIZE_EXAMPLE.spec);
  assert.equal(posts.length, 2);
  assert.equal(S.custom.length, 1);
  assert.equal(S.specId, S.custom[0].id);
  assert.equal(JSON.parse(present(store.getItem(STORE_KEY))).length, 1);
});

test('a storage failure is surfaced as a session-only notice instead of being swallowed', async () => {
  fakeStorage({}, { failWrites: true });
  const scopes: string[] = [];
  const listener = (scope: string) => scopes.push(scope);
  subscribe(listener);
  loadIRJson(JSON.stringify(getPreset('iam')));
  assert.equal(S.custom.length, 1, 'the spec is still usable in this session');
  assert.equal(S.specId, S.custom[0].id);
  assert.equal(S.storage.ok, false);
  assert.match(present(S.storage.message), /could not save/);
  assert.ok(scopes.includes('notice'));

  // Once storage works again the notice clears.
  const store = fakeStorage();
  loadIRJson(JSON.stringify(getPreset('benefits')));
  assert.equal(S.storage.ok, true);
  assert.equal(S.storage.message, null);
  assert.equal(JSON.parse(present(store.getItem(STORE_KEY))).length, 2);
});

test('boot isolates each restored entry and merges server records over the built-ins by id', async () => {
  const good = { ir: { ...getPreset('iam'), id: 'custom_mine', title: 'Mine' }, sourceText: 'mine', meta: { via: 'json' } };
  const circular = { ir: { ...getPreset('iam'), id: 'custom_bad_vars', vars: 'not-a-list' } };
  fakeStorage({ [STORE_KEY]: JSON.stringify([null, 7, { ir: 'garbage' }, circular, { ir: { id: 'x' } }, good, { ...good }]) });
  const override = { id: 'iam', title: 'IAM from the server', domain: 'iam', provenance: { kind: 'live_generated', model: 'm' }, ir: getPreset('iam') };
  const extra = { id: 'extra_one', title: 'Extra', domain: 'payments', provenance: { kind: 'live_generated' }, ir: { ...getPreset('payments'), id: 'extra_one' } };
  globalThis.fetch = (url) => Promise.resolve(url === '/api/specs'
    ? Response.json({ ok: true, writable: false, specs: [override, { id: 'broken', ir: {} }, null, extra] })
    : Response.json({ live: false, model: null }));
  await init();
  assert.equal(S.specsWritable, false);
  // One server record never hides the other examples.
  assert.deepEqual(S.catalog.map((c) => c.id).sort(), [...builtInCatalog.map((c) => c.id), 'extra_one'].sort());
  assert.equal(present(S.catalog.find((c) => c.id === 'iam')).title, 'IAM from the server');
  assert.equal(present(S.catalog.find((c) => c.id === 'payments')).provenance?.kind, 'reference_fixture');
  // The corrupt entries are skipped one by one; the good one is restored once.
  assert.deepEqual(S.custom.map((c) => c.id), ['custom_mine']);
  assert.equal(S.storage.skipped, 5);
  assert.match(present(S.storage.message), /5 saved specs .* skipped/);
  assert.equal(S.shell, 'compose', 'boot lands on + New check');
  assert.equal(S.overlay, null);

  // A #spec=<id> deep link opens that spec; an unknown id falls back to + New check.
  await init(null, 'iam');
  assert.equal(S.shell, 'spec');
  assert.equal(S.specId, 'iam');
  assert.equal(S.provenance?.kind, 'live_generated', 'the deep-linked spec is the merged server record');
  await init(null, 'no_such_spec');
  assert.equal(S.shell, 'compose', 'an unknown deep link falls back to + New check');

  // A server that is unreachable or returns nonsense leaves the built-ins in place.
  assert.deepEqual(mergeCatalog(builtInCatalog, undefined).map((c) => c.id), builtInCatalog.map((c) => c.id));
  assert.deepEqual(mergeCatalog(builtInCatalog, [{ id: 'iam', get ir() { throw new Error('boom'); } }]).map((c) => c.id), builtInCatalog.map((c) => c.id));
});

test('spec notes distinguish bounded action coverage and enabled one-state loops', async () => {
  const { reachabilityNotes } = await import('../public/src/view-spec.ts');
  const { normalizeIR } = await import('../shared/ir.ts');
  const { verify } = await import('../shared/solver.ts');
  const ir = normalizeIR({ vars: [{ name: 'n', type: 'int', min: 0, max: 4, init: 0 }],
    actions: [{ id: 'advance', guardExpr: 'n < 4', effects: [{ var: 'n', expr: 'n+1' }] },
      { id: 'wait', guardExpr: 'n == 4', effects: [{ var: 'n', expr: 'n' }] }],
    invariants: [{ id: 'safe', expr: 'n >= 0' }] }) as import('../shared/types.ts').IR;
  const bounded = verify(ir, { depth: 1 });
  assert.ok(bounded.ok);
  assert.match(reachabilityNotes(ir, bounded).join(' '), /within the explored horizon/);
  ir.actions[0].effects[0].expr = 'n';
  const loop = verify(ir);
  assert.ok(loop.ok && loop.statesExplored === 1 && loop.transitions > 0);
  assert.doesNotMatch(reachabilityNotes(ir, loop).join(' '), /Nothing can happen/);
});

test('parallel self-loop lanes have distinct endpoints and curves', async t => {
  const { layoutMap } = await import('../public/src/view-system-map.ts');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: () => ({ getContext: () => null }) } });
  t.after(() => { Reflect.deleteProperty(globalThis, 'document'); });
  const diagram = { entities: [{ id: 'system', label: 'System', role: '', vars: [] }],
    edges: S.ir!.actions.slice(0, 2).map(a => ({ actionId: a.id, label: a.id, from: 'system', to: 'system', kind: 'flow' as const })) };
  for (const width of [320, 960]) {
    const [first, second] = layoutMap(diagram, width).edges;
    for (const at of [0, 0.5, 1]) assert.notDeepEqual(first.geo.at(at), second.geo.at(at));
  }
});
