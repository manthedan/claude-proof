import {
  textW, fit, spaced, type Point, type Rect, type Steps, shown, shortLabel, F_PILL, F_HEAD, F_SUB,
  F_TITLE, F_VAL, MX, PAD, clamp, EDGE_STOP, type Run, svgRoot, cubic, overlaps, squeeze, press, violFlag,
  edgeMarker, actionMap, varMap, splitTwoLines, deltaSpans,
} from './view-canvas-common.ts';
import type { VarDef, DiagramDef } from '../shared/types.ts';
import { activeIR, setStep, S } from './state.ts';
import { parse } from '../shared/expr.ts';
import { blameStep } from './blame.ts';
import { s, mapPush } from './dom.ts';

const M_CW_MIN = 136, M_CW_MAX = 184, M_CW_WIDE = 244, M_CW_EASY = 152;
const M_GAP_MIN = 72, M_GAP_TIGHT = 56, M_GAP_MAX = 160, M_PILL_WRAP = 112;
const M_ROW_GAP = 76, M_ROW_GAP_MIN = 56, M_ROW_GAP_MAX = 86, M_TOP = 7, M_MIN_H = 212, M_LANE = 32;
const M_ROWS_MAX = 4, M_PAIR = 13, M_LINE = 15, M_LABEL_H = 16, M_LABEL_LINE = 12, M_TITLE_LINE = 14, M_KEY_SHARE = 0.44;
const TRAILING = new Set(['of', 'on', 'the', 'for', 'in', 'to', 'a', 'an', 'at', 'by', 'is', 'was']);
const stem = (word: string) => word.toLowerCase().replace(/[^a-z0-9]/g, '').replace(/s$/, '');
const line = (p0: Point, p3: Point) => cubic(
  p0, { x: p0.x + (p3.x - p0.x) / 3, y: p0.y + (p3.y - p0.y) / 3 },
  { x: p0.x + ((p3.x - p0.x) * 2) / 3, y: p0.y + ((p3.y - p0.y) * 2) / 3 }, p3,
);
const snug = (text: string, font: string, max: number) => {
  const w = textW(text, font);
  return w <= max ? { text, squeeze: null } : w <= max * 1.1 ? { text, squeeze: { textLength: Math.floor(max), lengthAdjust: 'spacingAndGlyphs' } } : { text: fit(text, font, max), squeeze: null };
};
const wrapTitle = (label: string, max: number) => (textW(label, F_HEAD) <= max * 1.08 ? [snug(label, F_HEAD, max)] : splitTwoLines(label, F_HEAD, max).map((l) => snug(l, F_HEAD, max)));

function entityKey(ent: { label: string }, v: VarDef, room: number) {
  const own = new Set([...ent.label.split(/\s+/), ent.label].map(stem));
  const cut = (text: string) => {
    const words = spaced(text).split(/\s+/).filter((w) => w && !own.has(stem(w)));
    while (words.length && TRAILING.has(words.at(-1)!.toLowerCase())) words.pop();
    return words.join(' ').toLowerCase();
  };
  const fromLabel = cut(v.label);
  return fromLabel && textW(fromLabel, F_SUB) <= room * M_KEY_SHARE ? fromLabel : cut(v.name) || fromLabel || spaced(v.name).toLowerCase();
}

/** Row labels of one entity card. Keys that collide once shortened ("SCP verdict" and "RCP verdict" under "… (SCP & RCP)") fall back to the full label, then the name. */
function entityKeys(ent: { label: string; vars: VarDef[] }, room: number) {
  const clash = (keys: string[], i: number) => keys.indexOf(keys[i]) !== keys.lastIndexOf(keys[i]);
  const short = ent.vars.map((v) => entityKey(ent, v, room)), full = short.map((k, i) => (clash(short, i) ? spaced(ent.vars[i].label || ent.vars[i].name).toLowerCase() : k));
  return full.map((k, i) => (clash(full, i) ? spaced(ent.vars[i].name).toLowerCase() : k));
}

