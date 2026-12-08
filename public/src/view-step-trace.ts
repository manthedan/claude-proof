import type { VarDef } from '../shared/types.ts';
import {
  capital, type Steps, primaryVar, world, sharedEnums, focusVars, type Step, shown, spaced, textW,
  F_SUB, F_VAL, F_HEAD, F_PILL, PAD, wrap2, MX, TIP, stateTitle, invName, squeeze, press, violFlag,
  cardChrome, stepPill, svgRoot, stepCls, edgeMarker, actionMap, varMap, deltaSpans,
} from './view-canvas-common.ts';
import { activeIR, S, setStep, showBranches } from './state.ts';
import { resultPhrase, shortStepLabel } from './words.ts';
import { s, plural } from './dom.ts';

const T_MIN = 96, T_MAX = 176, T_GAP = 12, T_REACH = 72, T_RAIL = 13, T_TOP = 30, T_GUTTER = 30;
const T_LINE = 15, T_AIR = 66, T_OVER = 14, T_NAME = 13, T_LIFT = 5, T_CLEAR = 9.5, T_TAB = 15;

function shortKey(v: VarDef) {
  const words = String(v.label ?? '').toLowerCase().match(/[a-z]+|\d+/g) ?? [];
  const initials = (from: number, len: number) => words.slice(from, from + len).map((w) => (/\d/.test(w) ? w : w[0])).join('');
  return capital(String(v.name).split('_').filter(Boolean).map((part) => {
    const low = part.toLowerCase();
    if (low.length < 2 || words.some((w) => w.startsWith(low))) return low;
    for (let len = 2; len <= low.length; len++) {
      for (let from = 0; from + len <= words.length; from++) if (initials(from, len) === low) return low.toUpperCase();
    }
    return low;
  }).join(' '));
}

function planTrace(steps: Steps) {
  const vars = activeIR().vars, byName = varMap(), primary = primaryVar(world().graph);
  const actors = vars.filter((v) => v.type === 'enum' && sharedEnums().has(v.name)).map((v) => v.name);
  const status = actors.length < 2 && primary?.type === 'enum';
  const moves = new Map(vars.map((v) => [v.name, steps.filter((st, i) => i > 0 && st.changed.includes(v.name)).length]));
  const moved = (name: string) => (moves.get(name) ?? 0) > 0, focus = focusVars().filter(moved);
  const busiest = (skip: string[] = []) => vars.map((v) => v.name).filter((nm) => moved(nm) && !skip.includes(nm)).sort((a, b) => moves.get(b)! - moves.get(a)!);
  const statusFocus = status ? focus.filter((nm) => nm !== primary.name).slice(0, 2) : [];
  const actorFocus = [...new Set([...actors.filter(moved), ...focus])].slice(0, 3);
  const rows = status ? (statusFocus.length ? statusFocus : busiest([primary.name]).slice(0, 1)) : (actorFocus.length ? actorFocus : busiest().slice(0, 2));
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
  const cells = steps.map((st, i) => rows.map((name) => {
    const v = byName.get(name)!, chg = i > 0 && st.changed.includes(name), now = shown(st.state[name], v.unit);
    const before = chg && v.type !== 'enum' && v.type !== 'bool' ? shown(steps[i - 1].state[name], v.unit) : null;
    const key = shortKey(v), label = v.label || key;
    return { key, now, before, chg, label, keyW: textW(key, F_SUB), labelW: textW(label, F_SUB), valW: textW(before ? `${before} → ${now}` : now, F_VAL) };
  }));
  return { heads: steps.map(headline), cells, rows };
}

function fitTrace(plan: ReturnType<typeof planTrace>, cw: number, loose = false, tabRoom = 0) {
  const room = cw - PAD * 2, heads = plan.heads.map((text) => wrap2(text, F_HEAD, room)), flat = plan.cells.flat();
  const long = flat.every((c) => c.labelW + 10 + c.valW <= room), inline = long || flat.every((c) => c.keyW + 10 + c.valW <= room);
  const stacked = flat.every((c) => Math.max(c.keyW, c.valW) <= room);
  if (!loose && (!(inline || stacked) || heads.some((lines, i) => lines.join(' ') !== plan.heads[i]))) return null;
  const hl = Math.max(...heads.map((lines) => lines.length)), lines = plan.rows.length * (inline ? 1 : 2);
  return { heads, inline, long, hl, ch: 45 + (hl - 1) * T_LINE + (lines ? 5 + lines * T_LINE : 0) + tabRoom };
}

