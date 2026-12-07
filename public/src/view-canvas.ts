import type { VarDef, Value, DiagramDef, ActionDef } from '../shared/types.ts';
import type { Expression } from '../shared/expr.ts';
import type { replay } from '../shared/solver.ts';
// The Diagram page. Entirely generic: it draws whatever transition system the IR
// describes. The system map comes from the IR's own `diagram`, the state graph from
// exploreGraph(), the trace from replay(), the walk buttons from createSimulator().
// No preset is special-cased.
import { requiredElement, h, s, fill, $, plural } from './dom.ts';
import { exploreGraph, createSimulator, narrate } from '../shared/solver.ts';
import { formatValue } from '../shared/ir.ts';
import { parse, evaluate, identifiers, ExprError } from '../shared/expr.ts';
import { shortStepLabel, resultPhrase } from './words.ts';
import { envAt, blame, blameStep } from './blame.ts';
import {
  activeIR, activeResult, S, configSig, openAssumptions, setStep, stepBy, togglePlay, walk, jumpTo, restartWalk, backToTrace, setWorld, jumpToClause, selectGuarantee,
  canvasMode, setMode, setDockTab, showBranches,
} from './state.ts';

const MAX_NODES = 140;
const CARD_MAX_STATES = 16;
const CARD_MAX_ROWS = 4;
const CARD_MIN = 88;
const CARD_SCROLL = 96;
const CH = 44;
const CH_TALL = 57;
const PAD = 9;
const LANE = 24;
const ROW_AIR = 10;
const GAP_X = 18;
const MX = 14;
const PILL_H = 18;
const PILL_PAD = 16;
const PILL_LIFT = 11;
const TIER = PILL_H + 6;
const TAB_GAP = 4;
const EDGE_IN = 4;
const PILL_SEP = 7;
// Arrowheads use fixed px dimensions (userSpaceOnUse) and overlap the line end by HEAD_REF/10 so the stroke butt never protrudes.
const HEAD = 9;
const HEAD_REF = 5;
const TIP = ((9 - HEAD_REF) * HEAD) / 10;
const EDGE_STOP = 3 + TIP;

// Must match --sans / --mono in styles.css: canvas text measurement drives SVG layout.
const SANS = '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif';
const F_TITLE = `600 12px ${SANS}`;
const F_SUB = `500 11px ${SANS}`;
const F_STRONG = `700 11px ${SANS}`;
const F_PILL = `600 11px ${SANS}`;
const F_NAME = `italic 500 11px ${SANS}`;
const F_BADGE = `600 11px ${SANS}`;
const F_HEAD = `600 13px ${SANS}`;
const F_KEY = `500 11px ${SANS}`;
const F_VAL = `700 12px ${SANS}`;
const F_RAIL = `600 11px ${SANS}`;
const F_BRANCH = `600 11px ${SANS}`;
const F_FILM = `400 11px ${SANS}`;
const F_FILM_NOW = `600 11px ${SANS}`;
const F_STOP = `600 12px ${SANS}`;

