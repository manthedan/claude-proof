import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createServer } from '../server/server.ts';
import { ROOT, DESKTOP, PHONE, PAGE_LOAD_TIMEOUT_MS, parseArgs, createRng, findChromium, launchBrowser, sleep } from './ui-browser.ts';
import { SETTLE_EXPR, HELPERS_EXPR, INVARIANT_CHECK_EXPR } from './ui-invariants.ts';
import { landingSmoke, shellSmoke } from './ui-shell-smoke.ts';

function must(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const writeReport = (out: string, data: unknown) => {
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(data, null, 2));
};
const j = JSON.stringify;

export async function runVerification({ steps, seed, out, strict, shots }: ReturnType<typeof parseArgs>) {
  const started = Date.now(), chromium = findChromium();
  if (!chromium) {
    const reason = 'No headless Chromium binary found (checked CHROMIUM_PATH, CHROME_PATH, Playwright browser caches, and PATH). '
      + (strict ? 'Failing because --strict is set.' : 'Skipping browser UI verification cleanly.');
    (strict ? console.error : console.log)(reason);
    const skipped = { ok: !strict, skipped: true as const, strict, reason, generatedAt: new Date().toISOString(), seed, steps };
    writeReport(out, skipped);
    return skipped;
  }

  const prevApiKey = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  let browser: Awaited<ReturnType<typeof launchBrowser>> | null = null;

  try {
    browser = await launchBrowser(chromium);
    const { send, on, waitForEvent, evaluate } = browser;
    const consoleErrors: string[] = [], pageErrors: string[] = [], failedRequests: string[] = [], reqUrls = new Map<string, string>();
    on('Runtime.consoleAPICalled', (p) => { if (p.type === 'error') consoleErrors.push((p.args ?? []).map((a) => a.value ?? a.description ?? a.type).join(' ') || 'console.error'); });
    on('Log.entryAdded', (p) => { if (p.entry?.level === 'error') consoleErrors.push(p.entry.text ?? 'log error'); });
    on('Runtime.exceptionThrown', (p) => pageErrors.push(p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? 'uncaught exception'));
    on('Network.requestWillBeSent', (p) => reqUrls.set(p.requestId, p.request?.url ?? ''));
    on('Network.responseReceived', (p) => {
      const url = p.response?.url ?? reqUrls.get(p.requestId) ?? '';
      if (url.startsWith(baseUrl) && p.response.status >= 400) failedRequests.push(`${p.response.status} ${url}`);
    });
    on('Network.loadingFailed', (p) => {
      const url = reqUrls.get(p.requestId) ?? '';
      if (url.startsWith(baseUrl) && !p.canceled) failedRequests.push(`${p.errorText || 'failed'} ${url}`);
    });
    for (const domain of ['Page', 'Runtime', 'Log', 'Network']) await send(`${domain}.enable`);

    let viewport = DESKTOP, checksRun = 0;
    const ev = <T = any>(expr: string) => evaluate<T>(expr);
    const applyViewport = async (v: typeof DESKTOP, settle = true) => {
      viewport = v;
      await send('Emulation.setDeviceMetricsOverride', { width: v.width, height: v.height, deviceScaleFactor: 1, mobile: v.mobile });
      if (settle) await ev(SETTLE_EXPR);
    };
    await applyViewport(DESKTOP, false);
    const loaded = waitForEvent('Page.loadEventFired', PAGE_LOAD_TIMEOUT_MS);
    await send('Page.navigate', { url: baseUrl });
    await loaded;

    const waitFor = async (expr: string, what: string, ms = 4000) => {
      for (let t = 0; t < ms; t += 40) {
        if (await ev<boolean>(`Boolean(${expr})`)) return;
        await sleep(40);
      }
      throw new Error(`Timed out waiting for ${what}`);
    };
    await waitFor(`document.querySelector('#main[data-ready="true"]') && document.getElementById('composeTitle') && document.getElementById('newCheck')`, 'workspace boot within 5s', 5000);
    await ev(HELPERS_EXPR);
    await ev(SETTLE_EXPR);

    const violations: { context: string; issues: string[] }[] = [], shotsTaken: string[] = [];
    const check = async (context: string) => {
      await ev(SETTLE_EXPR);
      checksRun++;
      const res = await ev<{ issues: string[]; page: string | null }>(INVARIANT_CHECK_EXPR);
      const issues = [...(res?.issues ?? [])];
      if (consoleErrors.length) issues.push(`console errors (${consoleErrors.length}): ${consoleErrors[0]}`);
      if (pageErrors.length) issues.push(`page errors (${pageErrors.length}): ${pageErrors[0]}`);
      if (failedRequests.length) issues.push(`failed requests (${failedRequests.length}): ${failedRequests[0]}`);
      if (issues.length) violations.push({ context: `${context} @${viewport.width}x${viewport.height}`, issues });
      return res;
    };
    const shot = async (name: string) => {
      if (!shots) return;
      mkdirSync(shots, { recursive: true });
      await ev(SETTLE_EXPR);
      await ev(`Promise.race([Promise.all(document.getAnimations().map((a) => a.finished.catch(() => null))), new Promise((r) => setTimeout(r, 400))])`);
      const { data } = await send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
      const file = path.join(shots, `${name}-${viewport.width}.png`);
      writeFileSync(file, Buffer.from(data, 'base64'));
      shotsTaken.push(file);
    };
    const mouse = (type: string, x: number, y: number, buttons = 0) =>
      send('Input.dispatchMouseEvent', { type, x, y, button: buttons || type === 'mouseReleased' ? 'left' : 'none', buttons, clickCount: type === 'mouseMoved' ? 0 : 1 });
    const hover = async (sel: string, i = 0) => {
      const at = await ev<{ x: number; y: number }>(`__v.center(__v.qa(${j(sel)})[${i}])`);
      await mouse('mouseMoved', at.x, at.y);
      await ev(SETTLE_EXPR);
    };
    const loadSpec = (id: string) => ev<boolean>(`__v.load(${j(id)})`);
    const goTo = (p: string) => ev(`__v.go(${j(p)})`);
    const click = (sel: string) => ev(`__v.q(${j(sel)}).click()`);
    const clickId = (id: string) => ev(`document.getElementById(${j(id)})?.click()`);
    const menu = (id: string) => ev<boolean>(`__v.menu(${j(id)})`);
    const reset = () => ev<boolean>(`__v.reset()`);
    const has = (sel: string) => ev<boolean>(`Boolean(__v.q(${j(sel)}))`);
    const txt = (sel: string) => ev<string>(`__v.q(${j(sel)})?.textContent ?? ''`);
    const count = (sel: string) => ev<number>(`__v.qa(${j(sel)}).length`);
    const page = () => ev<string>(`document.body.dataset.page`);
    const idCheck = async (id: string, ctx: string) => {
      await clickId(id);
      await check(ctx);
    };
    const goCheck = async (p: string, ctx: string) => {
      await goTo(p);
      await check(ctx);
    };
    const specIds = await ev<string[]>(`__v.specs()`);
    const shot0 = (id: string, name: string) => (id === specIds[0] ? shot(name) : Promise.resolve());
    const forSpecs = async (fn: (id: string) => Promise<void>) => {
      for (const id of specIds) {
        must(await loadSpec(id), `Spec ${id} is not in the switcher`);
        await fn(id);
      }
    };
    /** Opens the first check in sidebar order that renders every given control, so a smoke never depends on which check is listed first. */
    const loadFirstWith = async (...sels: string[]) => {
      for (const id of specIds) if (await loadSpec(id) && (await Promise.all(sels.map(has))).every(Boolean)) return id;
      throw new Error(`No check in the sidebar renders ${sels.join(' and ')}`);
    };
    const smokeChecks: { name: string; ok: boolean; detail: string }[] = [];
    const runSmoke = async (name: string, fn: () => Promise<string>) => {
      const before = violations.length, detail = await fn();
      await check(`smoke:${name}`);
      smokeChecks.push({ name, ok: violations.length === before, detail: detail ?? 'ok' });
    };

    const kit = { ev, runSmoke, check, shot, waitFor, applyViewport, specIds };

    // Pass 1: Structured Smoke Pass (17 checks)
    await landingSmoke(kit);
    await runSmoke('Initial render: workspace header, Spec page, first unresolved guarantee selected', async () => {
      must(specIds.length >= 5, `Expected >=5 specs in the sidebar, got ${specIds.length}`);
      must(await loadSpec(specIds[0]), `Spec ${specIds[0]} is not in the sidebar`);
      const first = await ev(`(() => {
        const rows = __v.qa('#doc .g[data-inv]'), open = rows.find((g) => g.classList.contains('bad')) ?? rows.find((g) => g.classList.contains('warn'));
        return { page: document.body.dataset.page, sel: __v.q('#doc .g.sel')?.dataset.inv ?? null, firstOpen: open?.dataset.inv ?? null,
          solid: __v.q('#btnHandoff').classList.contains('solid'), unresolved: rows.filter((g) => !g.classList.contains('ok')).length };
      })()`);
      must(first.page === 'spec', `Default page is ${first.page}, expected spec`);
      must(!first.firstOpen || first.sel === first.firstOpen, `Selected ${first.sel} on load, expected first unresolved ${first.firstOpen}`);
      must(first.solid === (first.unresolved === 0), 'Hand off button weight disagrees with the guarantees');
      await shot('spec');
      return `${specIds.length} specs in the sidebar, ${first.sel} selected`;
    });

    await runSmoke('Spec switcher: every spec on Spec, Diagram (modes + dock), and Audit', async () => {
      let modeSwitches = 0, dockSwitches = 0;
      const order = await ev<string[]>(`__v.qa('#sidebar > *').map((e) => e.id || e.className)`);
      must(order.indexOf('newCheck') === 1 && order.indexOf('sideList') === 2, `Sidebar order is ${order.join(', ')}; expected + New check above the checks`);
      await forSpecs(async (id) => {
        const t = await ev(`({ bar: __v.q('#specTitle').textContent, doc: __v.q('#doc h1').textContent, row: __v.q('#sideList .side-item.on')?.dataset.spec })`);
        must(t.bar === t.doc && t.row === id, `Sidebar/header/doc mismatch ("${t.bar}" vs "${t.doc}", row ${t.row})`);
        await check(`smoke:spec:${id}`);
        await goCheck('diagram', `smoke:spec:${id}:diagram`);
        const modes = await ev<string[]>(`__v.qa('#stageHead .modes button').map((b) => b.id)`);
        for (const mode of [...modes, modes[0]].filter(Boolean)) {
          await idCheck(mode, `smoke:spec:${id}:${mode}`);
          modeSwitches++;
        }
        for (const tabId of ['tab-walk', 'tab-diff']) {
          await idCheck(tabId, `smoke:spec:${id}:${tabId}`);
          dockSwitches++;
        }
        await goCheck('audit', `smoke:spec:${id}:audit`);
        await goTo('spec');
      });
      return `${specIds.length} specs, ${modeSwitches} mode switches, ${dockSwitches} dock switches`;
    });

    await runSmoke('Guarantees: select each, evidence follows, trace steps by click and arrow keys', async () => {
      let selected = 0, stepped = 0;
      const phrase: Record<string, RegExp> = {
        violated: /^Broken in \d+ steps?/, ambiguous: /^Depends on (an |the )?open question/,
        proven: /^Holds across every reachable state/, bounded: /^Checked \d+ steps? deep/,
      };
      await forSpecs(async (id) => {
        for (const inv of await ev<string[]>(`__v.qa('#doc .g[data-inv]').map((g) => g.dataset.inv)`)) {
          const res = await ev(`(() => {
            const g = __v.q('#doc .g[data-inv="${inv}"]'); g.querySelector('.g-b').click();
            return { sel: g.classList.contains('sel'), title: __v.q('#evTitle')?.textContent ?? '', status: __v.q('#evStatus')?.textContent ?? '',
              want: g.dataset.status, steps: __v.qa('#story .st').length };
          })()`);
          must(res.sel && res.title, `Clicking guarantee ${inv} did not select it and fill the evidence column`);
          must(!phrase[res.want] || phrase[res.want].test(res.status), `Status "${res.status}" does not read as ${res.want}`);
          selected++;
          await check(`smoke:guarantee:${id}:${inv}`);
          if (res.steps > 1) {
            const walk = await ev(`(() => {
              const at = () => __v.qa('#story .st').findIndex((s) => s.classList.contains('now'));
              __v.q('#story .st .st-b').click(); const first = at();
              __v.key(document.body, 'ArrowRight'); const afterKey = at();
              __v.qa('#story .st').at(-1).querySelector('.st-b').click();
              return { first, afterKey, afterClick: at(), viol: Boolean(__v.q('#violation')) };
            })()`);
            must(walk.first === 0 && walk.afterKey === 1 && walk.afterClick === res.steps - 1, `Trace stepping failed: ${j(walk)} / ${res.steps}`);
            must(res.want !== 'violated' || walk.viol, `Broken guarantee ${inv} does not end on the violated value`);
            stepped++;
            await check(`smoke:guarantee:${id}:${inv}:stepped`);
          }
        }
      });
      await loadSpec(specIds[0]);
      const played = await ev<boolean>(`(() => { const b = __v.q('#evPlay'); if (!b || b.disabled) return false; b.click(); return true; })()`);
      if (played) {
        await sleep(120);
        await clickId('evPlay');
      }
      return `${selected} guarantees selected, ${stepped} traces stepped${played ? ', Play toggled' : ''}`;
    });

    let questionSpec: string | null = null;
    await runSmoke('Inline question: hover previews in the evidence column, click locks, Undo reopens', async () => {
      for (const id of specIds) {
        await loadSpec(id);
        if (await count('#question .reading') >= 2) {
          questionSpec = id;
          break;
        }
      }
      must(questionSpec, 'No spec surfaced an inline open question');
      const where = await ev(`({ inDoc: __v.q('#doc').contains(__v.q('#question')), lead: __v.q('#question .q-lead').textContent, rail: Boolean(__v.q('#assumptions, .receipt, #qdock')) })`);
      must(where.inDoc && !where.rail && where.lead.startsWith('These rules don’t say:'), `Question placement/lead invalid: "${where.lead.slice(0, 40)}"`);
      const seen: string[] = [];
      for (const i of [0, 1]) {
        await hover('#question .reading', i);
        const p = await ev(`({ on: __v.qa('#question .reading').findIndex((b) => b.classList.contains('on')), reading: __v.q('#evReading')?.textContent ?? '', pills: __v.qa('#question .reading .pv').map((e) => __v.seen(e)) })`);
        must(p.on === i && p.reading && p.pills[i] && !p.pills[1 - i], `Hovering reading ${i} failed preview (on=${p.on}, Preview pills=${j(p.pills)})`);
        must(!/” If “/.test(p.reading), `Evidence reading repeats its "If" prefix: ${j(p.reading)}`);
        seen.push(p.reading);
        await check(`smoke:question:preview-${i}`);
        if (i === 0) await shot('question');
      }
      must(seen[0] !== seen[1], 'Both readings previewed the same evidence');
      const assumption = await ev<string>(`__v.q('#question').dataset.assumption`);
      await click('#question .reading');
      must((await txt('#doc [data-note="clarified"]')).startsWith('Clarified:') && await ev<boolean>(`__v.q('#question')?.dataset.assumption !== ${j(assumption)}`),
        'Locking a reading did not collapse the question into a Clarified note');
      await check('smoke:question:locked');
      await click('#doc [data-undo]');
      must(await ev<boolean>(`__v.q('#question')?.dataset.assumption === ${j(assumption)} && !__v.q('#doc [data-note="clarified"]')`), 'Undo did not reopen the question');
      return `previewed 2 readings on ${questionSpec}, locked to a Clarified note, undone`;
    });

    await runSmoke('Live values: arrow keys, steppers, sideways drag, switches, then Reset edits', async () => {
      let nums = 0, switches = 0, dragged = 0;
      await forSpecs(async (id) => {
        const before = await txt('#doc');
        const num = await ev(`(() => {
          const el = __v.qa('#doc .live.num').find((e) => !e.querySelector('.step.inc').disabled && !e.querySelector('.step.dec').disabled) ?? __v.q('#doc .live.num');
          if (!el) return null; const cs = getComputedStyle(el);
          return { name: el.dataset.param, v0: Number(el.getAttribute('aria-valuenow')), canInc: !el.querySelector('.step.inc').disabled, cobalt: cs.color, bg: cs.backgroundColor };
        })()`);
        if (num) {
          must(num.cobalt === 'rgb(36, 64, 230)' && (viewport !== DESKTOP || num.bg === 'rgba(0, 0, 0, 0)'), `Live value ${num.name} style wrong (${num.cobalt}, ${num.bg})`);
          const sel = `#doc .live.num[data-param="${num.name}"]`, now = () => ev<number>(`Number(__v.q('${sel}').getAttribute('aria-valuenow'))`);
          await ev(`(() => { const el = __v.q('${sel}'); el.focus(); __v.key(el, '${num.canInc ? 'ArrowRight' : 'ArrowLeft'}'); })()`);
          must(await now() !== num.v0, `Arrow key did not change live value ${num.name}`);
          await check(`smoke:live:${id}:key`);
          await click(`${sel} .step.${num.canInc ? 'dec' : 'inc'}`);
          must(await now() === num.v0, `Stepper did not bring ${num.name} back`);
          const at = await ev<{ x: number; y: number }>(`__v.center(__v.q('${sel} .live-v'))`);
          await mouse('mousePressed', at.x, at.y, 1);
          for (const dx of [12, 30, 60]) await mouse('mouseMoved', at.x + (num.canInc ? dx : -dx), at.y, 1);
          await mouse('mouseReleased', at.x + (num.canInc ? 60 : -60), at.y, 0);
          await ev(SETTLE_EXPR);
          if (await now() !== num.v0) dragged++;
          must(!await ev<boolean>(`document.documentElement.classList.contains('scrubbing')`), 'Drag left the page in scrubbing mode');
          await check(`smoke:live:${id}:drag`);
          nums++;
        }
        const sw = await ev<string | null>(`__v.q('#doc .live.sw')?.dataset.param ?? null`);
        if (sw) {
          const swSel = `#doc .live.sw[data-param="${sw}"]`;
          must(await ev<boolean>(`(() => { const el = __v.q('${swSel}'), a = el.getAttribute('aria-checked'); el.click(); return __v.q('${swSel}').getAttribute('aria-checked') !== a; })()`),
            `Switch ${sw} did not flip`);
          await check(`smoke:live:${id}:switch`);
          switches++;
        }
        if ((num || sw) && await reset()) must(await txt('#doc') === before, `Reset edits did not restore the document for ${id}`);
      });
      must(nums && dragged, `Live values check failed (nums=${nums}, dragged=${dragged})`);
      return `${nums} numeric values edited (${dragged} by drag), ${switches} switches flipped, edits reset`;
    });

    await runSmoke('Propose a fix: inline del/ins diff, Discard, Apply, Reset', async () => {
      for (const id of specIds) {
        await loadSpec(id);
        const startedFix = await ev<boolean>(`(() => { const g = __v.q('#doc .g.bad .g-b'); if (!g) return false; g.click(); const b = __v.q('#proposeFix'); if (!b || b.disabled) return false; b.click(); return true; })()`);
        if (!startedFix) continue;
        await waitFor(`['ready', 'none', 'error'].includes(__v.q('#fixState')?.dataset.state)`, 'a proposed fix', 9000);
        if (!await has('#fixState [data-fix="apply"]')) continue;
        const del = await count('#fixState del'), ins = await count('#fixState ins');
        must(del || ins, 'The proposed fix shows no del/ins diff');
        const seen = await ev(`({ by: __v.q('#fixBy')?.textContent ?? '', raw: __v.qa('#fixState del, #fixState ins').map((e) => e.textContent).filter((t) => /^(unknown|true|false)$/.test(t)),
          bottom: __v.q('#fixState [data-fix="apply"]').getBoundingClientRect().bottom, h: window.innerHeight })`);
        must(/^(Found by|Suggested by)/.test(seen.by), `Missing fix attribution: ${j(seen.by)}`);
        must(!seen.raw.length, `Fix diff exposes raw values: ${seen.raw.join(', ')}`);
        must(seen.bottom <= seen.h, `Apply button bottom ${seen.bottom}px exceeds viewport height ${seen.h}px`);
        await check(`smoke:fix:${id}:proposed`);
        await shot('fix');
        await click('#fixState [data-fix="discard"]');
        must(!await has('#fixState [data-fix="apply"]'), 'Discard left the proposed fix on screen');
        await click('#proposeFix');
        await waitFor(`__v.q('#fixState [data-fix="apply"]')`, 'the fix to be proposed again');
        const bad = await count('#doc .g.bad');
        await click('#fixState [data-fix="apply"]');
        await ev(SETTLE_EXPR);
        const after = await count('#doc .g.bad');
        must(after < bad, `Applying the fix left ${after} of ${bad} guarantees broken`);
        await check(`smoke:fix:${id}:applied`);
        await reset();
        return `${id}: ${del} removed / ${ins} added, applied (${bad} → ${after} broken), reset`;
      }
      throw new Error('No broken guarantee produced a fix to propose');
    });

    await runSmoke('Add a guarantee: form opens from the ⋯ menu, validates, adds, removes', async () => {
      await loadSpec(specIds[0]);
      must(await menu('menuAdd'), 'Add a guarantee is not available');
      await waitFor(`__v.q('#addForm')`, 'the guarantee form');
      const total = await count('#doc .g[data-inv]');
      await ev(`__v.set('#addName', 'Verifier probe'), __v.set('#addExpr', '1 +')`);
      must(await has('#addForm .form-status.bad'), 'A malformed expression was not flagged');
      await ev(`__v.set('#addExpr', '1 >= 0')`);
      await check('smoke:add:valid');
      await ev(`__v.q('#addForm').requestSubmit()`);
      await ev(SETTLE_EXPR);
      must(await count('#doc .g[data-inv]') === total + 1 && (await txt('#doc .g.sel .txt')).includes('Verifier probe'), 'Adding a guarantee failed');
      await check('smoke:add:added');
      await ev(`__v.q('#doc .g.sel .g-x')?.click()`);
      must(await count('#doc .g[data-inv]') === total, 'Removing the added guarantee did not restore the list');
      await reset();
      return 'malformed expression flagged, guarantee added and selected, removed';
    });

    await runSmoke('Authoring loops: Edit rules, inline Add a guarantee, step-by-step Undo, other assumptions', async () => {
      const authorId = await loadFirstWith('#doc .live.num', '#doc .live.sw');
      const before = { doc: await txt('#doc'), first: (await txt('#doc .clause .txt')).slice(0, 12) };
      for (const how of ['inline', 'menu']) {
        if (how === 'inline') must(await ev<boolean>(`__v.seen(__v.q('#editRules')) && (window.innerWidth <= 900 || !__v.seen(__v.q('#btnEdit')))`), 'Spec page should offer Edit rules once, inline');
        if (how === 'inline') await click('#editRules');
        else {
          await goTo('diagram');
          must(await ev<boolean>(`__v.edit()`), 'Edit rules is not in the workspace header');
        }
        await ev(SETTLE_EXPR);
        const text = await ev<string>(`__v.q('#page-compose #specInput')?.value ?? ''`);
        must(await page() === 'compose' && text.includes(before.first) && text.split('\n').length >= 2, `Edit rules (${how}) did not prefill sentences`);
        must((await txt('#backToSpec')).includes(await ev<string>(`__v.q('#sideList .side-item[data-spec=${j(authorId)}]').title`)), 'Edit rules shows no Back to <check> link');
        await check(`smoke:authoring:edit-${how}`);
        await click('#backToSpec');
        if (how === 'menu') await goTo('spec');
        must(await page() === 'spec' && await txt('#doc') === before.doc, 'Going back from Edit rules changed the spec on screen');
      }
      await click('#addGuarantee');
      await waitFor(`__v.q('#addForm') && !__v.q('#addGuarantee')`, 'the inline guarantee form');
      await check('smoke:authoring:add-inline');
      await click('#addForm .add-row.end .lk');
      must(await has('#addGuarantee') && !await has('#addForm') && !await has('#edits'), 'Inline add/untouched state wrong');
      await ev(`(() => { const el = __v.q('#doc .live.num'); el.focus(); __v.key(el, el.querySelector('.step.inc').disabled ? 'ArrowLeft' : 'ArrowRight'); })()`);
      const afterOne = await txt('#doc');
      await click('#doc .live.sw');
      must((await txt('#edits')).startsWith('2 edits'), 'Expected 2 edits counter');
      await check('smoke:authoring:two-edits');
      await click('#undoEdit');
      must((await txt('#edits')).startsWith('1 edit ') && await txt('#doc') === afterOne, 'First Undo failed');
      must(await menu('menuUndo') && !await has('#edits') && await txt('#doc') === before.doc && !await menu('menuUndo'), 'Second Undo failed');
      let toggled = 0;
      await forSpecs(async (id) => {
        const n = await count('#otherAssumptions li[data-assumption]');
        if (!n) return;
        const ok = await ev<boolean>(`(() => {
          const d = __v.q('#otherAssumptions'), sum = d.querySelector('summary').textContent, closed = !d.open; d.open = true;
          const li = d.querySelector('li[data-assumption]'), aid = li.dataset.assumption;
          const want = [...li.querySelectorAll('.seg-b')].find((b) => !b.classList.contains('on')); want.click();
          const now = __v.q('#otherAssumptions li[data-assumption="' + aid + '"] .seg-b.on');
          return sum === 'Other assumptions (${n})' && closed && (now?.dataset.value === want.dataset.value || (!now && Boolean(__v.q('#question') || __v.q('.note') || __v.q('#edits'))));
        })()`);
        must(ok, `Other assumptions check failed on ${id}`);
        await check(`smoke:authoring:assumption:${id}`);
        await reset();
        toggled++;
      });
      return `Edit rules prefilled twice and cancelled, inline Add a guarantee, 2 edits undone one at a time, ${toggled} other assumptions changed`;
    });

    await runSmoke('Diagram: scrubber, Diagram → link, zero truncated labels at 1440px', async () => {
      let scrubbed = 0;
      await forSpecs(async (id) => {
        if (!await ev<boolean>(`__v.tap('#toDiagram')`)) await goTo('diagram');
        must(await page() === 'diagram', 'Diagram → did not open the Diagram page');
        await check(`smoke:diagram:${id}`);
        await shot0(id, 'diagram');
        for (const mode of await ev<string[]>(`__v.qa('#stageHead .modes button').map((b) => b.id)`)) {
          await clickId(mode);
          const n = await count('#scrub .dot, #scrub .fstep');
          for (let i = 0; i < Math.min(n, 4); i++) {
            await ev(`__v.qa('#scrub .dot, #scrub .fstep')[${i}]?.click()`);
            await check(`smoke:diagram:${id}:${mode}:scrub-${i}`);
            scrubbed++;
          }
          for (const btn of ['nextBtn', 'prevBtn']) await idCheck(btn, `smoke:diagram:${id}:${mode}:${btn}`);
        }
        await goTo('spec');
      });
      await loadSpec(specIds[0]);
      await goTo('diagram');
      const picker = await ev(`({ options: __v.qa('#stageInv option').map((o) => o.value).filter(Boolean), value: __v.q('#stageInv')?.value ?? '' })`);
      must(picker.options.length, 'The Diagram page has no guarantee selector');
      const other = picker.options.find((o: string) => o !== picker.value);
      if (other) {
        const head = await ev(`(() => {
          const before = __v.q('#stageHead h1').textContent, sel = __v.q('#stageInv');
          sel.value = ${j(other)}; sel.dispatchEvent(new Event('change', { bubbles: true }));
          return { before, after: __v.q('#stageHead h1').textContent, page: document.body.dataset.page, value: sel.value };
        })()`);
        must(head.page === 'diagram' && head.value === other && head.before !== head.after, `Guarantee selector failed (${j(head)})`);
        await check('smoke:diagram:picker');
      }
      await clickId('nextBtn');
      await clickId('prevBtn');
      for (let i = 0; i < 8 && !await has('#caption .ref'); i++) await clickId(i ? 'nextBtn' : 'prevBtn');
      const cite = await ev(`(() => {
        const ref = __v.q('#caption .ref'); if (!ref) return null;
        const id = ref.textContent.trim(); ref.click();
        const el = __v.q('#doc .cited'), r = el?.getBoundingClientRect();
        return { ref: id, page: document.body.dataset.page, cited: el?.dataset.clause ?? null, inView: Boolean(r && r.top >= 0 && r.bottom <= window.innerHeight) };
      })()`);
      must(cite && cite.page === 'spec' && cite.cited === cite.ref && cite.inView, `Clause reference failed (${j(cite)})`);
      await check('smoke:diagram:ref');
      return `${specIds.length} specs, ${scrubbed} scrubber stops, no clipped labels, guarantee selector${other ? ' switched' : ''}, ${cite.ref} cited on Spec`;
    });

    await runSmoke('Audit: read-back table, honest offline notice, provenance, out of scope', async () => {
      const kinds = new Set<string>();
      let sets = 0;
      await forSpecs(async (id) => {
        const withValues = await ev<string[]>(`__v.qa('#doc .clause[data-clause]').filter((c) => c.querySelector('.loose .live[data-param]')).map((c) => c.dataset.clause)`);
        await goTo('audit');
        const m = await ev(`(() => {
          const rows = __v.qa('#auditTable tbody tr');
          return { rows: rows.length, sets: rows.filter((r) => r.querySelector('[data-modeled="sets"]')).map((r) => r.dataset.clause),
            mixed: rows.filter((r) => r.querySelector('[data-modeled="none"]') && r.querySelector('.back-m, .back-item')).map((r) => r.dataset.clause),
            texts: __v.qa('#auditTable [data-modeled="sets"]').map((e) => e.textContent), state: __v.q('#backState').dataset.state,
            note: __v.q('#backState').textContent, run: Boolean(__v.q('#runBack') && !__v.q('#runBack').disabled), kind: __v.q('#provenance').dataset.kind };
        })()`);
        const missing = withValues.filter((c) => !m.sets.includes(c));
        must(!missing.length, `Audit omits modeled values for ${id} clauses ${missing.join(", ")}`);
        must(!m.mixed.length, `Audit labels modeled clauses as context-only for ${id}: ${j(m.mixed)}`);
        const malformed = m.texts.filter((t: string) => !/^Sets: \w+ = \S/.test(t));
        must(!malformed.length, `Malformed Sets labels for ${id}: ${j(malformed)}`);
        must(m.rows && m.state === 'unavailable' && /requires ANTHROPIC_API_KEY on the server/.test(m.note) && !m.run, `Offline audit failed for ${id}`);
        sets += m.sets.length;
        kinds.add(m.kind);
        await check(`smoke:audit:${id}`);
        await shot0(id, 'audit');
      });
      await goTo('spec');
      must(sets, 'No audit row shows the values a sentence sets');
      return `${specIds.length} specs audited, ${sets} value-setting sentences mapped, read-back plainly unavailable, provenance: ${[...kinds].join(', ')}`;
    });

    await runSmoke('Handoff page: file tabs, Rendered/Markdown, Run & MCP, Copy prompt, no scrim', async () => {
      await loadSpec(specIds[0]);
      await clickId('btnHandoff');
      await waitFor(`document.body.dataset.page === 'handoff' && __v.q('#fileTabs')`, 'the handoff page');
      await check('smoke:handoff:open');
      await shot('handoff');
      const tabs = await ev<string[]>(`__v.qa('#fileTabs .tab').map((b) => b.textContent.trim())`);
      for (const want of ['SPEC.md', 'model_z3.py', 'test_model.py', 'sut_adapter.py', 'Run & MCP']) must(tabs.includes(want), `Handoff missing ${want}`);
      for (const t of [...tabs, 'SPEC.md']) {
        await ev(`__v.qa('#fileTabs .tab').find((b) => b.textContent.trim() === ${j(t)}).click()`);
        must(await ev<number>(`(__v.q('#viewer') ?? __v.q('#mcpSetup')).textContent.length`) >= 40, `The ${t} tab is empty`);
        must(await txt('.file-actions #copyPrompt') === 'Copy prompt for Claude Code', `The ${t} tab has no Copy prompt`);
        must(t !== 'Run & MCP' || (await txt('#mcpSetup')).includes('diff_specs'), 'Run & MCP does not list diff_specs');
        must(t !== 'Run & MCP' || /claude mcp add claude-proof -- npm run mcp[^]*"mcpServers"/.test(await txt('#mcpSetup')), 'Run & MCP lacks the copy-paste Claude Code setup');
        await check(`smoke:handoff:${t}`);
      }
      await ev(`__v.qa('[aria-label="Handoff language"] button').find(b => b.textContent === 'TypeScript').click()`);
      for (const [name, marker] of [['test_model.test.ts', '// CONTRACT_SHA256:'], ['sut_adapter.ts', 'class SystemUnderTest']]) {
        await ev(`__v.q('#fileTabs [data-file="${name}"]').click()`);
        must((await txt('#viewer')).includes(marker), `Missing TypeScript preview for ${name}`);
        await check(`smoke:handoff:${name}`);
      }
      await ev(`__v.qa('[aria-label="Handoff language"] button').find(b => b.textContent === 'Python').click()`);
      await ev(`__v.q('#fileTabs [data-file="SPEC.md"]').click()`);
      for (const view of ['markdown', 'rendered']) {
        await ev(`__v.q('.seg-b[data-view="${view}"]')?.click()`);
        await check(`smoke:handoff:view:${view}`);
      }
      must(await ev<boolean>(`Boolean(__v.q('#copyFile') && __v.q('#downloadFile') && __v.q('#downloadAll'))`), 'Handoff missing Copy / Download');
      const callout = await ev(`({ issues: Boolean(__v.q('#handoffIssues')), solid: __v.q('#btnHandoff').classList.contains('solid'), label: __v.q('#btnHandoff').getAttribute('aria-label') })`);
      must(callout.issues !== callout.solid, `Handoff issues=${callout.issues}, solid button=${callout.solid}`);
      const open = await ev(`({ callout: __v.q('#handoffIssues')?.dataset.open ?? '0', said: /^(\\d+) open problem/.exec(__v.q('#handoffOpen')?.textContent ?? '')?.[1] ?? '0', spec: /NOT HARDENED\\. (\\d+) open problem/.exec(__v.q('#viewer').textContent)?.[1] ?? '0' })`);
      must(open.callout === open.said && open.said === open.spec && (open.spec !== '0') === callout.issues, `Open-problem counts disagree between the callout and SPEC.md: ${j(open)}`);
      const label = callout.solid ? 'Hand off' : 'Hand off (draft)';
      must(callout.label === label, `Expected handoff label ${j(label)}, saw ${j(callout.label)}`);
      await clickId('btnHandoff');
      must(await page() === 'spec', 'Closing the handoff did not return to the spec');
      return `${tabs.length} file tabs, 2 views, ${callout.issues ? 'unresolved-issues callout shown' : 'ready to hand off'}`;
    });

    await runSmoke('+ New check page: starters, upload, Advanced, load a model, delete it', async () => {
      await loadSpec(specIds[0]);
      await ev(`__v.fresh()`);
      must(await page() === 'compose' && !await has('.scrim') && !await has('#backToSpec'), '+ New check did not open as a plain page');
      await check('smoke:composer:open');
      const starters = await count('#starters .starter');
      must(starters === 3, `Expected 3 starter cards, got ${starters}`);
      const off = await ev(`({ note: __v.q('#composerOffline')?.textContent ?? '', disabled: __v.q('#formalizeBtn').disabled, upload: __v.q('#specFile')?.accept ?? '' })`);
      must(/isn’t connected on this server/.test(off.note), `Missing offline explanation: ${j(off.note)}`);
      must(off.disabled, 'Check rules is enabled offline');
      must(off.upload.includes('.md') && off.upload.includes('.txt'), `Upload should accept .md and .txt, saw ${j(off.upload)}`);
      for (const open of [true, false, true]) {
        await ev(`(__v.q('#advanced').open = ${open})`);
        await sleep(30);
        await check(`smoke:composer:advanced-${open}`);
        must(await page() === 'compose' && !await has('.scrim'), 'Toggling Advanced left the + New check page');
      }
      must(await ev<boolean>(`(() => { __v.q('#jsonFromSpec')?.click(); return (__v.q('#jsonInput')?.value.length ?? 0) > 100; })()`), 'Advanced JSON failed');
      await click('#loadJson');
      await ev(SETTLE_EXPR);
      const mine = await ev(`({ page: document.body.dataset.page, rows: __v.qa('#sideMine .side-item').length, on: Boolean(__v.q('#sideMine .side-item.on')), x: Boolean(__v.q('#sideMine .side-x')) })`);
      must(mine.page === 'spec' && mine.rows === 1 && mine.on && mine.x, `Loading a model did not add a deletable check (${j(mine)})`);
      await check('smoke:composer:loaded');
      await click('#sideMine .side-x');
      must(await page() === 'compose' && !await has('#sideMine') && !await has('#backToSpec'), 'Deleting the open check did not return to + New check');
      await check('smoke:composer:deleted');
      await loadSpec(specIds[0]);
      return `${starters} starter cards, 3 Advanced toggles, model loaded as a deletable check, deleted back to + New check`;
    });

    await runSmoke('Compare with plain Claude: opens from ⋯, plainly unavailable offline', async () => {
      must(await menu('menuCompare'), 'Compare is not in the ⋯ menu');
      await ev(SETTLE_EXPR);
      const c = await ev(`({ state: __v.q('#compareState')?.dataset.state ?? '', note: __v.q('#compareState')?.textContent ?? '', cols: __v.qa('#overlay .col').length })`);
      must(c.cols === 2 && /requires ANTHROPIC_API_KEY on the server/.test(c.note), `Compare offline state "${c.state}" failed`);
      await check('smoke:compare:open');
      await click('#overlay .close');
      return `two columns, state "${c.state}", no canned reply`;
    });

    await shellSmoke(kit);

    await runSmoke('390×844: one column, evidence bottom sheet, zero horizontal overflow', async () => {
      await applyViewport(PHONE);
      let sheets = 0;
      await forSpecs(async (id) => {
        await check(`smoke:phone:${id}:spec`);
        await shot0(id, 'spec');
        if (await ev<boolean>(`__v.tap('#doc .g[data-inv] .g-b')`)) {
          const open = await ev(`({ open: __v.q('#evidence').classList.contains('open'), back: !__v.q('#sheetBack').hidden, w: __v.q('#evidence').getBoundingClientRect().width })`);
          must(open.open && open.back && open.w <= 390, `Phone evidence sheet failed (${j(open)})`);
          await check(`smoke:phone:${id}:sheet`);
          await shot0(id, 'sheet');
          await click('#sheetClose');
          must(!await ev<boolean>(`__v.q('#evidence').classList.contains('open')`), 'Evidence sheet did not close');
          sheets++;
        }
        for (const p of ['diagram', 'audit']) {
          await goCheck(p, `smoke:phone:${id}:${p}`);
          await shot0(id, p);
        }
        await idCheck('btnHandoff', `smoke:phone:${id}:handoff`);
        await shot0(id, 'handoff');
        await clickId('btnHandoff');
        await goTo('spec');
      });
      if (questionSpec) {
        await loadSpec(questionSpec);
        const touch = await ev(`({ inDoc: __v.q('#doc').contains(__v.q('#question')), steppers: __v.qa('#doc .live.num .steppers').every((s) => s.getClientRects().length > 0),
          wrap: getComputedStyle(__v.q('#doc .live.num')).borderBottomStyle, value: getComputedStyle(__v.q('#doc .live.num .live-v')).borderBottomStyle,
          hint: __v.q('#question .q-hint').innerText.trim() })`);
        must(touch.inDoc, 'Phone question is outside the document');
        must(touch.steppers, 'Phone numeric steppers are hidden');
        must(touch.wrap === 'none' && touch.value === 'dotted', `Phone underline styles: wrapper=${touch.wrap}, value=${touch.value}`);
        must(!/Point at/.test(touch.hint), `Phone hint asks for hover: ${j(touch.hint)}`);
        const assumption = await ev<string>(`__v.q('#question').dataset.assumption`);
        const qState = () => ev(`({ open: __v.q('#evidence').classList.contains('open'), use: __v.q('#useReading')?.dataset.value ?? null,
          reading: __v.q('#evReading')?.textContent ?? '', asked: __v.q('#question')?.dataset.assumption === ${j(assumption)}, note: Boolean(__v.q('#doc [data-note="clarified"]')) })`);
        await ev(`__v.tap('#question .reading', 0)`);
        const first = await qState();
        must(first.open && first.use && first.reading && first.asked && !first.note, `Phone reading 0 failed (${j(first)})`);
        await check('smoke:phone:question:preview');
        await shot('question-sheet');
        await click('#sheetClose');
        const closed = await qState();
        must(!closed.open && closed.asked && !closed.note, 'Closing sheet settled the question');
        await ev(`__v.tap('#question .reading', 1)`);
        const second = await qState();
        must(second.open && second.use !== first.use, 'Phone reading 1 did not preview');
        await click('#useReading');
        const used = await qState();
        must(!used.open && !used.asked && used.note, `Use reading failed (${j(used)})`);
        await check('smoke:phone:question:used');
        await click('#doc [data-undo]');
        must((await qState()).asked, 'Phone Undo did not reopen question');
        await ev(`__v.q('#question').scrollIntoView({ block: 'center' })`);
        await shot('question');
      }
      await ev(`__v.fresh()`);
      await check('smoke:phone:new-check');
      await loadSpec(specIds[0]);
      await menu('menuCompare');
      await check('smoke:phone:sheet');
      await click('#overlay .close');
      await applyViewport(DESKTOP);
      return `${specIds.length} specs × 4 pages, ${sheets} evidence sheets opened and closed`;
    });

    // Pass 2: Seeded Property-Based UI Fuzzer
    const rng = createRng(seed), actionCounts: Record<string, number> = {};
    const fuzzTrace: { step: number; action: string; detail: string }[] = [];
    const pickInt = (n: number) => Math.floor(rng() * n);
    for (let step = 1; step <= steps; step++) {
      const available = await ev<string[]>(`(() => {
        const page = document.body.dataset.page;
        if (__v.q('#overlay [role="dialog"]')) return ['close_sheet'];
        const menuBtn = __v.seen(__v.q('#menuBtn')) ? ['toggle_drawer'] : [];
        if (menuBtn.length && __v.q('#sidebar').classList.contains('open')) return ['switch_spec', 'new_spec', 'toggle_drawer', 'close_drawer', 'resize'];
        if (page === 'compose') return ['switch_spec', 'switch_spec', 'starter', 'starter', 'toggle_advanced', 'type_rules', 'resize', ...menuBtn, ...(__v.q('#backToSpec') ? ['back_to_spec'] : [])];
        if (__v.q('#evidence').classList.contains('open')) return ['close_evidence', 'step_trace', ...(__v.q('#useReading') ? ['use_reading'] : [])];
        if (page === 'handoff') return ['file_tab', 'file_tab', 'file_view', 'close_handoff'];
        const a = ['switch_spec', 'switch_spec', 'go_page', 'go_page', 'resize', 'open_handoff', 'new_spec', 'compare', 'edit_rules', 'undo_edit', 'reset_edits', ...menuBtn];
        const byPage = {
          spec: [['#doc .g[data-inv]', ['select_guarantee', 'select_guarantee', 'step_trace']], ['#question .reading', ['hover_reading', 'lock_reading']],
            ['#doc [data-undo]', ['undo_reading']], ['#doc .live.num', ['nudge_value', 'nudge_value']], ['#doc .live.sw', ['flip_switch']],
            ['#doc .lead-lk', ['lead_jump']], ['#addGuarantee, #addForm', ['add_inline']], ['#otherAssumptions', ['other_assumption']]],
          diagram: [['#stageHead .modes button', ['diagram_mode', 'diagram_mode']], ['#scrub .dot, #scrub .fstep', ['scrub']],
            ['#stage svg .node, #stage svg .ent.go', ['click_node']], ['#dock .dock-tab', ['dock_tab']],
            ['#caption .ref', ['cap_ref']], ['#dockPanel button.ev.on', ['walk_action']]],
        };
        for (const [sel, acts] of byPage[page] ?? []) if (__v.q(sel)) a.push(...acts);
        if (page === 'diagram' && __v.qa('#stageInv option').length > 1) a.push('stage_pick');
        return a;
      })()`);
      const pick = available[pickInt(available.length)], r = pickInt(1 << 16);
      actionCounts[pick] = (actionCounts[pick] ?? 0) + 1;
      let detail = '';
      if (pick === 'resize') {
        await applyViewport(viewport === DESKTOP ? PHONE : DESKTOP);
        detail = `${viewport.width}x${viewport.height}`;
      } else if (pick === 'hover_reading' && viewport === DESKTOP) {
        const idx = r % (await count('#question .reading'));
        await hover('#question .reading', idx);
        detail = `reading ${idx}`;
      } else {
        detail = await ev<string>(`(() => {
          const r = ${r}, any = (list) => list[r % list.length];
          const hit = (list) => {
            const el = any(list); if (!el) return 'none';
            el.scrollIntoView?.({ block: 'center' });
            if (el.dispatchEvent && el instanceof SVGElement) el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            else el.click();
            return (el.id || el.dataset?.inv || el.dataset?.param || el.textContent || '').trim().slice(0, 40);
          };
          const clickMap = {
            file_tab: '#fileTabs .tab', file_view: '.seg-b', use_reading: '#useReading', add_inline: '#addGuarantee, #addForm .add-row.end .lk',
            cap_ref: '#caption .ref', select_guarantee: '#doc .g[data-inv] .g-b', lock_reading: '#question .reading', undo_reading: '#doc [data-undo]',
            flip_switch: '#doc .live.sw', lead_jump: '#doc .lead-lk', diagram_mode: '#stageHead .modes button',
            click_node: '#stage svg .node, #stage svg .ent.go', dock_tab: '#dock .dock-tab', walk_action: '#dockPanel button.ev.on',
          };
          const act = ${j(pick)};
          if (clickMap[act]) return hit(__v.qa(clickMap[act]));
          const fn = {
            switch_spec: () => { const id = any(${j(specIds)}); __v.load(id); return id; },
            go_page: () => { const p = any(['spec', 'diagram', 'audit']); __v.go(p); return p; },
            open_handoff: () => (__v.q('#btnHandoff').click(), ''), close_handoff: () => (__v.q('#btnHandoff').click(), ''),
            new_spec: () => (__v.fresh(), ''), edit_rules: () => String(__v.edit()),
            compare: () => (__v.menu('menuCompare'), __v.keep(), ''),
            starter: () => hit(__v.qa('#starters .starter')),
            toggle_advanced: () => { const d = __v.q('#advanced'); d.open = !d.open; return String(d.open); },
            type_rules: () => { const t = 'Refunds may never exceed the captured amount. '.repeat(r % 3); __v.set('#specInput', t); return t.length + ' chars'; },
            toggle_drawer: () => (__v.q('#menuBtn').click(), __v.q('#menuBtn').getAttribute('aria-expanded')),
            close_drawer: () => (r % 2 ? (__v.key(document.body, 'Escape'), 'Escape') : (__v.q('#drawerBack').click(), 'backdrop')),
            back_to_spec: () => (__v.q('#backToSpec').click(), ''),
            close_sheet: () => (__v.kept() ? '' : '!remounted ') + (r % 2 ? (__v.key(document.body, 'Escape'), 'Escape') : (__v.q('#overlay .close').click(), 'close')),
            close_evidence: () => (__v.q(r % 2 ? '#sheetBack' : '#sheetClose').click(), ''),
            reset_edits: () => String(__v.reset()), undo_edit: () => String(__v.menu('menuUndo')),
            other_assumption: () => (__v.q('#otherAssumptions').open = true, hit(__v.qa('#otherAssumptions .seg-b'))),
            stage_pick: () => { const sel = __v.q('#stageInv'), o = any([...sel.options].filter((x) => x.value)); sel.value = o.value; sel.dispatchEvent(new Event('change', { bubbles: true })); return o.value; },
            step_trace: () => hit(__v.qa('#story .st-b, #evNext, #evPrev').filter((b) => !b.disabled)),
            scrub: () => hit(__v.qa('#scrub .dot, #scrub .fstep, #prevBtn, #nextBtn').filter((b) => !b.disabled)),
            hover_reading: () => { const el = any(__v.qa('#question .reading')); el.dispatchEvent(new MouseEvent('mouseenter')); return el.dataset.value; },
            nudge_value: () => { const el = any(__v.qa('#doc .live.num')); el.focus(); __v.key(el, r % 3 ? 'ArrowRight' : 'ArrowLeft'); return el.dataset.param; },
          }[act];
          return fn ? fn() : 'unknown';
        })()`);
      }
      if (detail.includes('!remounted')) violations.push({ context: `fuzz:${step}:${pick}`, issues: ['.scrim DOM node was re-mounted inside an open sheet'] });
      await check(`fuzz:${step}:${pick}(${detail})`);
      fuzzTrace.push({ step, action: pick, detail });
    }

    await ev(`(() => {
      document.querySelector('#overlay .close')?.click();
      if (!document.getElementById('drawerBack').hidden) document.getElementById('drawerBack').click();
      if (document.body.dataset.page === 'handoff') document.getElementById('btnHandoff').click();
      if (document.getElementById('evidence').classList.contains('open')) document.getElementById('sheetClose')?.click();
      if (document.querySelector('.menu')) document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    })()`);
    await applyViewport(DESKTOP);
    await check('fuzz:teardown');

    const ok = !violations.length && !consoleErrors.length && !pageErrors.length && !failedRequests.length;
    const report = {
      ok, skipped: false as const, generatedAt: new Date().toISOString(), durationMs: Date.now() - started,
      browser: path.basename(chromium), viewports: [DESKTOP, PHONE], seed, steps, invariantChecksRun: checksRun,
      errors: { console: consoleErrors, page: pageErrors, network: failedRequests }, smoke: smokeChecks,
      fuzzer: { stepsExecuted: fuzzTrace.length, actionCounts, trace: fuzzTrace, violations },
      screenshots: shotsTaken.map((f) => path.relative(ROOT, f)),
    };
    writeReport(out, report);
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
