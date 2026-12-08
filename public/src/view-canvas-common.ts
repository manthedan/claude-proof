import { type replay, exploreGraph, createSimulator } from '../shared/solver.ts';
import type { Value, VarDef, ActionDef } from '../shared/types.ts';
import { activeIR, S, configSig, setStep } from './state.ts';
import { formatValue } from '../shared/ir.ts';
import { shortStepLabel, spaced, shown, varIds } from './words.ts';
import { s } from './dom.ts';

export { spaced, shown };
export const MAX_NODES = 140, PAD = 9, MX = 14, PILL_PAD = 16;
const HEAD = 9, HEAD_REF = 5;
export const TIP = ((9 - HEAD_REF) * HEAD) / 10, EDGE_STOP = 3 + TIP;

export const SANS = '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif';
export const F_TITLE = `600 12px ${SANS}`, F_SUB = `500 11px ${SANS}`, F_STRONG = `700 11px ${SANS}`;
export const F_PILL = `600 11px ${SANS}`, F_NAME = `italic 500 11px ${SANS}`, F_HEAD = `600 13px ${SANS}`;
export const F_VAL = `700 12px ${SANS}`, F_FILM = `400 11px ${SANS}`;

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
interface World { key: string; graph: Graph; sim: ReturnType<typeof createSimulator>; variety?: { v: VarDef; n: number }[]; label?: VarDef | null; shared?: Set<string> }
let cache: World | null = null, ruler: CanvasRenderingContext2D | null = null;

export const keyOf = (state: State) => activeIR().vars.map((v) => state[v.name]).join('|');
export const clamp = (lo: number, hi: number, v: number) => Math.max(lo, Math.min(hi, v));
export const capital = (text: string) => (text ? text[0].toUpperCase() + text.slice(1) : text);
export const midSentence = (text: string) => (/^[A-Z][a-z]/.test(text) ? text[0].toLowerCase() + text.slice(1) : text);
export const actionMap = () => new Map(activeIR().actions.map((a) => [a.id, a]));
export const varMap = () => new Map(activeIR().vars.map((v) => [v.name, v]));
export const invName = (id: string) => activeIR().invariants.find((v) => v.id === id)?.name ?? id;
export const stateTitle = (state: State) => activeIR().vars.map((v) => `${v.label}: ${formatValue(state[v.name], v.unit)}`).join('\n');
export const shortLabel = (act: ActionDef | undefined, fallback = '') => (act ? shortStepLabel(act.label || spaced(act.id), act.id) : fallback);
export const stepCls = (at: number, step: number) => (at === step ? 'active' : at < step ? 'walked' : 'ahead');

export function textW(text: string, font: string) {
  ruler ??= document.createElement('canvas').getContext('2d');
  if (!ruler) return text.length * 6;
  ruler.font = font;
  return ruler.measureText(text).width;
}

export function fit(text: string, font: string, max: number) {
  if (textW(text, font) <= max) return text;
  let t = text;
  while (t.length > 1 && textW(`${t}…`, font) > max) t = t.slice(0, -1);
  const word = t.lastIndexOf(' ');
  if (word >= t.length - 4 && word > 5) t = t.slice(0, word);
  return `${t.trimEnd()}…`;
}

export function wrap2(text: string, font: string, max: number) {
  if (textW(text, font) <= max) return [text];
  const words = text.split(' ');
  let head = '', i = 0;
  while (i < words.length - 1 && textW(head ? `${head} ${words[i]}` : words[i], font) <= max) head = head ? `${head} ${words[i++]}` : words[i++];
  return head ? [head, fit(words.slice(i).join(' '), font, max)] : [fit(text, font, max)];
}

export function splitTwoLines(text: string, font: string, max: number): string[] {
  if (textW(text, font) <= max) return [text];
  const words = text.trim().split(/\s+/);
  if (words.length < 2) return [text];
  return words.slice(1).map((_, k) => [words.slice(0, k + 1).join(' '), words.slice(k + 1).join(' ')])
    .sort((a, b) => Math.max(textW(a[0], font), textW(a[1], font)) - Math.max(textW(b[0], font), textW(b[1], font)))[0];
}

export function wholeWords(text: string, font: string, max: number) {
  if (textW(text, font) <= max) return text;
  const words = text.split(' ');
  for (let n = words.length - 1; n > 0; n--) {
    const head = `${words.slice(0, n).join(' ')}…`;
    if (textW(head, font) <= max) return head;
  }
  return '';
}

export const squeeze = (text: string, font: string, max: number, extra = 0) =>
  (textW(text, font) + extra > max ? { textLength: max, lengthAdjust: 'spacingAndGlyphs' } : null);

export function cubic(p0: Point, p1: Point, p2: Point, p3: Point, steps = 32) {
  const at = (t: number) => {
    const u = 1 - t, k0 = u * u * u, k1 = 3 * u * u * t, k2 = 3 * u * t * t, k3 = t * t * t;
    return { x: k0 * p0.x + k1 * p1.x + k2 * p2.x + k3 * p3.x, y: k0 * p0.y + k1 * p1.y + k2 * p2.y + k3 * p3.y };
  };
  const r = (n: number) => Math.round(n * 10) / 10;
  return {
    at, d: `M ${r(p0.x)} ${r(p0.y)} C ${r(p1.x)} ${r(p1.y)} ${r(p2.x)} ${r(p2.y)} ${r(p3.x)} ${r(p3.y)}`,
    pts: Array.from({ length: steps + 1 }, (_, i) => at(i / steps)),
  };
}

export const overlaps = (a: Rect, b: Rect, air = 0) =>
  a.x - air < b.x + b.w && a.x + a.w + air > b.x && a.y - air < b.y + b.h && a.y + a.h + air > b.y;

