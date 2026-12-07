// Entry point: wires state changes to the views.
import { requiredElement, toast } from './dom.ts';
import { S, subscribe, init, closeOverlay, closeMenu, closeSheet, stepBy } from './state.ts';
import { renderTop, syncPages } from './view-top.ts';
import { renderSpec, syncDoc } from './view-spec.ts';
import { renderCanvas, renderDockPanel } from './view-canvas.ts';
import { renderEvidence } from './view-checks.ts';
import { renderAudit } from './view-audit.ts';
import { renderOverlay } from './overlays.ts';

const visible = () => (S.overlay === 'handoff' ? 'handoff' : S.page);

/** Draw the page on screen. The diagram measures its own width, so it is only drawn while visible. */
function renderPage() {
  const page = visible();
  if (page === 'spec') { renderSpec(); renderEvidence(); }
  if (page === 'diagram') renderCanvas();
  if (page === 'audit') renderAudit();
}

/** Show the page that is on screen now; a page that was not on screen a moment ago starts at its top. */
let shown: string | null = null;
function showPage() {
  syncPages();
  const next = document.body.dataset.page ?? null;
  if (shown !== null && next !== shown) window.scrollTo(0, 0);
  shown = next;
}

subscribe((scope: string) => {
  if (!S.ir) return;
  if (scope === 'canvas') {
    if (visible() === 'spec') { renderEvidence(); syncDoc(); }
    if (visible() === 'diagram') renderCanvas();
    return;
  }
  if (scope === 'dock') { if (visible() === 'diagram') renderDockPanel(); return; }
  if (scope === 'top') { renderTop(); return; }
  if (scope === 'sheet') { renderEvidence(); return; }
  if (scope === 'overlay') { renderTop(); showPage(); renderOverlay(); renderPage(); return; }
  // Storage trouble is said once in a toast and stays visible on the spec it affects.
  if (scope === 'notice') { if (S.storage.message) toast(S.storage.message, 8000); if (visible() === 'spec') renderSpec(); return; }
  document.title = `${S.ir.title} · Claude Proof`;
  document.body.dataset.verdict = S.result?.ok ? S.result.verdict : 'invalid';
  renderTop();
  showPage();
  renderPage();
  renderOverlay();
});

// If opened with a ?demo=<token> magic link, hand the token to /api/status (for serverless cookie
// setup) and immediately strip it from the URL so it does not linger in history or screenshots.
const bootParams = new URLSearchParams(window.location.search);
const demoToken = bootParams.get('demo');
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

// A menu closes when the pointer goes down anywhere outside it.
document.addEventListener('pointerdown', (e) => {
  if (S.menu && !(e.target instanceof Element && e.target.closest('.menu-wrap'))) closeMenu();
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (S.menu) { closeMenu(); return; }
    if (S.overlay && S.overlay !== 'handoff') { closeOverlay(); return; }
    if (S.sheet) { closeSheet(); return; }
    if (S.overlay) closeOverlay();
    return;
  }
  if (S.overlay || e.metaKey || e.ctrlKey || e.altKey) return;
  const el = e.target instanceof Element ? e.target : null;
  if (el && (['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) || el.closest('[role="spinbutton"]'))) return;
  if (e.key === 'ArrowLeft') { stepBy(-1); e.preventDefault(); }
  if (e.key === 'ArrowRight') { stepBy(1); e.preventDefault(); }
});

requiredElement('main').dataset.ready = 'true';
