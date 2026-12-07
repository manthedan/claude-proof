import type { IR, InvariantVerdict, ParamDef } from '../shared/types.ts';
// The Spec page's document: the rules as written, with live values in the prose, the one open
// question under the clause it hinges on, the guarantees with their verdict marks, and whatever
// lies outside the check.
import { requiredElement, h, fill, $, plural } from './dom.ts';
import { clauseParts, formatValue, hasTrailingUnit, typeEnv } from '../shared/ir.ts';
import { check } from '../shared/expr.ts';
import { polarity, auditSummary } from './words.ts';
import {
  activeIR, S, setParam, setAssumption, setPage, selectGuarantee, previewReading, addInvariant, removeInvariant, setAdding, editRules, undo, resetSpec,
} from './state.ts';

const stop = (fn: (e: MouseEvent) => void) => (e: MouseEvent) => { e.stopPropagation(); fn(e); };

// One drag of an inline value, kept here because every change re-renders the document.
let scrub: { name: string; x0: number; v0: number; id: string; moved: boolean } | null = null;
let scrubSeq = 0;
const PX_PER_STEP = 9;

function startScrub(p: Extract<ParamDef, { type: 'int' }>, e: PointerEvent) {
  if (e.button !== 0 || (e.target instanceof Element && e.target.closest('button'))) return;
  const drag = { name: p.name, x0: e.clientX, v0: p.value, id: `scrub-${++scrubSeq}`, moved: false };
  scrub = drag;
  const move = (ev: PointerEvent) => {
    const cur = activeIR().params.find((x) => x.name === drag.name);
    if (cur?.type !== 'int') return;
    const span = Math.floor((cur.max - drag.v0) / cur.step);
    const back = Math.floor((drag.v0 - cur.min) / cur.step);
    const k = Math.max(-back, Math.min(span, Math.round((ev.clientX - drag.x0) / PX_PER_STEP)));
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
    if (done?.moved) { renderSpec(); requiredElement('doc').querySelector<HTMLElement>(`[data-param="${CSS.escape(done.name)}"]`)?.focus({ preventScroll: true }); }
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', end);
  window.addEventListener('pointercancel', end);
}

/**
 * A live value in the prose. A number is dragged sideways, nudged with the arrow keys, or stepped
 * with the two small buttons that appear with the pointer or the focus (and always on touch).
 * A yes/no value is a switch: where the sentence can say the rule itself, its verb is the switch.
 */
function liveValue(p: ParamDef, phrase: ReturnType<typeof polarity> = null, omitUnit = false) {
  if (p.type === 'bool') {
    return h('button', {
      class: 'live sw', type: 'button', role: 'switch', 'aria-checked': String(p.value), 'aria-label': p.label, data: { param: p.name },
      title: `${p.label}: click to switch`, onclick: stop(() => setParam(p.name, !p.value)),
    }, phrase ? (p.value ? phrase.yes : phrase.no) : (p.value ? 'enabled' : 'disabled'));
  }
  const bump = (d: number) => stop(() => setParam(p.name, p.value + d * p.step));
  const keys: Record<string, number> = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 };
  return h('span', {
    class: ['live num', scrub?.name === p.name && scrub.moved && 'drag'], tabindex: '0', role: 'spinbutton', data: { param: p.name },
    'aria-label': p.label, 'aria-valuenow': String(p.value), 'aria-valuemin': String(p.min), 'aria-valuemax': String(p.max), 'aria-valuetext': formatValue(p.value, p.unit),
    title: `${p.label}: drag sideways or use the arrow keys (${formatValue(p.min, p.unit)} to ${formatValue(p.max, p.unit)})`,
    onpointerdown: (e) => startScrub(p, e),
    onkeydown: (e) => {
      if (!keys[e.key] || e.metaKey || e.ctrlKey || e.altKey) return;
      e.preventDefault();
      e.stopPropagation();
      setParam(p.name, p.value + keys[e.key] * p.step);
    },
  },
  h('span', { class: 'live-v', text: formatValue(p.value, omitUnit ? undefined : p.unit) }),
  h('span', { class: 'steppers' },
    h('button', { class: 'step dec', type: 'button', tabindex: '-1', 'aria-label': `Decrease ${p.label}`, disabled: p.value - p.step < p.min, onclick: bump(-1) }, '−'),
    h('button', { class: 'step inc', type: 'button', tabindex: '-1', 'aria-label': `Increase ${p.label}`, disabled: p.value + p.step > p.max, onclick: bump(1) }, '+')));
}

