import {
  S, activeResult, selectGuarantee, openAssumptions, setWorld, previewReading, activeIR, setStep, canvasMode, setMode,
  jumpToClause, configSig, stepBy, togglePlay, setDockTab, walk, restartWalk, backToTrace,
} from './state.ts';
import { h, btn, lk, plural, requiredElement, fill, $, heldId, focusId, mapPush } from './dom.ts';
import {
  type Step, type State, shown, type Run, world, type Graph, MAX_NODES, keyOf, MX, textW, F_TITLE,
  shortLabel, invName, wholeWords, F_PILL, F_FILM, type Option, midSentence, bindScrollFade, actionMap, varMap, splitTwoLines,
} from './view-canvas-common.ts';
import { blameStep, envAt, blame } from './blame.ts';
import type { VarDef } from '../shared/types.ts';
import { layoutMap, drawMap } from './view-system-map.ts';
import { layoutGraph, drawGraph, type LayoutNode } from './view-state-graph.ts';
import { layoutTrace, drawTrace } from './view-step-trace.ts';
import { topConjuncts, narrate } from '../shared/solver.ts';
import { type Expression, parse, evaluate, identifiers, ExprError } from '../shared/expr.ts';

let scrubKey: string | null = null, showClosed = false;
let filmFit = { key: null as string | null, width: 0, mode: '', cap: 0 }, stopsFit = { key: null as string | null, width: 0 };
const filmCuts = (mode: string, widths: number[]): [string, number][] => widths.map((cap) => [mode, cap]);
const FILM_CUTS = [...filmCuts('compact', [132, 112, 96, 84, 74, 66, 58]), ...filmCuts('compact tight', [84, 74, 66, 58, 50, 44]), ...filmCuts('compact', [50, 44, 38])];

function headline() {
  const v = S.view, r = activeResult(), inv = v.invId ? r.invariants.find((x) => x.id === v.invId) : null;
  if (v.source === 'walk') return { sub: 'You are walking the system by hand.', title: 'Manual walk' };
  if (v.source === 'question') return { sub: 'Where the two readings part ways.', title: inv ? inv.name : 'Open question' };
  if (inv?.counterexample) return { sub: inv.status === 'ambiguous' ? 'A way to break it under one reading.' : 'The shortest way to break it.', title: inv.name };
  return { sub: 'Every state these rules can reach.', title: r.exhaustive ? 'Nothing breaks a guarantee' : r.truncated ? 'Nothing found so far' : `Nothing breaks within ${r.depth} steps` };
}

function guaranteePicker() {
  const withTrace = activeResult().invariants.filter((v) => v.counterexample);
  if (!withTrace.length) return null;
  const current = S.view.source === 'invariant' || S.view.source === 'question' ? S.view.invId : null;
  return h('label', { class: 'pick' }, h('span', { class: 'offscreen' }, 'Guarantee shown'),
    h('select', { id: 'stageInv', onchange: (e) => { if (e.currentTarget.value) selectGuarantee(e.currentTarget.value); } },
      withTrace.some((v) => v.id === current) ? null : h('option', { value: '', selected: true }, 'Show a guarantee…'),
      withTrace.map((v) => h('option', { value: v.id, selected: v.id === current }, v.name))));
}

