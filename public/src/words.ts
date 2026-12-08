// Shared UI vocabulary, expression formatting, and natural-language label helpers.
import { clauseParts, formatValue, hasTrailingUnit } from '../shared/ir.ts';
import type { IR, ParamDef, Value } from '../shared/types.ts';

const VERDICT_WORD: Record<string, string> = {
  broken: 'broken', error: 'error', ambiguous: 'open question', incomplete: 'incomplete', bounded: 'bounded', proven: 'proven', disagreement: 'disagreement',
};
export const VERDICT_CLASS: Record<string, string> = {
  BROKEN: 'broken', ERROR: 'broken', AMBIGUOUS: 'ambiguous', INCOMPLETE: 'ambiguous', BOUNDED: 'bounded', PROVEN: 'proven', DISAGREEMENT: 'broken',
};
export const verdictWord = (status: string) => VERDICT_WORD[status] ?? String(status);
export const spaced = (text: string) => String(text ?? '').replace(/_+/g, ' ').trim();
export const shown = (value: Value, unit?: string) => spaced(formatValue(value, unit));
export const varIds = (expr: string) =>
  new Set((String(expr).replace(/'[^']*'|"[^"]*"/g, ' ').match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []).map((t) => t.replace(/^(prev|next)_/, '')));

export function previewContext(others: Record<string, boolean> | undefined | null, assumptions: { label: string; id: string }[] = [], { max = 2 } = {}) {
  const fixed = Object.entries(others ?? {});
  if (!fixed.length) return null;
  const name = (id: string) => String(assumptions.find((a) => a.id === id)?.label || id).replace(/[?:.\s]+$/, '');
  const say = ([id, v]: [string, boolean]) => `${name(id)} = ${v ? 'Yes' : 'No'}`;
  const one = fixed.length === 1;
  return {
    text: `with ${fixed.slice(0, max).map(say).join(', ')}${fixed.length > max ? ` +${fixed.length - max} more` : ''}`,
    title: `This preview holds the other open question${one ? '' : 's'} fixed: ${fixed.map(say).join(', ')}. `
      + `Clicking an answer locks only this question; ${one ? 'the other stays' : 'the others stay'} open.`,
  };
}

export const UNRESOLVED_WORD: Record<string, string> = {
  missing_judgement: 'not judged by the reviewer', unverified_quote: 'supporting quote is not in the spec',
  conversion_rejected: 'open question could not be added to the model', no_assumption_slot: 'open question left out (no room for another assumption)',
  audit_failed: 'audit call failed', not_reviewed: 'beyond the review limit', probe_inconclusive: 'probe could not finish',
};

type AuditItem = { reason: string; guard?: string | null; actionId?: string | null; invariantId?: string; detail?: string };
type AuditSummaryInput = {
  unresolved?: AuditItem[]; unverifiedQuotes?: Partial<AuditItem>[]; rejected?: AuditItem[];
  unresolvedCount?: number; candidates?: number; skipped?: string; ran?: boolean; truncated?: boolean;
};

export function auditSummary(audit?: AuditSummaryInput | null) {
  if (!audit) return { status: 'no audit recorded', unresolved: 0, warning: null, details: [] };
  const items: AuditItem[] = Array.isArray(audit.unresolved) ? audit.unresolved : [
    ...(audit.unverifiedQuotes ?? []).map((u) => ({ ...u, reason: 'unverified_quote' })),
    ...(audit.rejected ?? []).map((u) => ({ ...u, detail: u.reason, reason: 'conversion_rejected' })),
  ];
  const unresolved = Math.max(Number.isInteger(audit.unresolvedCount) ? audit.unresolvedCount! : 0, items.length), n = audit.candidates ?? 0;
  const status = audit.skipped ? `failed (${audit.skipped})`
    : audit.ran ? `reviewed ${n} candidate${n === 1 ? '' : 's'}` : n ? 'not run' : 'no candidates to review';
  const details = items.map((u) => {
    const what = u.guard ? `guard "${u.guard}"${u.actionId ? ` on ${u.actionId}` : ''}`
      : u.invariantId ? `guarantee ${u.invariantId}` : u.actionId ? `action ${u.actionId}` : 'candidate';
    return `${what}: ${UNRESOLVED_WORD[u.reason] ?? u.reason}${u.detail && u.reason === 'conversion_rejected' ? ` (${u.detail})` : ''}`;
  });
  if (audit.truncated) details.push('probe budget ran out before every guard was tried');
  const parts = [unresolved && `${unresolved} unresolved`, audit.skipped && !unresolved && 'failed', audit.truncated && 'probe cut short'].filter(Boolean);
  return { status, unresolved, warning: parts.length ? `audit: ${parts.join(', ')}` : null, details };
}

const OP_WORD: Record<string, string> = { '!=': '≠', '==': '=', '>=': '≥', '<=': '≤', '&&': 'and', '||': 'or' };
export function readable(expr: string) {
  const out: string[] = [];
  for (const [tok] of String(expr ?? '').matchAll(/'[^']*'|"[^"]*"|!=|==|>=|<=|&&|\|\||[^'"!=<>&|]+|./g)) {
    const word = OP_WORD[tok];
    if (tok === '!') out.push('not ');
    else if (!word) out.push(tok);
    else if (/^[a-z]/.test(word)) {
      if (out.length) out[out.length - 1] = out[out.length - 1].replace(/\s*$/, ' ');
      out.push(word, '\u0000');
    } else out.push(word);
  }
  return out.join('').replace(/\u0000\s*/g, ' ');
}

const ACTORS = new Set('customer client user member employee manager worker buyer seller supplier merchant vendor admin operator owner author tenant landlord patient applicant borrower lender contractor agent librarian processor handler'.split(' '));
const ARTICLE = /^(?:the|a|an)$/i;
const IRREGULAR: Record<string, string> = {
  pay: 'paid', send: 'sent', sell: 'sold', buy: 'bought', give: 'given', take: 'taken', go: 'gone', rise: 'risen',
  fall: 'fallen', come: 'come', bring: 'brought', get: 'got', make: 'made', run: 'run', write: 'written', hold: 'held',
  keep: 'kept', leave: 'left', put: 'put', set: 'set', cut: 'cut', pass: 'passed',
};
const PARTICIPLE_BASE = Object.fromEntries(Object.entries(IRREGULAR).map(([b, d]) => [d, b]));
const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const plainWords = (s: string) => spaced(s).split(/\s+/).filter(Boolean);
const withoutArticles = (ws: string[]) => ws.filter((w) => !ARTICLE.test(w));

function verbBase(word: string) {
  const w = word.toLowerCase();
  if (!/^[a-z]{3,}s$/.test(w) || /(?:ss|us|is)$/.test(w)) return null;
  if (/ies$/.test(w)) return `${w.slice(0, -3)}y`;
  return /(?:sses|shes|ches|xes|zes|oes)$/.test(w) ? w.slice(0, -2) : w.slice(0, -1);
}
const participle = (b: string) => IRREGULAR[b] ?? (b.endsWith('e') ? `${b}d` : /[^aeiou]y$/.test(b) ? `${b.slice(0, -1)}ied` : `${b}ed`);

function faithfulId(label: string, id: string) {
  const words = label.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean), tokens = String(id ?? '').toLowerCase().split(/_+/).filter(Boolean);
  const short = tokens.join(' ');
  return tokens.length && tokens.every((t) => t.length >= 3 && words.some((w) => w.startsWith(t) || (w.length >= 4 && t.startsWith(w)))) && short.length + 3 < label.length
    ? cap(short) : null;
}

export function shortStepLabel(label: string, id = '') {
  const full = plainWords(label || id).join(' ');
  if (!full) return '';
  const words = plainWords(full), lower = words.map((w) => w.toLowerCase());
  if (lower.indexOf('to') === 2 && verbBase(words[1]) && words.length <= 6) return `To ${withoutArticles(words.slice(3)).join(' ')}`;
  if (/^(?:redelivered|retried|replayed|resent|repeated)$/.test(lower.at(-1)!) && words.length <= 4) {
    const noun = withoutArticles(words.slice(0, -1)).filter((w) => !/^(?:same|duplicate)$/i.test(w));
    if (noun.length) return cap(`${noun.join(' ').toLowerCase()} ${lower.at(-1)}`);
  }
  if (words.length === 2 && PARTICIPLE_BASE[lower[1]]) return cap(PARTICIPLE_BASE[lower[1]]);
  if (ACTORS.has(lower[0]) && words.length <= 5) {
    const verb = verbBase(words[1] ?? '');
    if (verb) return cap([verb, ...withoutArticles(words.slice(2))].join(' '));
  }
  if (words.length === 3 && verbBase(words[2]) && !verbBase(words[1])) return cap(`${lower[1]} ${lower[2]}`);
  return faithfulId(full, id) ?? cap(withoutArticles(words).join(' '));
}

export function resultPhrase(label: string) {
  const words = plainWords(label);
  const verb = words.length >= 4 && words.length <= 6 && words[2].toLowerCase() === 'to' ? verbBase(words[1]) : null;
  return verb ? cap(`${participle(verb)} to ${withoutArticles(words.slice(3)).join(' ')}`) : null;
}

const RULE_VERBS = new Set([
  'cascade ignore apply allow require include exclude expire revoke toll reverse permit prevent',
  'reject accept propagate inherit override extend suspend waive restrict enforce skip deny',
  'trigger continue remain survive carry cover bar keep lose restore cancel terminate send notify',
  'accrue vest renew lapse bind replace reduce shrink receive deliver become follow retain exceed',
  'post phase block lock count take stop pause drop grant end stay pay hold use need void settle',
  'wait fail deduplicate dedupe retry reset refund charge close treat round',
].join(' ').split(' '));
const BE = new Set(['is', 'are', 'was', 'were']);
const MODAL_NOT: Record<string, string> = { can: 'cannot', will: 'will not', may: 'may not' };
const NOT_A_SUBJECT = new Set('the a an its their his her this that these those which who of to in on at for by with from no each every all any some and or not never as than per'.split(' '));
const SUBORDINATE = /^(?:once|when|whenever|if|after|before|while|until|unless|where|as)$/i;
const INSTEAD: Record<string, { verb: string; how: string }> = {
  deduplicate: { verb: 'processes duplicate', how: 'without deduplicating' },
  dedupe: { verb: 'processes duplicate', how: 'without deduping' },
};
const SECOND_CLAUSE = /\b(?:instead of|rather than|otherwise|but|unless|except)\b/i;

export function polarity(before: string, after = '') {
  const m = String(before ?? '').match(/^([\s\S]*\S)\s*:\s*$/);
  if (!m) return null;
  const body = m[1];
  let from = 0;
  for (const cut of body.matchAll(/[.:;!?]\s+/g)) from = cut.index + cut[0].length;
  let seg = body.slice(from);
  const first = seg.match(/^\s*(\w+)/);
  if (first && SUBORDINATE.test(first[1])) {
    const comma = seg.indexOf(', ');
    if (comma < 0) return null;
    from += comma + 2;
    seg = seg.slice(comma + 2);
  }
  const words = [...seg.matchAll(/[A-Za-z][A-Za-z'’-]*/g)], low = words.map((w) => w[0].toLowerCase());
  const stop = /^\s*[.,;:!?)]/.test(after) ? '' : '.';
  const result = (k: number, len: number, yes: string, no: string) => {
    const last = words[k + len - 1], tail = seg.slice(last.index + last[0].length);
    return SECOND_CLAUSE.test(tail) ? null : { lead: body.slice(0, from + words[k].index), yes, no, tail, tailNo: tail, stop };
  };
  for (let k = 1; k < words.length; k++) {
    const w = low[k], prev = low[k - 1], next = low[k + 1];
    if (!next || /^(?:that|which|who|whose)$/.test(prev)) continue;
    if (BE.has(w) || MODAL_NOT[w]) {
      if (next === 'not' || next === 'never' || next === 'no') return null;
      const r = result(k, 2, `${words[k][0]} ${words[k + 1][0]}`, `${MODAL_NOT[w] ?? `${words[k][0]} not`} ${words[k + 1][0]}`);
      return r && !/\b(?:and|or)\b/i.test(r.tail) ? r : null;
    }
    const base = verbBase(w);
    if (!base || !RULE_VERBS.has(base) || NOT_A_SUBJECT.has(prev) || BE.has(next) || MODAL_NOT[next] || RULE_VERBS.has(next) || RULE_VERBS.has(verbBase(next) ?? '')) continue;
    const instead = INSTEAD[base], r = result(k, 1, words[k][0], instead ? instead.verb : `does not ${base}`);
    if (r && instead) r.tailNo = r.tail.replace(/\s+by\s+/, ` ${instead.how} by `);
    return r && ![...r.tail.matchAll(/\b(?:and|or)\s+([A-Za-z]+)/gi)].some((x) => RULE_VERBS.has(verbBase(x[1]) ?? '')) ? r : null;
  }
  return null;
}

export function renderClauseSegments<T>(
  ir: IR, text: string,
  { rest = '', onText, onParam }: {
    rest?: string;
    onText: (s: string) => T[];
    onParam: (param: ParamDef, phrase: ReturnType<typeof polarity>, omitUnit: boolean) => T;
  },
) {
  const parts = clauseParts(ir, text), placed = new Set<string>(), out: T[] = [];
  let held: string | null = null;
  const flush = () => {
    if (held !== null) out.push(...onText(held));
    held = null;
  };
  parts.forEach((part, i) => {
    if (part.t === 'text') {
      flush();
      held = part.v;
      return;
    }
    placed.add(part.name);
    const next = parts[i + 1], afterText = next?.t === 'text' ? next.v : rest;
    const phrase = part.param.type === 'bool' && held !== null ? polarity(held, afterText) : null;
    if (phrase) {
      held = null;
      out.push(...onText(phrase.lead), onParam(part.param, phrase, false), ...onText(`${part.param.value ? phrase.tail : phrase.tailNo}${phrase.stop}`));
    } else {
      flush();
      const omitUnit = part.param.type === 'int' && next?.t === 'text' && hasTrailingUnit(part.param.unit, next.v);
      out.push(onParam(part.param, null, omitUnit));
    }
  });
  flush();
  return { out, placed };
}
