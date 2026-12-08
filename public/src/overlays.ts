// Handoff page, Compare-with-plain-Claude overlay, and New-spec composer overlay.
import type { IR, Diagnostic, Verdict } from '../shared/types.ts';
import { requiredElement, h, btn, lk, fill, plural, toast, omittedFrom } from './dom.ts';
import { generateHandoff, collectAuditWarnings } from '../shared/codegen.ts';
import { clauseParts, renderClause, formatValue } from '../shared/ir.ts';
import { verdictWord, VERDICT_CLASS, renderClauseSegments } from './words.ts';
import { readSpecFile } from './upload.ts';
import {
  activeIR, activeResult, S, configSig, backSig, isCompareStale, closeOverlay, setHandoffTab, setHandoffView,
  askPlain, formalize, cancelFormalize, loadIRJson, selectGuarantee, hasZ3Disagreement, setPage,
  setComposerMode, setComposerText, setComposerJson, prefillComposer, applyComposerUpload,
} from './state.ts';

let handoffCache: { key: string | null; out: ReturnType<typeof generateHandoff> | null; error: string | null } = { key: null, out: null, error: null };
let shown: string | null = null, handoffShown: string | null = null, ticker: ReturnType<typeof setInterval> | undefined;

async function copy(text: string, what: string) {
  try {
    await navigator.clipboard.writeText(text);
    return toast(`${what} copied`);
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

const shell = (cls: string, label: string, ...kids: unknown[]) => h('div', {
  class: 'scrim', onclick: (e) => { if (e.target === e.currentTarget) closeOverlay(); },
}, h('div', { class: cls, role: 'dialog', 'aria-modal': 'true', 'aria-label': label, tabindex: '-1' }, kids));
const closeBtn = () => btn('×', closeOverlay, { class: 'close', 'aria-label': 'Close', title: 'Close (Esc)' });
const span = (cls: string, text: string) => (cls ? h('span', { class: cls, text }) : text);
const stopTicker = () => {
  clearInterval(ticker);
  ticker = undefined;
};

function scanMatches(text: string, re: RegExp, onMatch: (m: RegExpExecArray) => (string | HTMLElement)[]) {
  const out: (string | HTMLElement)[] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(...onMatch(m));
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const tintInline = (text: string) => scanMatches(text, /(\*\*)([^*\n]+?)(\*\*)|(`[^`\n]+`)|(_\([^)\n]*\)_)/g, (m) =>
  (m[1] ? [span('t-dim', m[1]), span('t-b', m[2]), span('t-dim', m[3])] : [span(m[4] ? 't-c' : 't-em', m[4] ?? m[5])]));

function tintMarkdownLine(line: string) {
  const head = /^(#{1,6})(\s+.*)$/.exec(line), quote = /^(\s*>\s?)(.*)$/.exec(line), item = /^(\s*)((?:\d+\.|[-*+])\s+)(.*)$/.exec(line);
  if (head) return h('span', { class: 'ln' }, span('t-mark', head[1]), span('t-h', head[2]));
  if (/^\s*\|?[\s|:-]*-{3,}[\s|:-]*$/.test(line)) return h('span', { class: 'ln t-dim', text: line });
  if (quote) return h('span', { class: 'ln' }, span('t-mark', quote[1]), h('span', { class: 't-q' }, tintInline(quote[2])));
  if (item) {
    const hang = `${item[1].length + item[2].length}ch`;
    return h('span', { class: 'ln', style: { 'padding-left': hang, 'text-indent': `-${hang}` } }, item[1], span('t-mark', item[2]), tintInline(item[3]));
  }
  return h('span', { class: 'ln' }, tintInline(line));
}

const PY_TOKEN = new RegExp([
  '(#.*$)', '((?:\\b[rbfuRBFU]{1,2})?(?:"""|\'\'\'))', '((?:\\b[rbfuRBFU]{1,2})?(?:"(?:\\\\.|[^"\\\\])*"|\'(?:\\\\.|[^\'\\\\])*\'))',
  '(@[A-Za-z_][\\w.]*)', '\\b(def|class)(\\s+)([A-Za-z_]\\w*)',
  '\\b(and|as|assert|break|class|continue|def|del|elif|else|except|finally|for|from|global|if|import|in|is|lambda|nonlocal|not|or|pass|raise|return|try|while|with|yield|None|True|False)\\b',
  '\\b(\\d+(?:\\.\\d+)?)\\b',
].join('|'), 'g');

function tintPython(content: string) {
  let doc: string | null = null;
  return content.split('\n').map((line) => {
    const out: (string | HTMLElement)[] = [];
    const consumeDoc = (start: number, scanFrom: number, delim: string) => {
      const end = line.indexOf(delim, scanFrom), stop = end < 0 ? line.length : end + 3;
      out.push(span('t-str', line.slice(start, stop)));
      doc = end < 0 ? delim : null;
      return stop;
    };
    for (let pos = 0; pos < line.length;) {
      if (doc) {
        pos = consumeDoc(pos, pos, doc);
        continue;
      }
      PY_TOKEN.lastIndex = pos;
      const m = PY_TOKEN.exec(line);
      if (!m) {
        out.push(line.slice(pos));
        break;
      }
      if (m.index > pos) out.push(line.slice(pos, m.index));
      pos = m.index + m[0].length;
      if (m[2]) pos = consumeDoc(m.index, pos, m[2].slice(-3));
      else if (m[5]) out.push(span('t-kw', m[5]), m[6], span('t-fn', m[7]));
      else out.push(span(m[1] ? 't-com' : m[3] ? 't-str' : m[4] ? 't-dec' : m[8] ? 't-kw' : 't-num', m[0]));
    }
    return h('span', { class: 'ln' }, out);
  });
}

const tintFile = (file: ReturnType<typeof generateHandoff>['files'][number]) => (/\.(md|txt)$/i.test(file.name)
  ? file.content.split('\n').map(tintMarkdownLine) : /\.py$/i.test(file.name) ? tintPython(file.content)
    : file.content.split('\n').map((line) => h('span', { class: 'ln', text: line })));
const mdInline = (text: string): (string | HTMLElement)[] =>
  scanMatches(text, /`([^`\n]+)`|\*\*([^\n]+?)\*\*|(?<![\w])_([^_\n]+)_(?![\w])/g, (m) =>
    [m[1] !== undefined ? h('code', { text: m[1] }) : m[2] !== undefined ? h('strong', null, mdInline(m[2])) : h('em', { text: m[3] })]);
const VERDICT_HEAD = /^(BROKEN|AMBIGUOUS|PROVEN|ERROR|INCOMPLETE|BOUNDED):\s+(.*)$/;
const mdCells = (line: string) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));

function clauseItem(ir: IR | null, id: string, text: string) {
  const clause = ir?.sourceClauses?.find((c) => c.id === id), written = ir && clause ? renderClause(ir, clause.text) : null;
  let content: (string | HTMLElement)[];
  if (ir && clause && written && text.startsWith(written) && clauseParts(ir, clause.text).some((p) => p.t === 'param' && p.param.type === 'bool')) {
    const rest = text.slice(written.length);
    const { out } = renderClauseSegments(ir, clause.text, {
      rest, onText: mdInline,
      onParam: (p, phrase) => (p.type !== 'bool' ? formatValue(p.value, p.unit)
        : phrase ? h('b', { class: 'md-switch', title: `${p.label}: ${p.value ? 'yes' : 'no'}` }, p.value ? phrase.yes : phrase.no)
          : h('span', { class: ['md-val', p.value && 'yes'], title: `${p.label}: ${p.value ? 'yes' : 'no'}` }, h('i'), p.value ? 'yes' : 'no')),
    });
    content = [...out, ...mdInline(rest)];
  } else content = mdInline(text);
  return h('li', null, h('span', { class: 'md-ref', text: id }), h('span', { class: 'md-body' }, content));
}

function inAppWords(line: string) {
  if (/^\s*(?:>|\d+\.\s+\*\*\[)/.test(line)) return line;
  const status = /^\*\*Status:/.test(line.trim());
  return line.split(/(`[^`]*`)/).map((part, i) => {
    if (i % 2) return part;
    const t = part
      .replace(/\b(\d+) invariant\(s\) broken\b/g, (_, n: string) => `${n} ${n === '1' ? 'guarantee' : 'guarantees'} violated`)
      .replace(/\binvariant\(s\)/g, 'guarantee(s)')
      .replace(/\b([Ii])nvariant(s?)\b/g, (_, c: string, pl) => `${c === 'I' ? 'G' : 'g'}uarantee${pl}`);
    return status ? t.replace(/\bbroken\b/g, 'violated') : t;
  }).join('');
}

function renderMarkdown(source: string, ir: IR | null = null, proseMode = false) {
  const root = h(proseMode ? 'div' : 'article', { class: proseMode ? 'prose' : 'md-doc' }), lines = String(source ?? '').split('\n');
  let para: string[] = [], quote: HTMLElement | null = null;
  let lists: { indent: number; ordered: boolean; el: HTMLOListElement | HTMLUListElement; li: HTMLLIElement | null }[] = [];
  const flush = () => {
    if (!para.length) return;
    const cls = !proseMode && /^\*\*Status:/.test(para[0]) ? ['md-status', /NOT HARDENED/.test(para[0]) ? 'bad' : 'ok'] : null;
    root.append(h('p', { class: cls }, mdInline(para.join(' '))));
    para = [];
  };
  const close = () => {
    flush();
    lists = [];
    quote = null;
  };
  const itemRe = proseMode ? /^(\s*)((?:[-*•]|\d+[.)]))\s+(.*)$/ : /^(\s*)(\d+\.|[-*+])\s+(.*)$/;
  for (let i = 0; i < lines.length; i++) {
    const raw = proseMode ? lines[i] : inAppWords(lines[i]), line = raw.trim();
    const head = /^(#{1,6})\s+(.*)$/.exec(line), item = itemRe.exec(raw);
    if (line.startsWith('```')) {
      close();
      const body: string[] = [];
      for (i++; i < lines.length && !lines[i].trim().startsWith('```'); i++) body.push(lines[i]);
      root.append(proseMode ? h('pre', { text: body.join('\n') }) : h('pre', null, h('code', { text: body.join('\n') })));
    } else if (!line) close();
    else if (head) {
      close();
      const verdict = !proseMode ? VERDICT_HEAD.exec(head[2]) : null;
      const tag = proseMode ? 'h4' : (['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const)[head[1].length - 1];
      root.append(h(tag, null, verdict ? [h('span', { class: `v-word ${VERDICT_CLASS[verdict[1]]}` }, verdictWord(verdict[1].toLowerCase())), ' ', mdInline(verdict[2])] : mdInline(head[2])));
    } else if (!proseMode && line.startsWith('|') && /^\s*\|?[\s|:-]*-{3,}[\s|:-]*$/.test(lines[i + 1] ?? '')) {
      close();
      const cols = mdCells(line), body: string[][] = [];
      for (i += 2; i < lines.length && lines[i].trim().startsWith('|'); i++) body.push(mdCells(inAppWords(lines[i])));
      i--;
      const cell = (c: string) => (VERDICT_CLASS[c] ? h('span', { class: `v-word ${VERDICT_CLASS[c]}` }, verdictWord(c.toLowerCase())) : mdInline(c));
      root.append(h('div', { class: 'md-table' }, h('table', null,
        h('thead', null, h('tr', null, cols.map((c) => h('th', { scope: 'col' }, mdInline(c))))),
        h('tbody', null, body.map((row) => h('tr', null, row.map((c) => h('td', null, cell(c)))))))));
    } else if (!proseMode && /^>\s?/.test(line)) {
      flush();
      lists = [];
      if (!quote) root.append((quote = h('blockquote')));
      quote.append(h('p', null, mdInline(line.replace(/^>\s?/, ''))));
    } else if (item) {
      flush();
      quote = null;
      const indent = proseMode ? 0 : item[1].length, ordered = /\d/.test(item[2]);
      while (lists.length && lists.at(-1)!.indent > indent) lists.pop();
      let top = lists.at(-1);
      if (!top || top.indent < indent || top.ordered !== ordered) {
        if (top && top.indent === indent) lists.pop();
        const el = h(ordered ? 'ol' : 'ul', ordered && !proseMode ? { start: String(parseInt(item[2], 10)) } : null);
        (lists.at(-1)?.li ?? root).append(el);
        lists.push((top = { indent, ordered, el, li: null }));
      }
      const rule = !proseMode && ordered ? /^\*\*\[([\w.-]+)\]\*\*\s+(.*)$/.exec(item[3]) : null;
      if (rule) top.el.classList.add('md-clauses');
      top.el.append((top.li = rule ? clauseItem(ir, rule[1], rule[2]) : h('li', null, mdInline(item[3]))));
    } else if (!proseMode && lists.at(-1)?.li && /^\s/.test(raw)) {
      const li = lists.at(-1)!.li!;
      (li.querySelector(':scope > .md-body') ?? li).append(' ', ...mdInline(line));
    } else {
      lists = [];
      quote = null;
      para.push(line);
    }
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
const MCP_TAB = 'Run & MCP';
const MCP_TOOLS = ['verify_ir', 'gate_spec', 'propose_fix', 'formalize_spec', 'generate_handoff', 'verify_contract_digest', 'diff_specs', 'must_reach'];
const joinList = (xs: string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}` : xs[0] ?? '');

export function remaining(counts?: Partial<Record<Verdict, number>>) {
  const left = (['broken', 'error', 'ambiguous', 'incomplete', 'bounded'] as const)
    .filter((k) => counts?.[k]).map((k) => [counts![k]!, k === 'error' ? 'failing' : verdictWord(k)] as const);
  if (!left.length) return 'Not every guarantee is proven';
  const total = left.reduce((n, [c]) => n + c, 0);
  return `${joinList(left.map(([c, w]) => `${c} ${w}`))} ${left.at(-1)![0] === 1 ? 'guarantee' : 'guarantees'} ${total === 1 ? 'remains' : 'remain'}`;
}

export function nextStep(result: { counts?: Partial<Record<Verdict, number>>; depth?: number }) {
  const c = result?.counts ?? {};
  if (c.broken || c.error || c.ambiguous) return 'Fix the spec before handing off.';
  return c.bounded || c.incomplete ? `Checked to ${result.depth} steps only, not proven. Raise the depth or tighten the ranges before handing off.` : 'Check the spec before handing off.';
}

function handoff() {
  const omitted = omittedFrom(S.compiled), auditWarnings = collectAuditWarnings(S.provenance);
  const key = `${S.specId}|${configSig(activeIR())}|${JSON.stringify(omitted)}|${JSON.stringify(auditWarnings)}`;
  if (handoffCache.key !== key) {
    try { handoffCache = { key, out: generateHandoff(activeIR(), { omittedSentences: omitted, auditWarnings }), error: null }; }
    catch (e) { handoffCache = { key, out: null, error: e instanceof Error ? e.message : String(e) }; }
  }
  const { out, error } = handoffCache;
  if (!out) return h('div', { class: 'handoff-doc' }, h('h1', { text: 'Hand off' }), h('p', { class: 'callout bad', id: 'handoffIssues', text: error }));
  const r = out.result, mcp = S.handoffTab === MCP_TAB, file = out.files.find((f) => f.name === S.handoffTab) ?? out.files[0];
  const isProse = /\.(md|txt)$/i.test(file.name), open = r.invariants.filter((v) => v.status !== 'proven'), excluded = activeIR().unsupportedClauses.length + omitted.length;
  const tab = (name: string, on: boolean) => btn(name, () => setHandoffTab(name), { class: ['tab', on && 'on'], role: 'tab', 'aria-selected': String(on), data: { file: name } });
  const viewBtn = (mode: string, label: string) => btn(label, () => setHandoffView(mode), { class: ['seg-b', S.handoffView === mode && 'on'], 'aria-pressed': String(S.handoffView === mode), data: { view: mode } });
  const cmdBlock = (label: string, text: string, what: string) => h('div', { class: 'cmd' }, h('pre', { class: 'formal' }, h('code', { text })), lk(label, () => copy(text, what)));
  const copyPrompt = () => lk('Copy prompt for Claude Code', () => copy(CLAUDE_CODE_PROMPT, 'Prompt'), { id: 'copyPrompt' });
  const z3Conflict = hasZ3Disagreement(), handoffReady = out.hardened && !z3Conflict;
  return h('div', { class: 'handoff-doc' },
    h('h1', { text: 'Hand off' }),
    handoffReady
      ? h('p', { class: 'lead', id: 'handoffReady' }, `All ${plural(r.counts.proven, 'guarantee')} hold for the current values.`,
        excluded ? ` ${plural(excluded, 'rule')} outside the check ${excluded === 1 ? 'is' : 'are'} listed in SPEC.md as unverified.` : '')
      : h('div', { class: 'callout', id: 'handoffIssues', role: 'note' },
        z3Conflict ? h('p', null, h('b', null, 'Independent Z3 check disagrees with the local verdict. '), 'Inspect the Z3 receipts on the Audit page before handing off. ',
          lk('See Audit', () => { closeOverlay(); setPage('audit'); })) : null,
        !out.hardened ? h('p', null, h('b', null, `${remaining(r.counts)}. `), nextStep(r), ' The files record each open problem as known, so the tests pin it instead of hiding it.') : null,
        !out.hardened ? h('ul', null, open.slice(0, 6).map((v) => h('li', null, h('span', { class: `v-word ${VERDICT_CLASS[v.status.toUpperCase()] ?? ''}`, text: verdictWord(v.status) }), ` ${v.name}`))) : null,
        lk('Back to the spec', () => {
          closeOverlay();
          if (open[0]) selectGuarantee(open[0].id);
        })),
    h('div', { class: 'filebar' },
      h('div', { class: 'tabs', id: 'fileTabs', role: 'tablist', 'aria-label': 'Files' }, out.files.map((f) => tab(f.name, !mcp && f.name === file.name)), tab(MCP_TAB, mcp)),
      h('div', { class: 'file-actions' }, mcp ? copyPrompt() : [
        isProse ? h('span', { class: 'seg', role: 'group', 'aria-label': `How ${file.name} is shown` }, viewBtn('rendered', 'Rendered'), viewBtn('markdown', 'Markdown')) : null,
        lk('Copy', () => copy(file.content, file.name), { id: 'copyFile' }),
        lk('Download', () => download(file.name, file.content), { id: 'downloadFile' }),
        lk(`Download all ${out.files.length}`, () => out.files.forEach((f, i) => setTimeout(() => download(f.name, f.content), i * 250)), { id: 'downloadAll' }),
        copyPrompt(),
      ])),
    mcp ? h('div', { class: 'setup', id: 'mcpSetup' },
      h('h2', null, 'Run the exported checks'), h('p', null, 'From the folder that holds the four files:'), cmdBlock('Copy command', RUN_COMMAND, 'Command'),
      h('h2', null, 'Check from Claude Code'), h('p', null, 'Start the tool server from this project, then add it to Claude Code:'), cmdBlock('Copy command', 'npm run mcp', 'Command'),
      h('p', null, 'It offers ', MCP_TOOLS.map((t, i) => [i ? ', ' : '', h('code', { text: t })]), '.'),
      h('h2', null, 'Prompt for Claude Code'), cmdBlock('Copy prompt', CLAUDE_CODE_PROMPT, 'Prompt'))
      : isProse && S.handoffView === 'rendered' ? h('div', { class: 'viewer paper', id: 'viewer' }, renderMarkdown(file.content, S.ir))
        : h('pre', { class: ['viewer code', isProse && 'md'], id: 'viewer', tabindex: '0', 'aria-label': file.name }, h('code', null, tintFile(file))));
}

function compare() {
  const r = activeResult(), c = S.compare, stale = isCompareStale(c, backSig(activeIR()));
  const label = (id: string | null) => activeIR().actions.find((a) => a.id === id)?.label ?? id;
  const plainBody = !S.live.live
    ? h('p', { class: 'aside-note', id: 'compareState', data: { state: 'unavailable' } }, 'Live comparison is unavailable in this mode. This column only ever shows a real reply, so it stays empty.')
    : c.status === 'loading' ? h('p', { class: 'aside-note', id: 'compareState', data: { state: 'loading' } }, 'Asking…')
    : c.status === 'error' ? h('p', { class: 'aside-note bad', id: 'compareState', data: { state: 'error' } }, c.error, ' ', lk('Try again', askPlain))
    : c.status === 'ready' && c.meta && c.text !== null ? [
      stale ? h('p', { class: 'aside-note' }, 'The spec changed since this reply. ', lk('Ask again', askPlain)) : null,
      h('div', { class: 'reply', id: 'compareState', data: { state: 'ready' } }, renderMarkdown(c.text, null, true)),
      h('p', { class: 'quiet' }, c.meta.model, c.meta.truncated ? ' · the reply was cut off at its length limit' : ''),
      h('details', { class: 'alts' }, h('summary', null, 'The exact prompt that was sent'), h('pre', { class: 'formal', text: c.prompt })),
      lk('Ask again', askPlain),
    ] : [
      h('p', { class: 'aside-note', id: 'compareState', data: { state: 'idle' } }, 'Send these rules, as plain English with their current values, to Claude as one review request. It is told nothing about what the check found.'),
      btn('Ask plain Claude', askPlain, { class: 'btn' }),
    ];
  return shell('sheet wide', 'Compare with plain Claude',
    h('header', null, h('h2', { text: 'Compare with plain Claude' }), closeBtn()),
    h('div', { class: 'cols' },
      h('section', { class: 'col' }, h('h3', { text: 'Plain Claude' }), h('p', { class: 'quiet' }, 'One careful read. Whatever it answers is shown as is, including when it finds the same problem.'), plainBody),
      h('section', { class: 'col' }, h('h3', { text: 'Checked' }),
        h('p', { class: 'quiet' }, r.exhaustive ? 'Every state these rules can reach was tried.' : `Every state within ${plural(r.depth, 'step')} was tried.`),
        h('ul', { class: 'cmp-list' }, r.invariants.map((v) => h('li', null,
          h('p', null, h('span', { class: `v-word ${VERDICT_CLASS[v.status.toUpperCase()] ?? ''}`, text: verdictWord(v.status) }), ' ', h('b', { text: v.name })),
          v.status === 'proven' ? null
            : v.status === 'incomplete' && !v.counterexample ? h('p', { class: 'quiet', text: 'The search was cut short, so this is not settled.' })
              : v.status === 'bounded' && !v.brokenIn ? h('p', { class: 'quiet', text: `Nothing breaks it within ${plural(r.depth, 'step')}. Deeper states were not tried.` })
                : h('p', { class: 'quiet' },
                  v.status === 'ambiguous' ? 'Depends on an unanswered question. ' : v.status === 'error' ? `Could not be evaluated (${v.error?.message ?? 'runtime error'}). ` : '',
                  v.counterexample ? ['Shortest way to break it: ', v.counterexample.steps.slice(1).map((st) => label(st.actionId)).join(' → '), '.'] : '')))),
        activeIR().unsupportedClauses.length ? [h('h3', { text: 'Not judged' }), h('ul', { class: 'cmp-list' }, activeIR().unsupportedClauses.map((u) => h('li', null, h('p', { class: 'quiet', text: u.text }))))] : null)));
}

const EXAMPLES = [
  [
    'Escrow refund and chargeback',
    'A buyer deposits $80 in escrow. Support may refund the deposit until delivery is confirmed. The '
      + 'bank can reverse a disputed payment even after a refund was approved. The buyer must never '
      + 'receive more than the original deposit.',
  ],
  [
    'Agent tool approval',
    'An agent must get operator approval before calling a tool that changes a customer record. '
      + 'Approval names the tool and the customer. A timed-out tool call can be retried, and the '
      + 'operator can revoke approval at any time. Every change must have a current approval for that '
      + 'customer.',
  ],
  [
    'Order cancellation and fill',
    'A trader offers three lots for sale. The exchange may fill part of an order while a '
      + 'cancellation is pending. A canceled order releases its unsold lots. The exchange can resend a '
      + 'fill notice. A lot must never be both sold and released.',
  ],
] as const;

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
  faithfulness_probe: () => 'Checking unstated assumptions',
  faithfulness_audit: () => 'Auditing translation',
  round_trip: () => 'Verifying read-back',
  spec_teeth: () => 'Stress-testing guarantees',
};
const phaseText = (phase: string, pass: number, active: boolean) =>
  `${(PHASE_LABEL[phase] ?? (() => 'Checking rules'))(pass)}${active ? '…' : ''}`;

function composer() {
  const c = S.composer, live = Boolean(S.live.live), max = S.live.limits?.specChars ?? 6000, advanced = c.mode === 'json';
  const count = h('span', { class: 'quiet count' }), elapsed = h('span', { id: 'elapsed', text: '0s' });
  const go = btn('Check these rules', () => formalize(S.composer.text), { class: 'btn solid', id: 'formalizeBtn' });
  const refresh = () => {
    const n = S.composer.text.trim().length;
    count.textContent = `${n.toLocaleString('en-US')} / ${max.toLocaleString('en-US')}`;
    count.classList.toggle('bad', n > max);
    go.disabled = !live || n < 20 || n > max || S.composer.busy;
  };
  refresh();
  const upload = h('input', {
    type: 'file', id: 'specFile', hidden: true, accept: '.md,.txt,text/markdown,text/plain',
    onchange: async () => {
      const file = upload.files?.[0];
      if (!file) return;
      try { applyComposerUpload({ text: await readSpecFile(file, max) }); }
      catch (err) { applyComposerUpload({ error: err instanceof Error ? err.message : String(err) }); }
    },
  });
  const summary = !advanced ? formalizeGapSummary(c.diagnostics) : null;
  const failure = c.error ? h('div', { class: 'failure', id: 'composerError' },
    h('p', { class: 'aside-note bad', text: c.error }),
    summary ? h('p', { class: 'fine gap-summary' }, h('b', null, 'Gap summary: '), summary.text) : null,
    c.diagnostics?.length ? h('ul', { class: 'diags' }, c.diagnostics.slice(0, 10).map((d: Diagnostic & { blocking?: boolean }) =>
      h('li', { class: d.blocking ? 'blocking' : null }, h('code', { text: d.code }), ` ${d.path ? `${d.path}: ` : ''}${d.message}`))) : null) : null;
  stopTicker();
  if (c.busy) {
    const tick = () => { elapsed.textContent = `${Math.round((Date.now() - c.startedAt) / 1000)}s`; };
    tick();
    ticker = setInterval(tick, 1000);
  }
  return shell('sheet', 'New spec',
    h('header', null, h('h2', { text: 'New spec' }), closeBtn()),
    h('p', { class: 'quiet' }, 'Write the rules the way you would in a ticket or a policy: what can happen, and what must never happen.'),
    h('textarea', {
      class: 'spec-input', id: 'specInput', rows: '10', spellcheck: 'true', disabled: c.busy, 'aria-label': 'Your rules', value: c.text,
      placeholder: 'A member may borrow up to 3 books at a time.\nA member with an overdue book cannot borrow anything until it is returned.\nThe number of books a member holds must never exceed the limit.',
      oninput: (e) => {
        setComposerText(e.currentTarget.value);
        refresh();
      },
    }),
    h('p', { class: 'starters' }, 'Start from ',
      EXAMPLES.map(([label, text], i) => [i ? ', ' : '', lk(label, () => prefillComposer({ mode: 'english', text }), { class: 'lk starter', disabled: c.busy })]),
      ', or ', upload, lk('upload a .md or .txt file', () => upload.click(), { id: 'uploadBtn', disabled: c.busy }), '.', count),
    !live ? h('p', { class: 'aside-note', id: 'composerOffline' }, 'Live drafting is unavailable in this mode. A model file can still be loaded under Advanced.') : null,
    c.busy ? h('div', { class: 'aside-note', id: 'composerBusy' },
      h('p', null, c.phase === 'saving' ? 'Saving spec… ' : c.phases.length ? 'Working through your rules. ' : 'Drafting and checking. This usually takes one to three minutes. ', elapsed, ' ', lk('Cancel', cancelFormalize)),
      c.phases.length ? h('ol', { class: 'composer-phases', id: 'composerPhases', 'aria-live': 'polite' },
        c.phases.map((p, i) => {
          const active = c.phase === 'formalizing' && i === c.phases.length - 1;
          return h('li', { class: active ? 'active' : 'done', 'aria-current': active ? 'step' : null, data: { phase: p.phase } },
            h('span', { class: 'ph-mark', 'aria-hidden': 'true', text: active ? '·' : '✓' }),
            ' ', phaseText(p.phase, p.pass, active), p.detail ? h('span', { class: 'quiet', text: ` (${p.detail})` }) : null);
        })) : null) : null,
    advanced ? null : failure,
    advanced ? null : h('div', { class: 'sheet-foot' }, lk('Cancel', closeOverlay), go),
    h('details', {
      class: 'advanced', id: 'advanced', open: advanced,
      ontoggle: (e) => {
        const w = e.currentTarget.open ? 'json' : 'english';
        if (w !== S.composer.mode) setComposerMode(w);
      },
    },
    h('summary', null, 'Advanced'),
    h('p', { class: 'quiet' }, 'Load a hand-written model as JSON. It goes through the same validation as any drafted model.'),
    h('textarea', {
      class: 'spec-input code-input', id: 'jsonInput', rows: '9', spellcheck: 'false', 'aria-label': 'Model JSON', value: c.json,
      placeholder: '{ "title": "…", "sourceClauses": [], "vars": [], "params": [], "assumptions": [], "actions": [], "invariants": [] }',
      oninput: (e) => setComposerJson(e.currentTarget.value),
    }),
    advanced ? failure : null,
    h('div', { class: 'sheet-foot' },
      lk('Start from the spec on screen', () => {
        const { suggestedFixes, group, tagline, ...rest } = activeIR();
        prefillComposer({ json: JSON.stringify({ ...rest, id: `${activeIR().id}_copy`, title: `${activeIR().title} (copy)` }, null, 2) });
      }, { id: 'jsonFromSpec' }),
      btn('Validate and load', () => loadIRJson(S.composer.json), { class: 'btn', id: 'loadJson' }))));
}

const focusKey = (node: Element) => `${node.tagName}|${node.getAttribute('aria-label') ?? ''}|${node.tagName === 'TEXTAREA' || node.tagName === 'INPUT' ? '' : node.textContent.trim().slice(0, 80)}`;

export function renderOverlay() {
  const el = requiredElement('overlay'), page = requiredElement('page-handoff');
  if (S.overlay !== 'composer') stopTicker();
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
  const dialog = el.querySelector<HTMLElement>(':scope > .scrim > [role="dialog"]');
  if (shown === S.overlay && dialog) {
    const fresh = next.querySelector<HTMLElement>(':scope > [role="dialog"]')!, scroll = dialog.scrollTop, act = document.activeElement;
    const mark = act && act !== dialog && dialog.contains(act) ? {
      tag: act.tagName, key: focusKey(act), nth: [...dialog.querySelectorAll(act.tagName)].filter((n) => focusKey(n) === focusKey(act)).indexOf(act),
      caret: act instanceof HTMLTextAreaElement ? [act.selectionStart, act.selectionEnd] : null,
    } : null;
    dialog.className = fresh.className;
    dialog.setAttribute('aria-label', fresh.getAttribute('aria-label')!);
    dialog.replaceChildren(...fresh.childNodes);
    dialog.scrollTop = scroll;
    if (!dialog.contains(document.activeElement) || document.activeElement === dialog) {
      const node = mark && [...dialog.querySelectorAll(mark.tag)].filter((n) => focusKey(n) === mark.key)[mark.nth];
      if (node instanceof HTMLElement && !node.hasAttribute('disabled')) {
        node.focus({ preventScroll: true });
        if (node instanceof HTMLTextAreaElement && mark?.caret && node.value.length >= mark.caret[1]) node.setSelectionRange(mark.caret[0], mark.caret[1]);
      } else dialog.focus({ preventScroll: true });
    }
  } else {
    fill(el, next);
    (el.querySelector<HTMLElement>('.spec-input') ?? el.querySelector<HTMLElement>('[role="dialog"]'))?.focus();
  }
  shown = S.overlay;
}
