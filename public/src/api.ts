// Server proxy client. The server reads ANTHROPIC_API_KEY from its own environment.
let hostZ3: ((body: unknown, signal?: AbortSignal) => Promise<ApiResult>) | undefined;
let hostAvailable = false;
export function setHostAvailability(value: boolean) { hostAvailable = value; }
export function useHostTransport(verify: NonNullable<typeof hostZ3>) { hostZ3 = verify; }
const JSON_ACCEPT = { headers: { accept: 'application/json' } };

export type ApiResult =
  | { ok: true; status: number; data: any; aborted?: false; message?: undefined; streamed?: boolean }
  | { ok: false; status: number; data: any; aborted?: boolean; message: string; streamed?: boolean };

export async function getStatus(demoToken: string | null = null) {
  if (hostZ3) return { reachable: true, live: false, z3Available: hostAvailable, model: null };
  try {
    const res = await fetch(demoToken ? `/api/status?demo=${encodeURIComponent(demoToken)}` : '/api/status', JSON_ACCEPT);
    if (!res.ok) throw new Error(String(res.status));
    return { reachable: true, z3Available: false, ...(await res.json()) };
  } catch {
    return { reachable: false, live: false, z3Available: false, model: null };
  }
}

function errorResult(res: Response, data: { message?: string } | null): ApiResult {
  const wait = res.status === 429 ? Number(res.headers.get('retry-after')) : 0;
  const message = res.status === 429
    ? `Rate limit reached${wait ? `: try again in ${wait}s` : ''}.`
    : data?.message || `Request failed (${res.status}).`;
  return { ok: false, status: res.status, data, message };
}

function fetchError(e: unknown): ApiResult {
  return e && typeof e === 'object' && 'name' in e && e.name === 'AbortError'
    ? { ok: false, status: 0, data: null, aborted: true, message: 'Canceled.' }
    : { ok: false, status: 0, data: null, message: 'This could not be sent. Live features are unavailable right now; everything else on this page keeps working.' };
}

export async function post(path: string, body: unknown, { signal }: { signal?: AbortSignal } = {}): Promise<ApiResult> {
  if (hostZ3) return path === '/api/verify-z3' ? hostZ3(body, signal) : { ok: false, status: 0, data: null, message: 'Use the Claude conversation for this action.' };
  let res: Response;
  try {
    res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
  } catch (e) {
    return fetchError(e);
  }
  const data = await res.json().catch(() => null);
  return res.ok ? { ok: true, status: res.status, data } : errorResult(res, data);
}

/** One in-flight request per slot: a newer request (or `abort()`) cancels and outdates the older one. */
export function reqSlot(emit: (scope?: string) => void, extra?: () => void) {
  let id = 0, ctrl: AbortController | null = null;
  return {
    get id() { return id; },
    set id(v: number) { id = v; },
    attach(c: AbortController) { ctrl = c; },
    release(c: AbortController) { if (ctrl === c) ctrl = null; },
    abort() {
      id++;
      extra?.();
      ctrl?.abort();
      ctrl = null;
    },
    async post(url: string, body: unknown, scope = 'all') {
      const c = (ctrl = new AbortController());
      emit(scope);
      const res = await post(url, body, { signal: c.signal });
      if (ctrl === c) ctrl = null;
      return { res, controller: c };
    },
  };
}

export async function postStream(
  path: string,
  body: unknown,
  { signal, onEvent }: { signal?: AbortSignal; onEvent?: (event: string, data: Record<string, unknown>) => void } = {},
): Promise<ApiResult> {
  if (hostZ3) return post(path, body, { signal });
  let res: Response;
  try {
    res = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify(body),
      signal,
    });
  } catch (e) {
    return fetchError(e);
  }
  const contentType = String(res.headers?.get?.('content-type') ?? '').toLowerCase();
  if (!res.ok || !contentType.includes('text/event-stream') || !res.body) {
    const data = await res.json().catch(() => null);
    return res.ok ? { ok: true, status: res.status, data, streamed: false } : { ...errorResult(res, data), streamed: false };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const seen: { irReady: Record<string, unknown> | null; done: Record<string, unknown> | null; error: Record<string, unknown> | null } = {
    irReady: null, done: null, error: null,
  };

  const dispatchFrame = (frame: string) => {
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const rawLine of frame.split('\n')) {
      if (!rawLine || rawLine.startsWith(':')) continue;
      const colon = rawLine.indexOf(':');
      const field = colon >= 0 ? rawLine.slice(0, colon) : rawLine;
      const val = colon >= 0 ? rawLine.slice(colon + 1).replace(/^ /, '') : '';
      if (field === 'event') eventName = val;
      else if (field === 'data') dataLines.push(val);
    }
    if (!dataLines.length) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
    } catch {
      return;
    }
    if (eventName === 'ir_ready') seen.irReady = parsed;
    else if (eventName === 'done') seen.done = parsed;
    else if (eventName === 'error') seen.error = parsed;
    onEvent?.(eventName, parsed);
  };

  let pendingCR = false;
  const appendChunk = (chunk: string, final = false) => {
    let text = pendingCR ? `\r${chunk}` : chunk;
    pendingCR = false;
    if (!final && text.endsWith('\r')) {
      pendingCR = true;
      text = text.slice(0, -1);
    }
    buf += text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    let sep = buf.indexOf('\n\n');
    while (sep >= 0) {
      const frame = buf.slice(0, sep);
      buf = buf.slice(sep + 2);
      dispatchFrame(frame);
      sep = buf.indexOf('\n\n');
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      appendChunk(decoder.decode(value, { stream: true }));
    }
    appendChunk(decoder.decode(), true);
    if (buf.trim()) dispatchFrame(buf);
  } catch (e) {
    return fetchError(e);
  }

  if (seen.error) {
    return { ok: false, status: 502, data: seen.error, message: String(seen.error.message || 'Request failed.'), streamed: true };
  }
  if (seen.done) {
    return seen.done.ok === true
      ? { ok: true, status: 200, data: seen.done, streamed: true }
      : { ok: false, status: 422, data: seen.done, message: String(seen.done.message || 'Formalization failed.'), streamed: true };
  }
  if (seen.irReady) {
    return { ok: true, status: 200, data: seen.irReady, streamed: true };
  }
  return { ok: false, status: 502, data: null, message: 'The stream ended before finishing.', streamed: true };
}

export async function getSpecs() {
  if (hostZ3) return { specs: [], writable: false };
  try {
    const res = await fetch('/api/specs', { ...JSON_ACCEPT, signal: AbortSignal.timeout(5000) });
    const data = res.ok ? await res.json() : null;
    if (data?.ok && Array.isArray(data.specs)) return { specs: data.specs, writable: data.writable === true };
  } catch {
    return { specs: [], writable: false };
  }
  return { specs: [], writable: false };
}
