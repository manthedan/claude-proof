// ---------------------------------------------------------------------------
// Universal UI invariant checker (executed in-page after every action)
// ---------------------------------------------------------------------------
export const INVARIANT_CHECK_EXPR = `(() => {
  const issues = [];
  const doc = document.documentElement;
  const body = document.body;
  const wide = window.innerWidth > 900;
  const shown = (el) => Boolean(el && el.getClientRects().length);

  // 1. Never a horizontal scrollbar, at either size.
  if (doc.scrollWidth > window.innerWidth + 1 || body.scrollWidth > window.innerWidth + 1) {
    issues.push(\`horizontal overflow: doc=\${doc.scrollWidth}, body=\${body.scrollWidth}, innerWidth=\${window.innerWidth}\`);
  }

  // 2. The quiet top bar: spec switcher, three tabs, overflow menu, one Hand off button.
  for (const id of ['specBtn', 'nav-spec', 'nav-diagram', 'nav-audit', 'moreBtn', 'btnHandoff']) {
    if (!shown(document.getElementById(id))) issues.push('top bar is missing #' + id);
  }
  if (document.querySelectorAll('#tabs [role="tab"]').length !== 3) issues.push('top bar does not have exactly 3 page tabs');

  // 3. Exactly one page is on screen, and the tab strip agrees with it.
  const pages = ['spec', 'diagram', 'audit', 'handoff'].filter((p) => !document.getElementById('page-' + p)?.hidden);
  const page = pages[0] ?? null;
  if (pages.length !== 1) issues.push('expected exactly one visible page, got [' + pages.join(', ') + ']');
  if (body.dataset.page !== page) issues.push(\`body[data-page]=\${body.dataset.page} disagrees with visible page \${page}\`);
  const onTabs = [...document.querySelectorAll('#tabs .tab.on')].map((t) => t.id);
  if (page === 'handoff' ? onTabs.length !== 0 : onTabs.join() !== 'nav-' + page) issues.push(\`tab strip [\${onTabs}] disagrees with page \${page}\`);
  if (page !== 'handoff' && document.getElementById('page-handoff').childElementCount) issues.push('handoff page kept content while closed');

  // 4. A scrim exists only while a sheet is open, and the handoff never uses one.
  const scrims = document.querySelectorAll('.scrim').length;
  const overlayOpen = Boolean(document.querySelector('#overlay [role="dialog"]'));
  if (scrims !== (overlayOpen ? 1 : 0)) issues.push(\`\${scrims} .scrim node(s) with overlayOpen=\${overlayOpen}\`);
  if (page === 'handoff' && scrims) issues.push('handoff page rendered behind a scrim');

  // 5. Plain copy: nothing on screen narrates the machinery or the environment.
  // The exported files are quoted verbatim, so their text is not the page's own voice.
  const voice = body.cloneNode(true);
  voice.querySelector('#viewer')?.remove();
  const leak = /ANTHROPIC_API_KEY|API key|runs? in (your|the) browser|fresh Claude context|Local solver|exact rational|model checker/i.exec(voice.textContent);
  if (leak) issues.push('context-leakage copy on screen: "' + leak[0] + '"');

  // 6. The Spec page: one document, one selected guarantee, and the evidence for exactly that one.
  if (page === 'spec') {
    if (!document.querySelector('#doc h1')) issues.push('spec document has no title');
    if (!document.getElementById('verdict')) issues.push('spec document has no verdict lead');
    const rows = [...document.querySelectorAll('#doc .g[data-inv]')];
    const sel = rows.filter((g) => g.classList.contains('sel'));
    if (rows.length && sel.length !== 1) issues.push(\`\${sel.length} selected guarantees out of \${rows.length}\`);
    for (const g of rows) {
      const mark = g.querySelector('.mark')?.textContent ?? '';
      const want = { bad: '✕', warn: '?', part: '✓', ok: '✓' };
      const cls = Object.keys(want).find((c) => g.classList.contains(c));
      if (!cls || mark !== want[cls]) issues.push(\`guarantee \${g.dataset.inv} has mark "\${mark}" for class \${cls}\`);
      if (cls === 'part' && !/to \\d+ steps?/.test(g.textContent)) issues.push(\`bounded guarantee \${g.dataset.inv} does not say how deep it was checked\`);
    }
    const ev = document.getElementById('evidence');
    const title = document.getElementById('evTitle');
    if (sel.length === 1 && wide) {
      if (!shown(title)) issues.push('evidence column is empty while a guarantee is selected');
      else if (!sel[0].querySelector('.txt')?.textContent.includes(title.textContent.trim().slice(0, 24)) && !title.textContent) issues.push('evidence heading is blank');
      const st = document.getElementById('evStatus');
      if (st && st.dataset.status !== sel[0].dataset.status) issues.push(\`evidence status \${st.dataset.status} disagrees with selected guarantee \${sel[0].dataset.status}\`);
    }
    if (!wide) {
      const open = ev.classList.contains('open');
      if (shown(ev) !== open) issues.push('evidence sheet visibility disagrees with its open state');
      if (open && ev.getBoundingClientRect().bottom > window.innerHeight + 1) issues.push('evidence sheet runs below the viewport');
      const q = document.getElementById('question');
      if (q && !document.getElementById('doc').contains(q)) issues.push('open question left the document on a narrow screen');
    }
    const now = document.querySelectorAll('#story .st.now').length;
    if (document.getElementById('story') && now !== 1) issues.push(now + ' current steps in the trace story');
    for (const el of document.querySelectorAll('#doc .clauses li, #doc .g .txt')) {
      const clone = el.cloneNode(true);
      clone.querySelectorAll('.steppers').forEach((s) => s.remove());
      const dup = /\\b\\d+\\s+([A-Za-z]{2,})\\s+\\1\\b/i.exec(clone.textContent ?? '');
      if (dup) issues.push(\`doubled parameter unit word in rendered clause: "\${dup[0]}"\`);
    }
  }

  // 7. The Diagram page: a valid SVG (non-zero box, no NaN/Infinity attributes, no clipped labels at full width).
  let svgClass = null;
  if (page === 'diagram') {
    const svg = document.querySelector('#stage .graph-scroll svg.graph');
    if (!svg) {
      if (!document.querySelector('#stage')?.textContent.trim()) issues.push('diagram page is empty');
    } else {
      svgClass = svg.getAttribute('class');
      const rect = svg.getBoundingClientRect();
      if (!(rect.width > 0 && rect.height > 0)) issues.push(\`svg.graph has zero bounding box (\${rect.width}x\${rect.height})\`);
      const BAD_ATTR = /(?:^|[^A-Za-z])(?:NaN|Infinity|undefined)(?:$|[^A-Za-z])/;
      for (const el of [svg, ...svg.querySelectorAll('*')]) {
        for (const attr of el.attributes) {
          if (BAD_ATTR.test(attr.value)) issues.push(\`invalid SVG attr \${el.tagName}.\${attr.name}="\${attr.value.slice(0, 80)}"\`);
        }
        if (issues.length > 10) break;
      }
      if (window.innerWidth >= 1440) {
        const cut = [...svg.querySelectorAll('.node text, .ent text')].filter((t) => /…|\\.\\.\\.$/.test(t.textContent ?? ''));
        if (cut.length) issues.push(\`\${cut.length} truncated SVG node label(s), e.g. "\${cut[0].textContent}"\`);
      }
      if (svg.classList.contains('map')) {
        for (const row of svg.querySelectorAll('g.ent .ent-row')) {
          const isTall = row.classList.contains('tall');
          const entW = row.querySelector('text.ent-w');
          const wasSpan = row.querySelector('tspan.was');
          const toSpan = row.querySelector('tspan.to');
          const raw = [...row.querySelectorAll('text.ent-v')].map((t) => t.textContent ?? '').join(' ').trim();
          if (entW && !toSpan) issues.push(\`orphaned before-value "\${entW.textContent}" without arrow in System map row\`);
          if (toSpan) {
            const beforeText = (isTall ? entW?.textContent : wasSpan?.textContent)?.trim() ?? '';
            if (!beforeText) issues.push(\`arrow missing before-value in System map row ("\${raw}")\`);
            const afterPart = (toSpan.parentElement?.textContent?.trim() ?? '').split('→').slice(1).join('→').trim();
            if (!afterPart) issues.push(\`arrow missing after-value in System map row ("\${raw}")\`);
          } else if (raw.includes('→')) issues.push(\`raw arrow outside transition markup in System map row ("\${raw}")\`);
        }
      }
    }
  }

  // 8. The Audit page always shows the read-back table, provenance, and an honest read-back state.
  if (page === 'audit') {
    if (!document.querySelector('#auditTable tbody tr')) issues.push('audit table has no rows');
    if (!document.getElementById('provenance')) issues.push('audit page has no provenance');
    if (!document.getElementById('backState')?.dataset.state) issues.push('audit read-back has no state');
    if (!document.getElementById('scopeNone') && !document.getElementById('scopeList')) issues.push('audit page does not state what is out of scope');
    for (const cell of document.querySelectorAll('#auditTable tbody td:first-child')) {
      const dup = /\\b\\d+\\s+([A-Za-z]{2,})\\s+\\1\\b/i.exec(cell.textContent ?? '');
      if (dup) issues.push(\`doubled parameter unit word in audit clause: "\${dup[0]}"\`);
    }
  }

  // 9. The Handoff page always shows file tabs and a viewer (or Run & MCP).
  if (page === 'handoff') {
    if (document.querySelectorAll('#fileTabs .tab').length < 5) issues.push('handoff page has fewer than 5 file tabs');
    if (!document.getElementById('viewer') && !document.getElementById('mcpSetup')) issues.push('handoff page has no viewer');
    if (!document.getElementById('handoffReady') && !document.getElementById('handoffIssues')) issues.push('handoff page does not state readiness');
  }

  return { ok: issues.length === 0, issues, page, svgClass, overlayOpen, viewport: { w: window.innerWidth, h: window.innerHeight, docW: doc.scrollWidth } };
})()`;

