import {
  SANS, textW, fit, spaced, type Point, type Rect, type Steps, shown, shortLabel, F_PILL, MX, PAD, clamp,
  EDGE_STOP, type Run, marker,
} from './view-canvas-common.ts';
import type { VarDef, DiagramDef } from '../shared/types.ts';
import { activeIR, setStep, S } from './state.ts';
import { parse } from '../shared/expr.ts';
import { blameStep } from './blame.ts';
import { s } from './dom.ts';

// --- the system map -------------------------------------------------------------------
// Drawn from `ir.diagram` alone: who the spec is about, which state each one holds, and which
// action moves something from one to another. Nothing here knows any preset: the grid, the
// routes, where each label sits and what lights up at a step are all worked out from the
// diagram, the trace and the expressions of the guarantees.
const M_CW_MIN = 136;
const M_CW_MAX = 184;
const M_CW_WIDE = 212;
const M_CW_EASY = 152;
const M_GAP_MIN = 72;
const M_GAP_TIGHT = 56;
const M_GAP_MAX = 160;
const M_PILL_WRAP = 112;
const M_ROW_GAP = 76;
const M_ROW_GAP_MIN = 56;
const M_ROW_GAP_MAX = 86;
const M_TOP = 7;
const M_MIN_H = 212;
const M_LANE = 32;
const M_ROWS_MAX = 4;
const M_PAIR = 13;
const M_LINE = 15;
const M_LABEL_H = 16;
const M_LABEL_LINE = 12;
const M_TITLE_LINE = 14;
const M_KEY_SHARE = 0.44;
const F_ENT = `600 13px ${SANS}`;
const F_ROLE = `500 11px ${SANS}`;
const F_EKEY = `500 11px ${SANS}`;
const F_EVAL = `600 12px ${SANS}`;

const TRAILING = new Set(['of', 'on', 'the', 'for', 'in', 'to', 'a', 'an', 'at', 'by', 'is', 'was']);
const stem = (word: string) => word.toLowerCase().replace(/[^a-z0-9]/g, '').replace(/s$/, '');

function snug(text: string, font: string, max: number) {
  const w = textW(text, font);
  if (w <= max) return { text, squeeze: null };
  if (w <= max * 1.1) return { text, squeeze: { textLength: Math.floor(max), lengthAdjust: 'spacingAndGlyphs' } };
  return { text: fit(text, font, max), squeeze: null };
}

function splitTwoLines(text: string, font: string, max: number): string[] {
  if (textW(text, font) <= max) return [text];
  const words = text.trim().split(/\s+/);
  if (words.length < 2) return [text];
  let best: [string, string] | null = null;
  let bestW = Infinity;
  for (let i = 1; i < words.length; i++) {
    const a = words.slice(0, i).join(' ');
    const b = words.slice(i).join(' ');
    const w = Math.max(textW(a, font), textW(b, font));
    if (w < bestW) { bestW = w; best = [a, b]; }
  }
  return best ?? [text];
}

function wrapTitle(label: string, max: number) {
  if (textW(label, F_ENT) <= max * 1.08) return [snug(label, F_ENT, max)];
  return splitTwoLines(label, F_ENT, max).map((line) => snug(line, F_ENT, max));
}

function entityKey(ent: { label: string }, v: VarDef, room: number) {
  const own = new Set([...ent.label.split(/\s+/), ent.label].map(stem));
  const cut = (text: string) => {
    const words = spaced(text).split(/\s+/).filter((w) => w && !own.has(stem(w)));
    while (words.length && TRAILING.has(words[words.length - 1].toLowerCase())) words.pop();
    return words.join(' ').toLowerCase();
  };
  const fromLabel = cut(v.label);
  if (fromLabel && textW(fromLabel, F_EKEY) <= room * M_KEY_SHARE) return fromLabel;
  return cut(v.name) || fromLabel || spaced(v.name).toLowerCase();
}

/** A cubic Bézier: every route on the map is one, a straight line included. */
function cubic(p0: Point, p1: Point, p2: Point, p3: Point) {
  const at = (t: number) => {
    const u = 1 - t;
    const k = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t];
    return { x: k[0] * p0.x + k[1] * p1.x + k[2] * p2.x + k[3] * p3.x, y: k[0] * p0.y + k[1] * p1.y + k[2] * p2.y + k[3] * p3.y };
  };
  const r = (n: number) => Math.round(n * 10) / 10;
  return {
    at,
    d: `M ${r(p0.x)} ${r(p0.y)} C ${r(p1.x)} ${r(p1.y)} ${r(p2.x)} ${r(p2.y)} ${r(p3.x)} ${r(p3.y)}`,
    pts: Array.from({ length: 33 }, (_, i) => at(i / 32)),
  };
}
const line = (p0: Point, p3: Point) => cubic(p0, { x: p0.x + (p3.x - p0.x) / 3, y: p0.y + (p3.y - p0.y) / 3 }, { x: p0.x + ((p3.x - p0.x) * 2) / 3, y: p0.y + ((p3.y - p0.y) * 2) / 3 }, p3);
const overlaps = (a: Rect, b: Rect, air = 0) => a.x - air < b.x + b.w && a.x + a.w + air > b.x && a.y - air < b.y + b.h && a.y + a.h + air > b.y;

