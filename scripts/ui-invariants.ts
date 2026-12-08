// Universal UI invariant checker (executed in-page after every action)
export const INVARIANT_CHECK_EXPR = `(() => {
  const issues = [];
  const need = (ok, msg) => { if (!ok) issues.push(msg); };
  const doc = document.documentElement, body = document.body, wide = window.innerWidth > 900;
  const byId = (id) => document.getElementById(id), q = (s, r = document) => r.querySelector(s);
  const qa = (s, r = document) => [...r.querySelectorAll(s)], shown = (el) => Boolean(el && el.getClientRects().length);

  need(doc.scrollWidth <= window.innerWidth + 1 && body.scrollWidth <= window.innerWidth + 1,
    \`horizontal overflow: doc=\${doc.scrollWidth}, body=\${body.scrollWidth}, innerWidth=\${window.innerWidth}\`);

  const pages = ['compose', 'spec', 'diagram', 'audit', 'handoff'].filter((p) => !byId('page-' + p)?.hidden);
  const page = pages[0] ?? null, composing = page === 'compose';
  need(pages.length === 1, 'expected exactly one visible page, got [' + pages.join(', ') + ']');
  need(body.dataset.page === page, \`body[data-page]=\${body.dataset.page} disagrees with visible page \${page}\`);
  if (composing) need(!byId('tabs') && !byId('btnHandoff'), '+ New check shows spec-only header controls');
  else {
    for (const id of ['specTitle', 'nav-spec', 'nav-diagram', 'nav-audit', 'moreBtn', 'btnHandoff']) need(shown(byId(id)), 'workspace header is missing #' + id);
    need(qa('#tabs [role="tab"]').length === 3 && !/hand/i.test(byId('tabs').textContent), 'workspace header does not have exactly the 3 page tabs Spec, Diagram, Audit');
    need(qa('#tabs .tab.on').map((t) => t.id).join() === (page === 'handoff' ? '' : 'nav-' + page), \`tab strip [\${qa('#tabs .tab.on').map((t) => t.id)}] disagrees with page \${page}\`);
    const handBtn = byId('btnHandoff');
    need((handBtn?.getAttribute('aria-pressed') === 'true') === (page === 'handoff') && handBtn?.classList.contains('on') === (page === 'handoff'), 'Hand off button pressed state disagrees with page ' + page);
    need(!(shown(byId('btnEdit')) && shown(byId('editRules'))), 'Edit rules is offered twice at once');
  }
  need(page === 'handoff' || !byId('page-handoff').childElementCount, 'handoff page kept content while closed');

  const side = byId('sidebar'), docked = window.innerWidth > 1180, menuBtn = byId('menuBtn'), rows = qa('#sideList .side-item[data-spec]');
  for (const id of ['brand', 'newCheck', 'sideList', 'sideStatus']) need(byId(id), 'sidebar is missing #' + id);
  need(rows.length >= 5, 'sidebar lists ' + rows.length + ' checks, expected at least the 5 bundled ones');
  need(rows.every((r) => ['bad', 'warn', 'ok'].includes(q('.dot-s', r)?.dataset.tone)), 'a sidebar check has no red/amber/green status dot');
  need(!q('#sideBundled .side-x'), 'a bundled check offers a delete button');
  need(qa('#sideMine .side-row').every((r) => q('.side-x', r)), 'a check the user made has no delete button');
  need(/^(Connecting…|Offline · checks run locally|(Local|Live Claude)( · Z3 ready)?)$/.test(byId('sideStatus')?.textContent ?? ''), 'sidebar status line reads "' + byId('sideStatus')?.textContent + '"');
  const onRows = rows.filter((r) => r.classList.contains('on'));
  need(byId('newCheck')?.classList.contains('on') === composing, '+ New check highlight disagrees with the page');
  need(onRows.length === (composing ? 0 : 1), onRows.length + ' highlighted sidebar checks on page ' + page);
  if (!composing && onRows[0]) need(onRows[0].title === byId('specTitle')?.textContent, 'highlighted sidebar check is not the open one');
  need(window.location.hash === (composing ? '' : '#spec=' + encodeURIComponent(onRows[0]?.dataset.spec ?? '')), 'address hash "' + window.location.hash + '" disagrees with the open check');
  const drawerOpen = side?.classList.contains('open') ?? false, sideBox = side?.getBoundingClientRect();
  if (docked) {
    need(sideBox && sideBox.left === 0 && sideBox.width >= 200 && getComputedStyle(side).visibility === 'visible', 'sidebar is not docked on a wide screen');
    need(!shown(menuBtn) && !shown(byId('drawerBack')), 'drawer controls are showing on a wide screen');
    need(composing || byId('top').getBoundingClientRect().left >= sideBox.right - 1, 'workspace header runs under the sidebar');
  } else {
    need(shown(menuBtn), 'narrow screen has no sidebar toggle');
    need(menuBtn?.getAttribute('aria-expanded') === String(drawerOpen), 'sidebar toggle aria-expanded disagrees with the drawer');
    need(!byId('drawerBack').hidden === drawerOpen, 'drawer backdrop disagrees with the drawer');
    need((getComputedStyle(side).visibility === 'visible') === drawerOpen || side.getAnimations().length > 0, 'closed drawer is still visible');
    need(!drawerOpen || side.getAnimations().length > 0 || (sideBox.left >= 0 && sideBox.right <= window.innerWidth), 'open drawer runs off screen');
  }

  if (composing) {
    need(byId('composeTitle')?.textContent === 'Check your rules before you ship.', '+ New check has no title');
    need(shown(byId('mcpCard')) && !q('#specInput, #formalizeBtn, #uploadBtn, #composerOffline'), 'offline composer should show MCP setup');
    const cards = qa('#starters .starter[data-spec]');
    need(cards.length === 3, cards.length + ' starter cards, expected 3');
    need(cards.every((c) => q('.starter-t', c)?.textContent && q('.starter-d', c)?.textContent && q('.starter-s .dot-s', c)?.dataset.tone), 'a starter card lacks its title, hook, or status');
    need(cards.every((c) => q('.dot-s', c).dataset.tone === rows.find((r) => r.dataset.spec === c.dataset.spec)?.dataset.tone), 'a starter card status disagrees with the sidebar');
    const box = byId('mcpCard')?.getBoundingClientRect();
    need(box && box.left >= 0 && box.right <= window.innerWidth, 'composer box runs off screen');
  }

  const scrims = qa('.scrim').length, overlayOpen = Boolean(q('#overlay [role="dialog"]'));
  need(scrims === (overlayOpen ? 1 : 0), \`\${scrims} .scrim node(s) with overlayOpen=\${overlayOpen}\`);
  need(page !== 'handoff' || !scrims, 'handoff page rendered behind a scrim');

  const voice = body.cloneNode(true);
  voice.querySelector('#viewer')?.remove();
  for (const env of voice.querySelectorAll('code.env')) env.remove(); // offline notes name the one server variable a self-hoster must set (dom.ts envKey); no other copy may
  const leak = /ANTHROPIC_API_KEY|API key|runs? in (your|the) browser|fresh Claude context|Local solver|exact rational|model checker/i.exec(voice.textContent.replace('no server API key needed.', ''));
  need(!leak, leak ? 'context-leakage copy on screen: "' + leak[0] + '"' : '');

  const wantMark = { bad: '✕', warn: '?', part: '✓', ok: '✓' };
  const DUP_UNIT = /\\b\\d+\\s+([A-Za-z]{2,}?)(?:s|es)?\\s+(?:[A-Za-z]+\\s+)?\\1(?:s|es)?\\b|\\b\\d+\\s+[A-Za-z]{2,}\\s+times\\b/i;
  if (page === 'spec') {
    need(q('#doc h1')?.textContent === byId('specTitle')?.textContent, 'spec document title disagrees with the workspace header');
    const gs = qa('#doc .g[data-inv]'), has = (c) => gs.some((g) => g.classList.contains(c));
    const tone = has('bad') ? 'bad' : has('warn') || has('part') ? 'warn' : 'ok';
    need(!gs.length || onRows[0]?.dataset.tone === tone, \`sidebar dot is \${onRows[0]?.dataset.tone} while the open check reads \${tone}\`);
    need(byId('verdict'), 'spec document has no verdict lead');
    const rows = qa('#doc .g[data-inv]'), sel = rows.filter((g) => g.classList.contains('sel'));
    need(!rows.length || sel.length === 1, \`\${sel.length} selected guarantees out of \${rows.length}\`);
    for (const g of rows) {
      const mark = q('.mark', g)?.textContent ?? '', cls = Object.keys(wantMark).find((c) => g.classList.contains(c));
      need(cls && mark === wantMark[cls], \`guarantee \${g.dataset.inv} has mark "\${mark}" for class \${cls}\`);
      need(cls !== 'part' || /to \\d+ steps?/.test(g.textContent), \`bounded guarantee \${g.dataset.inv} does not say how deep it was checked\`);
    }
    const ev = byId('evidence'), title = byId('evTitle');
    if (sel.length === 1 && wide) {
      need(shown(title), 'evidence column is empty while a guarantee is selected');
      if (shown(title)) need(q('.txt', sel[0])?.textContent.includes(title.textContent.trim().slice(0, 24)) || title.textContent, 'evidence heading is blank');
      const st = byId('evStatus');
      need(!st || st.dataset.status === sel[0].dataset.status, \`evidence status \${st?.dataset.status} disagrees with selected guarantee \${sel[0].dataset.status}\`);
    }
    if (!wide) {
      const open = ev.classList.contains('open');
      need(shown(ev) === open, 'evidence sheet visibility disagrees with its open state');
      need(!open || ev.getBoundingClientRect().bottom <= window.innerHeight + 1, 'evidence sheet runs below the viewport');
      const qEl = byId('question');
      need(!qEl || byId('doc').contains(qEl), 'open question left the document on a narrow screen');
    }
    const now = qa('#story .st.now').length;
    need(!byId('story') || now === 1, now + ' current steps in the trace story');
    for (const el of qa('#doc .clauses li, #doc .g .txt')) {
      const clone = el.cloneNode(true);
      clone.querySelectorAll('.steppers, [data-note="unchecked"]').forEach((s) => s.remove());
      const dup = DUP_UNIT.exec(clone.textContent ?? '');
      if (dup) issues.push(\`doubled parameter unit word in rendered clause: "\${dup[0]}"\`);
    }
  }

  let svgClass = null;
  if (page === 'diagram') {
    const svg = q('#stage .graph-scroll svg.graph');
    if (!svg) need(q('#stage')?.textContent.trim(), 'diagram page is empty');
    else {
      svgClass = svg.getAttribute('class');
      const rect = svg.getBoundingClientRect();
      need(rect.width > 0 && rect.height > 0, \`svg.graph has zero bounding box (\${rect.width}x\${rect.height})\`);
      const BAD_ATTR = /(?:^|[^A-Za-z])(?:NaN|Infinity|undefined)(?:$|[^A-Za-z])/;
      for (const el of [svg, ...qa('*', svg)]) {
        for (const attr of el.attributes) {
          if (BAD_ATTR.test(attr.value)) issues.push(\`invalid SVG attr \${el.tagName}.\${attr.name}="\${attr.value.slice(0, 80)}"\`);
        }
        if (issues.length > 10) break;
      }
      if (window.innerWidth >= 1440) {
        const cut = qa('.node text, .ent text', svg).filter((t) => /…|\\.\\.\\.$/.test(t.textContent ?? ''));
        need(!cut.length, cut.length ? \`\${cut.length} truncated SVG node label(s), e.g. "\${cut[0].textContent}"\` : '');
      }
      if (svg.classList.contains('map')) {
        if (window.innerWidth >= 1440) {
          const pills = qa('g.pill', svg).map((p) => ({
            text: (q('text', p)?.textContent ?? '').trim(),
            r: (q('rect', p) ?? p).getBoundingClientRect(),
          })).filter((p) => p.r.width > 0 && p.r.height > 0);
          for (let i = 0; i < pills.length; i++) {
            for (let j = i + 1; j < pills.length; j++) {
              const a = pills[i].r, b = pills[j].r;
              if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1) {
                issues.push('overlapping System map pills: "' + pills[i].text + '" and "' + pills[j].text + '"');
              }
            }
          }
        }
        for (const row of qa('g.ent .ent-row', svg)) {
          const entW = q('text.ent-w', row), wasSpan = q('tspan.was', row), toSpan = q('tspan.to', row);
          const raw = qa('text.ent-v', row).map((t) => t.textContent ?? '').join(' ').trim();
          need(!entW || toSpan, \`orphaned before-value "\${entW?.textContent}" without arrow in System map row\`);
          if (toSpan) {
            const beforeText = (row.classList.contains('tall') ? entW?.textContent : wasSpan?.textContent)?.trim() ?? '';
            const afterPart = (toSpan.parentElement?.textContent?.trim() ?? '').split('→').slice(1).join('→').trim();
            need(beforeText, \`arrow missing before-value in System map row ("\${raw}")\`);
            need(afterPart, \`arrow missing after-value in System map row ("\${raw}")\`);
          } else need(!raw.includes('→'), \`raw arrow outside transition markup in System map row ("\${raw}")\`);
        }
      }
    }
  }

  if (page === 'audit') {
    need(q('#auditTable tbody tr'), 'audit table has no rows');
    need(byId('provenance'), 'audit page has no provenance');
    need(byId('backState')?.dataset.state, 'audit read-back has no state');
    need(byId('scopeNone') || byId('scopeList'), 'audit page does not state what is out of scope');
    for (const cell of qa('#auditTable tbody td:first-child')) {
      const dup = DUP_UNIT.exec(cell.textContent ?? '');
      if (dup) issues.push(\`doubled parameter unit word in audit clause: "\${dup[0]}"\`);
    }
  }

  if (page === 'handoff') {
    need(qa('#fileTabs .tab').length >= 5, 'handoff page has fewer than 5 file tabs');
    need(byId('viewer') || byId('mcpSetup'), 'handoff page has no viewer');
    need(byId('handoffReady') || byId('handoffIssues'), 'handoff page does not state readiness');
  }

  return { ok: !issues.length, issues, page, svgClass, overlayOpen, viewport: { w: window.innerWidth, h: window.innerHeight, docW: doc.scrollWidth } };
})()`;

