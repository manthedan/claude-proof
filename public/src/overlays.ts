import type { IR, Diagnostic, Verdict } from '../shared/types.ts';
// The Handoff page, and the two overlays: the comparison with plain Claude and the sheet for a new spec.
import { requiredElement, h, fill, plural, toast, prose } from './dom.ts';
import { generateHandoff, collectAuditWarnings } from '../shared/codegen.ts';
import { clauseParts, renderClause, formatValue } from '../shared/ir.ts';
import { verdictWord, polarity } from './words.ts';
import { readSpecFile } from './upload.ts';
import {
  activeIR, activeResult, S, configSig, backSig, isCompareStale, closeOverlay, setHandoffTab, setHandoffView,
  askPlain, formalize, cancelFormalize, loadIRJson, selectGuarantee,
  setComposerMode, setComposerText, setComposerJson, prefillComposer, applyComposerUpload,
} from './state.ts';

let handoffCache: { key: string | null; out: ReturnType<typeof generateHandoff> | null; error: string | null } = { key: null, out: null, error: null };
let shown: string | null = null;
let ticker: ReturnType<typeof setInterval> | undefined;

async function copy(text: string, what: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast(`${what} copied`);
  } catch {
    const ta = h('textarea', { class: 'offscreen', value: text });
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    toast(ok ? `${what} copied` : 'Copy is not available in this browser');
  }
}

function download(name: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type: 'text/plain;charset=utf-8' }));
  const a = h('a', { href: url, download: name, class: 'offscreen' });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

const shell = (cls: string, label: string, ...kids: unknown[]) => h('div', { class: 'scrim', onclick: (e) => { if (e.target === e.currentTarget) closeOverlay(); } },
  h('div', { class: cls, role: 'dialog', 'aria-modal': 'true', 'aria-label': label, tabindex: '-1' }, kids));
const closeBtn = () => h('button', { class: 'close', type: 'button', 'aria-label': 'Close', title: 'Close (Esc)', onclick: closeOverlay }, '×');

// --- handoff ------------------------------------------------------------------------

// Light syntax tinting for the file preview. Every piece of the file becomes a text node inside a
// span; nothing from a spec or a generated file is ever parsed as HTML.
const span = (cls: string, text: string) => (cls ? h('span', { class: cls, text }) : text);

