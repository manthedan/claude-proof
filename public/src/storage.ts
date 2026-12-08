// Browser localStorage persistence and catalog merging for custom/saved specs.
import type { IR, Provenance, Diagnostic } from '../shared/types.ts';
import { normalizeIR, validateIR } from '../shared/ir.ts';

export const STORE_KEY = 'claude-proof.custom.v1';
export const SESSION_ONLY = 'This browser could not save your specs (storage is full or blocked). They stay open in this tab only and will be gone after a reload.';

export type RepairLogItem = { kind: string; pass: number; clean?: boolean; diagnostics?: Diagnostic[]; blocking?: number; reason?: string; candidates?: number; converted?: number; unresolved?: number };
export type Compilation = { via?: string; model?: string; passes?: number; ms?: number; acceptedPass?: number; omitted?: string[]; abstained?: string[]; diagnostics?: Diagnostic[]; repairLog?: RepairLogItem[] };
export type WorkspaceRecord = { id: string; title: string; domain?: string; ir: IR; provenance?: Provenance | null; sourceText?: string; meta?: Compilation | null };

export function uniqueId(baseId: string, taken: Set<string>, maxLen = 48) {
  const base = String(baseId || 'custom_spec').slice(0, maxLen);
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base.slice(0, Math.max(1, maxLen - `_${n}`.length))}_${n}`;
  return id;
}

export const tryValidIR = (entry: unknown, normalize = false): IR | null => {
  try {
    if (!entry || typeof entry !== 'object') return null;
    const raw = (entry as { ir?: unknown }).ir;
    const ir = normalize ? normalizeIR(raw) : raw;
    return validateIR(ir).ok ? (ir as IR) : null;
  } catch {
    return null;
  }
};

export function saveCustomRecords(custom: WorkspaceRecord[]): boolean {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(custom));
    return true;
  } catch {
    return false;
  }
}

export function loadCustomRecords(catalog: WorkspaceRecord[]): { records: WorkspaceRecord[]; skipped: number } {
  let raw: unknown;
  try {
    raw = JSON.parse(localStorage.getItem(STORE_KEY) ?? 'null');
  } catch {
    return { records: [], skipped: 0 };
  }
  if (!Array.isArray(raw)) return { records: [], skipped: 0 };
  const records: WorkspaceRecord[] = [];
  let skipped = 0;
  for (const item of raw) {
    const ir = tryValidIR(item, true);
    if (!ir) {
      skipped++;
      continue;
    }
    const meta = item.meta && typeof item.meta === 'object' ? (item.meta as Compilation) : null;
    const provenance = item.provenance && typeof item.provenance === 'object' ? (item.provenance as Provenance)
      : meta?.via === 'claude' ? { kind: 'live_generated' as const, model: meta.model, prompt: String(item.sourceText ?? ''), passes: meta.passes } : null;
    if (!catalog.some((p) => p.id === ir.id) && !records.some((c) => c.id === ir.id)) {
      records.push({ id: ir.id, title: ir.title, ir, sourceText: String(item.sourceText ?? ''), meta, provenance });
    }
  }
  return { records, skipped };
}

export function mergeCatalog(builtIn: WorkspaceRecord[], records: unknown) {
  const byId = new Map(builtIn.map((r) => [r.id, r])), order: string[] = [];
  for (const r of Array.isArray(records) ? records : []) {
    try {
      if (!r || typeof r.id !== 'string' || !tryValidIR(r)) continue;
      if (!order.includes(r.id)) order.push(r.id);
      byId.set(r.id, r);
    } catch {
      continue;
    }
  }
  return [...order, ...builtIn.map((r) => r.id).filter((id) => !order.includes(id))].map((id) => byId.get(id)!);
}
