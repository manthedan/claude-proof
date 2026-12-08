// Smoke checks for the workspace shell: the + New check landing page, sidebar status dots, and the narrow-screen drawer.
import { DESKTOP, PHONE, sleep } from './ui-browser.ts';

type Smoke = (name: string, fn: () => Promise<string>) => Promise<void>;
export interface ShellKit {
  ev: <T = any>(expr: string) => Promise<T>;
  runSmoke: Smoke;
  check: (context: string) => Promise<unknown>;
  shot: (name: string) => Promise<void>;
  waitFor: (expr: string, what: string, ms?: number) => Promise<void>;
  applyViewport: (v: typeof DESKTOP) => Promise<void>;
  specIds: string[];
}

function must(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const j = JSON.stringify;
const SHELL = `({ page: document.body.dataset.page, hash: location.hash, open: __v.q('#sidebar').classList.contains('open'),
  expanded: __v.q('#menuBtn')?.getAttribute('aria-expanded') ?? null, back: !__v.q('#drawerBack').hidden, on: __v.q('#sideList .side-item.on')?.dataset.spec ?? null })`;

/** Runs first: the workspace boots on + New check, and its starter cards open real checks. */
export async function landingSmoke({ ev, runSmoke, check, shot, specIds }: ShellKit) {
  await runSmoke('+ New check landing: full-page composer, honest offline note, 3 starter cards', async () => {
    const l = await ev(`({ page: document.body.dataset.page, hash: location.hash, dialog: Boolean(__v.q('[role="dialog"], .scrim')),
      title: __v.q('#composeTitle')?.textContent ?? '', sub: __v.q('.compose-sub')?.textContent ?? '', hint: __v.q('#specInput')?.placeholder ?? '',
      go: __v.q('#formalizeBtn')?.textContent ?? '', upload: __v.q('#uploadBtn')?.textContent ?? '', accept: __v.q('#specFile')?.accept ?? '',
      note: __v.q('#composerOffline')?.textContent ?? '', back: Boolean(__v.q('#backToSpec')), doc: document.title,
      cards: __v.qa('#starters .starter').map((c) => c.dataset.spec), primary: __v.q('#formalizeBtn').classList.contains('go') && __v.qa('#page-compose .btn.go').length === 1 })`);
    must(l.page === 'compose' && !l.hash && !l.dialog, `Boot did not land on the + New check page (${l.page}, "${l.hash}", dialog=${l.dialog})`);
    must(l.title === 'Check your rules before you ship.' && /^Paste plain-English rules, a PRD, or a policy/.test(l.sub), `Landing headline wrong: ${j(l.title)}`);
    must(/^Paste plain-English rules, a policy, or a product spec/.test(l.hint), `Composer placeholder wrong: ${j(l.hint)}`);
    must(l.go === 'Check rules' && l.upload === 'Upload .md / .txt' && l.accept.includes('.md') && l.accept.includes('.txt'), 'Composer actions wrong');
    must(l.primary, 'Check rules is not the single primary action on the page');
    must(/isn’t connected on this server/.test(l.note) && !l.back, `Missing offline note or stray Back link: ${j(l.note)}`);
    must(l.doc.startsWith('New check'), `Document title is ${j(l.doc)}`);
    await ev(`__v.set('#specInput', 'Refunds may never exceed the amount that was captured for the order.')`);
    const typed = await ev(`({ disabled: __v.q('#formalizeBtn').disabled, count: __v.q('#specCount')?.textContent ?? '', error: Boolean(__v.q('#composerError')) })`);
    must(typed.disabled && /\d/.test(typed.count) && !typed.error, `Offline composer state wrong after typing (${j(typed)})`);
    await ev(`__v.set('#specInput', '')`);
    await check('smoke:landing:typed');
    await shot('new-check');
    must(l.cards.length === 3 && l.cards.every((c: string) => specIds.includes(c)), `Starter cards: ${j(l.cards)}`);
    for (const id of l.cards) {
      const tone = await ev<string>(`(() => { const c = __v.q('#starters .starter[data-spec=${j(id)}]'), t = c.querySelector('.dot-s').dataset.tone; c.click(); return t; })()`);
      const at = await ev(`({ page: document.body.dataset.page, hash: location.hash, on: __v.q('#sideList .side-item.on')?.dataset.spec ?? null, tone: __v.tone(${j(id)}), h1: __v.q('#doc h1')?.textContent ?? '' })`);
      must(at.page === 'spec' && at.on === id && at.hash === `#spec=${id}` && at.h1, `Starter card ${id} did not open its check (${j(at)})`);
      must(at.tone === tone, `Starter card ${id} showed ${tone}, the open check shows ${at.tone}`);
      await check(`smoke:landing:starter:${id}`);
      await ev(`__v.q('#brand').click()`);
      must(await ev<string>(`document.body.dataset.page`) === 'compose', 'The brand mark did not return to + New check');
    }
    return `title, subtitle, upload, offline note, Check rules disabled without a live model, ${l.cards.length} starter cards opened`;
  });
}

/** Runs on an open workspace: status dots follow edits, deep links, and the drawer at phone width. */
export async function shellSmoke({ ev, runSmoke, check, shot, waitFor, applyViewport, specIds }: ShellKit) {
  await runSmoke('Sidebar: switching checks, status dots follow edits immediately, deep link', async () => {
    const tones = () => ev<Record<string, string>>(`Object.fromEntries(__v.specs().map((id) => [id, __v.tone(id)]))`);
    const before = await tones(), kinds = new Set(Object.values(before));
    must(kinds.has('bad') && [...kinds].every((t) => ['bad', 'warn', 'ok'].includes(t)), `Sidebar dots at rest: ${j(before)}`);
    let fixed: string | null = null;
    for (const id of specIds) {
      await ev(`__v.load(${j(id)})`);
      const at = await ev(SHELL);
      must(at.page === 'spec' && at.on === id && at.hash === `#spec=${id}`, `Sidebar did not open ${id} (${j(at)})`);
      if (fixed || before[id] !== 'bad') continue;
      if (!await ev<boolean>(`(() => { const g = __v.q('#doc .g.bad .g-b'); g?.click(); const b = __v.q('#proposeFix'); if (!b || b.disabled) return false; b.click(); return true; })()`)) continue;
      await waitFor(`['ready', 'none', 'error'].includes(__v.q('#fixState')?.dataset.state)`, 'a proposed fix', 9000);
      if (!await ev<boolean>(`Boolean(__v.q('#fixState [data-fix="apply"]'))`)) continue;
      const bad = await ev<number>(`(() => { __v.q('#fixState [data-fix="apply"]').click(); return __v.qa('#doc .g.bad').length; })()`);
      const after = await tones();
      must(bad > 0 || after[id] !== 'bad', `Dot for ${id} stayed red with nothing broken`);
      must(specIds.every((o) => o === id || after[o] === before[o]), `Editing ${id} changed another check's dot`);
      await check(`smoke:sidebar:${id}:fixed`);
      if (after[id] !== 'bad') fixed = `${id} ${before[id]} → ${after[id]}`;
      must(await ev<boolean>(`__v.reset()`) && (await tones())[id] === before[id], `Reset did not restore the dot for ${id}`);
    }
    must(fixed, 'No fix moved a sidebar dot off red');
    await ev(`(location.hash = '#spec=' + ${j(specIds[1])})`);
    await waitFor(`__v.q('#sideList .side-item.on')?.dataset.spec === ${j(specIds[1])}`, 'the address hash to open a check');
    await ev(`__v.load(${j(specIds[0])})`);
    return `${specIds.length} checks opened from the sidebar, ${fixed} after a fix, reset restored it, #spec= link followed`;
  });

  await runSmoke('390×844 drawer: menu button, backdrop, Escape, closes on pick and on + New check', async () => {
    await applyViewport(PHONE);
    const state = () => ev(SHELL), toggle = () => ev(`__v.q('#menuBtn').click()`);
    const closed = await state();
    must(closed.expanded === 'false' && !closed.open && !closed.back, `Drawer is not closed at rest (${j(closed)})`);
    await toggle();
    const open = await state();
    must(open.expanded === 'true' && open.open && open.back, `Menu button did not open the drawer (${j(open)})`);
    await sleep(260);
    await check('smoke:drawer:open');
    await shot('drawer');
    const box = await ev(`(() => { const r = __v.q('#sidebar').getBoundingClientRect(); return { l: r.left, r: r.right }; })()`);
    must(box.l === 0 && box.r <= PHONE.width - 40, `Open drawer spans ${box.l}–${box.r}px of ${PHONE.width}px`);
    await ev(`__v.key(document.body, 'Escape')`);
    must(!(await state()).open, 'Escape did not close the drawer');
    await toggle();
    await ev(`__v.q('#drawerBack').click()`);
    must(!(await state()).open, 'Tapping the backdrop did not close the drawer');
    await toggle();
    await ev(`__v.q('#sideClose').click()`);
    must(!(await state()).open, 'The drawer close button did not close it');
    await toggle();
    await ev(`__v.q('#sideList [data-spec=${j(specIds[1])}]').click()`);
    const picked = await state();
    must(!picked.open && picked.on === specIds[1] && picked.page === 'spec', `Picking a check left the drawer open (${j(picked)})`);
    await check('smoke:drawer:picked');
    await toggle();
    await ev(`__v.q('#newCheck').click()`);
    const fresh = await state();
    must(!fresh.open && fresh.page === 'compose', `+ New check left the drawer open (${j(fresh)})`);
    await sleep(260);
    await check('smoke:drawer:new-check');
    await shot('new-check');
    await ev(`__v.load(${j(specIds[0])})`);
    await applyViewport(DESKTOP);
    return 'opened by the menu button; closed by Escape, backdrop, ×, picking a check, and + New check';
  });
}
