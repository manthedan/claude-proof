// Workspace shell helpers: the live status behind each sidebar dot and the `#spec=<id>` deep link (pure; no DOM, no state).
import type { IR, CheckResult } from '../shared/types.ts';
import { verify } from '../shared/solver.ts';
import { PRESETS, PRESET_GROUPS } from '../shared/presets/index.ts';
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

const ACRONYMS = new Set(['iam', 'api', 'sla', 'kyc', 'hr', 'it', 'aws', 'epa']);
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

/** Consequence-first hooks for bundled checks whose record carries no tagline: the question each one answers. */
const HOOKS: Record<string, string> = {
  'medicaid-ex-parte': 'Can an eligible child lose coverage over an unreturned form?',
  'fda-ibrance': 'Can a drug interaction re-escalate past a toxicity ceiling?',
  payments: 'How does an $80 card payment turn into $160 back?',
};

type Listed = { id: string; title: string; domain?: string; ir: IR };
const EXAMPLES = new Set(PRESETS.map((p) => p.id)), SECONDARY = new Set(PRESET_GROUPS.secondary);
/** Is this a check to list? Secondary examples stay out of the sidebar (still served, still deep-linkable) unless one is the open check. */
export const isListed = (id: string, openId: string | null = null) => !SECONDARY.has(id) || id === openId;
/**
 * Every check in sidebar order: the user's own first, then the catalog (bundled checks and ones saved on the server).
 * A bundled check is a built-in `example` or, when it comes from a real published rule text, `real`.
 */
export const listSpecs = (custom: Listed[], catalog: Listed[], openId: string | null = null) => [
  ...custom.map((c) => ({ id: c.id, title: c.title, short: c.title, tagline: 'Your rules', ir: c.ir, origin: 'custom', group: null })),
  ...catalog.filter((p) => isListed(p.id, openId)).map((p) => {
    const preset = !p.id.startsWith('custom_'), short = preset ? shortName(p.domain, p.title) : p.title;
    return {
      id: p.id, title: p.title, short, tagline: p.ir.tagline || (preset && HOOKS[p.id]) || hookOf(p.ir, short), ir: p.ir, origin: preset ? 'preset' : 'saved',
      group: !preset ? null : EXAMPLES.has(p.id) ? 'example' : 'real',
    };
  }),
];
