// + New check: the full-page composer (paste or drop rules, live drafting progress) and the starter checks beneath it.
import type { Diagnostic } from '../shared/types.ts';
import { requiredElement, h, btn, lk, fill, joinList, toast } from './dom.ts';
import { readSpecFile } from './upload.ts';
import {
  S, allSpecs, loadSpec, specStatus, formalize, cancelFormalize, loadIRJson, backToSpec,
  setComposerMode, setComposerText, setComposerJson, prefillComposer, applyComposerUpload,
} from './state.ts';

const GAP_CATEGORIES: [string, string, Set<string>][] = [
  ['unmodeled', 'unmodeled or missing rules', new Set(['unaccounted_clause', 'dropped_sentence', 'source_incomplete', 'unknown_clause', 'unused_assumption', 'param_value_mismatch', 'unused_param', 'missing_requirement_invariant'])],
  ['expression', 'expression or type errors', new Set(['parse', 'type', 'unknown_identifier', 'enum_literal', 'eval_error'])],
  ['vacuity', 'vacuity or reachability issues', new Set(['dead_model', 'dead_action', 'vacuous_invariant', 'trivial_invariant', 'no_effect', 'range_clipped'])],
  ['bounds', 'state-space or range limits', new Set(['state_limit', 'depth_truncated', 'assumptions_truncated', 'domain', 'limit'])],
  ['structure', 'model structure errors', new Set(['schema', 'empty', 'duplicate', 'identifier', 'invalid_ir'])],
];

export function formalizeGapSummary(diagnostics: (Pick<Diagnostic, 'code'> & Partial<Diagnostic> & { blocking?: boolean })[] | null) {
  if (!Array.isArray(diagnostics) || !diagnostics.length) return null;
  const counts = new Map<string, { id: string; label: string; count: number; blocking: number }>();
  let blocking = 0, warnings = 0;
  for (const d of diagnostics) {
    const [id, label] = GAP_CATEGORIES.find(([, , codes]) => codes.has(d.code)) ?? GAP_CATEGORIES.at(-1)!;
    const entry = counts.get(id) ?? counts.set(id, { id, label, count: 0, blocking: 0 }).get(id)!;
    entry.count++;
    if (d.blocking) {
      entry.blocking++;
      blocking++;
    } else warnings++;
  }
  const categories = [...counts.values()].sort((a, b) => b.blocking - a.blocking || b.count - a.count);
  const blockers = categories.filter((c) => c.blocking > 0).map((c) => `${c.label} (${c.blocking})`);
  const notes = categories.filter((c) => c.blocking === 0).map((c) => `${c.label} (${c.count})`);
  const text = blockers.length ? `Blocked by ${joinList(blockers)}${notes.length ? `; also noted ${joinList(notes)}` : ''}.` : `Could not complete cleanly: ${joinList(notes)}.`;
  return { blocking, warnings, categories, text };
}

const PHASE_LABEL: Record<string, (pass: number) => string> = {
  formalize: () => 'Compiling rules',
  repair: (pass) => (pass > 1 ? `Refining rules (pass ${pass})` : 'Refining rules'),
  abstain: () => 'Checking coverage',
  faithfulness_probe: () => 'Testing unstated assumptions',
  faithfulness_audit: () => 'Auditing translation',
  round_trip: () => 'Verifying read-back',
  spec_teeth: () => 'Stress-testing guarantees',
};
export const phaseText = (phase: string, pass = 0) => (PHASE_LABEL[phase] ?? (() => 'Checking rules'))(pass);

const STARTERS = 3;
let ticker: ReturnType<typeof setInterval> | undefined;
const stopTicker = () => {
  clearInterval(ticker);
  ticker = undefined;
};

async function takeFile(file: File | null | undefined, max: number) {
  if (!file || S.composer.busy) return;
  try { applyComposerUpload({ text: await readSpecFile(file, max) }); }
  catch (err) { applyComposerUpload({ error: err instanceof Error ? err.message : String(err) }); }
}

