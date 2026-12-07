import {
  invName, type GraphNode, textW, type Steps, world, primaryVar, variety, PAD, type State, spaced, shown,
  F_SUB, focusVars, F_TITLE, F_STRONG, F_BADGE, type Graph, keyOf, type Edge, MX, clamp, stateTitleOf,
  wrap2, shortLabel, capital, F_PILL, PILL_PAD, fit, EDGE_STOP, stateTitle, F_NAME, marker,
} from './view-canvas-common.ts';
import { activeIR, S, setStep, jumpTo } from './state.ts';
import type { ActionDef } from '../shared/types.ts';
import { s, fill } from './dom.ts';
const CARD_MAX_STATES = 16;
const CARD_MAX_ROWS = 4;
const CARD_MIN = 88;
const CARD_SCROLL = 96;
const CH = 44;
const CH_TALL = 57;
const LANE = 24;
const ROW_AIR = 10;
const GAP_X = 18;
const PILL_H = 18;
const PILL_LIFT = 11;
const TIER = PILL_H + 6;
const TAB_GAP = 4;
const EDGE_IN = 4;
const PILL_SEP = 7;
export type LayoutNode = GraphNode & {
  x: number; y: number; r: number; hw: number; hh: number;
  card: boolean; terminal: boolean; extra?: boolean;
  label: string; title: string[]; titleVar: string | null; titleRoom: number;
  badge?: string; story?: { var: string; lines: string[] };
};
function layoutNode(node: GraphNode, extra = false): LayoutNode {
  return { ...node, extra, x: 0, y: 0, r: 0, hw: 0, hh: 0, card: false, terminal: false,
    label: '', title: [], titleVar: null, titleRoom: 0 };
}
type PillPlan = { text: string; label: string; alt: string; w: number; forward: boolean; tier: number; cx: number; fits: boolean };
type Box = { x0: number; y0: number; x1: number; y1: number };

/** Text a hair wider than its slot is drawn in full, very slightly condensed, instead of being cut. */
const SQUEEZE = 1.06;
const roomFor = (text: string, font: string, max: number) => textW(text, font) <= max * SQUEEZE;

/**
 * The facts line of every state card: what sets that state apart. Variables
 * changed by the incoming transition come first (those the focused guarantee
 * reads ahead of the rest), then the guarantee's other variables, then whatever
 * varies most.
 *
 * A fact is always written `name: value`, with the variable's whole name: a name
 * is never cut down to its last word ("card net:" cannot become an ambiguous
 * "net:") and a value never stands alone. Which variables may appear is decided
 * once for the whole graph by the cards on the path, which are the ones being
 * read: one whose name does not fit on every path card that would show it is
 * left out everywhere, and the next candidate takes its place.
 */
