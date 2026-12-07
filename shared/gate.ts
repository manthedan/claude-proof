import type { GateOptions, GateResult, IR } from './types.ts';
type NormalizedIR = ReturnType<typeof normalizeIR>;
interface SourceWord { w: string; piece: number; optional: boolean; start: number; end: number }
// Claude Proof — the deterministic gate every formalisation must pass.
//
// Nothing a language model produces reaches the canvas without going through
// here: schema + identifiers + expression parsing/typing (validateIR), then a
// real model-checking run for vacuity (checkVacuity), then clause accounting,
// parameter faithfulness and unused-parameter checks, so that a rule from the
// source text is either faithfully formalised or explicitly declared
// unsupported — never silently dropped or silently altered.

import { validateIR, renderClause, normalizeIR, clauseParts, referencedIdentifiers, LIMITS } from './ir.ts';
import { checkVacuity } from './solver.ts';

const words = (s: string) => String(s ?? '').toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9$%]+/g, ' ').trim().split(' ').filter(Boolean);
// Articles are the only words a clause may add or lose against the source text.
const ARTICLES = new Set(['a', 'an', 'the']);
const content = (s: string) => words(s).filter((w) => !ARTICLES.has(w));
const isNumToken = (w: string) => /\d/.test(w);
const NUMBER_WORD_VALUES: Readonly<Record<string, bigint>> = Object.freeze({
  zero: 0n, one: 1n, two: 2n, three: 3n, four: 4n, five: 5n, six: 6n, seven: 7n, eight: 8n, nine: 9n,
  ten: 10n, eleven: 11n, twelve: 12n, thirteen: 13n, fourteen: 14n, fifteen: 15n, sixteen: 16n, seventeen: 17n, eighteen: 18n, nineteen: 19n,
  twenty: 20n, thirty: 30n, forty: 40n, fifty: 50n, sixty: 60n, seventy: 70n, eighty: 80n, ninety: 90n,
  hundred: 100n, thousand: 1000n, million: 1000000n,
});
const NUMBER_WORDS = new Set(Object.keys(NUMBER_WORD_VALUES));
const SWITCH_WORDS = new Set(['yes', 'no', 'true', 'false', 'on', 'off', 'enabled', 'disabled']);

