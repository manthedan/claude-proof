import type { ApiResult } from './api.ts';
import { hostConnection } from './machines.ts';
import type { IR, Provenance } from '../shared/types.ts';

export const embedded = typeof window !== 'undefined' && (window.parent !== window || document.documentElement.dataset.mcpApp === '1');
let connection = hostConnection.initial();
let sequence = 0;
const pending = new Map<number, (result: any, error?: string) => void>();
let target = '*';
let displayMode = 'inline';
let availableModes: string[] | null = null;
const modeListeners = new Set<() => void>();
const send = (msg: object) => window.parent.postMessage({ jsonrpc: '2.0', ...msg }, target);

function applyHostContext(ctx: any) {
  if (!ctx || typeof ctx !== 'object') return;
  let changed = false;
  if (typeof ctx.displayMode === 'string' && ctx.displayMode !== displayMode) {
    displayMode = ctx.displayMode;
    document.documentElement.dataset.displayMode = displayMode;
    changed = true;
  }
  if (Array.isArray(ctx.availableDisplayModes)) {
    availableModes = ctx.availableDisplayModes.filter((m: unknown): m is string => typeof m === 'string');
    changed = true;
  }
  if (changed) for (const fn of modeListeners) fn();
}

export const canExpand = () => embedded && connection.status === 'ready' && displayMode === 'inline' && (!availableModes || availableModes.includes('fullscreen'));
export const onDisplayModeChange = (fn: () => void) => {
  modeListeners.add(fn);
  return () => { modeListeners.delete(fn); };
};

function request(method: string, params: object) {
  const id = ++sequence;
  return new Promise<any>((resolve, reject) => {
    const timeout = setTimeout(() => { pending.delete(id); reject(new Error('The host did not respond.')); }, 60000);
    pending.set(id, (result, error) => {
      clearTimeout(timeout);
      pending.delete(id);
      if (error) reject(new Error(error));
      else resolve(result);
    });
    send({ id, method, params });
  });
}

export async function requestExpand() {
  if (!canExpand()) return displayMode;
  try {
    const res = await request('ui/request-display-mode', { mode: 'fullscreen' });
    if (typeof res?.mode === 'string') applyHostContext({ displayMode: res.mode });
  } catch { return displayMode; }
  return displayMode;
}

export async function hostZ3(args: unknown, signal?: AbortSignal): Promise<ApiResult> {
  try {
    if (connection.status !== 'ready') throw new Error('The workbench is disconnected.');
    const response = await request('tools/call', { name: 'verify_ir', arguments: { ...args as object, useZ3: true } });
    if (signal?.aborted) throw new Error('Canceled.');
    let textData: any = null;
    try { textData = typeof response?.content?.[0]?.text === 'string' ? JSON.parse(response.content[0].text) : null; } catch { textData = null; }
    const data = response?.structuredContent?.z3 ?? textData?.z3;
    if (!data?.ok) throw new Error(data?.message || response?.structuredContent?.message || textData?.message || textData?.error || response?.content?.[0]?.text || 'Host Z3 check failed.');
    return { ok: true, status: 200, data };
  } catch (e) {
    return { ok: false, status: 0, aborted: signal?.aborted, message: String(e), data: null };
  }
}

export async function connectWorkbench(load: (ir: string, host?: { baseline?: IR; provenance?: Provenance }) => void, subscribe: (fn: () => void) => () => void,
  current: () => { ir: IR | null; verdict: string | null; id: string | null }, digest: () => string | null, availability: (value: boolean) => void) {
  document.documentElement.dataset.mcpApp = '1';
  const lifetime = new AbortController();
  let lastInput = '';
  window.addEventListener('message', ({ source, data, origin }) => {
    if (source !== window.parent || data?.jsonrpc !== '2.0' || (target !== '*' && target !== origin)) return;
    if (data.method === 'ui/resource-teardown' && data.id != null) {
      connection = hostConnection.transition(connection, { type: 'CLOSE' });
      lifetime.abort();
      for (const settle of pending.values()) settle(null, 'The workbench is disconnected.');
      send({ id: data.id, result: {} });
      return;
    }
    if (data.method === 'ui/notifications/host-context-changed') {
      applyHostContext(data.params);
      return;
    }
    if (!data.method) {
      if (pending.has(data.id) && origin && origin !== 'null') target = origin;
      pending.get(data.id)?.(data.result, data.error?.message);
    } else if (connection.status === 'ready' && ['ui/notifications/tool-input', 'ui/notifications/tool-result'].includes(data.method)) {
      const p = data.params;
      const details = p?.structuredContent ?? p?.result?.structuredContent;
      if (typeof details?.z3Available === 'boolean') availability(details.z3Available);
      const ir = p?.structuredContent?.ir ?? p?.arguments?.ir ?? p?.result?.structuredContent?.ir ?? p?.result?.ir ?? p?.result;
      if (Array.isArray(ir?.vars) && Array.isArray(ir.actions)) {
        const json = JSON.stringify(ir);
        const signature = JSON.stringify([json, details?.base, details?.provenance]);
        if (signature !== lastInput) {
          load(json, { baseline: details?.base, provenance: details?.provenance });
          lastInput = signature;
          if (canExpand()) void requestExpand();
        }
      }
    }
  }, { signal: lifetime.signal });
  try {
    const init = await request('ui/initialize', {
      protocolVersion: '2026-01-26',
      appInfo: { name: 'claude-proof', version: '0.1.0' },
      appCapabilities: { availableDisplayModes: ['inline', 'fullscreen'] },
    });
    connection = hostConnection.transition(connection, { type: 'ACCEPT' });
    applyHostContext(init?.hostContext ?? { displayMode: 'inline' });
  } catch (error) {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    connection = hostConnection.transition(connection, { type: 'FAIL' });
    throw error;
  }
  send({ method: 'ui/notifications/initialized' });
  if (canExpand()) void requestExpand();
  let frame = 0;
  const observer = new ResizeObserver(() => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => send({ method: 'ui/notifications/size-changed', params: { width: window.innerWidth, height: Math.min(1400, document.body.scrollHeight) } }));
  });
  observer.observe(document.body);
  let previous = '';
  let timer: ReturnType<typeof setTimeout>;
  const unsubscribe = subscribe(() => {
    const { ir, id, verdict } = current();
    if (!ir) { clearTimeout(timer); previous = ''; return; }
    const decisions = [...ir.assumptions.map(a => a.question + ' ' + (a.defaultState === 'yes' ? a.yesLabel : a.defaultState === 'no' ? a.noLabel : 'Open')),
      ...ir.params.map(p => p.label + ' = ' + p.value)];
    const summary = [ir.title, ...decisions, 'Verdict: ' + verdict].map(part => part.replace(/\.+$/, '')).join('. ');
    const signature = JSON.stringify([id, ir, verdict]);
    if (signature === previous) return;
    previous = signature;
    clearTimeout(timer);
    timer = setTimeout(() => {
      const structuredContent = {
        assumptions: Object.fromEntries(ir.assumptions.map(a => [a.id, a.defaultState])),
        params: Object.fromEntries(ir.params.map(p => [p.id, p.value])),
        contractDigest: digest(),
      };
      void request('ui/update-model-context', { content: [{ type: 'text', text: summary }], structuredContent })
        .catch(error => console.warn('Host context update failed', error));
    }, 150);
  });
  lifetime.signal.addEventListener('abort', () => {
    clearTimeout(timer);
    if (frame) cancelAnimationFrame(frame);
    observer.disconnect();
    unsubscribe();
  }, { once: true });
}
