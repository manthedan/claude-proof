// One vocabulary for what is shown. The data keeps its own names (a guarantee's status is still
// `broken`, a condition is still written with `!=` and `&&`); these only decide how they read.

/**
 * The verdicts, in the words used everywhere on screen: violated, ambiguous, proven. `bounded`
 * is its own word: no violation within the depth bound is a bounded check, never a proof.
 */
const VERDICT_WORD: Record<string, string> = { broken: 'violated', error: 'error', ambiguous: 'ambiguous', incomplete: 'incomplete', bounded: 'bounded', proven: 'proven' };
export const verdictWord = (status: string) => VERDICT_WORD[status] ?? String(status);

/**
 * The other open questions an ambiguity preview holds fixed, as one compact note:
 * "with Stacking allowed = No, Grace period = Yes". `others` is { assumptionId: boolean } from the
 * distinguishing question. Null when the question stands alone.
 */
export function previewContext(others: Record<string, boolean> | undefined | null, assumptions: { label: string; id: string }[] = [], { max = 2 } = {}) {
  const fixed = Object.entries(others ?? {});
  if (!fixed.length) return null;
  const name = (id: string) => String(assumptions.find((a) => a.id === id)?.label || id).replace(/[?:.\s]+$/, '');
  const say = ([id, value]: [string, boolean]) => `${name(id)} = ${value ? 'Yes' : 'No'}`;
  const shown = fixed.slice(0, max).map(say).join(', ');
  return {
    text: `with ${shown}${fixed.length > max ? ` +${fixed.length - max} more` : ''}`,
    title: `This preview holds the other open question${fixed.length === 1 ? '' : 's'} fixed: ${fixed.map(say).join(', ')}. `
      + `Clicking an answer locks only this question; ${fixed.length === 1 ? 'the other stays' : 'the others stay'} open.`,
  };
}

const UNRESOLVED_WORD: Record<string, string> = {
  missing_judgement: 'not judged by the reviewer',
  unverified_quote: 'supporting quote is not in the spec',
  conversion_rejected: 'open question could not be added to the model',
  no_assumption_slot: 'open question left out (no room for another assumption)',
  audit_failed: 'audit call failed',
  not_reviewed: 'beyond the review limit',
  probe_inconclusive: 'probe could not finish',
};

/**
 * What the faithfulness audit of a generated spec actually established, for the provenance line.
 * `unresolved` counts findings the audit raised and did not settle; a record with any of them is
 * never presented as cleanly reviewed. Older records carry no `unresolved` list, so their
 * unverified quotes and rejected conversions are counted instead.
 * Returns { status, unresolved, warning, details }.
 */
type AuditItem = { reason: string; guard?: string | null; actionId?: string | null; invariantId?: string; detail?: string };
type AuditSummaryInput = {
  unresolved?: AuditItem[]; unverifiedQuotes?: Partial<AuditItem>[]; rejected?: AuditItem[];
  unresolvedCount?: number; candidates?: number; skipped?: string; ran?: boolean; truncated?: boolean;
};
export function auditSummary(audit?: AuditSummaryInput | null) {
  if (!audit) return { status: 'no audit recorded', unresolved: 0, warning: null, details: [] };
  const listed = Array.isArray(audit.unresolved) ? audit.unresolved : null;
  const legacy = [
    ...(audit.unverifiedQuotes ?? []).map((u) => ({ ...u, reason: 'unverified_quote' })),
    ...(audit.rejected ?? []).map((u) => ({ ...u, detail: u.reason, reason: 'conversion_rejected' })),
  ];
  const items: AuditItem[] = listed ?? legacy;
  const unresolved = Math.max(audit.unresolvedCount !== undefined && Number.isInteger(audit.unresolvedCount) ? audit.unresolvedCount : 0, items.length);
  const n = audit.candidates ?? 0;
  const status = audit.skipped ? `failed (${audit.skipped})`
    : audit.ran ? `reviewed ${n} candidate${n === 1 ? '' : 's'}`
      : n ? 'not run' : 'no candidates to review';
  const details = items.map((u) => {
    const what = u.guard ? `guard "${u.guard}"${u.actionId ? ` on ${u.actionId}` : ''}`
      : u.invariantId ? `guarantee ${u.invariantId}`
        : u.actionId ? `action ${u.actionId}` : 'candidate';
    return `${what}: ${UNRESOLVED_WORD[u.reason] ?? u.reason}${u.detail && u.reason === 'conversion_rejected' ? ` (${u.detail})` : ''}`;
  });
  if (audit.truncated) details.push('probe budget ran out before every guard was tried');
  const parts = [];
  if (unresolved) parts.push(`${unresolved} unresolved`);
  if (audit.skipped && !unresolved) parts.push('failed');
  if (audit.truncated) parts.push('probe cut short');
  return { status, unresolved, warning: parts.length ? `audit: ${parts.join(', ')}` : null, details };
}