/** Inline Markdown: **bold**, `code` and the _(note)_ that marks a rule outside the model. */
function tintInline(text: string) {
  const out = [];
  let last = 0;
  for (const m of text.matchAll(/(\*\*)([^*\n]+?)(\*\*)|(`[^`\n]+`)|(_\([^)\n]*\)_)/g)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1]) out.push(span('t-dim', m[1]), span('t-b', m[2]), span('t-dim', m[3]));
    else if (m[4]) out.push(span('t-c', m[4]));
    else out.push(span('t-em', m[5]));
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** One Markdown line: headings, list markers (with a hanging indent for wrapped items), quotes, table rules. */
function tintMarkdownLine(line: string) {
  const heading = line.match(/^(#{1,6})(\s+.*)$/);
  if (heading) return h('span', { class: 'ln' }, span('t-mark', heading[1]), span('t-h', heading[2]));
  if (/^\s*\|?[\s|:-]*-{3,}[\s|:-]*$/.test(line)) return h('span', { class: 'ln t-dim', text: line });
  const quote = line.match(/^(\s*>\s?)(.*)$/);
  if (quote) return h('span', { class: 'ln' }, span('t-mark', quote[1]), h('span', { class: 't-q' }, tintInline(quote[2])));
  const item = line.match(/^(\s*)((?:\d+\.|[-*+])\s+)(.*)$/);
  if (item) {
    const hang = `${item[1].length + item[2].length}ch`;
    return h('span', { class: 'ln', style: { 'padding-left': hang, 'text-indent': `-${hang}` } }, item[1], span('t-mark', item[2]), tintInline(item[3]));
  }
  return h('span', { class: 'ln' }, tintInline(line));
}

const PY_TOKEN = new RegExp([
  '(#.*$)',
  '((?:\\b[rbfuRBFU]{1,2})?(?:"""|\'\'\'))',
  '((?:\\b[rbfuRBFU]{1,2})?(?:"(?:\\\\.|[^"\\\\])*"|\'(?:\\\\.|[^\'\\\\])*\'))',
  '(@[A-Za-z_][\\w.]*)',
  '\\b(def|class)(\\s+)([A-Za-z_]\\w*)',
  '\\b(and|as|assert|break|class|continue|def|del|elif|else|except|finally|for|from|global|if|import|in|is|lambda|nonlocal|not|or|pass|raise|return|try|while|with|yield|None|True|False)\\b',
  '\\b(\\d+(?:\\.\\d+)?)\\b',
].join('|'), 'g');

/** Python, line by line: comments, strings (docstrings carry across lines), keywords, numbers, definitions. */
function tintPython(content: string) {
  let doc: string | null = null; // the delimiter of a triple-quoted string still open from an earlier line
  return content.split('\n').map((line) => {
    const out = [];
    let pos = 0;
    while (pos < line.length) {
      if (doc) {
        const end = line.indexOf(doc, pos);
        const stop = end < 0 ? line.length : end + 3;
        out.push(span('t-str', line.slice(pos, stop)));
        if (end >= 0) doc = null;
        pos = stop;
        continue;
      }
      PY_TOKEN.lastIndex = pos;
      const m = PY_TOKEN.exec(line);
      if (!m) { out.push(line.slice(pos)); break; }
      if (m.index > pos) out.push(line.slice(pos, m.index));
      pos = m.index + m[0].length;
      if (m[1]) out.push(span('t-com', m[1]));
      else if (m[2]) {
        const delim = m[2].slice(-3);
        const end = line.indexOf(delim, pos);
        const stop = end < 0 ? line.length : end + 3;
        out.push(span('t-str', line.slice(m.index, stop)));
        if (end < 0) doc = delim;
        pos = stop;
      } else if (m[3]) out.push(span('t-str', m[3]));
      else if (m[4]) out.push(span('t-dec', m[4]));
      else if (m[5]) out.push(span('t-kw', m[5]), m[6], span('t-fn', m[7]));
      else if (m[8]) out.push(span('t-kw', m[8]));
      else out.push(span('t-num', m[9]));
    }
    return h('span', { class: 'ln' }, out);
  });
}

const tintFile = (file: ReturnType<typeof generateHandoff>['files'][number]) => (/\.(md|txt)$/i.test(file.name) ? file.content.split('\n').map(tintMarkdownLine)
  : /\.py$/i.test(file.name) ? tintPython(file.content)
    : file.content.split('\n').map((line) => h('span', { class: 'ln', text: line })));

// --- SPEC.md as a document ----------------------------------------------------------
// A small Markdown reader for the handoff preview. It covers what the generator writes (headings,
// paragraphs, nested lists, quotes, tables, fenced code, bold, code, emphasis) and builds every
// node with createElement and textContent: no string from a spec is ever parsed as HTML.

/** Inline Markdown as DOM nodes: `code`, **bold** (which may hold code), _emphasis_. */
function mdInline(text: string): (string | HTMLElement)[] {
  const out = [];
  let last = 0;
  for (const m of text.matchAll(/`([^`\n]+)`|\*\*([^\n]+?)\*\*|(?<![\w])_([^_\n]+)_(?![\w])/g)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1] !== undefined) out.push(h('code', { text: m[1] }));
    else if (m[2] !== undefined) out.push(h('strong', null, mdInline(m[2])));
    else out.push(h('em', { text: m[3] }));
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const VERDICT_HEAD = /^(BROKEN|AMBIGUOUS|PROVEN|ERROR|INCOMPLETE|BOUNDED):\s+(.*)$/;
const VERDICT_CLASS: Record<string, string> = { BROKEN: 'broken', ERROR: 'broken', AMBIGUOUS: 'ambiguous', INCOMPLETE: 'ambiguous', BOUNDED: 'bounded', PROVEN: 'proven' };
/** A table row's cells: split on the pipes that are not escaped, then unescape the ones that are. */
const mdCells = (line: string) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c: string) => c.trim().replace(/\\\|/g, '|'));

/**
 * A numbered rule, `**[c3]** text`, as its clause: the reference is the list marker (the file's own
 * `3.` would only number it twice), and a switch in the text reads as a switch, not as a stray word.
 */
function clauseItem(ir: IR | null, id: string, text: string) {
  const ref = h('span', { class: 'md-ref', text: id });
  const body = h('span', { class: 'md-body' });
  const clause = ir?.sourceClauses?.find((c) => c.id === id);
  const written = ir && clause ? renderClause(ir, clause.text) : null;
  if (ir && clause && written && text.startsWith(written) && clauseParts(ir, clause.text).some((p) => p.t === 'param' && p.param.type === 'bool')) {
    const parts = clauseParts(ir, clause.text);
    const rest = text.slice(written.length);
    // The text before a switch waits one turn: where the sentence can say the rule itself, its verb
    // carries the switch ("does not cascade"), exactly as the clause reads in the spec pane.
    let held: string | null = null;
    const flush = () => { if (held !== null) body.append(...mdInline(held)); held = null; };
    parts.forEach((part, i) => {
      if (part.t === 'text') { flush(); held = part.v; return; }
      const { param } = part;
      if (param.type !== 'bool') { flush(); body.append(formatValue(param.value, param.unit)); return; }
      const title = `${param.label}: ${param.value ? 'yes' : 'no'}`;
      const next = parts[i + 1];
      const phrase = held !== null ? polarity(held, next?.t === 'text' ? next.v : rest) : null;
      if (!phrase) { flush(); body.append(h('span', { class: ['md-val', param.value && 'yes'], title }, h('i'), param.value ? 'yes' : 'no')); return; }
      held = null;
      body.append(...mdInline(phrase.lead), h('b', { class: 'md-switch', title }, param.value ? phrase.yes : phrase.no), ...mdInline(`${param.value ? phrase.tail : phrase.tailNo}${phrase.stop}`));
    });
    flush();
    body.append(...mdInline(rest));
  } else body.append(...mdInline(text));
  return h('li', null, ref, body);
}

