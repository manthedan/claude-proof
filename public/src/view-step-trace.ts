import type { VarDef } from '../shared/types.ts';
import {
  capital, type Steps, primaryVar, world, sharedEnums, focusVars, type Step, shown, spaced, textW, F_KEY,
  F_VAL, PAD, wrap2, F_HEAD, MX, F_RAIL, TIP, stateTitle, invName, F_BRANCH, marker,
} from './view-canvas-common.ts';
import { activeIR, S, setStep, showBranches } from './state.ts';
import { resultPhrase, shortStepLabel } from './words.ts';
import { s, plural } from './dom.ts';

// --- trace focus ---------------------------------------------------------------------
// The default view: only the trace on screen, one card per step, read left to right. A rail runs
// above the cards and every transition is a stretch of it, with its name set into the line
// itself: one name per arrow, never a name floating apart from what it names.
const T_MIN = 96;
const T_MAX = 176;
const T_GAP = 12;
const T_REACH = 72;
const T_RAIL = 13;
const T_TOP = 30;
const T_GUTTER = 30;
const T_LINE = 15;
const T_AIR = 66;
const T_OVER = 14;
const T_NAME = 13;
const T_LIFT = 5;
const T_CLEAR = 9.5;
const T_TAB = 15;
const T_TAB_CLEAR = 10;
const T_TAB_ROOM = 5;

/**
 * A variable's short name for a card row: its identifier as words. A part that abbreviates the
 * label by initials ("fm" for "Force majeure", "p1" for "Period 1") is set in capitals, so it
 * reads as the abbreviation it is.
 */
function shortKey(v: VarDef) {
  const words = String(v.label ?? '').toLowerCase().match(/[a-z]+|\d+/g) ?? [];
  const initials = (from: number, len: number) => words.slice(from, from + len).map((w) => (/\d/.test(w) ? w : w[0])).join('');
  const parts = String(v.name).split('_').filter(Boolean).map((part) => {
    const low = part.toLowerCase();
    if (low.length < 2 || words.some((w) => w.startsWith(low))) return low;
    for (let len = 2; len <= low.length; len++) for (let from = 0; from + len <= words.length; from++) if (initials(from, len) === low) return low.toUpperCase();
    return low;
  });
  return capital(parts.join(' '));
}

/**
 * What every step card says: a headline, then the same few values on every card.
 *
 * Where one enum names the state (an order's status), the headline is its value and the rows are
 * the values the focused guarantee reads. Where several actors each have a state of their own
 * (contractor, agent, sub-agent) or nothing names the state, the headline is what the step did
 * ("Delegated to agent", "Contractor expired") and the rows are the actors themselves. A row that
 * a step changed is set bold; a number shows before → after.
 */
