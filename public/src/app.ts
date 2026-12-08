// Entry point: wires state changes, the #spec deep link, resize, pointer, and keyboard shortcuts to views.
import { requiredElement, toast } from './dom.ts';
import { setHostAvailability, useHostTransport } from './api.ts';
import { embedded, connectWorkbench, hostZ3 } from './mcp-app-bridge.ts';
import { loadIRJson, refreshStatus, S, subscribe, init, hasSpec, loadSpec, newCheck, closeOverlay, closeMenu, closeSheet, closeDrawer, stepBy, effectiveVerdict } from './state.ts';
import { renderTop, syncPages, shownPage as visible } from './view-top.ts';
import { renderSidebar } from './view-sidebar.ts';
import { renderCompose } from './view-compose.ts';
import { renderSpec, syncDoc } from './view-spec.ts';
import { renderCanvas, renderDockPanel } from './view-canvas.ts';
import { renderEvidence } from './view-checks.ts';
import { renderAudit } from './view-audit.ts';
import { currentHandoff, renderOverlay } from './overlays.ts';
import { hashForSpec, specFromHash } from './shell.ts';

let shown: string | null = null;

function renderPage() {
  const page = visible();
  if (page === 'compose') renderCompose();
  else if (page === 'spec') {
    renderSpec();
    renderEvidence();
  } else if (page === 'diagram') renderCanvas();
  else if (page === 'audit') renderAudit();
}

function showPage() {
  syncPages();
  const next = document.body.dataset.page ?? null;
  if (shown !== null && next !== shown) window.scrollTo(0, 0);
  shown = next;
}

/** Keep the address bar on `#spec=<id>` for an open check and bare for + New check, without adding history entries. */
function syncHash() {
  if (embedded) return;
  const want = hashForSpec(S.shell === 'spec' ? S.specId : null);
  if (window.location.hash !== want && !(want === '' && !window.location.hash)) {
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${want}`);
  }
}

subscribe((scope: string) => {
  if (scope === 'compose') return void (visible() === 'compose' && renderCompose());
  if (scope === 'shell') {
    renderTop();
    return renderSidebar();
  }
  if (scope === 'notice') {
    if (S.storage.message) toast(S.storage.message, 8000);
    if (S.ir && visible() === 'spec') renderSpec();
    return;
  }
  const composing = S.shell === 'compose';
  if (!S.ir && !composing) return;
  if (scope === 'canvas') {
    if (visible() === 'spec') {
      renderEvidence();
      syncDoc();
    } else if (visible() === 'diagram') renderCanvas();
    return;
  }
  if (scope === 'dock') return void (visible() === 'diagram' && renderDockPanel());
  if (scope === 'top') return renderTop();
  if (scope === 'sheet') return void (visible() === 'spec' && renderEvidence());
  if (scope !== 'overlay') {
    document.title = composing || !S.ir ? 'New check · Claude Proof' : `${S.ir.title} · Claude Proof`;
    document.body.dataset.verdict = composing ? 'none' : effectiveVerdict() ?? 'invalid';
    renderSidebar();
    syncHash();
  }
  renderTop();
  showPage();
  if (scope === 'overlay') {
    renderOverlay();
    renderPage();
  } else {
    renderPage();
    renderOverlay();
  }
});

const bootParams = new URLSearchParams(window.location.search), demoToken = bootParams.get('demo');
if (demoToken !== null) {
  bootParams.delete('demo');
  const rest = bootParams.toString();
  window.history.replaceState(null, '', `${window.location.pathname}${rest ? `?${rest}` : ''}${window.location.hash}`);
}
if (embedded) useHostTransport(hostZ3);
await init(demoToken, specFromHash(window.location.hash));
if (embedded) void connectWorkbench((ir, host) => loadIRJson(ir, true, host), subscribe, () => ({ ir: S.ir, verdict: effectiveVerdict(), id: S.specId }), () => currentHandoff().out?.contractDigest ?? null,
  value => { setHostAvailability(value); void refreshStatus(); }).catch(e => toast(String(e)));
window.addEventListener('hashchange', () => {
  const id = specFromHash(window.location.hash);
  if (!id) return void (S.shell === 'spec' && newCheck());
  if ((id !== S.specId || S.shell !== 'spec') && hasSpec(id)) loadSpec(id);
});
requiredElement('drawerBack').addEventListener('click', closeDrawer);

let resizeTimer: ReturnType<typeof setTimeout> | undefined;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { if (S.ir && visible() === 'diagram') renderCanvas(); }, 120);
});
document.addEventListener('pointerdown', (e) => {
  if (S.menu && !(e.target instanceof Element && e.target.closest('.menu-wrap'))) closeMenu();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (S.drawer) return closeDrawer();
    if (S.menu) return closeMenu();
    if (S.overlay && S.overlay !== 'handoff') return closeOverlay();
    if (S.sheet) return closeSheet();
    if (S.overlay) closeOverlay();
    return;
  }
  if (S.overlay || S.shell !== 'spec' || e.metaKey || e.ctrlKey || e.altKey) return;
  const el = e.target instanceof Element ? e.target : null;
  if (el && (['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) || el.closest('[role="spinbutton"]'))) return;
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    stepBy(e.key === 'ArrowLeft' ? -1 : 1);
    e.preventDefault();
  }
});
requiredElement('main').dataset.ready = 'true';