/**
 * SPEC.md is written for a coding agent and says "2 invariant(s) broken". Read as a document in
 * this app it uses the app's one vocabulary: guarantees, violated. Display only: the file is
 * copied and downloaded exactly as written. Code spans, the spec's own clauses and quotations
 * are left alone.
 */
function inAppWords(line: string) {
  if (/^\s*(?:>|\d+\.\s+\*\*\[)/.test(line)) return line;
  const status = /^\*\*Status:/.test(line.trim());
  return line.split(/(`[^`]*`)/).map((part: string, i: number) => {
    if (i % 2) return part;
    let text = part
      .replace(/\b(\d+) invariant\(s\) broken\b/g, (_, n: string) => `${n} ${n === '1' ? 'guarantee' : 'guarantees'} violated`)
      .replace(/\binvariant\(s\)/g, 'guarantee(s)')
      .replace(/\b([Ii])nvariant(s?)\b/g, (_, c: string, pl) => `${c === 'I' ? 'G' : 'g'}uarantee${pl}`);
    if (status) text = text.replace(/\bbroken\b/g, 'violated');
    return text;
  }).join('');
}

function renderMarkdown(source: string, ir: IR | null = null) {
  const root = h('article', { class: 'md-doc' });
  const lines = String(source ?? '').split('\n');
  let para: string[] = [];
  let lists: { indent: number; ordered: boolean; el: HTMLOListElement | HTMLUListElement; li: HTMLLIElement | null }[] = []; // open lists, outermost first: { indent, el, li }
  let quote = null;
  const flush = () => { if (para.length) { const first = para[0]; root.append(h('p', { class: /^\*\*Status:/.test(first) ? ['md-status', /NOT HARDENED/.test(first) ? 'bad' : 'ok'] : null }, mdInline(para.join(' ')))); para = []; } };
  const close = () => { flush(); lists = []; quote = null; };
  for (let i = 0; i < lines.length; i++) {
    const raw = inAppWords(lines[i]);
    const line = raw.trim();
    if (line.startsWith('```')) {
      close();
      const body = [];
      for (i++; i < lines.length && !lines[i].trim().startsWith('```'); i++) body.push(lines[i]);
      root.append(h('pre', null, h('code', { text: body.join('\n') })));
      continue;
    }
    if (!line) { close(); continue; }
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      close();
      const level = heading[1].length;
      const verdict = heading[2].match(VERDICT_HEAD);
      root.append(h((['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const)[level - 1], null, verdict
        ? [h('span', { class: `v-word ${VERDICT_CLASS[verdict[1]]}` }, verdictWord(verdict[1].toLowerCase())), ' ', mdInline(verdict[2])]
        : mdInline(heading[2])));
      continue;
    }
    if (line.startsWith('|') && /^\s*\|?[\s|:-]*-{3,}[\s|:-]*$/.test(lines[i + 1] ?? '')) {
      close();
      const head = mdCells(line);
      const body = [];
      for (i += 2; i < lines.length && lines[i].trim().startsWith('|'); i++) body.push(mdCells(inAppWords(lines[i])));
      i--;
      // A verdict in a cell wears the same badge and the same word as everywhere else in the app.
      const cell = (c: string) => (VERDICT_CLASS[c] ? h('span', { class: `v-word ${VERDICT_CLASS[c]}` }, verdictWord(c.toLowerCase())) : mdInline(c));
      root.append(h('div', { class: 'md-table' }, h('table', null,
        h('thead', null, h('tr', null, head.map((c) => h('th', { scope: 'col' }, mdInline(c))))),
        h('tbody', null, body.map((row) => h('tr', null, row.map((c) => h('td', null, cell(c)))))))));
      continue;
    }
    const quoted = line.match(/^>\s?(.*)$/);
    if (quoted) {
      flush(); lists = [];
      if (!quote) { quote = h('blockquote'); root.append(quote); }
      quote.append(h('p', null, mdInline(quoted[1])));
      continue;
    }
    const item = raw.match(/^(\s*)(\d+\.|[-*+])\s+(.*)$/);
    if (item) {
      flush(); quote = null;
      const indent = item[1].length;
      const ordered = /\d/.test(item[2]);
      while (lists.length && lists[lists.length - 1].indent > indent) lists.pop();
      let top = lists[lists.length - 1];
      if (!top || top.indent < indent || top.ordered !== ordered) {
        if (top && top.indent === indent) lists.pop();
        const parent = lists[lists.length - 1];
        const el = h(ordered ? 'ol' : 'ul', ordered ? { start: String(parseInt(item[2], 10)) } : null);
        (parent?.li ?? root).append(el);
        top = { indent, ordered, el, li: null };
        lists.push(top);
      }
      const rule = ordered ? item[3].match(/^\*\*\[([\w.-]+)\]\*\*\s+(.*)$/) : null;
      if (rule) top.el.classList.add('md-clauses');
      top.li = rule ? clauseItem(ir, rule[1], rule[2]) : h('li', null, mdInline(item[3]));
      top.el.append(top.li);
      continue;
    }
    // A wrapped line belongs to the list item or the paragraph it continues.
    const open = lists[lists.length - 1];
    if (open?.li && /^\s/.test(raw)) { (open.li.querySelector(':scope > .md-body') ?? open.li).append(' ', ...mdInline(line)); continue; }
    lists = []; quote = null;
    para.push(line);
  }
  close();
  return root;
}

const RUN_COMMAND = 'pip install z3-solver hypothesis pytest && python model_z3.py && pytest test_model.py';

const CLAUDE_CODE_PROMPT = [
  'Implement the system described in SPEC.md.',
  'SPEC.md is the source of truth: it was model-checked, and every guarantee in it is listed with its formal condition.',
  'Keep test_model.py untouched (it is 100% locked by # CONTRACT_SHA256). Point SystemUnderTest in sut_adapter.py at your implementation and make `pytest test_model.py` pass.',
  'Keep `python model_z3.py` passing: it re-derives the verdicts independently with Z3 (bounded BMC + sound k-induction).',
  'If a rule in SPEC.md is listed as not formalized, it is not covered by these checks; ask before assuming how it should behave.',
].join('\n');

/** What still stands between a spec and a hardened contract: "2 violated and 1 ambiguous guarantee remain". */
export function remaining(counts?: Partial<Record<Verdict, number>>) {
  const left = (['broken', 'error', 'ambiguous', 'incomplete', 'bounded'] as const).filter((k) => counts?.[k]).map((k) => [counts![k]!, k === 'error' ? 'failing' : verdictWord(k)] as const);
  // Not hardened, yet nothing counted as open: say only what is known.
  if (!left.length) return 'Not every guarantee is proven';
  const total = left.reduce((n, [c]) => n + c, 0);
  const words = left.map(([c, w]) => `${c} ${w}`);
  const list = words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}` : words[0];
  return `${list} ${left[left.length - 1][0] === 1 ? 'guarantee' : 'guarantees'} ${total === 1 ? 'remains' : 'remain'}`;
}

/** What to do about it. A spec that is only short of depth is not a spec with a bug in it. */
export function nextStep(result: { counts?: Partial<Record<Verdict, number>>; depth?: number }) {
  const c = result?.counts ?? {};
  if (c.broken || c.error || c.ambiguous) return 'Fix the spec before handing off.';
  if (c.bounded || c.incomplete) return `Checked to ${result.depth} steps only, not proven. Raise the depth or tighten the ranges before handing off.`;
  return 'Check the spec before handing off.';
}

const MCP_TAB = 'Run & MCP';
const MCP_TOOLS = ['verify_ir', 'gate_spec', 'propose_fix', 'formalize_spec', 'generate_handoff', 'verify_contract_digest', 'diff_specs', 'must_reach'];

/** How to run the exported files, and how to reach the same checks from Claude Code. */
function setup() {
  const block = (label: string, text: string, what: string) => h('div', { class: 'cmd' },
    h('pre', { class: 'formal' }, h('code', { text })),
    h('button', { class: 'lk', type: 'button', onclick: () => copy(text, what) }, label));
  return h('div', { class: 'setup', id: 'mcpSetup' },
    h('h2', null, 'Run the exported checks'),
    h('p', null, 'From the folder that holds the four files:'),
    block('Copy command', RUN_COMMAND, 'Command'),
    h('h2', null, 'Check from Claude Code'),
    h('p', null, 'Start the tool server from this project, then add it to Claude Code:'),
    block('Copy command', 'npm run mcp', 'Command'),
    h('p', null, 'It offers ', MCP_TOOLS.map((t, i) => [i ? ', ' : '', h('code', { text: t })]), '.'),
    h('h2', null, 'Prompt for Claude Code'),
    block('Copy prompt', CLAUDE_CODE_PROMPT, 'Prompt'));
}

/** The Handoff page: what is still open, then the files. */
function handoff() {
  const omittedSentences = Array.isArray(S.compiled?.omitted) ? S.compiled.omitted.filter((t): t is string => typeof t === 'string') : [];
  const auditWarnings = collectAuditWarnings(S.provenance);
  const key = `${S.specId}|${configSig(activeIR())}|${JSON.stringify(omittedSentences)}|${JSON.stringify(auditWarnings)}`;
  if (handoffCache.key !== key) {
    try { handoffCache = { key, out: generateHandoff(activeIR(), { omittedSentences, auditWarnings }), error: null }; } catch (e) { handoffCache = { key, out: null, error: e instanceof Error ? e.message : String(e) }; }
  }
  const { out, error } = handoffCache;
  if (!out) return h('div', { class: 'handoff-doc' }, h('h1', { text: 'Hand off' }), h('p', { class: 'callout bad', id: 'handoffIssues', text: error }));
  const r = out.result;
  const mcp = S.handoffTab === MCP_TAB;
  const file = out.files.find((f) => f.name === S.handoffTab) ?? out.files[0];
  const isProse = /\.(md|txt)$/i.test(file.name);
  const rendered = isProse && S.handoffView === 'rendered';
  const viewBtn = (mode: string, label: string) => h('button', {
    type: 'button', class: ['seg-b', S.handoffView === mode && 'on'], 'aria-pressed': String(S.handoffView === mode), data: { view: mode }, onclick: () => setHandoffView(mode),
  }, label);
  const open = r.invariants.filter((v) => v.status !== 'proven');
  const backToSpec = () => { closeOverlay(); if (open[0]) selectGuarantee(open[0].id); };
  const excluded = activeIR().unsupportedClauses.length + omittedSentences.length;
  const tab = (name: string, on: boolean) => h('button', { class: ['tab', on && 'on'], type: 'button', role: 'tab', 'aria-selected': String(on), data: { file: name }, onclick: () => setHandoffTab(name) }, name);
  return h('div', { class: 'handoff-doc' },
    h('h1', { text: 'Hand off' }),
    out.hardened
      ? h('p', { class: 'lead', id: 'handoffReady' }, `All ${plural(r.counts.proven, 'guarantee')} hold for the current values.`,
        excluded ? ` ${plural(excluded, 'rule')} outside the check ${excluded === 1 ? 'is' : 'are'} listed in SPEC.md as unverified.` : '')
      : h('div', { class: 'callout', id: 'handoffIssues', role: 'note' },
        h('p', null, h('b', null, `${remaining(r.counts)}. `), nextStep(r), ' The files record each open problem as known, so the tests pin it instead of hiding it.'),
        h('ul', null, open.slice(0, 6).map((v) => h('li', null, h('span', { class: `v-word ${VERDICT_CLASS[v.status.toUpperCase()] ?? ''}`, text: verdictWord(v.status) }), ` ${v.name}`))),
        h('button', { class: 'lk', type: 'button', onclick: backToSpec }, 'Back to the spec')),
    h('div', { class: 'filebar' },
      h('div', { class: 'tabs', id: 'fileTabs', role: 'tablist', 'aria-label': 'Files' },
        out.files.map((f) => tab(f.name, !mcp && f.name === file.name)), tab(MCP_TAB, mcp)),
      h('div', { class: 'file-actions' }, mcp ? h('button', { class: 'lk', id: 'copyPrompt', type: 'button', onclick: () => copy(CLAUDE_CODE_PROMPT, 'Prompt') }, 'Copy prompt for Claude Code') : [
        isProse ? h('span', { class: 'seg', role: 'group', 'aria-label': `How ${file.name} is shown` }, viewBtn('rendered', 'Rendered'), viewBtn('markdown', 'Markdown')) : null,
        h('button', { class: 'lk', id: 'copyFile', type: 'button', onclick: () => copy(file.content, file.name) }, 'Copy'),
        h('button', { class: 'lk', id: 'downloadFile', type: 'button', onclick: () => download(file.name, file.content) }, 'Download'),
        h('button', { class: 'lk', id: 'downloadAll', type: 'button', onclick: () => out.files.forEach((f, i: number) => setTimeout(() => download(f.name, f.content), i * 250)) }, `Download all ${out.files.length}`),
        h('button', { class: 'lk', id: 'copyPrompt', type: 'button', onclick: () => copy(CLAUDE_CODE_PROMPT, 'Prompt') }, 'Copy prompt for Claude Code')])),
    mcp ? setup()
      : rendered ? h('div', { class: 'viewer paper', id: 'viewer' }, renderMarkdown(file.content, S.ir))
        : h('pre', { class: ['viewer code', isProse && 'md'], id: 'viewer', tabindex: '0', 'aria-label': file.name }, h('code', null, tintFile(file))));
}

// --- compare ------------------------------------------------------------------------

function proofColumn() {
  const r = activeResult();
  const label = (id: string | null) => activeIR().actions.find((a) => a.id === id)?.label ?? id;
  return h('section', { class: 'col' },
    h('h3', { text: 'Checked' }),
    h('p', { class: 'quiet' }, r.exhaustive ? 'Every state these rules can reach was tried.' : `Every state within ${plural(r.depth, 'step')} was tried.`),
    h('ul', { class: 'cmp-list' }, r.invariants.map((v) => h('li', null,
      h('p', null, h('span', { class: `v-word ${VERDICT_CLASS[v.status.toUpperCase()] ?? ''}`, text: verdictWord(v.status) }), ' ', h('b', { text: v.name })),
      v.status === 'proven' ? null
        : v.status === 'incomplete' && !v.counterexample ? h('p', { class: 'quiet', text: 'The search was cut short, so this is not settled.' })
          : v.status === 'bounded' && !v.brokenIn ? h('p', { class: 'quiet', text: `Nothing breaks it within ${plural(r.depth, 'step')}. Deeper states were not tried.` })
            : h('p', { class: 'quiet' },
              v.status === 'ambiguous' ? 'Depends on an unanswered question. ' : v.status === 'error' ? `Could not be evaluated (${v.error?.message ?? 'runtime error'}). ` : '',
              v.counterexample ? ['Shortest way to break it: ', v.counterexample.steps.slice(1).map((st) => label(st.actionId)).join(' → '), '.'] : '')))),
    activeIR().unsupportedClauses.length ? [
      h('h3', { text: 'Not judged' }),
      h('ul', { class: 'cmp-list' }, activeIR().unsupportedClauses.map((u) => h('li', null, h('p', { class: 'quiet', text: u.text }))))] : null);
}

function plainColumn() {
  const c = S.compare;
  const stale = isCompareStale(c, backSig(activeIR()));
  let body;
  if (!S.live.live) {
    body = h('p', { class: 'aside-note', id: 'compareState', data: { state: 'unavailable' } }, 'Live comparison is unavailable in this mode. This column only ever shows a real reply, so it stays empty.');
  } else if (c.status === 'loading') {
    body = h('p', { class: 'aside-note', id: 'compareState', data: { state: 'loading' } }, 'Asking…');
  } else if (c.status === 'error') {
    body = h('p', { class: 'aside-note bad', id: 'compareState', data: { state: 'error' } }, c.error, ' ', h('button', { class: 'lk', type: 'button', onclick: askPlain }, 'Try again'));
  } else if (c.status === 'ready' && c.meta && c.text !== null) {
    body = [
      stale ? h('p', { class: 'aside-note' }, 'The spec changed since this reply. ', h('button', { class: 'lk', type: 'button', onclick: askPlain }, 'Ask again')) : null,
      h('div', { class: 'reply', id: 'compareState', data: { state: 'ready' } }, prose(c.text)),
      h('p', { class: 'quiet' }, c.meta.model, c.meta.truncated ? ' · the reply was cut off at its length limit' : ''),
      h('details', { class: 'alts' }, h('summary', null, 'The exact prompt that was sent'), h('pre', { class: 'formal', text: c.prompt })),
      h('button', { class: 'lk', type: 'button', onclick: askPlain }, 'Ask again'),
    ];
  } else {
    body = [
      h('p', { class: 'aside-note', id: 'compareState', data: { state: 'idle' } }, 'Send these rules, as plain English with their current values, to Claude as one review request. It is told nothing about what the check found.'),
      h('button', { class: 'btn', type: 'button', onclick: askPlain }, 'Ask plain Claude')];
  }
  return h('section', { class: 'col' },
    h('h3', { text: 'Plain Claude' }),
    h('p', { class: 'quiet' }, 'One careful read. Whatever it answers is shown as is, including when it finds the same problem.'),
    body);
}

function compare() {
  return shell('sheet wide', 'Compare with plain Claude',
    h('header', null, h('h2', { text: 'Compare with plain Claude' }), closeBtn()),
    h('div', { class: 'cols' }, plainColumn(), proofColumn()));
}

// --- new spec -----------------------------------------------------------------------

const EXAMPLES = [
  { label: 'Escrow refund and chargeback', text: 'A buyer deposits $80 in escrow. Support may refund the deposit until delivery is confirmed. The bank can reverse a disputed payment even after a refund was approved. The buyer must never receive more than the original deposit.' },
  { label: 'Agent tool approval', text: 'An agent must get operator approval before calling a tool that changes a customer record. Approval names the tool and the customer. A timed-out tool call can be retried, and the operator can revoke approval at any time. Every change must have a current approval for that customer.' },
  { label: 'Order cancellation and fill', text: 'A trader offers three lots for sale. The exchange may fill part of an order while a cancellation is pending. A canceled order releases its unsold lots. The exchange can resend a fill notice. A lot must never be both sold and released.' },
];

const GAP_CATEGORIES = [
  { id: 'unmodeled', label: 'unmodeled or missing rules', codes: new Set(['unaccounted_clause', 'dropped_sentence', 'source_incomplete', 'unknown_clause', 'unused_assumption', 'param_value_mismatch', 'unused_param', 'missing_requirement_invariant']) },
  { id: 'expression', label: 'expression or type errors', codes: new Set(['parse', 'type', 'unknown_identifier', 'enum_literal', 'eval_error']) },
  { id: 'vacuity', label: 'vacuity or reachability issues', codes: new Set(['dead_model', 'dead_action', 'vacuous_invariant', 'trivial_invariant', 'no_effect', 'range_clipped']) },
  { id: 'bounds', label: 'state-space or range limits', codes: new Set(['state_limit', 'depth_truncated', 'assumptions_truncated', 'domain', 'limit']) },
  { id: 'structure', label: 'model structure errors', codes: new Set(['schema', 'empty', 'duplicate', 'identifier', 'invalid_ir']) },
];

/** Concise plain-English summary of what blocked formalization, grouped by diagnostic category. */
export function formalizeGapSummary(diagnostics: (Pick<Diagnostic, 'code'> & Partial<Diagnostic> & { blocking?: boolean })[] | null) {
  if (!Array.isArray(diagnostics) || !diagnostics.length) return null;
  const counts = new Map<string, { id: string; label: string; count: number; blocking: number }>();
  let blocking = 0;
  let warnings = 0;
  for (const d of diagnostics) {
    const cat = GAP_CATEGORIES.find((c) => c.codes.has(d.code)) ?? GAP_CATEGORIES[GAP_CATEGORIES.length - 1];
    const entry = counts.get(cat.id) ?? { id: cat.id, label: cat.label, count: 0, blocking: 0 };
    entry.count++;
    if (d.blocking) { entry.blocking++; blocking++; } else warnings++;
    counts.set(cat.id, entry);
  }
  const categories = [...counts.values()].sort((a, b) => b.blocking - a.blocking || b.count - a.count);
  const join = (items: string[]) => (items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}` : items[0] ?? '');
  const blockers = categories.filter((c) => c.blocking > 0).map((c) => `${c.label} (${c.blocking})`);
  const notes = categories.filter((c) => c.blocking === 0).map((c) => `${c.label} (${c.count})`);
  const text = blockers.length
    ? `Blocked by ${join(blockers)}${notes.length ? `; also noted ${join(notes)}` : ''}.`
    : `Could not complete cleanly: ${join(notes)}.`;
  return { blocking, warnings, categories, text };
}