function progress() {
  const c = S.composer, elapsed = h('span', { class: 'elapsed', id: 'elapsed' });
  const tick = () => {
    if (!S.composer.busy || S.shell !== 'compose' || !elapsed.isConnected) return stopTicker();
    elapsed.textContent = `${Math.round((Date.now() - c.startedAt) / 1000)}s`;
  };
  elapsed.textContent = `${Math.max(0, Math.round((Date.now() - c.startedAt) / 1000))}s`;
  ticker = setInterval(tick, 1000);
  const done = c.phase === 'saving' ? c.phases : c.phases.slice(0, -1), now = c.phase === 'saving' ? null : c.phases.at(-1);
  return h('div', { class: 'composer-run', id: 'composerBusy' },
    done.length ? h('ol', { class: 'composer-phases', id: 'composerPhases' }, done.map((p) =>
      h('li', { class: 'done', data: { phase: p.phase } }, h('span', { class: 'ph-mark', 'aria-hidden': 'true', text: '✓' }), phaseText(p.phase, p.pass)))) : null,
    h('div', { class: 'composer-bar' },
      h('p', { class: 'composer-now', id: 'composerNow', role: 'status', 'aria-live': 'polite', data: { phase: now?.phase ?? c.phase } },
        h('span', { class: 'pulse', 'aria-hidden': 'true' }),
        c.phase === 'saving' ? 'Saving…' : now ? `${phaseText(now.phase, now.pass)}…` : 'Reading your rules…',
        now?.detail ? h('span', { class: 'quiet', text: ` ${now.detail}` }) : null, ' ', elapsed),
      btn('Cancel', cancelFormalize, { class: 'btn', id: 'cancelFormalize' })));
}

function composerBox(max: number) {
  const c = S.composer, live = Boolean(S.live.live);
  const count = h('span', { class: 'count', id: 'specCount' });
  const go = btn('Check rules', () => formalize(S.composer.text), { class: 'btn go', id: 'formalizeBtn' });
  const refresh = () => {
    const n = S.composer.text.trim().length;
    count.textContent = n ? `${n.toLocaleString('en-US')} / ${max.toLocaleString('en-US')}` : '';
    count.classList.toggle('bad', n > max);
    go.disabled = !live || n < 20 || n > max || S.composer.busy;
    go.title = !live ? 'Live rule checking isn’t connected on this server' : n < 20 ? 'Paste a few sentences of rules first' : n > max ? 'These rules are over the length limit' : '';
  };
  refresh();
  const upload = h('input', {
    type: 'file', id: 'specFile', hidden: true, accept: '.md,.txt,text/markdown,text/plain',
    onchange: () => takeFile(upload.files?.[0], max),
  });
  const box = h('div', {
    class: ['composer', c.busy && 'busy'], id: 'composer',
    ondragover: (e) => {
      if (S.composer.busy) return;
      e.preventDefault();
      box.classList.add('drop');
    },
    ondragleave: (e) => { if (!(e.relatedTarget instanceof Node && box.contains(e.relatedTarget))) box.classList.remove('drop'); },
    ondrop: (e) => {
      e.preventDefault();
      box.classList.remove('drop');
      void takeFile(e.dataTransfer?.files?.[0], max);
    },
  },
  h('textarea', {
    class: 'spec-input', id: 'specInput', rows: '7', spellcheck: 'true', disabled: c.busy, 'aria-label': 'Your rules', value: c.text,
    placeholder: 'Paste plain-English rules, a policy, or a product spec…',
    oninput: (e) => {
      setComposerText(e.currentTarget.value);
      refresh();
    },
    onkeydown: (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !go.disabled) {
        e.preventDefault();
        void formalize(S.composer.text);
      }
    },
  }),
  c.busy ? progress() : h('div', { class: 'composer-bar' },
    upload, btn('Upload .md / .txt', () => upload.click(), { class: 'composer-up', id: 'uploadBtn', title: 'Or drop a file onto this box' }),
    count, go));
  return box;
}

function failure(advanced: boolean) {
  const c = S.composer, summary = !advanced ? formalizeGapSummary(c.diagnostics) : null;
  return c.error ? h('div', { class: 'failure', id: 'composerError', role: 'alert' },
    h('p', { class: 'aside-note bad', text: c.error }),
    summary ? h('p', { class: 'fine gap-summary' }, h('b', null, 'Gap summary: '), summary.text) : null,
    c.diagnostics?.length ? h('ul', { class: 'diags' }, c.diagnostics.slice(0, 10).map((d: Diagnostic & { blocking?: boolean }) =>
      h('li', { class: d.blocking ? 'blocking' : null }, h('code', { text: d.code }), ` ${d.path ? `${d.path}: ` : ''}${d.message}`))) : null) : null;
}

