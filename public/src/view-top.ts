// Top bar: spec switcher, page tabs, overflow menu, and Hand off button.
import { requiredElement, h, btn, fill, heldId, focusId } from './dom.ts';
import {
  S, allSpecs, loadSpec, removeCustom, openOverlay, closeOverlay, setPage, toggleMenu, closeMenu, setAdding, resetSpec, undo, editRules, effectiveVerdict, hasZ3Disagreement,
} from './state.ts';

const PAGES = [['spec', 'Spec'], ['diagram', 'Diagram'], ['audit', 'Audit']] as const;
export const allHold = () => Boolean(S.result?.ok && effectiveVerdict() === 'proven');
const menuItem = (id: string, label: string, onclick: () => void, disabled = false) =>
  btn(label, onclick, { class: 'menu-item', id, role: 'menuitem', disabled });

function specMenu() {
  return h('div', { class: 'menu', id: 'specMenu', role: 'menu', 'aria-label': 'Specs' },
    allSpecs().map((sp) => h('div', { class: 'menu-row' },
      btn(h('span', { class: 'menu-t', text: sp.title }), () => loadSpec(sp.id), {
        class: ['menu-item', sp.id === S.specId && 'on'], role: 'menuitemradio',
        'aria-checked': String(sp.id === S.specId), data: { spec: sp.id }, title: sp.tagline || null,
      }),
      sp.origin === 'custom' ? btn('×', () => removeCustom(sp.id), { class: 'menu-x', 'aria-label': `Remove ${sp.title}`, title: 'Remove this spec' }) : null)),
    h('hr'),
    menuItem('newSpec', 'New spec…', () => openOverlay('composer')));
}

function moreMenu() {
  const afterClose = (fn: () => void) => () => {
    closeMenu();
    fn();
  };
  return h('div', { class: 'menu right', id: 'moreMenu', role: 'menu', 'aria-label': 'More' },
    menuItem('menuCompare', 'Compare with plain Claude', () => openOverlay('compare')),
    menuItem('menuAdd', 'Add a guarantee', () => setAdding(true), !S.result?.ok),
    menuItem('menuEdit', 'Edit rules…', editRules),
    h('hr'),
    menuItem('menuUndo', 'Undo last edit', afterClose(undo), !S.undo.length),
    menuItem('menuReset', 'Reset edits', afterClose(resetSpec), !S.undo.length));
}

export function renderTop() {
  const el = requiredElement('top'), held = heldId(el), handoff = S.overlay === 'handoff', ready = allHold();
  fill(el,
    h('div', { class: 'crumb' },
      btn('Proof', () => setPage('spec'), { class: 'brand', title: 'Back to the spec' }),
      h('span', { class: 'slash', 'aria-hidden': 'true' }, '/'),
      h('div', { class: 'menu-wrap' },
        btn([h('span', { class: 'spec-t', text: S.ir?.title ?? 'Spec' }), h('span', { class: 'caret', 'aria-hidden': 'true' }, '▾')],
          () => toggleMenu('specs'), { class: 'spec-btn', id: 'specBtn', 'aria-haspopup': 'menu', 'aria-expanded': String(S.menu === 'specs') }),
        S.menu === 'specs' ? specMenu() : null)),
    h('nav', { class: 'tabs', id: 'tabs', role: 'tablist', 'aria-label': 'Pages' }, PAGES.map(([id, label]) => {
      const on = !handoff && S.page === id;
      return btn(label, () => setPage(id), { class: ['tab', on && 'on'], id: `nav-${id}`, role: 'tab', 'aria-selected': String(on) });
    })),
    h('div', { class: 'top-right' },
      h('div', { class: 'menu-wrap' },
        btn('⋯', () => toggleMenu('more'), { class: 'more-btn', id: 'moreBtn', 'aria-label': 'More', title: 'More', 'aria-haspopup': 'menu', 'aria-expanded': String(S.menu === 'more') }),
        S.menu === 'more' ? moreMenu() : null),
      btn('Hand off', () => (handoff ? closeOverlay() : openOverlay('handoff')), {
        class: ['btn', ready && 'solid', handoff && 'on'], id: 'btnHandoff', 'aria-pressed': String(handoff),
        'aria-label': ready ? 'Hand off' : 'Hand off (draft)', data: { ready: String(ready) },
        title: ready ? 'Every guarantee holds' : hasZ3Disagreement() ? 'Independent Z3 check disagrees with the local check; inspect Audit before handing off' : 'Some guarantees are unresolved; the handoff says which',
      })));
  focusId(held);
}

export function syncPages() {
  const shown = S.overlay === 'handoff' ? 'handoff' : S.page;
  for (const id of ['spec', 'diagram', 'audit', 'handoff']) requiredElement(`page-${id}`).hidden = id !== shown;
  document.body.dataset.page = shown;
}