export const SETTLE_EXPR = `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`;

/** In-page helpers shared by the smoke pass and the fuzzer. Installed once after boot. */
export const HELPERS_EXPR = `(() => {
  const q = (s) => document.querySelector(s);
  const qa = (s) => [...document.querySelectorAll(s)];
  window.__v = {
    q, qa,
    specs() { if (!q('#specMenu')) q('#specBtn').click(); const ids = qa('#specMenu [data-spec]').map((b) => b.dataset.spec); q('#specBtn').click(); return ids; },
    load(id) { if (!q('#specMenu')) q('#specBtn').click(); const b = qa('#specMenu [data-spec]').find((x) => x.dataset.spec === id); if (!b) return false; b.click(); return true; },
    go(page) { q('#nav-' + page).click(); },
    menu(id) { if (!q('#moreMenu')) q('#moreBtn').click(); const b = q('#' + id); if (!b || b.disabled) { q('#moreBtn').click(); return false; } b.click(); return true; },
    center(el) { el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; },
    keep() { window.__vScrim = q('#overlay > .scrim'); window.__vDialog = q('#overlay [role="dialog"]'); return Boolean(window.__vScrim && window.__vDialog); },
    kept() { return q('#overlay > .scrim') === window.__vScrim && q('#overlay [role="dialog"]') === window.__vDialog; },
    key(el, key) { el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); },
  };
  return true;
})()`;