function mcpCard() {
  const url = `${window.location.origin}/mcp`;
  function row(label: string, helper: string, value: string) {
    const copy = btn('Copy', async () => {
      try {
        await navigator.clipboard.writeText(value);
        copy.textContent = 'Copied';
        setTimeout(() => { copy.textContent = 'Copy'; }, 1600);
      } catch { toast('Copy is not available in this browser'); }
    }, { class: 'btn', 'aria-label': `Copy ${label}` });
    return h('div', { class: 'mcp-row' }, h('strong', null, label), h('p', { class: 'quiet', text: helper }),
      h('div', { class: 'mcp-command' }, h('code', { text: value, tabindex: '0' }), copy));
  }
  return h('section', { class: 'composer composer-mcp', id: 'mcpCard' },
    h('h2', null, 'Create a check with your own Claude'),
    row('Claude.ai / Desktop', 'Settings → Connectors → Add this server’s /mcp endpoint (no sign-in)', url),
    row('Claude Code CLI', 'Run in your terminal', `claude mcp add --transport http claude-proof ${url}`));
}

function starters() {
  const picks = allSpecs().filter((sp) => sp.origin === 'preset').slice(0, STARTERS);
  return picks.length ? h('ul', { class: 'starter-grid', id: 'starters', 'aria-label': 'Ready checks' }, picks.map((sp) => {
    const st = specStatus(sp);
    return h('li', null, btn([
      h('span', { class: 'starter-t', text: sp.short }),
      h('span', { class: 'starter-d', text: sp.tagline }),
      h('span', { class: 'starter-s', data: { tone: st.tone } }, h('span', { class: 'dot-s', data: { tone: st.tone }, 'aria-hidden': 'true' }), st.label),
    ], () => loadSpec(sp.id), { class: 'starter', data: { spec: sp.id }, disabled: S.composer.busy }));
  })) : null;
}

function advancedPanel(advanced: boolean) {
  return h('details', {
    class: 'advanced', id: 'advanced', open: advanced,
    ontoggle: (e) => {
      const want = e.currentTarget.open ? 'json' : 'english';
      if (want !== S.composer.mode) setComposerMode(want);
    },
  },
  h('summary', null, 'Advanced'),
  h('p', { class: 'quiet' }, 'Load a hand-written model as JSON. It goes through the same validation as any drafted model.'),
  h('textarea', {
    class: 'spec-input code-input', id: 'jsonInput', rows: '9', spellcheck: 'false', 'aria-label': 'Model JSON', value: S.composer.json,
    placeholder: '{ "title": "…", "sourceClauses": [], "vars": [], "params": [], "assumptions": [], "actions": [], "invariants": [] }',
    oninput: (e) => setComposerJson(e.currentTarget.value),
  }),
  advanced ? failure(true) : null,
  h('div', { class: 'sheet-foot' },
    S.ir ? lk('Start from the open check', () => {
      const ir = S.ir;
      if (!ir) return;
      const { suggestedFixes, group, tagline, ...rest } = ir;
      prefillComposer({ json: JSON.stringify({ ...rest, id: `${ir.id}_copy`, title: `${ir.title} (copy)` }, null, 2) });
    }, { id: 'jsonFromSpec' }) : null,
    btn('Validate and load', () => loadIRJson(S.composer.json), { class: 'btn', id: 'loadJson', disabled: S.composer.busy })));
}

export function renderCompose() {
  const el = requiredElement('page-compose'), c = S.composer, advanced = c.mode === 'json', max = S.live.limits?.specChars ?? 6000;
  const act = document.activeElement, heldTag = act instanceof HTMLTextAreaElement && el.contains(act) ? act.id : null;
  const caret = act instanceof HTMLTextAreaElement && heldTag ? [act.selectionStart, act.selectionEnd] as const : null;
  const editing = S.editing ? allSpecs().find((sp) => sp.id === S.editing) : null;
  stopTicker();
  fill(el, h('div', { class: 'compose-doc' },
    editing ? h('p', { class: 'compose-back' }, lk(['← Back to ', h('span', { text: editing.title })], backToSpec, { id: 'backToSpec' })) : null,
    h('h1', { id: 'composeTitle', text: 'Check your rules before you ship.' }),
    h('p', { class: 'compose-sub', text: S.live.live ? 'Paste plain-English rules, a PRD, or a policy — catch loopholes and hidden assumptions before code ships.' : 'Explore real-world checks below, or connect your own Claude via MCP to verify any spec or codebase — no server API key needed.' }),
    S.live.live ? composerBox(max) : mcpCard(),
    advanced ? null : failure(false),
    starters(),
    advancedPanel(advanced)));
  const again = heldTag ? document.getElementById(heldTag) : null;
  if (again instanceof HTMLTextAreaElement && !again.disabled) {
    again.focus({ preventScroll: true });
    if (caret && again.value.length >= caret[1]) again.setSelectionRange(caret[0], caret[1]);
  }
}