function readingChips() {
  const q = S.question, hinges = activeResult().invariants.find((v) => v.id === S.view.invId)?.hinges ?? [];
  const rank = (id: string) => (hinges.some((x) => x.id === id) ? 0 : 1);
  const open = openAssumptions().sort((a, b) => rank(a.id) - rank(b.id));
  // Yes/No alone says nothing about a topic like "Late responses after the deadline": spell out the reading on show, and say it is a preview, not an answer.
  return !open.length ? null : h('div', { class: 'readings', id: 'readings', role: 'group', 'aria-label': 'Open questions, each previewed under one reading' },
    h('span', { class: 'readings-k', text: `${open.length > 1 ? 'Open questions' : 'Open question'}, previewing:` }),
    open.map((a) => {
      const shownAs = S.view.world[a.id] === true ? a.yesLabel : a.noLabel;
      return h('div', { class: ['reading', !rank(a.id) && 'hinge'], data: { assumption: a.id }, title: a.question },
        h('span', { class: 'reading-t', text: a.label }),
        h('div', { class: 'miniseg', role: 'group', 'aria-label': `Reading of ${a.label}` },
          ([['Yes', true], ['No', false]] as const).map(([lbl, val]) => btn(lbl, () => (q?.assumptionId === a.id && S.view.source === 'question' ? previewReading(val ? 'yes' : 'no') : setWorld(a.id, val)), {
            class: S.view.world[a.id] === val ? 'on' : null, 'aria-pressed': String(S.view.world[a.id] === val), title: val ? a.yesLabel : a.noLabel,
          }))),
        h('span', { class: 'reading-g', title: shownAs, text: shownAs.replace(/[.\s]+$/, '') }));
    }));
}

function witness(cur: Step, prev: State | null) {
  const { through, offending } = blameStep(cur, prev), pool = activeIR().vars.filter((v) => through.has(v.name));
  const moved = (v: VarDef) => prev !== null && cur.changed.includes(v.name);
  const ordered = [...pool.filter(moved), ...pool.filter((v) => !moved(v))], picked = ordered.slice(0, 2);
  if (picked.length && !picked.some((v) => offending.has(v.name))) {
    const culprit = ordered.find((v) => offending.has(v.name));
    if (culprit) picked[picked.length - 1] = culprit;
  }
  return picked.map((v) => {
    const now = shown(cur.state[v.name], v.unit), name = midSentence(v.label), cls = offending.has(v.name) ? 'delta' : 'fact';
    if (!prev || !moved(v)) return [`${name} ${prev ? 'stays' : 'is'} `, h('span', { class: cls, text: now })];
    const fell = typeof cur.state[v.name] === 'number' && typeof prev[v.name] === 'number' && cur.state[v.name] < prev[v.name];
    return [`${name}${fell ? ' drops' : ''} `, h('span', { class: cls, text: `${shown(prev[v.name], v.unit)} → ${now}` })];
  });
}

function previewed() {
  const q = S.question;
  if (!q || S.view.source !== 'question') return null;
  const yes = S.view.world[q.assumptionId] === true, answer = q.answers.find((a) => a.value === (yes ? 'yes' : 'no'));
  // Gloss the reading in its own words: negating the topic garbles sentences ("no ex parte confirmation is per person").
  const first = String(answer?.label ?? '').split(/[:;]|\.\s/)[0].trim().replace(/\.$/, '');
  const gloss = midSentence(first.length <= 64 ? first : `${first.slice(0, 60).replace(/\s+\S*$/, '')}…`);
  return { word: yes ? 'Yes' : 'No', gloss, label: answer?.label ?? '' };
}