export const press = (go: (() => void) | null) => (go ? {
  onclick: go,
  onkeydown: (e: KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      go();
    }
  },
} : {});

export const violFlag = (fx: number, fy: number, r = 7) => {
  const d = r * 0.4;
  return [s('circle', { class: 'flag', cx: fx, cy: fy, r }), s('path', { class: 'cross', d: `M ${fx - d} ${fy - d} l ${d * 2} ${d * 2} M ${fx + d} ${fy - d} l ${-d * 2} ${d * 2}` })];
};

export const deltaSpans = (was: string, now: string, close = false) => [
  s('tspan', { class: 'was' }, was), s('tspan', { class: 'to', dx: close ? 3 : null }, close ? '→' : ' → '), s('tspan', { dx: close ? 3 : null }, now),
];

const ring = (x: number, y: number, w: number, h: number, cls: string, out: number, rx: number) =>
  s('rect', { class: cls, x: x - out, y: y - out, width: w + out * 2, height: h + out * 2, rx });

export const cardChrome = (x: number, y: number, w: number, h: number, cur: boolean, terminal = false) => [
  cur ? ring(x, y, w, h, 'halo', 6.5, 12.5) : null,
  terminal ? ring(x, y, w, h, 'rest', cur ? 5.6 : 3.5, cur ? 11.6 : 9.5) : null,
  cur ? ring(x, y, w, h, 'now', 1.6, 7.6) : null,
  s('rect', { class: 'box', x, y, width: w, height: h, rx: 6 }),
];

export const stepPill = (cls: string, bad: boolean, at: number, full: string, rect: Rect, textEl: unknown) => s('g', {
  class: ['pill', cls, bad && 'bad'], role: 'button', tabindex: '-1', 'aria-label': `Step ${at}: ${full}`, onclick: () => setStep(at),
}, s('title', null, `Step ${at}: ${full}`), s('rect', { x: rect.x, y: rect.y, width: rect.w, height: rect.h, rx: 4 }), textEl);

export const svgRoot = (cls: string | (string | false)[], W: number, H: number, role: string, label: string, mkIds: string[], ...layers: unknown[]) => s('svg', {
  class: cls, viewBox: `0 0 ${W} ${H}`, width: W, height: H, role, 'aria-label': label,
}, s('defs', null, mkIds.map((id) => s('marker', {
  id, viewBox: '0 0 10 10', refX: String(HEAD_REF), refY: '5', markerUnits: 'userSpaceOnUse',
  markerWidth: String(HEAD), markerHeight: String(HEAD), orient: 'auto-start-reverse',
}, s('path', { d: 'M 0 1 L 9 5 L 0 9 z', class: `mk ${id}` })))), ...layers.map((layer) => (layer instanceof Element ? layer : s('g', null, layer))));

export const edgeMarker = (cls: string, bad: boolean, map = false) =>
  `url(#${cls === 'active' ? (bad ? 'mk-bad' : 'mk-active') : cls === 'walked' ? (map ? 'mp-walked' : 'mk-walked') : (map ? 'mp-ahead' : 'mk-idle')})`;

export function bindScrollFade(el: HTMLElement) {
  const edges = () => {
    el.classList.toggle('more-l', el.scrollLeft > 2);
    el.classList.toggle('more-r', el.scrollLeft + el.clientWidth < el.scrollWidth - 2);
  };
  el.onscroll = edges;
  edges();
}

export function world(): World {
  const key = `${S.specId}|${configSig(activeIR())}|${JSON.stringify(S.view.world)}`;
  return cache?.key === key ? cache : (cache = { key, graph: exploreGraph(activeIR(), {}, S.view.world, { maxNodes: MAX_NODES }), sim: createSimulator(activeIR(), {}, S.view.world) });
}

export const variety = (graph: Graph) =>
  (world().variety ??= activeIR().vars.map((v) => ({ v, n: new Set(graph.nodes.map((n) => n.state[v.name])).size })).sort((a, b) => b.n - a.n));

export function primaryVar(graph: Graph) {
  const w = world();
  if (w.label !== undefined) return w.label;
  const scored = variety(graph);
  return (w.label = (scored.find((x) => x.v.type === 'enum' && x.n >= 3) ?? scored[0])?.v ?? null);
}

export function sharedEnums() {
  const w = world();
  if (w.shared) return w.shared;
  const enums = activeIR().vars.filter((v) => v.type === 'enum');
  return (w.shared = new Set(enums.filter((v) => enums.some((o) => o !== v && (o.values ?? []).some((x) => (v.values ?? []).includes(x)))).map((v) => v.name)));
}

export function stateTitleOf(state: State, changed: string[] = []) {
  const primary = primaryVar(world().graph);
  if (!primary) return { text: '', var: null };
  if (primary.type !== 'enum') return { text: `${spaced(primary.name)}: ${shown(state[primary.name], primary.unit)}`, var: primary.name };
  const moved = activeIR().vars.filter((v) => v.type === 'enum' && changed.includes(v.name));
  const v = !moved.length || moved.some((m) => m.name === primary.name) ? primary : moved[0];
  const value = shown(state[v.name], v.unit);
  return { text: v.name !== primary.name || sharedEnums().has(v.name) ? `${capital(spaced(v.name))} ${value}` : value, var: v.name };
}

export function focusVars() {
  const inv = S.view.invId ? activeIR().invariants.find((v) => v.id === S.view.invId) : null;
  if (!inv) return [];
  const ids = varIds(inv.expr);
  return activeIR().vars.filter((v) => ids.has(v.name)).map((v) => v.name);
}