// A line that names the document or introduces a list, not a rule: a Markdown
// heading, a label ending in a colon, or an unpunctuated first line set off by
// a blank line. List items are never headings, and only the first line can be
// a title, so an unpunctuated rule further down is still treated as a rule.
function isHeading(lines: string[], i: number, first: number) {
  const line = lines[i];
  const t = line.trim();
  if (/^#{1,6}\s/.test(t)) return true;
  if (/^(?:[-*•]|\(?\d+[.)])\s/.test(t)) return false;
  if (t.endsWith(':')) return true;
  if (/[.!?;]["')\]]?$/.test(t)) return false;
  return i === first && words(t).length <= 12 && lines[i + 1] !== undefined && lines[i + 1].trim() === '';
}

const SENTENCE_SPLIT_RE = /(?<=[.!?;])\s+(?=[A-Z0-9"'(])/;

// Every sentence-like piece of the text, in order. Headings and list labels are left out.
function sourcePieces(text: string) {
  const lines = String(text ?? '').split(/\r?\n/);
  const first = lines.findIndex((l) => l.trim());
  return lines
    .filter((line, i) => line.trim() && !isHeading(lines, i, first))
    .flatMap((line) => line.split(SENTENCE_SPLIT_RE))
    .map((s) => s.replace(/^\s*(?:[-*•]|\(?\d+[.)])\s*/, '').trim())
    .filter(Boolean);
}

/** Split free text into sentence-like rules. Headings and list labels are left out. */
export function splitSentences(text: string) {
  return sourcePieces(text).filter((s) => words(s).length >= 3);
}

// --- source coverage -----------------------------------------------------------
//
// A sentence of the source counts as carried into the model only when its words
// appear, in order and unbroken, in the clauses: each clause (and each sentence
// of a multi-sentence clause) is looked up as a contiguous run in the source,
// and a sentence is covered when every one of its words lies inside such a run.
// Nothing is matched loosely. "Refunds must go to the original card" does not
// cover "Refunds must go to the original bank account", whatever share of the
// words the two have in common. Three things may differ:
//   - case, punctuation and the articles a / an / the;
//   - a literal that the clause replaced by a {param} placeholder of a declared
//     parameter: a number with its currency sign or declared unit (or yes/no
//     for a switch), whatever its current value;
//   - a short leading label such as "Rule 3:" or "Note:".

const LABEL_RE = /^[A-Za-z][\w .#-]{0,23}:\s+(?=\S)/;
const ACTION_PRECONDITION_FRAME_RE = /^\s*(?:to\s+\w+|before\s+\w+|when\s+\w+|if\s+\w+|only\s+(?:when|if|after))\b/i;
const STRONG_NORMATIVE_RE = /\b(?:(?:must|shall)\s+(?:never|always)|(?:(?:can|may)\s*not|cannot)\s+(?:exceed|go\s+below|fall\s+below|drop\s+below|go\s+negative)|never\s+(?:exceeds?|go(?:es)?\s+(?:below|negative))|is\s+ever\s+negative|capped\s+at|(?:is|are|be)\s+(?:allowed|permitted)\s+at\s+most|at\s+most\s+(?:[a-z0-9$%,.'’-]+\s+){1,5}(?:is|are|may\s+be|can\s+be)\s+(?:allowed|permitted))\b|(?:^|[.;:!?\n]\s+)at\s+most\b|(?:^|[.;:!?,]\s+)no\s+(?:[a-z0-9'’-]+\s+){1,6}(?:may|can|must|shall)\b/i;
const NORMATIVE_CLAUSE_RE = /\b(?:(?:must|shall)\s+(?:not|(?:stay|remain)\s+(?:below|under|above|within|non-?negative|at\s+(?:most|least|or\s+(?:below|above)))|be\s+(?:at\s+(?:most|least)|below|under|above|within|non-?negative|no\s+(?:more|less|greater)\s+than)))\b/i;

/** True when a clause states a prohibition or mandatory requirement that must be backed by an invariant (or explicit abstention). */
export function isNormativeRequirementClause(text: string): boolean {
  const cleaned = String(text ?? '').trim().replace(LABEL_RE, '');
  if (STRONG_NORMATIVE_RE.test(cleaned)) return true;
  if (ACTION_PRECONDITION_FRAME_RE.test(cleaned)) return false;
  return NORMATIVE_CLAUSE_RE.test(cleaned);
}

function unitWords(param: { unit?: string }) {
  const out = new Set(['$', '%']);
  const unit = String(param.unit ?? '');
  if (unit === '$') for (const w of ['dollar', 'dollars', 'usd']) out.add(w);
  if (unit === '%') for (const w of ['percent', 'pct']) out.add(w);
  for (const w of words(unit)) {
    out.add(w);
    out.add(w.endsWith('s') ? w.slice(0, -1) : `${w}s`);
  }
  return out;
}

interface ParamSlot {
  name: string;
  value: unknown;
  bool: boolean;
  units: Set<string>;
}
type TemplateItem = string | ParamSlot;

interface ParamBinding {
  name: string;
  expectedValue: number;
  raw: string;
  parsedText: string;
  matches: boolean;
}

export interface ParamValueMismatch {
  clauseId: string;
  paramName: string;
  expectedValue: number;
  sourceLiteral: string;
  parsedSource: string;
  piece: number;
}

function gcdBig(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) { const t = x % y; x = y; y = t; }
  return x;
}

function reduceRat(num: bigint, den = 1n): { num: bigint; den: bigint } {
  if (num === 0n) return { num: 0n, den: 1n };
  let n = num;
  let d = den;
  if (d < 0n) { n = -n; d = -d; }
  const g = gcdBig(n, d);
  return { num: n / g, den: d / g };
}

function isCompoundAndJoiner(tokens: string[], idx: number): boolean {
  if (tokens[idx] !== 'and' || idx <= 0 || idx + 1 >= tokens.length) return false;
  const prev = NUMBER_WORD_VALUES[tokens[idx - 1]];
  return prev !== undefined && prev >= 100n && NUMBER_WORDS.has(tokens[idx + 1]);
}

function parseWordNumber(tokens: string[]): bigint | null {
  if (!tokens.length) return null;
  let total = 0n;
  let current = 0n;
  let sawWord = false;
  for (let i = 0; i < tokens.length; i++) {
    const w = tokens[i];
    if (isCompoundAndJoiner(tokens, i)) continue;
    const val = NUMBER_WORD_VALUES[w];
    if (val === undefined) return null;
    sawWord = true;
    if (val === 100n) {
      current = (current === 0n ? 1n : current) * 100n;
    } else if (val >= 1000n) {
      total += (current === 0n ? 1n : current) * val;
      current = 0n;
    } else {
      current += val;
    }
  }
  return sawWord ? total + current : null;
}

/**
 * Parse a matched English numeric literal (e.g. "$100", "$2,400", "13%", "3 times",
 * "100.50", ".5", "1/2", "- 1", "one hundred and one", "thirty days", "-$10") into an exact rational { num, den }.
 */
export function parseNumericPhrase(raw: string, units: Set<string>): { num: bigint; den: bigint } | null {
  let s = String(raw ?? '').trim().replace(/^[([{"']+|[)\]}"'.,;:]+$/g, '').trim();
  if (!s) return null;
  let neg = false;
  if (s.startsWith('-') || s.startsWith('−')) {
    neg = true;
    s = s.slice(1).trim();
    if (s.startsWith('$')) s = s.slice(1).trim();
  } else if (s.startsWith('$')) {
    s = s.slice(1).trim();
    if (s.startsWith('-') || s.startsWith('−')) {
      neg = true;
      s = s.slice(1).trim();
    }
  }
  if (!s) return null;

  const restAllowed = (rest: string) => {
    if (!rest) return true;
    const restWords = words(rest);
    return !restWords.some((w) => isNumToken(w) || NUMBER_WORDS.has(w) || !units.has(w));
  };

  // Exact fraction literal (e.g. "1/2", "-3/4", "1 / 2")
  const fracMatch = /^(\d{1,3}(?:,\d{3})+|\d+)\s*\/\s*(\d{1,3}(?:,\d{3})+|\d+)(.*)$/.exec(s);
  if (fracMatch) {
    const numVal = BigInt(fracMatch[1].replace(/,/g, ''));
    const denVal = BigInt(fracMatch[2].replace(/,/g, ''));
    if (denVal === 0n) return null;
    if (!restAllowed(fracMatch[3].trim())) return null;
    return reduceRat(neg ? -numVal : numVal, denVal);
  }

  // Integer or decimal literal (including leading-dot decimals like ".5")
  const digitMatch = /^(?:(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?|\.(\d+))(.*)$/.exec(s);
  if (digitMatch) {
    const intPart = (digitMatch[1] ?? '0').replace(/,/g, '');
    const fracPart = digitMatch[2] ?? digitMatch[3] ?? '';
    if (!restAllowed(digitMatch[4].trim())) return null;
    const digits = BigInt(intPart + fracPart);
    const signed = neg ? -digits : digits;
    if (!fracPart.length) return { num: signed, den: 1n };
    return reduceRat(signed, 10n ** BigInt(fracPart.length));
  }

  // English number words (e.g. "thirty days", "twenty-five", "one hundred and one", "two hundred and fifty dollars")
  const tokens = words(s);
  let numEnd = 0;
  while (numEnd < tokens.length) {
    if (NUMBER_WORDS.has(tokens[numEnd]) || isCompoundAndJoiner(tokens, numEnd)) {
      numEnd++;
      continue;
    }
    break;
  }
  if (numEnd === 0) return null;
  const tail = tokens.slice(numEnd);
  if (tail.some((w) => !units.has(w))) return null;
  const value = parseWordNumber(tokens.slice(0, numEnd));
  if (value === null) return null;
  return { num: neg ? -value : value, den: 1n };
}

function formatRat(r: { num: bigint; den: bigint }) {
  return r.den === 1n ? r.num.toString() : `${r.num}/${r.den}`;
}

/** A clause, or one sentence of it, as a sequence of literal words and placeholders. */
function template(ir: NormalizedIR, text: string): TemplateItem[] {
  const out: TemplateItem[] = [];
  for (const part of clauseParts(ir, text)) {
    if (part.t === 'text') for (const w of content(part.v)) out.push(w);
    else out.push({ name: part.param.name, value: part.param.value, bool: part.param.type === 'bool', units: unitWords(part.param) });
  }
  return out;
}

function clauseTemplates(ir: NormalizedIR, clauseText: string) {
  const parts = String(clauseText ?? '').split(SENTENCE_SPLIT_RE).map((s) => s.trim()).filter(Boolean);
  const full = template(ir, clauseText);
  const partTemplates = parts.length > 1 ? parts.map((seg) => template(ir, seg)).filter((t) => t.some((x) => typeof x === 'string')) : [];
  return {
    full: full.some((x) => typeof x === 'string') ? full : null,
    parts: partTemplates,
  };
}

const MAX_VALUE_TOKENS = 10;

function extractRawSpan(pieces: string[], stream: SourceWord[], startIdx: number, endIdx: number): string {
  const first = stream[startIdx];
  const last = stream[endIdx - 1];
  if (first.piece !== last.piece) return stream.slice(startIdx, endIdx).map((t) => t.w).join(' ');
  const piece = pieces[first.piece];
  const minLo = startIdx > 0 && stream[startIdx - 1].piece === first.piece ? stream[startIdx - 1].end : 0;
  let lo = first.start;
  // Include an immediately preceding decimal point on leading-dot decimals (e.g. ".5", "- .5").
  if (lo > minLo && piece[lo] >= '0' && piece[lo] <= '9' && piece[lo - 1] === '.' && (lo - 1 === 0 || !/[A-Za-z0-9]/.test(piece[lo - 2]))) {
    lo--;
  }
  // Include a preceding minus sign (attached or separated by whitespace, e.g. "-1", "- 1", "- .5", "- $1"),
  // while never swallowing a word-internal hyphen such as "2-day".
  let signIdx = lo - 1;
  while (signIdx >= minLo && (piece[signIdx] === ' ' || piece[signIdx] === '\t')) signIdx--;
  if (signIdx >= minLo && (piece[signIdx] === '-' || piece[signIdx] === '−') && (signIdx === 0 || /[\s([$]/.test(piece[signIdx - 1]))) {
    lo = signIdx;
  }
  return piece.slice(lo, last.end);
}

/** Where `tmpl` ends when it is laid over `stream` from `start`, plus matched numeric param bindings. */
function fitTemplate(
  stream: SourceWord[],
  pieces: string[],
  start: number,
  tmpl: TemplateItem[],
  memo: Map<number, { end: number; bindings: ParamBinding[] } | null>,
): { end: number; bindings: ParamBinding[] } | null {
  const fit = (ti: number, pos: number): { end: number; bindings: ParamBinding[] } | null => {
    if (ti === tmpl.length) return { end: pos, bindings: [] };
    const key = ti * (stream.length + 1) + pos;
    if (memo.has(key)) return memo.get(key)!;
    let best: { end: number; bindings: ParamBinding[] } | null = null;
    const item = tmpl[ti];
    if (typeof item === 'string') {
      if (pos < stream.length && stream[pos].w === item) best = fit(ti + 1, pos + 1);
    } else if (item.bool) {
      // A switch renders as yes / no; a clause may also carry it where the source has no word for it.
      if (pos < stream.length && SWITCH_WORDS.has(stream[pos].w)) best = fit(ti + 1, pos + 1);
      if (!best) best = fit(ti + 1, pos);
    } else {
      // A quantity: its digits (or compound number words) together with its currency sign or declared unit.
      // Never cross a sentence boundary or split a decimal/comma/fraction literal; prefer exact matches, then longest run.
      const lengths: number[] = [];
      let numeric = false;
      const startPiece = pos < stream.length ? stream[pos].piece : -1;
      for (let n = 1; n <= MAX_VALUE_TOKENS && pos + n <= stream.length; n++) {
        const tok = stream[pos + n - 1];
        if (tok.piece !== startPiece) break;
        const w = tok.w;
        const isNumber = isNumToken(w) || NUMBER_WORDS.has(w);
        const prevWord = n > 1 ? stream[pos + n - 2].w : '';
        const prevVal = NUMBER_WORD_VALUES[prevWord];
        const nextTok = pos + n < stream.length ? stream[pos + n] : null;
        const isNumberAndJoiner = w === 'and'
          && prevVal !== undefined && prevVal >= 100n
          && nextTok !== null && nextTok.piece === startPiece && NUMBER_WORDS.has(nextTok.w);
        if (!isNumber && !item.units.has(w) && !isNumberAndJoiner) break;
        numeric ||= isNumber;
        if (isNumberAndJoiner) continue;
        // Do not split a compound numeric literal (e.g. "1.5", "$1,000", "1/2", "1 / 2") across the slot boundary,
        // unless the next token is already expected verbatim by the clause template (e.g. "{tax_rate} / 100").
        const nextMatchesLiteral = ti + 1 < tmpl.length && typeof tmpl[ti + 1] === 'string' && nextTok !== null && tmpl[ti + 1] === nextTok.w;
        const continuesCompoundNum = nextTok !== null
          && nextTok.piece === startPiece
          && !nextMatchesLiteral
          && /^\$?\d+$/.test(w)
          && /^\d+$/.test(nextTok.w)
          && (/^[.,]$/.test(pieces[startPiece].slice(tok.end, nextTok.start)) || /^\s*\/\s*$/.test(pieces[startPiece].slice(tok.end, nextTok.start)));
        if (numeric && !continuesCompoundNum) lengths.push(n);
      }
      for (let k = lengths.length - 1; k >= 0; k--) {
        const n = lengths[k];
        const rest = fit(ti + 1, pos + n);
        if (!rest) continue;
        const raw = extractRawSpan(pieces, stream, pos, pos + n);
        const bindings = rest.bindings.slice();
        if (typeof item.value === 'number' && Number.isSafeInteger(item.value)) {
          const parsed = parseNumericPhrase(raw, item.units);
          if (parsed !== null) {
            const matches = parsed.den === 1n && parsed.num === BigInt(item.value);
            bindings.unshift({
              name: item.name,
              expectedValue: item.value,
              raw,
              parsedText: formatRat(parsed),
              matches,
            });
          } else {
            bindings.unshift({
              name: item.name,
              expectedValue: item.value,
              raw,
              parsedText: 'unparseable',
              matches: false,
            });
          }
        }
        const cand = { end: rest.end, bindings };
        if (!best) {
          best = cand;
        } else {
          const candMiss = cand.bindings.filter((b) => !b.matches).length;
          const bestMiss = best.bindings.filter((b) => !b.matches).length;
          if (candMiss < bestMiss) best = cand;
        }
        if (best.bindings.every((b) => b.matches)) break;
      }
    }
    memo.set(key, best);
    return best;
  };
  return fit(0, start);
}

function tokenizePiece(piece: string, pieceIdx: number): SourceWord[] {
  const label = piece.match(LABEL_RE);
  const labelWords = label && words(label[0]).length <= 2 ? content(label[0]).length : 0;
  const out: SourceWord[] = [];
  let idx = 0;
  for (const m of piece.matchAll(/[A-Za-z0-9$%'’]+/g)) {
    const w = m[0].toLowerCase().replace(/['’]/g, '');
    if (!w || ARTICLES.has(w)) continue;
    out.push({ w, piece: pieceIdx, optional: idx < labelWords, start: m.index, end: m.index + m[0].length });
    idx++;
  }
  return out;
}

function analyzeSourceCoverage(ir: NormalizedIR, sourceText: string) {
  const pieces = sourcePieces(sourceText);
  const stream: SourceWord[] = [];
  pieces.forEach((piece, p) => { stream.push(...tokenizePiece(piece, p)); });
  const anyCovered = new Uint8Array(stream.length);
  const exactCovered = new Uint8Array(stream.length);
  const byWord = new Map<string, number[]>();
  stream.forEach((t, i) => { if (!byWord.has(t.w)) byWord.set(t.w, []); byWord.get(t.w)!.push(i); });
  const all = stream.map((_, i) => i);

  const mismatches: ParamValueMismatch[] = [];
  const seenMismatch = new Set<string>();
  const addMismatch = (clauseId: string, b: ParamBinding, piece: number) => {
    const key = `${clauseId}|${b.name}|${b.raw}|${piece}`;
    if (seenMismatch.has(key)) return;
    seenMismatch.add(key);
    mismatches.push({
      clauseId,
      paramName: b.name,
      expectedValue: b.expectedValue,
      sourceLiteral: b.raw,
      parsedSource: b.parsedText,
      piece,
    });
  };

  const mismatchRuns: { clauseId: string; start: number; end: number; bindings: ParamBinding[] }[] = [];

  const matchTemplate = (clauseId: string, tmpl: TemplateItem[]) => {
    const starts = typeof tmpl[0] === 'string' ? byWord.get(tmpl[0]) ?? [] : all;
    const memo = new Map<number, { end: number; bindings: ParamBinding[] } | null>();
    let exactCount = 0;
    const failedRuns: { start: number; end: number; bindings: ParamBinding[] }[] = [];
    for (const start of starts) {
      const m = fitTemplate(stream, pieces, start, tmpl, memo);
      if (!m || m.end <= start) continue;
      anyCovered.fill(1, start, m.end);
      const bad = m.bindings.filter((b) => !b.matches);
      if (bad.length === 0) {
        exactCount++;
        exactCovered.fill(1, start, m.end);
      } else {
        failedRuns.push({ start, end: m.end, bindings: bad });
        mismatchRuns.push({ clauseId, start, end: m.end, bindings: bad });
      }
    }
    if (exactCount === 0 && failedRuns.length > 0) {
      failedRuns.sort((a, b) => a.bindings.length - b.bindings.length || a.start - b.start);
      const best = failedRuns[0];
      const piece = stream[best.start].piece;
      for (const b of best.bindings) addMismatch(clauseId, b, piece);
    }
    return exactCount > 0 || failedRuns.length > 0;
  };

  for (const clause of ir.sourceClauses) {
    const { full, parts } = clauseTemplates(ir, clause.text);
    const fullMatched = full ? matchTemplate(clause.id, full) : false;
    if (!fullMatched) {
      for (const tmpl of parts) matchTemplate(clause.id, tmpl);
    }
  }

  // Also catch any source sentence that was ONLY covered by a mismatched {param} binding
  // (e.g. two sentences with different numbers both matched by one parameterised clause).
  const mismatchOnlyPieces = new Set<number>();
  stream.forEach((t, i) => { if (anyCovered[i] && !exactCovered[i] && !t.optional) mismatchOnlyPieces.add(t.piece); });
  for (const piece of mismatchOnlyPieces) {
    const run = mismatchRuns.find((r) => stream[r.start].piece === piece);
    if (run) for (const b of run.bindings) addMismatch(run.clauseId, b, piece);
  }

  const open = new Set<number>();
  stream.forEach((t, i) => { if (!anyCovered[i] && !t.optional) open.add(t.piece); });
  const seen = new Set<string>();
  const uncovered: string[] = [];
  pieces.forEach((piece, p) => {
    if (!open.has(p) || words(piece).length < 3) return;
    const key = content(piece).join(' ');
    if (seen.has(key)) return;
    seen.add(key);
    uncovered.push(piece);
  });
  return { uncovered, mismatches };
}

/**
 * The sentences of `sourceText` that the model's clauses do not carry, in
 * order and without repeats.
 */
export function uncoveredSentences(ir: NormalizedIR, sourceText: string) {
  return analyzeSourceCoverage(ir, sourceText).uncovered;
}

/** Clause ids that some formal element or an abstention accounts for. */
export function clauseAccounting(ir: NormalizedIR) {
  const formal = new Set<string>();
  for (const group of [ir.vars, ir.params, ir.assumptions, ir.actions, ir.invariants]) {
    for (const item of group) if (item.clauseId) formal.add(item.clauseId);
  }
  const unsupported = new Set(ir.unsupportedClauses.map((u) => u.clauseId));
  const unaccounted = ir.sourceClauses.filter((c) => !formal.has(c.id) && !unsupported.has(c.id));
  return { formal, unsupported, unaccounted };
}

/** Run the full gate.

Returns { ok, clean, diagnostics, validation, vacuity, result } where each
diagnostic is { code, path, message, blocking }. `ok` means the IR can be
used; `clean` means there is also nothing worth a repair pass. */
export function runGate(ir: ReturnType<typeof normalizeIR>, { sourceText = null, maxStates, maxTotalStates, probeBudget }: GateOptions = {}): GateResult {
  const diagnostics: GateResult['diagnostics'] = [];
  const add = (code: string, path: string, message: string, blocking = false) => diagnostics.push({ code, path, message, blocking });

  const validation = validateIR(ir);
  for (const e of validation.errors) add(e.code, e.path, e.message, true);
  for (const w of validation.warnings) add(w.code, w.path, w.message, false);
  if (!validation.ok) return { ok: false, clean: false, diagnostics, validation, vacuity: null, result: null };

  const vacuity = checkVacuity(ir as IR, { maxStates, maxTotalStates, probeBudget });
  for (const issue of vacuity.issues) {
    if (issue.severity === 'info') continue;
    add(issue.code, issue.target, issue.message, issue.severity === 'error');
  }
  const result = vacuity.result;
  if (result?.truncated) {
    add('state_limit', 'vars', `The state space exceeds ${result.maxBranchStates} states, so the check cannot finish. Tighten integer ranges, replace wide quantities by a few representative values, or lower the depth.`, false);
  }
  if (result?.depthTruncated) {
    add('depth_truncated', 'depth', `Breadth-first search stopped at depth ${result.depth} before exhausting all reachable states, so properties are only checked up to ${result.depth} steps. Increase depth or tighten loop bounds for an exhaustive proof.`, false);
  }
  if (result?.assumptionsTruncated) {
    add('assumptions_truncated', 'assumptions', 'More than 6 open assumptions cannot all be branched exhaustively; reduce or clarify assumptions so every combination can be checked.', false);
  }

  const used = referencedIdentifiers(ir as IR);
  for (const p of ir.params) {
    if (!used.has(p.name)) {
      add('unused_param', `param:${p.name}`, `Parameter "${p.name}" is never referenced in any variable initial value, action guard, effect, or invariant. Wire it into the model (or remove it) so every parameter affects verification.`, true);
    }
  }

  const { unaccounted } = clauseAccounting(ir);
  for (const c of unaccounted) {
    add('unaccounted_clause', `sourceClauses.${c.id}`, `Clause ${c.id} ("${c.text.slice(0, 120)}") is not referenced by any variable, action, invariant, parameter or assumption (via clauseId), and is not listed in unsupportedClauses. Formalize it, or add it to unsupportedClauses with the reason it cannot be modeled.`, false);
  }
  const invariantClauseIds = new Set(ir.invariants.map((v) => v.clauseId).filter(Boolean));
  const unsupportedClauseIds = new Set(ir.unsupportedClauses.map((u) => u.clauseId).filter(Boolean));
  for (const c of ir.sourceClauses) {
    if (invariantClauseIds.has(c.id) || unsupportedClauseIds.has(c.id)) continue;
    const rendered = renderClause(ir, c.text);
    if (isNormativeRequirementClause(rendered) || isNormativeRequirementClause(c.text)) {
      add('missing_requirement_invariant', `sourceClauses.${c.id}`, `Clause ${c.id} ("${rendered.slice(0, 120)}") states a mandatory requirement or prohibition, but no invariant references it (via clauseId) and it is not listed in unsupportedClauses. Add an invariant checking this requirement, or declare it in unsupportedClauses with the reason it cannot be modeled.`, true);
    }
  }
  if (sourceText) {
    const { uncovered: missing, mismatches } = analyzeSourceCoverage(ir, sourceText);
    for (const mm of mismatches) {
      add('param_value_mismatch', `params.${mm.paramName}`, `Clause ${mm.clauseId} binds {${mm.paramName}} to "${mm.sourceLiteral}" (${mm.parsedSource}) in the source spec, but parameter "${mm.paramName}" declares value ${mm.expectedValue}. Set ${mm.paramName} to match the source spec verbatim.`, true);
    }
    for (const sentence of missing) {
      add('dropped_sentence', 'sourceClauses', `This sentence of the source spec is missing from sourceClauses, or its wording was changed: "${sentence.slice(0, 200)}". Every sentence must appear as a clause, verbatim (only a literal value may become a {param} placeholder, together with its currency sign or unit); if it cannot be modeled, also list it in unsupportedClauses.`, false);
    }
    // With the clause list full, those sentences cannot be restored as unverified clauses either.
    if (missing.length && ir.sourceClauses.length >= LIMITS.clauses) {
      add('source_incomplete', 'sourceClauses', `${missing.length} ${missing.length === 1 ? 'sentence' : 'sentences'} of the source spec ${missing.length === 1 ? 'is' : 'are'} not in the model and cannot be added: it already holds the maximum of ${LIMITS.clauses} clauses. The model is incomplete: nothing is verified about ${missing.length === 1 ? 'that sentence' : 'those sentences'}. Check a shorter spec, or split this one.`, false);
    }
  }

  const ok = !diagnostics.some((d) => d.blocking);
  return { ok, clean: diagnostics.length === 0, diagnostics, validation, vacuity, result };
}

const NOT_FORMALISED = 'The formalizer produced no variable, action, invariant, parameter or assumption for this rule and gave no reason. It is not verified.';
const NOT_CARRIED = 'This sentence of your spec was not carried into the formal model by the formalizer. It is not verified.';

/**
 * Last line of defence against silent drops: whatever the gate still reports
 * as unaccounted after the repair passes is added to unsupportedClauses with
 * an honest reason. Returns a new IR, the clause ids it abstained on, and
 * `omitted`: source sentences it could not restore because the clause list is
 * full. Those are reported, never dropped quietly (the gate says
 * `source_incomplete` for the same model).
 */
export function abstainOnUnaccounted(ir: NormalizedIR, { sourceText = null }: GateOptions = {}) {
  const out = normalizeIR(JSON.parse(JSON.stringify(ir)));
  if (ir.suggestedFixes) out.suggestedFixes = ir.suggestedFixes;
  const added = [];
  for (const c of clauseAccounting(out).unaccounted) {
    out.unsupportedClauses.push({ clauseId: c.id, text: renderClause(out, c.text), reason: NOT_FORMALISED });
    added.push(c.id);
  }
  const omitted = [];
  if (sourceText) {
    let n = out.sourceClauses.length;
    const taken = new Set(out.sourceClauses.map((c) => c.id));
    for (const sentence of uncoveredSentences(out, sourceText)) {
      if (out.sourceClauses.length >= LIMITS.clauses) { omitted.push(sentence); continue; }
      let id;
      do { n++; id = `c${n}`; } while (taken.has(id));
      taken.add(id);
      out.sourceClauses.push({ id, text: sentence.replace(/[{}]/g, '') });
      out.unsupportedClauses.push({ clauseId: id, text: sentence, reason: NOT_CARRIED });
      added.push(id);
    }
  }
  return { ir: out, added, omitted };
}
