import { randomBytes, randomUUID } from 'node:crypto';

export type StoredEntry = { payload: Record<string, unknown> };
const localBucket = new Map<string, StoredEntry>();
const sessions = new Map<string, { handles: Map<string, StoredEntry>; touched: number }>();
export const MAX_SESSIONS = 256;
const IDLE_MS = 30 * 60_000;

function bucket(namespace: string, create: boolean) {
  if (namespace === 'local') return localBucket;
  const now = Date.now(), session = sessions.get(namespace);
  if (session && now - session.touched < IDLE_MS) {
    session.touched = now;
    return session.handles;
  }
  sessions.delete(namespace);
  if (!create) return;
  if (sessions.size >= MAX_SESSIONS) {
    for (const [key, entry] of sessions) if (now - entry.touched >= IDLE_MS) sessions.delete(key);
    if (sessions.size >= MAX_SESSIONS) throw new Error('Session capacity reached. Try again later.');
  }
  const handles = new Map<string, StoredEntry>();
  sessions.set(namespace, { handles, touched: now });
  return handles;
}

export function openSession(_clientKey?: string) {
  const id = randomUUID();
  bucket('session:' + id, true);
  return id;
}

export function openBatchSessions(clientKey: string, count: number): string[] {
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    ids.push(openSession(clientKey));
  }
  return ids;
}

export const hasSession = (id: string) => Boolean(bucket('session:' + id, false));
export const closeSession = (id: string) => sessions.delete('session:' + id);
export const activeSessionCount = () => sessions.size;
export const resetSessions = () => { sessions.clear(); localBucket.clear(); };

export function remember(entry: StoredEntry, namespace = 'local') {
  const entries = bucket(namespace, !namespace.startsWith('session:'));
  if (!entries) throw new Error('Session expired.');
  const id = 'item_' + randomBytes(16).toString('base64url');
  entries.set(id, entry);
  if (entries.size > 64) entries.delete(entries.keys().next().value!);
  return id;
}

export function recall(id: string, namespace = 'local') {
  const entries = bucket(namespace, false), entry = entries?.get(id);
  if (entry && entries) {
    entries.delete(id);
    entries.set(id, entry);
  }
  return entry;
}