function stageBanner(run: Run, step: number) {
  const cur = run.steps[step], firstBad = run.steps.findIndex((st) => st.violated.length), pv = previewed();
  const cond = pv ? [h('b', { class: 'if', text: `If “${pv.word}”` }), pv.gloss ? h('i', { class: 'if-g', text: ` (${pv.gloss})` }) : null, h('b', { text: ': ' })] : null;
  const GLYPH: Record<string, string> = { bad: '×', ok: '✓', warn: '○' };
  const line = (cls: string, title: string, ...kids: unknown[]) => h('div', { class: `banner ${cls}`, title: [pv?.label, title].filter(Boolean).join('\n') || null },
    h('i', { class: 'banner-g', 'aria-hidden': 'true' }, GLYPH[cls] ?? '✓'), h('p', { class: 'banner-t' }, cond, kids));
  if (cur.violated.length) {
    const ids = [...cur.violated].sort((a, b) => Number(b === S.view.invId) - Number(a === S.view.invId));
    const named = ids.map((id) => {
      const inv = activeIR().invariants.find((v) => v.id === id);
      return inv ? `Violates “${inv.name}”${inv.english && inv.english !== inv.name ? `: ${inv.english}` : ''}` : null;
    }).filter(Boolean);
    const prev = step > 0 ? run.steps[step - 1].state : null, facts = witness(cur, prev);
    const event = step ? cur.actionLabel ?? activeIR().actions.find((a) => a.id === cur.actionId)?.label ?? cur.actionId : 'The initial state';
    return line('bad', named.join('\n'), pv || !step ? null : h('b', { text: `Step ${step}: ` }), h('b', { text: event }),
      facts.length ? [' — ', facts.map((f, i) => [i ? ', ' : '', f])] : null,
      ' ', h('span', { class: 'viol', text: `(violates ${plural(ids.length, 'guarantee')}${pv ? ` under “${pv.word}” preview` : ''})` }), '.');
  }
  if (run.blockedAt !== null) {
    const id = S.view.path[run.blockedAt - 1], act = activeIR().actions.find((a) => a.id === id), last = run.steps.at(-1)!.state;
    const opt = world().sim.options(last).find((o) => o.actionId === id), why = opt && !opt.enabled ? whyBlocked(opt, last) : run.blockedReason ?? 'blocked';
    return line('ok', '', h('b', { text: pv ? 'the scenario cannot continue.' : 'In this reading the scenario cannot continue.' }),
      ` Step ${run.blockedAt} (“${act?.label ?? id}”) cannot happen: ${why[0].toLowerCase()}${why.slice(1)}.`);
  }
  if (firstBad >= 0) return line('warn', '', h('b', { text: `${pv ? 'a' : 'A'} guarantee breaks at step ${firstBad}.` }), ' ', btn('Jump there', () => setStep(firstBad)));
  if (S.view.source === 'question' || S.view.source === 'invariant') return line('ok', '', h('b', { text: pv ? 'no guarantee breaks.' : 'No guarantee breaks in this reading.' }), ' The same steps play out safely.');
  return line('', '', h('b', { text: 'No guarantee breaks on this path.' }),
    run.steps.length > 1 ? '' : canvasMode() === 'all' ? ' Pick an action under Walk manually below, or click any state in the graph.' : ' Pick an action under Walk manually below to start a walk.');
}

function modeSwitch(graph: Graph) {
  const mode = canvasMode();
  const views = [
    activeIR().diagram ? ['map', 'System map', 'Who holds what, and which action moves it'] : null,
    ['trace', 'Step trace', 'This trace on its own, one state per step'],
    graph.nodes.length > 1 ? ['all', graph.truncated ? `First ${MAX_NODES} states` : 'All states', 'Every state these rules can reach, with this trace marked on it'] : null,
  ].filter((v): v is string[] => v !== null);
  return views.length < 2 ? null : h('div', { class: 'modes', role: 'group', 'aria-label': 'How the canvas draws this trace' }, views.map(([id, label, title]) => btn(label, () => setMode(id), {
    id: `mode-${id}`, class: id === mode ? 'on' : null, 'aria-pressed': String(id === mode), title,
  })));
}