/** A value too long to sit beside its name at some step of a trace has the row to itself at every step, so the row never changes shape. */
function bareRow(steps: Steps, v: VarDef, keyW: number, room: number) {
  const longest = Math.max(0, ...steps.map((st) => textW(shown(st.state[v.name], v.unit), F_EVAL)));
  return longest > (room - keyW) * 1.1 && longest <= room;
}

/** "2 days → 3 days" says its unit once: "2 → 3 days". Only a unit both values end in is dropped from the first. */
function sansUnit(was: string, now: string) {
  const a = /^(.*\d)(\s+\D+)$/.exec(was);
  const b = /^(.*\d)(\s+\D+)$/.exec(now);
  return a && b && a[2] === b[2] ? a[1] : was;
}

/**
 * How a changed row says “before → after” on the one line beside its name: in full, or with the
 * arrow drawn close when that is what it takes to keep the value it came from. `fits` is whether
 * either does; a row where neither does is drawn two lines tall (see layoutMap).
 */
function beside(keyW: number, before: string, now: string, room: number, bare: boolean) {
  const was = sansUnit(before, now);
  const alone = bare && textW(now, F_EVAL) > (room - keyW) * 1.1;
  const valueRoom = alone ? room : room - keyW;
  const whole = textW(`${was} → ${now}`, F_EVAL) <= valueRoom * 1.1;
  const close = !whole && textW(`${was}→${now}`, F_EVAL) + 6 <= valueRoom * 1.08;
  return { was, alone, valueRoom, whole, close, fits: whole || close };
}

