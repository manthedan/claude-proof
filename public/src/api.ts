// Calls to the server-side proxy. The browser never sees or asks for an API
// key: the server reads ANTHROPIC_API_KEY from its own environment.

export async function getStatus(demoToken: string | null = null) {
  try {
    const url = demoToken ? `/api/status?demo=${encodeURIComponent(demoToken)}` : '/api/status';
    const res = await fetch(url, { headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(String(res.status));
    return { reachable: true, ...(await res.json()) };
  } catch {
    return { reachable: false, live: false, model: null };
  }
}

/** POST JSON. Always resolves: { ok, status, data, message }. */
export async function post(path: string, body: unknown, { signal }: {signal?: AbortSignal} = {}) {
  let res;
  try {
    res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
  } catch (e) {
    if (e && typeof e === 'object' && 'name' in e && e.name === 'AbortError') return { ok: false, status: 0, data: null, aborted: true, message: 'Canceled.' };
    return { ok: false, status: 0, data: null, message: 'This could not be sent. Live features are unavailable right now; everything else on this page keeps working.' };
  }
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (res.ok) return { ok: true, status: res.status, data };
  let message = data?.message || `Request failed (${res.status}).`;
  if (res.status === 429) {
    const wait = Number(res.headers.get('retry-after'));
    message = `Rate limit reached for live Claude calls${wait ? `: try again in ${wait}s` : ''}.`;
  }
  return { ok: false, status: res.status, data, message };
}

/**
 * The server's catalog: { specs, writable }. `writable` is true only when the
 * server explicitly says it stores specs (an opt-in, single-user setup); in
 * every other case specs the user writes stay in this browser.
 */
export async function getSpecs() {
  try {
    const res = await fetch('/api/specs', { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(5000) });
    if (res.ok) {
      const data = await res.json();
      if (data.ok && Array.isArray(data.specs)) return { specs: data.specs, writable: data.writable === true };
    }
    return { specs: [], writable: false };
  } catch {
    return { specs: [], writable: false };
  }
}
