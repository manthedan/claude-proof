import { type replay, exploreGraph, createSimulator } from '../shared/solver.ts';
import type { Value, VarDef, ActionDef } from '../shared/types.ts';
import { activeIR, S, configSig } from './state.ts';
import { formatValue } from '../shared/ir.ts';
import { shortStepLabel } from './words.ts';
import { s } from './dom.ts';

export const MAX_NODES = 140;
export const PAD = 9;
export const MX = 14;
export const PILL_PAD = 16;
// Arrowheads use fixed px dimensions (userSpaceOnUse) and overlap the line end by HEAD_REF/10 so the stroke butt never protrudes.
const HEAD = 9;
const HEAD_REF = 5;
export const TIP = ((9 - HEAD_REF) * HEAD) / 10;
export const EDGE_STOP = 3 + TIP;

// Must match --sans / --mono in styles.css: canvas text measurement drives SVG layout.
export const SANS = '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif';
export const F_TITLE = `600 12px ${SANS}`;
export const F_SUB = `500 11px ${SANS}`;
export const F_STRONG = `700 11px ${SANS}`;
export const F_PILL = `600 11px ${SANS}`;
export const F_NAME = `italic 500 11px ${SANS}`;
export const F_BADGE = `600 11px ${SANS}`;
export const F_HEAD = `600 13px ${SANS}`;
export const F_KEY = `500 11px ${SANS}`;
export const F_VAL = `700 12px ${SANS}`;
export const F_RAIL = `600 11px ${SANS}`;
export const F_BRANCH = `600 11px ${SANS}`;
export const F_FILM = `400 11px ${SANS}`;
export const F_FILM_NOW = `600 11px ${SANS}`;
export const F_STOP = `600 12px ${SANS}`;

export type Run = ReturnType<typeof replay>;
export type Steps = Run['steps'];
export type Step = Steps[number];
export type Graph = ReturnType<typeof exploreGraph>;
export type State = Record<string, Value>;
export type GraphNode = Graph['nodes'][number];
export type Edge = Graph['edges'][number];
export type Option = ReturnType<World['sim']['options']>[number];
export type Point = { x: number; y: number };
export type Rect = Point & { w: number; h: number };
interface World {
  key: string;
  graph: Graph;
  sim: ReturnType<typeof createSimulator>;
  variety?: { v: VarDef; n: number }[];
  label?: VarDef | null;
  shared?: Set<string>;
}
let cache: World | null = null;
let ruler: CanvasRenderingContext2D | null = null;

export const keyOf = (state: State) => activeIR().vars.map((v) => state[v.name]).join('|');
export const clamp = (lo: number, hi: number, v: number) => Math.max(lo, Math.min(hi, v));
export const spaced = (text: string) => String(text).replace(/_+/g, ' ').trim();
/** A value as a person reads it: units applied, enum names without their underscores. */
export const shown = (value: Value, unit?: string) => spaced(formatValue(value, unit));

export function textW(text: string, font: string) {
  ruler ??= document.createElement('canvas').getContext('2d');
  if (!ruler) return text.length * 6;
  ruler.font = font;
  return ruler.measureText(text).width;
}

/** Shorten text to a pixel width, breaking at a word when one is close. */
export function fit(text: string, font: string, max: number) {
  if (textW(text, font) <= max) return text;
  let t = text;
  while (t.length > 1 && textW(`${t}…`, font) > max) t = t.slice(0, -1);
  const word = t.lastIndexOf(' ');
  if (word >= t.length - 4 && word > 5) t = t.slice(0, word);
  return `${t.trimEnd()}…`;
}

/** One line if it fits, else two broken at a word; only the last line is ever shortened. */
export function wrap2(text: string, font: string, max: number) {
  if (textW(text, font) <= max) return [text];
  const words = text.split(' ');
  let head = '';
  let i = 0;
  while (i < words.length - 1 && textW(head ? `${head} ${words[i]}` : words[i], font) <= max) { head = head ? `${head} ${words[i]}` : words[i]; i++; }
  if (!head) return [fit(text, font, max)];
  return [head, fit(words.slice(i).join(' '), font, max)];
}