function renderStage(run: Run, step: number) {
  const { graph } = world(), mode = canvasMode(), all = mode === 'all', map = mode === 'map';
  const stageEl = requiredElement('stage'), stageHead = requiredElement('stageHead'), avail = (stageEl.clientWidth || 800) - 2;
  const lay = map ? layoutMap(activeIR().diagram!, avail, run.steps) : all ? layoutGraph(graph, run.steps, avail) : layoutTrace(run.steps, avail);
  const head = headline(), cur = run.steps[step];
  const scroll = h('div', { class: 'graph-scroll' }, 'edges' in lay && 'cards' in lay ? drawMap(lay, run, step) : 'byKey' in lay ? drawGraph(lay, run.steps, step) : drawTrace(lay, run.steps, step));
  const tabs = 'byKey' in lay && lay.nodes.some((n) => n.badge), resting = 'byKey' in lay && lay.nodes.some((n) => n.terminal);
  const held = document.activeElement?.closest?.('.modes') ? document.activeElement?.id : null;
  stageHead.classList.toggle('slim', Boolean(S.question) && S.view.source === 'question');
  fill(stageHead,
    h('div', { class: 'stage-title' }, h('h1', { text: head.title }), h('p', { class: 'stage-sub', text: head.sub })),
    h('div', { class: 'stage-tools' }, guaranteePicker(), readingChips(), modeSwitch(graph)));
  fill(stageEl, stageBanner(run, step), scroll,
    map ? null : h('div', { class: 'graph-foot' }, h('span', { class: 'legend' },
      h('i', { class: 'lg cur' }), 'now', h('i', { class: 'lg bad', title: 'A state that violates a guarantee' }), 'violates',
      tabs ? [h('i', { class: 'lg step', title: 'States that share a name carry the step that reaches them' }, '#n'), 'step'] : null,
      resting ? [h('i', { class: 'lg rest', title: 'Nothing more can happen from a resting state' }), 'resting'] : null)));
  stageEl.className = `stage ${cur.violated.length ? 'is-bad' : !run.violations.length && (S.view.source === 'question' || S.view.source === 'invariant') ? 'is-ok' : ''}`;
  focusId(held);
  if ('byKey' in lay) {
    const node = lay.byKey.get(keyOf(cur.state));
    if (node) {
      const reach = (n: LayoutNode) => (n.card ? lay.cw / 2 : n.r) + MX;
      const left = Math.min(...run.steps.slice(0, step + 1).map((st) => lay.byKey.get(keyOf(st.state))).filter((n): n is LayoutNode => Boolean(n)).map((n) => n.x - reach(n)));
      scroll.scrollLeft = Math.max(0, node.x + reach(node) - left <= scroll.clientWidth ? left : node.x - scroll.clientWidth / 2);
    }
  } else if ('legs' in lay && lay.W > scroll.clientWidth) scroll.scrollLeft = Math.max(0, lay.cards[step].cx - scroll.clientWidth / 2);
  bindScrollFade(scroll);
}

function captionFor(run: Run, step: number, solo: boolean) {
  const story = narrate(activeIR(), run.steps)[step], st = run.steps[step], act = st.actionId ? activeIR().actions.find((a) => a.id === st.actionId) : null;
  const count = h('span', { class: ['cap-n', st.violated.length && 'bad'], text: `Step ${step} of ${run.steps.length - 1}` });
  const ref = act?.clauseId ? btn(act.clauseId, () => jumpToClause(act.clauseId), { class: 'ref', title: 'Show the sentence this step comes from' }) : null;
  return solo
    ? h('p', { class: 'cap-line' }, count, h('span', { class: 'cap-body' }, h('strong', { text: story.title }), ref ? [' ', ref] : null,
      story.detail ? [h('span', { class: 'cap-sep', 'aria-hidden': 'true' }, '—'), h('span', { class: 'cap-d', text: story.detail })] : null))
    : [h('div', { class: 'cap-top' }, count, h('strong', { text: story.title }), ref), story.detail ? h('p', { text: story.detail }) : null];
}

function stopForms(name: string) {
  const words = String(name).split(' ').filter(Boolean), width = (text: string) => Math.max(...text.split('\n').map((l) => textW(l, F_TITLE)));
  const forms = [name];
  if (words.length > 1) {
    forms.push(splitTwoLines(name, F_TITLE, 0).join('\n'));
    for (let n = words.length - 1; n > 0; n--) forms.push(`${words.slice(0, n).join(' ')}…`);
  }
  return forms.map((text) => ({ text, w: width(text), lines: text.split('\n').length })).filter((f, i, all) => !i || f.w < Math.min(...all.slice(0, i).map((x) => x.w)));
}

