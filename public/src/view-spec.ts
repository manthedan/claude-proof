// Spec page document: live-value clauses, inline distinguishing question, guarantees, and unchecked rules.
import type { IR, CheckedModel, InvariantVerdict, ParamDef } from '../shared/types.ts';
import { requiredElement, h, btn, lk, fill, $, heldId, focusId, plural, omittedFrom, uncheckedList, joinList } from './dom.ts';
import { formatValue, typeEnv, uncheckedParts } from '../shared/ir.ts';
import { check } from '../shared/expr.ts';
import { type polarity, renderClauseSegments, auditSummary, varIds, shown } from './words.ts';
import { liveProblems, problemLines } from './problems.ts';
import {
  activeIR, S, setParam, setAssumption, setPage, selectGuarantee, previewReading,
  addInvariant, removeInvariant, setAdding, editRules, undo, resetSpec, effectiveInvStatus, z3ForInvariant, hasZ3Disagreement,
} from './state.ts';

export function reachabilityNotes(ir: IR, r: CheckedModel) {
  const idle = r.actionStats.filter(a => a.enabled === 0).map(a => `“${ir.actions.find(action => action.id === a.id)?.label ?? a.id}”`);
  const allExplored = r.exhaustive && !r.assumptionsTruncated && !r.rangeClipped && !r.hasEvalErrors;
  const notes = r.warnings.map(w => w.message);
  if (idle.length) {
    const reach = allExplored ? 'can never happen with these values' : 'did not occur within the explored horizon';
    notes.push(`${joinList(idle)} ${reach}, so no verdict exercises ${idle.length === 1 ? 'it' : 'them'}.`);
  }
  if (allExplored && r.transitions === 0) notes.push('Nothing can happen from the start.');
  return notes;
}

const stop = (fn: (e: MouseEvent) => void) => (e: MouseEvent) => {
  e.stopPropagation();
  fn(e);
};
const narrow = () => window.matchMedia('(max-width: 900px)').matches;
const jump = (sel: string) => requiredElement('doc').querySelector(sel)?.scrollIntoView({ block: 'center', behavior: 'smooth' });

let scrub: { name: string; x0: number; v0: number; id: string; moved: boolean } | null = null, scrubSeq = 0;
/** The value whose − / + popover stays put away after a drag or Escape, until it is clicked, keyed, or loses focus. */
let hush: string | null = null;
const unhush = (el: Element) => {
  hush = null;
  el.classList.remove('hush');
};

function startScrub(p: Extract<ParamDef, { type: 'int' }>, e: PointerEvent) {
  if (e.button !== 0 || (e.target instanceof Element && e.target.closest('button'))) return;
  const drag = { name: p.name, x0: e.clientX, v0: p.value, id: `scrub-${++scrubSeq}`, moved: false };
  scrub = drag;
  const move = (ev: PointerEvent) => {
    const cur = activeIR().params.find((x) => x.name === drag.name);
    if (cur?.type !== 'int') return;
    const k = Math.max(-Math.floor((drag.v0 - cur.min) / cur.step), Math.min(Math.floor((cur.max - drag.v0) / cur.step), Math.round((ev.clientX - drag.x0) / 9)));
    const value = drag.v0 + k * cur.step;
    if (value === cur.value) return;
    drag.moved = true;
    document.documentElement.classList.add('scrubbing');
    setParam(cur.name, value, { merge: drag.id });
  };
  const end = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', end);
    window.removeEventListener('pointercancel', end);
    document.documentElement.classList.remove('scrubbing');
    const done = scrub;
    scrub = null;
    if (done?.moved) {
      hush = done.name;
      renderSpec();
      requiredElement('doc').querySelector<HTMLElement>(`[data-param="${CSS.escape(done.name)}"]`)?.focus({ preventScroll: true });
    }
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', end);
  window.addEventListener('pointercancel', end);
}

