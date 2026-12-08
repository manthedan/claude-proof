// Evidence column of the Spec page: selected guarantee status, trace story, and proposed repairs.
import type { InvariantVerdict } from '../shared/types.ts';
import { requiredElement, h, btn, lk, fill, $, heldId, focusId, plural, envKey } from './dom.ts';
import { isProvenSound, narrate } from '../shared/solver.ts';
import { LIMITS } from '../shared/ir.ts';
import {
  activeIR, activeResult, S, setStep, stepBy, togglePlay, setDepth, setPage, closeSheet,
  searchFix, askClaudeFix, applyFix, discardFix, undo, setAssumption, effectiveInvStatus, effectiveVerdict, z3ForInvariant,
} from './state.ts';
import { readable, spaced, shown } from './words.ts';
import { blame } from './blame.ts';

const onScreen = (v: InvariantVerdict) => Boolean(S.run && S.view.source !== 'walk' && S.view.invId === v.id);

function failingFacts(v: InvariantVerdict, steps: NonNullable<typeof S.run>['steps'], world: Record<string, boolean>) {
  const last = steps.at(-1);
  if (!last) return [];
  const prev = steps.length > 1 ? steps.at(-2)!.state : null, { through, offending } = blame(v, last, prev, world);
  const read = activeIR().vars.filter((x) => through.has(x.name));
  const pool = read.length ? read : activeIR().vars.filter((x) => (last.changed ?? []).includes(x.name));
  return [...pool.filter((x) => offending.has(x.name)), ...pool.filter((x) => !offending.has(x.name))].slice(0, 3).map((x) => ({
    label: x.label ?? spaced(x.name),
    value: v.kind === 'step' && prev && prev[x.name] !== last.state[x.name] ? `${shown(prev[x.name], x.unit)} → ${shown(last.state[x.name], x.unit)}` : shown(last.state[x.name], x.unit),
    off: offending.has(x.name),
  }));
}

function statusLine(v: InvariantVerdict) {
  const status = effectiveInvStatus(v), z3Inv = status === 'proven' && v.status !== 'proven' ? z3ForInvariant(v.id) : null;
  const depth = activeResult().depth, n = v.counterexample ? v.counterexample.steps.length - 1 : 0;
  return status === 'disagreement' ? 'Independent Z3 check disagrees with the local verdict'
    : status === 'broken' ? (n ? `Broken in ${plural(n, 'step')}` : 'Broken from the start')
    : status === 'ambiguous' ? 'Depends on an open question'
    : status === 'error' ? 'Could not be evaluated'
    : status === 'incomplete' ? (v.brokenIn ? 'Broken in some readings; the rest was not checked to the end' : 'Not checked to the end')
    : status === 'bounded' ? (v.brokenIn ? `Broken in some readings; the rest checked ${plural(depth, 'step')} deep` : `Checked ${plural(depth, 'step')} deep`)
    : z3Inv ? `Holds across every reachable state (unbounded · Z3${z3Inv.inductiveK ? ` k=${z3Inv.inductiveK}` : ''})`
    : 'Holds across every reachable state';
}

let formulaOpen = false;
/** The formal condition, one click away: the sentences above already say what it means. */
const formula = (cls: string, lead: string, expr: string, id: string | null = null) => h('details', {
  class: ['alts', cls], id, open: formulaOpen, ontoggle: (e) => { formulaOpen = e.currentTarget.open; },
}, h('summary', null, 'Show formula'), h('p', null, `${lead} `, h('code', { text: readable(expr) })));

function story(v: InvariantVerdict) {
  const run = S.run;
  if (!run || !onScreen(v)) return null;
  const at = Math.min(S.view.step, run.steps.length - 1), last = run.steps.length - 1;
  const told = narrate(activeIR(), run.steps), byName = new Map(activeIR().vars.map((x) => [x.name, x]));
  return [
    h('div', { class: 'transport', role: 'group', 'aria-label': 'Step through' },
      btn('←', () => stepBy(-1), { class: 'tr', id: 'evPrev', 'aria-label': 'Previous step', title: 'Previous step (←)', disabled: at === 0 }),
      btn(S.playing ? 'Pause' : 'Play', togglePlay, { class: 'tr play', id: 'evPlay', disabled: last === 0 }),
      btn('→', () => stepBy(1), { class: 'tr', id: 'evNext', 'aria-label': 'Next step', title: 'Next step (→)', disabled: at === last }),
      h('span', { class: 'tr-n', 'aria-live': 'polite', text: `Step ${at} of ${last}` })),
    h('ol', { class: 'story', id: 'story' }, run.steps.map((st, i) => {
      const bad = st.violated.includes(v.id), prev = i > 0 ? run.steps[i - 1].state : null;
      const facts = bad ? failingFacts(v, run.steps.slice(0, i + 1), S.view.world) : [];
      return h('li', { class: ['st', i === at && 'now', i > at && 'ahead', bad && 'bad'], data: { step: String(i) } },
        btn([h('span', { class: 'st-n', text: String(i) }), h('span', { class: 'st-t', text: told[i].title })], () => setStep(i), { class: 'st-b', 'aria-current': i === at ? 'step' : null }),
        i === at && told[i].detail && i > 0 ? h('p', { class: 'st-d', text: told[i].detail }) : null,
        prev && st.changed.length ? h('ul', { class: 'st-c' }, st.changed.map((name) => {
          const x = byName.get(name);
          return x ? h('li', null, `${x.label} `, h('span', { class: 'was', text: shown(prev[name], x.unit) }), ' → ', h('b', { text: shown(st.state[name], x.unit) })) : null;
        })) : null,
        bad ? h('div', { class: 'viol', id: i === at ? 'violation' : null },
          facts.map((f) => h('p', { class: ['fact', f.off && 'off'] }, `${f.label}: `, h('b', { text: f.value }))),
          facts.length ? null : h('p', { class: 'fact', text: v.kind === 'step' ? 'This step breaks the guarantee.' : 'This state breaks the guarantee.' }),
          formula('fact-say', v.kind === 'step' ? 'This step breaks' : 'This state breaks', v.expr)) : null);
    })),
    run.blockedAt !== null ? h('p', { class: 'ev-note' }, `In this reading the scenario stops here: step ${run.blockedAt} cannot happen.`) : null,
    !run.violations.length && run.blockedAt === null && S.view.source === 'question' ? h('p', { class: 'ev-note' }, 'The same steps play out without breaking anything.') : null,
  ];
}