function fitStops(dots: HTMLElement, names: string[]) {
  const btns = [...dots.children].map((li) => li.firstElementChild!), forms = names.map(stopForms), pick = names.map(() => 0), box = dots.getBoundingClientRect();
  const span = (i: number) => {
    const r = btns[i].getBoundingClientRect(), { w } = forms[i][pick[i]];
    return i === 0 ? [r.left, r.left + w] : i === btns.length - 1 ? [r.right - w, r.right] : [(r.left + r.right - w) / 2, (r.left + r.right + w) / 2];
  };
  const shrink = (...ids: number[]) => {
    const [widest] = ids.filter((i) => pick[i] < forms[i].length - 1).sort((a, b) => forms[b][pick[b]].w - forms[a][pick[a]].w);
    if (widest === undefined) return false;
    pick[widest]++;
    return true;
  };
  let fits = dots.scrollWidth <= dots.clientWidth + 1;
  for (let guard = 0; fits && guard < 400; guard++) {
    const spans = btns.map((_, i) => span(i)), out = spans.findIndex(([l, r]) => l < box.left - 1 || r > box.right + 1);
    const clash = spans.findIndex(([, r], i) => i < spans.length - 1 && r + 10 > spans[i + 1][0]);
    if (out < 0 && clash < 0) break;
    fits = out >= 0 ? shrink(out) : shrink(clash, clash + 1);
  }
  btns.forEach((b, i) => { b.querySelector('.dot-n')!.textContent = fits ? forms[i][pick[i]].text : ''; });
  dots.classList.toggle('bare', !fits);
  dots.classList.toggle('two', fits && forms.some((f, i) => f[pick[i]].lines > 1));
}

const centerChild = (parent: HTMLElement, step: number) => {
  const now = parent.children[step] as HTMLElement | undefined;
  if (now) parent.scrollLeft = Math.max(0, now.offsetLeft - (parent.clientWidth - now.offsetWidth) / 2);
};
const markStepBtn = (b: Element, base: string, i: number, at: number, bad: boolean) => {
  b.className = [base, i < at && 'past', i === at && 'now', bad && 'bad'].filter(Boolean).join(' ');
  if (i === at) b.setAttribute('aria-current', 'step');
  else b.removeAttribute('aria-current');
};