function liveValue(p: ParamDef, phrase: ReturnType<typeof polarity> = null, omitUnit = false) {
  if (p.type === 'bool') {
    return btn(phrase ? (p.value ? phrase.yes : phrase.no) : (p.value ? 'enabled' : 'disabled'), stop(() => setParam(p.name, !p.value)), {
      class: 'live sw', role: 'switch', 'aria-checked': String(p.value), 'aria-label': p.label,
      data: { param: p.name }, title: `${p.label}: click to switch`,
    });
  }
  const bump = (d: number) => stop(() => setParam(p.name, p.value + d * p.step));
  const keys: Record<string, number> = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 };
  return h('span', {
    class: ['live num', scrub?.name === p.name && scrub.moved && 'drag', hush === p.name && 'hush'], tabindex: '0', role: 'spinbutton',
    data: { param: p.name }, 'aria-label': p.label, 'aria-valuenow': String(p.value), 'aria-valuemin': String(p.min),
    'aria-valuemax': String(p.max), 'aria-valuetext': formatValue(p.value, p.unit),
    title: `${p.label}: drag or click to adjust (${formatValue(p.min, p.unit)} to ${formatValue(p.max, p.unit)})`,
    onpointerdown: (e) => {
      unhush(e.currentTarget);
      startScrub(p, e);
    },
    onblur: (e) => { if (e.currentTarget.isConnected) unhush(e.currentTarget); },
    onpointerleave: (e) => { if (document.activeElement !== e.currentTarget) unhush(e.currentTarget); },
    onkeydown: (e) => {
      const el = e.currentTarget;
      if (e.key === 'Escape') {
        el.blur();
        if (el.matches(':hover')) {
          hush = p.name;
          el.classList.add('hush');
        }
      }
      if (!keys[e.key] || e.metaKey || e.ctrlKey || e.altKey) return;
      e.preventDefault();
      e.stopPropagation();
      hush = null;
      setParam(p.name, p.value + keys[e.key] * p.step);
    },
  },
  h('span', { class: 'live-v', text: formatValue(p.value, omitUnit ? undefined : p.unit) }),
  h('span', { class: 'steppers' },
    btn('−', bump(-1), { class: 'step dec', tabindex: '-1', 'aria-label': `Decrease ${p.label}`, disabled: p.value - p.step < p.min }),
    btn('+', bump(1), { class: 'step inc', tabindex: '-1', 'aria-label': `Increase ${p.label}`, disabled: p.value + p.step > p.max })));
}

function clauseText(ir: IR, text: string) {
  const { out, placed } = renderClauseSegments<string | HTMLElement>(ir, text, {
    onText: (s) => [s],
    onParam: (p, phrase, omitUnit) => liveValue(p, phrase, omitUnit),
  });
  for (let i = 0; i < out.length - 1; i++) {
    const next = out[i + 1], stopAfter = typeof out[i] !== 'string' && typeof next === 'string' ? /^[.,;:!?)]+/.exec(next) : null;
    if (!stopAfter) continue;
    out[i] = h('span', { class: 'glue' }, out[i], stopAfter[0]);
    out[i + 1] = (next as string).slice(stopAfter[0].length);
  }
  return { body: out.filter((part) => part !== ''), placed };
}

const looseValues = (params: ParamDef[]) => (params.length ? h('p', { class: 'loose' }, params.map((p, i) => [i ? ' · ' : '', `${p.type === 'bool' ? p.label.replace(/\s+(?:enabled|disabled)$/i, '') : p.label} `, liveValue(p)])) : null);

function noteRow(n: typeof S.notes[number]) {
  if (n.kind === 'clarified') {
    return h('p', { class: 'note', data: { note: 'clarified' } }, h('b', null, 'Clarified: '), n.text, ' ',
      n.assumptionId ? lk('Undo', () => setAssumption(n.assumptionId!, 'unknown'), { data: { undo: n.assumptionId } }) : null);
  }
  const diff = [h('del', { text: n.from }), ' ', h('ins', { text: n.to })];
  return h('p', { class: 'note' }, h('b', null, 'Amended: '), n.param ? `${n.text} ` : [n.text, ' '], n.param ? diff : h('code', null, diff));
}

type Question = NonNullable<typeof S.question>;