const bareRow = (steps: Steps, v: VarDef, keyW: number, room: number) => {
  const longest = Math.max(0, ...steps.map((st) => textW(shown(st.state[v.name], v.unit), F_TITLE)));
  return longest > (room - keyW) * 1.1 && longest <= room;
};
const sansUnit = (was: string, now: string) => {
  const a = /^(.*\d)(\s+\D+)$/.exec(was), b = /^(.*\d)(\s+\D+)$/.exec(now);
  return a && b && a[2] === b[2] ? a[1] : was;
};
// A changed value is drawn bold, so it is measured bold: measured lighter, "awaiting → terminated" ran into its own key or the card edge.
function beside(keyW: number, before: string, now: string, room: number, bare: boolean) {
  const was = sansUnit(before, now), alone = bare && textW(now, F_VAL) > (room - keyW) * 1.1, valueRoom = alone ? room : room - keyW;
  const whole = textW(`${was} → ${now}`, F_VAL) <= valueRoom * 1.1, close = !whole && textW(`${was}→${now}`, F_VAL) + 6 <= valueRoom * 1.08;
  return { was, alone, valueRoom, whole, close, fits: whole || close };
}

export function layoutMap(diagram: DiagramDef, avail = 800, steps: Steps = []) {
  const byVar = varMap(), actions = actionMap();
  const ents = diagram.entities.map((e) => ({ ...e, vars: e.vars.map((n) => byVar.get(n)).filter((v): v is VarDef => Boolean(v)).slice(0, M_ROWS_MAX) }));
  const index = new Map(ents.map((e, i) => [e.id, i]));
  const hinted = ents.every((e) => Number.isInteger(e.row) && Number.isInteger(e.col)) && new Set(ents.map((e) => `${e.row}:${e.col}`)).size === ents.length;
  const rank = (key: 'row' | 'col') => {
    const used = [...new Set(ents.map((e) => e[key]!))].sort((a, b) => a - b);
    return (n: number) => used.indexOf(n);
  };
  const per = ents.length <= 3 ? ents.length : Math.ceil(ents.length / 2), [rowOf, colOf] = hinted ? [rank('row'), rank('col')] : [null, null];
  const cells = ents.map((e, i) => (hinted ? { row: rowOf!(e.row!), col: colOf!(e.col!) } : { row: Math.floor(i / per), col: i % per }));
  const R = Math.max(...cells.map((c) => c.row)) + 1, C = Math.max(...cells.map((c) => c.col)) + 1;
  const taken = new Set(cells.map((c) => `${c.row}:${c.col}`)), free = (row: number, col: number) => !taken.has(`${row}:${col}`);
  const blocked = (a: { row: number; col: number }, b: { row: number; col: number }) => {
    if (a.row === b.row) for (let c = Math.min(a.col, b.col) + 1; c < Math.max(a.col, b.col); c++) if (!free(a.row, c)) return true;
    if (a.col === b.col) for (let r = Math.min(a.row, b.row) + 1; r < Math.max(a.row, b.row); r++) if (!free(r, a.col)) return true;
    return false;
  };

  type MapEdge = {
    from: string; to: string; label: string; lines: string[]; kind: string; actions: string[];
    shape: string; lw: number; lh: number; side?: string; up?: boolean; k: number; n: number;
    geo?: ReturnType<typeof cubic>; spots?: Rect[]; box?: Rect;
  };
  const edges: MapEdge[] = [];
  for (const g of diagram.edges) {
    if (!index.has(g.from) || !index.has(g.to) || !actions.has(g.actionId)) continue;
    const label = g.label || shortLabel(actions.get(g.actionId), g.actionId).toLowerCase();
    const same = edges.find((m) => m.from === g.from && m.to === g.to && m.label === label && m.kind === g.kind);
    if (same) {
      if (!same.actions.includes(g.actionId)) same.actions.push(g.actionId);
      continue;
    }
    const a = cells[index.get(g.from)!], b = cells[index.get(g.to)!], detour = g.kind === 'retry' || blocked(a, b);
    const shape = g.from === g.to ? 'loop' : a.row === b.row ? (detour ? 'arc' : 'h') : a.col === b.col ? (detour ? 'bow' : 'v') : 's';
    const lines = shape === 'h' ? splitTwoLines(label, F_PILL, M_PILL_WRAP) : [label];
    edges.push({
      k: 0, n: 1, from: g.from, to: g.to, label, lines, kind: g.kind, actions: [g.actionId], shape,
      lw: Math.ceil(Math.max(...lines.map((ln) => textW(ln, F_PILL)))) + 12, lh: lines.length > 1 ? M_LABEL_H + M_LABEL_LINE : M_LABEL_H,
    });
  }
  const lanes = new Map<string, MapEdge[]>();
  for (const m of edges) mapPush(lanes, `${[m.from, m.to].sort().join('|')}|${m.shape}`, m);
  for (const lane of lanes.values()) {
    lane.forEach((m, k) => {
      m.k = k;
      m.n = lane.length;
    });
  }

  const inner = Math.max(0, avail - MX * 2), widest = Math.max(0, ...edges.filter((m) => m.shape === 'h').map((m) => m.lw));
  const [gapMin, air] = [[M_GAP_MIN, 12], [64, 10]].find(([g, a]) => C * M_CW_MIN + (C - 1) * Math.max(g, widest + a) <= inner) ?? [M_GAP_TIGHT, 4];
  const across = (g: number) => Math.floor((inner - (C - 1) * Math.max(gapMin, widest + Math.max(g, air))) / C);
  const titleWish = Math.max(0, ...ents.map((e) => Math.min(M_CW_MAX, textW(e.label, F_HEAD) + PAD * 2 + 16)));
  const wish = (keyRoom: number) => Math.max(titleWish, ...ents.flatMap((e) => {
    const wide = entityKeys(e, keyRoom);
    return e.vars.flatMap((v, k) => {
      const keyW = textW(wide[k], F_SUB) + 8;
      return [
        Math.min(M_CW_MAX, Math.max(0, ...steps.map((st) => keyW + textW(shown(st.state[v.name], v.unit), F_TITLE) + PAD * 2))),
        ...steps.map((st, i) => (i && st.changed.includes(v.name)
          ? keyW + textW(`${sansUnit(shown(steps[i - 1].state[v.name], v.unit), shown(st.state[v.name], v.unit))} → ${shown(st.state[v.name], v.unit)}`, F_VAL) + PAD * 2 : 0)),
      ];
    });
  }));
  const easy = clamp(M_CW_MIN, M_CW_MAX, across(18) >= M_CW_EASY ? across(18) : Math.min(M_CW_EASY, across(8)));
  // Row keys lengthen with the card, so size it twice: once for the keys a default card shows, then for the keys this card will actually draw.
  const sized = (keyRoom: number) => Math.max(easy, Math.min(Math.ceil(wish(keyRoom)), M_CW_WIDE, across(air)));
  const cw = sized(sized(M_CW_MAX - PAD * 2) - PAD * 2);
  let gap = C > 1 ? clamp(Math.max(gapMin, widest + air), M_GAP_MAX, (inner - C * cw) / (C - 1)) : 0;
  const lane = (m: MapEdge) => 42 + m.lw;
  const loopsAt = (test: (cell: { row: number; col: number }) => boolean) => Math.max(0, ...edges.filter((m) => m.shape === 'loop' && test(cells[index.get(m.from)!])).map(lane));
  const laneR = loopsAt((a) => a.col === C - 1), laneL = loopsAt((a) => a.col === 0 && C > 1 && !free(a.row, 1));
  const short = laneL + laneR - (inner - C * cw - (C - 1) * gap);
  if (short > 0 && C > 1) gap = Math.max(gapMin, widest + air, gap - short / (C - 1));
  const gridW = C * cw + (C - 1) * gap, W = Math.ceil(Math.max(avail, gridW + MX * 2));
  const aside = laneL + laneR > 0 && W - gridW - MX * 2 >= laneL + laneR;
  const x0 = (W - gridW + (aside ? laneL - laneR : 0)) / 2, room = cw - PAD * 2;

  let laneTop = false, laneBottom = false;
  for (const m of edges) {
    const a = cells[index.get(m.from)!];
    if (m.shape === 'loop') {
      m.side = free(a.row, a.col + 1) && (a.col < C - 1 || W - x0 - gridW >= lane(m) - 0.5) ? 'right'
        : free(a.row, a.col - 1) && (a.col > 0 || x0 >= lane(m) - 0.5) ? 'left' : a.row === 0 ? 'top' : 'bottom';
      if (m.side === 'top' && a.row === 0) laneTop = true;
      if (m.side === 'bottom' && a.row === R - 1) laneBottom = true;
    } else if (m.shape === 'arc') {
      m.up = a.row > 0 || R === 1;
      if (m.up && a.row === 0) laneTop = true;
    }
  }

  const titles = ents.map((e) => wrapTitle(e.label, room - 16)), keys = ents.map((e) => entityKeys(e, room));
  const tall = ents.map((e, i) => e.vars.map((v, k) => {
    const keyW = textW(keys[i][k], F_SUB) + 8, bare = bareRow(steps, v, keyW, room);
    return steps.some((st) => keyW + textW(shown(st.state[v.name], v.unit), F_TITLE) > room * 1.05)
      || steps.some((st, n) => n > 0 && st.changed.includes(v.name) && !beside(keyW, shown(steps[n - 1].state[v.name], v.unit), shown(st.state[v.name], v.unit), room, bare).fits);
  }));
  const headOf = (e: typeof ents[number], i: number) => (titles[i].length > 1 ? M_TITLE_LINE : 0) + (e.role ? 37 : 25);
  const height = (e: typeof ents[number], i: number, extra = tall[i].filter(Boolean).length) =>
    (e.vars.length ? headOf(e, i) + 7 + e.vars.length * M_LINE + extra * M_PAIR : headOf(e, i) + (e.role ? 3 : 5));
  const loopStack = (i: number) => {
    const n = edges.filter((m) => m.shape === 'loop' && m.from === ents[i].id && (m.side === 'left' || m.side === 'right')).length;
    return n > 1 ? n * (M_LABEL_H + 5) - 5 : 0;
  };
  const hLaneStack = (r: number) => Math.max(0, ...[...lanes.values()]
    .filter((l) => l.length > 2 && l[0].shape === 'h' && cells[index.get(l[0].from)!].row === r)
    .map((l) => l.reduce((acc, e) => acc + e.lh + 5, -5)));
  const rowsOf = (extra?: number) => Array.from({ length: R }, (_, r) => Math.max(hLaneStack(r), ...ents.map((e, i) => (cells[i].row === r ? Math.max(height(e, i, extra), loopStack(i)) : 0))));
  const rowH = rowsOf(), sum = (list: number[]) => list.reduce((a, b) => a + b, 0);
  const rowAir = R > 1 ? Math.max(M_ROW_GAP_MIN, M_ROW_GAP - (sum(rowH) - sum(rowsOf(0))) / (R - 1)) : M_ROW_GAP;
  const top = M_TOP + (laneTop ? M_LANE : 0), bottom = M_TOP + (laneBottom ? M_LANE : 0);
  const natural = top + sum(rowH) + (R - 1) * rowAir + bottom, H = Math.max(M_MIN_H, natural);
  const grow = R > 1 ? Math.min(H - natural, (M_ROW_GAP_MAX - rowAir) * (R - 1)) : 0;
  const rowGap = rowAir + (R > 1 ? grow / (R - 1) : 0), rowY: number[] = [];
  rowH.reduce((y, h, r) => {
    rowY[r] = y;
    return y + h + rowGap;
  }, top + (H - natural - grow) / 2);

  const cards = ents.map((e, i) => {
    const { row, col } = cells[i], h = height(e, i), x = x0 + col * (cw + gap), y = rowY[row] + (rowH[row] - h) / 2;
    return {
      ent: e, row, col, x, y, w: cw, h, cx: x + cw / 2, cy: y + h / 2, head: headOf(e, i),
      titleLines: titles[i], role: e.role ? snug(e.role, F_SUB, room) : null, keys: keys[i], tall: tall[i],
      drop: tall[i].map((_, k) => k * M_LINE + tall[i].slice(0, k).filter(Boolean).length * M_PAIR),
    };
  });
  const cardOf = (id: string) => cards[index.get(id)!];

  for (const m of edges) {
    const a = cardOf(m.from), b = cardOf(m.to), spread = m.k - (m.n - 1) / 2;
    if (m.shape === 'h') {
      const dir = b.cx > a.cx ? 1 : -1, y = a.cy + spread * Math.min(18, (Math.min(a.h, b.h) - 14) / Math.max(1, m.n - 1));
      m.geo = line({ x: dir > 0 ? a.x + cw : a.x, y }, { x: dir > 0 ? b.x - EDGE_STOP : b.x + cw + EDGE_STOP, y });
    } else if (m.shape === 'v') {
      const down = b.cy > a.cy, x = a.cx + spread * 26;
      m.geo = line({ x, y: down ? a.y + a.h : a.y }, { x, y: down ? b.y - EDGE_STOP : b.y + b.h + EDGE_STOP });
    } else if (m.shape === 'arc') {
      const dir = b.cx > a.cx ? 1 : -1, sign = m.up ? -1 : 1, inset = Math.max(10, cw / 2 - 14 - m.k * 12);
      const lift = sign * (((m.up ? a.row === 0 : a.row === R - 1) ? 32 : Math.min(44, rowGap / 2 + 4)) + m.k * 14);
      const ya = m.up ? a.y : a.y + a.h, yb = m.up ? b.y : b.y + b.h, sx = a.cx + dir * inset, tx = b.cx - dir * inset;
      m.geo = cubic({ x: sx, y: ya }, { x: sx, y: ya + lift }, { x: tx, y: yb + lift }, { x: tx, y: yb + sign * EDGE_STOP });
    } else if (m.shape === 'bow') {
      const sign = a.col < C - 1 ? 1 : -1, x = sign > 0 ? a.x + cw : a.x, out = sign * (40 + m.k * 12), lean = b.cy > a.cy ? 8 : -8;
      m.geo = cubic({ x, y: a.cy + lean }, { x: x + out, y: a.cy + lean }, { x: x + out, y: b.cy - lean }, { x: x + sign * EDGE_STOP, y: b.cy - lean });
    } else if (m.shape === 's') {
      const dir = b.cx > a.cx ? 1 : -1, down = b.cy > a.cy, inset = Math.max(10, cw / 2 - 24 - m.k * 14);
      const sx = a.cx + dir * inset, tx = b.cx - dir * inset, y1 = down ? a.y + a.h : a.y, y2 = down ? b.y : b.y + b.h, ym = (y1 + y2) / 2;
      m.geo = cubic({ x: sx, y: y1 }, { x: sx, y: ym }, { x: tx, y: ym }, { x: tx, y: y2 + (down ? -EDGE_STOP : EDGE_STOP) });
    } else if (m.side === 'right' || m.side === 'left') {
      const sign = m.side === 'right' ? 1 : -1, x = sign > 0 ? a.x + cw : a.x, reach = Math.min(8, a.h / 2 - 8);
      const cy = a.cy + spread * Math.min(12, (a.h - 2 * reach - 8) / m.n);
      m.geo = cubic({ x, y: cy - reach }, { x: x + sign * 36, y: cy - reach - 16 }, { x: x + sign * 36, y: cy + reach + 16 }, { x: x + sign * EDGE_STOP, y: cy + reach });
    } else {
      const sign = m.side === 'top' ? -1 : 1, y = sign < 0 ? a.y : a.y + a.h;
      const cx = a.cx + spread * Math.min(16, (cw - 32) / m.n);
      m.geo = cubic({ x: cx - 10, y }, { x: cx - 28, y: y + sign * 34 }, { x: cx + 28, y: y + sign * 34 }, { x: cx + 10, y: y + sign * EDGE_STOP });
    }
  }

  const boxAt = (m: MapEdge, cx: number, cy: number) => ({ x: cx - m.lw / 2, y: cy - m.lh / 2, w: m.lw, h: m.lh });
  const cost = (m: MapEdge, box: Rect) => {
    let n = box.x < 2 || box.y < 1 || box.x + box.w > W - 2 || box.y + box.h > H - 1 ? 100 : 0;
    for (const c of cards) if (overlaps(box, c, 2)) n += 100;
    for (const o of edges) {
      if (o === m) continue;
      if (o.box && overlaps(box, o.box, 3)) n += 50;
      else if (o.box && overlaps(box, o.box, 10)) n += 4;
      if (o.geo!.pts.some((p) => overlaps(box, { x: p.x, y: p.y, w: 0, h: 0 }, 3))) n += 10;
    }
    return n;
  };
  for (const m of edges) {
    const mid = m.geo!.at(0.5), a = cardOf(m.from), off = m.lh / 2 + 4, lower = m.n > 1 && m.k >= m.n / 2;
    let spots: number[][];
    if (m.shape === 'h') {
      const gx = (Math.min(a.x, cardOf(m.to).x) + cw + Math.max(a.x, cardOf(m.to).x)) / 2;
      const clear = (Math.abs(cardOf(m.to).x - a.x) - cw - m.lw) / 2 < 14 ? off + 2 : off;
      const laneEdges = lanes.get(`${[m.from, m.to].sort().join('|')}|h`) ?? [m];
      if (laneEdges.length > 2) {
        const totalH = laneEdges.reduce((acc, e) => acc + e.lh + 5, -5);
        let yCursor = a.cy - totalH / 2;
        const ys = laneEdges.map((e) => { const cy = yCursor + e.lh / 2; yCursor += e.lh + 5; return cy; });
        spots = [[gx, ys[m.k]], ...ys.filter((_, j) => j !== m.k).map((y) => [gx, y]), [gx, mid.y - clear], [gx, mid.y + clear]];
      } else {
        spots = [...(lower ? [[gx, mid.y + clear], [gx, mid.y - clear]] : [[gx, mid.y - clear], [gx, mid.y + clear]]), [gx, mid.y]];
      }
    } else if (m.shape === 'v') {
      const right = [mid.x + 7 + m.lw / 2, mid.y], left = [mid.x - 7 - m.lw / 2, mid.y];
      const slide = Math.min(14, Math.abs(m.geo!.at(1).y - m.geo!.at(0).y) / 2 - M_LABEL_H / 2 - 8);
      const sides = m.n > 1 && !lower ? [left, right] : [right, left];
      const along = slide >= 6 ? [-slide, slide].flatMap((dy) => sides.map(([x, y]) => [x, y + dy])) : [];
      spots = m.n === 1 && slide >= 10 ? [[mid.x, mid.y], ...sides, ...along] : [...sides, ...along, [mid.x, mid.y]];
    } else if (m.shape === 'loop' && (m.side === 'right' || m.side === 'left')) {
      const sign = m.side === 'right' ? 1 : -1, stepY = M_LABEL_H + 5, colX = mid.x + sign * (6 + m.lw / 2);
      const stack = Array.from({ length: m.n }, (_, j) => [colX, a.cy + (j - (m.n - 1) / 2) * stepY]);
      spots = m.n > 1
        ? [stack[m.k], ...stack.filter((_, j) => j !== m.k), [mid.x + sign * (m.lw / 2 - 8), a.cy - a.h / 2 - 2], [mid.x + sign * (m.lw / 2 - 8), a.cy + a.h / 2 + 2]]
        : [[colX, mid.y], [mid.x + sign * (m.lw / 2 - 8), a.cy - a.h / 2 - 2], [mid.x + sign * (m.lw / 2 - 8), a.cy + a.h / 2 + 2], [mid.x, mid.y]];
    } else if (m.shape === 'loop') {
      const sign = m.side === 'top' ? -1 : 1, stepY = M_LABEL_H + 5;
      spots = [[mid.x + 22 + m.lw / 2, mid.y - sign * (6 + m.k * stepY)], [mid.x - 22 - m.lw / 2, mid.y - sign * (6 + m.k * stepY)], [mid.x, mid.y + sign * m.k * stepY]];
    } else if (m.shape === 'bow') {
      spots = [[mid.x + (mid.x > a.cx ? 1 : -1) * (6 + m.lw / 2), mid.y], [mid.x, mid.y]];
    } else {
      const stepY = M_LABEL_H + 5, dy = lower ? stepY / 2 : -stepY / 2;
      spots = [0.5, 0.36, 0.64, 0.24, 0.76].flatMap((t) => {
        const p = m.geo!.at(t);
        return m.n > 1
          ? [[p.x, p.y + dy], [p.x, p.y - dy], [p.x, p.y - stepY * 1.5], [p.x, p.y + stepY * 1.5], [p.x, p.y]]
          : [[p.x, p.y], [p.x, p.y - off], [p.x, p.y + off]];
      });
    }
    m.spots = spots.map(([x, y]) => boxAt(m, x, y));
    [m.box] = m.spots;
  }
  for (let sweep = 0; sweep < 3; sweep++) {
    for (const m of edges) m.box = m.spots!.map((box, i) => ({ box, n: cost(m, box) + i * 0.1 })).sort((p, q) => p.n - q.n)[0].box;
  }
  return {
    W, H, cw, room, cards, cardOf,
    edges: edges.map((edge) => {
      if (!edge.geo || !edge.box) throw new Error('Missing diagram edge geometry');
      return { ...edge, geo: edge.geo, box: edge.box };
    }),
  };
}

