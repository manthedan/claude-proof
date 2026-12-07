import {
  S, activeResult, selectGuarantee, openAssumptions, setWorld, activeIR, setStep, canvasMode, setMode,
  jumpToClause, configSig, stepBy, togglePlay, setDockTab, walk, restartWalk, backToTrace,
} from './state.ts';
import { h, plural, requiredElement, fill, $ } from './dom.ts';
import {
  type Step, type State, shown, type Run, world, type Graph, MAX_NODES, keyOf, MX, textW, F_STOP,
  shortLabel, invName, wholeWords, F_FILM_NOW, F_FILM, type Option,
} from './view-canvas-common.ts';
import { blameStep, envAt, blame } from './blame.ts';
import type { VarDef } from '../shared/types.ts';
import { layoutMap, drawMap } from './view-system-map.ts';
import { layoutGraph, drawGraph, type LayoutNode } from './view-state-graph.ts';
import { layoutTrace, drawTrace } from './view-step-trace.ts';
import { topConjuncts, narrate } from '../shared/solver.ts';
import { type Expression, parse, evaluate, identifiers, ExprError } from '../shared/expr.ts';
let scrubKey: string | null = null;
let filmFit = { key: null as string | null, width: 0, mode: '', cap: 0 };
// Progressive filmstrip label truncation modes: [cssClass, maxLabelPx] ordered widest to tightest.
const filmCuts = (mode: string, widths: number[]): [string, number][] => widths.map((cap) => [mode, cap]);
const FILM_CUTS = [
  ...filmCuts('compact', [132, 112, 96, 84, 74, 66, 58]),
  ...filmCuts('compact tight', [84, 74, 66, 58, 50, 44]),
  ...filmCuts('compact', [50, 44, 38]),
];
let showClosed = false;
let stopsFit = { key: null as string | null, width: 0 };

function headline() {
  const v = S.view;
  const inv = v.invId ? activeResult().invariants.find((x) => x.id === v.invId) : null;
  if (v.source === 'walk') return { sub: 'You are walking the system by hand.', title: 'Manual walk' };
  if (v.source === 'question') return { sub: 'Where the two readings part ways.', title: inv ? inv.name : 'Open question' };
  if (inv?.counterexample) return { sub: inv.status === 'ambiguous' ? 'A way to break it under one reading.' : 'The shortest way to break it.', title: inv.name };
  // "Exists" is a claim about every reachable state; a search that stopped early can only say what it found.
  return { sub: 'Every state these rules can reach.', title: activeResult().exhaustive ? 'Nothing breaks a guarantee' : activeResult().truncated ? 'Nothing found so far' : `Nothing breaks within ${activeResult().depth} steps` };
}

/** Which guarantee's shortest failure is drawn; the ones with nothing to draw are left out. */
function guaranteePicker() {
  const withTrace = activeResult().invariants.filter((v) => v.counterexample);
  if (!withTrace.length) return null;
  const current = S.view.source === 'invariant' || S.view.source === 'question' ? S.view.invId : null;
  const listed = withTrace.some((v) => v.id === current);
  return h('label', { class: 'pick' }, h('span', { class: 'offscreen' }, 'Guarantee shown'),
    h('select', { id: 'stageInv', onchange: (e) => { if (e.currentTarget.value) selectGuarantee(e.currentTarget.value); } },
      listed ? null : h('option', { value: '', selected: true }, 'Show a guarantee…'),
      withTrace.map((v) => h('option', { value: v.id, selected: v.id === current }, v.name))));
}

function readingChips() {
  // The question card already switches the reading it asks about; no second control for it here.
  const open = openAssumptions().filter((a) => a.id !== S.question?.assumptionId);
  if (!open.length) return null;
  return h('div', { class: 'readings' }, open.map((a) => h('div', { class: 'reading', title: a.question },
    h('span', { text: a.label }),
    h('div', { class: 'miniseg', role: 'group', 'aria-label': `Reading of ${a.label}` },
      h('button', { type: 'button', class: S.view.world[a.id] === true ? 'on' : null, 'aria-pressed': String(S.view.world[a.id] === true), onclick: () => setWorld(a.id, true) }, 'Yes'),
      h('button', { type: 'button', class: S.view.world[a.id] === false ? 'on' : null, 'aria-pressed': String(S.view.world[a.id] === false), onclick: () => setWorld(a.id, false) }, 'No')))));
}

/** A label read mid-sentence: "Order status" loses its capital, an acronym keeps it. */
const midSentence = (text: string) => (/^[A-Z][a-z]/.test(text) ? text[0].toLowerCase() + text.slice(1) : text);

/**
 * What a failing step did, in the spec's own names: the values its violated guarantees are
 * violated through (see blame.ts), those the step changed first. A changed value reads before →
 * after ("drops" when a number fell); one the step left alone reads as what it still is. Only the
 * value that is itself forbidden wears the violation colour; what merely set the failure off is
 * plain ink. Nothing here knows a preset: it is read off the trace and the guarantees' conditions.
 */