type Repair = NonNullable<NonNullable<typeof S.fix>['fix']>;

function sideOf(c: NonNullable<Repair['changes'][number]>, raw: string) {
  const [kind, name] = c.path.split('.');
  if (kind === 'assumptions') return raw === 'unknown' ? 'unset' : raw;
  if (kind === 'params') {
    const p = activeIR().params.find((x) => x.name === name);
    if (p) return p.type === 'bool' ? (raw === 'true' ? 'enabled' : 'disabled') : shown(Number(raw), p.unit);
  }
  return h('code', { text: readable(raw) });
}

/** A fix that settles an open question changes no rule: it picks a reading, which only the policy's owner can confirm. */
const picksReading = (f: Repair) => f.changes.some((c) => c?.path.startsWith('assumptions.'));

function fixDiff(f: Repair, primary: boolean) {
  const dead = (f.newDeadActions ?? []).map((id) => activeIR().actions.find((a) => a.id === id)?.label ?? id), reading = picksReading(f);
  return h('div', { class: 'fix', data: { kind: reading ? 'reading' : 'repair' } },
    reading ? h('p', { class: 'fix-kind', text: 'Test reading (confirm against real policy)' }) : null,
    f.changes.some(Boolean) ? null : h('p', { class: 'fix-t', text: f.english }),
    h('ul', { class: 'fix-c' }, f.changes.map((c) => c && h('li', null,
      h('span', { class: 'fix-e', text: c.english }),
      h('span', { class: 'fix-d' }, h('del', null, sideOf(c, c.from)), ' → ', h('ins', null, sideOf(c, c.to)))))),
    dead.length ? h('p', { class: 'ev-note' }, `Side effect: ${dead.map((d) => `“${d}”`).join(', ')} can no longer happen.`) : null,
    h('p', { class: 'fix-a' },
      btn(reading ? 'Test this reading' : 'Apply', () => applyFix(f), { class: 'btn', data: { fix: primary ? 'apply' : 'alt' } }),
      primary ? lk('Discard', discardFix, { data: { fix: 'discard' } }) : null));
}

function fixArea(v: InvariantVerdict) {
  const f = S.fix, askClaude = (label: string) => (S.live.live ? lk(label, askClaudeFix) : h('span', { class: 'quiet' }, 'Suggesting a rule change requires ', envKey(), ' on the server.'));
  if (f?.status === 'applied') return h('p', { class: 'ev-note', id: 'fixState', data: { state: 'applied' } }, 'Fix applied and checked again. ', lk('Undo', undo));
  if (isProvenSound(activeResult()) || v.status === 'proven' || !f) return null;
  if (f.status === 'searching' || f.status === 'asking') return h('p', { class: 'ev-note', id: 'fixState', data: { state: 'searching' } }, 'Looking for the smallest change that makes every guarantee hold…');
  if (f.status === 'error') return h('p', { class: 'ev-note bad', id: 'fixState', data: { state: 'error' } }, f.message, ' ', lk('Try again', searchFix));
  if (f.status === 'none') {
    return h('p', { class: 'ev-note', id: 'fixState', data: { state: 'none' } },
      f.via === 'search' ? 'No change to the values or the open questions makes every guarantee hold. A rule itself has to change. '
        : 'None of the suggested rule changes made every guarantee hold, so none is offered. ',
      f.via === 'search' ? askClaude('Suggest a rule change') : lk('Search the values instead', searchFix));
  }
  if (!f.fix) return null;
  const rejected = f.rejected ?? [];
  return h('div', { class: 'fixes', id: 'fixState', data: { state: 'ready', via: f.via ?? 'search' } },
    h('p', { class: 'fix-by quiet', id: 'fixBy' }, f.via === 'claude'
      ? 'Suggested by Claude, then checked: every guarantee holds with it.'
      : picksReading(f.fix) ? 'Found by trying the values and the open questions: every guarantee holds under this reading. It answers an open question rather than repairing a rule, so it is only right if the real policy says the same.'
        : 'Found by trying the values and the open questions: every guarantee holds with it.'),
    fixDiff(f.fix, true),
    f.alternatives?.length ? h('details', { class: 'alts' }, h('summary', null, plural(f.alternatives.length, 'other fix', 'other fixes')), f.alternatives.map((a) => fixDiff(a, false))) : null,
    rejected.length ? h('details', { class: 'alts', id: 'fixRejected' }, h('summary', null, `${plural(rejected.length, 'suggestion')} not offered`),
      h('ul', { class: 'facts' }, rejected.map((x) => h('li', null, h('p', { text: x.label }), h('p', { class: 'quiet', text: x.reason }))))) : null,
    f.via === 'claude' ? null : h('p', { class: 'fix-more', id: 'fixMore' }, askClaude('Suggest a rule change')));
}