export const SETTLE_EXPR = `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`;

export const HELPERS_EXPR = `(() => {
  const q = (s) => document.querySelector(s);
  const qa = (s) => [...document.querySelectorAll(s)];
  window.__v = {
    q, qa,
    specs() { return qa('#sideList [data-spec]').map((b) => b.dataset.spec); },
    seen(el) { return Boolean(el && el.getClientRects().length); },
    drawer() { const b = q('#menuBtn'); if (this.seen(b) && b.getAttribute('aria-expanded') !== 'true') b.click(); },
    load(id) { this.drawer(); const b = qa('#sideList [data-spec]').find((x) => x.dataset.spec === id); if (!b) return false; b.click(); return true; },
    fresh() { this.drawer(); q('#newCheck').click(); },
    tone(id) { return q('#sideList [data-spec="' + id + '"] .dot-s')?.dataset.tone ?? null; },
    bar(barId, menuId) { const b = q('#' + barId); if (this.seen(b)) { b.click(); return true; } return b || !barId ? this.menu(menuId) : false; },
    reset() { return this.seen(q('#moreBtn')) && (this.seen(q('#btnReset')) ? (q('#btnReset').click(), true) : this.menu('menuReset')); },
    edit() { return this.bar('btnEdit', 'menuEdit'); },
    go(page) { q('#nav-' + page).click(); },
    menu(id) { if (!q('#moreMenu')) q('#moreBtn').click(); const b = q('#' + id); if (!b || b.disabled) { q('#moreBtn').click(); return false; } b.click(); return true; },
    set(s, v) { const el = q(s); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); },
    tap(s, i = 0) { const el = qa(s)[i]; if (!el) return false; el.scrollIntoView({ block: 'center' }); el.click(); return true; },
    center(el) { el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; },
    keep() { window.__vScrim = q('#overlay > .scrim'); window.__vDialog = q('#overlay [role="dialog"]'); return Boolean(window.__vScrim && window.__vDialog); },
    kept() { return q('#overlay > .scrim') === window.__vScrim && q('#overlay [role="dialog"]') === window.__vDialog; },
    key(el, key) { el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); },
  };
  return true;
})()`;