function renderScrub(run: Run, step: number) {
  const n = run.steps.length - 1, mode = canvasMode(), solo = mode === 'trace', dots = mode === 'map';
  const key = `${S.specId}|${configSig(activeIR())}|${S.view.path.join(',')}|${JSON.stringify(S.view.world)}|${n}|${mode}`;
  const el = requiredElement('scrub'), actions = actionMap();
  const names = run.steps.map((st, i) => (i === 0 ? 'Start' : shortLabel(actions.get(st.actionId ?? ''), st.actionLabel ?? st.actionId ?? '')));
  if (key !== scrubKey || !el.firstChild) {
    const held = heldId(el);
    scrubKey = key;
    const ctl = (id: string, label: string, glyph: string, fn: () => void) => btn(glyph, fn, { class: 'ctl', id, 'aria-label': label, title: label });
    const stepMeta = (st: Step, i: number) => {
      const full = i === 0 ? 'Start' : st.actionLabel ?? st.actionId;
      return {
        'aria-label': `Step ${i}: ${full}${st.violated.length ? ' (violates a guarantee)' : ''}`,
        title: `Step ${i}: ${full}${st.violated.length ? `\nViolates: ${st.violated.map(invName).join(', ')}` : ''}`,
      };
    };
    const strip = dots
      ? h('ol', { class: 'dots', id: 'dots', 'aria-label': 'Steps of this trace' }, run.steps.map((st, i) => h('li', null, btn([
        String(i), st.violated.length ? h('span', { class: 'dot-x', 'aria-hidden': 'true' }, '×') : null, h('span', { class: 'dot-n', 'aria-hidden': 'true', data: { name: names[i] } }),
      ], () => setStep(i), { class: 'dot', ...stepMeta(st, i) }))))
      : h('ol', { class: 'film', id: 'film', hidden: solo, 'aria-label': 'Steps of this trace' }, run.steps.map((st, i) => h('li', null, btn([
        h('span', { class: 'fs-n', text: String(i) }), h('span', { class: 'fs-t', text: names[i] }), st.violated.length ? h('span', { class: 'fs-x', 'aria-hidden': 'true' }, '✕') : null,
      ], () => setStep(i), { class: 'fstep', ...stepMeta(st, i) }))));
    const caption = h('div', { class: 'caption', id: 'caption', 'aria-live': 'polite' });
    el.classList.toggle('solo', solo);
    el.classList.toggle('map', dots);
    fill(el,
      h('div', { class: 'scrub-row' },
        h('div', { class: 'ctls' },
          ctl('prevBtn', 'Previous step (←)', '‹', () => stepBy(-1)),
          btn('', togglePlay, { class: 'ctl play', id: 'playBtn', 'aria-label': 'Play the trace', title: 'Play the trace' }),
          ctl('nextBtn', 'Next step (→)', '›', () => stepBy(1))),
        strip, solo ? caption : null),
      solo ? null : caption);
    focusId(held);
    stopsFit = { key: null, width: 0 };
  }
  ($('prevBtn') as HTMLButtonElement).disabled = step === 0;
  ($('nextBtn') as HTMLButtonElement).disabled = step === n;
  const playBtn = requiredElement('playBtn') as HTMLButtonElement;
  playBtn.disabled = n === 0;
  playBtn.classList.toggle('playing', S.playing);
  fill(requiredElement('caption'), captionFor(run, step, solo || dots));
  if (dots) {
    const dotsEl = requiredElement('dots');
    [...dotsEl.children].forEach((li, i) => {
      li.className = i <= step ? 'past' : '';
      markStepBtn(li.firstElementChild!, 'dot', i, step, run.steps[i].violated.length > 0);
    });
    if (stopsFit.key !== key || stopsFit.width !== dotsEl.clientWidth) {
      stopsFit = { key, width: dotsEl.clientWidth };
      fitStops(dotsEl, names);
    }
    return centerChild(dotsEl, step);
  }
  if (solo) return;
  const film = requiredElement('film');
  const mark = (at: number, m = filmFit.mode, cap = filmFit.cap) => [...film.children].forEach((li, i) => {
    const b = li.firstElementChild!, now = i === at;
    markStepBtn(b, 'fstep', i, at, run.steps[i].violated.length > 0);
    const limit = !cap || m.includes('nums') ? 0 : now ? (m.includes('tight') ? Math.max(cap, 104) : 0) : cap;
    b.children[1].textContent = limit ? wholeWords(names[i], now ? F_PILL : F_FILM, limit) : names[i];
  });
  if (filmFit.key !== key || filmFit.width !== film.clientWidth) {
    const fitsAll = (m: string, cap = 0) => {
      film.className = `film ${m}`;
      return run.steps.every((_, i) => {
        mark(i, m, cap);
        return (!cap || [...film.children].every((li) => li.firstElementChild!.children[1].textContent)) && film.scrollWidth <= film.clientWidth + 1;
      });
    };
    const whole = ['', 'tight'].find((m) => fitsAll(m)), cut = whole === undefined ? FILM_CUTS.find(([m, cap]) => fitsAll(m, cap)) : null;
    filmFit = { key, width: film.clientWidth, cap: cut?.[1] ?? 0, mode: whole ?? cut?.[0] ?? ['nums', 'nums tight'].find((m) => fitsAll(m)) ?? 'nums tight' };
  }
  film.className = `film ${filmFit.mode}`;
  mark(step);
  centerChild(film, step);
  bindScrollFade(film);
}