type Run = ReturnType<typeof replay>;
type Steps = Run['steps'];
type Step = Steps[number];
type Graph = ReturnType<typeof exploreGraph>;
type State = Record<string, Value>;
type GraphNode = Graph['nodes'][number];
type Edge = Graph['edges'][number];
type LayoutNode = GraphNode & {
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
type Option = ReturnType<World['sim']['options']>[number];
type Point = { x: number; y: number };
type Rect = Point & { w: number; h: number };
interface World {
  key: string;
  graph: Graph;
  sim: ReturnType<typeof createSimulator>;
  variety?: { v: VarDef; n: number }[];
  label?: VarDef | null;
  shared?: Set<string>;
}
let cache: World | null = null;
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
let ruler: CanvasRenderingContext2D | null = null;

const keyOf = (state: State) => activeIR().vars.map((v) => state[v.name]).join('|');
const clamp = (lo: number, hi: number, v: number) => Math.max(lo, Math.min(hi, v));
const spaced = (text: string) => String(text).replace(/_+/g, ' ').trim();
/** A value as a person reads it: units applied, enum names without their underscores. */
const shown = (value: Value, unit?: string) => spaced(formatValue(value, unit));

function textW(text: string, font: string) {
  ruler ??= document.createElement('canvas').getContext('2d');
  if (!ruler) return text.length * 6;
  ruler.font = font;
  return ruler.measureText(text).width;
}

/** Shorten text to a pixel width, breaking at a word when one is close. */
function fit(text: string, font: string, max: number) {
  if (textW(text, font) <= max) return text;
  let t = text;
  while (t.length > 1 && textW(`${t}…`, font) > max) t = t.slice(0, -1);
  const word = t.lastIndexOf(' ');
  if (word >= t.length - 4 && word > 5) t = t.slice(0, word);
  return `${t.trimEnd()}…`;
}

/** One line if it fits, else two broken at a word; only the last line is ever shortened. */
function wrap2(text: string, font: string, max: number) {
  if (textW(text, font) <= max) return [text];
  const words = text.split(' ');
  let head = '';
  let i = 0;
  while (i < words.length - 1 && textW(head ? `${head} ${words[i]}` : words[i], font) <= max) { head = head ? `${head} ${words[i]}` : words[i]; i++; }
  if (!head) return [fit(text, font, max)];
  return [head, fit(words.slice(i).join(' '), font, max)];
}

function world(): World {
  const key = `${S.specId}|${configSig(activeIR())}|${JSON.stringify(S.view.world)}`;
  if (cache?.key === key) return cache;
  return cache = {
    key,
    graph: exploreGraph(activeIR(), {}, S.view.world, { maxNodes: MAX_NODES }),
    sim: createSimulator(activeIR(), {}, S.view.world),
  };
}

/** Variable names, most varied across the reachable states first. */
function variety(graph: Graph) {
  const cache = world();
  if (cache.variety) return cache.variety;
  const distinct = (v: VarDef) => new Set(graph.nodes.map((n) => n.state[v.name])).size;
  cache.variety = activeIR().vars.map((v) => ({ v, n: distinct(v) })).sort((a, b) => b.n - a.n);
  return cache.variety;
}

/** The variable that best tells states apart: an enum if it varies, else the most varied one. */
function primaryVar(graph: Graph) {
  const cache = world();
  if (cache.label !== undefined) return cache.label;
  const scored = variety(graph);
  const en = scored.filter((x) => x.v.type === 'enum' && x.n >= 3)[0];
  cache.label = (en ?? scored[0])?.v ?? null;
  return cache.label;
}

/** `name: value`, in the spec's own variable names. */
function fact(v: VarDef, state: State) {
  return `${spaced(v.name)}: ${spaced(formatValue(state[v.name], v.unit))}`;
}

const capital = (text: string) => (text ? text[0].toUpperCase() + text.slice(1) : text);

/** Enum variables whose values another enum shares: "active" alone would not say whose access it is. */
function sharedEnums() {
  const cache = world();
  if (cache.shared) return cache.shared;
  const enums = activeIR().vars.filter((v) => v.type === 'enum');
  cache.shared = new Set(enums.filter((v) => enums.some((o) => o !== v && (o.values ?? []).some((x) => (v.values ?? []).includes(x)))).map((v) => v.name));
  return cache.shared;
}

/**
 * A card's title: the value that names the state. That is the primary variable's value, unless
 * the transition into the state moved a different enum (an actor of its own: the agent, the
 * invoice), in which case the card is titled by what just changed. A value that could belong to
 * more than one variable carries the variable's name: "Contractor expired", "Agent active".
 * `changed` lists the variables the incoming transition changed (none for the initial state).
 */
function stateTitleOf(state: State, changed: string[] = []) {
  const primary = primaryVar(world().graph);
  if (!primary) return { text: '', var: null };
  if (primary.type !== 'enum') return { text: fact(primary, state), var: primary.name };
  const moved = activeIR().vars.filter((v) => v.type === 'enum' && changed.includes(v.name));
  const v = !moved.length || moved.some((m) => m.name === primary.name) ? primary : moved[0];
  const value = spaced(formatValue(state[v.name], v.unit));
  const named = v.name !== primary.name || sharedEnums().has(v.name);
  return { text: named ? `${capital(spaced(v.name))} ${value}` : value, var: v.name };
}

const stateTitle = (state: State) => activeIR().vars.map((v) => `${v.label}: ${formatValue(state[v.name], v.unit)}`).join('\n');

/** State variables the focused guarantee talks about (prev_/next_ forms included). */
function focusVars() {
  const inv = S.view.invId ? activeIR().invariants.find((v) => v.id === S.view.invId) : null;
  if (!inv) return [];
  const ids = new Set((String(inv.expr).replace(/'[^']*'|"[^"]*"/g, ' ').match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []).map((t) => t.replace(/^(prev|next)_/, '')));
  return activeIR().vars.filter((v) => ids.has(v.name)).map((v) => v.name);
}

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

/** A transition's name in two or three whole words; the same one on the rail, the pills and the filmstrip. */
function shortLabel(act: ActionDef | undefined, fallback = '') {
  return act ? shortStepLabel(act.label || spaced(act.id), act.id) : fallback;
}

/** As much of a name as fits a width, in whole words: "Force majeure…", never "Force maj…". Empty when not even one does. */
function wholeWords(text: string, font: string, max: number) {
  if (textW(text, font) <= max) return text;
  const words = text.split(' ');
  for (let n = words.length - 1; n > 0; n--) {
    const head = `${words.slice(0, n).join(' ')}…`;
    if (textW(head, font) <= max) return head;
  }
  return '';
}

// --- graph layout -------------------------------------------------------------------

/** The step tab ("#3") on a card's title line: its width, and how far in from the card's right edge it sits. */
const tabW = (text: string) => Math.round(textW(text, F_BADGE)) + 8;
const tabInset = (bad: boolean) => (bad ? 13 : 6); // a violating state's corner mark needs the corner to itself

function layoutGraph(graph: Graph, steps: Steps, avail = 800) {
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

  return { nodes, edges, byKey, W, H, cw, DX, pills, inline, pathTo, parentOf, reachable: (key: string) => via.has(key), titleVars: new Set(nodes.filter((n) => n.card).map((n) => n.titleVar)) };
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

function marker(id: string) {
  return s('marker', { id, viewBox: '0 0 10 10', refX: String(HEAD_REF), refY: '5', markerUnits: 'userSpaceOnUse', markerWidth: String(HEAD), markerHeight: String(HEAD), orient: 'auto-start-reverse' },
    s('path', { d: 'M 0 1 L 9 5 L 0 9 z', class: `mk ${id}` }));
}

function drawGraph(lay: ReturnType<typeof layoutGraph>, steps: Steps, step: number) {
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
  const invNameOf = (id: string) => activeIR().invariants.find((v) => v.id === id)?.name ?? id;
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
    const tip = s('title', null, `${stateTitle(n.state)}${bad ? `\n\nViolates: ${n.violated.map(invNameOf).join(', ')}` : ''}${n.terminal ? '\n\nResting state: nothing more can happen.' : ''}`);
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
function layoutTrace(steps: Steps, avail = 800) {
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

function drawTrace(lay: ReturnType<typeof layoutTrace>, steps: Steps, step: number) {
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

function layoutMap(diagram: DiagramDef, avail = 800, steps: Steps = []) {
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

function drawMap(lay: ReturnType<typeof layoutMap>, run: Run, step: number) {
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

// --- pieces ---------------------------------------------------------------------------

const invName = (id: string) => activeIR().invariants.find((v) => v.id === id)?.name ?? id;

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
  // What the cards of the whole graph are titled by: one variable, or (where several actors take turns) whatever last changed.
  const titled = 'byKey' in lay ? [...lay.titleVars].filter(Boolean) : [];
  const primary = titled.length === 1 ? activeIR().vars.find((v) => v.name === titled[0]) ?? null : null;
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
function conjuncts(ast: Expression, out: Expression[] = []) {
  if (ast.t === 'bin' && ast.op === '&&') { conjuncts(ast.a, out); conjuncts(ast.b, out); } else out.push(ast);
  return out;
}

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
    const failing = conjuncts(parse(act.guardExpr)).find((c) => evaluate(c, env) !== true);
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