function outcomes(q: Question) {
  const k = q.trace.violatedAt ?? q.trace.steps.length - 1;
  const at = (trace: Pick<Question['trace'], 'steps'>) => {
    const i = Math.min(k, trace.steps.length - 1);
    return { now: trace.steps[i].state, before: i > 0 ? trace.steps[i - 1].state : null, changed: trace.steps[i].changed ?? [] };
  };
  const bad = at(q.trace), safe = at(q.altTrace), ids = varIds('expr' in q.invariant ? String(q.invariant.expr) : '');
  const read = activeIR().vars.filter((v) => ids.has(v.name));
  const pool = read.length ? read : activeIR().vars.filter((v) => (q.divergence?.vars ?? bad.changed).includes(v.name));
  const v = pool.find((x) => bad.now[x.name] !== safe.now[x.name]) ?? pool.find((x) => bad.changed.includes(x.name)) ?? pool[0];
  if (!v) return null;
  const same = bad.now[v.name] === safe.now[v.name];
  const say = (side: typeof bad) => (!same || !side.before ? `${v.label}: ${shown(side.now[v.name], v.unit)}`
    : side.before[v.name] === side.now[v.name] ? `${v.label} stays ${shown(side.now[v.name], v.unit)}`
      : `${v.label}: ${shown(side.before[v.name], v.unit)} → ${shown(side.now[v.name], v.unit)}`);
  return { violated: say(bad), holds: say(safe) };
}

function questionBlock(q: Question) {
  const out = outcomes(q), hover = (value: string) => () => { if (!narrow()) previewReading(value); };
  return h('div', { class: 'q', id: 'question', data: { assumption: q.assumptionId } },
    h('p', { class: 'q-lead' }, h('b', null, 'These rules don’t say: '), q.headline),
    h('div', { class: 'q-rows', role: 'group', 'aria-label': 'Readings' }, q.answers.map((a) => {
      const breaks = a.verdict !== 'holds';
      return btn([
        h('span', { class: 'reading-t' }, a.label, h('span', { class: 'pv', text: 'Preview' })),
        h('span', { class: 'reading-o' }, h('span', { class: 'reading-v' }, breaks ? '✕ breaks' : 'holds'),
          ` “${q.invariant.name}”`, out ? ` · ${breaks ? out.violated : out.holds}` : null),
      ], () => (narrow() ? previewReading(a.value, { sheet: true }) : setAssumption(q.assumptionId, a.value, 'question')), {
        class: ['reading', breaks ? 'breaks' : 'holds'], data: { value: a.value }, onmouseenter: hover(a.value), onfocus: hover(a.value),
      });
    })),
    h('p', { class: 'q-hint' },
      h('span', { class: 'wide-only' }, 'Point at a reading to see it play out. Click to settle it.'),
      h('span', { class: 'narrow-only' }, 'Tap a reading to see it play out.')));
}

const MARK: Record<string, { glyph: string; cls: string; say: string }> = {
  disagreement: { glyph: '!', cls: 'bad', say: 'Independent Z3 check disagrees' },
  broken: { glyph: '✕', cls: 'bad', say: 'Can be broken' }, error: { glyph: '✕', cls: 'bad', say: 'Could not be evaluated' },
  ambiguous: { glyph: '?', cls: 'warn', say: 'Depends on an open question' }, incomplete: { glyph: '?', cls: 'warn', say: 'Not checked to the end' },
  bounded: { glyph: '✓', cls: 'part', say: 'Checked to a limited depth' }, proven: { glyph: '✓', cls: 'ok', say: 'Holds' },
};

