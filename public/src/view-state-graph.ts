import {
  invName, type GraphNode, textW, type Steps, world, primaryVar, variety, PAD, type State, spaced, shown,
  F_SUB, focusVars, F_TITLE, F_STRONG, F_PILL, F_NAME, type Graph, keyOf, type Edge, MX, clamp, stateTitleOf,
  wrap2, shortLabel, capital, PILL_PAD, fit, EDGE_STOP, stateTitle, cubic, overlaps, squeeze,
  violFlag, cardChrome, stepPill, svgRoot, stepCls, edgeMarker, actionMap, varMap, type Rect,
} from './view-canvas-common.ts';
import { activeIR, S, jumpTo } from './state.ts';
import type { ActionDef } from '../shared/types.ts';
import { s, fill, mapPush } from './dom.ts';

const CARD_MAX_STATES = 16, CARD_MAX_ROWS = 4, CARD_MIN = 88, CARD_SCROLL = 96;
const CH = 44, CH_TALL = 57, LANE = 24, ROW_AIR = 10, GAP_X = 18;
const PILL_H = 18, PILL_LIFT = 11, TIER = PILL_H + 6, TAB_GAP = 4, EDGE_IN = 4, PILL_SEP = 7;

export type LayoutNode = GraphNode & {
  x: number; y: number; r: number; hw: number; hh: number; card: boolean; terminal: boolean; extra?: boolean;
  label: string; title: string[]; titleVar: string | null; titleRoom: number; badge?: string; story?: { var: string; lines: string[] };
};
const layoutNode = (node: GraphNode, extra = false): LayoutNode =>
  ({ ...node, extra, x: 0, y: 0, r: 0, hw: 0, hh: 0, card: false, terminal: false, label: '', title: [], titleVar: null, titleRoom: 0 });
type PillPlan = { text: string; label: string; alt: string; w: number; forward: boolean; tier: number; cx: number; fits: boolean };
const roomFor = (text: string, font: string, max: number) => textW(text, font) <= max * 1.06;
const tabW = (text: string) => Math.round(textW(text, F_PILL)) + 8;
const tabInset = (bad: boolean) => (bad ? 13 : 6);