export function layoutMap(diagram: DiagramDef, avail = 800, steps: Steps = []) {
  const byVar = new Map(activeIR().vars.map((v) => [v.name, v]));
  const actions = new Map(activeIR().actions.map((a) => [a.id, a]));
  const ents = diagram.entities.map((e) => ({ ...e, vars: e.vars.map((n) => byVar.get(n)).filter(v => v !== undefined).slice(0, M_ROWS_MAX) }));
  const index = new Map(ents.map((e, i) => [e.id, i]));

  // The grid: the diagram's own rows and columns when it gives every entity a cell of its own,
  // otherwise two rows filled in the order the entities are listed.
  const hinted = ents.every((e) => Number.isInteger(e.row) && Number.isInteger(e.col)) && new Set(ents.map((e) => `${e.row}:${e.col}`)).size === ents.length;
  const rank = (key: 'row' | 'col') => { const used = [...new Set(ents.map((e) => e[key]!))].sort((a, b) => a - b); return (n: number) => used.indexOf(n); };
  const per = ents.length <= 3 ? ents.length : Math.ceil(ents.length / 2);
  const [rowOf, colOf] = hinted ? [rank('row'), rank('col')] : [null, null];
  const cells = ents.map((e, i: number) => (hinted ? { row: rowOf!(e.row!), col: colOf!(e.col!) } : { row: Math.floor(i / per), col: i % per }));
  const R = Math.max(...cells.map((c) => c.row)) + 1;
  const C = Math.max(...cells.map((c) => c.col)) + 1;
  const taken = new Set(cells.map((c) => `${c.row}:${c.col}`));
  const free = (row: number, col: number) => !taken.has(`${row}:${col}`);
  const blocked = (a: typeof cells[number], b: typeof cells[number]) => {
    if (a.row === b.row) { for (let c = Math.min(a.col, b.col) + 1; c < Math.max(a.col, b.col); c++) if (!free(a.row, c)) return true; }
    if (a.col === b.col) { for (let r = Math.min(a.row, b.row) + 1; r < Math.max(a.row, b.row); r++) if (!free(r, a.col)) return true; }
    return false;
  };

  // Edges that say the same thing between the same two entities are one arrow that several actions light.
  type LabelBox = { x: number; y: number; w: number; h: number };
  const edges: Array<{
      from: string, to: string, label: string, lines: string[], kind: string, actions: string[],
      shape: string, lw: number, lh: number, side?: string, up?: boolean, k: number, n: number,
      geo?: ReturnType<typeof cubic>, spots?: LabelBox[], box?: LabelBox
    }> = [];
  for (const g of diagram.edges) {
    if (!index.has(g.from) || !index.has(g.to) || !actions.has(g.actionId)) continue;
    const label = g.label || shortLabel(actions.get(g.actionId), g.actionId).toLowerCase();
    const same = edges.find((m) => m.from === g.from && m.to === g.to && m.label === label && m.kind === g.kind);
    if (same) { if (!same.actions.includes(g.actionId)) same.actions.push(g.actionId); continue; }
    const a = cells[index.get(g.from)!];
    const b = cells[index.get(g.to)!];
    const detour = g.kind === 'retry' || blocked(a, b);
    const shape = g.from === g.to ? 'loop' : a.row === b.row ? (detour ? 'arc' : 'h') : a.col === b.col ? (detour ? 'bow' : 'v') : 's';
    const lines = shape === 'h' ? splitTwoLines(label, F_PILL, M_PILL_WRAP) : [label];
    const lw = Math.ceil(Math.max(...lines.map((ln) => textW(ln, F_PILL)))) + 12;
    const lh = lines.length > 1 ? M_LABEL_H + M_LABEL_LINE : M_LABEL_H;
    edges.push({ k: 0, n: 1, from: g.from, to: g.to, label, lines, kind: g.kind, actions: [g.actionId], shape, lw, lh });
  }
  // Arrows that share a pair of entities and a shape run side by side: k of n.
  const lanes = new Map<string, typeof edges>();
  for (const m of edges) {
    const key = `${[m.from, m.to].sort().join('|')}|${m.shape}`;
    const lane = lanes.get(key) ?? [];
    lanes.set(key, lane.concat(m));
  }
  for (const lane of lanes.values()) lane.forEach((m, k) => { m.k = k; m.n = lane.length; });

  // Columns are as wide as the canvas allows, with air between them for the widest label set there.
  const inner = Math.max(0, avail - MX * 2);
  // A narrow canvas gives the air back to the cards: their names matter more than the margins of a label.
  const widest = Math.max(0, ...edges.filter((m) => m.shape === 'h').map((m) => m.lw));
  // The columns stand well apart wherever the canvas has the room; only a map that would otherwise scroll sits closer.
  // …and a label that runs along a gap keeps air at both ends, so it never leans on a card.
  const [gapMin, air] = [[M_GAP_MIN, 12], [64, 10]].find(([g, a]) => C * M_CW_MIN + (C - 1) * Math.max(g, widest + a) <= inner) ?? [M_GAP_TIGHT, 4];
  const across = (g: number) => Math.floor((inner - (C - 1) * Math.max(gapMin, widest + Math.max(g, air))) / C);
  // Cards expand to fit entity titles, steady-state key+value pairs, and changed "before -> after" rows when space permits.
  const titleWish = Math.max(0, ...ents.map((e) => Math.min(M_CW_MAX, textW(e.label, F_ENT) + PAD * 2 + 16)));
  const wish = Math.max(titleWish, ...ents.flatMap((e) => e.vars.flatMap((v) => {
    const keyW = textW(entityKey(e, v, M_CW_MAX - PAD * 2), F_EKEY) + 8;
    const steady = Math.max(0, ...steps.map((st) => keyW + textW(shown(st.state[v.name], v.unit), F_EVAL) + PAD * 2));
    return [
      Math.min(M_CW_MAX, steady),
      ...steps.map((st, i) => (i && st.changed.includes(v.name) ? keyW + textW(`${sansUnit(shown(steps[i - 1].state[v.name], v.unit), shown(st.state[v.name], v.unit))} → ${shown(st.state[v.name], v.unit)}`, F_EVAL) + PAD * 2 : 0)),
    ];
  })));
  const easy = clamp(M_CW_MIN, M_CW_MAX, across(18) >= M_CW_EASY ? across(18) : Math.min(M_CW_EASY, across(8)));
  const cw = Math.max(easy, Math.min(Math.ceil(wish), M_CW_WIDE, across(air)));
  let gap = C > 1 ? clamp(Math.max(gapMin, widest + air), M_GAP_MAX, (inner - C * cw) / (C - 1)) : 0;
  // A loop on a card at the edge of the grid runs in the margin beside it. Where the margins have
  // no room for it and its name, the columns give up some of the air between them, and the grid
  // steps aside: what sits in the middle of the canvas is the drawing, loop and all.
  const lane = (m: typeof edges[number]) => 34 + m.lw + 8;
  const loopsAt = (test: (cell: typeof cells[number]) => boolean) => Math.max(0, ...edges.filter((m) => m.shape === 'loop' && test(cells[index.get(m.from)!])).map(lane));
  const laneR = loopsAt((a) => a.col === C - 1);
  const laneL = loopsAt((a) => a.col === 0 && C > 1 && !free(a.row, 1));
  const short = laneL + laneR - (inner - C * cw - (C - 1) * gap);
  if (short > 0 && C > 1) gap = Math.max(gapMin, widest + air, gap - short / (C - 1));
  const gridW = C * cw + (C - 1) * gap;
  const W = Math.ceil(Math.max(avail, gridW + MX * 2));
  const aside = laneL + laneR > 0 && W - gridW - MX * 2 >= laneL + laneR;
  const x0 = (W - gridW + (aside ? laneL - laneR : 0)) / 2;
  const room = cw - PAD * 2;

  // A loop leaves from whichever side of its card has nothing beside it; an arc bends into the
  // gap between two rows, or outside the grid when there is only one.
  let laneTop = false;
  let laneBottom = false;
  for (const m of edges) {
    const a = cells[index.get(m.from)!];
    if (m.shape === 'loop') {
      const fitsR = W - x0 - gridW >= lane(m) - 0.5;
      const fitsL = x0 >= lane(m) - 0.5;
      m.side = free(a.row, a.col + 1) && (a.col < C - 1 || fitsR) ? 'right' : free(a.row, a.col - 1) && (a.col > 0 || fitsL) ? 'left' : a.row === 0 ? 'top' : 'bottom';
      if (m.side === 'top' && a.row === 0) laneTop = true;
      if (m.side === 'bottom' && a.row === R - 1) laneBottom = true;
    } else if (m.shape === 'arc') {
      m.up = a.row > 0 || R === 1;
      if (m.up && a.row === 0) laneTop = true;
    }
  }

  // A row that cannot fit its key + value (or key + before -> after) cleanly on one line becomes
  // two lines tall at every step so neither the key nor the value is truncated to a single letter.
  const titles = ents.map((e) => wrapTitle(e.label, room - 16));
  const keys = ents.map((e) => e.vars.map((v) => entityKey(e, v, room)));
  const tall = ents.map((e, i) => e.vars.map((v, k) => {
    const keyW = textW(keys[i][k], F_EKEY) + 8;
    const bare = bareRow(steps, v, keyW, room);
    const crowdedSteady = steps.some((st) => {
      const valW = textW(shown(st.state[v.name], v.unit), F_EVAL);
      return keyW + valW > room * 1.05;
    });
    return crowdedSteady || steps.some((st, n) => n > 0 && st.changed.includes(v.name)
      && !beside(keyW, shown(steps[n - 1].state[v.name], v.unit), shown(st.state[v.name], v.unit), room, bare).fits);
  }));
  const headOf = (e: typeof ents[number], i: number) => (titles[i].length > 1 ? M_TITLE_LINE : 0) + (e.role ? 37 : 25);
  const height = (e: typeof ents[number], i: number, extra = tall[i].filter(Boolean).length) => {
    const head = headOf(e, i);
    return e.vars.length ? head + 7 + e.vars.length * M_LINE + extra * M_PAIR : head + (e.role ? 3 : 5);
  };
  const rowsOf = (extra?: number) => Array.from({ length: R }, (_, r) => Math.max(...ents.map((e, i) => (cells[i].row === r ? height(e, i, extra) : 0))));
  const rowH = rowsOf();
  // The height two-line rows add comes out of the air between the rows first, down to its least.
  const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);
  const rowAir = R > 1 ? Math.max(M_ROW_GAP_MIN, M_ROW_GAP - (sum(rowH) - sum(rowsOf(0))) / (R - 1)) : M_ROW_GAP;
  const top = M_TOP + (laneTop ? M_LANE : 0);
  const bottom = M_TOP + (laneBottom ? M_LANE : 0);
  const natural = top + sum(rowH) + (R - 1) * rowAir + bottom;
  const H = Math.max(M_MIN_H, natural);
  // Spare height goes between the rows first (that is where the labels are), then round the outside.
  const grow = R > 1 ? Math.min(H - natural, (M_ROW_GAP_MAX - rowAir) * (R - 1)) : 0;
  const rowGap = rowAir + (R > 1 ? grow / (R - 1) : 0);
  const rowY: number[] = [];
  rowH.reduce((y, h, r) => { rowY[r] = y; return y + h + rowGap; }, top + (H - natural - grow) / 2);

  const cards = ents.map((e, i) => {
    const { row, col } = cells[i];
    const h = height(e, i);
    const x = x0 + col * (cw + gap);
    const y = rowY[row] + (rowH[row] - h) / 2;
    return {
      ent: e, row, col, x, y, w: cw, h, cx: x + cw / 2, cy: y + h / 2,
      head: headOf(e, i),
      titleLines: titles[i], role: e.role ? snug(e.role, F_ROLE, room) : null,
      keys: keys[i], tall: tall[i],
      // How far below the divider each row starts: a two-line row pushes the ones under it down.
      drop: tall[i].map((_, k: number) => k * M_LINE + tall[i].slice(0, k).filter(Boolean).length * M_PAIR),
    };
  });
  const cardOf = (id: string) => cards[index.get(id)!];

  for (const m of edges) {
    const a = cardOf(m.from);
    const b = cardOf(m.to);
    const spread = m.k - (m.n - 1) / 2;
    if (m.shape === 'h') {
      const dir = b.cx > a.cx ? 1 : -1;
      const y = a.cy + spread * Math.min(18, (Math.min(a.h, b.h) - 14) / Math.max(1, m.n - 1));
      m.geo = line({ x: dir > 0 ? a.x + cw : a.x, y }, { x: dir > 0 ? b.x - EDGE_STOP : b.x + cw + EDGE_STOP, y });
    } else if (m.shape === 'v') {
      const down = b.cy > a.cy;
      const x = a.cx + spread * 26;
      m.geo = line({ x, y: down ? a.y + a.h : a.y }, { x, y: down ? b.y - EDGE_STOP : b.y + b.h + EDGE_STOP });
    } else if (m.shape === 'arc') {
      const dir = b.cx > a.cx ? 1 : -1;
      const sign = m.up ? -1 : 1;
      // It leaves and lands near the corners, clear of an arrow that runs straight out of the middle.
      const inset = Math.max(10, cw / 2 - 14 - m.k * 12);
      // Between two rows it rises well clear of the cards it joins: far enough to read as a path of
      // its own, and (with half the gap as its ceiling) never as far as what sits in the middle of it.
      // Bent outside the grid it has only its lane.
      const outside = m.up ? a.row === 0 : a.row === R - 1;
      const lift = sign * ((outside ? 32 : Math.min(44, rowGap / 2 + 4)) + m.k * 14);
      const ya = m.up ? a.y : a.y + a.h;
      const yb = m.up ? b.y : b.y + b.h;
      const sx = a.cx + dir * inset;
      const tx = b.cx - dir * inset;
      m.geo = cubic({ x: sx, y: ya }, { x: sx, y: ya + lift }, { x: tx, y: yb + lift }, { x: tx, y: yb + sign * EDGE_STOP });
    } else if (m.shape === 'bow') {
      const sign = a.col < C - 1 ? 1 : -1;
      const x = sign > 0 ? a.x + cw : a.x;
      const out = sign * (40 + m.k * 12);
      const lean = b.cy > a.cy ? 8 : -8;
      m.geo = cubic({ x, y: a.cy + lean }, { x: x + out, y: a.cy + lean }, { x: x + out, y: b.cy - lean }, { x: x + sign * EDGE_STOP, y: b.cy - lean });
    } else if (m.shape === 's') {
      const dir = b.cx > a.cx ? 1 : -1;
      const down = b.cy > a.cy;
      const inset = Math.max(10, cw / 2 - 24 - m.k * 14);
      const sx = a.cx + dir * inset;
      const tx = b.cx - dir * inset;
      const y1 = down ? a.y + a.h : a.y;
      const y2 = down ? b.y : b.y + b.h;
      const ym = (y1 + y2) / 2;
      m.geo = cubic({ x: sx, y: y1 }, { x: sx, y: ym }, { x: tx, y: ym }, { x: tx, y: y2 + (down ? -EDGE_STOP : EDGE_STOP) });
    } else if (m.side === 'right' || m.side === 'left') {
      const sign = m.side === 'right' ? 1 : -1;
      const x = sign > 0 ? a.x + cw : a.x;
      const reach = Math.min(8, a.h / 2 - 8);
      m.geo = cubic({ x, y: a.cy - reach }, { x: x + sign * 36, y: a.cy - reach - 16 }, { x: x + sign * 36, y: a.cy + reach + 16 }, { x: x + sign * EDGE_STOP, y: a.cy + reach });
    } else {
      const sign = m.side === 'top' ? -1 : 1;
      const y = sign < 0 ? a.y : a.y + a.h;
      m.geo = cubic({ x: a.cx - 10, y }, { x: a.cx - 28, y: y + sign * 34 }, { x: a.cx + 28, y: y + sign * 34 }, { x: a.cx + 10, y: y + sign * EDGE_STOP });
    }
  }

  // Each label takes the first of its places that touches nothing: no card, no other arrow, no
  // other label. Where every place touches something, the one that touches least. They start in
  // their first places and take turns moving until none wants to, so a label gives way to a
  // neighbour that has nowhere else to go.
  const boxAt = (m: typeof edges[number], cx: number, cy: number) => ({ x: cx - m.lw / 2, y: cy - m.lh / 2, w: m.lw, h: m.lh });
  const cost = (m: typeof edges[number], box: Rect) => {
    let n = 0;
    if (box.x < 2 || box.y < 1 || box.x + box.w > W - 2 || box.y + box.h > H - 1) n += 100;
    for (const c of cards) if (overlaps(box, c, 2)) n += 100;
    for (const other of edges) if (other !== m && other.box && overlaps(box, other.box, 3)) n += 50;
    // Two labels that merely stand close read as one: a place with air round it is worth a small move.
    for (const other of edges) if (other !== m && other.box && !overlaps(box, other.box, 3) && overlaps(box, other.box, 10)) n += 4;
    for (const other of edges) if (other !== m && other.geo!.pts.some((p) => overlaps(box, { x: p.x, y: p.y, w: 0, h: 0 }, 3))) n += 10;
    return n;
  };
  for (const m of edges) {
    const mid = m.geo!.at(0.5);
    const a = cardOf(m.from);
    const off = m.lh / 2 + 4;
    const lower = m.n > 1 && m.k >= m.n / 2;
    let spots;
    if (m.shape === 'h') {
      // In a gap barely wider than the label, the label stands a little further off: clear of the arrowhead under its end.
      // Centred in the gap itself, not on the line: the line stops short of the card it points at.
      const gx = (Math.min(a.x, cardOf(m.to).x) + cw + Math.max(a.x, cardOf(m.to).x)) / 2;
      const reach = (Math.abs(cardOf(m.to).x - a.x) - cw - m.lw) / 2;
      const clear = reach < 14 ? off + 2 : off;
      const above = [gx, mid.y - clear];
      const below = [gx, mid.y + clear];
      spots = [...(lower ? [below, above] : [above, below]), [gx, mid.y]];
    } else if (m.shape === 'v') {
      const right = [mid.x + 7 + m.lw / 2, mid.y];
      const left = [mid.x - 7 - m.lw / 2, mid.y];
      // Beside the middle of the shaft, else a little way along it, else set into it.
      const slide = Math.min(14, Math.abs(m.geo!.at(1).y - m.geo!.at(0).y) / 2 - M_LABEL_H / 2 - 8);
      const sides = m.n > 1 && !lower ? [left, right] : [right, left];
      const along = slide >= 6 ? [-slide, slide].flatMap((dy) => sides.map(([x, y]) => [x, y + dy])) : [];
      // A shaft on its own, long enough to show above and below its name, wears the name on itself:
      // centred, where nothing else on the map runs. Two shafts side by side keep their names outside.
      const onShaft = m.n === 1 && slide >= 10;
      spots = onShaft ? [[mid.x, mid.y], ...sides, ...along] : [...sides, ...along, [mid.x, mid.y]];
    } else if (m.shape === 'loop' && (m.side === 'right' || m.side === 'left')) {
      const sign = m.side === 'right' ? 1 : -1;
      spots = [[mid.x + sign * (6 + m.lw / 2), mid.y], [mid.x + sign * (m.lw / 2 - 8), a.cy - a.h / 2 - 2], [mid.x + sign * (m.lw / 2 - 8), a.cy + a.h / 2 + 2], [mid.x, mid.y]];
    } else if (m.shape === 'loop') {
      const sign = m.side === 'top' ? -1 : 1;
      spots = [[mid.x + 22 + m.lw / 2, mid.y - sign * 6], [mid.x - 22 - m.lw / 2, mid.y - sign * 6], [mid.x, mid.y]];
    } else if (m.shape === 'bow') {
      const sign = mid.x > a.cx ? 1 : -1;
      spots = [[mid.x + sign * (6 + m.lw / 2), mid.y], [mid.x, mid.y]];
    } else {
      // An arc or a diagonal: the label is set into the line, at its middle or a little along it.
      spots = [0.5, 0.38, 0.62, 0.28, 0.72].map((t) => { const p = m.geo!.at(t); return [p.x, p.y]; });
    }
    m.spots = spots.map(([x, y]) => boxAt(m, x, y));
    [m.box] = m.spots;
  }
  for (let sweep = 0; sweep < 3; sweep++) {
    for (const m of edges) m.box = m.spots!.map((box, i) => ({ box, n: cost(m, box) + i * 0.1 })).sort((p, q) => p.n - q.n)[0].box;
  }
  const placed = edges.map(edge => {
    if (!edge.geo || !edge.box) throw new Error('Missing diagram edge geometry');
    return { ...edge, geo: edge.geo, box: edge.box };
  });
  return { W, H, cw, room, cards, edges: placed, cardOf };
}

