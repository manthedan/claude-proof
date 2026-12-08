import type { ApiResult } from './api.ts';
import { hostConnection } from './machines.ts';
import type { IR } from '../shared/types.ts';

export const embedded = typeof window !== 'undefined' && (window.parent !== window || document.documentElement.dataset.mcpApp === '1');
let connection = hostConnection.initial();
let sequence = 0;
const pending = new Map<number, (result: any, error?: string) => void>();
let target = '*';
const send = (msg: object) => window.parent.postMessage({ jsonrpc: '2.0', ...msg }, target);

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

export async function hostZ3(args: unknown, signal?: AbortSignal): Promise<ApiResult> {
  try {
    if (connection.status !== 'ready') throw new Error('The workbench is disconnected.');
    const response = await request('tools/call', { name: 'verify_ir', arguments: { ...args as object, useZ3: true } });
    if (signal?.aborted) throw new Error('Canceled.');
    const data = response?.structuredContent?.z3;
    if (!data?.ok) throw new Error(data?.message || 'Host Z3 check failed.');
    return { ok: true, status: 200, data };
  } catch (e) {
    return { ok: false, status: 0, aborted: signal?.aborted, message: String(e), data: null };
  }
}

export async function connectWorkbench(load: (ir: string) => void, subscribe: (fn: () => void) => unknown,
  current: () => { ir: IR | null; verdict: string | null; id: string | null }) {
  document.documentElement.dataset.mcpApp = '1';
  let lastInput = '';
  window.addEventListener('message', ({ source, data, origin }) => {
    if (source !== window.parent || data?.jsonrpc !== '2.0' || (target !== '*' && target !== origin)) return;
    if (!data.method) {
      if (pending.has(data.id) && origin && origin !== 'null') target = origin;
      pending.get(data.id)?.(data.result, data.error?.message);
    } else if (connection.status === 'ready' && ['ui/notifications/tool-input', 'ui/notifications/tool-result'].includes(data.method)) {
      const p = data.params;
      const ir = p?.structuredContent?.ir ?? p?.arguments?.ir ?? p?.result?.structuredContent?.ir ?? p?.result?.ir ?? p?.result;
      if (Array.isArray(ir?.vars) && Array.isArray(ir.actions)) {
        const json = JSON.stringify(ir);
        if (json !== lastInput) { load(json); lastInput = json; }
      }
    }
  });
  try {
    await request('ui/initialize', { protocolVersion: '2026-01-26', appInfo: { name: 'claude-proof', version: '0.1.0' }, appCapabilities: {} });
    connection = hostConnection.transition(connection, { type: 'ACCEPT' });
  } catch (error) {
    connection = hostConnection.transition(connection, { type: 'FAIL' });
    throw error;
  }
  send({ method: 'ui/notifications/initialized' });
  let frame = 0;
  new ResizeObserver(() => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => send({ method: 'ui/notifications/size-changed', params: { width: window.innerWidth, height: document.body.scrollHeight } }));
  }).observe(document.body);
  let previous = '', specId: string | null = null;
  let timer: ReturnType<typeof setTimeout>;
  subscribe(() => {
    const { ir, id, verdict } = current();
    if (!ir) return;
    const decisions = [...ir.assumptions.map(a => a.question + ' ' + (a.defaultState === 'yes' ? a.yesLabel : a.defaultState === 'no' ? a.noLabel : 'Open')),
      ...ir.params.map(p => p.label + ' = ' + p.value)];
    const summary = decisions.join('. ');
    if (id !== specId || previous !== summary) {
      clearTimeout(timer);
      if (id === specId) timer = setTimeout(() => {
        void request('ui/update-model-context', { content: [{ type: 'text', text: ir.title + '. ' + summary + '. Verdict: ' + (current().verdict ?? verdict) }] }).catch(error => console.warn('Host context update failed', error));
      }, 150);
      previous = summary;
      specId = id;
    }
  });
}