const gapSummaryEl = (items: Diagnostic[] | null) => {
  const summary = formalizeGapSummary(items);
  return summary ? h('p', { class: 'fine gap-summary' }, h('b', null, 'Gap summary: '), summary.text) : null;
};

const diagList = (items: (Diagnostic & { blocking?: boolean })[] | null) => (items?.length ? h('ul', { class: 'diags' }, items.slice(0, 10).map((d) => h('li', { class: d.blocking ? 'blocking' : null }, h('code', { text: d.code }), ` ${d.path ? `${d.path}: ` : ''}${d.message}`))) : null);

function composer() {
  const c = S.composer;
  const live = Boolean(S.live.live);
  const max = S.live.limits?.specChars ?? 6000;
  const count = h('span', { class: 'quiet count' });
  const go = h('button', { class: 'btn solid', id: 'formalizeBtn', type: 'button', onclick: () => formalize(S.composer.text) }, 'Check these rules');
  const refresh = () => {
    const n = S.composer.text.trim().length;
    count.textContent = `${n.toLocaleString('en-US')} / ${max.toLocaleString('en-US')}`;
    count.classList.toggle('bad', n > max);
    go.disabled = !live || n < 20 || n > max || S.composer.busy;
  };
  refresh();
  const elapsed = h('span', { id: 'elapsed', text: '0s' });
  const upload = h('input', { type: 'file', id: 'specFile', hidden: true, accept: '.md,.txt,text/markdown,text/plain', onchange: async () => {
    const file = upload.files?.[0];
    if (!file) return;
    // A file that is refused changes nothing but the message: the draft in the box stays as it is.
    let text = null;
    let failure = null;
    try { text = await readSpecFile(file, max); } catch (err) { failure = err instanceof Error ? err.message : String(err); }
    applyComposerUpload({ text, error: failure });
  } });
  const advanced = c.mode === 'json';
  const failure = c.error ? h('div', { class: 'failure', id: 'composerError' }, h('p', { class: 'aside-note bad', text: c.error }), advanced ? null : gapSummaryEl(c.diagnostics), diagList(c.diagnostics)) : null;

  clearInterval(ticker);
  ticker = undefined;
  if (c.busy) {
    const tick = () => { elapsed.textContent = `${Math.round((Date.now() - c.startedAt) / 1000)}s`; };
    tick();
    ticker = setInterval(tick, 1000);
  }
  return shell('sheet', 'New spec',
    h('header', null, h('h2', { text: 'New spec' }), closeBtn()),
    h('p', { class: 'quiet' }, 'Write the rules the way you would in a ticket or a policy: what can happen, and what must never happen.'),
    h('textarea', { class: 'spec-input', id: 'specInput', rows: '10', spellcheck: 'true', disabled: c.busy, placeholder: 'A member may borrow up to 3 books at a time.\nA member with an overdue book cannot borrow anything until it is returned.\nThe number of books a member holds must never exceed the limit.', 'aria-label': 'Your rules', value: c.text, oninput: (e) => { setComposerText(e.currentTarget.value); refresh(); } }),
    h('p', { class: 'starters' }, 'Start from ',
      EXAMPLES.map((ex, i) => [i ? ', ' : '', h('button', { class: 'lk starter', type: 'button', disabled: c.busy, onclick: () => prefillComposer({ mode: 'english', text: ex.text }) }, ex.label)]),
      ', or ', upload, h('button', { class: 'lk', id: 'uploadBtn', type: 'button', disabled: c.busy, onclick: () => upload.click() }, 'upload a .md or .txt file'), '.', count),
    !live ? h('p', { class: 'aside-note', id: 'composerOffline' }, 'Live drafting is unavailable in this mode. A model file can still be loaded under Advanced.') : null,
    c.busy ? h('p', { class: 'aside-note', id: 'composerBusy' }, 'Drafting and checking. This usually takes one to three minutes. ', elapsed, ' ',
      h('button', { class: 'lk', type: 'button', onclick: cancelFormalize }, 'Cancel')) : null,
    advanced ? null : failure,
    advanced ? null : h('div', { class: 'sheet-foot' }, h('button', { class: 'lk', type: 'button', onclick: closeOverlay }, 'Cancel'), go),
    h('details', { class: 'advanced', id: 'advanced', open: advanced, ontoggle: (e) => { const want = e.currentTarget.open ? 'json' : 'english'; if (want !== S.composer.mode) setComposerMode(want); } },
      h('summary', null, 'Advanced'),
      h('p', { class: 'quiet' }, 'Load a hand-written model as JSON. It goes through the same validation as any drafted model.'),
      h('textarea', { class: 'spec-input code-input', id: 'jsonInput', rows: '9', spellcheck: 'false', placeholder: '{ "title": "…", "sourceClauses": [], "vars": [], "params": [], "assumptions": [], "actions": [], "invariants": [] }', 'aria-label': 'Model JSON', value: c.json, oninput: (e) => setComposerJson(e.currentTarget.value) }),
      advanced ? failure : null,
      h('div', { class: 'sheet-foot' },
        h('button', { class: 'lk', id: 'jsonFromSpec', type: 'button', onclick: () => { const { suggestedFixes, group, tagline, ...rest } = activeIR(); prefillComposer({ json: JSON.stringify({ ...rest, id: `${activeIR().id}_copy`, title: `${activeIR().title} (copy)` }, null, 2) }); } }, 'Start from the spec on screen'),
        h('button', { class: 'btn', id: 'loadJson', type: 'button', onclick: () => loadIRJson(S.composer.json) }, 'Validate and load'))));
}