function witness(cur: Step, prev: State | null) {
  const { through, offending } = blameStep(cur, prev);
  const pool = activeIR().vars.filter((v) => through.has(v.name));
  const moved = (v: VarDef) => prev !== null && cur.changed.includes(v.name);
  // Two facts at most, and the forbidden value is always one of them.
  const ordered = [...pool.filter(moved), ...pool.filter((v) => !moved(v))];
  const picked = ordered.slice(0, 2);
  if (picked.length && !picked.some((v) => offending.has(v.name))) {
    const culprit = ordered.find((v) => offending.has(v.name));
    if (culprit) picked[picked.length - 1] = culprit;
  }
  return picked.map((v) => {
    const now = shown(cur.state[v.name], v.unit);
    const name = midSentence(v.label);
    const cls = offending.has(v.name) ? 'delta' : 'fact';
    if (!prev || !moved(v)) return [`${name} ${prev ? 'stays' : 'is'} `, h('span', { class: cls, text: now })];
    const fell = typeof cur.state[v.name] === 'number' && typeof prev[v.name] === 'number' && cur.state[v.name] < prev[v.name];
    return [`${name}${fell ? ' drops' : ''} `, h('span', { class: cls, text: `${shown(prev![v.name], v.unit)} → ${now}` })];
  });
}

/**
 * While an answer to the open question is being previewed, everything on the canvas is true only
 * under that answer, and the banner says so first: If “No” (no promo clawback on refund): …
 * The gloss is the assumption's own label where that is a plain noun phrase, else the opening
 * clause of the answer; an answer with neither in a few words goes without.
 */
function previewed() {
  const q = S.question;
  if (!q || S.view.source !== 'question') return null;
  const yes = S.view.world[q.assumptionId] === true;
  const answer = q.answers.find((a) => a.value === (yes ? 'yes' : 'no'));
  const lower = (text: string) => (/^[A-Z][a-z]/.test(text) ? text[0].toLowerCase() + text.slice(1) : text);
  const topic = String(activeIR().assumptions.find((a) => a.id === q.assumptionId)?.label ?? '').trim();
  const clause = String(answer?.label ?? '').split(/[:;]/)[0].trim().replace(/\.$/, '');
  const isPhrase = topic && !/\?$/.test(topic) && !/^(?:is|are|does|do|did|must|should|can|may|will|has|have|when|if)\b/i.test(topic);
  const gloss = isPhrase && topic.length <= 36 ? `${yes ? '' : 'no '}${lower(topic)}` : clause && clause !== answer?.label?.replace(/\.$/, '') && clause.length <= 44 ? lower(clause) : '';
  return { word: yes ? 'Yes' : 'No', gloss, label: answer?.label ?? '' };
}

function stageBanner(run: Run, step: number) {
  const cur = run.steps[step];
  const firstBad = run.steps.findIndex((st) => st.violated.length);
  const pv = previewed();
  // The condition comes first and in its own voice, then the finding it qualifies.
  const cond = pv ? [h('b', { class: 'if', text: `If “${pv.word}”` }), pv.gloss ? h('i', { class: 'if-g', text: ` (${pv.gloss})` }) : null, h('b', { text: ': ' })] : null;
  // Every finding is led by its mark, so no banner says what it found by colour alone.
  const GLYPH: Record<string, string> = { bad: '×', ok: '✓', warn: '○' };
  const line = (cls: string, title: string, ...kids: unknown[]) => h('div', { class: `banner ${cls}`, title: [pv?.label, title].filter(Boolean).join('\n') || null },
    h('i', { class: 'banner-g', 'aria-hidden': 'true' }, GLYPH[cls] ?? '✓'), h('p', { class: 'banner-t' }, cond, kids));
  if (cur.violated.length) {
    // The mechanism, not the titles: what happened at this step, the values that came out wrong,
    // and how many guarantees that violates. Which ones is on their cards in the right pane (and
    // in this banner's tooltip), so nothing is said twice on screen.
    const ids = [...cur.violated].sort((a, b) => Number(b === S.view.invId) - Number(a === S.view.invId));
    const named = ids.map((id) => { const inv = activeIR().invariants.find((v) => v.id === id); return inv ? `Violates “${inv.name}”${inv.english && inv.english !== inv.name ? `: ${inv.english}` : ''}` : null; }).filter(Boolean);
    const prev = step > 0 ? run.steps[step - 1].state : null;
    const event = step ? cur.actionLabel ?? activeIR().actions.find((a) => a.id === cur.actionId)?.label ?? cur.actionId : 'The initial state';
    const facts = witness(cur, prev);
    return line('bad', named.join('\n'),
      pv || !step ? null : h('b', { text: `Step ${step}: ` }),
      h('b', { text: event }),
      facts.length ? [' — ', facts.map((f, i) => [i ? ', ' : '', f])] : null,
      // Under a previewed answer the count is of this reading alone; the right pane counts across all of them.
      ' ', h('span', { class: 'viol', text: `(violates ${plural(ids.length, 'guarantee')}${pv ? ` under “${pv.word}” preview` : ''})` }), '.');
  }
  if (run.blockedAt !== null) {
    const id = S.view.path[run.blockedAt - 1];
    const act = activeIR().actions.find((a) => a.id === id);
    const last = run.steps[run.steps.length - 1].state;
    const opt = world().sim.options(last).find((o) => o.actionId === id);
    const why = opt && !opt.enabled ? whyBlocked(opt, last) : run.blockedReason ?? 'blocked';
    return line('ok', '', h('b', { text: pv ? 'the scenario cannot continue.' : 'In this reading the scenario cannot continue.' }),
      ` Step ${run.blockedAt} (“${act?.label ?? id}”) cannot happen: ${why[0].toLowerCase()}${why.slice(1)}.`);
  }
  if (firstBad >= 0) {
    return line('warn', '', h('b', { text: `${pv ? 'a' : 'A'} guarantee is violated at step ${firstBad}.` }), ' ',
      h('button', { type: 'button', onclick: () => setStep(firstBad) }, 'Jump there'));
  }
  if (S.view.source === 'question' || S.view.source === 'invariant') {
    return line('ok', '', h('b', { text: pv ? 'no guarantee is violated.' : 'No guarantee is violated in this reading.' }), ' The same steps play out safely.');
  }
  return line('', '', h('b', { text: 'No guarantee is violated on this path.' }),
    run.steps.length > 1 ? '' : canvasMode() === 'all' ? ' Take an action below, or click any state in the graph to travel there.' : ' Take an action below to start a walk.');
}