let fixSeen: string | null = null;

export function renderEvidence() {
  const el = requiredElement('evidence'), back = requiredElement('sheetBack');
  el.classList.toggle('open', S.sheet);
  back.hidden = !S.sheet;
  back.onclick = closeSheet;
  const v = S.result?.ok ? S.result.invariants.find((x) => x.id === S.focus) : null;
  if (!v) return void fill(el);
  const status = effectiveInvStatus(v);
  const held = heldId(el), heldStep = el.contains(document.activeElement) ? document.activeElement?.closest('[data-step]')?.getAttribute('data-step') : null;
  const tone = status === 'broken' || status === 'error' || status === 'disagreement' ? 'bad' : status === 'ambiguous' || status === 'incomplete' ? 'warn' : '';
  const open = onScreen(v) ? activeIR().assumptions.filter((a) => a.defaultState === 'unknown' && v.hinges.some((x) => x.id === a.id)) : [];
  const q = S.question, useVal = q && S.sheet && S.view.source === 'question' && q.invariantId === v.id ? (S.view.world[q.assumptionId] === true ? 'yes' : 'no') : null;
  const depth = activeIR().depth, fixable = status !== 'proven' && !isProvenSound(activeResult()) && effectiveVerdict() !== 'proven';
  fill(el,
    btn('×', closeSheet, { class: 'sheet-x', id: 'sheetClose', 'aria-label': 'Close' }),
    h('h2', { id: 'evTitle', text: v.english || v.name }),
    h('p', { class: ['ev-status', tone], id: 'evStatus', data: { status }, text: statusLine(v) }),
    v.status === 'error' && v.error ? h('p', { class: 'ev-note', text: v.error.message }) : null,
    open.length ? h('p', { class: 'ev-reading', id: 'evReading' }, open.map((a, i) => [i ? ' and ' : '', h('b', null, `${i ? '' : 'If '}“${S.view.world[a.id] === true ? a.yesLabel : a.noLabel}”`)]),
      S.view.source === 'question' ? ' — previewing, nothing is settled yet.' : null) : null,
    useVal && q ? h('p', { class: 'ev-use' },
      btn('Use this reading', () => {
        closeSheet();
        setAssumption(q.assumptionId, useVal, 'question');
      }, { class: 'btn', id: 'useReading', data: { value: useVal } }),
      h('span', { class: 'quiet' }, ' Closing this leaves the question open.')) : null,
    story(v),
    !onScreen(v) || !S.run?.violations.length
      ? formula('ev-formal', v.kind === 'state' ? 'Checked in every state:' : v.kind === 'step' ? 'Checked on every step:' : 'Checked wherever nothing more can happen:', v.expr, 'evFormal') : null,
    fixArea(v),
    h('p', { class: 'ev-foot' },
      fixable && !S.fix ? lk('Propose a fix', searchFix, { class: 'lk strong', id: 'proposeFix' }) : null,
      status === 'bounded' ? h('span', { class: 'deeper' },
        lk('Check deeper', () => setDepth(depth + 1), { class: 'lk strong', id: 'checkDeeper', disabled: depth >= LIMITS.depthMax }),
        h('span', { class: 'quiet', text: ` now ${plural(depth, 'step')}` })) : null,
      lk('Diagram →', () => setPage('diagram'), { id: 'toDiagram' })));
  const fixNow = S.fix && ['found', 'none', 'error'].includes(S.fix.status) ? `${S.fix.status}:${S.fix.reqId ?? ''}` : null;
  if (fixNow && fixNow !== fixSeen) $('fixState')?.scrollIntoView({ block: 'nearest' });
  fixSeen = fixNow;
  if (heldStep !== null && heldStep !== undefined) el.querySelector<HTMLElement>(`[data-step="${CSS.escape(heldStep)}"] .st-b`)?.focus({ preventScroll: true });
  else focusId(held);
}