const OPERATOR_WORD: Record<string, string> = { '!=': '≠', '==': '=', '>=': '≥', '<=': '≤', '&&': 'and', '||': 'or' };

/**
 * A formal condition set for reading: ≠ = ≥ ≤, `and`, `or`, `not`. Display only: the expression in the
 * IR is never touched, and quoted values pass through as written.
 */
export function readable(expr: string) {
  const out = [];
  for (const m of String(expr ?? '').matchAll(/'[^']*'|"[^"]*"|!=|==|>=|<=|&&|\|\||[^'"!=<>&|]+|./g)) {
    if (m[0] === '!') { out.push('not '); continue; }
    const word = OPERATOR_WORD[m[0]];
    if (!word) { out.push(m[0]); continue; }
    // A word needs a space either side; a symbol sits wherever the operator sat.
    if (/^[a-z]/.test(word)) {
      if (out.length) out[out.length - 1] = out[out.length - 1].replace(/\s*$/, ' ');
      out.push(word, '\u0000');
    } else out.push(word);
  }
  return out.join('').replace(/\u0000\s*/g, ' ');
}

// --- step names ---------------------------------------------------------------------------
// An action's label is a whole sentence ("Customer requests refund"); the filmstrip and the
// arrows of the trace want the same event in two or three whole words ("Request refund").
// Nothing here knows a spec: the rules read the label's own grammar, and a label none of them
// fits falls back to its action id, then to the label itself without its articles.

/** People and roles that act in a rule. Naming one as a subject makes the label "who does what". */
const ACTORS = new Set(['customer', 'client', 'user', 'member', 'employee', 'manager', 'worker', 'buyer', 'seller', 'supplier',
  'merchant', 'vendor', 'admin', 'operator', 'owner', 'author', 'tenant', 'landlord', 'patient', 'applicant', 'borrower', 'lender',
  'contractor', 'agent', 'librarian', 'processor', 'handler']);
const ARTICLE = /^(?:the|a|an)$/i;
const IRREGULAR: Record<string, string> = { pay: 'paid', send: 'sent', sell: 'sold', buy: 'bought', give: 'given', take: 'taken', go: 'gone', rise: 'risen',
  fall: 'fallen', come: 'come', bring: 'brought', get: 'got', make: 'made', run: 'run', write: 'written', hold: 'held', keep: 'kept',
  leave: 'left', put: 'put', set: 'set', cut: 'cut', pass: 'passed' };
const PARTICIPLE_BASE = Object.fromEntries(Object.entries(IRREGULAR).map(([base, done]) => [done, base]));

const cap = (text: string) => (text ? text[0].toUpperCase() + text.slice(1) : text);
/** "requests" → "request", "misses" → "miss", "carries" → "carry". Null when the word is not a third-person verb. */
function verbBase(word: string) {
  const w = word.toLowerCase();
  if (!/^[a-z]{3,}s$/.test(w) || /(?:ss|us|is)$/.test(w)) return null;
  if (/ies$/.test(w)) return `${w.slice(0, -3)}y`;
  if (/(?:sses|shes|ches|xes|zes|oes)$/.test(w)) return w.slice(0, -2);
  return w.slice(0, -1);
}
/** "delegate" → "delegated", "pay" → "paid". */
function participle(base: string) {
  if (IRREGULAR[base]) return IRREGULAR[base];
  if (base.endsWith('e')) return `${base}d`;
  if (/[^aeiou]y$/.test(base)) return `${base.slice(0, -1)}ied`;
  return `${base}ed`;
}
const plainWords = (label: string) => String(label ?? '').replace(/_+/g, ' ').trim().split(/\s+/).filter(Boolean);
const withoutArticles = (words: string[]) => words.filter((w: string) => !ARTICLE.test(w));

/** The action id, when it is a faithful abbreviation of the label ("request_refund" for "Customer requests refund"). */
function faithfulId(label: string, id: string) {
  const words = label.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const tokens = String(id ?? '').toLowerCase().split(/_+/).filter(Boolean);
  const faithful = tokens.length > 0 && tokens.every((t) => t.length >= 3 && words.some((w: string) => w.startsWith(t) || (w.length >= 4 && t.startsWith(w))));
  const short = tokens.join(' ');
  return faithful && short.length + 3 < label.length ? cap(short) : null;
}