/**
 * The three ways to look at one trace, side by side in the heading: on the spec's own system map
 * (only when the IR carries a diagram), as one card per step, or marked on every explored state.
 */
function modeSwitch(graph: Graph) {
  const mode = canvasMode();
  const size = graph.truncated ? `First ${MAX_NODES} states` : 'All states';
  const views = [
    activeIR().diagram ? ['map', 'System map', 'Who holds what, and which action moves it'] : null,
    ['trace', 'Step trace', 'This trace on its own, one state per step'],
    graph.nodes.length > 1 ? ['all', size, 'Every state these rules can reach, with this trace marked on it'] : null,
  ].filter(view => view !== null);
  if (views.length < 2) return null;
  return h('div', { class: 'modes', role: 'group', 'aria-label': 'How the canvas draws this trace' }, views.map(([id, label, title]) => h('button', {
    id: `mode-${id}`, type: 'button', class: id === mode ? 'on' : null, 'aria-pressed': String(id === mode), title, onclick: () => setMode(id),
  }, label)));
}

function renderStage(run: Run, step: number) {
  const { graph } = world();
  const mode = canvasMode();
  const all = mode === 'all';
  const map = mode === 'map';
  const avail = (requiredElement('stage').clientWidth || 800) - 2;
  const lay = map ? layoutMap(activeIR().diagram!, avail, run.steps) : all ? layoutGraph(graph, run.steps, avail) : layoutTrace(run.steps, avail);
  const head = headline();
  const cur = run.steps[step];
  const bad = cur.violated.length > 0;
  const clean = !run.violations.length && (S.view.source === 'question' || S.view.source === 'invariant');
  const scroll = h('div', { class: 'graph-scroll' }, 'edges' in lay && 'cards' in lay ? drawMap(lay, run, step) : 'byKey' in lay ? drawGraph(lay, run.steps, step) : drawTrace(lay, run.steps, step));
  const tabs = 'byKey' in lay && lay.nodes.some((n) => n.badge);
  const resting = 'byKey' in lay && lay.nodes.some((n) => n.terminal);
  const held = document.activeElement?.closest?.('.modes') ? document.activeElement?.id : null;
  requiredElement('stageHead').classList.toggle('slim', Boolean(S.question) && S.view.source === 'question');
  fill(requiredElement('stageHead'),
    h('div', { class: 'stage-title' }, h('h1', { text: head.title }), h('p', { class: 'stage-sub', text: head.sub })),
    h('div', { class: 'stage-tools' }, guaranteePicker(), readingChips(), modeSwitch(graph)));
  fill(requiredElement('stage'),
    stageBanner(run, step),
    scroll,
    map ? null : h('div', { class: 'graph-foot' },
      h('span', { class: 'legend' },
        h('i', { class: 'lg cur' }), 'now',
        h('i', { class: 'lg bad', title: 'A state that violates a guarantee' }), 'violates',
        tabs ? [h('i', { class: 'lg step', title: 'States that share a name carry the step that reaches them' }, '#n'), 'step'] : null,
        resting ? [h('i', { class: 'lg rest', title: 'Nothing more can happen from a resting state' }), 'resting'] : null)),
  );
  requiredElement('stage').className = `stage ${bad ? 'is-bad' : clean ? 'is-ok' : ''}`;
  if (held) $(held)?.focus({ preventScroll: true });
  // A drawing wider than the canvas opens on the story so far: the whole path up to this step
  // when that fits, otherwise this step in the middle. The cut edge fades instead of ending.
  if ('byKey' in lay) {
    const node = lay.byKey.get(keyOf(cur.state));
    if (node) {
      const reach = (n: LayoutNode) => (n.card ? lay.cw / 2 : n.r) + MX;
      const left = Math.min(...run.steps.slice(0, step + 1).map((st) => lay.byKey.get(keyOf(st.state))).filter(n => n !== undefined).map((n) => n.x - reach(n)));
      const fits = node.x + reach(node) - left <= scroll.clientWidth;
      scroll.scrollLeft = Math.max(0, fits ? left : node.x - scroll.clientWidth / 2);
    }
  } else if ('legs' in lay && lay.W > scroll.clientWidth) {
    scroll.scrollLeft = Math.max(0, lay.cards[step].cx - scroll.clientWidth / 2);
  }
  const edges = () => {
    scroll.classList.toggle('more-l', scroll.scrollLeft > 2);
    scroll.classList.toggle('more-r', scroll.scrollLeft + scroll.clientWidth < scroll.scrollWidth - 2);
  };
  scroll.onscroll = edges;
  edges();
}

