import type { InvariantVerdict, VarDef, Value } from '../shared/types.ts';
// The evidence column of the Spec page: the one selected guarantee, what was found about it, and
// (where it can fail) the shortest way there as a numbered story to step through.
import { requiredElement, h, fill, $, plural } from './dom.ts';
import { narrate } from '../shared/solver.ts';
import { LIMITS, formatValue } from '../shared/ir.ts';
import {
  activeIR, activeResult, S, setStep, stepBy, togglePlay, setDepth, setPage, closeSheet, searchFix, askClaudeFix, applyFix, discardFix, undo, setAssumption,
} from './state.ts';
import { readable } from './words.ts';
import { blame } from './blame.ts';

const words = (text: string) => String(text).replace(/_+/g, ' ').trim();
const shown = (value: Value, unit?: string) => words(formatValue(value, unit));

/** The values a failing state fails through, in the spec's own names; `off` marks the forbidden one. */
function failingFacts(v: InvariantVerdict, steps: NonNullable<typeof S.run>['steps'], world: Record<string, boolean>) {
  const last = steps[steps.length - 1];
  if (!last) return [];
  const prev = steps.length > 1 ? steps[steps.length - 2].state : null;
  const { through, offending } = blame(v, last, prev, world);
  const changed = last.changed ?? [];
  const read = activeIR().vars.filter((x) => through.has(x.name));
  const pool = read.length ? read : activeIR().vars.filter((x) => changed.includes(x.name));
  const ordered = [...pool.filter((x) => offending.has(x.name)), ...pool.filter((x) => !offending.has(x.name))];
  return ordered.slice(0, 3).map((x: VarDef) => ({
    label: x.label ?? words(x.name),
    value: v.kind === 'step' && prev && prev[x.name] !== last.state[x.name] ? `${shown(prev[x.name], x.unit)} → ${shown(last.state[x.name], x.unit)}` : shown(last.state[x.name], x.unit),
    off: offending.has(x.name),
  }));
}

/** Whether the trace on screen belongs to this guarantee (its counterexample, or a reading being previewed). */
const onScreen = (v: InvariantVerdict) => Boolean(S.run && S.view.source !== 'walk' && S.view.invId === v.id);

function statusLine(v: InvariantVerdict) {
  const r = activeResult();
  const n = v.counterexample ? v.counterexample.steps.length - 1 : 0;
  if (v.status === 'broken') return n ? `Broken in ${plural(n, 'step')}` : 'Broken from the start';
  if (v.status === 'ambiguous') return 'Depends on open question';
  if (v.status === 'error') return 'Could not be evaluated';
  if (v.status === 'incomplete') return v.brokenIn ? 'Broken in some readings; the rest was not checked to the end' : 'Not checked to the end';
  if (v.status === 'bounded') return v.brokenIn ? `Broken in some readings; the rest checked ${plural(r.depth, 'step')} deep` : `Checked ${plural(r.depth, 'step')} deep`;
  return 'Holds across every reachable state';
}

/** Which reading the trace on screen is played under, when the guarantee turns on an open question. */
function readingLine(v: InvariantVerdict) {
  const open = activeIR().assumptions.filter((a) => a.defaultState === 'unknown' && v.hinges.some((x) => x.id === a.id));
  if (!open.length || !onScreen(v)) return null;
  return h('p', { class: 'ev-reading', id: 'evReading' }, open.map((a, i) => {
    const yes = S.view.world[a.id] === true;
    return [i ? ' ' : '', h('b', null, `If “${yes ? a.yesLabel : a.noLabel}”`)];
  }), S.view.source === 'question' ? ' — previewing, nothing is settled yet.' : null);
}