export function layoutTrace(steps: Steps, avail = 800) {
  const n = steps.length, inner = Math.max(T_MIN, avail - MX * 2), plan = planTrace(steps), { sim } = world();
  const names = steps.map((st, i) => (i ? shortStepLabel(st.actionLabel ?? spaced(st.actionId ?? ''), st.actionId ?? '') : ''));
  const nameW = names.map((text) => (text ? textW(text, F_PILL) : 0));
  const branches = steps.map((st, i) => (i < n - 1 ? sim.options(st.state).filter((o) => o.enabled && o.actionId !== steps[i + 1].actionId) : []));
  const hasBranches = branches.some((b) => b.length), tabRoom = hasBranches ? 5 : 0, tabClear = hasBranches ? 10 : 0;
  let best = null;
  for (let rows = 1, last = 0; rows <= n; rows++) {
    const per = Math.ceil(n / rows);
    if (per === last) continue;
    last = per;
    const share = Math.floor((inner - (per - 1) * T_GAP) / per);
    if (share < T_MIN) continue;
    const cw = Math.min(T_MAX, share), slot = per > 1 ? Math.min((inner - cw) / (per - 1), cw + T_REACH) : 0, body = fitTrace(plan, cw, false, tabRoom);
    if (!body) continue;
    const inRow = (i: number) => i > 0 && i % per !== 0;
    let up = 0, lines = null;
    if (nameW.some((w, i) => inRow(i) && w + T_AIR > slot)) {
      lines = names.map((text, i) => (inRow(i) ? wrap2(text, F_PILL, slot - T_OVER) : [text]));
      if (lines.some((ls, i) => inRow(i) && ls.join(' ') !== names[i])) continue;
      up = Math.max(...lines.map((ls, i) => (inRow(i) ? ls.length : 0))) * T_NAME + T_LIFT;
    }
    const count = Math.ceil(n / per), H = count * (T_TOP + up + body.ch) + (count - 1) * T_GUTTER + 9 + tabClear;
    if (!best || H < best.H) best = { per, cw, slot, body, H, up, lines };
  }
  if (!best) {
    let cw = Math.min(220, Math.ceil(Math.max(T_MIN, ...plan.cells.flat().map((c) => Math.max(c.keyW, c.valW) + PAD * 2))));
    while (cw < 420 && !plan.heads.every((text) => wrap2(text, F_HEAD, cw - PAD * 2).join(' ') === text)) cw += 8;
    const body = fitTrace(plan, cw, true, tabRoom)!;
    best = { per: n, cw, slot: Math.max(cw + T_GAP, Math.max(0, ...nameW) + T_AIR), body, H: T_TOP + body.ch + 9 + tabClear, up: 0, lines: null };
  }
  const { per, cw, slot, body, up } = best, pitch = T_TOP + up + body.ch + T_GUTTER, R = 6;
  const cards = steps.map((st, i) => {
    const row = Math.floor(i / per);
    return { i, st, row, cx: MX + cw / 2 + (i % per) * slot, rail: 2 + row * pitch + up + T_RAIL, y: 2 + row * pitch + up + T_TOP };
  });
  const legs = cards.slice(1).map((b) => {
    const a = cards[b.i - 1], leg = { i: b.i, name: names[b.i], w: nameW[b.i] }, x1 = a.cx + T_CLEAR, x2 = b.cx - T_CLEAR - TIP;
    if (a.row === b.row) {
      const over = best.lines?.[b.i] ?? null;
      return { ...leg, over, w: over ? Math.max(...over.map((t) => textW(t, F_PILL))) : leg.w, d: `M ${x1} ${a.rail} H ${x2}`, lx: (x1 + x2 + TIP) / 2, ly: a.rail };
    }
    const xr = a.cx + cw / 2 + 10, xl = MX + 6, yg = a.y + body.ch + T_GUTTER / 2;
    return {
      ...leg, over: null, lx: (xl + xr) / 2, ly: yg,
      d: `M ${x1} ${a.rail} H ${xr - R} Q ${xr} ${a.rail} ${xr} ${a.rail + R} V ${yg - R} Q ${xr} ${yg} ${xr - R} ${yg} H ${xl + R} Q ${xl} ${yg} ${xl} ${yg + R} V ${b.rail - R} Q ${xl} ${b.rail} ${xl + R} ${b.rail} H ${x2}`,
    };
  });
  return { W: Math.ceil(MX * 2 + cw + (Math.min(per, n) - 1) * slot), H: best.H, cw, ch: body.ch, body, plan, cards, legs, branches };
}