/**
 * What happened at this step, in words. What it changed is said once, in the state table right below.
 * Beside the transport of the trace view, and under the numbered track of the system map, it is
 * one running sentence (step, event, clause, what it did); under the filmstrip of the whole
 * graph, a heading and a paragraph.
 */
function captionFor(run: Run, step: number, solo: boolean) {
  const story = narrate(activeIR(), run.steps)[step];
  const st = run.steps[step];
  const act = st.actionId ? activeIR().actions.find((a) => a.id === st.actionId) : null;
  const count = h('span', { class: ['cap-n', st.violated.length && 'bad'], text: `Step ${step} of ${run.steps.length - 1}` });
  const ref = act?.clauseId ? h('button', { class: 'ref', type: 'button', title: 'Show the sentence this step comes from', onclick: () => jumpToClause(act.clauseId) }, act.clauseId) : null;
  if (solo) {
    // The badge has a column of its own: when the sentence wraps, its second line starts under its first word.
    return h('p', { class: 'cap-line' }, count, h('span', { class: 'cap-body' }, h('strong', { text: story.title }), ref ? [' ', ref] : null,
      story.detail ? [h('span', { class: 'cap-sep', 'aria-hidden': 'true' }, '—'), h('span', { class: 'cap-d', text: story.detail })] : null));
  }
  return [
    h('div', { class: 'cap-top' }, count, h('strong', { text: story.title }), ref),
    story.detail ? h('p', { text: story.detail }) : null,
  ];
}

/**
 * The ways to write a stop's name under its dot, best first: whole on one line, whole on two lines
 * (as even as its words allow), then fewer whole words. Never part of a word.
 */
function stopForms(name: string) {
  const words = String(name).split(' ').filter(Boolean);
  const width = (text: string) => Math.max(...text.split('\n').map((l) => textW(l, F_STOP)));
  const forms = [name];
  if (words.length > 1) {
    const halves = words.slice(1).map((_, k) => `${words.slice(0, k + 1).join(' ')}\n${words.slice(k + 1).join(' ')}`);
    forms.push(halves.sort((a, b) => width(a) - width(b))[0]);
    for (let n = words.length - 1; n > 0; n--) forms.push(`${words.slice(0, n).join(' ')}…`);
  }
  // Each form in turn must be narrower than the one before it, or it is no help.
  return forms.map((text) => ({ text, w: width(text), lines: text.split('\n').length })).filter((f, i, all) => !i || f.w < Math.min(...all.slice(0, i).map((x) => x.w)));
}

/**
 * Name every stop of the track. Each name hangs under its dot (the first and the last from the
 * track's own ends) and takes the first of its forms that keeps clear air to its neighbours;
 * where two names meet, the wider one gives way. A track too crowded for even one word a stop
 * shows numbers alone: the names are then in each stop's tooltip and in the caption.
 */