/**
 * Which arrows a step lights. An action may be drawn as several arrows (a webhook reaches the
 * handler, the handler refunds the card); at a given step only those that moved something count:
 * the far end changed (or was reset), and not merely because of another arrow of the same step
 * whose own source moved. A step that changed nothing an arrow points at still lights the arrows
 * it came along.
 */
function mapFiring(lay: ReturnType<typeof layoutMap>, steps: Steps) {
  const holds = (id: string) => lay.cardOf(id).ent.vars;
  // A reset to a fixed value ("the cure clock starts at 0") is an event even when the value was already there.
  const fixed = new Map(activeIR().actions.map((a) => [a.id, new Set(a.effects.filter((e) => { try { return ['num', 'str', 'bool'].includes(parse(e.expr).t); } catch { return false; } }).map((e) => e.var))]));
  return steps.map((st, i) => {
    if (!i || !st.actionId) return new Set<typeof lay.edges[number]>();
    const moved = (id: string) => holds(id).some((v) => st.changed.includes(v.name) || fixed.get(st.actionId!)?.has(v.name));
    const blank = (id: string) => !holds(id).length;
    const mine = lay.edges.filter((m) => m.actions.includes(st.actionId!));
    let lit = mine.filter((m) => (blank(m.to) ? blank(m.from) || moved(m.from) : moved(m.to)));
    lit = lit.filter((m) => blank(m.from) || moved(m.from) || !lit.some((o) => o !== m && o.to === m.to && !blank(o.from) && moved(o.from)));
    if (!lit.length) lit = mine.filter((m) => moved(m.from));
    return new Set(lit.length ? lit : mine);
  });
}

