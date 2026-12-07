import { parseArgs, DESKTOP, PHONE, createRng, ROOT } from './ui-options.ts';
import { findChromium, launchBrowser, PAGE_LOAD_TIMEOUT_MS, sleep } from './ui-browser.ts';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createServer } from '../server/server.ts';
import { SETTLE_EXPR, HELPERS_EXPR, INVARIANT_CHECK_EXPR } from './ui-invariants.ts';

// ---------------------------------------------------------------------------
// Smoke + Fuzzer runner
// ---------------------------------------------------------------------------
export async function runVerification({ steps, seed, out, strict, shots }: ReturnType<typeof parseArgs>) {
  const started = Date.now();
  const chromium = findChromium();
  if (!chromium) {
    const msg = strict
      ? 'No headless Chromium binary found (checked CHROMIUM_PATH, CHROME_PATH, Playwright browser caches, and PATH). Failing because --strict is set.'
      : 'No headless Chromium binary found (checked CHROMIUM_PATH, CHROME_PATH, Playwright browser caches, and PATH). Skipping browser UI verification cleanly.';
    if (strict) console.error(msg);
    else console.log(msg);
    const skippedReport = { ok: !strict, skipped: true as const, strict, reason: msg, generatedAt: new Date().toISOString(), seed, steps };
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, JSON.stringify(skippedReport, null, 2));
    return skippedReport;
  }

  // Boot the real app server on an ephemeral port using live data/specs/*.json.
  // Keep ANTHROPIC_API_KEY unset so verify:ui is 100% deterministic and never makes paid API calls.
  const prevApiKey = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;

  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(undefined));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  let browser = null;

  try {
    browser = await launchBrowser(chromium);
    const { send, on, waitForEvent, evaluate } = browser;

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const failedRequests: string[] = [];
    const reqUrls = new Map<string, string>();

    on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error') {
        const text = (p.args ?? []).map((a) => a.value ?? a.description ?? a.type).join(' ');
        consoleErrors.push(text || 'console.error');
      }
    });
    on('Log.entryAdded', (p) => {
      if (p.entry?.level === 'error') consoleErrors.push(p.entry.text ?? 'log error');
    });
    on('Runtime.exceptionThrown', (p) => {
      pageErrors.push(p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? 'uncaught exception');
    });
    on('Network.requestWillBeSent', (p) => {
      reqUrls.set(p.requestId, p.request?.url ?? '');
    });
    on('Network.responseReceived', (p) => {
      const url = p.response?.url ?? reqUrls.get(p.requestId) ?? '';
      if (url.startsWith(baseUrl) && p.response.status >= 400) failedRequests.push(`${p.response.status} ${url}`);
    });
    on('Network.loadingFailed', (p) => {
      const url = reqUrls.get(p.requestId) ?? '';
      if (url.startsWith(baseUrl) && !p.canceled) failedRequests.push(`${p.errorText || 'failed'} ${url}`);
    });

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Log.enable');
    await send('Network.enable');

    let viewport = DESKTOP;
    const setViewport = async (v: typeof DESKTOP) => {
      viewport = v;
      await send('Emulation.setDeviceMetricsOverride', { width: v.width, height: v.height, deviceScaleFactor: 1, mobile: v.mobile });
      await evaluate(SETTLE_EXPR);
    };
    await send('Emulation.setDeviceMetricsOverride', { width: DESKTOP.width, height: DESKTOP.height, deviceScaleFactor: 1, mobile: false });

    const loaded = waitForEvent('Page.loadEventFired', PAGE_LOAD_TIMEOUT_MS);
    await send('Page.navigate', { url: baseUrl });
    await loaded;

    // Wait for the async /api/specs + /api/status boot and the first document render.
    let booted = false;
    for (let i = 0; i < 100; i++) {
      const ready = await evaluate<boolean>(`Boolean(document.querySelector('#main[data-ready="true"]') && document.querySelector('#doc h1') && document.getElementById('specBtn'))`);
      if (ready) { booted = true; break; }
      await sleep(50);
    }
    if (!booted) throw new Error('Workspace did not finish booting within 5s after Page.loadEventFired');
    await evaluate(HELPERS_EXPR);
    await evaluate(SETTLE_EXPR);

    const invariantViolations: { context: string; issues: string[] }[] = [];
    let checksRun = 0;

    const assertInvariants = async (context: string) => {
      await evaluate(SETTLE_EXPR);
      checksRun++;
      const res = await evaluate<{ issues: string[]; page: string | null }>(INVARIANT_CHECK_EXPR);
      const stepIssues = [...(res?.issues ?? [])];
      if (consoleErrors.length) stepIssues.push(`console errors (${consoleErrors.length}): ${consoleErrors[0]}`);
      if (pageErrors.length) stepIssues.push(`page errors (${pageErrors.length}): ${pageErrors[0]}`);
      if (failedRequests.length) stepIssues.push(`failed requests (${failedRequests.length}): ${failedRequests[0]}`);
      if (stepIssues.length) invariantViolations.push({ context: `${context} @${viewport.width}x${viewport.height}`, issues: stepIssues });
      return res;
    };

    const shotsTaken: string[] = [];
    const shot = async (name: string) => {
      if (!shots) return;
      mkdirSync(shots, { recursive: true });
      await evaluate(SETTLE_EXPR);
      const { data } = await send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
      const file = path.join(shots, `${name}-${viewport.width}.png`);
      writeFileSync(file, Buffer.from(data, 'base64'));
      shotsTaken.push(file);
    };

    const mouse = (type: string, x: number, y: number, buttons = 0) =>
      send('Input.dispatchMouseEvent', { type, x, y, button: buttons || type === 'mouseReleased' ? 'left' : 'none', buttons, clickCount: type === 'mouseMoved' ? 0 : 1 });
    const hover = async (selector: string, index = 0) => {
      const at = await evaluate<{ x: number; y: number }>(`__v.center(__v.qa(${JSON.stringify(selector)})[${index}])`);
      await mouse('mouseMoved', at.x, at.y);
      await evaluate(SETTLE_EXPR);
    };
    const waitFor = async (expr: string, what: string, ms = 4000) => {
      for (let t = 0; t < ms; t += 40) {
        if (await evaluate<boolean>(`Boolean(${expr})`)) return;
        await sleep(40);
      }
      throw new Error(`Timed out waiting for ${what}`);
    };
    const closeOverlays = () => evaluate(`(() => {
      document.querySelector('#overlay .close')?.click();
      if (document.body.dataset.page === 'handoff') document.getElementById('btnHandoff').click();
      if (document.getElementById('evidence').classList.contains('open')) document.getElementById('sheetClose')?.click();
      if (document.querySelector('.menu')) document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    })()`);

    const loadSpec = (id: string) => evaluate<boolean>(`__v.load(${JSON.stringify(id)})`);
    const goTo = (page: string) => evaluate(`__v.go(${JSON.stringify(page)})`);
    const click = (selector: string) => evaluate(`__v.q(${JSON.stringify(selector)}).click()`);
    const specIds = await evaluate<string[]>(`__v.specs()`);

    // -----------------------------------------------------------------------
    // Pass 1: Structured Smoke Pass
    // -----------------------------------------------------------------------
    const smokeChecks: { name: string; ok: boolean; detail: string }[] = [];
    const runSmoke = async (name: string, fn: () => Promise<string>) => {
      const before = invariantViolations.length;
      const detail = await fn();
      await assertInvariants(`smoke:${name}`);
      const ok = invariantViolations.length === before;
      smokeChecks.push({ name, ok, detail: detail ?? 'ok' });
    };

    await runSmoke('Initial render: top bar, Spec page, first unresolved guarantee selected', async () => {
      if (specIds.length < 5) throw new Error(`Expected >=5 specs in the switcher, got ${specIds.length}`);
      const first = await evaluate<{ page: string; sel: string | null; firstOpen: string | null; solid: boolean; unresolved: number }>(`(() => {
        const rows = __v.qa('#doc .g[data-inv]');
        const open = rows.find((g) => g.classList.contains('bad')) ?? rows.find((g) => g.classList.contains('warn'));
        return { page: document.body.dataset.page, sel: __v.q('#doc .g.sel')?.dataset.inv ?? null, firstOpen: open?.dataset.inv ?? null,
          solid: __v.q('#btnHandoff').classList.contains('solid'), unresolved: rows.filter((g) => !g.classList.contains('ok')).length };
      })()`);
      if (first.page !== 'spec') throw new Error(`Default page is ${first.page}, expected spec`);
      if (first.firstOpen && first.sel !== first.firstOpen) throw new Error(`Selected ${first.sel} on load, expected first unresolved ${first.firstOpen}`);
      if (first.solid !== (first.unresolved === 0)) throw new Error('Hand off button weight disagrees with the guarantees');
      await shot('spec');
      return `${specIds.length} specs in the switcher, ${first.sel} selected`;
    });

    await runSmoke('Spec switcher: every spec on Spec, Diagram (modes + dock), and Audit', async () => {
      let modeSwitches = 0;
      let dockSwitches = 0;
      const last = await evaluate<string>(`(() => { __v.q('#specBtn').click(); const m = __v.q('#specMenu'); const t = m.lastElementChild.id; __v.q('#specBtn').click(); return t; })()`);
      if (last !== 'newSpec') throw new Error(`Spec menu ends with #${last}, expected New spec…`);
      for (const id of specIds) {
        if (!await evaluate<boolean>(`__v.load(${JSON.stringify(id)})`)) throw new Error(`Spec ${id} is not in the switcher`);
        const title = await evaluate<{ bar: string; doc: string; menu: boolean }>(`({ bar: __v.q('#specBtn .spec-t').textContent, doc: __v.q('#doc h1').textContent, menu: Boolean(__v.q('#specMenu')) })`);
        if (title.bar !== title.doc) throw new Error(`Switcher says "${title.bar}" but the document is "${title.doc}"`);
        if (title.menu) throw new Error('Spec menu stayed open after choosing a spec');
        await assertInvariants(`smoke:spec:${id}`);
        await goTo('diagram');
        await assertInvariants(`smoke:spec:${id}:diagram`);
        const modeIds = await evaluate<string[]>(`__v.qa('#stageHead .modes button').map((b) => b.id)`);
        for (const mode of [...modeIds, modeIds[0]]) {
          if (!mode) continue;
          await evaluate(`document.getElementById(${JSON.stringify(mode)})?.click()`);
          await assertInvariants(`smoke:spec:${id}:${mode}`);
          modeSwitches++;
        }
        for (const tabId of ['tab-walk', 'tab-diff']) {
          await evaluate(`document.getElementById(${JSON.stringify(tabId)})?.click()`);
          await assertInvariants(`smoke:spec:${id}:${tabId}`);
          dockSwitches++;
        }
        await goTo('audit');
        await assertInvariants(`smoke:spec:${id}:audit`);
        await goTo('spec');
      }
      return `${specIds.length} specs, ${modeSwitches} mode switches, ${dockSwitches} dock switches`;
    });

    await runSmoke('Guarantees: select each, evidence follows, trace steps by click and arrow keys', async () => {
      let selected = 0;
      let stepped = 0;
      for (const id of specIds) {
        await loadSpec(id);
        const invs = await evaluate<string[]>(`__v.qa('#doc .g[data-inv]').map((g) => g.dataset.inv)`);
        for (const inv of invs) {
          const res = await evaluate<{ sel: boolean; title: string; status: string; want: string; steps: number }>(`(() => {
            const g = __v.q('#doc .g[data-inv="${inv}"]');
            g.querySelector('.g-b').click();
            return { sel: g.classList.contains('sel'), title: __v.q('#evTitle')?.textContent ?? '', status: __v.q('#evStatus')?.textContent ?? '', want: g.dataset.status, steps: __v.qa('#story .st').length };
          })()`);
          if (!res.sel || !res.title) throw new Error(`Clicking guarantee ${inv} did not select it and fill the evidence column`);
          const phrase: Record<string, RegExp> = { violated: /^Broken in \d+ steps?/, ambiguous: /^Depends on (an |the )?open question/, proven: /^Holds across every reachable state/, bounded: /^Checked \d+ steps? deep/ };
          if (phrase[res.want] && !phrase[res.want].test(res.status)) throw new Error(`Status "${res.status}" does not read as ${res.want}`);
          selected++;
          await assertInvariants(`smoke:guarantee:${id}:${inv}`);
          if (res.steps > 1) {
            const walk = await evaluate<{ first: number; afterKey: number; afterClick: number; viol: boolean }>(`(() => {
              const at = () => __v.qa('#story .st').findIndex((s) => s.classList.contains('now'));
              __v.q('#story .st .st-b').click();
              const first = at();
              __v.key(document.body, 'ArrowRight');
              const afterKey = at();
              __v.qa('#story .st').at(-1).querySelector('.st-b').click();
              return { first, afterKey, afterClick: at(), viol: Boolean(__v.q('#violation')) };
            })()`);
            if (walk.first !== 0 || walk.afterKey !== 1 || walk.afterClick !== res.steps - 1) throw new Error(`Trace stepping went ${walk.first} → ${walk.afterKey} → ${walk.afterClick} over ${res.steps} steps`);
            if (res.want === 'violated' && !walk.viol) throw new Error(`Broken guarantee ${inv} does not end on the violated value`);
            stepped++;
            await assertInvariants(`smoke:guarantee:${id}:${inv}:stepped`);
          }
        }
      }
      await loadSpec(specIds[0]);
      const played = await evaluate<boolean>(`(() => { const b = __v.q('#evPlay'); if (!b || b.disabled) return false; b.click(); return true; })()`);
      if (played) { await sleep(120); await evaluate(`__v.q('#evPlay')?.click()`); }
      return `${selected} guarantees selected, ${stepped} traces stepped${played ? ', Play toggled' : ''}`;
    });

    let questionSpec: string | null = null;
    await runSmoke('Inline question: hover previews in the evidence column, click locks, Undo reopens', async () => {
      for (const id of specIds) {
        await loadSpec(id);
        if (await evaluate<boolean>(`__v.qa('#question .reading').length >= 2`)) { questionSpec = id; break; }
      }
      if (!questionSpec) throw new Error('No spec surfaced an inline open question');
      const where = await evaluate<{ inDoc: boolean; lead: string; rail: boolean }>(`({ inDoc: __v.q('#doc').contains(__v.q('#question')), lead: __v.q('#question .q-lead').textContent, rail: Boolean(__v.q('#assumptions, .receipt, #qdock')) })`);
      if (!where.inDoc || where.rail) throw new Error('The open question is not inline in the document');
      if (!where.lead.startsWith('These rules don’t say:')) throw new Error(`Question lead reads "${where.lead.slice(0, 40)}"`);
      const seen: string[] = [];
      for (const i of [0, 1]) {
        await hover('#question .reading', i);
        const p = await evaluate<{ on: number; reading: string; title: string }>(`({ on: __v.qa('#question .reading').findIndex((b) => b.classList.contains('on')), reading: __v.q('#evReading')?.textContent ?? '', title: __v.q('#evTitle')?.textContent ?? '' })`);
        if (p.on !== i) throw new Error(`Hovering reading ${i} previewed reading ${p.on}`);
        if (!p.reading) throw new Error(`Hovering reading ${i} did not show its preview in the evidence column`);
        seen.push(p.reading);
        await assertInvariants(`smoke:question:preview-${i}`);
        if (i === 0) await shot('question');
      }
      if (seen[0] === seen[1]) throw new Error('Both readings previewed the same evidence');
      const assumption = await evaluate<string>(`__v.q('#question').dataset.assumption`);
      await click('#question .reading');
      const locked = await evaluate<{ note: string; same: boolean }>(`({ note: __v.q('#doc [data-note="clarified"]')?.textContent ?? '', same: __v.q('#question')?.dataset.assumption === ${JSON.stringify(assumption)} })`);
      if (!locked.note.startsWith('Clarified:') || locked.same) throw new Error('Locking a reading did not collapse the question into a Clarified note');
      await assertInvariants('smoke:question:locked');
      await click('#doc [data-undo]');
      const reopened = await evaluate<boolean>(`__v.q('#question')?.dataset.assumption === ${JSON.stringify(assumption)} && !__v.q('#doc [data-note="clarified"]')`);
      if (!reopened) throw new Error('Undo did not reopen the question');
      return `previewed 2 readings on ${questionSpec}, locked to a Clarified note, undone`;
    });

    await runSmoke('Live values: arrow keys, steppers, sideways drag, switches, then Reset edits', async () => {
      let nums = 0;
      let switches = 0;
      let dragged = 0;
      for (const id of specIds) {
        await loadSpec(id);
        const before = await evaluate<string>(`__v.q('#doc').textContent`);
        const num = await evaluate<{ name: string; v0: number; step: number; canInc: boolean; cobalt: string; bg: string } | null>(`(() => {
          const el = __v.qa('#doc .live.num').find((e) => !e.querySelector('.step.inc').disabled && !e.querySelector('.step.dec').disabled) ?? __v.q('#doc .live.num');
          if (!el) return null;
          const cs = getComputedStyle(el);
          return { name: el.dataset.param, v0: Number(el.getAttribute('aria-valuenow')), step: 0, canInc: !el.querySelector('.step.inc').disabled, cobalt: cs.color, bg: cs.backgroundColor };
        })()`);
        if (num) {
          if (num.cobalt !== 'rgb(36, 64, 230)') throw new Error(`Live value ${num.name} is ${num.cobalt}, expected cobalt`);
          if (viewport === DESKTOP && num.bg !== 'rgba(0, 0, 0, 0)') throw new Error(`Live value ${num.name} has a tinted background ${num.bg}`);
          const sel = `#doc .live.num[data-param="${num.name}"]`;
          const now = () => evaluate<number>(`Number(__v.q('${sel}').getAttribute('aria-valuenow'))`);
          const key = num.canInc ? 'ArrowRight' : 'ArrowLeft';
          await evaluate(`(() => { const el = __v.q('${sel}'); el.focus(); __v.key(el, '${key}'); })()`);
          const v1 = await now();
          if (v1 === num.v0) throw new Error(`Arrow key did not change live value ${num.name}`);
          await assertInvariants(`smoke:live:${id}:key`);
          await evaluate(`__v.q('${sel} .step.${num.canInc ? 'dec' : 'inc'}').click()`);
          const v2 = await now();
          if (v2 !== num.v0) throw new Error(`Stepper did not bring ${num.name} back (${num.v0} → ${v1} → ${v2})`);
          const at = await evaluate<{ x: number; y: number }>(`__v.center(__v.q('${sel} .live-v'))`);
          await mouse('mousePressed', at.x, at.y, 1);
          for (const dx of [12, 30, 60]) await mouse('mouseMoved', at.x + (num.canInc ? dx : -dx), at.y, 1);
          await mouse('mouseReleased', at.x + (num.canInc ? 60 : -60), at.y, 0);
          await evaluate(SETTLE_EXPR);
          if (await now() !== num.v0) dragged++;
          if (await evaluate<boolean>(`document.documentElement.classList.contains('scrubbing')`)) throw new Error('Drag left the page in scrubbing mode');
          await assertInvariants(`smoke:live:${id}:drag`);
          nums++;
        }
        const sw = await evaluate<string | null>(`__v.q('#doc .live.sw')?.dataset.param ?? null`);
        if (sw) {
          const flipped = await evaluate<boolean>(`(() => { const el = __v.q('#doc .live.sw[data-param="${sw}"]'); const a = el.getAttribute('aria-checked'); el.click(); return __v.q('#doc .live.sw[data-param="${sw}"]').getAttribute('aria-checked') !== a; })()`);
          if (!flipped) throw new Error(`Switch ${sw} did not flip`);
          await assertInvariants(`smoke:live:${id}:switch`);
          switches++;
        }
        if (num || sw) {
          if (await evaluate<boolean>(`__v.menu('menuReset')`)) {
            const after = await evaluate<string>(`__v.q('#doc').textContent`);
            if (after !== before) throw new Error(`Reset edits did not restore the document for ${id}`);
          }
        }
      }
      if (!nums) throw new Error('No spec has a live numeric value in its prose');
      if (!dragged) throw new Error('Sideways drag never changed a live value');
      return `${nums} numeric values edited (${dragged} by drag), ${switches} switches flipped, edits reset`;
    });

    await runSmoke('Propose a fix: inline del/ins diff, Discard, Apply, Reset', async () => {
      for (const id of specIds) {
        await loadSpec(id);
        const has = await evaluate<boolean>(`(() => { const g = __v.q('#doc .g.bad .g-b'); if (!g) return false; g.click(); const b = __v.q('#proposeFix'); if (!b || b.disabled) return false; b.click(); return true; })()`);
        if (!has) continue;
        await waitFor(`['ready', 'none', 'error'].includes(__v.q('#fixState')?.dataset.state)`, 'a proposed fix', 9000);
        if (!await evaluate<boolean>(`Boolean(__v.q('#fixState [data-fix="apply"]'))`)) continue;
        const diff = await evaluate<{ del: number; ins: number }>(`({ del: __v.qa('#fixState del').length, ins: __v.qa('#fixState ins').length })`);
        if (!diff.del && !diff.ins) throw new Error('The proposed fix shows no del/ins diff');
        const seen = await evaluate<{ by: string; raw: string[]; bottom: number; h: number }>(`({ by: __v.q('#fixBy')?.textContent ?? '', raw: __v.qa('#fixState del, #fixState ins').map((e) => e.textContent).filter((t) => /^(unknown|true|false)$/.test(t)),
          bottom: __v.q('#fixState [data-fix="apply"]').getBoundingClientRect().bottom, h: window.innerHeight })`);
        if (!/^(Found by|Suggested by)/.test(seen.by)) throw new Error(`The fix does not say where it came from ("${seen.by}")`);
        if (seen.raw.length) throw new Error(`The fix diff shows raw values: ${seen.raw.join(', ')}`);
        if (seen.bottom > seen.h) throw new Error(`Apply is below the fold (${Math.round(seen.bottom)} > ${seen.h})`);
        await assertInvariants(`smoke:fix:${id}:proposed`);
        await shot('fix');
        await click('#fixState [data-fix="discard"]');
        if (await evaluate<boolean>(`Boolean(__v.q('#fixState [data-fix="apply"]'))`)) throw new Error('Discard left the proposed fix on screen');
        await click('#proposeFix');
        await waitFor(`__v.q('#fixState [data-fix="apply"]')`, 'the fix to be proposed again');
        const bad = await evaluate<number>(`__v.qa('#doc .g.bad').length`);
        await click('#fixState [data-fix="apply"]');
        await evaluate(SETTLE_EXPR);
        const after = await evaluate<number>(`__v.qa('#doc .g.bad').length`);
        if (after >= bad) throw new Error(`Applying the fix left ${after} of ${bad} guarantees broken`);
        await assertInvariants(`smoke:fix:${id}:applied`);
        await evaluate(`__v.menu('menuReset')`);
        return `${id}: ${diff.del} removed / ${diff.ins} added, applied (${bad} → ${after} broken), reset`;
      }
      throw new Error('No broken guarantee produced a fix to propose');
    });

    await runSmoke('Add a guarantee: form opens from the ⋯ menu, validates, adds, removes', async () => {
      await loadSpec(specIds[0]);
      if (!await evaluate<boolean>(`__v.menu('menuAdd')`)) throw new Error('Add a guarantee is not available');
      await waitFor(`__v.q('#addForm')`, 'the guarantee form');
      const count = await evaluate<number>(`__v.qa('#doc .g[data-inv]').length`);
      await evaluate(`(() => {
        const set = (el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
        set(__v.q('#addName'), 'Verifier probe');
        set(__v.q('#addExpr'), '1 +');
      })()`);
      const invalid = await evaluate<boolean>(`Boolean(__v.q('#addForm .form-status.bad'))`);
      if (!invalid) throw new Error('A malformed expression was not flagged');
      await evaluate(`(() => { const el = __v.q('#addExpr'); el.value = '1 >= 0'; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await assertInvariants('smoke:add:valid');
      await evaluate(`__v.q('#addForm').requestSubmit()`);
      await evaluate(SETTLE_EXPR);
      const added = await evaluate<{ n: number; sel: string }>(`({ n: __v.qa('#doc .g[data-inv]').length, sel: __v.q('#doc .g.sel .txt')?.textContent ?? '' })`);
      if (added.n !== count + 1 || !added.sel.includes('Verifier probe')) throw new Error(`Adding a guarantee gave ${added.n} rows (was ${count}), selected "${added.sel}"`);
      await assertInvariants('smoke:add:added');
      await evaluate(`__v.q('#doc .g.sel .g-x')?.click()`);
      const removed = await evaluate<number>(`__v.qa('#doc .g[data-inv]').length`);
      if (removed !== count) throw new Error('Removing the added guarantee did not restore the list');
      await evaluate(`__v.menu('menuReset')`);
      return 'malformed expression flagged, guarantee added and selected, removed';
    });

    await runSmoke('Authoring loops: Edit rules, inline Add a guarantee, step-by-step Undo, other assumptions', async () => {
      await loadSpec(specIds[0]);
      const before = await evaluate<{ doc: string; first: string }>(`({ doc: __v.q('#doc').textContent, first: __v.q('#doc .clause .txt').textContent.slice(0, 24) })`);
      for (const how of ['inline', 'menu']) {
        await evaluate(how === 'inline' ? `__v.q('#editRules').click()` : `__v.menu('menuEdit')`);
        await evaluate(SETTLE_EXPR);
        const sheet = await evaluate<{ open: boolean; text: string }>(`({ open: Boolean(__v.q('#overlay #specInput')), text: __v.q('#specInput')?.value ?? '' })`);
        if (!sheet.open || !sheet.text.includes(before.first.slice(0, 12))) throw new Error(`Edit rules (${how}) did not open the sheet holding the current sentences`);
        if (sheet.text.split('\n').length < 2) throw new Error('Edit rules did not put one sentence per line');
        await assertInvariants(`smoke:authoring:edit-${how}`);
        await click('#overlay .sheet-foot .lk');
        if (await evaluate<string>(`__v.q('#doc').textContent`) !== before.doc) throw new Error('Cancelling Edit rules changed the spec on screen');
      }
      await click('#addGuarantee');
      await waitFor(`__v.q('#addForm') && !__v.q('#addGuarantee')`, 'the inline guarantee form');
      await assertInvariants('smoke:authoring:add-inline');
      await click('#addForm .add-row.end .lk');
      if (!await evaluate<boolean>(`Boolean(__v.q('#addGuarantee')) && !__v.q('#addForm')`)) throw new Error('Cancel did not put the Add a guarantee link back');

      if (await evaluate<boolean>(`Boolean(__v.q('#edits'))`)) throw new Error('An untouched spec says it has edits');
      const texts: string[] = [before.doc];
      await evaluate(`(() => { const el = __v.q('#doc .live.num'); el.focus(); __v.key(el, el.querySelector('.step.inc').disabled ? 'ArrowLeft' : 'ArrowRight'); })()`);
      texts.push(await evaluate<string>(`__v.q('#doc').textContent`));
      await click('#doc .live.sw');
      const two = await evaluate<string>(`__v.q('#edits')?.textContent ?? ''`);
      if (!two.startsWith('2 edits')) throw new Error(`After two edits the document says "${two}"`);
      await assertInvariants('smoke:authoring:two-edits');
      await click('#undoEdit');
      const one = await evaluate<{ line: string; doc: string }>(`({ line: __v.q('#edits')?.textContent ?? '', doc: __v.q('#doc').textContent })`);
      if (!one.line.startsWith('1 edit ') || one.doc !== texts[1]) throw new Error(`Undo did not go back exactly one edit ("${one.line}")`);
      if (!await evaluate<boolean>(`__v.menu('menuUndo')`)) throw new Error('Undo last edit is not available in the ⋯ menu');
      const zero = await evaluate<{ line: boolean; doc: string }>(`({ line: Boolean(__v.q('#edits')), doc: __v.q('#doc').textContent })`);
      if (zero.line || zero.doc !== before.doc) throw new Error('The second Undo did not restore the loaded spec');
      if (await evaluate<boolean>(`__v.menu('menuUndo')`)) throw new Error('Undo is offered with nothing to undo');

      let toggled = 0;
      for (const id of specIds) {
        await loadSpec(id);
        const n = await evaluate<number>(`__v.qa('#otherAssumptions li[data-assumption]').length`);
        if (!n) continue;
        const res = await evaluate<{ summary: string; closed: boolean; flipped: boolean; kept: boolean }>(`(() => {
          const d = __v.q('#otherAssumptions');
          const summary = d.querySelector('summary').textContent;
          const closed = !d.open;
          d.open = true;
          const li = d.querySelector('li[data-assumption]');
          const aid = li.dataset.assumption;
          const want = [...li.querySelectorAll('.seg-b')].find((b) => !b.classList.contains('on'));
          const value = want.dataset.value;
          want.click();
          const now = __v.q('#otherAssumptions li[data-assumption="' + aid + '"] .seg-b.on');
          const promoted = Boolean(__v.q('#question') || __v.q('.note') || __v.q('#edits'));
          const dAfter = __v.q('#otherAssumptions');
          return { summary, closed, flipped: now?.dataset.value === value || (!now && promoted), kept: dAfter ? dAfter.open : true };
        })()`);
        if (res.summary !== `Other assumptions (${n})` || !res.closed) throw new Error(`Other assumptions reads "${res.summary}" (closed by default: ${res.closed})`);
        if (!res.flipped) throw new Error(`Changing another assumption on ${id} did not take`);
        await assertInvariants(`smoke:authoring:assumption:${id}`);
        await evaluate(`__v.menu('menuReset')`);
        toggled++;
      }
      return `Edit rules prefilled twice and cancelled, inline Add a guarantee, 2 edits undone one at a time, ${toggled} other assumptions changed`;
    });

    await runSmoke('Diagram: scrubber, Diagram → link, zero truncated labels at 1440px', async () => {
      let scrubbed = 0;
      for (const id of specIds) {
        await loadSpec(id);
        const link = await evaluate<boolean>(`(() => { const a = __v.q('#toDiagram'); if (!a) return false; a.click(); return true; })()`);
        if (!link) await goTo('diagram');
        if (await evaluate<string>(`document.body.dataset.page`) !== 'diagram') throw new Error('Diagram → did not open the Diagram page');
        await assertInvariants(`smoke:diagram:${id}`);
        if (id === specIds[0]) await shot('diagram');
        const modeIds = await evaluate<string[]>(`__v.qa('#stageHead .modes button').map((b) => b.id)`);
        for (const mode of modeIds) {
          await evaluate(`document.getElementById(${JSON.stringify(mode)})?.click()`);
          const n = await evaluate<number>(`__v.qa('#scrub .dot, #scrub .fstep').length`);
          for (let i = 0; i < Math.min(n, 4); i++) {
            await evaluate(`__v.qa('#scrub .dot, #scrub .fstep')[${i}]?.click()`);
            await assertInvariants(`smoke:diagram:${id}:${mode}:scrub-${i}`);
            scrubbed++;
          }
          for (const btn of ['nextBtn', 'prevBtn']) {
            await evaluate(`document.getElementById('${btn}')?.click()`);
            await assertInvariants(`smoke:diagram:${id}:${mode}:${btn}`);
          }
        }
        await goTo('spec');
      }
      await evaluate(`__v.load(${JSON.stringify(specIds[0])}); __v.go('diagram')`);
      const picker = await evaluate<{ options: string[]; value: string }>(`({ options: __v.qa('#stageInv option').map((o) => o.value).filter(Boolean), value: __v.q('#stageInv')?.value ?? '' })`);
      if (!picker.options.length) throw new Error('The Diagram page has no guarantee selector');
      const other = picker.options.find((o) => o !== picker.value);
      if (other) {
        const head = await evaluate<{ before: string; after: string; page: string; value: string }>(`(() => {
          const before = __v.q('#stageHead h1').textContent;
          const sel = __v.q('#stageInv'); sel.value = ${JSON.stringify(other)}; sel.dispatchEvent(new Event('change', { bubbles: true }));
          return { before, after: __v.q('#stageHead h1').textContent, page: document.body.dataset.page, value: __v.q('#stageInv').value };
        })()`);
        if (head.page !== 'diagram' || head.value !== other || head.before === head.after) throw new Error(`Choosing another guarantee on the Diagram did not switch the trace (${JSON.stringify(head)})`);
        await assertInvariants('smoke:diagram:picker');
      }
      await evaluate(`document.getElementById('nextBtn')?.click(); document.getElementById('prevBtn')?.click()`);
      for (let i = 0; i < 8 && !await evaluate<boolean>(`Boolean(__v.q('#caption .ref'))`); i++) await evaluate(`document.getElementById(${i ? "'nextBtn'" : "'prevBtn'"})?.click()`);
      const cite = await evaluate<{ ref: string; page: string; cited: string | null; inView: boolean } | null>(`(() => {
        const ref = __v.q('#caption .ref');
        if (!ref) return null;
        const id = ref.textContent.trim();
        ref.click();
        const el = __v.q('#doc .cited');
        const r = el?.getBoundingClientRect();
        return { ref: id, page: document.body.dataset.page, cited: el?.dataset.clause ?? null, inView: Boolean(r && r.top >= 0 && r.bottom <= window.innerHeight) };
      })()`);
      if (!cite) throw new Error('No step on the Diagram cites the sentence it comes from');
      if (cite.page !== 'spec' || cite.cited !== cite.ref || !cite.inView) throw new Error(`The clause reference did not lead to its sentence on the Spec page (${JSON.stringify(cite)})`);
      await assertInvariants('smoke:diagram:ref');
      return `${specIds.length} specs, ${scrubbed} scrubber stops, no clipped labels, guarantee selector${other ? ' switched' : ''}, ${cite.ref} cited on Spec`;
    });

    await runSmoke('Audit: read-back table, honest offline notice, provenance, out of scope', async () => {
      const kinds = new Set<string>();
      let sets = 0;
      for (const id of specIds) {
        await loadSpec(id);
        const withValues = await evaluate<string[]>(`__v.qa('#doc .clause[data-clause]').filter((c) => c.querySelector('.loose .live[data-param]')).map((c) => c.dataset.clause)`);
        await goTo('audit');
        const mapped = await evaluate<{ sets: string[]; mixed: string[]; texts: string[] }>(`(() => {
          const rows = __v.qa('#auditTable tbody tr');
          return { sets: rows.filter((r) => r.querySelector('[data-modeled="sets"]')).map((r) => r.dataset.clause),
            mixed: rows.filter((r) => r.querySelector('[data-modeled="none"]') && r.querySelector('.back-m, .back-item')).map((r) => r.dataset.clause),
            texts: __v.qa('#auditTable [data-modeled="sets"]').map((e) => e.textContent) };
        })()`);
        const lost = withValues.filter((c) => !mapped.sets.includes(c));
        if (lost.length) throw new Error(`Audit calls ${id} clause ${lost[0]} context-only although it sets a value`);
        if (mapped.mixed.length) throw new Error(`Audit row ${mapped.mixed[0]} of ${id} is both context-only and modeled`);
        if (mapped.texts.some((t) => !/^Sets: \w+ = \S/.test(t))) throw new Error(`Audit "Sets" line reads "${mapped.texts[0]}"`);
        sets += mapped.sets.length;
        const a = await evaluate<{ rows: number; clauses: number; state: string; note: string; run: boolean; kind: string }>(`({
          rows: __v.qa('#auditTable tbody tr').length, clauses: 0, state: __v.q('#backState').dataset.state, note: __v.q('#backState').textContent,
          run: Boolean(__v.q('#runBack') && !__v.q('#runBack').disabled), kind: __v.q('#provenance').dataset.kind })`);
        if (!a.rows) throw new Error(`Audit table for ${id} is empty`);
        if (a.state !== 'unavailable' || !/unavailable in this mode/.test(a.note)) throw new Error(`Offline read-back state is "${a.state}": ${a.note.slice(0, 60)}`);
        if (a.run) throw new Error('Read-back can be requested while live features are unavailable');
        kinds.add(a.kind);
        await assertInvariants(`smoke:audit:${id}`);
        if (id === specIds[0]) await shot('audit');
      }
      await goTo('spec');
      if (!sets) throw new Error('No audit row shows the values a sentence sets');
      return `${specIds.length} specs audited, ${sets} value-setting sentences mapped, read-back plainly unavailable, provenance: ${[...kinds].join(', ')}`;
    });

    await runSmoke('Handoff page: file tabs, Rendered/Markdown, Run & MCP, Copy prompt, no scrim', async () => {
      await evaluate(`__v.load(${JSON.stringify(specIds[0])}); document.getElementById('btnHandoff').click()`);
      await waitFor(`document.body.dataset.page === 'handoff' && __v.q('#fileTabs')`, 'the handoff page');
      await assertInvariants('smoke:handoff:open');
      await shot('handoff');
      const tabs = await evaluate<string[]>(`__v.qa('#fileTabs .tab').map((b) => b.textContent.trim())`);
      for (const want of ['SPEC.md', 'model_z3.py', 'test_model.py', 'sut_adapter.py', 'Run & MCP']) {
        if (!tabs.includes(want)) throw new Error(`Handoff is missing the ${want} tab`);
      }
      const visit = [...tabs, 'SPEC.md'];
      for (const t of visit) {
        await evaluate(`__v.qa('#fileTabs .tab').find((b) => b.textContent.trim() === ${JSON.stringify(t)}).click()`);
        const body = await evaluate<number>(`(__v.q('#viewer') ?? __v.q('#mcpSetup')).textContent.length`);
        if (body < 40) throw new Error(`The ${t} tab is empty`);
        if (!await evaluate<boolean>(`__v.q('.file-actions #copyPrompt')?.textContent === 'Copy prompt for Claude Code'`)) throw new Error(`The ${t} tab has no Copy prompt for Claude Code`);
        if (t === 'Run & MCP' && !await evaluate<boolean>(`__v.q('#mcpSetup').textContent.includes('diff_specs')`)) throw new Error('Run & MCP does not list diff_specs');
        await assertInvariants(`smoke:handoff:${t}`);
      }
      for (const view of ['markdown', 'rendered']) {
        await evaluate(`__v.q('.seg-b[data-view="${view}"]')?.click()`);
        await assertInvariants(`smoke:handoff:view:${view}`);
      }
      const actions = await evaluate<boolean>(`Boolean(__v.q('#copyFile') && __v.q('#downloadFile') && __v.q('#downloadAll'))`);
      if (!actions) throw new Error('Handoff is missing Copy / Download');
      const callout = await evaluate<{ issues: boolean; solid: boolean; label: string }>(`({ issues: Boolean(__v.q('#handoffIssues')), solid: __v.q('#btnHandoff').classList.contains('solid'), label: __v.q('#btnHandoff').getAttribute('aria-label') })`);
      if (callout.issues === callout.solid) throw new Error('Unresolved-issues callout disagrees with the Hand off button');
      if (callout.label !== (callout.solid ? 'Hand off' : 'Hand off (draft)')) throw new Error(`Hand off button is labelled "${callout.label}"`);
      await evaluate(`document.getElementById('btnHandoff').click()`);
      if (await evaluate<string>(`document.body.dataset.page`) !== 'spec') throw new Error('Closing the handoff did not return to the spec');
      return `${tabs.length} file tabs, 2 views, ${callout.issues ? 'unresolved-issues callout shown' : 'ready to hand off'}`;
    });

    await runSmoke('New spec sheet: starters, upload, Advanced (zero .scrim flash)', async () => {
      await evaluate(`(() => { __v.q('#specBtn').click(); __v.q('#newSpec').click(); })()`);
      await evaluate(SETTLE_EXPR);
      if (!await evaluate<boolean>(`__v.keep()`)) throw new Error('New spec sheet did not mount');
      await assertInvariants('smoke:composer:open');
      await shot('new-spec');
      const starters = await evaluate<number>(`__v.qa('#overlay .starter').length`);
      if (starters !== 3) throw new Error(`Expected 3 starter links, got ${starters}`);
      for (let i = 0; i < starters; i++) {
        const len = await evaluate<number>(`(() => { __v.qa('#overlay .starter')[${i}].click(); return __v.q('#specInput').value.length; })()`);
        if (len < 40) throw new Error(`Starter ${i} did not fill the textarea`);
        await assertInvariants(`smoke:composer:starter-${i}`);
        if (!await evaluate<boolean>(`__v.kept()`)) throw new Error(`.scrim or dialog DOM node re-mounted on starter ${i}`);
      }
      const offline = await evaluate<{ note: string; disabled: boolean; upload: string }>(`({ note: __v.q('#composerOffline')?.textContent ?? '', disabled: __v.q('#formalizeBtn').disabled, upload: __v.q('#specFile')?.accept ?? '' })`);
      if (!/unavailable in this mode/.test(offline.note) || !offline.disabled) throw new Error('Offline drafting is not plainly unavailable');
      if (!offline.upload.includes('.md') || !offline.upload.includes('.txt')) throw new Error(`Upload accepts "${offline.upload}"`);
      for (const open of [true, false, true]) {
        await evaluate(`(() => { const d = __v.q('#advanced'); d.open = ${open}; })()`);
        await sleep(30);
        await assertInvariants(`smoke:composer:advanced-${open}`);
        if (!await evaluate<boolean>(`__v.kept()`)) throw new Error('.scrim or dialog DOM node re-mounted when toggling Advanced');
      }
      const loadedJson = await evaluate<boolean>(`(() => { __v.q('#jsonFromSpec')?.click(); return (__v.q('#jsonInput')?.value.length ?? 0) > 100 && __v.kept(); })()`);
      if (!loadedJson) throw new Error('Advanced did not offer the current model as JSON');
      await evaluate(`__v.key(document.body, 'Escape')`);
      if (await evaluate<boolean>(`Boolean(__v.q('.scrim'))`)) throw new Error('Escape did not close the New spec sheet');
      return `${starters} starters + 3 Advanced toggles, .scrim & dialog identity preserved, Escape closes`;
    });

    await runSmoke('Compare with plain Claude: opens from ⋯, plainly unavailable offline', async () => {
      if (!await evaluate<boolean>(`__v.menu('menuCompare')`)) throw new Error('Compare is not in the ⋯ menu');
      await evaluate(SETTLE_EXPR);
      const c = await evaluate<{ state: string; note: string; cols: number }>(`({ state: __v.q('#compareState')?.dataset.state ?? '', note: __v.q('#compareState')?.textContent ?? '', cols: __v.qa('#overlay .col').length })`);
      if (c.cols !== 2) throw new Error(`Compare shows ${c.cols} columns`);
      if (!/unavailable in this mode/.test(c.note)) throw new Error(`Compare offline state "${c.state}" reads: ${c.note.slice(0, 60)}`);
      await assertInvariants('smoke:compare:open');
      await click('#overlay .close');
      return `two columns, state "${c.state}", no canned reply`;
    });

    await runSmoke('390×844: one column, evidence bottom sheet, zero horizontal overflow', async () => {
      await setViewport(PHONE);
      let sheets = 0;
      for (const id of specIds) {
        await loadSpec(id);
        await assertInvariants(`smoke:phone:${id}:spec`);
        if (id === specIds[0]) await shot('spec');
        const row = await evaluate<boolean>(`(() => { const g = __v.q('#doc .g[data-inv] .g-b'); if (!g) return false; g.scrollIntoView({ block: 'center' }); g.click(); return true; })()`);
        if (row) {
          const open = await evaluate<{ open: boolean; back: boolean; w: number }>(`({ open: __v.q('#evidence').classList.contains('open'), back: !__v.q('#sheetBack').hidden, w: __v.q('#evidence').getBoundingClientRect().width })`);
          if (!open.open || !open.back || open.w > 390) throw new Error(`Tapping a guarantee did not open the evidence sheet (${JSON.stringify(open)})`);
          await assertInvariants(`smoke:phone:${id}:sheet`);
          if (id === specIds[0]) await shot('sheet');
          await click('#sheetClose');
          if (await evaluate<boolean>(`__v.q('#evidence').classList.contains('open')`)) throw new Error('The evidence sheet did not close');
          sheets++;
        }
        for (const page of ['diagram', 'audit']) {
          await evaluate(`__v.go('${page}')`);
          await assertInvariants(`smoke:phone:${id}:${page}`);
          if (id === specIds[0]) await shot(page);
        }
        await evaluate(`document.getElementById('btnHandoff').click()`);
        await assertInvariants(`smoke:phone:${id}:handoff`);
        if (id === specIds[0]) await shot('handoff');
        await evaluate(`document.getElementById('btnHandoff').click(); __v.go('spec')`);
      }
      if (questionSpec) {
        await loadSpec(questionSpec);
        const touch = await evaluate<{ inDoc: boolean; steppers: boolean }>(`({ inDoc: __v.q('#doc').contains(__v.q('#question')), steppers: __v.qa('#doc .live.num .steppers').every((s) => s.getClientRects().length > 0) })`);
        if (!touch.inDoc) throw new Error('The open question is not in the document on a phone');
        if (!touch.steppers) throw new Error('Touch steppers are not visible on a phone');
        const ink = await evaluate<{ wrap: string; value: string; hint: string }>(`({ wrap: getComputedStyle(__v.q('#doc .live.num')).borderBottomStyle, value: getComputedStyle(__v.q('#doc .live.num .live-v')).borderBottomStyle, hint: __v.q('#question .q-hint').innerText.trim() })`);
        if (ink.wrap !== 'none' || ink.value !== 'dotted') throw new Error(`The dotted underline runs under the steppers (${JSON.stringify(ink)})`);
        if (/Point at/.test(ink.hint)) throw new Error(`The question hint on a phone reads "${ink.hint}"`);
        const assumption = await evaluate<string>(`__v.q('#question').dataset.assumption`);
        const tap = (i: number) => evaluate(`(() => { const b = __v.qa('#question .reading')[${i}]; b.scrollIntoView({ block: 'center' }); b.click(); })()`);
        const state = () => evaluate<{ open: boolean; use: string | null; reading: string; asked: boolean; note: boolean }>(`({ open: __v.q('#evidence').classList.contains('open'), use: __v.q('#useReading')?.dataset.value ?? null,
          reading: __v.q('#evReading')?.textContent ?? '', asked: __v.q('#question')?.dataset.assumption === ${JSON.stringify(assumption)}, note: Boolean(__v.q('#doc [data-note="clarified"]')) })`);
        await tap(0);
        const first = await state();
        if (!first.open || !first.use || !first.reading || !first.asked || first.note) throw new Error(`Tapping a reading did not preview it in the evidence sheet (${JSON.stringify(first)})`);
        await assertInvariants('smoke:phone:question:preview');
        await shot('question-sheet');
        await click('#sheetClose');
        const closed = await state();
        if (closed.open || !closed.asked || closed.note) throw new Error('Closing the evidence sheet settled the question');
        await tap(1);
        const second = await state();
        if (!second.open || second.use === first.use) throw new Error('Tapping the other reading did not preview it');
        await click('#useReading');
        const used = await state();
        if (used.open || used.asked || !used.note) throw new Error(`Use this reading did not settle the question (${JSON.stringify(used)})`);
        await assertInvariants('smoke:phone:question:used');
        await click('#doc [data-undo]');
        if (!(await state()).asked) throw new Error('Undo did not reopen the question on a phone');
        await evaluate(`__v.q('#question').scrollIntoView({ block: 'center' })`);
        await shot('question');
      }
      for (const open of [`(() => { __v.q('#specBtn').click(); __v.q('#newSpec').click(); })()`, `__v.menu('menuCompare')`]) {
        await evaluate(open);
        await assertInvariants('smoke:phone:sheet');
        await click('#overlay .close');
      }
      await setViewport(DESKTOP);
      return `${specIds.length} specs × 4 pages, ${sheets} evidence sheets opened and closed`;
    });

    // -----------------------------------------------------------------------
    // Pass 2: Seeded Property-Based UI Fuzzer
    // -----------------------------------------------------------------------
    const rng = createRng(seed);
    const actionCounts: Record<string, number> = {};
    const fuzzTrace: { step: number; action: string; detail: string }[] = [];
    const pickInt = (n: number) => Math.floor(rng() * n);

    for (let step = 1; step <= steps; step++) {
      const available = await evaluate<string[]>(`(() => {
        const page = document.body.dataset.page;
        if (__v.q('#overlay [role="dialog"]')) return ['close_sheet', ...(__v.q('#overlay .starter') ? ['starter', 'toggle_advanced'] : [])];
        if (__v.q('#evidence').classList.contains('open')) return ['close_evidence', 'step_trace', ...(__v.q('#useReading') ? ['use_reading'] : [])];
        if (page === 'handoff') return ['file_tab', 'file_tab', 'file_view', 'close_handoff'];
        const a = ['switch_spec', 'switch_spec', 'go_page', 'go_page', 'resize', 'open_handoff', 'new_spec', 'compare', 'edit_rules', 'undo_edit'];
        a.push('reset_edits');
        if (page === 'spec') {
          if (__v.q('#doc .g[data-inv]')) a.push('select_guarantee', 'select_guarantee', 'step_trace');
          if (__v.q('#question .reading')) a.push('hover_reading', 'lock_reading');
          if (__v.q('#doc [data-undo]')) a.push('undo_reading');
          if (__v.q('#doc .live.num')) a.push('nudge_value', 'nudge_value');
          if (__v.q('#doc .live.sw')) a.push('flip_switch');
          if (__v.q('#doc .lead-lk')) a.push('lead_jump');
          if (__v.q('#addGuarantee, #addForm')) a.push('add_inline');
          if (__v.q('#otherAssumptions')) a.push('other_assumption');
        }
        if (page === 'diagram') {
          if (__v.q('#stageHead .modes button')) a.push('diagram_mode', 'diagram_mode');
          if (__v.q('#scrub .dot, #scrub .fstep')) a.push('scrub');
          if (__v.q('#stage svg .node, #stage svg .ent.go')) a.push('click_node');
          if (__v.q('#dock .dock-tab')) a.push('dock_tab');
          if (__v.qa('#stageInv option').length > 1) a.push('stage_pick');
          if (__v.q('#caption .ref')) a.push('cap_ref');
          if (__v.q('#dockPanel button.ev.on')) a.push('walk_action');
        }
        return a;
      })()`);
      const pick = available[pickInt(available.length)];
      actionCounts[pick] = (actionCounts[pick] ?? 0) + 1;
      const r = pickInt(1 << 16);
      let detail = '';

      if (pick === 'resize') {
        await setViewport(viewport === DESKTOP ? PHONE : DESKTOP);
        detail = `${viewport.width}x${viewport.height}`;
      } else if (pick === 'hover_reading' && viewport === DESKTOP) {
        const n = await evaluate<number>(`__v.qa('#question .reading').length`);
        await hover('#question .reading', r % n);
        detail = `reading ${r % n}`;
      } else {
        detail = await evaluate<string>(`(() => {
          const r = ${r};
          const any = (list) => list[r % list.length];
          const click = (list) => { const el = any(list); if (!el) return 'none'; el.scrollIntoView?.({ block: 'center' }); if (el.dispatchEvent && el instanceof SVGElement) el.dispatchEvent(new MouseEvent('click', { bubbles: true })); else el.click(); return (el.id || el.dataset?.inv || el.dataset?.param || el.textContent || '').trim().slice(0, 40); };
          switch (${JSON.stringify(pick)}) {
            case 'switch_spec': { const ids = ${JSON.stringify(specIds)}; const id = any(ids); __v.load(id); return id; }
            case 'go_page': { const p = any(['spec', 'diagram', 'audit']); __v.go(p); return p; }
            case 'open_handoff': case 'close_handoff': __v.q('#btnHandoff').click(); return '';
            case 'file_tab': return click(__v.qa('#fileTabs .tab'));
            case 'file_view': return click(__v.qa('.seg-b'));
            case 'new_spec': __v.q('#specBtn').click(); __v.q('#newSpec').click(); __v.keep(); return '';
            case 'compare': __v.menu('menuCompare'); __v.keep(); return '';
            case 'starter': { const d = click(__v.qa('#overlay .starter')); return d + (__v.kept() ? '' : ' !remounted'); }
            case 'toggle_advanced': { const d = __v.q('#advanced'); d.open = !d.open; return String(d.open) + (__v.kept() ? '' : ' !remounted'); }
            case 'close_sheet': if (r % 2) __v.key(document.body, 'Escape'); else __v.q('#overlay .close').click(); return r % 2 ? 'Escape' : 'close';
            case 'close_evidence': if (r % 2) __v.q('#sheetBack').click(); else __v.q('#sheetClose').click(); return '';
            case 'reset_edits': return String(__v.menu('menuReset'));
            case 'undo_edit': return String(__v.menu('menuUndo'));
            case 'edit_rules': __v.menu('menuEdit'); __v.keep(); return '';
            case 'use_reading': return click(__v.qa('#useReading'));
            case 'add_inline': return click(__v.qa('#addGuarantee, #addForm .add-row.end .lk'));
            case 'other_assumption': { __v.q('#otherAssumptions').open = true; return click(__v.qa('#otherAssumptions .seg-b')); }
            case 'stage_pick': { const sel = __v.q('#stageInv'); const o = any([...sel.options].filter((x) => x.value)); sel.value = o.value; sel.dispatchEvent(new Event('change', { bubbles: true })); return o.value; }
            case 'cap_ref': return click(__v.qa('#caption .ref'));
            case 'select_guarantee': return click(__v.qa('#doc .g[data-inv] .g-b'));
            case 'step_trace': return click(__v.qa('#story .st-b, #evNext, #evPrev').filter((b) => !b.disabled));
            case 'hover_reading': { const el = any(__v.qa('#question .reading')); el.dispatchEvent(new MouseEvent('mouseenter')); return el.dataset.value; }
            case 'lock_reading': return click(__v.qa('#question .reading'));
            case 'undo_reading': return click(__v.qa('#doc [data-undo]'));
            case 'nudge_value': { const el = any(__v.qa('#doc .live.num')); el.focus(); __v.key(el, r % 3 ? 'ArrowRight' : 'ArrowLeft'); return el.dataset.param; }
            case 'flip_switch': return click(__v.qa('#doc .live.sw'));
            case 'lead_jump': return click(__v.qa('#doc .lead-lk'));
            case 'diagram_mode': return click(__v.qa('#stageHead .modes button'));
            case 'scrub': return click(__v.qa('#scrub .dot, #scrub .fstep, #prevBtn, #nextBtn').filter((b) => !b.disabled));
            case 'click_node': return click(__v.qa('#stage svg .node, #stage svg .ent.go'));
            case 'dock_tab': return click(__v.qa('#dock .dock-tab'));
            case 'walk_action': return click(__v.qa('#dockPanel button.ev.on'));
          }
          return 'unknown';
        })()`);
      }
      if (detail.includes('!remounted')) invariantViolations.push({ context: `fuzz:${step}:${pick}`, issues: ['.scrim DOM node was re-mounted inside an open sheet'] });
      await assertInvariants(`fuzz:${step}:${pick}(${detail})`);
      fuzzTrace.push({ step, action: pick, detail });
    }

    // Leave the page calm: no playback, no sheet, desktop size.
    await closeOverlays();
    await setViewport(DESKTOP);
    await assertInvariants('fuzz:teardown');

    const ok = invariantViolations.length === 0 && consoleErrors.length === 0 && pageErrors.length === 0 && failedRequests.length === 0;
    const report = {
      ok,
      skipped: false as const,
      generatedAt: new Date().toISOString(),
      durationMs: Date.now() - started,
      browser: path.basename(chromium),
      viewports: [DESKTOP, PHONE],
      seed,
      steps,
      invariantChecksRun: checksRun,
      errors: { console: consoleErrors, page: pageErrors, network: failedRequests },
      smoke: smokeChecks,
      fuzzer: { stepsExecuted: fuzzTrace.length, actionCounts, trace: fuzzTrace, violations: invariantViolations },
      screenshots: shotsTaken.map((f) => path.relative(ROOT, f)),
    };

    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, JSON.stringify(report, null, 2));
    return report;
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    });
    if (prevApiKey !== undefined) process.env.ANTHROPIC_API_KEY = prevApiKey;
  }
}