const draft = { spec: null as string | null, name: '', kind: 'state' as InvariantVerdict['kind'], expr: '' };
function builder(ir: IR) {
  if (draft.spec !== S.specId) Object.assign(draft, { spec: S.specId, name: '', kind: 'state', expr: '' });
  const status = h('p', { class: 'form-status' });
  const validate = () => {
    const src = draft.expr.trim();
    if (!src) {
      status.className = 'form-status';
      status.textContent = draft.kind === 'step' ? 'Compare before and after with prev_<name> and next_<name>.' : 'Write a condition over the names above that must always be true.';
      return false;
    }
    const res = check(src, typeEnv(ir, { step: draft.kind === 'step' }), 'bool');
    status.className = res.ok ? 'form-status' : 'form-status bad';
    status.textContent = res.ok ? 'This condition reads correctly.' : res.errors[0];
    return res.ok;
  };
  const expr = h('textarea', {
    class: 'code-input', id: 'addExpr', rows: '2', spellcheck: 'false', autocomplete: 'off', placeholder: 'balance >= 0',
    'aria-label': 'Condition', value: draft.expr,
    oninput: (e) => {
      draft.expr = e.currentTarget.value;
      validate();
    },
  });
  const insert = (text: string) => {
    const at = expr.selectionStart ?? expr.value.length;
    expr.value = `${expr.value.slice(0, at)}${text}${expr.value.slice(expr.selectionEnd ?? at)}`;
    draft.expr = expr.value;
    expr.focus();
    expr.setSelectionRange(at + text.length, at + text.length);
    validate();
  };
  const names = [...ir.vars.map((v) => [v.name, v.label]), ...ir.params.map((p) => [p.name, p.label]), ...ir.assumptions.map((a) => [a.id, a.label])];
  const submit = (e: Event) => {
    e.preventDefault();
    if (!validate()) return;
    const out = addInvariant({ name: draft.name.trim(), kind: draft.kind, expr: draft.expr.trim() });
    if (!out.ok) {
      status.className = 'form-status bad';
      status.textContent = out.errors[0];
      return;
    }
    draft.name = '';
    draft.expr = '';
    setAdding(false);
  };
  validate();
  return h('form', { class: 'add', id: 'addForm', novalidate: true, onsubmit: submit },
    h('div', { class: 'add-row' },
      h('input', { type: 'text', id: 'addName', placeholder: 'Name, e.g. Balance never negative', maxlength: '80', 'aria-label': 'Name', value: draft.name, oninput: (e) => { draft.name = e.currentTarget.value; } }),
      h('select', { 'aria-label': 'When it must hold', onchange: (e) => {
        draft.kind = e.currentTarget.value as InvariantVerdict['kind'];
        validate();
      } }, [['state', 'always'], ['step', 'on every step'], ['terminal', 'at rest']].map(([value, label]) => h('option', { value, selected: draft.kind === value }, label)))),
    expr,
    h('p', { class: 'names' }, names.map(([n, t]) => btn(h('code', { text: n }), () => insert(n), { title: t }))),
    status,
    h('div', { class: 'add-row end' }, lk('Cancel', () => setAdding(false)), h('button', { class: 'btn', type: 'submit' }, 'Add guarantee')));
}

function verdictLead(ir: IR) {
  const r = S.result;
  if (!r?.ok) return h('p', { class: 'lead', id: 'verdict' }, 'These rules could not be checked.');
  const invs = r.invariants, total = invs.length;
  const kinds: [string, (n: number) => string][] = [
    ['disagreement', (n) => `${n === 1 ? 'disagrees' : 'disagree'} with the independent Z3 check`],
    ['broken', () => 'can be broken'], ['error', () => 'could not be evaluated'],
    ['ambiguous', (n) => `${n === 1 ? 'depends' : 'depend'} on an open question`],
    ['incomplete', () => 'could not be checked to the end'],
    ['bounded', (n) => `${n === 1 ? 'is' : 'are'} checked only to ${plural(r.depth, 'step')}`],
  ];
  const parts: unknown[] = [];
  for (const [st, say] of kinds) {
    const list = invs.filter((v) => effectiveInvStatus(v) === st);
    if (!list.length) continue;
    const n = list.length, subject = parts.length ? String(n) : n === total && total > 1 ? `All ${total} guarantees` : `${n} of ${plural(total, 'guarantee')}`;
    parts.push(btn(`${subject} ${say(n)}.`, () => {
      selectGuarantee(list[0].id);
      jump(`[data-inv="${CSS.escape(list[0].id)}"]`);
    }, { class: 'lead-lk', data: { jump: st } }), ' ');
  }
  if (hasZ3Disagreement() && !invs.some((v) => effectiveInvStatus(v) === 'disagreement')) {
    parts.push(btn('Independent Z3 check disagrees with the local verdict.', () => setPage('audit'), { class: 'lead-lk', data: { jump: 'disagreement' } }), ' ');
  }
  const idle = r.actionStats.filter((a) => a.enabled === 0).length;
  if (!parts.length) {
    parts.push(total ? h('span', { id: 'allHold' }, total === 1 ? 'The one guarantee holds' : `All ${total} guarantees hold`,
      idle ? h('span', { class: 'lead-q', id: 'idleActions', text: ` · ${plural(idle, 'action')} unreachable at these values` }) : null, '. ') : 'These rules state no guarantee yet. ');
  }
  const outside = ir.unsupportedClauses.length + omittedFrom(S.compiled).length;
  if (outside) parts.push(btn(`${plural(outside, 'rule')} ${outside === 1 ? 'is' : 'are'} outside what was checked.`, () => jump('#notChecked'), { class: 'lead-lk', data: { jump: 'unchecked' } }));
  return h('p', { class: 'lead', id: 'verdict', 'aria-live': 'polite' }, parts);
}

