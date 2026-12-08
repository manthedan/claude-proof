// Workspace shell helpers: the live status behind each sidebar dot and the `#spec=<id>` deep link (pure; no DOM, no state).
import type { IR, CheckResult } from '../shared/types.ts';
import { verify } from '../shared/solver.ts';
import { resolveEffectiveVerdict, type EffectiveVerdict } from './verdict.ts';

export type SpecStatus = { tone: 'bad' | 'warn' | 'ok' | 'none'; label: string };

const stored = new WeakMap<IR, CheckResult>();
/** The check result of a spec as stored, computed once per record. The open spec uses its live result instead. */
export function storedResult(ir: IR): CheckResult {
  let result = stored.get(ir);
  if (!result) stored.set(ir, (result = verify(ir)));
  return result;
}

/** Red = something is broken or the two checks disagree; amber = undecided or only partly checked; green = every guarantee holds. */
export function statusOf(result: CheckResult | null, verdict: EffectiveVerdict | null = resolveEffectiveVerdict(result?.ok ? result : null, null)): SpecStatus {
  if (!result?.ok || !verdict) return { tone: result ? 'bad' : 'none', label: result ? 'Needs attention' : 'Not checked yet' };
  const { broken, error } = result.counts;
  if (verdict === 'disagreement') return { tone: 'bad', label: 'Checks disagree' };
  if (verdict === 'broken' || verdict === 'error') return { tone: 'bad', label: `${Math.max(1, broken + error)} broken` };
  if (verdict === 'ambiguous') return { tone: 'warn', label: 'Open question' };
  if (verdict === 'proven') return { tone: 'ok', label: 'All hold' };
  return { tone: 'warn', label: 'Partly checked' };
}

export const hashForSpec = (id: string | null) => (id ? `#spec=${encodeURIComponent(id)}` : '');
export function specFromHash(hash: string): string | null {
  const m = /^#spec=([^&]+)$/.exec(hash);
  if (!m) return null;
  try { return decodeURIComponent(m[1]); } catch { return null; }
}

const ACRONYMS = new Set(['iam', 'api', 'sla', 'kyc', 'hr', 'it']);
/** Short sidebar name for a bundled check: its domain as a word or two ("Payments", "IAM"); the full title when there is none. */
export function shortName(domain: string | undefined, title: string) {
  const words = (domain ?? '').trim().split(/[\s_-]+/).filter(Boolean);
  if (!words.length || words.length > 2) return title;
  return words.map((w) => (ACRONYMS.has(w.toLowerCase()) ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1))).join(' ');
}
/** One-line hook under a short name: the tagline, else the full title, else the first sentence of the summary. */
export function hookOf(ir: Pick<IR, 'tagline' | 'summary' | 'title'>, short: string) {
  return ir.tagline || (short !== ir.title ? ir.title : /^.*?[.!?](?=\s|$)/.exec(ir.summary ?? '')?.[0] ?? '');
}

type Listed = { id: string; title: string; domain?: string; ir: IR };
/** Every check in sidebar order: the user's own first, then the catalog (bundled checks and ones saved on the server). */
export const listSpecs = (custom: Listed[], catalog: Listed[]) => [
  ...custom.map((c) => ({ id: c.id, title: c.title, short: c.title, tagline: 'Your rules', ir: c.ir, origin: 'custom' })),
  ...catalog.map((p) => {
    const preset = !p.id.startsWith('custom_'), short = preset ? shortName(p.domain, p.title) : p.title;
    return { id: p.id, title: p.title, short, tagline: hookOf(p.ir, short), ir: p.ir, origin: preset ? 'preset' : 'saved' };
  }),
];
