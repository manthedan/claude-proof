// Workspace sidebar: brand, + New check, every check with its live status dot, the dot legend, and the server status line.
import { requiredElement, h, s, btn, fill, heldId, focusId } from './dom.ts';
import { S, allSpecs, loadSpec, removeCustom, newCheck, closeDrawer, specStatus } from './state.ts';

const mark = () => s('svg', { class: 'brand-mark', viewBox: '0 0 28 28', width: '20', height: '20', 'aria-hidden': 'true' },
  s('rect', { width: '28', height: '28', rx: '6' }),
  s('path', { d: 'M9 11.2l3.4 3.4L19.4 6.8' }),
  s('path', { d: 'M7.4 20.4q1.65-3 3.3 0q1.65 3 3.3 0q1.65-3 3.3 0q1.65 3 3.3 0' }));

/** One calm line about what this server can do. It names capabilities, never how they are configured. */
export function serverLine() {
  const { status, z3Available } = S.live;
  if (status === 'unknown') return 'Connecting…';
  if (status === 'offline') return 'Offline · checks run locally';
  return `${status === 'live' ? 'Live Claude' : 'Local'}${z3Available ? ' · Z3 ready' : ''}`;
}

function row(sp: ReturnType<typeof allSpecs>[number]) {
  const on = S.shell === 'spec' && sp.id === S.specId, st = specStatus(sp);
  return h('li', { class: 'side-row' },
    btn([h('span', { class: 'dot-s', data: { tone: st.tone }, 'aria-hidden': 'true' }), h('span', { class: 'side-t', text: sp.short })],
      () => loadSpec(sp.id), {
        class: ['side-item', on && 'on'], id: `side-${sp.id}`, 'aria-current': on ? 'page' : null, 'aria-label': `${sp.title} (${st.label})`,
        title: sp.title, data: { spec: sp.id, tone: st.tone },
      }),
    sp.origin === 'custom' ? btn('×', () => removeCustom(sp.id), { class: 'side-x', 'aria-label': `Delete ${sp.title}`, title: 'Delete this check' }) : null);
}

const GROUPS = [['real', 'Real-world'], ['example', 'Examples']] as const;
/** One quiet key for the dots, in the same three words the pages use. */
const LEGEND = [['bad', 'broken'], ['warn', 'question'], ['ok', 'holds']] as const;
/** The bundled checks under one quiet label per group; a group with nothing in it is left out. */
function bundledGroups(bundled: ReturnType<typeof allSpecs>) {
  return GROUPS.map(([group, label]) => {
    const rows = bundled.filter((sp) => sp.group === group), id = `sideLabel-${group}`;
    return rows.length ? h('section', { class: 'side-group', 'aria-labelledby': id, data: { group } },
      h('h2', { class: 'side-label', id, text: label }), h('ul', null, rows.map(row))) : null;
  });
}

export function renderSidebar() {
  const el = requiredElement('sidebar'), held = heldId(el), composing = S.shell === 'compose';
  const specs = allSpecs(), mine = specs.filter((sp) => sp.origin !== 'preset'), bundled = specs.filter((sp) => sp.origin === 'preset');
  el.classList.toggle('open', S.drawer);
  requiredElement('drawerBack').hidden = !S.drawer;
  fill(el,
    h('div', { class: 'side-head' },
      btn([mark(), h('span', { text: 'Claude Proof' })], newCheck, { class: 'brand', id: 'brand', title: 'New check' }),
      btn('×', closeDrawer, { class: 'side-close', id: 'sideClose', 'aria-label': 'Close menu' })),
    btn([h('span', { class: 'plus', 'aria-hidden': 'true' }, '+'), 'New check'], newCheck, {
      class: ['side-new', composing && 'on'], id: 'newCheck', 'aria-current': composing ? 'page' : null,
    }),
    h('nav', { class: 'side-list', id: 'sideList', 'aria-label': 'Checks' },
      mine.length ? h('ul', { class: 'side-group', id: 'sideMine' }, mine.map(row)) : null,
      h('div', { id: 'sideBundled' }, bundledGroups(bundled))),
    h('p', { class: 'side-legend', id: 'sideLegend', 'aria-label': 'What the status dots mean' }, LEGEND.map(([tone, word]) =>
      h('span', null, h('span', { class: 'dot-s', data: { tone }, 'aria-hidden': 'true' }), word))),
    h('p', { class: 'side-foot', id: 'sideStatus', data: { status: S.live.status }, text: serverLine() }),
    h('p', { class: 'side-note', id: 'sideNote', text: 'Independent prototype · not an official Anthropic product' }));
  focusId(held);
}