function fitStops(dots: HTMLElement, names: string[]) {
  const btns = [...dots.children].map((li) => li.firstElementChild!);
  const forms = names.map(stopForms);
  const pick = names.map(() => 0);
  const box = dots.getBoundingClientRect();
  const AIR = 10;
  const span = (i: number) => {
    const r = btns[i].getBoundingClientRect();
    const { w } = forms[i][pick[i]];
    if (i === 0) return [r.left, r.left + w];
    if (i === btns.length - 1) return [r.right - w, r.right];
    return [(r.left + r.right - w) / 2, (r.left + r.right + w) / 2];
  };
  const shrink = (...ids: number[]) => {
    const [widest] = ids.filter((i) => pick[i] < forms[i].length - 1).sort((a, b) => forms[b][pick[b]].w - forms[a][pick[a]].w);
    if (widest === undefined) return false;
    pick[widest]++;
    return true;
  };
  let fits = dots.scrollWidth <= dots.clientWidth + 1;
  for (let guard = 0; fits && guard < 400; guard++) {
    const spans = btns.map((_, i) => span(i));
    const out = spans.findIndex(([l, r]) => l < box.left - 1 || r > box.right + 1);
    const clash = spans.findIndex(([, r], i) => i < spans.length - 1 && r + AIR > spans[i + 1][0]);
    if (out < 0 && clash < 0) break;
    fits = out >= 0 ? shrink(out) : shrink(clash, clash + 1);
  }
  btns.forEach((b, i) => { b.querySelector('.dot-n')!.textContent = fits ? forms[i][pick[i]].text : ''; });
  dots.classList.toggle('bare', !fits);
  dots.classList.toggle('two', fits && forms.some((f, i) => f[pick[i]].lines > 1));
}

function renderScrub(run: Run, step: number) {
  const n = run.steps.length - 1;
  // The trace view already names every step on its cards, so it gets the transport and the
  // caption on one bar. The system map has no step cards: it gets a track of named stops to scrub
  // along. The filmstrip belongs to the whole graph, where the steps are scattered.
  const mode = canvasMode();
  const solo = mode === 'trace';
  const dots = mode === 'map';
  const key = `${S.specId}|${configSig(activeIR())}|${S.view.path.join(',')}|${JSON.stringify(S.view.world)}|${n}|${mode}`;
  const el = requiredElement('scrub');
  const actions = new Map(activeIR().actions.map((a) => [a.id, a]));
  // The same short name the rail gives the step; the whole sentence is in the caption below and the tooltip.
  const names = run.steps.map((st, i: number) => (i === 0 ? 'Start' : shortLabel(actions.get(st.actionId ?? ''), st.actionLabel ?? st.actionId ?? '')));
  if (key !== scrubKey || !el.firstChild) {
    // A redraw must not take the keyboard's place on the transport with it.
    const held = el.contains(document.activeElement) ? document.activeElement?.id : null;
    scrubKey = key;
    const ctl = (id: string, label: string, glyph: string, fn: () => void) => h('button', { class: 'ctl', id, type: 'button', 'aria-label': label, title: label, onclick: fn }, glyph);
    const track = dots ? h('ol', { class: 'dots', id: 'dots', 'aria-label': 'Steps of this trace' }, run.steps.map((st, i: number) => {
      const full = i === 0 ? 'Start' : st.actionLabel ?? st.actionId;
      return h('li', null, h('button', {
        class: 'dot', type: 'button', 'aria-label': `Step ${i}: ${full}${st.violated.length ? ' (violates a guarantee)' : ''}`,
        title: `Step ${i}: ${full}${st.violated.length ? `\nViolates: ${st.violated.map(invName).join(', ')}` : ''}`, onclick: () => setStep(i),
      }, String(i), st.violated.length ? h('span', { class: 'dot-x', 'aria-hidden': 'true' }, '×') : null,
      h('span', { class: 'dot-n', 'aria-hidden': 'true', data: { name: names[i] } })));
    })) : null;
    const film = dots ? null : h('ol', { class: 'film', id: 'film', hidden: solo, 'aria-label': 'Steps of this trace' }, run.steps.map((st, i: number) => {
      const full = i === 0 ? 'Start' : st.actionLabel ?? st.actionId;
      return h('li', null, h('button', {
        class: 'fstep', type: 'button', 'aria-label': `Step ${i}: ${full}${st.violated.length ? ' (violates a guarantee)' : ''}`,
        title: `Step ${i}: ${full}${st.violated.length ? `\nViolates: ${st.violated.map(invName).join(', ')}` : ''}`, onclick: () => setStep(i),
      },
      h('span', { class: 'fs-n', text: String(i) }),
      h('span', { class: 'fs-t', text: names[i] }),
      st.violated.length ? h('span', { class: 'fs-x', 'aria-hidden': 'true' }, '✕') : null));
    }));
    const caption = h('div', { class: 'caption', id: 'caption', 'aria-live': 'polite' });
    el.classList.toggle('solo', solo);
    el.classList.toggle('map', dots);
    fill(el,
      h('div', { class: 'scrub-row' },
        h('div', { class: 'ctls' },
          ctl('prevBtn', 'Previous step (←)', '‹', () => stepBy(-1)),
          h('button', { class: 'ctl play', id: 'playBtn', type: 'button', 'aria-label': 'Play the trace', title: 'Play the trace', onclick: togglePlay }),
          ctl('nextBtn', 'Next step (→)', '›', () => stepBy(1))),
        track ?? film,
        solo ? caption : null),
      solo ? null : caption);
    if (held) $(held)?.focus({ preventScroll: true });
    stopsFit = { key: null as string | null, width: 0 };
  }
  ($('prevBtn') as HTMLButtonElement).disabled = step === 0;
  ($('nextBtn') as HTMLButtonElement).disabled = step === n;
  (requiredElement('playBtn') as HTMLButtonElement).disabled = n === 0;
  requiredElement('playBtn').classList.toggle('playing', S.playing);
  fill(requiredElement('caption'), captionFor(run, step, solo || dots));
  if (dots) {
    [...requiredElement('dots').children].forEach((li, i) => {
      const b = li.firstElementChild!;
      li.className = i <= step ? 'past' : '';
      b.className = ['dot', i < step && 'past', i === step && 'now', run.steps[i].violated.length && 'bad'].filter(Boolean).join(' ');
      if (i === step) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current');
    });
    // Named once per trace and width, so a stop keeps its name from step to step.
    if (stopsFit.key !== key || stopsFit.width !== requiredElement('dots').clientWidth) {
      stopsFit = { key, width: requiredElement('dots').clientWidth };
      fitStops(requiredElement('dots'), names);
    }
    const now = (requiredElement('dots').children[step] as HTMLElement);
    if (now) requiredElement('dots').scrollLeft = Math.max(0, now.offsetLeft - (requiredElement('dots').clientWidth - now.offsetWidth) / 2);
    return;
  }
  if (solo) return;
  const film = requiredElement('film');
  // `cap` is the widest a step's name may be, in px (0: whole). A name is shortened by whole
  // words only, and a step with not even one word's room shows its number alone.
  const mark = (at: number, mode = filmFit.mode, cap = filmFit.cap) => [...film.children].forEach((li, i) => {
    const b = li.firstElementChild!;
    const now = i === at;
    b.className = ['fstep', i < at && 'past', now && 'now', run.steps[i].violated.length && 'bad'].filter(Boolean).join(' ');
    if (now) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current');
    const limit = !cap || mode.includes('nums') ? 0 : now ? (mode.includes('tight') ? Math.max(cap, 104) : 0) : cap;
    b.children[1].textContent = limit ? wholeWords(names[i], now ? F_FILM_NOW : F_FILM, limit) : names[i];
  });
  // Steps keep their names as long as they can. When the names do not all fit, even sitting
  // closer together, every step but the current one gives up whole words until they do (the
  // whole name stays in the tooltip and the caption); only when no readable length fits do the
  // other steps fall back to their numbers. The choice is made once per trace and width,
  // against the widest step, so the strip does not change mode while playing.
  if (filmFit.key !== key || filmFit.width !== film.clientWidth) {
    const fitsAll = (mode: string, cap = 0) => {
      film.className = `film ${mode}`;
      // A cut that leaves one step with no word at all is no cut: names for all, or numbers for all.
      const named = () => !cap || [...film.children].every((li) => li.firstElementChild!.children[1].textContent);
      return run.steps.every((_, i) => { mark(i, mode, cap); return named() && film.scrollWidth <= film.clientWidth + 1; });
    };
    const whole = ['', 'tight'].find((mode) => fitsAll(mode));
    const cut = whole === undefined ? FILM_CUTS.find(([mode, cap]) => fitsAll(mode, cap)) : null;
    // Past the last of these the strip scrolls sideways, following the current step.
    filmFit = { key, width: film.clientWidth, cap: cut?.[1] ?? 0, mode: whole ?? cut?.[0] ?? ['nums', 'nums tight'].find((mode) => fitsAll(mode)) ?? 'nums tight' };
  }
  film.className = `film ${filmFit.mode}`;
  mark(step);
  const now = (film.children[step] as HTMLElement);
  if (now) film.scrollLeft = Math.max(0, now.offsetLeft - (film.clientWidth - now.offsetWidth) / 2);
  // Fade whichever edge has more steps beyond it.
  const edges = () => {
    film.classList.toggle('more-l', film.scrollLeft > 2);
    film.classList.toggle('more-r', film.scrollLeft + film.clientWidth < film.scrollWidth - 2);
  };
  film.onscroll = edges;
  edges();
}