function planTrace(steps: Steps) {
  const vars = activeIR().vars;
  const byName = new Map(vars.map((v) => [v.name, v]));
  const primary = primaryVar(world().graph);
  const actors = vars.filter((v) => v.type === 'enum' && sharedEnums().has(v.name)).map((v) => v.name);
  const status = actors.length < 2 && primary?.type === 'enum';
  const moves = new Map(vars.map((v) => [v.name, steps.filter((st, i: number) => i > 0 && st.changed.includes(v.name)).length]));
  const moved = (name: string) => (moves.get(name) ?? 0) > 0;
  const focus = focusVars().filter(moved);
  const busiest = (skip: string[] = []) => vars.map((v) => v.name).filter((nm) => moved(nm) && !skip.includes(nm)).sort((a, b) => moves.get(b)! - moves.get(a)!);
  let rows: string[];
  if (status) {
    const rest = focus.filter((nm) => nm !== primary.name);
    rows = rest.length ? rest.slice(0, 2) : busiest([primary.name]).slice(0, 1);
  } else {
    rows = [...new Set([...actors.filter(moved), ...focus])].slice(0, 3);
    if (!rows.length) rows = busiest().slice(0, 2);
  }
  const headline = (st: Step, i: number) => {
    if (status) return capital(shown(st.state[primary.name], primary.unit));
    if (i === 0) return 'Initial state';
    const went = resultPhrase(st.actionLabel ?? '');
    if (went) return went;
    const changed = vars.filter((v) => st.changed.includes(v.name));
    const actor = changed.find((v) => actors.includes(v.name)) ?? changed.find((v) => v.type === 'enum');
    if (actor) return `${capital(spaced(actor.name))} ${shown(st.state[actor.name], actor.unit)}`;
    const flag = changed.find((v) => v.type === 'bool');
    if (flag) return st.state[flag.name] ? flag.label : `${flag.label}: no`;
    const lead = changed.find((v) => !rows.includes(v.name)) ?? changed[0];
    return lead ? `${lead.label} ${shown(st.state[lead.name], lead.unit)}` : 'Nothing changed';
  };
  const cells = steps.map((st, i: number) => rows.map((name) => {
    const v = byName.get(name)!;
    const chg = i > 0 && st.changed.includes(name);
    const now = shown(st.state[name], v.unit);
    const before = chg && v.type !== 'enum' && v.type !== 'bool' ? shown(steps[i - 1].state[name], v.unit) : null;
    const key = shortKey(v);
    const label = v.label || key;
    return { key, now, before, chg, label, keyW: textW(key, F_KEY), labelW: textW(label, F_KEY), valW: textW(before ? `${before} → ${now}` : now, F_VAL) };
  }));
  return { heads: steps.map(headline), cells, rows };
}

/**
 * The plan set into cards of one width: headlines wrapped, each row on one line (name left, value
 * right) where every card has the room, else on two. Null when something would have to be cut.
 */
function fitTrace(plan: ReturnType<typeof planTrace>, cw: number, loose = false, tabRoom = 0) {
  const room = cw - PAD * 2;
  const heads = plan.heads.map((text) => wrap2(text, F_HEAD, room));
  const flat = plan.cells.flat();
  const long = flat.every((c) => c.labelW + 10 + c.valW <= room);
  const inline = long || flat.every((c) => c.keyW + 10 + c.valW <= room);
  const stacked = flat.every((c) => Math.max(c.keyW, c.valW) <= room);
  if (!loose && (!(inline || stacked) || heads.some((lines, i) => lines.join(' ') !== plan.heads[i]))) return null;
  const hl = Math.max(...heads.map((lines) => lines.length));
  const lines = plan.rows.length * (inline ? 1 : 2);
  return { heads, inline, long, hl, ch: 35 + (hl - 1) * T_LINE + (lines ? 5 + lines * T_LINE : 0) + 10 + tabRoom };
}

/**
 * One card per step, in as few rows as keep everything whole: every card's text and every
 * transition's name. A trace too long for one row wraps, and the rail turns back under the row
 * to pick up the next. Of the ways that fit, the shortest is drawn.
 */
