// Server proxy client. The server reads ANTHROPIC_API_KEY from its own environment.
const JSON_ACCEPT = { headers: { accept: 'application/json' } };

export async function getStatus(demoToken: string | null = null) {
  try {
    const res = await fetch(demoToken ? `/api/status?demo=${encodeURIComponent(demoToken)}` : '/api/status', JSON_ACCEPT);
    if (!res.ok) throw new Error(String(res.status));
    return { reachable: true, ...(await res.json()) };
  } catch {
    return { reachable: false, live: false, model: null };
  }
}

export async function post(path: string, body: unknown, { signal }: { signal?: AbortSignal } = {}) {
  let res: Response;
  try {
    res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal });
  } catch (e) {
    return e && typeof e === 'object' && 'name' in e && e.name === 'AbortError'
      ? { ok: false, status: 0, data: null, aborted: true, message: 'Canceled.' }
      : { ok: false, status: 0, data: null, message: 'This could not be sent. Live features are unavailable right now; everything else on this page keeps working.' };
  }
  const data = await res.json().catch(() => null);
  if (res.ok) return { ok: true, status: res.status, data };
  const wait = res.status === 429 ? Number(res.headers.get('retry-after')) : 0;
  const message = res.status === 429 ? `Rate limit reached for live Claude calls${wait ? `: try again in ${wait}s` : ''}.` : data?.message || `Request failed (${res.status}).`;
  return { ok: false, status: res.status, data, message };
}

export async function getSpecs() {
  try {
    const res = await fetch('/api/specs', { ...JSON_ACCEPT, signal: AbortSignal.timeout(5000) });
    const data = res.ok ? await res.json() : null;
    if (data?.ok && Array.isArray(data.specs)) return { specs: data.specs, writable: data.writable === true };
  } catch {
    return { specs: [], writable: false };
  }
  return { specs: [], writable: false };
}