/** A clause's own words, with each value it names live in place. Returns the pieces and which values were placed. */
function clauseText(ir: IR, text: string) {
  const placed = new Set<string>();
  const parts = clauseParts(ir, text);
  const out: (string | HTMLElement)[] = [];
  parts.forEach((part, i) => {
    if (part.t === 'text') { out.push(part.v); return; }
    placed.add(part.name);
    const previous = out.at(-1);
    const next = parts[i + 1];
    const before = parts[i - 1]?.t === 'text' && typeof previous === 'string' ? previous : null;
    const phrase = part.param.type === 'bool' && before !== null ? polarity(before, next?.t === 'text' ? next.v : '') : null;
    if (phrase) {
      out[out.length - 1] = phrase.lead;
      out.push(liveValue(part.param, phrase), `${part.param.value ? phrase.tail : phrase.tailNo}${phrase.stop}`);
    } else {
      const omitUnit = part.param.type === 'int' && next?.t === 'text' && hasTrailingUnit(part.param.unit, next.v);
      out.push(liveValue(part.param, null, omitUnit));
    }
  });
  // Punctuation right after a value belongs to it: "$100." never leaves the stop alone on the next line.
  for (let i = 0; i < out.length - 1; i++) {
    const next = out[i + 1];
    if (typeof out[i] === 'string' || typeof next !== 'string') continue;
    const stopAfter = next.match(/^[.,;:!?)]+/);
    if (!stopAfter) continue;
    out[i] = h('span', { class: 'glue' }, out[i], stopAfter[0]);
    out[i + 1] = next.slice(stopAfter[0].length);
  }
  return { body: out.filter((part) => part !== ''), placed };
}

const looseValues = (params: ParamDef[]) => (params.length ? h('p', { class: 'loose' }, params.map((p, i) => [i ? ' · ' : '', `${p.label} `, liveValue(p)])) : null);

function noteRow(n: typeof S.notes[number]) {
  if (n.kind === 'clarified') {
    return h('p', { class: 'note', data: { note: 'clarified' } }, h('b', null, 'Clarified: '), n.text, ' ',
      n.assumptionId ? h('button', { class: 'lk', type: 'button', data: { undo: n.assumptionId }, onclick: () => setAssumption(n.assumptionId!, 'unknown') }, 'Undo') : null);
  }
  if (n.param) return h('p', { class: 'note' }, h('b', null, 'Amended: '), `${n.text} `, h('del', { text: n.from }), ' ', h('ins', { text: n.to }));
  return h('p', { class: 'note' }, h('b', null, 'Amended: '), n.text, ' ', h('code', null, h('del', { text: n.from }), ' ', h('ins', { text: n.to })));
}

// --- the one sharp question ------------------------------------------------------------

type Question = NonNullable<typeof S.question>;

const narrow = () => window.matchMedia('(max-width: 900px)').matches;

/**
 * What each reading leads to, in the spec's own terms: the value the guarantee turns on, as each
 * reading leaves it at the step where they part. Read off the question's two traces, never off a
 * preset. Where both end on the same value, each says how it got there instead.
 */