export function layoutTrace(steps: Steps, avail = 800) {
  const n = steps.length;
  const inner = Math.max(T_MIN, avail - MX * 2);
  const plan = planTrace(steps);
  const names = steps.map((st, i) => (i ? shortStepLabel(st.actionLabel ?? spaced(st.actionId ?? ''), st.actionId ?? '') : ''));
  const nameW = names.map((text) => (text ? textW(text, F_RAIL) : 0));
  // What else could have happened at each step: the enabled transitions the trace did not take.
  // The last step is left out: everything from there is the walk box's to offer.
  const { sim } = world();
  const branches = steps.map((st, i: number) => (i < n - 1 ? sim.options(st.state).filter((o) => o.enabled && o.actionId !== steps[i + 1].actionId) : []));
  const tabRoom = branches.some((b) => b.length) ? T_TAB_ROOM : 0;
  // A tab hangs half its height below its card: the canvas ends well clear of it, never on its edge.
  const tabClear = tabRoom ? T_TAB_CLEAR : 0;
  let best = null;
  for (let rows = 1, last = 0; rows <= n; rows++) {
    const per = Math.ceil(n / rows);
    if (per === last) continue;
    last = per;
    const share = Math.floor((inner - (per - 1) * T_GAP) / per);
    if (share < T_MIN) continue;
    const cw = Math.min(T_MAX, share);
    const slot = per > 1 ? Math.min((inner - cw) / (per - 1), cw + T_REACH) : 0;
    const body = fitTrace(plan, cw, false, tabRoom);
    if (!body) continue;
    const count = Math.ceil(n / per);
    // A name sits between two cards of one row; the leg between two rows has a row's width to itself.
    const inRow = (i: number) => i > 0 && i % per !== 0;
    // Set into the rail where every name leaves line showing on both sides; else on the line
    // above its own arrow, on two lines if it must.
    let up = 0;
    let lines = null;
    if (nameW.some((w: number, i) => inRow(i) && w + T_AIR > slot)) {
      lines = names.map((text, i) => (inRow(i) ? wrap2(text, F_RAIL, slot - T_OVER) : [text]));
      if (lines.some((ls, i) => inRow(i) && ls.join(' ') !== names[i])) continue;
      up = Math.max(...lines.map((ls, i) => (inRow(i) ? ls.length : 0))) * T_NAME + T_LIFT;
    }
    const H = count * (T_TOP + up + body.ch) + (count - 1) * T_GUTTER + 9 + tabClear;
    if (!best || H < best.H) best = { per, cw, slot, body, H, up, lines };
  }
  if (!best) {
    // Too narrow for any of that: one row at a readable width, scrolled sideways.
    // Wide enough that no card's heading is cut short, on two lines if it must be.
    let cw = Math.min(220, Math.ceil(Math.max(T_MIN, ...plan.cells.flat().map((c) => Math.max(c.keyW, c.valW) + PAD * 2))));
    const whole = (w: number) => plan.heads.every((text) => wrap2(text, F_HEAD, w - PAD * 2).join(' ') === text);
    while (cw < 420 && !whole(cw)) cw += 8;
    const body = fitTrace(plan, cw, true, tabRoom)!;
    best = { per: n, cw, slot: Math.max(cw + T_GAP, Math.max(0, ...nameW) + T_AIR), body, H: T_TOP + body.ch + 9 + tabClear, up: 0, lines: null };
  }
  const { per, cw, slot, body, up } = best;
  const pitch = T_TOP + up + body.ch + T_GUTTER;
  const cards = steps.map((st, i: number) => {
    const row = Math.floor(i / per);
    return { i, st, row, cx: MX + cw / 2 + (i % per) * slot, rail: 2 + row * pitch + up + T_RAIL, y: 2 + row * pitch + up + T_TOP };
  });
  const R = 6;
  const legs = cards.slice(1).map((b) => {
    const a = cards[b.i - 1];
    const leg = { i: b.i, name: names[b.i], w: nameW[b.i] };
    // A leg leaves its stop and arrives at the next with the same air round both dots.
    const x1 = a.cx + T_CLEAR;
    const x2 = b.cx - T_CLEAR - TIP;
    if (a.row === b.row) {
      const over = best.lines ? best.lines[b.i] : null;
      return { ...leg, over, w: over ? Math.max(...over.map((text) => textW(text, F_RAIL))) : leg.w, d: `M ${x1} ${a.rail} H ${x2}`, lx: (x1 + x2 + TIP) / 2, ly: a.rail };
    }
    // Out past the end of the row, back under it, and down into the next row's rail.
    const xr = a.cx + cw / 2 + 10;
    const xl = MX + 6;
    const yg = a.y + body.ch + T_GUTTER / 2;
    return {
      ...leg, over: null, lx: (xl + xr) / 2, ly: yg,
      d: `M ${x1} ${a.rail} H ${xr - R} Q ${xr} ${a.rail} ${xr} ${a.rail + R} V ${yg - R} Q ${xr} ${yg} ${xr - R} ${yg} H ${xl + R} Q ${xl} ${yg} ${xl} ${yg + R} V ${b.rail - R} Q ${xl} ${b.rail} ${xl + R} ${b.rail} H ${x2}`,
    };
  });
  return { W: Math.ceil(MX * 2 + cw + (Math.min(per, n) - 1) * slot), H: best.H, cw, ch: body.ch, body, plan, cards, legs, branches };
}