/**
 * A step's name in two or three whole words:
 *   "Customer pays" → "Pay"                       "Customer requests refund" → "Request refund"
 *   "Employee delegates to contractor" → "To contractor"   "Employee revokes contractor" → "Revoke contractor"
 *   "Refund webhook arrives" → "Webhook arrives"  "Contractor token expires" → "Token expires"
 *   "Same webhook redelivered" → "Webhook redelivered"  "Order paid" → "Pay"
 * Always in the label's own words, so the name on an arrow and the sentence in the caption agree.
 */
export function shortStepLabel(label: string, id = '') {
  const full = plainWords(label || id).join(' ');
  if (!full) return '';
  const words = plainWords(full);
  const lower = words.map((w) => w.toLowerCase());
  // "<who> <does> to <whom>": the destination is the news.
  const to = lower.indexOf('to');
  if (to === 2 && verbBase(words[1]) && words.length - to - 1 <= 3) return `To ${withoutArticles(words.slice(3)).join(' ')}`;
  // The same thing again: the thing and what happened to it, without "same".
  if (/^(?:redelivered|retried|replayed|resent|repeated)$/.test(lower[lower.length - 1]) && words.length <= 4) {
    const noun = withoutArticles(words.slice(0, -1)).filter((w: string) => !/^(?:same|duplicate)$/i.test(w));
    if (noun.length) return cap(`${noun.join(' ').toLowerCase()} ${lower[lower.length - 1]}`);
  }
  // "<thing> paid": what was done to it, as an order.
  if (words.length === 2 && PARTICIPLE_BASE[lower[1]]) return cap(PARTICIPLE_BASE[lower[1]]);
  // "<actor> <does> <something>": the deed, as an order.
  if (ACTORS.has(lower[0]) && words.length <= 5) {
    const verb = verbBase(words[1] ?? '');
    if (verb) return cap([verb, ...withoutArticles(words.slice(2))].join(' '));
  }
  // "<kind of> <thing> <happens>": the thing and what it does.
  if (words.length === 3 && verbBase(words[2]) && !verbBase(words[1])) return cap(`${lower[1]} ${lower[2]}`);
  return faithfulId(full, id) ?? cap(withoutArticles(words).join(' '));
}

/**
 * What a step leaves behind, when its label says where something went:
 * "Contractor delegates to agent" → "Delegated to agent". Null for any other shape of label.
 */
export function resultPhrase(label: string) {
  const words = plainWords(label);
  if (words.length < 4 || words.length > 6 || words[2].toLowerCase() !== 'to') return null;
  const verb = verbBase(words[1]);
  return verb ? cap(`${participle(verb)} to ${withoutArticles(words.slice(3)).join(' ')}`) : null;
}

// --- yes/no rules, said by the sentence itself -----------------------------------------------
// A clause that ends in a switch ("Revocation cascades to everything downstream: {flag}") states
// its rule in its own verb. Read with the switch off, "… cascades …: no" says one thing and means
// the other; so the verb itself becomes the switch: "cascades" / "does not cascade". Nothing here
// knows a spec. A sentence these rules cannot negate with confidence is left alone (null), and
// the caller falls back to a plain switch.

/** Verbs a rule is commonly stated with, and that are rarely plural nouns. Base forms. */
const RULE_VERBS = new Set(['cascade', 'ignore', 'apply', 'allow', 'require', 'include', 'exclude', 'expire', 'revoke', 'toll', 'reverse',
  'permit', 'prevent', 'reject', 'accept', 'propagate', 'inherit', 'override', 'extend', 'suspend', 'waive', 'restrict', 'enforce', 'skip',
  'deny', 'trigger', 'continue', 'remain', 'survive', 'carry', 'cover', 'bar', 'keep', 'lose', 'restore', 'cancel', 'terminate', 'send',
  'notify', 'accrue', 'vest', 'renew', 'lapse', 'bind', 'replace', 'reduce', 'shrink', 'receive', 'deliver', 'become', 'follow', 'retain',
  'exceed', 'post', 'phase', 'block', 'lock', 'count', 'take', 'stop', 'pause', 'drop', 'grant', 'end', 'stay', 'pay', 'hold', 'use',
  'need', 'void', 'settle', 'wait', 'fail', 'deduplicate', 'dedupe', 'retry', 'reset', 'refund', 'charge', 'close', 'treat', 'round']);
const BE = new Set(['is', 'are', 'was', 'were']);
const MODAL_NOT: Record<string, string> = { can: 'cannot', will: 'will not', may: 'may not' };
/** Words a verb never follows directly: after one of these, an "-s" word is a noun. */
const NOT_A_SUBJECT = new Set(['the', 'a', 'an', 'its', 'their', 'his', 'her', 'this', 'that', 'these', 'those', 'which', 'who', 'of', 'to',
  'in', 'on', 'at', 'for', 'by', 'with', 'from', 'no', 'each', 'every', 'all', 'any', 'some', 'and', 'or', 'not', 'never', 'as', 'than', 'per']);