function outcomes(q: Question) {
  const k = q.trace.violatedAt ?? q.trace.steps.length - 1;
  const at = (trace: Pick<Question['trace'], 'steps'>) => {
    const i = Math.min(k, trace.steps.length - 1);
    return { now: trace.steps[i].state, before: i > 0 ? trace.steps[i - 1].state : null, changed: trace.steps[i].changed ?? [] };
  };
  const bad = at(q.trace);
  const safe = at(q.altTrace);
  const ids = new Set((String('expr' in q.invariant ? q.invariant.expr : undefined).replace(/'[^']*'|"[^"]*"/g, ' ').match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []).map((t) => t.replace(/^(prev|next)_/, '')));
  const read = activeIR().vars.filter((v) => ids.has(v.name));
  const pool = read.length ? read : activeIR().vars.filter((v) => (q.divergence?.vars ?? bad.changed).includes(v.name));
  const v = pool.find((x) => bad.now[x.name] !== safe.now[x.name]) ?? pool.find((x) => bad.changed.includes(x.name)) ?? pool[0];
  if (!v) return null;
  const val = (state: typeof bad.now) => String(formatValue(state[v.name], v.unit)).replace(/_+/g, ' ');
  const same = bad.now[v.name] === safe.now[v.name];
  const say = (side: typeof bad) => (!same || !side.before ? `${v.label}: ${val(side.now)}`
    : side.before[v.name] === side.now[v.name] ? `${v.label} stays ${val(side.now)}`
      : `${v.label}: ${val(side.before)} → ${val(side.now)}`);
  return { violated: say(bad), holds: say(safe) };
}

function questionBlock(q: Question) {
  const out = outcomes(q);
  const reading = (a: Question['answers'][number]) => {
    const breaks = a.verdict !== 'holds';
    return h('button', {
      class: ['reading', breaks ? 'breaks' : 'holds'], type: 'button', data: { value: a.value },
      // On a narrow screen there is no pointer to preview with: a tap plays the reading in the evidence sheet, which asks before settling it.
      onclick: () => (narrow() ? previewReading(a.value, { sheet: true }) : setAssumption(q.assumptionId, a.value, 'question')),
      onmouseenter: () => { if (!narrow()) previewReading(a.value); }, onfocus: () => { if (!narrow()) previewReading(a.value); },
    },
    h('span', { class: 'reading-t', text: a.label }),
    h('span', { class: 'reading-o' },
      h('span', { class: 'reading-v' }, breaks ? '✕ breaks' : 'holds'), ` “${q.invariant.name}”`,
      out ? ` · ${breaks ? out.violated : out.holds}` : null));
  };
  return h('div', { class: 'q', id: 'question', data: { assumption: q.assumptionId } },
    h('p', { class: 'q-lead' }, h('b', null, 'These rules don’t say: '), q.headline),
    h('div', { class: 'q-rows', role: 'group', 'aria-label': 'Readings' }, q.answers.map(reading)),
    h('p', { class: 'q-hint' }, h('span', { class: 'wide-only' }, 'Point at a reading to see it play out. Click to settle it.'), h('span', { class: 'narrow-only' }, 'Tap a reading to see it play out.')));
}

// --- clauses ---------------------------------------------------------------------------

function clauseRow(ir: IR, c: IR['sourceClauses'][number], n: number, q: Question | null) {
  const { body, placed } = clauseText(ir, c.text);
  const loose = ir.params.filter((p) => p.clauseId === c.id && !placed.has(p.name));
  const asked = q && ir.assumptions.find((a) => a.id === q.assumptionId)?.clauseId === c.id;
  return h('li', { class: 'clause', data: { clause: c.id } },
    h('span', { class: 'gut', 'aria-hidden': 'true', text: String(n) }),
    h('div', { class: 'clause-b' },
      h('p', { class: 'txt' }, body),
      looseValues(loose),
      S.notes.filter((note) => note.clauseId === c.id).map(noteRow),
      asked ? questionBlock(q) : null));
}

const MARK: Record<string, { glyph: string; cls: string; say: string }> = {
  broken: { glyph: '✕', cls: 'bad', say: 'Can be broken' },
  error: { glyph: '✕', cls: 'bad', say: 'Could not be evaluated' },
  ambiguous: { glyph: '?', cls: 'warn', say: 'Depends on an open question' },
  incomplete: { glyph: '?', cls: 'warn', say: 'Not checked to the end' },
  bounded: { glyph: '✓', cls: 'part', say: 'Checked to a limited depth' },
  proven: { glyph: '✓', cls: 'ok', say: 'Holds' },
};

function guaranteeRow(ir: IR, v: InvariantVerdict, sentence: unknown[] | string) {
  const m = MARK[v.status] ?? MARK.incomplete;
  const custom = ir.invariants.find((x) => x.id === v.id)?.custom;
  const depth = S.result?.ok ? S.result.depth : ir.depth;
  return h('li', { class: ['g', m.cls, S.focus === v.id && 'sel'], data: { inv: v.id, status: v.status, clause: v.clauseId || null } },
    h('span', { class: 'gut mark', role: 'img', 'aria-label': m.say, title: m.say, text: m.glyph }),
    h('div', {
      class: 'g-b', role: 'button', tabindex: '0', 'aria-current': S.focus === v.id ? 'true' : null,
      onclick: () => selectGuarantee(v.id, { sheet: true }),
      onkeydown: (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) { e.preventDefault(); selectGuarantee(v.id, { sheet: true }); } },
    },
    h('p', { class: 'txt' }, sentence,
      v.status === 'bounded' ? h('span', { class: 'g-depth', text: ` to ${plural(depth, 'step')}` }) : null),
    custom ? h('button', { class: 'g-x', type: 'button', 'aria-label': `Remove ${v.name}`, title: 'Remove this guarantee', onclick: stop(() => removeInvariant(v.id)) }, '×') : null));
}

// --- a guarantee of the reader's own ---------------------------------------------------

const draft = { spec: null as string | null, name: '', kind: 'state' as InvariantVerdict['kind'], expr: '' };

function builder(ir: IR) {
  if (draft.spec !== S.specId) Object.assign(draft, { spec: S.specId, name: '', kind: 'state', expr: '' });
  const status = h('p', { class: 'form-status' });
  const validate = () => {
    const src = draft.expr.trim();
    if (!src) { status.className = 'form-status'; status.textContent = draft.kind === 'step' ? 'Compare before and after with prev_<name> and next_<name>.' : 'Write a condition over the names below that must always be true.'; return false; }
    const res = check(src, typeEnv(ir, { step: draft.kind === 'step' }), 'bool');
    status.className = res.ok ? 'form-status' : 'form-status bad';
    status.textContent = res.ok ? 'This condition reads correctly.' : res.errors[0];
    return res.ok;
  };
  const expr = h('textarea', {
    class: 'code-input', id: 'addExpr', rows: '2', spellcheck: 'false', autocomplete: 'off', placeholder: 'balance >= 0', 'aria-label': 'Condition',
    value: draft.expr, oninput: (e) => { draft.expr = e.currentTarget.value; validate(); },
  });
  const insert = (text: string) => {
    const at = expr.selectionStart ?? expr.value.length;
    expr.value = `${expr.value.slice(0, at)}${text}${expr.value.slice(expr.selectionEnd ?? at)}`;
    draft.expr = expr.value;
    expr.focus();
    expr.setSelectionRange(at + text.length, at + text.length);
    validate();
  };
  const names = [...ir.vars.map((v) => ({ n: v.name, t: v.label })), ...ir.params.map((p) => ({ n: p.name, t: p.label })), ...ir.assumptions.map((a) => ({ n: a.id, t: a.label }))];
  const submit = (e: Event) => {
    e.preventDefault();
    if (!validate()) return;
    const out = addInvariant({ name: draft.name.trim(), kind: draft.kind, expr: draft.expr.trim() });
    if (!out.ok) { status.className = 'form-status bad'; status.textContent = out.errors[0]; return; }
    draft.name = ''; draft.expr = '';
    setAdding(false);
  };
  validate();
  return h('form', { class: 'add', id: 'addForm', novalidate: true, onsubmit: submit },
    h('div', { class: 'add-row' },
      h('input', { type: 'text', id: 'addName', placeholder: 'Name, e.g. Balance never negative', maxlength: '80', 'aria-label': 'Name', value: draft.name, oninput: (e) => { draft.name = e.currentTarget.value; } }),
      h('select', { 'aria-label': 'When it must hold', onchange: (e) => { draft.kind = e.currentTarget.value as InvariantVerdict['kind']; validate(); } },
        [['state', 'always'], ['step', 'on every step'], ['terminal', 'at rest']].map(([value, label]) => h('option', { value, selected: draft.kind === value }, label)))),
    expr,
    h('p', { class: 'names' }, names.map((x) => h('button', { type: 'button', title: x.t, onclick: () => insert(x.n) }, h('code', { text: x.n })))),
    status,
    h('div', { class: 'add-row end' },
      h('button', { class: 'lk', type: 'button', onclick: () => setAdding(false) }, 'Cancel'),
      h('button', { class: 'btn', type: 'submit' }, 'Add guarantee')));
}

// --- the verdict lead ------------------------------------------------------------------

const jump = (selector: string) => requiredElement('doc').querySelector(selector)?.scrollIntoView({ block: 'center', behavior: 'smooth' });

/**
 * One sentence per kind of trouble, each a link to the first guarantee it is about. A check that
 * stopped at its depth says so; only an exhaustive check with nothing violated says "hold".
 */
function verdictLead(ir: IR) {
  const r = S.result;
  if (!r?.ok) return h('p', { class: 'lead', id: 'verdict' }, 'These rules could not be checked.');
  const invs = r.invariants;
  const total = invs.length;
  const of = (status: string[]) => invs.filter((v) => status.includes(v.status));
  const kinds: [InvariantVerdict[], (n: number) => string][] = [
    [of(['broken']), () => 'can be broken'],
    [of(['error']), () => 'could not be evaluated'],
    [of(['ambiguous']), (n) => `${n === 1 ? 'depends' : 'depend'} on an unanswered question`],
    [of(['incomplete']), () => 'could not be checked to the end'],
    [of(['bounded']), (n) => `${n === 1 ? 'is' : 'are'} checked only to ${plural(r.depth, 'step')}`],
  ];
  const parts: unknown[] = [];
  for (const [list, say] of kinds) {
    if (!list.length) continue;
    const n = list.length;
    const subject = parts.length ? String(n) : n === total && total > 1 ? `All ${total} guarantees` : `${n} of ${plural(total, 'guarantee')}`;
    parts.push(h('button', { class: 'lead-lk', type: 'button', data: { jump: list[0].status }, onclick: () => { selectGuarantee(list[0].id); jump(`[data-inv="${CSS.escape(list[0].id)}"]`); } }, `${subject} ${say(n)}.`), ' ');
  }
  if (!parts.length) parts.push(total ? `${total === 1 ? 'The one guarantee holds' : `All ${total} guarantees hold`}. ` : 'These rules state no guarantee yet. ');
  const outside = ir.unsupportedClauses.length + omitted().length;
  if (outside) parts.push(h('button', { class: 'lead-lk', type: 'button', data: { jump: 'unchecked' }, onclick: () => jump('#notChecked') }, `${plural(outside, 'rule')} ${outside === 1 ? 'is' : 'are'} outside what was checked.`));
  return h('p', { class: 'lead', id: 'verdict', 'aria-live': 'polite' }, parts);
}

const omitted = () => (Array.isArray(S.compiled?.omitted) ? S.compiled.omitted.filter((t): t is string => typeof t === 'string') : []);

/** Whether the record of how this spec was translated carries anything unsettled. */
export function auditConcerns() {
  const p = S.provenance;
  const audit = auditSummary(p?.faithfulnessAudit);
  const rt = p?.roundTripCheck;
  const teeth = p?.specTeeth;
  const out: string[] = [];
  if (audit.unresolved) out.push(`${plural(audit.unresolved, 'translation finding')} ${audit.unresolved === 1 ? 'is' : 'are'} unresolved`);
  else if (audit.warning) out.push('the translation review did not finish');
  if (rt?.unresolved?.length) out.push(`${rt.unresolved.length} round-trip ${rt.unresolved.length === 1 ? 'discrepancy is' : 'discrepancies are'} unresolved`);
  else if (rt?.error) out.push('the round-trip check did not finish');
  if (teeth?.survivedMutations?.length) out.push(`${plural(teeth.survivedMutations.length, 'guarantee')} did not react when a rule was deliberately broken`);
  if (teeth?.inconclusive?.length) out.push(`${plural(teeth.inconclusive.length, 'guarantee')} could not be stress-tested`);
  return out;
}

/** Things the check itself wants said: a rule that can never fire, a system that never moves. */
function checkNotes(ir: IR) {
  const r = S.result;
  if (!r?.ok) return [];
  const dead = r.actionStats.filter((a) => a.enabled === 0).map((a) => ir.actions.find((x) => x.id === a.id)?.label ?? a.id);
  return [
    ...r.warnings.map((w) => w.message),
    ...dead.map((label) => `“${label}” can never happen with these values, so no verdict exercises it.`),
    r.statesExplored <= r.branches.length ? 'Nothing can happen from the start, so every guarantee holds only because the system never moves.' : null,
  ].filter((x): x is string => Boolean(x));
}

// --- the quieter controls --------------------------------------------------------------

/** What has been changed since the spec was loaded, and the way back: one step, or all of it. */
function editsLine() {
  const n = S.undo.length;
  if (!n) return null;
  return h('p', { class: 'aside-note', id: 'edits' }, `${plural(n, 'edit')} since this spec was loaded. `,
    h('button', { class: 'lk', id: 'undoEdit', type: 'button', title: `Undo: ${S.undo[n - 1].label}`, onclick: undo }, 'Undo'), ' · ',
    h('button', { class: 'lk', id: 'resetEdits', type: 'button', onclick: resetSpec }, 'Reset'));
}

let assumptionsOpen = false;

/** Every assumption other than the one being asked about, behind one line: open or settled, each can be changed. */
function otherAssumptions(ir: IR, q: Question | null) {
  const shown = new Set(S.notes.map((n) => n.assumptionId));
  const rest = ir.assumptions.filter((a) => a.id !== q?.assumptionId && !shown.has(a.id));
  if (!rest.length) return null;
  const states: [string, 'yes' | 'unknown' | 'no'][] = [['Yes', 'yes'], ['Unset', 'unknown'], ['No', 'no']];
  return h('details', { class: 'alts', id: 'otherAssumptions', open: assumptionsOpen, ontoggle: (e) => { assumptionsOpen = e.currentTarget.open; } },
    h('summary', null, `Other assumptions (${rest.length})`),
    h('ul', { class: 'assume' }, rest.map((a) => h('li', { data: { assumption: a.id } },
      h('p', { class: 'assume-q', text: a.question || a.label }),
      h('p', { class: 'assume-a', role: 'group', 'aria-label': a.label }, states.map(([label, value]) => h('button', {
        class: ['seg-b', a.defaultState === value && 'on'], type: 'button', 'aria-pressed': String(a.defaultState === value), data: { value },
        title: value === 'yes' ? a.yesLabel : value === 'no' ? a.noLabel : 'Leave this open',
        onclick: () => setAssumption(a.id, value),
      }, label)))))));
}

// --- the page --------------------------------------------------------------------------

let shownSpec: string | null = null;
let shownCite: string | null = null;

export function renderSpec() {
  const ir = activeIR();
  const doc = requiredElement('doc');
  if (shownSpec !== S.specId) { shownSpec = S.specId; window.scrollTo(0, 0); }
  const heldParam = doc.contains(document.activeElement) ? document.activeElement?.closest('[data-param]')?.getAttribute('data-param') : null;
  const heldId = doc.contains(document.activeElement) ? document.activeElement?.id : null;
  const r = S.result;
  const q = S.question;
  const invs = r?.ok ? r.invariants : [];
  const unsupported = new Set(ir.unsupportedClauses.map((u) => u.clauseId));
  // A clause that only states one guarantee is that guarantee's sentence; every other clause is how the system works.
  const sentenceOf = new Map<string, IR['sourceClauses'][number]>();
  const rules: IR['sourceClauses'] = [];
  for (const c of ir.sourceClauses) {
    if (unsupported.has(c.id)) continue;
    const mine = ir.actions.some((a) => a.clauseId === c.id) ? [] : invs.filter((v) => v.clauseId === c.id);
    if (mine.length === 1) sentenceOf.set(mine[0].id, c); else rules.push(c);
  }
  const askedClause = q ? ir.assumptions.find((a) => a.id === q.assumptionId)?.clauseId : null;
  const attached = Boolean(askedClause && rules.some((c) => c.id === askedClause));
  const inSentence = new Set([...sentenceOf.values()].flatMap((c) => [...clauseText(ir, c.text).placed]));
  const orphanParams = ir.params.filter((p) => !rules.some((c) => c.id === p.clauseId) && !inSentence.has(p.name));
  const orphanNotes = S.notes.filter((n) => !rules.some((c) => c.id === n.clauseId));
  const concerns = auditConcerns();
  const notes = checkNotes(ir);

  fill(doc,
    h('h1', { text: ir.title }),
    verdictLead(ir),
    !r?.ok ? h('ul', { class: 'problems' }, (r?.errors ?? []).slice(0, 8).map((e) => h('li', { text: `${e.path ? `${e.path}: ` : ''}${e.message}` }))) : null,
    concerns.length ? h('p', { class: 'aside-note', id: 'auditNote' }, `In the record of how these rules were translated, ${concerns.join(', and ')}. `,
      h('button', { class: 'lk', type: 'button', onclick: () => setPage('audit') }, 'See Audit')) : null,
    S.origin === 'custom' && !S.storage.ok ? h('p', { class: 'aside-note', role: 'note', text: S.storage.message ?? 'This spec is kept in this tab only.' }) : null,
    notes.map((text) => h('p', { class: 'aside-note', text })),
    editsLine(),

    rules.length ? h('section', { 'aria-labelledby': 'h-rules' },
      h('h2', { id: 'h-rules' }, 'How it works', h('button', { class: 'lk h-act', id: 'editRules', type: 'button', onclick: editRules }, 'Edit rules')),
      h('ol', { class: 'clauses' }, rules.map((c, i) => clauseRow(ir, c, i + 1, attached ? q : null))),
      looseValues(orphanParams)) : looseValues(orphanParams),

    orphanNotes.map(noteRow),
    q && !attached ? questionBlock(q) : null,
    otherAssumptions(ir, q),

    r?.ok ? h('section', { 'aria-labelledby': 'h-guarantees' },
      h('h2', { id: 'h-guarantees', text: 'Guarantees' }),
      h('ol', { class: 'guarantees' }, invs.map((v) => {
        const c = sentenceOf.get(v.id);
        return guaranteeRow(ir, v, c ? clauseText(ir, c.text).body : v.english || v.name);
      })),
      S.adding ? builder(ir) : h('p', { class: 'g-add' }, h('button', { class: 'lk', id: 'addGuarantee', type: 'button', onclick: () => setAdding(true) }, 'Add a guarantee'))) : null,

    ir.unsupportedClauses.length || omitted().length ? h('section', { id: 'notChecked', 'aria-labelledby': 'h-unchecked' },
      h('h2', { id: 'h-unchecked', text: 'Not checked' }),
      h('ul', { class: 'unchecked' },
        ir.unsupportedClauses.map((u) => h('li', { data: { clause: u.clauseId } }, h('span', { class: 'gut', 'aria-hidden': 'true' }, '—'),
          h('div', null, h('p', { class: 'txt', text: u.text }), h('p', { class: 'why', text: u.reason })))),
        omitted().map((text) => h('li', null, h('span', { class: 'gut', 'aria-hidden': 'true' }, '—'),
          h('div', null, h('p', { class: 'txt', text }), h('p', { class: 'why' }, 'Left out of the checked model, so nothing is known about it.')))))) : null,
  );
  if (heldParam) doc.querySelector<HTMLElement>(`[data-param="${CSS.escape(heldParam)}"]`)?.focus({ preventScroll: true });
  else if (heldId) $(heldId)?.focus({ preventScroll: true });
  if (S.adding && !doc.contains(document.activeElement)) { $('addName')?.focus({ preventScroll: true }); $('addForm')?.scrollIntoView({ block: 'nearest' }); }
  syncDoc();
}

/**
 * Bring the document in line with the evidence column without rebuilding it: which guarantee is
 * selected, which reading of the open question is being previewed, and which clause the step on
 * screen runs (its numeral in the gutter is inked in).
 */
export function syncDoc() {
  const doc = requiredElement('doc');
  for (const li of doc.querySelectorAll('.g[data-inv]')) {
    const on = li.getAttribute('data-inv') === S.focus;
    li.classList.toggle('sel', on);
    const body = li.querySelector('.g-b');
    if (on) body?.setAttribute('aria-current', 'true'); else body?.removeAttribute('aria-current');
  }
  const q = S.question;
  const previewed = q && S.view.source === 'question' ? S.view.world[q.assumptionId] : null;
  for (const b of doc.querySelectorAll('.reading')) b.classList.toggle('on', previewed !== null && previewed !== undefined && (b.getAttribute('data-value') === 'yes') === previewed);
  const st = S.result?.ok && S.run && S.view.source !== 'walk' ? S.run.steps[Math.min(S.view.step, S.run.steps.length - 1)] : null;
  const clause = st?.actionId ? activeIR().actions.find((a) => a.id === st.actionId)?.clauseId : null;
  for (const li of doc.querySelectorAll('.clause[data-clause]')) li.classList.toggle('at-step', li.getAttribute('data-clause') === clause);
  // A sentence someone was sent to from the diagram: brought into view once, and marked while it is the cited one.
  const cited = S.sel ? doc.querySelector(`[data-clause="${CSS.escape(S.sel)}"]`) : null;
  for (const li of doc.querySelectorAll('.cited')) if (li !== cited) li.classList.remove('cited');
  cited?.classList.add('cited');
  if (cited && shownCite !== S.sel) cited.scrollIntoView({ block: 'center' });
  shownCite = cited ? S.sel : null;
}