function whyBlocked(option: Option, state: State) {
  const vars = varMap();
  if (option.blocked === 'domain') {
    const v = vars.get(String(option.reason).match(/would push (\S+)/)?.[1] ?? '');
    return v ? `Would push ${midSentence(v.label)} out of its range` : 'Would push a value out of its range';
  }
  const fallback = 'Requires another state first', act = option.blocked === 'guard' ? activeIR().actions.find((a) => a.id === option.actionId) : null;
  if (!act) return fallback;
  const env = envAt(state), stateVar = (node: Expression) => (node.t === 'id' ? vars.get(node.name) : undefined);
  const lit = (node: Expression) => (node.t === 'str' || node.t === 'num' || node.t === 'bool' ? node.v : node.t === 'un' && node.op === '-' && node.a.t === 'num' ? -node.a.v : undefined);
  try {
    const failing = topConjuncts(parse(act.guardExpr)).find((c) => evaluate(c, env) !== true);
    if (!failing) return fallback;
    const ids = [...identifiers(failing)];
    if (!ids.some((id) => vars.has(id))) return ids.some((id) => activeIR().assumptions.some((a) => a.id === id)) ? 'Ruled out in this reading of the spec' : 'Ruled out by the spec’s current values';
    if (stateVar(failing)) return `Needs ${midSentence(stateVar(failing)!.label)} to be yes`;
    if (failing.t === 'un' && failing.op === '!' && stateVar(failing.a)) return `Needs ${midSentence(stateVar(failing.a)!.label)} to be no`;
    if (failing.t === 'bin') {
      const flip: Record<string, string> = { '<': '>', '<=': '>=', '>': '<', '>=': '<=', '==': '==', '!=': '!=' };
      const [v, other, op] = stateVar(failing.a) ? [stateVar(failing.a), failing.b, failing.op] : [stateVar(failing.b), failing.a, flip[failing.op]];
      const words = ({ '==': 'to be', '!=': 'to be other than', '<': 'below', '<=': 'at most', '>': 'above', '>=': 'at least' } as Record<string, string>)[op];
      if (v && words) {
        const target = lit(other) ?? evaluate(other, env);
        if (['string', 'number', 'boolean'].includes(typeof target)) return `Needs ${midSentence(v.label)} ${words} ${shown(target, v.unit)}`;
      }
    }
  } catch (err) {
    if (!(err instanceof ExprError)) throw err;
  }
  return fallback;
}