let handoffShown: string | null = null;

/** The Handoff page lives in the page area; the comparison and the new-spec sheet sit over it. */
export function renderOverlay() {
  const el = requiredElement('overlay');
  const page = requiredElement('page-handoff');
  if (S.overlay !== 'composer') {
    clearInterval(ticker);
    ticker = undefined;
  }
  if (S.overlay === 'handoff') {
    const scroll = handoffShown === S.handoffTab ? window.scrollY : null;
    fill(page, handoff());
    if (scroll !== null) window.scrollTo(0, scroll);
    handoffShown = S.handoffTab;
  } else {
    fill(page);
    handoffShown = null;
  }
  if (!S.overlay || S.overlay === 'handoff') {
    el.hidden = true;
    fill(el);
    shown = null;
    return;
  }
  el.hidden = false;
  const next = S.overlay === 'compare' ? compare() : composer();
  const scrim = el.querySelector(':scope > .scrim');
  const dialog = scrim?.querySelector<HTMLElement>(':scope > [role="dialog"]');
  if (shown === S.overlay && dialog) {
    // The backdrop and the dialog stay mounted while their content changes, so nothing flashes.
    const fresh = next.querySelector<HTMLElement>(':scope > [role="dialog"]')!;
    const scroll = dialog.scrollTop;
    const focus = focusMark(dialog);
    dialog.className = fresh.className;
    dialog.setAttribute('aria-label', fresh.getAttribute('aria-label')!);
    dialog.replaceChildren(...fresh.childNodes);
    dialog.scrollTop = scroll;
    refocus(dialog, focus);
  } else {
    fill(el, next);
    (el.querySelector<HTMLElement>('.spec-input') ?? el.querySelector('[role="dialog"]') as HTMLElement)?.focus();
  }
  shown = S.overlay;
}