export function drawTrace(lay: ReturnType<typeof layoutTrace>, steps: Steps, step: number) {
  const { cw, ch, body, plan } = lay, actions = actionMap(), failing = steps[step].violated.length > 0, room = cw - PAD * 2;
  const legEls = [], nameEls = [];
  for (const leg of lay.legs) {
    const cls = stepCls(leg.i, step), bad = leg.i === step && failing, act = actions.get(steps[leg.i].actionId!);
    const full = act?.label ?? steps[leg.i].actionLabel ?? steps[leg.i].actionId!, w = leg.w + 12, over = leg.over;
    legEls.push(s('g', { class: ['edge', cls, bad && 'bad', S.sel && act?.clauseId === S.sel && 'sel'] },
      s('path', { class: 'edge-line', d: leg.d, pathLength: cls === 'active' ? '400' : null, 'marker-end': edgeMarker(cls, bad) })));
    nameEls.push(stepPill(cls, bad, leg.i, full, { x: leg.lx - w / 2, y: over ? leg.ly - 9 - over.length * T_NAME : leg.ly - 8, w, h: over ? over.length * T_NAME + 2 : 16 },
      over ? over.map((text, k) => s('text', { x: leg.lx, y: leg.ly - 9 - (over.length - 1 - k) * T_NAME, 'text-anchor': 'middle' }, text))
        : s('text', { x: leg.lx, y: leg.ly + 3.9, 'text-anchor': 'middle' }, leg.name)));
  }

  const stopEls = lay.cards.map((c) => s('circle', {
    class: ['stop', c.i < step && 'past', c.i === step && 'cur', c.st.violated.length > 0 && 'bad'], cx: c.cx, cy: c.rail, r: c.i === step ? 4.5 : 3.5,
  }));
  const cardEls = lay.cards.map((c) => {
    const { st, i } = c, cur = i === step, bad = st.violated.length > 0, x0 = c.cx - cw / 2, y0 = c.y, right = x0 + cw - PAD;
    const say = `${i ? `Step ${i}` : 'Start'}: ${plan.heads[i]}`;
    let y = y0 + 40 + (body.hl - 1) * T_LINE;
    const rowEls = plan.cells[i].map((cell) => {
      const value = cell.before ? deltaSpans(cell.before, cell.now) : cell.now, shownAs = cell.before ? `${cell.before} → ${cell.now}` : cell.now;
      const ky = (y += T_LINE), vy = body.inline ? ky : (y += T_LINE), kText = body.long ? cell.label : cell.key;
      return [
        s('text', { class: 'card-s', x: x0 + PAD, y: ky, ...squeeze(kText, F_SUB, room) }, kText),
        s('text', { class: ['card-v', cell.chg && 'chg'], x: body.inline ? right : x0 + PAD, y: vy, 'text-anchor': body.inline ? 'end' : null, ...squeeze(shownAs, F_VAL, room) }, value),
      ];
    });
    return s('g', {
      class: ['node', 'card', 'onpath', bad && 'bad', cur && 'cur', i === 0 && 'init'], tabindex: '0', role: 'button',
      'aria-label': `${say}. ${stateTitle(st.state).replace(/\n/g, ', ')}${bad ? `. Violates: ${st.violated.map(invName).join(', ')}` : ''}`,
      'aria-current': cur ? 'step' : null, ...press(() => setStep(i)),
    },
    s('title', null, `${say}\n${stateTitle(st.state)}${bad ? `\n\nViolates: ${st.violated.map(invName).join(', ')}` : ''}`),
    ...cardChrome(x0, y0, cw, ch, cur),
    s('text', { class: 'card-k', x: x0 + PAD, y: y0 + 17 }, i ? `Step ${i}` : 'Start'),
    bad ? violFlag(right - 5, y0 + 13, 7) : null,
    body.heads[i].map((text, k) => s('text', { class: 'card-t', x: x0 + PAD, y: y0 + 35 + k * T_LINE, ...squeeze(text, F_HEAD, room) }, text)),
    rowEls);
  });

  const tabEls = lay.cards.map((c) => {
    const others = lay.branches[c.i];
    if (!others.length) return null;
    const text = `+${plural(others.length, 'branch', 'branches')}`, w = Math.ceil(textW(text, F_PILL)) + 16, y = c.y + ch - T_TAB / 2;
    const say = `${c.i ? `Step ${c.i}` : 'The start'} has ${plural(others.length, 'other transition')} this trace does not take`;
    return s('g', {
      class: 'branch', tabindex: '0', role: 'button',
      'aria-label': `${say}: ${others.map((o) => o.label).join(', ')}. Show them in the whole graph.`, ...press(() => showBranches(c.i)),
    },
    s('title', null, `${say}:\n${others.map((o) => `· ${o.label}`).join('\n')}\n\nClick to see them in the whole graph.`),
    s('rect', { x: c.cx - w / 2, y, width: w, height: T_TAB, rx: 4 }),
    s('text', { x: c.cx, y: y + T_TAB / 2 + 3.8, 'text-anchor': 'middle' }, text));
  });

  return svgRoot('graph trace', lay.W, lay.H, 'group', 'The trace on the canvas, step by step',
    ['mk-idle', 'mk-walked', 'mk-active', 'mk-bad'], legEls, nameEls, stopEls, cardEls, tabEls);
}
