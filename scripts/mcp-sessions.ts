import { randomBytes, randomUUID } from 'node:crypto';
import type { IR, Provenance } from '../shared/types.ts';
import { quotaKey } from '../server/lib/ratelimit.ts';

export type Source = { ir: IR; base: IR; provenance?: Provenance };
const stdio = new Map<string, Source>();
type Bucket = { handles: Map<string, Source>; touched: number };
const sessions = new Map<string, Bucket & { owner: string }>();
const ipBuckets = new Map<string, Bucket>();
const MAX_SESSIONS = 256;
const MAX_SESSIONS_PER_CLIENT = 16;
const MAX_IP_BUCKETS = 128;
const IDLE_MS = 30 * 60_000;

function bucket(namespace: string, create: boolean) {
  if (namespace === 'stdio') return stdio;
  const now = Date.now();
  if (namespace.startsWith('ip:')) {
    const key = quotaKey(namespace.slice(3));
    let entry = ipBuckets.get(key);
    ipBuckets.delete(key);
    if (!entry || now - entry.touched >= IDLE_MS) {
      if (!create) return;
      entry = { handles: new Map(), touched: now };
      if (ipBuckets.size >= MAX_IP_BUCKETS) ipBuckets.delete(ipBuckets.keys().next().value!);
    }
    entry.touched = now;
    ipBuckets.set(key, entry);
    return entry.handles;
  }
  const session = sessions.get(namespace);
  if (session && now - session.touched < IDLE_MS) {
    session.touched = now;
    return session.handles;
  }
  sessions.delete(namespace);
  return undefined;
}

export function issueSession(ip: string) {
  const owner = quotaKey(ip), now = Date.now();
  let owned = 0;
  for (const [key, entry] of sessions) {
    if (now - entry.touched >= IDLE_MS) sessions.delete(key);
    else if (entry.owner === owner) owned++;
  }
  if (owned >= MAX_SESSIONS_PER_CLIENT || sessions.size >= MAX_SESSIONS) throw new Error('MCP session capacity reached. Try again later.');
  const id = randomUUID();
  sessions.set('session:' + id, { owner, handles: new Map(), touched: now });
  return id;
}
export const hasSession = (id: string) => Boolean(bucket('session:' + id, false));
export const closeSession = (id: string) => sessions.delete('session:' + id);

export function remember(source: Source, namespace = 'stdio') {
  try {
    const entries = bucket(namespace, true);
    if (!entries) throw new Error('MCP session expired.');
    const id = 'spec_' + randomBytes(16).toString('base64url');
    entries.set(id, { base: source.base, ir: source.ir, provenance: source.provenance });
    if (entries.size > 64) entries.delete(entries.keys().next().value!);
    return id;
  } catch (error) {
    if (!namespace.startsWith('ip:')) throw error;
    return undefined;
  }
}

export function recall(id: string, namespace = 'stdio') {
  const entries = bucket(namespace, false), source = entries?.get(id);
  if (source && entries) {
    entries.delete(id);
    entries.set(id, source);
  }
  return source;
}
