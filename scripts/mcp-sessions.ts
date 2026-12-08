import { randomBytes, randomUUID } from 'node:crypto';
import type { IR, Provenance } from '../shared/types.ts';

export type Source = { ir: IR; base: IR; provenance?: Provenance };
const stdio = new Map<string, Source>();
const sessions = new Map<string, { handles: Map<string, Source>; touched: number }>();
const MAX_SESSIONS = 256;
const IDLE_MS = 30 * 60_000;

function bucket(namespace: string, create: boolean) {
  if (namespace === 'stdio') return stdio;
  const now = Date.now(), session = sessions.get(namespace);
  if (session && now - session.touched < IDLE_MS) {
    session.touched = now;
    return session.handles;
  }
  sessions.delete(namespace);
  if (!create) return;
  if (sessions.size >= MAX_SESSIONS) {
    for (const [key, entry] of sessions) if (now - entry.touched >= IDLE_MS) sessions.delete(key);
    if (sessions.size >= MAX_SESSIONS) throw new Error('MCP session capacity reached. Try again later.');
  }
  const handles = new Map<string, Source>();
  sessions.set(namespace, { handles, touched: now });
  return handles;
}

export function issueSession() {
  const id = randomUUID();
  bucket('session:' + id, true);
  return id;
}
export const hasSession = (id: string) => Boolean(bucket('session:' + id, false));
export const closeSession = (id: string) => sessions.delete('session:' + id);

export function remember(source: Source, namespace = 'stdio') {
  const entries = bucket(namespace, !namespace.startsWith('session:'));
  if (!entries) throw new Error('MCP session expired.');
  const id = 'spec_' + randomBytes(16).toString('base64url');
  entries.set(id, { base: source.base, ir: source.ir, provenance: source.provenance });
  if (entries.size > 64) entries.delete(entries.keys().next().value!);
  return id;
}

export function recall(id: string, namespace = 'stdio') {
  const entries = bucket(namespace, false), source = entries?.get(id);
  if (source && entries) {
    entries.delete(id);
    entries.set(id, source);
  }
  return source;
}
