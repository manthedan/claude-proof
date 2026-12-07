// The quiet top bar: which spec is open, the three subpages, the overflow menu and the handoff.
import { requiredElement, h, fill, $ } from './dom.ts';
import {
  S, allSpecs, loadSpec, removeCustom, openOverlay, closeOverlay, setPage, toggleMenu, closeMenu, setAdding, resetSpec, undo, editRules,
} from './state.ts';

const PAGES = [['spec', 'Spec'], ['diagram', 'Diagram'], ['audit', 'Audit']] as const;

/** Whether nothing stands between this spec and a handoff: every guarantee holds, exhaustively. */
export const allHold = () => Boolean(S.result?.ok && S.result.verdict === 'proven');

function specMenu() {
  return h('div', { class: 'menu', id: 'specMenu', role: 'menu', 'aria-label': 'Specs' },
    allSpecs().map((sp) => h('div', { class: 'menu-row' },
      h('button', {
        class: ['menu-item', sp.id === S.specId && 'on'], type: 'button', role: 'menuitemradio', 'aria-checked': String(sp.id === S.specId),
        data: { spec: sp.id }, title: sp.tagline || null, onclick: () => loadSpec(sp.id),
      }, h('span', { class: 'menu-t', text: sp.title })),
      sp.origin === 'custom' ? h('button', { class: 'menu-x', type: 'button', 'aria-label': `Remove ${sp.title}`, title: 'Remove this spec', onclick: () => removeCustom(sp.id) }, '×') : null)),
    h('hr'),
    h('button', { class: 'menu-item', id: 'newSpec', type: 'button', role: 'menuitem', onclick: () => openOverlay('composer') }, 'New spec…'));
}

function moreMenu() {
  return h('div', { class: 'menu right', id: 'moreMenu', role: 'menu', 'aria-label': 'More' },
    h('button', { class: 'menu-item', id: 'menuCompare', type: 'button', role: 'menuitem', onclick: () => openOverlay('compare') }, 'Compare with plain Claude'),
    h('button', { class: 'menu-item', id: 'menuAdd', type: 'button', role: 'menuitem', disabled: !S.result?.ok, onclick: () => setAdding(true) }, 'Add a guarantee'),
    h('button', { class: 'menu-item', id: 'menuEdit', type: 'button', role: 'menuitem', onclick: editRules }, 'Edit rules…'),
    h('hr'),
    h('button', { class: 'menu-item', id: 'menuUndo', type: 'button', role: 'menuitem', disabled: !S.undo.length, onclick: () => { closeMenu(); undo(); } }, 'Undo last edit'),
    h('button', { class: 'menu-item', id: 'menuReset', type: 'button', role: 'menuitem', disabled: !S.undo.length, onclick: () => { closeMenu(); resetSpec(); } }, 'Reset edits'));
}

export function renderTop() {
  const el = requiredElement('top');
  const held = el.contains(document.activeElement) ? document.activeElement?.id : null;
  const handoff = S.overlay === 'handoff';
  const ready = allHold();
  fill(el,
    h('div', { class: 'crumb' },
      h('button', { class: 'brand', type: 'button', title: 'Back to the spec', onclick: () => setPage('spec') }, 'Proof'),
      h('span', { class: 'slash', 'aria-hidden': 'true' }, '/'),
      h('div', { class: 'menu-wrap' },
        h('button', { class: 'spec-btn', id: 'specBtn', type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': String(S.menu === 'specs'), onclick: () => toggleMenu('specs') },
          h('span', { class: 'spec-t', text: S.ir?.title ?? 'Spec' }), h('span', { class: 'caret', 'aria-hidden': 'true' }, '▾')),
        S.menu === 'specs' ? specMenu() : null)),
    h('nav', { class: 'tabs', id: 'tabs', role: 'tablist', 'aria-label': 'Pages' }, PAGES.map(([id, label]) => {
      const on = !handoff && S.page === id;
      return h('button', { class: ['tab', on && 'on'], id: `nav-${id}`, type: 'button', role: 'tab', 'aria-selected': String(on), onclick: () => setPage(id) }, label);
    })),
    h('div', { class: 'top-right' },
      h('div', { class: 'menu-wrap' },
        h('button', { class: 'more-btn', id: 'moreBtn', type: 'button', 'aria-label': 'More', title: 'More', 'aria-haspopup': 'menu', 'aria-expanded': String(S.menu === 'more'), onclick: () => toggleMenu('more') }, '⋯'),
        S.menu === 'more' ? moreMenu() : null),
      h('button', {
        class: ['btn', ready && 'solid', handoff && 'on'], id: 'btnHandoff', type: 'button', 'aria-pressed': String(handoff),
        'aria-label': ready ? 'Hand off' : 'Hand off (draft)', data: { ready: String(ready) },
        title: ready ? 'Every guarantee holds' : 'Some guarantees are unresolved; the handoff says which',
        onclick: () => (handoff ? closeOverlay() : openOverlay('handoff')),
      }, 'Hand off')));
  if (held) $(held)?.focus({ preventScroll: true });
}

/** Show the one page that is on screen. The handoff is a page of its own, over whichever subpage was open. */
export function syncPages() {
  const shown = S.overlay === 'handoff' ? 'handoff' : S.page;
  for (const id of ['spec', 'diagram', 'audit', 'handoff']) requiredElement(`page-${id}`).hidden = id !== shown;
  document.body.dataset.page = shown;
}