/** What the lead does not already say: the shared open-problem count when the audit or a vacuous proof adds to it, and what was never stress-tested. */
function openProblemsNote() {
  const tally = liveProblems(), p = S.provenance, audit = auditSummary(p?.faithfulnessAudit);
  const lines = tally ? problemLines(tally) : { open: '', untested: '' };
  const unfinished = [!audit.unresolved && audit.warning ? 'The translation review did not finish.' : '', p?.roundTripCheck?.error ? 'The round-trip check did not finish.' : ''];
  const text = [tally && (tally.caveats || tally.vacuous) ? lines.open : '', lines.untested, ...unfinished].filter(Boolean).join(' ');
  return text ? h('p', { class: 'aside-note', id: 'auditNote', data: { open: String(tally?.total ?? 0) } }, `${text} `, lk('See Audit', () => setPage('audit'))) : null;
}

let assumptionsOpen = false, shownSpec: string | null = null, shownCite: string | null = null;

export function renderSpec() {
  const ir = activeIR(), doc = requiredElement('doc');
  if (shownSpec !== S.specId) {
    shownSpec = S.specId;
    assumptionsOpen = false;
    window.scrollTo(0, 0);
  }
  const heldParam = doc.contains(document.activeElement) ? document.activeElement?.closest('[data-param]')?.getAttribute('data-param') : null;
  const held = heldId(doc), r = S.result, q = S.question, invs = r?.ok ? r.invariants : [];
  const sentenceOf = new Map<string, IR['sourceClauses'][number]>(), rules: IR['sourceClauses'] = [], partly = new Map<string, IR['unsupportedClauses']>();
  for (const c of ir.sourceClauses) {
    const out = uncheckedParts(ir, c);
    if (out === 'all') continue;
    if (out.length) partly.set(c.id, out);
    const mine = out.length || ir.actions.some((a) => a.clauseId === c.id) ? [] : invs.filter((v) => v.clauseId === c.id);
    if (mine.length === 1) sentenceOf.set(mine[0].id, c);
    else rules.push(c);
  }
  const askedClause = q ? ir.assumptions.find((a) => a.id === q.assumptionId)?.clauseId : null;
  const attached = Boolean(askedClause && rules.some((c) => c.id === askedClause));
  const inSentence = new Set([...sentenceOf.values()].flatMap((c) => [...clauseText(ir, c.text).placed]));
  const orphanParams = ir.params.filter((p) => !rules.some((c) => c.id === p.clauseId) && !inSentence.has(p.name));
  const orphanNotes = S.notes.filter((n) => !rules.some((c) => c.id === n.clauseId));
  const omitted = omittedFrom(S.compiled), checkNotes = r?.ok ? reachabilityNotes(ir, r) : [];
  const edits = S.undo.length ? h('span', { class: 'edits', id: 'edits' }, `${plural(S.undo.length, 'edit')} · `,
    lk('Undo', undo, { id: 'undoEdit', title: `Undo: ${S.undo.at(-1)!.label}` }), ' · ', lk('Reset', resetSpec, { id: 'resetEdits' })) : null;
  // Whatever changes above a value being adjusted, that value stays where the pointer is.
  const anchor = scrub?.name ?? heldParam, anchorTop = () => (anchor ? doc.querySelector(`[data-param="${CSS.escape(anchor)}"]`)?.getBoundingClientRect().top : undefined);
  const topBefore = anchorTop();
  const shownAssumptions = new Set(S.notes.map((n) => n.assumptionId));
  const restAssumptions = ir.assumptions.filter((a) => a.id !== q?.assumptionId && !shownAssumptions.has(a.id));
  const states: [string, 'yes' | 'unknown' | 'no'][] = [['Yes', 'yes'], ['Unset', 'unknown'], ['No', 'no']];

  fill(doc,
    h('h1', { text: ir.title }), verdictLead(ir),
    !r?.ok ? h('ul', { class: 'problems' }, (r?.errors ?? []).slice(0, 8).map((e) => h('li', { text: `${e.path ? `${e.path}: ` : ''}${e.message}` }))) : null,
    r?.ok ? openProblemsNote() : null,
    S.origin === 'custom' && !S.storage.ok ? h('p', { class: 'aside-note', role: 'note', text: S.storage.message ?? 'This spec is kept in this tab only.' }) : null,
    checkNotes.map((text) => h('p', { class: 'aside-note', text })),
    rules.length ? null : edits && h('p', { class: 'aside-note' }, edits),
    rules.length ? h('section', { 'aria-labelledby': 'h-rules' },
      h('div', { class: 'h-row' }, h('h2', { id: 'h-rules' }, 'How it works', lk('Edit rules', editRules, { class: 'lk h-act', id: 'editRules' })), edits),
      ir.params.some((p) => p.type === 'int') ? h('p', { class: 'live-hint', id: 'liveHint' }, 'Values in ', h('span', { class: 'live-eg', text: 'blue' }), ' are live. ',
        h('span', { class: 'wide-only' }, 'Drag or click one to adjust.'), h('span', { class: 'narrow-only' }, 'Tap − or + to adjust.')) : null,
      h('ol', { class: 'clauses' }, rules.map((c) => {
        const { body, placed } = clauseText(ir, c.text);
        const unplaced = ir.params.filter((p) => p.clauseId === c.id && !placed.has(p.name));
        return h('li', { class: 'clause', data: { clause: c.id } },
          h('span', { class: 'gut', 'aria-hidden': 'true', text: String(ir.sourceClauses.indexOf(c) + 1) }),
          h('div', { class: 'clause-b' }, h('p', { class: 'txt' }, body), looseValues(unplaced),
            partly.get(c.id)?.map((u) => h('p', { class: 'note', data: { note: 'unchecked' } }, `Not checked: “${u.text}”. `, lk('Why', () => jump('#notChecked')))),
            S.notes.filter((note) => note.clauseId === c.id).map(noteRow), attached && askedClause === c.id && q ? questionBlock(q) : null));
      })),
      looseValues(orphanParams)) : looseValues(orphanParams),
    orphanNotes.map(noteRow),
    q && !attached ? questionBlock(q) : null,
    restAssumptions.length ? h('details', { class: 'alts', id: 'otherAssumptions', open: assumptionsOpen, ontoggle: (e) => { assumptionsOpen = e.currentTarget.open; } },
      h('summary', null, `Other assumptions (${restAssumptions.length})`),
      h('ul', { class: 'assume' }, restAssumptions.map((a) => h('li', { data: { assumption: a.id } },
        h('p', { class: 'assume-q', text: a.question || a.label }),
        h('p', { class: 'assume-a', role: 'group', 'aria-label': a.label }, states.map(([label, value]) => btn(label, () => setAssumption(a.id, value), {
          class: ['seg-b', a.defaultState === value && 'on'], 'aria-pressed': String(a.defaultState === value),
          data: { value }, title: value === 'yes' ? a.yesLabel : value === 'no' ? a.noLabel : 'Leave this open',
        }))))))) : null,
    r?.ok ? h('section', { 'aria-labelledby': 'h-guarantees' },
      h('h2', { id: 'h-guarantees', text: 'Guarantees' }),
      h('ol', { class: 'guarantees' }, invs.map((v) => {
        const status = effectiveInvStatus(v), z3Inv = status === 'proven' && v.status !== 'proven' ? z3ForInvariant(v.id) : null;
        const m = MARK[status] ?? MARK.incomplete, c = sentenceOf.get(v.id), custom = ir.invariants.find((x) => x.id === v.id)?.custom;
        const z3Tag = z3Inv ? (z3Inv.inductiveK ? ` (unbounded · Z3 k=${z3Inv.inductiveK})` : ' (unbounded · Z3)') : null;
        return h('li', { class: ['g', m.cls, S.focus === v.id && 'sel'], data: { inv: v.id, status, clause: v.clauseId || null } },
          h('span', { class: 'gut mark', role: 'img', 'aria-label': m.say, title: m.say, text: m.glyph }),
          h('div', {
            class: 'g-b', role: 'button', tabindex: '0', 'aria-current': S.focus === v.id ? 'true' : null,
            onclick: () => selectGuarantee(v.id, { sheet: true }),
            onkeydown: (e) => {
              if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) {
                e.preventDefault();
                selectGuarantee(v.id, { sheet: true });
              }
            },
          },
          h('p', { class: 'txt' }, c ? clauseText(ir, c.text).body : v.english || v.name,
            status === 'bounded' ? h('span', { class: 'g-depth', text: ` to ${plural(r.depth, 'step')}` })
              : status === 'disagreement' ? h('span', { class: 'g-depth', text: ' (Z3 disagreement)' })
                : z3Tag ? h('span', { class: 'g-depth', text: z3Tag }) : null),
          custom ? btn('×', stop(() => removeInvariant(v.id)), { class: 'g-x', 'aria-label': `Remove ${v.name}`, title: 'Remove this guarantee' }) : null));
      })),
      S.adding ? builder(ir) : h('p', { class: 'g-add' }, lk('Add a guarantee', () => setAdding(true), { id: 'addGuarantee' }))) : null,
    ir.unsupportedClauses.length || omitted.length ? h('section', { id: 'notChecked', 'aria-labelledby': 'h-unchecked' },
      h('h2', { id: 'h-unchecked', text: 'Not checked' }), uncheckedList(ir, omitted)) : null,
  );
  const topAfter = anchorTop();
  if (topBefore !== undefined && topAfter !== undefined && Math.abs(topAfter - topBefore) >= 1) window.scrollBy(0, topAfter - topBefore);
  if (heldParam) doc.querySelector<HTMLElement>(`[data-param="${CSS.escape(heldParam)}"]`)?.focus({ preventScroll: true });
  else focusId(held);
  if (S.adding && !doc.contains(document.activeElement)) {
    focusId('addName');
    $('addForm')?.scrollIntoView({ block: 'nearest' });
  }
  syncDoc();
}