function renderDock(run: Run, step: number) {
  const { sim } = world(), cur = run.steps[step], prev = step > 0 ? run.steps[step - 1].state : null;
  const moved = (v: VarDef) => prev !== null && cur.changed.includes(v.name), broken = new Map<string, string[]>();
  for (const id of cur.violated) {
    const inv = activeIR().invariants.find((v) => v.id === id);
    if (inv) for (const n of blame(inv, cur, prev).offending) mapPush(broken, n, inv.name);
  }
  const rows = activeIR().vars.map((v) => {
    const off = broken.has(v.name);
    return h('tr', { class: [moved(v) && 'chg', off && 'off'], title: off ? `${v.name}\nViolates ${broken.get(v.name)!.map((n) => `“${n}”`).join(', ')}` : v.name },
      h('th', { scope: 'row' }, h('span', { text: v.label }), h('code', { text: v.name })),
      h('td', { class: 'before', text: prev ? shown(prev[v.name], v.unit) : '—' }),
      h('td', { class: 'after' }, shown(cur.state[v.name], v.unit), off ? h('i', { class: 'off-mark', role: 'img', 'aria-label': 'violates a guarantee', text: '×' }) : null));
  });
  const changed = activeIR().vars.filter(moved).length, options = sim.options(cur.state);
  const enabled = options.filter((o) => o.enabled), closed = options.filter((o) => !o.enabled), byName = varMap();
  const preview = (o: Extract<Option, { enabled: true }>) => (o.changed.length ? h('span', { class: 'ev-d' },
    o.changed.slice(0, 3).map((nm) => {
      const v = byName.get(nm)!;
      return [h('span', { class: 'ev-k', text: v.label }), h('span', { class: 'ev-v' }, shown(cur.state[nm], v.unit), h('i', { 'aria-label': 'becomes', text: '→' }), h('b', { text: shown(o.next[nm], v.unit) }))];
    }),
    o.changed.length > 3 ? h('span', { class: 'ev-k ev-more', text: `and ${plural(o.changed.length - 3, 'more value')}` }) : null) : h('span', { text: 'no change' }));
  const picked = (o: Option) => S.sel && activeIR().actions.find((a) => a.id === o.actionId)?.clauseId === S.sel;
  const taken = S.view.path[step], rewinds = step < run.steps.length - 1;
  const canReturn = S.view.source === 'walk' && (S.question || activeResult().invariants.some((v) => v.counterexample));
  const canRestart = step > 0 || (S.view.source === 'walk' && S.view.path.length > 0);
  const el = requiredElement('dock'), dockTab = S.dockTab, held = heldId(el), open = (id: string) => { if (setDockTab(id)) focusId(`tab-${id}`); };
  const tab = (id: string, label: string, count: string | number, title: string) => btn([label, h('span', { text: `(${count})` })], () => open(id), {
    class: 'dock-tab', id: `tab-${id}`, role: 'tab', 'aria-selected': String(dockTab === id), 'aria-controls': 'dockPanel', tabindex: dockTab === id ? '0' : '-1', title,
    onkeydown: (e: KeyboardEvent) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      e.preventDefault();
      e.stopPropagation();
      open(id === 'diff' ? 'walk' : 'diff');
    },
  });

  fill(el, h('section', { class: 'dockcard' },
    h('div', { class: 'dock-head' },
      h('div', { class: 'dock-tabs', role: 'tablist', 'aria-label': 'This step' },
        tab('diff', 'State diff', changed, step ? `What step ${step} changed: ${cur.changed.length ? plural(changed, 'value') : 'nothing'}` : 'The initial state: nothing has changed yet'),
        tab('walk', 'Walk manually', enabled.length ? `${enabled.length} enabled` : 'resting', enabled.length ? `Drive the system yourself: ${plural(enabled.length, 'action')} can happen from here` : 'Nothing more can happen from here')),
      h('div', { class: 'dock-links' },
        canRestart ? lk('Restart', restartWalk, { id: 'dockRestart', title: 'Restart from the initial state' }) : null,
        canReturn ? lk('Back to the counterexample', backToTrace, { id: 'dockBack' }) : null)),
    h('div', { class: ['dock-body', dockTab], id: 'dockPanel', role: 'tabpanel', 'aria-labelledby': `tab-${dockTab}` }, dockTab === 'walk' ? [
      enabled.length ? h('div', { class: 'evs' }, enabled.map((o) => btn([h('b', { text: o.label }), preview(o)], () => walk(o.actionId), { class: ['ev', 'on', o.actionId === taken && rewinds && 'taken', picked(o) && 'sel'] }))) : h('p', { class: 'hint rest' }, 'Nothing more can happen from here.'),
      enabled.length && rewinds ? h('p', { class: 'hint' }, `Taking an action here replaces the path after step ${step}.`) : null,
      closed.length ? h('details', { class: 'ev-closed', open: showClosed, ontoggle: (e) => { showClosed = e.currentTarget.open; } },
        h('summary', null, `${closed.length} unavailable here`),
        h('ul', { class: 'evs' }, closed.map((o) => h('li', { class: ['ev', 'off', picked(o) && 'sel'] }, h('b', { text: o.label }), h('span', { text: whyBlocked(o, cur.state) }))))) : null,
    ] : h('table', { class: 'diff' },
      h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'Variable'), h('th', { scope: 'col' }, 'Before'), h('th', { scope: 'col' }, 'After'))),
      h('tbody', null, rows)))));
  focusId(held);
}

export const renderDockPanel = () => { if (S.result?.ok && S.run) renderDock(S.run, Math.min(S.view.step, S.run.steps.length - 1)); };

export function renderCanvas() {
  if (!S.result?.ok || !S.run) {
    requiredElement('stageHead').classList.remove('slim');
    fill(requiredElement('stageHead'), h('div', { class: 'stage-title' }, h('h1', { text: 'Nothing to draw' })));
    fill(requiredElement('stage'), h('div', { class: 'banner bad' }, h('i', { class: 'banner-g', 'aria-hidden': 'true' }, '×'), h('p', { class: 'banner-t' }, h('b', { text: 'These rules could not be checked.' }))));
    fill(requiredElement('scrub'));
    fill(requiredElement('dock'));
    scrubKey = null;
    return;
  }
  const step = Math.min(S.view.step, S.run.steps.length - 1);
  renderStage(S.run, step);
  renderScrub(S.run, step);
  renderDock(S.run, step);
}