function story(v: InvariantVerdict) {
  const run = S.run;
  if (!run || !onScreen(v)) return null;
  const at = Math.min(S.view.step, run.steps.length - 1);
  const told = narrate(activeIR(), run.steps);
  const byName = new Map(activeIR().vars.map((x) => [x.name, x]));
  const last = run.steps.length - 1;
  return [
    h('div', { class: 'transport', role: 'group', 'aria-label': 'Step through' },
      h('button', { class: 'tr', id: 'evPrev', type: 'button', 'aria-label': 'Previous step', title: 'Previous step (←)', disabled: at === 0, onclick: () => stepBy(-1) }, '←'),
      h('button', { class: 'tr play', id: 'evPlay', type: 'button', disabled: last === 0, onclick: togglePlay }, S.playing ? 'Pause' : 'Play'),
      h('button', { class: 'tr', id: 'evNext', type: 'button', 'aria-label': 'Next step', title: 'Next step (→)', disabled: at === last, onclick: () => stepBy(1) }, '→'),
      h('span', { class: 'tr-n', 'aria-live': 'polite', text: `Step ${at} of ${last}` })),
    h('ol', { class: 'story', id: 'story' }, run.steps.map((st, i) => {
      const bad = st.violated.includes(v.id);
      const prev = i > 0 ? run.steps[i - 1].state : null;
      const facts = bad ? failingFacts(v, run.steps.slice(0, i + 1), S.view.world) : [];
      return h('li', { class: ['st', i === at && 'now', i > at && 'ahead', bad && 'bad'], data: { step: String(i) } },
        h('button', { class: 'st-b', type: 'button', 'aria-current': i === at ? 'step' : null, onclick: () => setStep(i) },
          h('span', { class: 'st-n', text: String(i) }),
          h('span', { class: 'st-t', text: told[i].title })),
        i === at && told[i].detail && i > 0 ? h('p', { class: 'st-d', text: told[i].detail }) : null,
        prev && st.changed.length ? h('ul', { class: 'st-c' }, st.changed.map((name) => {
          const x = byName.get(name);
          return x ? h('li', null, `${x.label} `, h('span', { class: 'was', text: shown(prev[name], x.unit) }), ' → ', h('b', { text: shown(st.state[name], x.unit) })) : null;
        })) : null,
        bad ? h('div', { class: 'viol', id: i === at ? 'violation' : null },
          facts.map((f) => h('p', { class: ['fact', f.off && 'off'] }, `${f.label}: `, h('b', { text: f.value }))),
          h('p', { class: 'fact-say' }, v.kind === 'step' ? 'This step breaks' : 'This state breaks', ' ', h('code', { text: readable(v.expr) }))) : null);
    })),
    run.blockedAt !== null ? h('p', { class: 'ev-note' }, `In this reading the scenario stops here: step ${run.blockedAt} cannot happen.`) : null,
    !run.violations.length && run.blockedAt === null && S.view.source === 'question' ? h('p', { class: 'ev-note' }, 'The same steps play out without breaking anything.') : null,
  ];
}

// --- fixes ------------------------------------------------------------------------------

type Repair = NonNullable<NonNullable<typeof S.fix>['fix']>;

/** One side of a change in the reader's words: "unset", "enabled", "$100"; a rewritten rule stays an expression. */
function sideOf(c: NonNullable<Repair['changes'][number]>, raw: string) {
  const [kind, name] = c.path.split('.');
  if (kind === 'assumptions') return raw === 'unknown' ? 'unset' : raw;
  if (kind === 'params') {
    const p = activeIR().params.find((x) => x.name === name);
    if (p?.type === 'bool') return raw === 'true' ? 'enabled' : 'disabled';
    if (p) return shown(Number(raw), p.unit);
  }
  return h('code', { text: readable(raw) });
}

