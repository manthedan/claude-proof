// Handoff page and the Compare-with-plain-Claude overlay.
import type { IR, Verdict } from '../shared/types.ts';
import { requiredElement, h, btn, lk, fill, plural, toast, omittedFrom, envKey } from './dom.ts';
import { generateHandoff, collectAuditWarnings } from '../shared/codegen.ts';
import { clauseParts, renderClause, formatValue } from '../shared/ir.ts';
import { verdictWord, VERDICT_CLASS, renderClauseSegments } from './words.ts';
import { problemLines } from './problems.ts';
import {
  activeIR, activeResult, S, backSig, isCompareStale, closeOverlay, setHandoffTab, setHandoffView,
  askPlain, selectGuarantee, hasZ3Disagreement, setPage, activeZ3,
} from './state.ts';

let language: 'python' | 'typescript' = 'python';
let handoffCache: { key: string | null; out: ReturnType<typeof generateHandoff> | null; error: string | null } = { key: null, out: null, error: null };
let shown: string | null = null, handoffShown: string | null = null;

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
      onParam: (p, phrase, omitUnit) => (p.type !== 'bool' ? formatValue(p.value, omitUnit ? undefined : p.unit)
        : phrase ? h('b', { class: 'md-switch', title: `${p.label}: ${p.value ? 'yes' : 'no'}` }, p.value ? phrase.yes : phrase.no)
          : h('span', { class: ['md-val', p.value && 'yes'], title: `${p.label}: ${p.value ? 'yes' : 'no'}` }, h('i'), p.value ? 'yes' : 'no')),
    });
    content = [...out, ...mdInline(rest)];
  } else content = mdInline(text);
  return h('li', null, h('span', { class: 'md-ref', text: id }), h('span', { class: 'md-body' }, content));
}