function planFacts(lay: ReturnType<typeof layoutGraph>, steps: Steps, pathNodes: Map<string, number>, focus: string[]) {
  const graph = world().graph;
  const primary = primaryVar(graph)?.name;
  const names = activeIR().vars.map((v) => v.name);
  const byName = new Map(activeIR().vars.map((v) => [v.name, v]));
  const varied = variety(graph).filter((x) => x.n > 1).map((x) => x.v.name);
  const maxW = lay.cw - PAD - 5;
  const rows: { n: LayoutNode; order: string[]; changed: string[] }[] = [];
  for (const n of lay.nodes) {
    if (!n.card || n.story) continue; // a card that says how it was reached spends its line on that
    const pathIndex = pathNodes.get(n.key);
    let changed: string[] = [];
    if (pathIndex !== undefined && pathIndex > 0) changed = steps[pathIndex].changed;
    else if (pathIndex === undefined) {
      const parent = lay.parentOf(n.key);
      if (parent) changed = names.filter((nm) => parent.state[nm] !== n.state[nm]);
    }
    const order = [...new Set([...changed.filter((nm) => focus.includes(nm)), ...changed, ...focus, ...varied])].filter((nm) => nm !== (n.titleVar ?? primary));
    if (order.length) rows.push({ n, order, changed });
  }
  const full = (nm: string, state: State) => `${spaced(nm)}: ${shown(state[nm], byName.get(nm)?.unit)}`;
  const fits = (text: string) => roomFor(text, F_SUB, maxW);
  const onPath = rows.filter((r) => pathNodes.has(r.n.key));
  const lead = onPath.length ? onPath : rows;
  const banned = new Set<string>();
  const pick = (r: typeof rows[number], skip = 0) => r.order.filter((nm) => !banned.has(nm))[skip];
  for (let again = true; again;) {
    again = false;
    for (const r of lead) {
      const nm = pick(r);
      if (nm && !fits(full(nm, r.n.state))) { banned.add(nm); again = true; }
    }
  }
  // A second fact joins the first only when every card on the path has the room for it.
  const pair = (r: typeof rows[number]) => `${full(pick(r), r.n.state)} · ${full(pick(r, 1), r.n.state)}`;
  const pairs = lead.length > 0 && lead.every((r) => pick(r) && pick(r, 1) && fits(pair(r)));
  const out = new Map<string, { text: string; delta: boolean }>();
  for (const r of rows) {
    // Off the path a card may be too narrow for the path's choice: it takes the first fact that does fit.
    const nm = r.order.find((x) => !banned.has(x) && fits(full(x, r.n.state)));
    if (!nm) continue;
    const text = pairs && nm === pick(r) && pick(r, 1) && fits(pair(r)) ? pair(r) : full(nm, r.n.state);
    out.set(r.n.key, { text, delta: r.changed.includes(nm) });
  }
  // No two cards may read the same. Cards that would (same title, same facts) each show a
  // variable whose value tells them apart: beside the fact already there when the whole group
  // has room for both, otherwise in its place. A lone card on the path keeps its line as it is,
  // since that is the story being read; its twins off the path change. One pass can leave a new
  // pair of twins, so it runs until every card is its own; from the second round on a card only
  // ever gains facts, which is what ends it. Cards that say how they were reached already
  // differ by their step.
  const cards = lay.nodes.filter((n) => n.card && !n.story);
  const changedOf = new Map(rows.map((r) => [r.n.key, r.changed]));
  const order = [...new Set([...focus, ...varied, ...names])];
  const told = new Map<string, { base: string; vars: string[] }>(); // card -> { base, vars }: the fact it kept and the ones added to tell it apart
  const reads = (n: LayoutNode) => `${n.title.join(' ')}|${out.get(n.key)?.text ?? ''}`;
  for (let round = 0; round < names.length; round++) {
    const groups = new Map<string, LayoutNode[]>();
    for (const n of cards) (groups.get(reads(n)) ?? groups.set(reads(n), []).get(reads(n))!).push(n);
    const twins = [...groups.values()].filter((g) => g.length > 1);
    if (!twins.length) break;
    for (const g of twins) {
      const distinct = (nm: string) => new Set(g.map((n) => n.state[nm])).size;
      const story = g.filter((n) => pathNodes.has(n.key));
      const movers = story.length === 1 ? g.filter((n) => n !== story[0]) : g;
      const nm = order.filter((x) => distinct(x) > 1 && !movers.every((n) => told.get(n.key)?.vars.includes(x)))
        .sort((x, y) => distinct(y) - distinct(x))[0];
      if (!nm) continue; // the same state twice: nothing could tell them apart
      const beside = (n: LayoutNode) => `${out.get(n.key)?.text} · ${full(nm, n.state)}`;
      const keep = movers.every((n) => !told.has(n.key) && out.has(n.key) && fits(beside(n)));
      for (const n of movers) {
        const t = told.get(n.key) ?? { base: keep ? out.get(n.key)!.text : '', vars: [] };
        if (!t.vars.includes(nm)) t.vars.push(nm);
        told.set(n.key, t);
        const text = [t.base, ...t.vars.map((x) => full(x, n.state))].filter(Boolean).join(' · ');
        const moved = changedOf.get(n.key) ?? [];
        out.set(n.key, { text, delta: t.base ? Boolean(out.get(n.key)?.delta) : t.vars.some((x) => moved.includes(x)) });
      }
    }
  }
  return out;
}

/**
 * States on the path that share a title each show the change that produced them,
 * before → after, so three "refunded" cards read as three moments instead of three
 * copies. Decided per group of same-titled cards, never per card: on one line with
 * the variable's name when that fits every card, else under the name. Nothing here
 * is ever shortened: a group with a card too narrow for both keeps its plain facts.
 */
function planStory(groups: LayoutNode[][], steps: Steps, firstAt: Map<string, number>, cw: number) {
  const byName = new Map(activeIR().vars.map((v) => [v.name, v]));
  const focus = focusVars();
  const maxW = cw - PAD - 5;
  const fits = (text: string, font = F_SUB) => roomFor(text, font, maxW);
  for (const group of groups) {
    if (group.length < 2 || group.some((n) => n.title.length > 1)) continue; // a two-line title leaves no room
    const moved = group.map((n) => {
      const i = firstAt.get(n.key);
      if (!i) return null;
      const changed = steps[i].changed;
      const rest = changed.filter((nm) => nm !== n.titleVar);
      const nm = rest.find((x) => focus.includes(x)) ?? rest[0] ?? changed[0];
      if (!nm) return null;
      const unit = byName.get(nm)?.unit;
      return { nm, now: shown(steps[i].state[nm], unit), arrow: `${shown(steps[i - 1].state[nm], unit)} → ${shown(steps[i].state[nm], unit)}` };
    });
    // Where every card of the group has the room, the value that tells it apart joins the title
    // itself ("refunded · −$10"); the line below still says which value that is and where it came from.
    const headline = (n: LayoutNode, m: NonNullable<typeof moved[number]>) => `${n.title[0]} · ${m.now}`;
    if (moved.every((m, i) => m && roomFor(headline(group[i], m), F_TITLE, group[i].titleRoom))) {
      group.forEach((n, i) => { n.title = [headline(n, moved[i]!)]; });
    }
    const one = (m: NonNullable<typeof moved[number]>) => `${spaced(m.nm)}: ${m.arrow}`;
    const inline = moved.every((m) => !m || fits(one(m)));
    if (!inline && !moved.every((m) => !m || (fits(spaced(m.nm)) && fits(m.arrow, F_STRONG)))) continue;
    group.forEach((n, i) => {
      const m = moved[i];
      if (m) n.story = { var: m.nm, lines: inline ? [one(m)] : [spaced(m.nm), m.arrow] };
    });
  }
}