function fixDiff(f: Repair, primary: boolean) {
  const dead = (f.newDeadActions ?? []).map((id) => activeIR().actions.find((a) => a.id === id)?.label ?? id);
  return h('div', { class: 'fix' },
    f.changes.some(Boolean) ? null : h('p', { class: 'fix-t', text: f.english }),
    h('ul', { class: 'fix-c' }, f.changes.map((c) => c && h('li', null,
      h('span', { class: 'fix-e', text: c.english }),
      h('span', { class: 'fix-d' }, h('del', null, sideOf(c, c.from)), ' → ', h('ins', null, sideOf(c, c.to)))))),
    dead.length ? h('p', { class: 'ev-note' }, `Side effect: ${dead.map((d) => `“${d}”`).join(', ')} can no longer happen.`) : null,
    h('p', { class: 'fix-a' },
      h('button', { class: 'btn', type: 'button', data: { fix: primary ? 'apply' : 'alt' }, onclick: () => applyFix(f) }, 'Apply'),
      primary ? h('button', { class: 'lk', type: 'button', data: { fix: 'discard' }, onclick: discardFix }, 'Discard') : null));
}

function fixArea(v: InvariantVerdict) {
  const r = activeResult();
  const f = S.fix;
  const settled = r.verdict === 'proven' && r.complete && !r.hasEvalErrors;
  const live = Boolean(S.live.live);
  const askClaude = (label: string) => (live
    ? h('button', { class: 'lk', type: 'button', onclick: askClaudeFix }, label)
    : h('span', { class: 'quiet' }, 'Suggestions that rewrite a rule are unavailable in this mode.'));
  if (f?.status === 'applied') {
    return h('p', { class: 'ev-note', id: 'fixState', data: { state: 'applied' } }, 'Fix applied and checked again. ', h('button', { class: 'lk', type: 'button', onclick: undo }, 'Undo'));
  }
  if (settled || v.status === 'proven') return null;
  if (!f) return null;
  if (f.status === 'searching' || f.status === 'asking') return h('p', { class: 'ev-note', id: 'fixState', data: { state: 'searching' } }, 'Looking for the smallest change that makes every guarantee hold…');
  if (f.status === 'error') return h('p', { class: 'ev-note bad', id: 'fixState', data: { state: 'error' } }, f.message, ' ', h('button', { class: 'lk', type: 'button', onclick: searchFix }, 'Try again'));
  if (f.status === 'none') {
    return h('p', { class: 'ev-note', id: 'fixState', data: { state: 'none' } }, f.via === 'search'
      ? 'No change to the values or the open questions makes every guarantee hold. A rule itself has to change. '
      : 'None of the suggested rule changes made every guarantee hold, so none is offered. ',
    f.via === 'search' ? askClaude('Suggest a rule change') : h('button', { class: 'lk', type: 'button', onclick: searchFix }, 'Search the values instead'));
  }
  if (!f.fix) return null;
  const rejected = f.rejected ?? [];
  return h('div', { class: 'fixes', id: 'fixState', data: { state: 'ready', via: f.via ?? 'search' } },
    h('p', { class: 'fix-by quiet', id: 'fixBy' }, f.via === 'claude'
      ? 'Suggested by Claude, then checked: every guarantee holds with it.'
      : 'Found by trying the values and the open questions: every guarantee holds with it.'),
    fixDiff(f.fix, true),
    f.alternatives?.length ? h('details', { class: 'alts' },
      h('summary', null, plural(f.alternatives.length, 'other fix', 'other fixes')),
      f.alternatives.map((a) => fixDiff(a, false))) : null,
    rejected.length ? h('details', { class: 'alts', id: 'fixRejected' },
      h('summary', null, `${plural(rejected.length, 'suggestion')} not offered`),
      h('ul', { class: 'facts' }, rejected.map((x) => h('li', null, h('p', { text: x.label }), h('p', { class: 'quiet', text: x.reason }))))) : null,
    f.via === 'claude' ? null : h('p', { class: 'fix-more', id: 'fixMore' }, askClaude('Suggest a rule change')));
}