function planFacts(lay: ReturnType<typeof layoutGraph>, steps: Steps, pathNodes: Map<string, number>, focus: string[]) {
  const graph = world().graph, primary = primaryVar(graph)?.name, names = activeIR().vars.map((v) => v.name), byName = varMap();
  const varied = variety(graph).filter((x) => x.n > 1).map((x) => x.v.name), maxW = lay.cw - PAD - 5;
  const rows: { n: LayoutNode; order: string[]; changed: string[] }[] = [];
  for (const n of lay.nodes) {
    if (!n.card || n.story) continue;
    const pi = pathNodes.get(n.key), parent = pi === undefined ? lay.parentOf(n.key) : null;
    const changed = pi !== undefined && pi > 0 ? steps[pi].changed : parent ? names.filter((nm) => parent.state[nm] !== n.state[nm]) : [];
    const order = [...new Set([...changed.filter((nm) => focus.includes(nm)), ...changed, ...focus, ...varied])].filter((nm) => nm !== (n.titleVar ?? primary));
    if (order.length) rows.push({ n, order, changed });
  }
  const full = (nm: string, state: State) => `${spaced(nm)}: ${shown(state[nm], byName.get(nm)?.unit)}`, fits = (text: string) => roomFor(text, F_SUB, maxW);
  const onPath = rows.filter((r) => pathNodes.has(r.n.key)), lead = onPath.length ? onPath : rows, banned = new Set<string>();
  const pick = (r: typeof rows[number], skip = 0) => r.order.filter((nm) => !banned.has(nm))[skip];
  for (let again = true; again;) {
    again = false;
    for (const r of lead) {
      const nm = pick(r);
      if (nm && !fits(full(nm, r.n.state))) {
        banned.add(nm);
        again = true;
      }
    }
  }
  const pair = (r: typeof rows[number]) => `${full(pick(r), r.n.state)} · ${full(pick(r, 1), r.n.state)}`;
  const pairs = lead.length > 0 && lead.every((r) => pick(r) && pick(r, 1) && fits(pair(r)));
  const out = new Map<string, { text: string; delta: boolean }>();
  for (const r of rows) {
    const nm = r.order.find((x) => !banned.has(x) && fits(full(x, r.n.state)));
    if (nm) out.set(r.n.key, { text: pairs && nm === pick(r) && pick(r, 1) && fits(pair(r)) ? pair(r) : full(nm, r.n.state), delta: r.changed.includes(nm) });
  }
  const cards = lay.nodes.filter((n) => n.card && !n.story), changedOf = new Map(rows.map((r) => [r.n.key, r.changed]));
  const order = [...new Set([...focus, ...varied, ...names])], told = new Map<string, { base: string; vars: string[] }>();
  const reads = (n: LayoutNode) => `${n.title.join(' ')}|${out.get(n.key)?.text ?? ''}`;
  for (let round = 0; round < names.length; round++) {
    const groups = new Map<string, LayoutNode[]>();
    for (const n of cards) mapPush(groups, reads(n), n);
    const twins = [...groups.values()].filter((g) => g.length > 1);
    if (!twins.length) break;
    for (const g of twins) {
      const distinct = (nm: string) => new Set(g.map((n) => n.state[nm])).size;
      const story = g.filter((n) => pathNodes.has(n.key)), movers = story.length === 1 ? g.filter((n) => n !== story[0]) : g;
      const nm = order.filter((x) => distinct(x) > 1 && !movers.every((n) => told.get(n.key)?.vars.includes(x))).sort((x, y) => distinct(y) - distinct(x))[0];
      if (!nm) continue;
      const keep = movers.every((n) => !told.has(n.key) && out.has(n.key) && fits(`${out.get(n.key)?.text} · ${full(nm, n.state)}`));
      for (const n of movers) {
        const t = told.get(n.key) ?? { base: keep ? out.get(n.key)!.text : '', vars: [] };
        if (!t.vars.includes(nm)) t.vars.push(nm);
        told.set(n.key, t);
        const moved = changedOf.get(n.key) ?? [];
        out.set(n.key, {
          text: [t.base, ...t.vars.map((x) => full(x, n.state))].filter(Boolean).join(' · '),
          delta: t.base ? Boolean(out.get(n.key)?.delta) : t.vars.some((x) => moved.includes(x)),
        });
      }
    }
  }
  return out;
}

function planStory(groups: LayoutNode[][], steps: Steps, firstAt: Map<string, number>, cw: number) {
  const byName = varMap(), focus = focusVars(), maxW = cw - PAD - 5, fits = (text: string, font = F_SUB) => roomFor(text, font, maxW);
  for (const group of groups) {
    if (group.length < 2 || group.some((n) => n.title.length > 1)) continue;
    const moved = group.map((n) => {
      const i = firstAt.get(n.key);
      if (!i) return null;
      const changed = steps[i].changed, rest = changed.filter((nm) => nm !== n.titleVar), nm = rest.find((x) => focus.includes(x)) ?? rest[0] ?? changed[0];
      if (!nm) return null;
      const unit = byName.get(nm)?.unit;
      return { nm, now: shown(steps[i].state[nm], unit), arrow: `${shown(steps[i - 1].state[nm], unit)} → ${shown(steps[i].state[nm], unit)}` };
    });
    const headline = (n: LayoutNode, m: NonNullable<typeof moved[number]>) => `${n.title[0]} · ${m.now}`;
    if (moved.every((m, i) => m && roomFor(headline(group[i], m), F_TITLE, group[i].titleRoom))) {
      group.forEach((n, i) => { n.title = [headline(n, moved[i]!)]; });
    }
    const one = (m: NonNullable<typeof moved[number]>) => `${spaced(m.nm)}: ${m.arrow}`, inline = moved.every((m) => !m || fits(one(m)));
    if (!inline && !moved.every((m) => !m || (fits(spaced(m.nm)) && fits(m.arrow, F_STRONG)))) continue;
    group.forEach((n, i) => { if (moved[i]) n.story = { var: moved[i]!.nm, lines: inline ? [one(moved[i]!)] : [spaced(moved[i]!.nm), moved[i]!.arrow] }; });
  }
}