export function drawMap(lay: ReturnType<typeof layoutMap>, run: Run, step: number) {
  const { steps } = run;
  const { cw, room } = lay;
  const cur = steps[step];
  const prev = step > 0 ? steps[step - 1].state : null;
  const failing = cur.violated.length > 0;
  const actions = new Map(activeIR().actions.map((a) => [a.id, a]));
  const firing = mapFiring(lay, steps);
  const holds = (c: typeof lay.cards[number], names: string[]) => c.ent.vars.some((v) => names.includes(v.name));
  const touchedAt = (c: typeof lay.cards[number], i: number) => i > 0 && (holds(c, steps[i].changed) || [...firing[i]].some((m) => m.from === c.ent.id || m.to === c.ent.id));
  // Who a violated guarantee is violated *by*: the holder of the forbidden value wears the mark.
  // Whoever merely set the failure off is drawn as any other actor this step touched.
  const { offending } = failing ? blameStep(cur, prev) : { offending: new Set<string>() };
  // Clicking something takes the trace to the next step that involves it, round and round.
  const nextOf = (hits: number[]) => hits.find((i: number) => i > step) ?? hits[0];
  const press = (go: (() => void) | null) => (go ? { onclick: go, onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } } } : {});

  const lineEls = [];
  const labelEls = [];
  for (const m of lay.edges) {
    const fired = steps.map((_, i) => i).filter((i) => firing[i].has(m));
    const cls = fired.includes(step) ? 'active' : fired.some((i: number) => i < step) ? 'walked' : 'ahead';
    const bad = cls === 'active' && failing;
    const target = nextOf(fired);
    const go = fired.length && target !== step ? () => setStep(target) : null;
    const names = m.actions.map((id) => actions.get(id)?.label ?? id);
    const say = `${lay.cardOf(m.from).ent.label} → ${lay.cardOf(m.to).ent.label}: ${names.join('; ')}`;
    const when = fired.length ? `Step ${fired.join(', ')} of this trace` : 'Does not happen in this trace';
    const sel = S.sel && m.actions.some((id) => actions.get(id)?.clauseId === S.sel);
    lineEls.push(s('g', { class: ['edge', cls, bad && 'bad', sel && 'sel', m.kind === 'retry' && 'retry', go && 'go'], ...press(go) },
      s('path', { class: 'edge-line', d: m.geo.d, pathLength: cls === 'active' ? '400' : null, 'marker-end': `url(#${cls === 'active' ? (bad ? 'mk-bad' : 'mk-active') : cls === 'walked' ? 'mp-walked' : 'mp-ahead'})` }),
      go ? s('path', { class: 'edge-grab', d: m.geo.d }) : null));
    labelEls.push(s('g', { class: ['pill', cls, bad && 'bad', !go && 'still'], role: go ? 'button' : 'img', tabindex: go ? '-1' : null, 'aria-label': `${say}. ${when}.`, ...press(go) },
      s('title', null, `${say}\n${when}${go ? `\n\nClick to go to step ${target}.` : ''}`),
      s('rect', { x: m.box.x, y: m.box.y, width: m.box.w, height: m.box.h, rx: 5 }),
      m.lines.length > 1
        ? s('text', { x: m.box.x + m.box.w / 2, y: m.box.y + M_LABEL_H / 2 + 3.5, 'text-anchor': 'middle' },
          m.lines.map((ln, idx) => s('tspan', { x: m.box.x + m.box.w / 2, dy: idx ? M_LABEL_LINE : 0 }, ln)))
        : s('text', { x: m.box.x + m.box.w / 2, y: m.box.y + M_LABEL_H / 2 + 3.9, 'text-anchor': 'middle' }, m.label)));
  }

  const cardEls = lay.cards.map((c) => {
    const { ent, x, y, h } = c;
    const on = touchedAt(c, step);
    const bad = failing && holds(c, [...offending]);
    const hits = steps.map((_, i) => i).filter((i) => touchedAt(c, i));
    const target = nextOf(hits);
    const go = hits.length && target !== step ? () => setStep(target) : null;
    const div = c.head;
    const facts: string[] = [];
    const rowEls = ent.vars.map((v, k) => {
      const base = y + div + 14 + c.drop[k];
      const chg = step > 0 && cur.changed.includes(v.name);
      const now = shown(cur.state[v.name], v.unit);
      const was = chg && prev ? shown(prev![v.name], v.unit) : null;
      const key = c.keys[k];
      const keyW = textW(key, F_EKEY) + 8;
      // The value the violated guarantee forbids: the one row of the card in the violation colour.
      const off = failing && offending.has(v.name);
      const squeeze = (text: string, max: number, extra = 0) => (textW(text, F_EVAL) + extra > max ? { textLength: max, lengthAdjust: 'spacingAndGlyphs' } : null);
      const within = (text: string, max: number) => (textW(text, F_EVAL) <= max * 1.1 ? text : fit(text, F_EVAL, max));
      facts.push(`${v.label}: ${was ? `${was} → ${now}` : now}${off ? ' (violates)' : ''}`);
      if (c.tall[k]) {
        // Two lines: the name, with the value it had beside it on the step that changed it; under
        // them the value it has now, which therefore never moves.
        const before = was ? within(was, room - keyW) : null;
        const after = within(now, was ? room - textW('→ ', F_EVAL) : room);
        return s('g', { class: ['ent-row', 'tall', chg && 'chg', off && 'off'] },
          chg ? s('rect', { class: 'ent-chg', x: x + 3, y: base - 11, width: cw - 6, height: M_LINE + M_PAIR, rx: 4 }) : null,
          s('text', { class: 'ent-k', x: x + PAD, y: base }, key),
          before ? s('text', { class: 'ent-v ent-w', x: x + cw - PAD, y: base, 'text-anchor': 'end', ...squeeze(before, room - keyW) }, before) : null,
          s('text', { class: ['ent-v', chg && 'chg'], x: x + cw - PAD, y: base + M_PAIR, 'text-anchor': 'end', ...squeeze(was ? `→ ${after}` : after, room) },
            was ? [s('tspan', { class: 'to' }, '→ '), s('tspan', null, after)] : after));
      }
      // One line. A row always says whose value it is: the name stays unless the value needs the
      // whole row, and a change is said in full, before → after (layoutMap made the row tall otherwise).
      const bare = bareRow(steps, v, keyW, room);
      const { was: from, alone, valueRoom, whole, close } = was ? beside(keyW, was, now, room, bare) : { alone: bare && textW(now, F_EVAL) > (room - keyW) * 1.1, valueRoom: 0 };
      const span = was ? valueRoom : alone ? room : room - keyW;
      const text = whole ? `${from} → ${now}` : close ? `${from}→${now}` : within(now, span);
      return s('g', { class: ['ent-row', chg && 'chg', off && 'off'] },
        chg ? s('rect', { class: 'ent-chg', x: x + 3, y: base - 11, width: cw - 6, height: M_LINE, rx: 4 }) : null,
        alone ? null : s('text', { class: 'ent-k', x: x + PAD, y: base }, key),
        s('text', { class: ['ent-v', chg && 'chg'], x: x + cw - PAD, y: base, 'text-anchor': 'end', ...squeeze(text, span, close ? 6 : 0) },
          whole ? [s('tspan', { class: 'was' }, from), s('tspan', { class: 'to' }, ' → '), s('tspan', null, now)]
            : close ? [s('tspan', { class: 'was' }, from), s('tspan', { class: 'to', dx: 3 }, '→'), s('tspan', { dx: 3 }, now)] : text));
    });
    const fx = x + cw - PAD - 5;
    const fy = y + 13;
    const say = `${ent.label}${ent.role ? `, ${ent.role}` : ''}`;
    const note = bad ? 'Holds the value that violates a guarantee at this step' : on ? 'Involved in this step' : '';
    return s('g', {
      class: ['ent', on && 'on', bad && 'bad', go && 'go'], tabindex: go ? '0' : null, role: go ? 'button' : 'img',
      'aria-label': `${say}. ${facts.join('. ')}${note ? `. ${note}` : ''}`, ...press(go),
    },
    s('title', null, `${say}${facts.length ? `\n${facts.join('\n')}` : ''}${note ? `\n\n${note}.` : ''}${go ? `\nClick to go to step ${target}.` : ''}`),
    s('rect', { class: 'ent-box', x, y, width: cw, height: h, rx: 6 }),
    c.titleLines.map((ln, idx) => s('text', { class: 'ent-t', x: x + PAD, y: y + 17 + idx * M_TITLE_LINE, ...ln.squeeze }, ln.text)),
    c.role ? s('text', { class: 'ent-r', x: x + PAD, y: y + 30 + (c.titleLines.length > 1 ? M_TITLE_LINE : 0), ...c.role.squeeze }, c.role.text) : null,
    ent.vars.length ? s('line', { class: 'ent-div', x1: x + 0.6, x2: x + cw - 0.6, y1: y + div, y2: y + div }) : null,
    rowEls,
    bad ? s('circle', { class: 'flag', cx: fx, cy: fy, r: 7 }) : null,
    bad ? s('path', { class: 'cross', d: `M ${fx - 2.8} ${fy - 2.8} l 5.6 5.6 M ${fx + 2.8} ${fy - 2.8} l -5.6 5.6` }) : null);
  });

  return s('svg', { class: 'graph map', viewBox: `0 0 ${lay.W} ${lay.H}`, width: lay.W, height: lay.H, role: 'group', 'aria-label': 'System map: who holds what, and which action moves it' },
    s('defs', null, marker('mp-ahead'), marker('mp-walked'), marker('mk-active'), marker('mk-bad')),
    s('g', null, lineEls), s('g', null, cardEls), s('g', null, labelEls));
}