function inAppWords(line: string) {
  if (/^\s*(?:>|\d+\.\s+\*\*\[)/.test(line)) return line;
  return line.split(/(`[^`]*`)/).map((part, i) => (i % 2 ? part
    : part.replace(/\binvariant\(s\)/g, 'guarantee(s)').replace(/\b([Ii])nvariant(s?)\b/g, (_, c: string, pl) => `${c === 'I' ? 'G' : 'g'}uarantee${pl}`))).join('');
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
const Z3_CONFLICT_PROMPT = 'STOP — DO NOT IMPLEMENT AS-IS: an independent Z3 check disagrees with the verdicts recorded in SPEC.md. '
  + 'Resolve the disagreement first, regenerate the locked contract, and only then implement and run pytest test_model.py.';
const MCP_TAB = 'Run & MCP', MCP_ADD = 'claude mcp add claude-proof -- npm run mcp';
const MCP_PATH = '<path-to-claude-proof>', MCP_ADD_ABS = `claude mcp add claude-proof -- node ${MCP_PATH}/scripts/mcp-server.ts`;
const MCP_JSON = JSON.stringify({ mcpServers: { 'claude-proof': { command: 'node', args: ['scripts/mcp-server.ts'] } } }, null, 2);
const MCP_TOOLS = ['get_ir_guide', 'verify_ir', 'gate_spec', 'propose_fix', 'formalize_spec', 'generate_handoff', 'verify_contract_digest', 'diff_specs', 'must_reach', 'open_workbench', 'run_faithfulness_probes'];

export function nextStep(result: { counts?: Partial<Record<Verdict, number>>; depth?: number }, tally: { vacuous?: number; caveats?: number } = {}) {
  const c = result?.counts ?? {};
  if (c.broken || c.error || c.ambiguous) return 'Fix the spec before handing off.';
  if (c.bounded || c.incomplete) return `Checked to ${result.depth} steps only, not proven. Raise the depth or tighten the ranges before handing off.`;
  return tally.vacuous ? 'Change the values or the rules so every guarantee is actually exercised before handing off.'
    : tally.caveats ? 'Review the audit findings before handing off.' : 'Check the spec before handing off.';
}

export function currentHandoff() {
  const omitted = omittedFrom(S.compiled), auditWarnings = collectAuditWarnings(S.provenance);
  const key = JSON.stringify([language, activeIR(), S.base, S.provenance, omitted]);
  if (handoffCache.key !== key) {
    try { handoffCache = { key, out: generateHandoff(activeIR(), { language, omittedSentences: omitted, auditWarnings, provenance: S.provenance, baseline: S.base }), error: null }; }
    catch (e) { handoffCache = { key, out: null, error: e instanceof Error ? e.message : String(e) }; }
  }
  return handoffCache;
}

function handoff() {
  const omitted = omittedFrom(S.compiled);
  const { out, error } = currentHandoff();
  if (!out) return h('div', { class: 'handoff-doc' }, h('h1', { text: 'Hand off' }), h('p', { class: 'callout bad', id: 'handoffIssues', text: error }));
  const r = out.result, mcp = S.handoffTab === MCP_TAB, file = out.files.find((f) => f.name === S.handoffTab) ?? out.files[0];
  const isProse = /\.(md|txt)$/i.test(file.name), open = r.invariants.filter((v) => v.status !== 'proven'), excluded = activeIR().unsupportedClauses.length + omitted.length;
  const tab = (name: string, on: boolean) => btn(name, () => setHandoffTab(name), { class: ['tab', on && 'on'], role: 'tab', 'aria-selected': String(on), data: { file: name } });
  const viewBtn = (mode: string, label: string) => btn(label, () => setHandoffView(mode), { class: ['seg-b', S.handoffView === mode && 'on'], 'aria-pressed': String(S.handoffView === mode), data: { view: mode } });
  const cmdBlock = (label: string, text: string, what: string) => h('div', { class: 'cmd' }, h('pre', { class: 'formal' }, h('code', { text })), lk(label, () => copy(text, what)));
  const z3Conflict = hasZ3Disagreement(), handoffReady = out.hardened && !z3Conflict, z3 = activeZ3();
  const prompt = z3Conflict && out.hardened ? Z3_CONFLICT_PROMPT.replace('pytest test_model.py', language === 'python' ? 'pytest test_model.py' : 'node --test test_model.test.ts') : out.prompt, tally = out.problems, said = problemLines(tally);
  const untested = said.untested ? h('p', { class: 'aside-note', id: 'handoffUntested' }, said.untested, ' ', lk('See Audit', () => { closeOverlay(); setPage('audit'); })) : null;
  const copyPrompt = () => lk('Copy prompt for Claude Code', () => copy(prompt, 'Prompt'), { id: 'copyPrompt', data: { hardened: String(handoffReady) } });
  const ks = (z3?.agrees ? z3.invariants : []).map((v) => v.inductiveK), k = ks.length && ks.every((x) => x !== null) ? Math.max(...ks.map(Number)) : null;
  const z3Note = z3?.agrees ? h('p', { class: 'z3-receipt', id: 'handoffZ3', title: 'An independent Z3 SMT check reached the same verdict on every guarantee for these values' },
    h('span', { class: 'receipt-m', 'aria-hidden': 'true' }, '✓'), k !== null && handoffReady ? `Cross-checked with Z3 · unbounded, k=${k}. ` : 'Cross-checked with Z3. ',
    lk('See Audit', () => { closeOverlay(); setPage('audit'); })) : null;
  return h('div', { class: 'handoff-doc' },
    h('h1', { text: 'Hand off' }),
    handoffReady
      ? h('p', { class: 'lead', id: 'handoffReady' }, `All ${plural(r.counts.proven, 'guarantee')} hold for the current values.`,
        excluded ? ` ${plural(excluded, 'rule')} outside the check ${excluded === 1 ? 'is' : 'are'} listed in SPEC.md as unverified.` : '')
      : h('div', { class: 'callout', id: 'handoffIssues', role: 'note', data: { open: String(out.hardened ? 0 : Math.max(1, tally.total)) } },
        z3Conflict ? h('p', null, h('b', null, 'Independent Z3 check disagrees with the local verdict. '), 'Inspect the Z3 receipts on the Audit page before handing off. ',
          lk('See Audit', () => { closeOverlay(); setPage('audit'); })) : null,
        !out.hardened ? h('p', { id: 'handoffOpen' }, h('b', null, `${said.open || '1 open problem.'} `), nextStep(r, tally), ' The files record each open problem as known, so the tests pin it instead of hiding it.') : null,
        !out.hardened && tally.caveats ? h('p', { id: 'handoffAudit' }, `SPEC.md lists the unresolved audit ${tally.caveats === 1 ? 'finding' : 'findings'} under Open problems, so the spec is not marked hardened. `,
          lk('See Audit', () => { closeOverlay(); setPage('audit'); })) : null,
        !out.hardened ? h('ul', null, open.slice(0, 6).map((v) => h('li', null, h('span', { class: `v-word ${VERDICT_CLASS[v.status.toUpperCase()] ?? ''}`, text: verdictWord(v.status) }), ` ${v.name}`))) : null,
        lk('Back to the spec', () => {
          closeOverlay();
          if (open[0]) selectGuarantee(open[0].id);
        })),
    untested,
    z3Note,
    h('div', { class: 'seg', role: 'group', 'aria-label': 'Handoff language' }, (['python', 'typescript'] as const).map(lang =>
      btn(lang === 'python' ? 'Python' : 'TypeScript', () => {
        language = lang;
        if (S.handoffTab.startsWith('test_model')) setHandoffTab(lang === 'python' ? 'test_model.py' : 'test_model.test.ts');
        else if (S.handoffTab.startsWith('sut_adapter')) setHandoffTab(lang === 'python' ? 'sut_adapter.py' : 'sut_adapter.ts');
        renderOverlay();
      }, { class: ['seg-b', lang === language && 'on'], 'aria-pressed': String(lang === language) }))),

    h('div', { class: 'filebar' },
      h('div', { class: 'tabs', id: 'fileTabs', role: 'tablist', 'aria-label': 'Files' }, out.files.map((f) => tab(f.name, !mcp && f.name === file.name)), tab(MCP_TAB, mcp)),
      h('div', { class: 'file-actions' }, mcp ? copyPrompt() : [
        isProse ? h('span', { class: 'seg', role: 'group', 'aria-label': `How ${file.name} is shown` }, viewBtn('rendered', 'Rendered'), viewBtn('markdown', 'Markdown')) : null,
        lk('Copy', () => copy(file.content, file.name), { id: 'copyFile' }),
        lk('Download', () => download(file.name, file.content), { id: 'downloadFile' }),
        lk(`Download all ${out.files.length}`, () => {
          out.files.forEach((f, i) => setTimeout(() => download(f.name, f.content), i * 250));
          toast(`Downloaded ${plural(out.files.length, 'file')}`);
        }, { id: 'downloadAll' }),
        copyPrompt(),
      ])),
    mcp ? h('div', { class: 'setup', id: 'mcpSetup' },
      h('h2', null, 'Run the exported checks'), h('p', null, 'From the folder that holds the four files:'), cmdBlock('Copy command', language === 'typescript' ? 'node --test test_model.test.ts' : RUN_COMMAND, 'Command'),
      h('p', { class: 'callout', id: 'adapterNote', role: 'note' }, h('b', null, 'Not wired to your code yet. '), h('code', { text: language === 'typescript' ? 'node --test test_model.test.ts' : 'pytest test_model.py' }), ' passes against ',
        h('code', { text: 'ReferenceModel' }), ' out of the box until you wire your real service in ', h('code', { text: out.files[3].name }), '.'),
      h('h2', null, 'Claude Interactive Connector'),
      h('p', null, 'Connect Claude.ai or Claude Desktop to ', h('code', { text: 'https://<your-host>/mcp' }), '.'),
      h('p', null, 'Ask Claude to author the IR and open the workbench using your subscription.'),
      h('h2', null, 'Check from Claude Code'),
      h('p', null, 'Run this from the Claude Proof checkout (the folder that holds its ', h('code', { text: 'package.json' }), ') to register the tool server with Claude Code:'), cmdBlock('Copy command', MCP_ADD, 'Command'),
      h('p', null, 'From any other repository, use this instead, replacing ', h('code', { text: MCP_PATH }), ' with the absolute path of your Claude Proof checkout:'), cmdBlock('Copy command', MCP_ADD_ABS, 'Command'),
      h('p', null, 'The Claude Proof checkout already carries the same server as ', h('code', { text: '.mcp.json' }), ', which Claude Code offers to enable when it starts in that folder:'), cmdBlock('Copy .mcp.json', MCP_JSON, '.mcp.json'),
      h('p', null, 'Claude Code then starts the server itself. It offers ', MCP_TOOLS.map((t, i) => [i ? ', ' : '', h('code', { text: t })]), '.'),
      h('h2', null, 'Prompt for Claude Code'), cmdBlock('Copy prompt', prompt, 'Prompt'))
      : isProse && S.handoffView === 'rendered' ? h('div', { class: 'viewer paper', id: 'viewer' }, renderMarkdown(file.content, S.ir))
        : h('pre', { class: ['viewer code', isProse && 'md'], id: 'viewer', tabindex: '0', 'aria-label': file.name }, h('code', null, tintFile(file))));
}

function compare() {
  const r = activeResult(), c = S.compare, stale = isCompareStale(c, backSig(activeIR()));
  const label = (id: string | null) => activeIR().actions.find((a) => a.id === id)?.label ?? id;
  const plainBody = !S.live.live
    ? h('p', { class: 'aside-note', id: 'compareState', data: { state: 'unavailable' } }, 'Live comparison requires ', envKey(), ' on the server. This column only ever shows a real reply, so it stays empty.')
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
                  v.status === 'ambiguous' ? 'Depends on an open question. ' : v.status === 'error' ? `Could not be evaluated (${v.error?.message ?? 'runtime error'}). ` : '',
                  v.counterexample ? ['Shortest way to break it: ', v.counterexample.steps.slice(1).map((st) => label(st.actionId)).join(' → '), '.'] : '')))),
        activeIR().unsupportedClauses.length ? [h('h3', { text: 'Not judged' }), h('ul', { class: 'cmp-list' }, activeIR().unsupportedClauses.map((u) => h('li', null, h('p', { class: 'quiet', text: u.text }))))] : null)));
}

const focusKey = (node: Element) => `${node.tagName}|${node.getAttribute('aria-label') ?? ''}|${node.tagName === 'TEXTAREA' || node.tagName === 'INPUT' ? '' : node.textContent.trim().slice(0, 80)}`;

export function renderOverlay() {
  const el = requiredElement('overlay'), page = requiredElement('page-handoff');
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
  const next = compare();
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
    el.querySelector<HTMLElement>('[role="dialog"]')?.focus();
  }
  shown = S.overlay;
}