export function layoutGraph(graph: Graph, steps: Steps, avail = 800) {
  const nodes = graph.nodes.map((n) => layoutNode(n)), byKey = new Map(nodes.map((n) => [n.key, n]));
  const edges = graph.edges.map((e) => ({ ...e })), edgeIndex = new Map(edges.map((e) => [`${e.from}>${e.actionId}>${e.to}`, e]));
  const onPath = new Set<string>(), firstAt = new Map<string, number>();
  steps.forEach((st, i) => {
    const key = keyOf(st.state);
    onPath.add(key);
    if (!firstAt.has(key)) firstAt.set(key, i);
    if (!byKey.has(key)) {
      const n = layoutNode({ key, state: st.state, depth: i, violated: st.violated }, true);
      nodes.push(n);
      byKey.set(key, n);
    }
    if (i > 0) {
      const from = keyOf(steps[i - 1].state), ek = `${from}>${st.actionId}>${key}`;
      if (!edgeIndex.has(ek)) {
        const e = { from, to: key, actionId: st.actionId! };
        edges.push(e);
        edgeIndex.set(ek, e);
      }
    }
  });

  const layers: LayoutNode[][] = [];
  for (const n of nodes) (layers[n.depth] ??= []).push(n);
  for (let d = 0; d < layers.length; d++) layers[d] ??= [];
  const incoming = new Map<string, Edge[]>(), outgoing = new Map<string, Edge[]>();
  for (const e of edges) {
    mapPush(incoming, e.to, e);
    mapPush(outgoing, e.from, e);
  }
  const arrange = (pathOnTop: boolean) => {
    const rank = new Map<string, number>();
    layers.forEach((layer, d) => {
      if (d > 0) {
        const score = (n: LayoutNode) => {
          const ps = (incoming.get(n.key) ?? []).map((e) => rank.get(e.from)).filter((x): x is number => x !== undefined);
          return ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : 0.5;
        };
        layers[d] = layer.map((n, i) => ({ n, sc: score(n), i })).sort((a, b) => a.sc - b.sc || a.i - b.i).map((x) => x.n);
      }
      const mine = layers[d].filter((n) => onPath.has(n.key)).sort((a, b) => firstAt.get(a.key)! - firstAt.get(b.key)!);
      if (mine.length) {
        const rest = layers[d].filter((n) => !onPath.has(n.key)), mid = pathOnTop ? 0 : Math.floor(rest.length / 2);
        layers[d] = [...rest.slice(0, mid), ...mine, ...rest.slice(mid)];
      }
      layers[d].forEach((n, i) => rank.set(n.key, layers[d].length === 1 ? 0.5 : i / (layers[d].length - 1)));
    });
  };

  const cardAll = nodes.length <= CARD_MAX_STATES && Math.max(1, ...layers.map((l) => l.length)) <= CARD_MAX_ROWS;
  for (const n of nodes) n.card = cardAll || onPath.has(n.key);
  const L = layers.length, share = (avail - MX * 2 - (L - 1) * GAP_X) / L;
  const cw = Math.round(share >= CARD_MIN ? Math.min(140, share) : CARD_SCROLL);
  const DX = L > 1 ? clamp(cw + GAP_X, cw + 150, (avail - MX * 2 - cw) / (L - 1)) : 0, W = MX * 2 + cw + (L - 1) * DX;
  layers.forEach((layer, d) => { for (const n of layer) n.x = MX + cw / 2 + d * DX; });

  const via = new Map<string, Edge | null>([[nodes[0].key, null]]);
  for (const queue = [nodes[0].key]; queue.length;) {
    for (const e of outgoing.get(queue.shift()!) ?? []) {
      if (via.has(e.to)) continue;
      via.set(e.to, e);
      queue.push(e.to);
    }
  }
  const pathTo = (key: string) => {
    const out: string[] = [];
    for (let e = via.get(key); e; e = via.get(e.from)) out.unshift(e.actionId);
    return out;
  };
  const parentOf = (key: string) => {
    const e = via.get(key);
    return e ? byKey.get(e.from) : null;
  };

  const names = activeIR().vars.map((v) => v.name), sameTitle = new Map<string, LayoutNode[]>();
  for (const n of nodes) {
    const at = firstAt.get(n.key), parent = at === undefined ? parentOf(n.key) : null;
    const changed = at !== undefined && at > 0 ? steps[at].changed : parent ? names.filter((nm) => parent.state[nm] !== n.state[nm]) : [];
    const title = stateTitleOf(n.state, changed);
    n.label = title.text || 'state';
    n.titleVar = title.var;
    if (onPath.has(n.key)) mapPush(sameTitle, n.label, n);
  }
  for (const group of sameTitle.values()) if (group.length > 1) for (const n of group) n.badge = `#${firstAt.get(n.key)}`;
  for (const n of nodes) {
    if (!n.card) continue;
    n.titleRoom = n.badge ? cw - PAD - tabInset(n.violated.length > 0) - tabW(n.badge) - TAB_GAP : cw - PAD - EDGE_IN;
    n.title = roomFor(n.label, F_TITLE, n.titleRoom) ? [n.label] : wrap2(n.label, F_TITLE, n.titleRoom);
  }
  planStory([...sameTitle.values()], steps, firstAt, cw);
  const needsTall = (n: LayoutNode) => n.card && (n.title.length > 1 || (n.story?.lines.length ?? 0) > 1), lone = steps.length === 1;
  const tallPath = nodes.some((n) => (lone || onPath.has(n.key)) && needsTall(n));
  const tallRest = lone ? tallPath : nodes.some((n) => !onPath.has(n.key) && needsTall(n));
  const heightOf = (n: LayoutNode) => ((onPath.has(n.key) ? tallPath : tallRest) ? CH_TALL : CH), ch = tallPath || tallRest ? CH_TALL : CH;

  const anchorOf = layers.map((layer) => layer.filter((n) => onPath.has(n.key)).sort((a, b) => firstAt.get(a.key)! - firstAt.get(b.key)!)[0]);
  const actions = actionMap(), pills = new Map<string, PillPlan>();
  steps.forEach((st, i) => {
    if (!i) return;
    const a = byKey.get(keyOf(steps[i - 1].state))!, b = byKey.get(keyOf(st.state))!, key = `${a.key}>${st.actionId}>${b.key}`;
    if (pills.has(key)) return;
    const text = shortLabel(actions.get(st.actionId ?? ''), st.actionId ?? ''), forward = b.depth > a.depth;
    pills.set(key, {
      text, label: text, alt: capital(spaced(st.actionId ?? '')), w: textW(text, F_PILL) + PILL_PAD, forward, tier: 0, cx: (a.x + b.x) / 2 - 2,
      fits: forward && anchorOf[a.depth] === a && anchorOf[b.depth] === b && textW(text, F_PILL) + PILL_PAD + 14 <= b.x - a.x - cw,
    });
  });
  const inline = pills.size > 0 && [...pills.values()].every((p) => p.fits);
  const lane = inline ? [] : [...pills.values()].filter((p) => p.forward).sort((p, q) => p.cx - q.cx), pathOnTop = lane.length > 0;
  arrange(pathOnTop);
  const last: (PillPlan | null)[] = [null, null], room = (p: PillPlan, t: number) => (last[t] ? 2 * (p.cx - last[t].cx - last[t].w / 2 - PILL_SEP) : Infinity);
  for (const p of lane) {
    if (room(p, 0) < p.w && textW(p.alt, F_PILL) + PILL_PAD <= Math.min(room(p, 0), p.w - 1)) {
      p.label = p.alt;
      p.w = textW(p.alt, F_PILL) + PILL_PAD;
    }
    p.tier = room(p, 0) >= p.w ? 0 : room(p, 1) >= p.w ? 1 : room(p, 0) >= room(p, 1) ? 0 : 1;
    if (room(p, p.tier) < p.w) {
      p.label = fit(p.label, F_PILL, Math.max(24, room(p, p.tier) - PILL_PAD));
      p.w = textW(p.label, F_PILL) + PILL_PAD;
    }
    last[p.tier] = p;
  }
  const laneRoom = lane.length ? PILL_LIFT + PILL_H + Math.max(...lane.map((p) => p.tier)) * TIER : 0;
  const loose = [...pills.values()].some((p) => !p.forward);
  const maxCards = Math.max(0, ...layers.map((l) => l.filter((n) => n.card).length)), maxDots = Math.max(0, ...layers.map((l) => l.filter((n) => !n.card).length));
  const dotSlot = maxDots ? clamp(7, 26, (310 - maxCards * (ch + LANE)) / maxDots) : 26, r = clamp(3.2, 9, dotSlot * 0.36);
  const lift = (n: LayoutNode) => (onPath.has(n.key) && laneRoom ? laneRoom + 10 : 0);
  const loops = new Set(edges.filter((e) => e.from === e.to).map((e) => e.from));
  const loopRoom = (n: LayoutNode) => (!loops.has(n.key) ? 0 : onPath.has(n.key) && loose ? LANE + 8 : LANE);
  const extent = (n: LayoutNode) => (!n.card ? [dotSlot / 2, dotSlot / 2]
    : cardAll ? [heightOf(n) / 2 + Math.max(ROW_AIR, lift(n) - ROW_AIR, loopRoom(n) - ROW_AIR), heightOf(n) / 2 + ROW_AIR]
      : [heightOf(n) / 2 + Math.max(8, lift(n) - 2), heightOf(n) / 2 + 11]);
  layers.forEach((layer, d) => {
    let y = 0;
    for (const n of layer) {
      const [up, down] = extent(n);
      n.y = y + up;
      y += up + down;
      n.r = r;
      n.hw = n.card ? cw / 2 : r;
      n.hh = n.card ? heightOf(n) / 2 : r;
      n.terminal = !(outgoing.get(n.key) ?? []).length && !n.extra && (!graph.truncated || d < layers.length - 1);
    }
    const anchor = layer.filter((n) => onPath.has(n.key)).sort((a, b) => firstAt.get(a.key)! - firstAt.get(b.key)!)[0];
    const shift = anchor ? anchor.y : pathOnTop && layer.length ? layer[0].y : y / 2;
    for (const n of layer) n.y -= shift;
  });
  const headroom = (n: LayoutNode) => (!n.card ? 8 : Math.max(8, loopRoom(n), onPath.has(n.key) ? Math.max(laneRoom + 6, loose ? LANE + 4 : 0) : 0));
  const top = Math.min(...nodes.map((n) => n.y - n.hh - headroom(n))), bottom = Math.max(...nodes.map((n) => n.y + n.hh + (n.depth === 0 ? 20 : 10)));
  for (const n of nodes) n.y -= top;
  return { nodes, edges, byKey, W, H: bottom - top, cw, DX, pills, inline, pathTo, parentOf, reachable: (key: string) => via.has(key) };
}