// Replacing a dialog's content replaces the control that had the focus. It is found again by
// what it is (its tag, label and text), so a tab or chip that was just used keeps the focus.
const focusKey = (node: Element) => `${node.tagName}|${node.getAttribute('aria-label') ?? ''}|${node.tagName === 'TEXTAREA' || node.tagName === 'INPUT' ? '' : node.textContent.trim().slice(0, 80)}`;

function focusMark(dialog: HTMLElement) {
  const node = document.activeElement;
  if (!node || node === dialog || !dialog.contains(node)) return null;
  const key = focusKey(node);
  const nth = [...dialog.querySelectorAll(node.tagName)].filter((n) => focusKey(n) === key).indexOf(node);
  const caret = node instanceof HTMLTextAreaElement ? [node.selectionStart, node.selectionEnd] : null;
  return { tag: node.tagName, key, nth, caret };
}

function refocus(dialog: HTMLElement, mark: ReturnType<typeof focusMark>) {
  if (dialog.contains(document.activeElement) && document.activeElement !== dialog) return;
  const node = mark && [...dialog.querySelectorAll(mark.tag)].filter((n) => focusKey(n) === mark.key)[mark.nth];
  if (node instanceof HTMLElement && !node.hasAttribute('disabled')) {
    node.focus({ preventScroll: true });
    if (node instanceof HTMLTextAreaElement && mark?.caret && node.value.length >= mark.caret[1]) node.setSelectionRange(mark.caret[0], mark.caret[1]);
  } else dialog.focus({ preventScroll: true });
}