// --- graph layout -------------------------------------------------------------------

/** The step tab ("#3") on a card's title line: its width, and how far in from the card's right edge it sits. */
const tabW = (text: string) => Math.round(textW(text, F_BADGE)) + 8;
const tabInset = (bad: boolean) => (bad ? 13 : 6); // a violating state's corner mark needs the corner to itself

export function layoutGraph(graph: Graph, steps: Steps, avail = 800) {
  const nodes = graph.nodes.map(n => layoutNode(n));
  const byKey = new Map(nodes.map((n) => [n.key, n]));
  const edges = graph.edges.map((e) => ({ ...e }));
  const edgeIndex = new Map(edges.map((e) => [`${e.from}>${e.actionId}>${e.to}`, e]));
  // The path being shown is always drawn, even past the node cap.
  const onPath = new Set<string>();
  const firstAt = new Map<string, number>();
  steps.forEach((st, i: number) => {
    const key = keyOf(st.state);
    onPath.add(key);
    if (!firstAt.has(key)) firstAt.set(key, i);
    if (!byKey.has(key)) {
      const n = layoutNode({ key, state: st.state, depth: i, violated: st.violated }, true);
      nodes.push(n);
      byKey.set(key, n);
    }
    if (i > 0) {
      const from = keyOf(steps[i - 1].state);
      const ek = `${from}>${st.actionId}>${key}`;
      if (!edgeIndex.has(ek)) { const e = { from, to: key, actionId: st.actionId! }; edges.push(e); edgeIndex.set(ek, e); }
    }
  });

  const layers: LayoutNode[][] = [];
  for (const n of nodes) (layers[n.depth] ??= []).push(n);
  for (let d = 0; d < layers.length; d++) layers[d] ??= [];
  const incoming = new Map<string, Edge[]>();
  const outgoing = new Map<string, Edge[]>();
  for (const e of edges) {
    (incoming.get(e.to) ?? incoming.set(e.to, []).get(e.to)!).push(e);
    (outgoing.get(e.from) ?? outgoing.set(e.from, []).get(e.from)!).push(e);
  }
  // One barycentre sweep keeps children near their parents. The path being shown reads as one
  // straight row: the middle one, or the top one when its transitions are named in a lane above
  // it. Every branch then leaves that row downwards, so no arrow ever runs behind a name.
  const arrange = (pathOnTop: boolean) => {
    const rank = new Map<string, number>();
    layers.forEach((layer, d) => {
      if (d > 0) {
        const score = (n: LayoutNode) => {
          const ps = (incoming.get(n.key) ?? []).map((e) => rank.get(e.from)).filter((x) => x !== undefined);
          return ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : 0.5;
        };
        const scored = layer.map((n, i) => ({ n, sc: score(n), i }));
        scored.sort((a, b) => a.sc - b.sc || a.i - b.i);
        layers[d] = scored.map((x) => x.n);
      }
      const mine = layers[d].filter((n) => onPath.has(n.key)).sort((a, b) => firstAt.get(a.key)! - firstAt.get(b.key)!);
      if (mine.length) {
        const rest = layers[d].filter((n) => !onPath.has(n.key));
        const mid = pathOnTop ? 0 : Math.floor(rest.length / 2);
        layers[d] = [...rest.slice(0, mid), ...mine, ...rest.slice(mid)];
      }
      layers[d].forEach((n, i: number) => rank.set(n.key, layers[d].length === 1 ? 0.5 : i / (layers[d].length - 1)));
    });
  };

  // Small graphs draw every state as a card; larger ones keep cards for the path and dots for the rest.
  const widest = Math.max(1, ...layers.map((l) => l.length));
  const cardAll = nodes.length <= CARD_MAX_STATES && widest <= CARD_MAX_ROWS;
  for (const n of nodes) n.card = cardAll || onPath.has(n.key);

  const L = layers.length;
  // Cards share the width while they stay legible; past that the graph scrolls and they keep a readable width.
  const share = (avail - MX * 2 - (L - 1) * GAP_X) / L;
  const cw = Math.round(share >= CARD_MIN ? Math.min(140, share) : CARD_SCROLL);
  const DX = L > 1 ? clamp(cw + GAP_X, cw + 150, (avail - MX * 2 - cw) / (L - 1)) : 0;
  const W = MX * 2 + cw + (L - 1) * DX;
  layers.forEach((layer, d) => { for (const n of layer) n.x = MX + cw / 2 + d * DX; });

  // Shortest action path to every node: for click-to-travel, and to title a state off the path
  // by the transition that first reaches it.
  const root = nodes[0];
  const via = new Map<string, Edge | null>([[root.key, null]]);
  const queue = [root.key];
  while (queue.length) {
    const k = queue.shift()!;
    for (const e of outgoing.get(k) ?? []) {
      if (via.has(e.to)) continue;
      via.set(e.to, e);
      queue.push(e.to);
    }
  }
  const pathTo = (key: string) => {
    const out = [];
    for (let e = via.get(key); e; e = via.get(e.from)) out.unshift(e.actionId);
    return out;
  };
  const parentOf = (key: string) => { const e = via.get(key); return e ? byKey.get(e.from) : null; };

  // States on the path that share a title carry their step number and a line saying how
  // each was reached, so each reads as its own moment.
  const names = activeIR().vars.map((v) => v.name);
  for (const n of nodes) {
    const at = firstAt.get(n.key);
    const parent = at === undefined ? parentOf(n.key) : null;
    const changed = at !== undefined && at > 0 ? steps[at].changed : parent ? names.filter((nm) => parent.state[nm] !== n.state[nm]) : [];
    const title = stateTitleOf(n.state, changed);
    n.label = title.text || 'state';
    n.titleVar = title.var;
  }
  const sameTitle = new Map<string, LayoutNode[]>();
  for (const n of nodes) if (onPath.has(n.key)) (sameTitle.get(n.label) ?? sameTitle.set(n.label, []).get(n.label)!).push(n);
  for (const group of sameTitle.values()) if (group.length > 1) for (const n of group) n.badge = `#${firstAt.get(n.key)}`;
  // A title shares its line with the step tab, and on a violating state keeps clear of the corner mark.
  for (const n of nodes) {
    if (!n.card) continue;
    const bad = n.violated.length > 0;
    n.titleRoom = n.badge ? cw - PAD - tabInset(bad) - tabW(n.badge) - TAB_GAP : cw - PAD - EDGE_IN;
    n.title = roomFor(n.label, F_TITLE, n.titleRoom) ? [n.label] : wrap2(n.label, F_TITLE, n.titleRoom);
  }
  planStory([...sameTitle.values()], steps, firstAt, cw);
  // Only the rows that need a third line are tall: the path's own row when its cards say how
  // they were reached, the rest when one of their titles wraps. A graph of several rows stays compact.
  const needsTall = (n: LayoutNode) => n.card && (n.title.length > 1 || (n.story?.lines.length ?? 0) > 1);
  const lone = steps.length === 1;
  const tallPath = nodes.some((n) => (lone || onPath.has(n.key)) && needsTall(n));
  const tallRest = lone ? tallPath : nodes.some((n) => !onPath.has(n.key) && needsTall(n));
  const heightOf = (n: LayoutNode) => ((onPath.has(n.key) ? tallPath : tallRest) ? CH_TALL : CH);
  const ch = tallPath || tallRest ? CH_TALL : CH;

  // Every transition on the path is named, centred over its own arrow. Pills sit on the
  // arrow when the whole path has room for that; otherwise in the lane above the cards,
  // where a name too long for its neighbours steps up to a second tier instead of being cut.
  const anchorOf = layers.map((layer) => layer.filter((n) => onPath.has(n.key)).sort((a, b) => firstAt.get(a.key)! - firstAt.get(b.key)!)[0]);
  const actions = new Map(activeIR().actions.map((a) => [a.id, a]));
  const pills = new Map<string, PillPlan>();
  steps.forEach((st, i: number) => {
    if (!i) return;
    const a = byKey.get(keyOf(steps[i - 1].state))!;
    const b = byKey.get(keyOf(st.state))!;
    const key = `${a.key}>${st.actionId}>${b.key}`;
    if (pills.has(key)) return;
    const text = shortLabel(actions.get(st.actionId ?? ''), st.actionId ?? '');
    const forward = b.depth > a.depth;
    pills.set(key, {
      text, label: text, alt: capital(spaced(st.actionId ?? '')), w: textW(text, F_PILL) + PILL_PAD, forward, tier: 0, cx: (a.x + b.x) / 2 - 2,
      fits: forward && anchorOf[a.depth] === a && anchorOf[b.depth] === b && textW(text, F_PILL) + PILL_PAD + 14 <= b.x - a.x - cw,
    });
  });
  const inline = pills.size > 0 && [...pills.values()].every((p) => p.fits);
  const lane = inline ? [] : [...pills.values()].filter((p) => p.forward).sort((p, q) => p.cx - q.cx);
  const pathOnTop = lane.length > 0;
  arrange(pathOnTop);
  const last: (PillPlan | null)[] = [null, null];
  const room = (p: PillPlan, t: number) => (last[t] ? 2 * (p.cx - last[t].cx - last[t].w / 2 - PILL_SEP) : Infinity);
  for (const p of lane) {
    // A name too long for the first tier takes the action's own shorter name when that fits there,
    // before it steps up to the second.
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
  const count = (layer: LayoutNode[], card: boolean) => layer.filter((n) => n.card === card).length;
  const maxCards = Math.max(0, ...layers.map((l) => count(l, true)));
  const maxDots = Math.max(0, ...layers.map((l) => count(l, false)));
  const dotSlot = maxDots ? clamp(7, 26, (310 - maxCards * (ch + LANE)) / maxDots) : 26;
  const r = clamp(3.2, 9, dotSlot * 0.36);
  // Room a node takes above and below its centre. A card among dots keeps a whole pill lane above it.
  // A row on the path keeps the whole pill lane above it, plus clear air up to whatever sits over that.
  // Rows sit close together; a row opens up only for what is drawn above it: the pill lane, or a loop.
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
    // Layers line up on the path's row. A layer the path skips is centred on it, or hangs from it
    // when the path is the top row.
    const anchor = layer.filter((n) => onPath.has(n.key)).sort((a, b) => firstAt.get(a.key)! - firstAt.get(b.key)!)[0];
    const shift = anchor ? anchor.y : pathOnTop && layer.length ? layer[0].y : y / 2;
    for (const n of layer) n.y -= shift;
  });
  // Fit the height to what is drawn: the pill lane above a path row, the "start" tag below the first state.
  const headroom = (n: LayoutNode) => (!n.card ? 8 : Math.max(8, loopRoom(n), onPath.has(n.key) ? Math.max(laneRoom + 6, loose ? LANE + 4 : 0) : 0));
  const top = Math.min(...nodes.map((n) => n.y - n.hh - headroom(n)));
  const bottom = Math.max(...nodes.map((n) => n.y + n.hh + (n.depth === 0 ? 20 : 10)));
  for (const n of nodes) n.y -= top;
  const H = bottom - top;

  return { nodes, edges, byKey, W, H, cw, DX, pills, inline, pathTo, parentOf, reachable: (key: string) => via.has(key) };
}