/** Top-level `&&` parts of a guard. */
/**
 * Why an action cannot happen in `state`, in plain words: the first part of its
 * precondition that does not hold, read against the spec's own labels. Anything
 * that does not reduce to one simple condition gets a plain fallback, never the
 * checker's own vocabulary.
 */
function whyBlocked(option: Option, state: State) {
  const vars = new Map(activeIR().vars.map((v) => [v.name, v]));
  // Labels read mid-sentence: "Order status" loses its capital, an acronym keeps it.
  const name = (v: VarDef) => (/^[A-Z][a-z]/.test(v.label) ? v.label[0].toLowerCase() + v.label.slice(1) : v.label);
  if (option.blocked === 'domain') {
    const v = vars.get(String(option.reason).match(/would push (\S+)/)?.[1] ?? '');
    return v ? `Would push ${name(v)} out of its range` : 'Would push a value out of its range';
  }
  const fallback = 'Requires another state first';
  if (option.blocked !== 'guard') return fallback;
  const act = activeIR().actions.find((a) => a.id === option.actionId);
  // The same world the simulator runs in: settled answers, then the reading on screen, then the lean.
  if (!act) return fallback;
  const env = envAt(state);
  const lit = (node: Expression) => (node.t === 'str' || node.t === 'num' || node.t === 'bool' ? node.v : node.t === 'un' && node.op === '-' && node.a.t === 'num' ? -node.a.v : undefined);
  const stateVar = (node: Expression) => (node.t === 'id' ? vars.get(node.name) : undefined);
  try {
    const failing = topConjuncts(parse(act.guardExpr)).find((c) => evaluate(c, env) !== true);
    if (!failing) return fallback;
    const ids = identifiers(failing);
    // A condition on the spec's own numbers or on an open question is not about the state at all.
    if (![...ids].some((id) => vars.has(id))) {
      return [...ids].some((id) => activeIR().assumptions.some((a) => a.id === id)) ? 'Ruled out in this reading of the spec' : 'Ruled out by the spec’s current values';
    }
    const bare = stateVar(failing);
    if (bare) return `Needs ${name(bare)} to be yes`;
    if (failing.t === 'un' && failing.op === '!' && stateVar(failing.a)) return `Needs ${name(stateVar(failing.a)!)} to be no`;
    if (failing.t === 'bin') {
      const flip: Record<string, string> = { '<': '>', '<=': '>=', '>': '<', '>=': '<=', '==': '==', '!=': '!=' };
      const [v, other, op] = stateVar(failing.a) ? [stateVar(failing.a), failing.b, failing.op] : [stateVar(failing.b), failing.a, flip[failing.op]];
      const operators: Record<string, string> = { '==': 'to be', '!=': 'to be other than', '<': 'below', '<=': 'at most', '>': 'above', '>=': 'at least' };
      const words = operators[op];
      if (v && words) {
        // The other side may be a literal or one of the spec's numbers; either way it is a plain value by now.
        const target = lit(other) ?? evaluate(other, env);
        if (['string', 'number', 'boolean'].includes(typeof target)) return `Needs ${name(v)} ${words} ${shown(target, v.unit)}`;
      }
    }
  } catch (err) {
    if (!(err instanceof ExprError)) throw err;
    return fallback;
  }
  return fallback;
}

