// Safe DOM builders via createElement / textContent (strict CSP, zero HTML parsing).
import type { IR } from '../shared/types.ts';

const SVG_NS = 'http://www.w3.org/2000/svg';
const PROP_KEYS = new Set(['value', 'checked', 'disabled', 'hidden', 'open']);

export type Props<E extends Element> = Record<string, unknown> & {
  [K in keyof HTMLElementEventMap as `on${K}`]?: (event: HTMLElementEventMap[K] & { currentTarget: E }) => void;
};

function append(el: Element, kids: unknown[]) {
  for (const kid of kids) {
    if (kid === null || kid === undefined || kid === false) continue;
    if (Array.isArray(kid)) append(el, kid);
    else el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
}

function build<E extends HTMLElement | SVGElement>(el: E, props: Props<E> | null, kids: unknown[]) {
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.setAttribute('class', Array.isArray(v) ? v.filter(Boolean).join(' ') : String(v));
    else if (k === 'text') el.textContent = String(v);
    else if (k === 'data') for (const [dk, dv] of Object.entries(Object(v))) el.dataset[dk] = String(dv);
    else if (k === 'style') for (const [sk, sv] of Object.entries(Object(v))) el.style.setProperty(sk, String(sv));
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v as EventListener);
    else if (PROP_KEYS.has(k) && el.namespaceURI !== SVG_NS) Reflect.set(el, k, v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  append(el, kids);
  return el;
}

export const h = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Props<HTMLElementTagNameMap[K]> | null = null, ...kids: unknown[]) =>
  build(document.createElement(tag), props, kids);
export const s = <K extends keyof SVGElementTagNameMap>(tag: K, props: Props<SVGElementTagNameMap[K]> | null = null, ...kids: unknown[]) =>
  build(document.createElementNS(SVG_NS, tag), props, kids);
export const btn = (label: unknown, onclick: (e: MouseEvent & { currentTarget: HTMLButtonElement }) => void, props: Props<HTMLButtonElement> = {}) =>
  h('button', { type: 'button', onclick, ...props }, label);
export const lk = (label: unknown, onclick: (e: MouseEvent & { currentTarget: HTMLButtonElement }) => void, props: Props<HTMLButtonElement> = {}) =>
  btn(label, onclick, { class: 'lk', ...props });

export function fill<E extends Element>(el: E, ...kids: unknown[]) {
  el.replaceChildren();
  append(el, kids);
  return el;
}

export const $ = (id: string) => document.getElementById(id);
export const heldId = (el: Element) => (el.contains(document.activeElement) ? document.activeElement?.id ?? null : null);
export const focusId = (id: string | null | undefined) => { if (id) $(id)?.focus({ preventScroll: true }); };
export function mapPush<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const list = map.get(key) ?? [];
  if (!map.has(key)) map.set(key, list);
  list.push(value);
}
export function requiredElement(id: string) {
  const el = $(id);
  if (!el) throw new Error(`Missing workspace element #${id}`);
  return el;
}
export const joinList = (xs: string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}` : xs[0] ?? '');
export const plural = (n: number, one: string, many = `${one}s`) => `${Number(n).toLocaleString('en-US')} ${n === 1 ? one : many}`;

let toastTimer: ReturnType<typeof setTimeout> | undefined;
export function toast(message: string, duration = 2600) {
  const el = $('toast')!;
  el.textContent = message;
  el.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('on'), duration);
}

/** The one server variable a self-hoster must set, marked up so the on-screen voice check can tell it from leaked jargon. */
export const envKey = () => h('code', { class: 'env', text: 'ANTHROPIC_API_KEY' });

export const omittedFrom = (compiled: { omitted?: unknown } | null) =>
  (Array.isArray(compiled?.omitted) ? compiled.omitted.filter((t): t is string => typeof t === 'string') : []);

export const uncheckedList = (ir: IR, omitted: string[], id?: string) => h('ul', { class: 'unchecked', id: id ?? null },
  [
    ...ir.unsupportedClauses.map((u) => ({ text: u.text, why: u.reason, clause: id ? undefined : u.clauseId })),
    ...omitted.map((text) => ({ text, why: 'Left out of the checked model, so nothing is known about it.', clause: undefined })),
  ].map((row) => h('li', { data: row.clause ? { clause: row.clause } : undefined },
    h('span', { class: 'gut', 'aria-hidden': 'true' }, '—'),
    h('div', null, h('p', { class: 'txt', text: row.text }), h('p', { class: 'why', text: row.why })))));