export function world(): World {
  const key = `${S.specId}|${configSig(activeIR())}|${JSON.stringify(S.view.world)}`;
  if (cache?.key === key) return cache;
  return cache = {
    key,
    graph: exploreGraph(activeIR(), {}, S.view.world, { maxNodes: MAX_NODES }),
    sim: createSimulator(activeIR(), {}, S.view.world),
  };
}

/** Variable names, most varied across the reachable states first. */
export function variety(graph: Graph) {
  const cache = world();
  if (cache.variety) return cache.variety;
  const distinct = (v: VarDef) => new Set(graph.nodes.map((n) => n.state[v.name])).size;
  cache.variety = activeIR().vars.map((v) => ({ v, n: distinct(v) })).sort((a, b) => b.n - a.n);
  return cache.variety;
}

/** The variable that best tells states apart: an enum if it varies, else the most varied one. */
export function primaryVar(graph: Graph) {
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

export const capital = (text: string) => (text ? text[0].toUpperCase() + text.slice(1) : text);

/** Enum variables whose values another enum shares: "active" alone would not say whose access it is. */
export function sharedEnums() {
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
export function stateTitleOf(state: State, changed: string[] = []) {
  const primary = primaryVar(world().graph);
  if (!primary) return { text: '', var: null };
  if (primary.type !== 'enum') return { text: fact(primary, state), var: primary.name };
  const moved = activeIR().vars.filter((v) => v.type === 'enum' && changed.includes(v.name));
  const v = !moved.length || moved.some((m) => m.name === primary.name) ? primary : moved[0];
  const value = spaced(formatValue(state[v.name], v.unit));
  const named = v.name !== primary.name || sharedEnums().has(v.name);
  return { text: named ? `${capital(spaced(v.name))} ${value}` : value, var: v.name };
}

export const stateTitle = (state: State) => activeIR().vars.map((v) => `${v.label}: ${formatValue(state[v.name], v.unit)}`).join('\n');

/** State variables the focused guarantee talks about (prev_/next_ forms included). */
export function focusVars() {
  const inv = S.view.invId ? activeIR().invariants.find((v) => v.id === S.view.invId) : null;
  if (!inv) return [];
  const ids = new Set((String(inv.expr).replace(/'[^']*'|"[^"]*"/g, ' ').match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []).map((t) => t.replace(/^(prev|next)_/, '')));
  return activeIR().vars.filter((v) => ids.has(v.name)).map((v) => v.name);
}

/** A transition's name in two or three whole words; the same one on the rail, the pills and the filmstrip. */
export function shortLabel(act: ActionDef | undefined, fallback = '') {
  return act ? shortStepLabel(act.label || spaced(act.id), act.id) : fallback;
}

/** As much of a name as fits a width, in whole words: "Force majeure…", never "Force maj…". Empty when not even one does. */
export function wholeWords(text: string, font: string, max: number) {
  if (textW(text, font) <= max) return text;
  const words = text.split(' ');
  for (let n = words.length - 1; n > 0; n--) {
    const head = `${words.slice(0, n).join(' ')}…`;
    if (textW(head, font) <= max) return head;
  }
  return '';
}

export function marker(id: string) {
  return s('marker', { id, viewBox: '0 0 10 10', refX: String(HEAD_REF), refY: '5', markerUnits: 'userSpaceOnUse', markerWidth: String(HEAD), markerHeight: String(HEAD), orient: 'auto-start-reverse' },
    s('path', { d: 'M 0 1 L 9 5 L 0 9 z', class: `mk ${id}` }));
}

// --- pieces ---------------------------------------------------------------------------
export const invName = (id: string) => activeIR().invariants.find((v) => v.id === id)?.name ?? id;