/**
 * One card under the scrubber, two tabs. "State diff" is the step as a table: every variable,
 * what it was before this step and what it is after, the changed rows marked. "Walk manually"
 * is where the system can go from here: every enabled action with what it would change, and
 * (behind one line) the ones that cannot happen and why. The guarantees are not repeated here:
 * they are the cards of the right pane, which follow the step on screen.
 */
function renderDock(run: Run, step: number) {
  const { sim } = world();
  const cur = run.steps[step];
  const prev = step > 0 ? run.steps[step - 1].state : null;
  const moved = (v: VarDef) => prev !== null && cur.changed.includes(v.name);
  // The value a violated guarantee forbids is marked where it stands, whether or not this step is
  // the one that changed it: a mark and the violation colour on the value itself, never on the row.
  const broken = new Map<string, string[]>();
  for (const id of cur.violated) {
    const inv = activeIR().invariants.find((v) => v.id === id);
    if (inv) for (const n of blame(inv, cur, prev).offending) broken.set(n, [...(broken.get(n) ?? []), inv.name]);
  }
  const rows = activeIR().vars.map((v) => {
    const off = broken.has(v.name);
    return h('tr', { class: [moved(v) && 'chg', off && 'off'], title: off ? `${v.name}\nViolates ${broken.get(v.name)!.map((n) => `“${n}”`).join(', ')}` : v.name },
      h('th', { scope: 'row' }, h('span', { text: v.label }), h('code', { text: v.name })),
      h('td', { class: 'before', text: prev ? shown(prev![v.name], v.unit) : '—' }),
      h('td', { class: 'after' }, shown(cur.state[v.name], v.unit), off ? h('i', { class: 'off-mark', role: 'img', 'aria-label': 'violates a guarantee', text: '×' }) : null));
  });
  const changed = activeIR().vars.filter(moved).length;

  const options = sim.options(cur.state);
  const enabled = options.filter((o) => o.enabled);
  const closed = options.filter((o) => !o.enabled);
  const byName = new Map(activeIR().vars.map((v) => [v.name, v]));
  // What taking an action would change: one aligned row per value, name on the left, before → after on the right.
  const preview = (o: Extract<Option, {enabled: true}>) => (o.changed.length ? h('span', { class: 'ev-d' },
    o.changed.slice(0, 3).map((nm) => {
      const v = byName.get(nm)!;
      return [h('span', { class: 'ev-k', text: v.label }), h('span', { class: 'ev-v' }, shown(cur.state[nm], v.unit), h('i', { 'aria-label': 'becomes', text: '→' }), h('b', { text: shown(o.next[nm], v.unit) }))];
    }),
    o.changed.length > 3 ? h('span', { class: 'ev-k ev-more', text: `and ${plural(o.changed.length - 3, 'more value')}` }) : null) : h('span', { text: 'no change' }));
  const picked = (o: Option) => S.sel && activeIR().actions.find((a) => a.id === o.actionId)?.clauseId === S.sel;
  const taken = S.view.path[step];
  const rewinds = step < run.steps.length - 1;
  const canReturn = S.view.source === 'walk' && (S.question || activeResult().invariants.some((v) => v.counterexample));
  const canRestart = step > 0 || (S.view.source === 'walk' && S.view.path.length > 0);

  const el = requiredElement('dock');
  const dockTab = S.dockTab;
  const held = el.contains(document.activeElement) ? document.activeElement?.id : null;
  const open = (id: string) => { if (setDockTab(id)) $(`tab-${id}`)?.focus({ preventScroll: true }); };
  const tab = (id: string, label: string, count: string | number, title: string) => h('button', {
    class: 'dock-tab', id: `tab-${id}`, type: 'button', role: 'tab', 'aria-selected': String(dockTab === id), 'aria-controls': 'dockPanel', tabindex: dockTab === id ? '0' : '-1', title,
    onclick: () => open(id),
    onkeydown: (e: KeyboardEvent) => { if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { e.preventDefault(); e.stopPropagation(); open(id === 'diff' ? 'walk' : 'diff'); } },
  }, label, h('span', { text: `(${count})` }));

  const diff = () => h('table', { class: 'diff' },
    h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'Variable'), h('th', { scope: 'col' }, 'Before'), h('th', { scope: 'col' }, 'After'))),
    h('tbody', null, rows));
  const walkTab = () => [
    enabled.length ? h('div', { class: 'evs' }, enabled.map((o) => h('button', {
      class: ['ev', 'on', o.actionId === taken && rewinds && 'taken', picked(o) && 'sel'], type: 'button', onclick: () => walk(o.actionId),
    }, h('b', { text: o.label }), preview(o)))) : h('p', { class: 'hint rest' }, 'Nothing more can happen from here.'),
    enabled.length && rewinds ? h('p', { class: 'hint' }, `Taking an action here replaces the path after step ${step}.`) : null,
    closed.length ? h('details', { class: 'ev-closed', open: showClosed, ontoggle: (e) => { showClosed = e.currentTarget.open; } },
      h('summary', null, `${closed.length} unavailable here`),
      h('ul', { class: 'evs' }, closed.map((o) => h('li', { class: ['ev', 'off', picked(o) && 'sel'] },
        h('b', { text: o.label }), h('span', { text: whyBlocked(o, cur.state) }))))) : null,
  ];

  fill(el, h('section', { class: 'dockcard' },
    h('div', { class: 'dock-head' },
      h('div', { class: 'dock-tabs', role: 'tablist', 'aria-label': 'This step' },
        tab('diff', 'State diff', changed, step ? `What step ${step} changed: ${cur.changed.length ? plural(changed, 'value') : 'nothing'}` : 'The initial state: nothing has changed yet'),
        tab('walk', 'Walk manually', enabled.length ? `${enabled.length} enabled` : 'resting', enabled.length ? `Drive the system yourself: ${plural(enabled.length, 'action')} can happen from here` : 'Nothing more can happen from here')),
      h('div', { class: 'dock-links' },
        canRestart ? h('button', { class: 'lk', id: 'dockRestart', type: 'button', title: 'Restart from the initial state', onclick: restartWalk }, 'Restart') : null,
        canReturn ? h('button', { class: 'lk', id: 'dockBack', type: 'button', onclick: backToTrace }, 'Back to the counterexample') : null)),
    h('div', { class: ['dock-body', dockTab], id: 'dockPanel', role: 'tabpanel', 'aria-labelledby': `tab-${dockTab}` }, dockTab === 'walk' ? walkTab() : diff())));
  if (held) $(held)?.focus({ preventScroll: true });
}

export function renderDockPanel() {
  const run = S.run;
  if (!S.result?.ok || !run) return;
  renderDock(run, Math.min(S.view.step, run.steps.length - 1));
}

export function renderCanvas() {
  const run = S.run;
  if (!S.result?.ok || !run) {
    requiredElement('stageHead').classList.remove('slim');
    fill(requiredElement('stageHead'), h('div', { class: 'stage-title' }, h('h1', { text: 'Nothing to draw' })));
    fill(requiredElement('stage'), h('div', { class: 'banner bad' }, h('i', { class: 'banner-g', 'aria-hidden': 'true' }, '×'), h('p', { class: 'banner-t' }, h('b', { text: 'These rules could not be checked.' }))));
    fill(requiredElement('scrub')); fill(requiredElement('dock'));
    scrubKey = null;
    return;
  }
  const step = Math.min(S.view.step, run.steps.length - 1);
  renderStage(run, step);
  renderScrub(run, step);
  renderDock(run, step);
}