function footer(v: InvariantVerdict) {
  const r = activeResult();
  const fixable = v.status !== 'proven' && !(r.verdict === 'proven' && r.complete && !r.hasEvalErrors);
  const depth = activeIR().depth;
  return h('p', { class: 'ev-foot' },
    fixable && !S.fix ? h('button', { class: 'lk strong', id: 'proposeFix', type: 'button', onclick: searchFix }, 'Propose a fix') : null,
    v.status === 'bounded' ? h('span', { class: 'deeper' },
      h('button', { class: 'lk strong', id: 'checkDeeper', type: 'button', disabled: depth >= LIMITS.depthMax, onclick: () => setDepth(depth + 1) }, 'Check deeper'),
      h('span', { class: 'quiet', text: ` now ${plural(depth, 'step')}` })) : null,
    h('button', { class: 'lk', id: 'toDiagram', type: 'button', onclick: () => setPage('diagram') }, 'Diagram →'));
}

let fixSeen: string | null = null;

/** In the evidence sheet of a narrow screen, a previewed reading is settled only by saying so. */
function useReading(v: InvariantVerdict) {
  const q = S.question;
  if (!q || !S.sheet || S.view.source !== 'question' || q.invariantId !== v.id) return null;
  const value = S.view.world[q.assumptionId] === true ? 'yes' : 'no';
  return h('p', { class: 'ev-use' },
    h('button', { class: 'btn', id: 'useReading', type: 'button', data: { value }, onclick: () => { closeSheet(); setAssumption(q.assumptionId, value, 'question'); } }, 'Use this reading'),
    h('span', { class: 'quiet' }, ' Closing this leaves the question open.'));
}

export function renderEvidence() {
  const el = requiredElement('evidence');
  const back = requiredElement('sheetBack');
  el.classList.toggle('open', S.sheet);
  back.hidden = !S.sheet;
  back.onclick = closeSheet;
  const v = S.result?.ok ? S.result.invariants.find((x) => x.id === S.focus) : null;
  if (!v) { fill(el); return; }
  const held = el.contains(document.activeElement) ? document.activeElement?.id : null;
  const heldStep = el.contains(document.activeElement) ? document.activeElement?.closest('[data-step]')?.getAttribute('data-step') : null;
  const tone = v.status === 'broken' || v.status === 'error' ? 'bad' : v.status === 'ambiguous' || v.status === 'incomplete' ? 'warn' : '';
  fill(el,
    h('button', { class: 'sheet-x', id: 'sheetClose', type: 'button', 'aria-label': 'Close', onclick: closeSheet }, '×'),
    h('h2', { id: 'evTitle', text: v.english || v.name }),
    h('p', { class: ['ev-status', tone], id: 'evStatus', data: { status: v.status }, text: statusLine(v) }),
    v.status === 'error' && v.error ? h('p', { class: 'ev-note', text: v.error.message }) : null,
    readingLine(v),
    useReading(v),
    story(v),
    !onScreen(v) || !S.run?.violations.length ? h('p', { class: 'ev-formal' }, v.kind === 'state' ? 'Checked in every state: ' : v.kind === 'step' ? 'Checked on every step: ' : 'Checked wherever nothing more can happen: ', h('code', { text: readable(v.expr) })) : null,
    fixArea(v),
    footer(v));
  // A fix that has just arrived is brought into view, so Apply is never below the fold of a long trace.
  const fixNow = S.fix && ['found', 'none', 'error'].includes(S.fix.status) ? `${S.fix.status}:${S.fix.reqId ?? ''}` : null;
  if (fixNow && fixNow !== fixSeen) $('fixState')?.scrollIntoView({ block: 'nearest' });
  fixSeen = fixNow;
  if (heldStep !== null && heldStep !== undefined) el.querySelector<HTMLElement>(`[data-step="${CSS.escape(heldStep)}"] .st-b`)?.focus({ preventScroll: true });
  else if (held) $(held)?.focus({ preventScroll: true });
}