/** Distance from a node's centre to its outline along a unit direction. */
const reach = (n: LayoutNode, ux: number, uy: number) => (n.card ? Math.min(n.hw / Math.max(1e-6, Math.abs(ux)), n.hh / Math.max(1e-6, Math.abs(uy))) : n.r);

/** Points along a cubic Bézier, for testing a curve against what it must not run behind. */
function alongCubic(p: number[], n = 28) {
  const out = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const u = 1 - t;
    out.push([u * u * u * p[0] + 3 * u * u * t * p[2] + 3 * u * t * t * p[4] + t * t * t * p[6], u * u * u * p[1] + 3 * u * u * t * p[3] + 3 * u * t * t * p[5] + t * t * t * p[7]]);
  }
  return out;
}

/** How many ways an edge between these two nodes can be drawn: see `route` in edgePath. */
const routesOf = (a: LayoutNode, b: LayoutNode) => (a === b ? 2 : b.depth > a.depth ? 3 : 4);

/**
 * The curve from a to b. `route` 0 is the plain one; the others are the same edge drawn another
 * way, tried in turn when the plain curve would run behind a transition's name: a forward edge
 * turns early (1) or late (2), a back edge bows the other way or wider, a loop hangs below.
 */
function edgePath(a: LayoutNode, b: LayoutNode, route = 0) {
  if (a === b) {
    const w = Math.min(16, a.hw * 0.7);
    const up = route === 0 ? -1 : 1;
    const y0 = a.y + up * a.hh;
    const c = [a.x - w, y0, a.x - w - 12, y0 + up * 24, a.x + w + 12, y0 + up * 24, a.x + w, y0 + up * EDGE_STOP];
    return { kind: 'loop', d: `M ${c[0]} ${c[1]} C ${c[2]} ${c[3]}, ${c[4]} ${c[5]}, ${c[6]} ${c[7]}`, pts: alongCubic(c), lx: a.x, ly: y0 + up * (LANE / 2 + 2) };
  }
  if (b.depth > a.depth) {
    const x1 = a.x + a.hw;
    const x2 = b.x - b.hw - EDGE_STOP;
    const mx = (x1 + x2) / 2;
    // Turning early leaves the source's row at once; turning late stays on it until the last moment.
    const c = route === 1 ? [x1, a.y, x1 + (mx - x1) * 0.12, b.y, mx, b.y, x2, b.y]
      : route === 2 ? [x1, a.y, mx, a.y, x2 - (x2 - mx) * 0.12, a.y, x2, b.y]
        : [x1, a.y, mx, a.y, mx, b.y, x2, b.y];
    return { kind: 'forward', flat: Math.abs(a.y - b.y) < 1, gap: x2 + EDGE_STOP - x1, d: `M ${c[0]} ${c[1]} C ${c[2]} ${c[3]}, ${c[4]} ${c[5]}, ${c[6]} ${c[7]}`, pts: alongCubic(c), lx: mx, ly: (a.y + b.y) / 2 };
  }
  // Same layer or backwards: bow outwards so it does not hide behind forward edges.
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy) || 1;
  const bow = Math.min(70, 26 + len * 0.18) * [1, -1, 1.7, -1.7][route];
  const cx = (a.x + b.x) / 2 + (dy / len) * bow;
  const cy = (a.y + b.y) / 2 - (dx / len) * bow;
  const unit = (px: number, py: number, qx: number, qy: number) => { const d = Math.hypot(qx - px, qy - py) || 1; return [(qx - px) / d, (qy - py) / d]; };
  const [ax, ay] = unit(a.x, a.y, cx, cy);
  const [bx, by] = unit(cx, cy, b.x, b.y);
  const out = reach(a, ax, ay);
  const into = reach(b, bx, by) + EDGE_STOP;
  const sx = a.x + ax * out;
  const sy = a.y + ay * out;
  const ex = b.x - bx * into;
  const ey = b.y - by * into;
  // The same quadratic, written as a cubic so it can be sampled like the others.
  const pts = alongCubic([sx, sy, sx + (2 / 3) * (cx - sx), sy + (2 / 3) * (cy - sy), ex + (2 / 3) * (cx - ex), ey + (2 / 3) * (cy - ey), ex, ey]);
  return { kind: 'back', d: `M ${sx} ${sy} Q ${cx} ${cy} ${ex} ${ey}`, pts, lx: (sx + 2 * cx + ex) / 4, ly: (sy + 2 * cy + ey) / 4 };
}