export function syncDoc() {
  const doc = requiredElement('doc');
  for (const li of doc.querySelectorAll('.g[data-inv]')) {
    const on = li.getAttribute('data-inv') === S.focus, body = li.querySelector('.g-b');
    li.classList.toggle('sel', on);
    if (on) body?.setAttribute('aria-current', 'true');
    else body?.removeAttribute('aria-current');
  }
  // The Preview pill marks a reading only while the evidence beside it shows that question's guarantee; otherwise it would point at a trace nobody is looking at.
  const q = S.question, previewed = q && S.view.source === 'question' && S.focus === q.invariantId ? S.view.world[q.assumptionId] : null;
  for (const b of doc.querySelectorAll('.reading')) b.classList.toggle('on', previewed !== null && previewed !== undefined && (b.getAttribute('data-value') === 'yes') === previewed);
  const st = S.result?.ok && S.run && S.view.source !== 'walk' ? S.run.steps[Math.min(S.view.step, S.run.steps.length - 1)] : null;
  const clause = st?.actionId ? activeIR().actions.find((a) => a.id === st.actionId)?.clauseId : null;
  for (const li of doc.querySelectorAll('.clause[data-clause]')) li.classList.toggle('at-step', li.getAttribute('data-clause') === clause);
  const cited = S.sel ? doc.querySelector(`[data-clause="${CSS.escape(S.sel)}"]`) : null;
  for (const li of doc.querySelectorAll('.cited')) if (li !== cited) li.classList.remove('cited');
  cited?.classList.add('cited');
  if (cited && shownCite !== S.sel) cited.scrollIntoView({ block: 'center' });
  shownCite = cited ? S.sel : null;
}