const SUBORDINATE = /^(?:once|when|whenever|if|after|before|while|until|unless|where|as)$/i;
/**
 * Rules whose "off" reads better as what happens instead than as a negation: "deduplicates webhook
 * deliveries by event id" is switched off as "processes duplicate webhook deliveries without
 * deduplicating by event id". `verb` takes the verb's place, and `how` goes before the "by …" that
 * said how the rule was kept.
 */
const INSTEAD: Record<string, { verb: string; how: string }> = {
  deduplicate: { verb: 'processes duplicate', how: 'without deduplicating' },
  dedupe: { verb: 'processes duplicate', how: 'without deduping' },
};
/** A second predicate or a contrast after the verb: negating the first would leave the rest saying the wrong thing. */
const SECOND_CLAUSE = /\b(?:instead of|rather than|otherwise|but|unless|except)\b/i;

/**
 * The text before a yes/no switch, re-read so its verb can be the switch.
 *   polarity('… Revocation cascades to everything delegated downstream: ', '')
 *     → { lead: '… Revocation ', yes: 'cascades', no: 'does not cascade', tail: ' to everything delegated downstream', stop: '.' }
 *   "the cure period is tolled while the event lasts: " → yes "is tolled", no "is not tolled"
 * `lead + (yes | no) + tail + stop` replaces the text and the switch; where switching the rule off
 * changes the rest of the sentence too (see INSTEAD), `tailNo` is the tail that goes with `no`.
 * Null when the text does not end in a colon, or its last sentence has no verb these rules can
 * safely negate.
 */
export function polarity(before: string, after = '') {
  const m = String(before ?? '').match(/^([\s\S]*\S)\s*:\s*$/);
  if (!m) return null;
  const body = m[1];
  // The last sentence of the text: the one the switch belongs to.
  let from = 0;
  for (const cut of body.matchAll(/[.:;!?]\s+/g)) from = cut.index + cut[0].length;
  let seg = body.slice(from);
  // A leading condition ("Once period 1 is closed, …") is not what is switched.
  const first = seg.match(/^\s*(\w+)/);
  if (first && SUBORDINATE.test(first[1])) {
    const comma = seg.indexOf(', ');
    if (comma < 0) return null;
    from += comma + 2;
    seg = seg.slice(comma + 2);
  }
  const words = [...seg.matchAll(/[A-Za-z][A-Za-z'’-]*/g)];
  const low = words.map((w) => w[0].toLowerCase());
  const stop = /^\s*[.,;:!?)]/.test(after) ? '' : '.';
  const result = (k: number, len: number, yes: string, no: string) => {
    const start = words[k].index;
    const last = words[k + len - 1];
    const tail = seg.slice(last.index + last[0].length);
    if (SECOND_CLAUSE.test(tail)) return null;
    return { lead: body.slice(0, from + start), yes, no, tail, tailNo: tail, stop };
  };
  for (let k = 1; k < words.length; k++) {
    const w = low[k];
    const prev = low[k - 1];
    const next = low[k + 1];
    if (!next || /^(?:that|which|who|whose)$/.test(prev)) continue;
    if (BE.has(w) || MODAL_NOT[w]) {
      if (next === 'not' || next === 'never' || next === 'no') return null;
      const r = result(k, 2, `${words[k][0]} ${words[k + 1][0]}`, `${MODAL_NOT[w] ?? `${words[k][0]} not`} ${words[k + 1][0]}`);
      // "are locked out of it and land in period 2": a second verb shares the subject, and "not" would not reach it.
      return r && !/\b(?:and|or)\b/i.test(r.tail) ? r : null;
    }
    const base = verbBase(w);
    if (!base || !RULE_VERBS.has(base) || NOT_A_SUBJECT.has(prev)) continue;
    // "the refund limits apply": the "-s" word before another verb is a noun.
    if (BE.has(next) || MODAL_NOT[next] || RULE_VERBS.has(next) || RULE_VERBS.has(verbBase(next) ?? '')) continue;
    const instead = INSTEAD[base];
    const r = result(k, 1, words[k][0], instead ? instead.verb : `does not ${base}`);
    if (r && instead) r.tailNo = r.tail.replace(/\s+by\s+/, ` ${instead.how} by `);
    // A second verb for the same subject ("… and revokes …") would be left affirmed.
    if (r && [...r.tail.matchAll(/\b(?:and|or)\s+([A-Za-z]+)/gi)].some((x) => RULE_VERBS.has(verbBase(x[1]) ?? ''))) return null;
    return r;
  }
  return null;
}