export function drawGraph(lay: ReturnType<typeof layoutGraph>, steps: Steps, step: number) {
  const actions = new Map(activeIR().actions.map((a) => [a.id, a]));
  const pathEdge = new Map<string, number>();
  const pathNodes = new Map<string, number>();
  steps.forEach((st, i: number) => {
    const key = keyOf(st.state);
    if (!pathNodes.has(key) || i <= step) pathNodes.set(key, i);
    if (i > 0) pathEdge.set(`${keyOf(steps[i - 1].state)}>${st.actionId}>${key}`, i);
  });
  const curKey = keyOf(steps[step].state);
  const failing = steps[step].violated.length > 0;

  const drawn: { e: Edge; a: LayoutNode; b: LayoutNode; at?: number; cls: string; act?: ActionDef; geo: ReturnType<typeof edgePath> }[] = [];
  const pills: Array<{
      at: number, cls: string, a: {y: number}, b: {y: number, hh: number},
      geo: ReturnType<typeof edgePath>, plan?: {label: string, tier: number},
      text: string, full: string, label: string, w: number, cx: number,
      cy: number, stem: number | null, x: number
    }> = [];
  for (const e of lay.edges) {
    const a = lay.byKey.get(e.from)!;
    const b = lay.byKey.get(e.to)!;
    const at = pathEdge.get(`${e.from}>${e.actionId}>${e.to}`);
    const cls = at === undefined ? '' : at === step ? 'active' : at < step ? 'walked' : 'ahead';
    const act = actions.get(e.actionId);
    const geo = edgePath(a, b);
    drawn.push({ e, a, b, at, cls, act, geo });
    if (at !== undefined) pills.push({ label: '', w: 0, cx: 0, cy: 0, x: 0, stem: null, at, cls, a, b, geo, plan: lay.pills.get(`${e.from}>${e.actionId}>${e.to}`), text: shortLabel(act, e.actionId), full: act?.label ?? e.actionId });
  }

  // Where each name goes was settled with the layout; here it is only placed.
  pills.sort((p, q) => p.at - q.at);
  for (const p of pills) {
    const forward = p.geo.kind === 'forward' && p.plan;
    p.label = forward ? forward.label : p.text;
    p.w = textW(p.label, F_PILL) + PILL_PAD;
    p.cx = p.geo.lx;
    p.cy = !forward ? p.geo.ly : lay.inline ? p.a.y : p.b.y - p.b.hh - PILL_LIFT - PILL_H / 2 - forward.tier * TIER;
    // A lane pill hangs from its arrow by a hairline, so the two are never read apart.
    p.stem = forward && !lay.inline ? p.geo.ly - 7 : null;
    if (!forward && p.w > 132) { p.label = fit(p.text, F_PILL, 116); p.w = textW(p.label, F_PILL) + PILL_PAD; }
  }
  for (const p of pills) p.x = clamp(p.w / 2 + 2, lay.W - p.w / 2 - 2, p.cx);

  // An arrow off the path never runs behind a transition's name: where its plain curve would,
  // it is drawn the first other way that keeps clear (see edgePath).
  const CLEAR = 4;
  const behind = (geo: ReturnType<typeof edgePath>) => geo.pts.filter(([x, y]) => pills.some((p) => Math.abs(x - p.x) < p.w / 2 + CLEAR && Math.abs(y - p.cy) < PILL_H / 2 + CLEAR)).length;
  for (const d of drawn) {
    if (d.cls || !pills.length || !behind(d.geo)) continue;
    let best = d.geo;
    for (let route = 1, least = behind(best); route < routesOf(d.a, d.b) && least; route++) {
      const geo = edgePath(d.a, d.b, route);
      if (behind(geo) < least) { best = geo; least = behind(geo); }
    }
    d.geo = best;
  }
  // A transition off the path has no pill; its name shows in a small tag while it is pointed at or
  // focused. The tag lives in the topmost layer, so no card or pill can cover it.
  const tipLayer = s('g', { class: 'edge-tip', 'aria-hidden': 'true' });
  const showTip = (d: typeof drawn[number]) => {
    const text = d.act?.label ?? d.e.actionId;
    const w = textW(text, F_PILL) + 14;
    const x = clamp(w / 2 + 2, lay.W - w / 2 - 2, d.geo.lx);
    const y = clamp(10, lay.H - 10, d.geo.ly - 15);
    fill(tipLayer, s('rect', { x: x - w / 2, y: y - 9, width: w, height: 18, rx: 6 }), s('text', { x, y: y + 3.7, 'text-anchor': 'middle' }, text));
  };
  const hideTip = () => fill(tipLayer);
  const tabbable = lay.edges.length <= 36; // a large graph keeps its tab order to the states
  const edgeEls: SVGGElement[] = [];
  const top: SVGGElement[] = [];
  for (const d of drawn) {
    const sel = S.sel && d.act?.clauseId === S.sel;
    const name = d.act?.label ?? d.e.actionId;
    const line = s('path', { class: 'edge-line', d: d.geo.d, 'marker-end': `url(#${d.cls === 'active' ? (failing ? 'mk-bad' : 'mk-active') : d.cls === 'walked' ? 'mk-walked' : 'mk-idle'})` });
    const g = d.cls
      ? s('g', { class: ['edge', d.cls, sel && 'sel', d.at === step && failing && 'bad'] }, line, s('title', null, name))
      : s('g', {
        class: ['edge', sel && 'sel'], tabindex: tabbable ? '0' : '-1', role: 'img', 'aria-label': `Transition off the path: ${name}`,
        onmouseenter: () => showTip(d), onmouseleave: hideTip, onfocus: () => showTip(d), onblur: hideTip,
      }, line, s('path', { class: 'edge-hit', d: d.geo.d }));
    (d.cls ? top : edgeEls).push(g);
  }

  const stemEls: SVGPathElement[] = [];
  const pillEls = pills.map((p) => {
    const w = p.w;
    const cx = p.x;
    const y = p.cy;
    const bad = p.at === step && failing;
    if (p.stem !== null) stemEls.push(s('path', { class: ['stem', p.cls, bad && 'bad'], d: `M ${p.cx} ${y + PILL_H / 2} V ${p.stem}` }));
    return s('g', {
      class: ['pill', p.cls, bad && 'bad'], role: 'button', tabindex: '-1', 'aria-label': `Step ${p.at}: ${p.full}`,
      onclick: () => setStep(p.at),
    },
    s('title', null, `Step ${p.at}: ${p.full}`),
    s('rect', { x: cx - w / 2, y: y - PILL_H / 2, width: w, height: PILL_H, rx: 4 }),
    s('text', { x: cx, y: y + 3.6, 'text-anchor': 'middle' }, p.label));
  });

  const facts = planFacts(lay, steps, pathNodes, focusVars());
  const nodeEls = lay.nodes.map((n) => {
    const pathIndex = pathNodes.get(n.key);
    const onPath = pathIndex !== undefined;
    const cur = n.key === curKey;
    const bad = n.violated.length > 0;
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
    const w = n.hw * 2;
    const x0 = n.x - n.hw;
    const y0 = n.y - n.hh;
    const ht = n.hh * 2;
    const sub = facts.get(n.key) ?? null;
    // Up to three lines: the title (one or two), then the change that produced the state (states
    // that share a title) or the facts that set it apart.
    const story = n.story?.lines ?? [];
    const lines = [
      ...n.title.map((text) => ({ cls: 'card-t', text, font: F_TITLE, room: n.titleRoom })),
      ...story.map((text, i: number) => {
        const strong = story.length > 1 && i === 1;
        return { cls: ['card-s', (story.length === 1 || i === 1) && 'delta', strong && 'strong'], text, font: strong ? F_STRONG : F_SUB, room: w - PAD - 5 };
      }),
      ...(sub ? [{ cls: ['card-s', sub.delta && 'delta'], text: sub.text, font: F_SUB, room: w - PAD - 5 }] : []),
    ];
    // A line a hair too wide is drawn whole, slightly condensed (see SQUEEZE).
    const squeeze = (line: typeof lines[number]) => (textW(line.text, line.font) > line.room ? { textLength: line.room, lengthAdjust: 'spacingAndGlyphs' } : null);
    const below = lines.length - n.title.length;
    const base = lines.length === 1 ? [4] : lines.length === 2 ? (below ? [-3, 12.5] : [-2.5, 11]) : [-11.5, n.title.length > 1 ? 2 : 3, 17.5];
    const fx = x0 + w - 3;
    const fy = y0 + 2;
    // The step tab sits on the title's own line, at its right, clear of the corner mark.
    const tw = n.badge ? tabW(n.badge) : 0;
    const tabR = x0 + w - tabInset(bad);
    const tabY = n.y + base[0] - 4;
    // "Now" is an ink ring just outside the card, so a violating state keeps its own surface inside it.
    const ring = (cls: string, out: number, rx: number) => s('rect', { class: cls, x: x0 - out, y: y0 - out, width: w + out * 2, height: ht + out * 2, rx });
    return s('g', attrs, tip,
      cur ? ring('halo', 6.5, 12.5) : null,
      n.terminal ? ring('rest', cur ? 5.6 : 3.5, cur ? 11.6 : 9.5) : null,
      cur ? ring('now', 1.6, 7.6) : null,
      s('rect', { class: 'box', x: x0, y: y0, width: w, height: ht, rx: 6 }),
      lines.map((line, i) => s('text', { class: line.cls, x: x0 + PAD, y: n.y + base[i], ...squeeze(line) }, line.text)),
      n.badge ? s('rect', { class: 'tab', x: tabR - tw, y: tabY - 7, width: tw, height: 14, rx: 3 }) : null,
      n.badge ? s('text', { class: 'card-n', x: tabR - tw / 2, y: tabY + 3.8, 'text-anchor': 'middle' }, n.badge) : null,
      // The violation mark rides the corner so it never takes room from the text.
      bad ? s('circle', { class: 'flag', cx: fx, cy: fy, r: 6.5 }) : null,
      bad ? s('path', { class: 'cross', d: `M ${fx - 2.6} ${fy - 2.6} l 5.2 5.2 M ${fx + 2.6} ${fy - 2.6} l -5.2 5.2` }) : null,
      n.depth === 0 ? s('text', { class: 'node-start', x: x0 + 2, y: y0 + ht + 14 }, 'start') : null);
  });

  // The first step off the path is named in place, small and quiet, wherever there is clear room
  // for the whole name: never over a state, a pill, another arrow or another name.
  const nameEls = [];
  const taken: Box[] = [];
  const hits = (box: Box, x: number, y: number, m = 0) => x > box.x0 - m && x < box.x1 + m && y > box.y0 - m && y < box.y1 + m;
  const overlap = (a: Box, b: Box, m = 0) => a.x0 < b.x1 + m && a.x1 > b.x0 - m && a.y0 < b.y1 + m && a.y1 > b.y0 - m;
  const solid = [
    ...lay.nodes.map((n) => { const hw = n.card ? n.hw + 4 : n.r + 4; const hh = n.card ? n.hh + 4 : n.r + 4; return { x0: n.x - hw, x1: n.x + hw, y0: n.y - hh, y1: n.y + hh + (n.depth === 0 ? 14 : 0) }; }),
    ...pills.map((p) => ({ x0: p.x - p.w / 2, x1: p.x + p.w / 2, y0: p.cy - PILL_H / 2, y1: p.stem ?? p.cy + PILL_H / 2 })),
  ];
  const dense = (pts: number[][]) => pts.flatMap((pt, i: number) => (i ? [[(pts[i - 1][0] + pt[0]) / 2, (pts[i - 1][1] + pt[1]) / 2], pt] : [pt]));
  const curves = drawn.map((d) => ({ d, pts: dense(dense(d.geo.pts)) }));
  for (const c of curves) {
    const d = c.d;
    if (nameEls.length >= 6) break;
    if (d.cls || d.a === d.b || !pathNodes.has(d.a.key) || pathNodes.has(d.b.key)) continue;
    const text = shortLabel(d.act, d.e.actionId);
    const w = textW(text, F_NAME);
    for (const at of [0.5, 0.62, 0.38, 0.75]) {
      const [px, py] = c.pts[Math.round((c.pts.length - 1) * at)];
      const box = { x0: px - w / 2 - 2, x1: px + w / 2 + 2, y0: py - 15, y1: py - 3 };
      if (box.x0 < 2 || box.x1 > lay.W - 2 || box.y0 < 2 || box.y1 > lay.H - 2) continue;
      if (solid.some((o) => overlap(box, o, 2)) || taken.some((o) => overlap(box, o, 4))) continue;
      if (curves.some((o) => o.pts.some(([x, y]) => hits(box, x, y, o === c ? -1 : 2)))) continue;
      taken.push(box);
      nameEls.push(s('text', { class: 'edge-name', x: px, y: py - 6, 'text-anchor': 'middle', 'aria-hidden': 'true' }, text));
      break;
    }
  }

  return s('svg', { class: ['graph', steps.length > 1 && 'dim'], viewBox: `0 0 ${lay.W} ${lay.H}`, width: lay.W, height: lay.H, role: 'img', 'aria-label': 'Reachable-state graph' },
    s('defs', null, marker('mk-idle'), marker('mk-walked'), marker('mk-active'), marker('mk-bad')),
    s('g', null, edgeEls), s('g', null, nameEls), s('g', null, top), s('g', null, stemEls), s('g', null, nodeEls), s('g', null, pillEls), tipLayer);
}
