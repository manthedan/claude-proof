// Workspace header: sidebar toggle (narrow screens), open check title, page tabs, edit actions, and Hand off.
import { requiredElement, h, btn, fill, heldId, focusId } from './dom.ts';
import { liveProblems } from './problems.ts';
import { canExpand, requestExpand, onDisplayModeChange } from './mcp-app-bridge.ts';
import {
  S, openOverlay, closeOverlay, setPage, toggleMenu, closeMenu, toggleDrawer, setAdding, resetSpec, undo, editRules, effectiveVerdict, hasZ3Disagreement,
} from './state.ts';

const PAGES = [['spec', 'Spec'], ['diagram', 'Diagram'], ['audit', 'Audit']] as const;
export const shownPage = () => (S.shell === 'compose' ? 'compose' : S.overlay === 'handoff' ? 'handoff' : S.page);
/** Solid only when nothing is open: the same tally Spec, Hand off, and SPEC.md state, so the button never contradicts them. */
export const allHold = () => Boolean(S.result?.ok && effectiveVerdict() === 'proven' && liveProblems()?.total === 0);
const menuItem = (id: string, label: string, onclick: () => void, disabled = false, cls: string | null = null) =>
  btn(label, onclick, { class: ['menu-item', cls], id, role: 'menuitem', disabled });
const drawerBtn = () => btn(h('span', { class: 'bars', 'aria-hidden': 'true' }), toggleDrawer, {
  class: 'menu-btn', id: 'menuBtn', 'aria-label': 'Checks', 'aria-controls': 'sidebar', 'aria-expanded': String(S.drawer),
});

function moreMenu() {
  const afterClose = (fn: () => void) => () => {
    closeMenu();
    fn();
  };
  return h('div', { class: 'menu right', id: 'moreMenu', role: 'menu', 'aria-label': 'More' },
    menuItem('menuCompare', 'Compare with plain Claude', () => openOverlay('compare')),
    menuItem('menuAdd', 'Add a guarantee', () => setAdding(true), !S.result?.ok),
    menuItem('menuEdit', 'Edit rules', editRules, false, 'narrow-only'),
    h('hr'),
    menuItem('menuUndo', 'Undo last edit', afterClose(undo), !S.undo.length),
    menuItem('menuReset', 'Reset edits', afterClose(resetSpec), !S.undo.length, 'narrow-only'));
}

export function renderTop() {
  const el = requiredElement('top'), held = heldId(el), handoff = S.overlay === 'handoff', ready = allHold();
  el.classList.toggle('bare', S.shell === 'compose');
  if (S.shell === 'compose' || !S.ir) {
    fill(el, h('div', { class: 'crumb' }, drawerBtn(), h('span', { class: 'spec-t', id: 'specTitle', text: 'New check' })));
    return focusId(held);
  }
  const toggleHandoff = () => (handoff ? closeOverlay() : openOverlay('handoff'));
  fill(el,
    h('div', { class: 'crumb' }, drawerBtn(), h('span', { class: 'spec-t', id: 'specTitle', text: S.ir.title, title: S.ir.title })),
    h('nav', { class: 'tabs', id: 'tabs', role: 'tablist', 'aria-label': 'Pages' },
      PAGES.map(([id, label]) => {
        const on = !handoff && S.page === id;
        return btn(label, () => setPage(id), { class: ['tab', on && 'on'], id: `nav-${id}`, role: 'tab', 'aria-selected': String(on) });
      })),
    h('div', { class: 'top-right' },
      canExpand() ? btn('Expand ↗', () => { void requestExpand(); }, { class: 'bar-act', id: 'btnExpand', title: 'Open workbench in expanded side view' }) : null,
      btn('Edit rules', editRules, { class: 'bar-act wide-only', id: 'btnEdit' }),
      S.undo.length ? btn('Reset', resetSpec, { class: 'bar-act wide-only', id: 'btnReset', title: 'Discard every edit to this check' }) : null,
      h('div', { class: 'menu-wrap' },
        btn('⋯', () => toggleMenu('more'), { class: 'more-btn', id: 'moreBtn', 'aria-label': 'More', title: 'More', 'aria-haspopup': 'menu', 'aria-expanded': String(S.menu === 'more') }),
        S.menu === 'more' ? moreMenu() : null),
      btn('Hand off', toggleHandoff, {
        class: ['btn', ready && 'solid', handoff && 'on'], id: 'btnHandoff', 'aria-pressed': String(handoff),
        'aria-label': ready ? 'Hand off' : 'Hand off (draft)', data: { ready: String(ready) },
        title: ready ? 'Every guarantee holds' : hasZ3Disagreement() ? 'Independent Z3 check disagrees with the local check; inspect Audit before handing off'
          : effectiveVerdict() !== 'proven' ? 'Some guarantees are unresolved; the handoff says which'
            : liveProblems()?.vacuous ? 'Some guarantees hold only because nothing tests them; the handoff says which' : 'The translation audit left findings unresolved; the handoff says which',
      })));
  focusId(held);
}

export function syncPages() {
  const shown = shownPage();
  for (const id of ['compose', 'spec', 'diagram', 'audit', 'handoff']) requiredElement(`page-${id}`).hidden = id !== shown;
  document.body.dataset.page = shown;
  document.body.dataset.shell = S.shell;
}

onDisplayModeChange(() => { if (document.getElementById('top')) renderTop(); });