function mapFiring(lay: ReturnType<typeof layoutMap>, steps: Steps) {
  const holds = (id: string) => lay.cardOf(id).ent.vars;
  const isLit = (expr: string) => { try { return ['num', 'str', 'bool'].includes(parse(expr).t); } catch { return false; } };
  const fixed = new Map(activeIR().actions.map((a) => [a.id, new Set(a.effects.filter((e) => isLit(e.expr)).map((e) => e.var))]));
  return steps.map((st, i) => {
    if (!i || !st.actionId) return new Set<typeof lay.edges[number]>();
    const moved = (id: string) => holds(id).some((v) => st.changed.includes(v.name) || fixed.get(st.actionId!)?.has(v.name));
    const blank = (id: string) => !holds(id).length, mine = lay.edges.filter((m) => m.actions.includes(st.actionId!));
    let lit = mine.filter((m) => (blank(m.to) ? blank(m.from) || moved(m.from) : moved(m.to)));
    lit = lit.filter((m) => blank(m.from) || moved(m.from) || !lit.some((o) => o !== m && o.to === m.to && !blank(o.from) && moved(o.from)));
    if (!lit.length) lit = mine.filter((m) => moved(m.from));
    return new Set(lit.length ? lit : mine);
  });
}

export function drawMap(lay: ReturnType<typeof layoutMap>, run: Run, step: number) {
  const { steps } = run, { cw, room } = lay, cur = steps[step], prev = step > 0 ? steps[step - 1].state : null;
  const failing = cur.violated.length > 0, actions = actionMap(), firing = mapFiring(lay, steps);
  const holds = (c: typeof lay.cards[number], names: string[]) => c.ent.vars.some((v) => names.includes(v.name));
  const touchedAt = (c: typeof lay.cards[number], i: number) => i > 0 && (holds(c, steps[i].changed) || [...firing[i]].some((m) => m.from === c.ent.id || m.to === c.ent.id));
  const { offending } = failing ? blameStep(cur, prev) : { offending: new Set<string>() };
  const nextOf = (hits: number[]) => hits.find((i) => i > step) ?? hits[0];

  const lineEls = [], labelEls = [];
  for (const m of lay.edges) {
    const fired = steps.map((_, i) => i).filter((i) => firing[i].has(m));
    const cls = fired.includes(step) ? 'active' : fired.some((i) => i < step) ? 'walked' : 'ahead';
    const bad = cls === 'active' && failing, target = nextOf(fired), go = fired.length && target !== step ? () => setStep(target) : null;
    const say = `${lay.cardOf(m.from).ent.label} → ${lay.cardOf(m.to).ent.label}: ${m.actions.map((id) => actions.get(id)?.label ?? id).join('; ')}`;
    const when = fired.length ? `Step ${fired.join(', ')} of this trace` : 'Does not happen in this trace';
    const sel = S.sel && m.actions.some((id) => actions.get(id)?.clauseId === S.sel);
    lineEls.push(s('g', { class: ['edge', cls, bad && 'bad', sel && 'sel', m.kind === 'retry' && 'retry', go && 'go'], ...press(go) },
      s('path', { class: 'edge-line', d: m.geo.d, pathLength: cls === 'active' ? '400' : null, 'marker-end': edgeMarker(cls, bad, true) }),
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
    const { ent, x, y, h, head: div } = c, on = touchedAt(c, step), bad = failing && holds(c, [...offending]);
    const hits = steps.map((_, i) => i).filter((i) => touchedAt(c, i)), target = nextOf(hits), go = hits.length && target !== step ? () => setStep(target) : null;
    const facts: string[] = [], within = (text: string, max: number) => (textW(text, F_TITLE) <= max * 1.1 ? text : fit(text, F_TITLE, max));
    const rowEls = ent.vars.map((v, k) => {
      const base = y + div + 14 + c.drop[k], chg = step > 0 && cur.changed.includes(v.name);
      const now = shown(cur.state[v.name], v.unit), was = chg && prev ? shown(prev[v.name], v.unit) : null;
      const key = c.keys[k], keyW = textW(key, F_SUB) + 8, off = failing && offending.has(v.name);
      facts.push(`${v.label}: ${was ? `${was} → ${now}` : now}${off ? ' (violates)' : ''}`);
      if (c.tall[k]) {
        const before = was ? within(was, room - keyW) : null, after = within(now, was ? room - textW('→ ', F_VAL) : room);
        return s('g', { class: ['ent-row', 'tall', chg && 'chg', off && 'off'] },
          chg ? s('rect', { class: 'ent-chg', x: x + 3, y: base - 11, width: cw - 6, height: M_LINE + M_PAIR, rx: 4 }) : null,
          s('text', { class: 'ent-k', x: x + PAD, y: base }, key),
          before ? s('text', { class: 'ent-v ent-w', x: x + cw - PAD, y: base, 'text-anchor': 'end', ...squeeze(before, F_TITLE, room - keyW) }, before) : null,
          s('text', { class: ['ent-v', chg && 'chg'], x: x + cw - PAD, y: base + M_PAIR, 'text-anchor': 'end', ...squeeze(was ? `→ ${after}` : after, chg ? F_VAL : F_TITLE, room) },
            was ? [s('tspan', { class: 'to' }, '→ '), s('tspan', null, after)] : after));
      }
      const bare = bareRow(steps, v, keyW, room);
      const { was: from, alone, valueRoom, whole, close } = was
        ? beside(keyW, was, now, room, bare) : { alone: bare && textW(now, F_TITLE) > (room - keyW) * 1.1, valueRoom: 0 };
      const span = was ? valueRoom : alone ? room : room - keyW, text = whole ? `${from} → ${now}` : close ? `${from}→${now}` : within(now, span);
      return s('g', { class: ['ent-row', chg && 'chg', off && 'off'] },
        chg ? s('rect', { class: 'ent-chg', x: x + 3, y: base - 11, width: cw - 6, height: M_LINE, rx: 4 }) : null,
        alone ? null : s('text', { class: 'ent-k', x: x + PAD, y: base }, key),
        s('text', { class: ['ent-v', chg && 'chg'], x: x + cw - PAD, y: base, 'text-anchor': 'end', ...squeeze(text, chg ? F_VAL : F_TITLE, span, close ? 6 : 0) },
          whole || close ? deltaSpans(from!, now, Boolean(close)) : text));
    });
    const say = `${ent.label}${ent.role ? `, ${ent.role}` : ''}`, note = bad ? 'Holds the value that violates a guarantee at this step' : on ? 'Involved in this step' : '';
    return s('g', {
      class: ['ent', on && 'on', bad && 'bad', go && 'go'], tabindex: go ? '0' : null, role: go ? 'button' : 'img',
      'aria-label': `${say}. ${facts.join('. ')}${note ? `. ${note}` : ''}`, ...press(go),
    },
    s('title', null, `${say}${facts.length ? `\n${facts.join('\n')}` : ''}${note ? `\n\n${note}.` : ''}${go ? `\nClick to go to step ${target}.` : ''}`),
    s('rect', { class: 'ent-box', x, y, width: cw, height: h, rx: 6 }),
    c.titleLines.map((ln, idx) => s('text', { class: 'ent-t', x: x + PAD, y: y + 17 + idx * M_TITLE_LINE, ...ln.squeeze }, ln.text)),
    c.role ? s('text', { class: 'ent-r', x: x + PAD, y: y + 30 + (c.titleLines.length > 1 ? M_TITLE_LINE : 0), ...c.role.squeeze }, c.role.text) : null,
    ent.vars.length ? s('line', { class: 'ent-div', x1: x + 0.6, x2: x + cw - 0.6, y1: y + div, y2: y + div }) : null,
    rowEls, bad ? violFlag(x + cw - PAD - 5, y + 13, 7) : null);
  });

  return svgRoot('graph map', lay.W, lay.H, 'group', 'System map: who holds what, and which action moves it',
    ['mp-ahead', 'mp-walked', 'mk-active', 'mk-bad'], lineEls, cardEls, labelEls);
}
