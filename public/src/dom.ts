// Tiny DOM builders. Everything goes through createElement / textContent, so
// no string from a spec, a model reply or the network is ever parsed as HTML.
const SVG_NS = 'http://www.w3.org/2000/svg';

type Props<E extends Element> = Record<string, unknown> & {
  [K in keyof HTMLElementEventMap as `on${K}`]?: (event: HTMLElementEventMap[K] & { currentTarget: E }) => void;
};

function build<E extends HTMLElement | SVGElement>(el: E, props: Props<E> | null, kids: unknown[]) {
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.setAttribute('class', Array.isArray(v) ? v.filter(Boolean).join(' ') : String(v));
    else if (k === 'text') el.textContent = String(v);
    else if (k === 'data') for (const [dk, dv] of Object.entries(Object(v))) el.dataset[dk] = String(dv);
    else if (k === 'style') for (const [sk, sv] of Object.entries(Object(v))) el.style.setProperty(sk, String(sv));
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v as EventListener);
    else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'hidden' || k === 'open') {
      if (el.namespaceURI === SVG_NS) el.setAttribute(k, String(v)); else Reflect.set(el, k, v);
    } else el.setAttribute(k, v === true ? '' : String(v));
  }
  append(el, kids);
  return el;
}

function append(el: Element, kids: unknown[]) {
  for (const kid of kids) {
    if (kid === null || kid === undefined || kid === false) continue;
    if (Array.isArray(kid)) append(el, kid);
    else el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
}

/** h('div', { class: 'x', onclick }, child, 'text', [more]) */
export const h = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Props<HTMLElementTagNameMap[K]> | null = null, ...kids: unknown[]) => build(document.createElement(tag), props, kids);
/** Same, in the SVG namespace. */
export const s = <K extends keyof SVGElementTagNameMap>(tag: K, props: Props<SVGElementTagNameMap[K]> | null = null, ...kids: unknown[]) => build(document.createElementNS(SVG_NS, tag), props, kids);

export function fill<E extends Element>(el: E, ...kids: unknown[]) {
  el.replaceChildren();
  append(el, kids);
  return el;
}

export const $ = (id: string) => document.getElementById(id);
export function requiredElement(id: string) {
  const el = $(id);
  if (!el) throw new Error(`Missing workspace element #${id}`);
  return el;
}
export const num = (n: number) => Number(n).toLocaleString('en-US');
export const plural = (n: number, one: string, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;
export const ms = (v: number) => (v < 10 ? `${v.toFixed(1)} ms` : v < 1000 ? `${Math.round(v)} ms` : `${(v / 1000).toFixed(1)} s`);

/**
 * Marks `target` with .more-b while `el` has content scrolled out of sight below, so the
 * stylesheet can fade that edge: a cut-off line then reads as "there is more", not as the end.
 */
export function scrollCue(el: HTMLElement, target = el) {
  let queued = false;
  // Only hidden content counts: the pane's own bottom padding scrolling into view is not "more".
  const update = () => {
    queued = false;
    const pad = parseFloat(getComputedStyle(el).paddingBottom) || 0;
    target.classList.toggle('more-b', el.scrollTop + el.clientHeight < el.scrollHeight - pad - 2);
  };
  const queue = () => { if (!queued) { queued = true; requestAnimationFrame(update); } };
  el.addEventListener('scroll', queue, { passive: true });
  new ResizeObserver(queue).observe(el);
  new MutationObserver(queue).observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ['open'] });
  queue();
  return el;
}

let toastTimer: ReturnType<typeof setTimeout> | undefined;
export function toast(message: string, duration = 2600) {
  const el = $('toast')!;
  el.textContent = message;
  el.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('on'), duration);
}

/** Minimal Markdown -> DOM for model replies: headings, lists, bold, inline code, paragraphs. */
export function prose(text: string) {
  const root = h('div', { class: 'prose' });
  const inline = (line: string) => {
    const out = [];
    const re = /(\*\*([^*]+)\*\*|`([^`]+)`)/g;
    let last = 0;
    for (const m of line.matchAll(re)) {
      if (m.index > last) out.push(line.slice(last, m.index));
      out.push(m[2] !== undefined ? h('strong', { text: m[2] }) : h('code', { text: m[3] }));
      last = m.index + m[0].length;
    }
    if (last < line.length) out.push(line.slice(last));
    return out;
  };
  let list: HTMLUListElement | HTMLOListElement | null = null;
  let para: string[] = [];
  let fence: string[] | null = null;
  const flush = () => { if (para.length) { root.append(h('p', null, inline(para.join(' ')))); para = []; } };
  for (const raw of String(text ?? '').split('\n')) {
    if (raw.trim().startsWith('```')) {
      flush(); list = null;
      if (fence) { root.append(h('pre', { text: fence.join('\n') })); fence = null; } else fence = [];
      continue;
    }
    if (fence) { fence.push(raw); continue; }
    const line = raw.trim();
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    const bullet = line.match(/^(?:[-*•]|\d+[.)])\s+(.*)$/);
    if (!line) { flush(); list = null; } else if (heading) {
      flush(); list = null;
      root.append(h('h4', null, inline(heading[2])));
    } else if (bullet) {
      flush();
      const ordered = /^\d/.test(line);
      if (!list || list.tagName !== (ordered ? 'OL' : 'UL')) { list = h(ordered ? 'ol' : 'ul'); root.append(list); }
      list.append(h('li', null, inline(bullet[1])));
    } else { list = null; para.push(line); }
  }
  if (fence) root.append(h('pre', { text: fence.join('\n') }));
  flush();
  return root;
}