const reach = (n: LayoutNode, ux: number, uy: number) => (n.card ? Math.min(n.hw / Math.max(1e-6, Math.abs(ux)), n.hh / Math.max(1e-6, Math.abs(uy))) : n.r);
const routesOf = (a: LayoutNode, b: LayoutNode) => (a === b ? 2 : b.depth > a.depth ? 3 : 4);

function edgePath(a: LayoutNode, b: LayoutNode, route = 0) {
  if (a === b) {
    const w = Math.min(16, a.hw * 0.7), up = route === 0 ? -1 : 1, y0 = a.y + up * a.hh;
    const g = cubic({ x: a.x - w, y: y0 }, { x: a.x - w - 12, y: y0 + up * 24 }, { x: a.x + w + 12, y: y0 + up * 24 }, { x: a.x + w, y: y0 + up * EDGE_STOP }, 28);
    return { kind: 'loop', d: g.d, pts: g.pts, lx: a.x, ly: y0 + up * (LANE / 2 + 2) };
  }
  if (b.depth > a.depth) {
    const x1 = a.x + a.hw, x2 = b.x - b.hw - EDGE_STOP, mx = (x1 + x2) / 2;
    const p1 = route === 1 ? { x: x1 + (mx - x1) * 0.12, y: b.y } : { x: mx, y: a.y };
    const p2 = route === 1 ? { x: mx, y: b.y } : route === 2 ? { x: x2 - (x2 - mx) * 0.12, y: a.y } : { x: mx, y: b.y };
    const g = cubic({ x: x1, y: a.y }, p1, p2, { x: x2, y: b.y }, 28);
    return { kind: 'forward', d: g.d, pts: g.pts, lx: mx, ly: (a.y + b.y) / 2 };
  }
  const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1, bow = Math.min(70, 26 + len * 0.18) * [1, -1, 1.7, -1.7][route];
  const cx = (a.x + b.x) / 2 + (dy / len) * bow, cy = (a.y + b.y) / 2 - (dx / len) * bow;
  const unit = (px: number, py: number, qx: number, qy: number) => {
    const d = Math.hypot(qx - px, qy - py) || 1;
    return [(qx - px) / d, (qy - py) / d];
  };
  const [ax, ay] = unit(a.x, a.y, cx, cy), [bx, by] = unit(cx, cy, b.x, b.y);
  const out = reach(a, ax, ay), into = reach(b, bx, by) + EDGE_STOP;
  const sx = a.x + ax * out, sy = a.y + ay * out, ex = b.x - bx * into, ey = b.y - by * into;
  const g = cubic({ x: sx, y: sy }, { x: sx + (2 / 3) * (cx - sx), y: sy + (2 / 3) * (cy - sy) }, { x: ex + (2 / 3) * (cx - ex), y: ey + (2 / 3) * (cy - ey) }, { x: ex, y: ey }, 28);
  return { kind: 'back', d: `M ${sx} ${sy} Q ${cx} ${cy} ${ex} ${ey}`, pts: g.pts, lx: (sx + 2 * cx + ex) / 4, ly: (sy + 2 * cy + ey) / 4 };
}

