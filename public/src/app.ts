// Entry point: wires state changes, resize, pointer, and keyboard shortcuts to views.
import { requiredElement, toast } from './dom.ts';
import { S, subscribe, init, closeOverlay, closeMenu, closeSheet, stepBy, effectiveVerdict } from './state.ts';
import { renderTop, syncPages } from './view-top.ts';
import { renderSpec, syncDoc } from './view-spec.ts';
import { renderCanvas, renderDockPanel } from './view-canvas.ts';
import { renderEvidence } from './view-checks.ts';
import { renderAudit } from './view-audit.ts';
import { renderOverlay } from './overlays.ts';

const visible = () => (S.overlay === 'handoff' ? 'handoff' : S.page);
let shown: string | null = null;

function renderPage() {
  const page = visible();
  if (page === 'spec') {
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

subscribe((scope: string) => {
  if (!S.ir) return;
  if (scope === 'canvas') {
    if (visible() === 'spec') {
      renderEvidence();
      syncDoc();
    } else if (visible() === 'diagram') renderCanvas();
    return;
  }
  if (scope === 'dock') return void (visible() === 'diagram' && renderDockPanel());
  if (scope === 'top') return renderTop();
  if (scope === 'sheet') return renderEvidence();
  if (scope === 'notice') {
    if (S.storage.message) toast(S.storage.message, 8000);
    if (visible() === 'spec') renderSpec();
    return;
  }
  if (scope !== 'overlay') {
    document.title = `${S.ir.title} · Claude Proof`;
    document.body.dataset.verdict = effectiveVerdict() ?? 'invalid';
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
await init(demoToken);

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
    if (S.menu) return closeMenu();
    if (S.overlay && S.overlay !== 'handoff') return closeOverlay();
    if (S.sheet) return closeSheet();
    if (S.overlay) closeOverlay();
    return;
  }
  if (S.overlay || e.metaKey || e.ctrlKey || e.altKey) return;
  const el = e.target instanceof Element ? e.target : null;
  if (el && (['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) || el.closest('[role="spinbutton"]'))) return;
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    stepBy(e.key === 'ArrowLeft' ? -1 : 1);
    e.preventDefault();
  }
});
requiredElement('main').dataset.ready = 'true';