export function drawTrace(lay: ReturnType<typeof layoutTrace>, steps: Steps, step: number) {
  const { cw, ch, body, plan } = lay;
  const actions = new Map(activeIR().actions.map((a) => [a.id, a]));
  const failing = steps[step].violated.length > 0;
  const room = cw - PAD * 2;
  const squeeze = (text: string, font: string) => (textW(text, font) > room ? { textLength: room, lengthAdjust: 'spacingAndGlyphs' } : null);

  const legEls = [];
  const nameEls = [];
  for (const leg of lay.legs) {
    const cls = leg.i === step ? 'active' : leg.i < step ? 'walked' : 'ahead';
    const bad = leg.i === step && failing;
    const act = actions.get(steps[leg.i].actionId!);
    const full = act?.label ?? steps[leg.i].actionLabel ?? steps[leg.i].actionId;
    const w = leg.w + 12;
    const over = leg.over;
    const top = over ? leg.ly - 9 - over.length * T_NAME : leg.ly - 8;
    legEls.push(s('g', { class: ['edge', cls, bad && 'bad', S.sel && act?.clauseId === S.sel && 'sel'] },
      // The step on screen draws itself in: a path of any length is measured as 400, so one rule animates them all.
      s('path', { class: 'edge-line', d: leg.d, pathLength: cls === 'active' ? '400' : null, 'marker-end': `url(#${cls === 'active' ? (bad ? 'mk-bad' : 'mk-active') : cls === 'walked' ? 'mk-walked' : 'mk-idle'})` })));
    // The name is set into the line: a patch of the card's own colour, then the words.
    nameEls.push(s('g', { class: ['pill', cls, bad && 'bad'], role: 'button', tabindex: '-1', 'aria-label': `Step ${leg.i}: ${full}`, onclick: () => setStep(leg.i) },
      s('title', null, `Step ${leg.i}: ${full}`),
      s('rect', { x: leg.lx - w / 2, y: top, width: w, height: over ? over.length * T_NAME + 2 : 16, rx: 4 }),
      over
        ? over.map((text, k: number) => s('text', { x: leg.lx, y: leg.ly - 9 - (over.length - 1 - k) * T_NAME, 'text-anchor': 'middle' }, text))
        : s('text', { x: leg.lx, y: leg.ly + 3.9, 'text-anchor': 'middle' }, leg.name)));
  }

  const stopEls = lay.cards.map((c) => s('circle', {
    class: ['stop', c.i < step && 'past', c.i === step && 'cur', c.st.violated.length > 0 && 'bad'], cx: c.cx, cy: c.rail, r: c.i === step ? 4.5 : 3.5,
  }));

  const cardEls = lay.cards.map((c) => {
    const { st, i } = c;
    const cur = i === step;
    const bad = st.violated.length > 0;
    const x0 = c.cx - cw / 2;
    const y0 = c.y;
    const right = x0 + cw - PAD;
    const heads = body.heads[i];
    const go = () => setStep(i);
    const say = `${i ? `Step ${i}` : 'Start'}: ${plan.heads[i]}`;
    let y = y0 + 35 + (body.hl - 1) * T_LINE + 5;
    const rowEls = plan.cells[i].map((cell) => {
      const value = cell.before
        ? [s('tspan', { class: 'was' }, cell.before), s('tspan', { class: 'to' }, ' → '), s('tspan', null, cell.now)]
        : cell.now;
      const shownAs = cell.before ? `${cell.before} → ${cell.now}` : cell.now;
      const ky = (y += T_LINE);
      const vy = body.inline ? ky : (y += T_LINE);
      return [
        s('text', { class: 'card-s', x: x0 + PAD, y: ky, ...squeeze(body.long ? cell.label : cell.key, F_KEY) }, body.long ? cell.label : cell.key),
        s('text', { class: ['card-v', cell.chg && 'chg'], x: body.inline ? right : x0 + PAD, y: vy, 'text-anchor': body.inline ? 'end' : null, ...squeeze(shownAs, F_VAL) }, value),
      ];
    });
    const ring = (cls: string, out: number, rx: number) => s('rect', { class: cls, x: x0 - out, y: y0 - out, width: cw + out * 2, height: ch + out * 2, rx });
    const fx = right - 5;
    const fy = y0 + 13;
    return s('g', {
      class: ['node', 'card', 'onpath', bad && 'bad', cur && 'cur', i === 0 && 'init'], tabindex: '0', role: 'button',
      'aria-label': `${say}. ${stateTitle(st.state).replace(/\n/g, ', ')}${bad ? `. Violates: ${st.violated.map(invName).join(', ')}` : ''}`, 'aria-current': cur ? 'step' : null,
      onclick: go, onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } },
    },
    s('title', null, `${say}\n${stateTitle(st.state)}${bad ? `\n\nViolates: ${st.violated.map(invName).join(', ')}` : ''}`),
    cur ? ring('halo', 6.5, 12.5) : null,
    cur ? ring('now', 1.6, 7.6) : null,
    s('rect', { class: 'box', x: x0, y: y0, width: cw, height: ch, rx: 6 }),
    s('text', { class: 'card-k', x: x0 + PAD, y: y0 + 17 }, i ? `Step ${i}` : 'Start'),
    // The violation mark sits inside the card, on the step's own line, at the far right.
    bad ? s('circle', { class: 'flag', cx: fx, cy: fy, r: 7 }) : null,
    bad ? s('path', { class: 'cross', d: `M ${fx - 2.8} ${fy - 2.8} l 5.6 5.6 M ${fx + 2.8} ${fy - 2.8} l -5.6 5.6` }) : null,
    heads.map((text, k: number) => s('text', { class: 'card-t', x: x0 + PAD, y: y0 + 35 + k * T_LINE, ...squeeze(text, F_HEAD) }, text)),
    rowEls);
  });

  // Where a step could have gone another way, a quiet tab on the card's bottom edge says how many
  // ways; it opens the whole graph on that step, where those branches are drawn.
  const tabEls = lay.cards.map((c) => {
    const others = lay.branches[c.i];
    if (!others.length) return null;
    const text = `+${plural(others.length, 'branch', 'branches')}`;
    const w = Math.ceil(textW(text, F_BRANCH)) + 16;
    const y = c.y + ch - T_TAB / 2;
    const go = () => showBranches(c.i);
    const say = `${c.i ? `Step ${c.i}` : 'The start'} has ${plural(others.length, 'other transition')} this trace does not take`;
    return s('g', {
      class: 'branch', tabindex: '0', role: 'button', 'aria-label': `${say}: ${others.map((o) => o.label).join(', ')}. Show them in the whole graph.`,
      onclick: go, onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } },
    },
    s('title', null, `${say}:\n${others.map((o) => `· ${o.label}`).join('\n')}\n\nClick to see them in the whole graph.`),
    s('rect', { x: c.cx - w / 2, y, width: w, height: T_TAB, rx: 4 }),
    s('text', { x: c.cx, y: y + T_TAB / 2 + 3.8, 'text-anchor': 'middle' }, text));
  });

  return s('svg', { class: 'graph trace', viewBox: `0 0 ${lay.W} ${lay.H}`, width: lay.W, height: lay.H, role: 'group', 'aria-label': 'The trace on the canvas, step by step' },
    s('defs', null, marker('mk-idle'), marker('mk-walked'), marker('mk-active'), marker('mk-bad')),
    s('g', null, legEls), s('g', null, nameEls), s('g', null, stopEls), s('g', null, cardEls), s('g', null, tabEls));
}