export function drawGraph(lay: ReturnType<typeof layoutGraph>, steps: Steps, step: number) {
  const actions = actionMap(), pathEdge = new Map<string, number>(), pathNodes = new Map<string, number>();
  steps.forEach((st, i) => {
    const key = keyOf(st.state);
    if (!pathNodes.has(key) || i <= step) pathNodes.set(key, i);
    if (i > 0) pathEdge.set(`${keyOf(steps[i - 1].state)}>${st.actionId}>${key}`, i);
  });
  const curKey = keyOf(steps[step].state), failing = steps[step].violated.length > 0;
  const drawn: { e: Edge; a: LayoutNode; b: LayoutNode; at?: number; cls: string; act?: ActionDef; geo: ReturnType<typeof edgePath> }[] = [];
  const pills: { at: number; cls: string; a: LayoutNode; b: LayoutNode; geo: ReturnType<typeof edgePath>; plan?: PillPlan; text: string; full: string; label: string; w: number; cx: number; cy: number; stem: number | null; x: number }[] = [];
  for (const e of lay.edges) {
    const a = lay.byKey.get(e.from)!, b = lay.byKey.get(e.to)!, ek = `${e.from}>${e.actionId}>${e.to}`;
    const at = pathEdge.get(ek), cls = at === undefined ? '' : stepCls(at, step), act = actions.get(e.actionId), geo = edgePath(a, b);
    drawn.push({ e, a, b, at, cls, act, geo });
    if (at !== undefined) pills.push({ label: '', w: 0, cx: 0, cy: 0, x: 0, stem: null, at, cls, a, b, geo, plan: lay.pills.get(ek), text: shortLabel(act, e.actionId), full: act?.label ?? e.actionId });
  }
  pills.sort((p, q) => p.at - q.at);
  for (const p of pills) {
    const forward = p.geo.kind === 'forward' && p.plan;
    p.label = forward ? forward.label : p.text;
    p.w = textW(p.label, F_PILL) + PILL_PAD;
    p.cx = p.geo.lx;
    p.cy = !forward ? p.geo.ly : lay.inline ? p.a.y : p.b.y - p.b.hh - PILL_LIFT - PILL_H / 2 - forward.tier * TIER;
    p.stem = forward && !lay.inline ? p.geo.ly - 7 : null;
    if (!forward && p.w > 132) {
      p.label = fit(p.text, F_PILL, 116);
      p.w = textW(p.label, F_PILL) + PILL_PAD;
    }
    p.x = clamp(p.w / 2 + 2, lay.W - p.w / 2 - 2, p.cx);
  }
  const behind = (geo: ReturnType<typeof edgePath>) => geo.pts.filter((pt) => pills.some((p) => Math.abs(pt.x - p.x) < p.w / 2 + 4 && Math.abs(pt.y - p.cy) < PILL_H / 2 + 4)).length;
  for (const d of drawn) {
    if (d.cls || !pills.length || !behind(d.geo)) continue;
    let best = d.geo;
    for (let route = 1, least = behind(best); route < routesOf(d.a, d.b) && least; route++) {
      const geo = edgePath(d.a, d.b, route);
      if (behind(geo) < least) {
        best = geo;
        least = behind(geo);
      }
    }
    d.geo = best;
  }

  const tipLayer = s('g', { class: 'edge-tip', 'aria-hidden': 'true' }), hideTip = () => fill(tipLayer), tabbable = lay.edges.length <= 36;
  const showTip = (d: typeof drawn[number]) => {
    const text = d.act?.label ?? d.e.actionId, w = textW(text, F_PILL) + 14;
    const x = clamp(w / 2 + 2, lay.W - w / 2 - 2, d.geo.lx), y = clamp(10, lay.H - 10, d.geo.ly - 15);
    fill(tipLayer, s('rect', { x: x - w / 2, y: y - 9, width: w, height: 18, rx: 6 }), s('text', { x, y: y + 3.7, 'text-anchor': 'middle' }, text));
  };
  const edgeEls: SVGGElement[] = [], top: SVGGElement[] = [];
  for (const d of drawn) {
    const sel = S.sel && d.act?.clauseId === S.sel, name = d.act?.label ?? d.e.actionId;
    const lineEl = s('path', { class: 'edge-line', d: d.geo.d, 'marker-end': edgeMarker(d.cls, d.at === step && failing) });
    const g = d.cls
      ? s('g', { class: ['edge', d.cls, sel && 'sel', d.at === step && failing && 'bad'] }, lineEl, s('title', null, name))
      : s('g', { class: ['edge', sel && 'sel'], tabindex: tabbable ? '0' : '-1', role: 'img', 'aria-label': `Transition off the path: ${name}`, onmouseenter: () => showTip(d), onmouseleave: hideTip, onfocus: () => showTip(d), onblur: hideTip }, lineEl, s('path', { class: 'edge-hit', d: d.geo.d }));
    (d.cls ? top : edgeEls).push(g);
  }

  const stemEls: SVGPathElement[] = [];
  const pillEls = pills.map((p) => {
    const bad = p.at === step && failing;
    if (p.stem !== null) stemEls.push(s('path', { class: ['stem', p.cls, bad && 'bad'], d: `M ${p.cx} ${p.cy + PILL_H / 2} V ${p.stem}` }));
    return stepPill(p.cls, bad, p.at, p.full, { x: p.x - p.w / 2, y: p.cy - PILL_H / 2, w: p.w, h: PILL_H },
      s('text', { x: p.x, y: p.cy + 3.6, 'text-anchor': 'middle' }, p.label));
  });

  const facts = planFacts(lay, steps, pathNodes, focusVars());
  const nodeEls = lay.nodes.map((n) => {
    const onPath = pathNodes.has(n.key), cur = n.key === curKey, bad = n.violated.length > 0;
    const go = () => { if (lay.reachable(n.key)) jumpTo(lay.pathTo(n.key)); };
    const attrs = {
      class: ['node', n.card ? 'card' : 'dotn', bad && 'bad', onPath && 'onpath', cur && 'cur', n.depth === 0 && 'init', n.terminal && 'terminal'],
      tabindex: '0', role: 'button', 'aria-label': `State: ${stateTitle(n.state).replace(/\n/g, ', ')}`,
      onclick: go, onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter') go(); },
    };
    const tip = s('title', null, `${stateTitle(n.state)}${bad ? `\n\nViolates: ${n.violated.map(invName).join(', ')}` : ''}${n.terminal ? '\n\nResting state: nothing more can happen.' : ''}`);
    if (!n.card) {
      return s('g', attrs, tip,
        cur ? s('circle', { class: 'halo', cx: n.x, cy: n.y, r: n.r + 7 }) : null,
        n.terminal ? s('circle', { class: 'rest', cx: n.x, cy: n.y, r: n.r + (cur ? 4.6 : 3.2) }) : null,
        s('circle', { class: 'dot', cx: n.x, cy: n.y, r: n.r }),
        bad && n.r >= 7 ? s('path', { class: 'cross', d: `M ${n.x - 3} ${n.y - 3} l 6 6 M ${n.x + 3} ${n.y - 3} l -6 6` }) : null,
        n.depth === 0 ? s('text', { class: 'node-start', x: n.x, y: n.y + n.r + 14, 'text-anchor': 'middle' }, 'start') : null);
    }
    const w = n.hw * 2, x0 = n.x - n.hw, y0 = n.y - n.hh, ht = n.hh * 2, sub = facts.get(n.key), story = n.story?.lines ?? [];
    const lines = [
      ...n.title.map((text) => ({ cls: 'card-t' as string | (string | false)[], text, font: F_TITLE, room: n.titleRoom })),
      ...story.map((text, i) => ({ cls: ['card-s', (story.length === 1 || i === 1) && 'delta', story.length > 1 && i === 1 && 'strong'], text, font: story.length > 1 && i === 1 ? F_STRONG : F_SUB, room: w - PAD - 5 })),
      ...(sub ? [{ cls: ['card-s', sub.delta && 'delta'], text: sub.text, font: F_SUB, room: w - PAD - 5 }] : []),
    ];
    const below = lines.length - n.title.length, base = lines.length === 1 ? [4] : lines.length === 2 ? (below ? [-3, 12.5] : [-2.5, 11]) : [-11.5, n.title.length > 1 ? 2 : 3, 17.5];
    const tw = n.badge ? tabW(n.badge) : 0, tabR = x0 + w - tabInset(bad), tabY = n.y + base[0] - 4;
    return s('g', attrs, tip, ...cardChrome(x0, y0, w, ht, cur, n.terminal),
      lines.map((line, i) => s('text', { class: line.cls, x: x0 + PAD, y: n.y + base[i], ...squeeze(line.text, line.font, line.room) }, line.text)),
      n.badge ? [s('rect', { class: 'tab', x: tabR - tw, y: tabY - 7, width: tw, height: 14, rx: 3 }), s('text', { class: 'card-n', x: tabR - tw / 2, y: tabY + 3.8, 'text-anchor': 'middle' }, n.badge)] : null,
      bad ? violFlag(x0 + w - 3, y0 + 2, 6.5) : null,
      n.depth === 0 ? s('text', { class: 'node-start', x: x0 + 2, y: y0 + ht + 14 }, 'start') : null);
  });

  const nameEls = [], taken: Rect[] = [];
  const solid: Rect[] = [
    ...lay.nodes.map((n) => {
      const hw = (n.card ? n.hw : n.r) + 4, hh = (n.card ? n.hh : n.r) + 4;
      return { x: n.x - hw, y: n.y - hh, w: hw * 2, h: hh * 2 + (n.depth === 0 ? 14 : 0) };
    }),
    ...pills.map((p) => ({ x: p.x - p.w / 2, y: p.cy - PILL_H / 2, w: p.w, h: (p.stem ?? p.cy + PILL_H / 2) - (p.cy - PILL_H / 2) })),
  ];
  const dense = (pts: { x: number; y: number }[]) => pts.flatMap((pt, i) => (i ? [{ x: (pts[i - 1].x + pt.x) / 2, y: (pts[i - 1].y + pt.y) / 2 }, pt] : [pt]));
  const curves = drawn.map((d) => ({ d, pts: dense(dense(d.geo.pts)) }));
  for (const c of curves) {
    const d = c.d;
    if (nameEls.length >= 6) break;
    if (d.cls || d.a === d.b || !pathNodes.has(d.a.key) || pathNodes.has(d.b.key)) continue;
    const text = shortLabel(d.act, d.e.actionId), w = textW(text, F_NAME);
    for (const at of [0.5, 0.62, 0.38, 0.75]) {
      const pt = c.pts[Math.round((c.pts.length - 1) * at)], box: Rect = { x: pt.x - w / 2 - 2, y: pt.y - 15, w: w + 4, h: 12 };
      if (box.x < 2 || box.x + box.w > lay.W - 2 || box.y < 2 || box.y + box.h > lay.H - 2) continue;
      if (solid.some((o) => overlaps(box, o, 2)) || taken.some((o) => overlaps(box, o, 4))) continue;
      if (curves.some((o) => o.pts.some((p) => overlaps(box, { x: p.x, y: p.y, w: 0, h: 0 }, o === c ? -1 : 2)))) continue;
      taken.push(box);
      nameEls.push(s('text', { class: 'edge-name', x: pt.x, y: pt.y - 6, 'text-anchor': 'middle', 'aria-hidden': 'true' }, text));
      break;
    }
  }

  return svgRoot(['graph', steps.length > 1 && 'dim'], lay.W, lay.H, 'img', 'Reachable-state graph',
    ['mk-idle', 'mk-walked', 'mk-active', 'mk-bad'], edgeEls, nameEls, top, stemEls, nodeEls, pillEls, tipLayer);
}
