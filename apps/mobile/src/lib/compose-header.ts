/**
 * Pure header and address-block rules for the native composer. No react-native imports so vitest
 * can load it.
 *
 * Patterns (Mobbin, iOS; Android uses the same references because Mobbin has no Android category):
 * - Apple Mail compose 23cc90b2: centered title that becomes the subject once typed, round close
 *   and a round Send that stays dimmed until the message can be sent, and one collapsed
 *   "Cc/Bcc, From:" row under To.
 * - Gmail compose 12d32abb: To row with an expand chevron that reveals Cc/Bcc and the From account.
 */

export type ComposeMode = 'new' | 'reply' | 'replyAll' | 'forward';

/** Header title: the typed subject wins, otherwise a label for what the user is writing. */
export function composeTitle(subject: string | null | undefined, mode: ComposeMode): string {
  const typed = typeof subject === 'string' ? subject.replace(/\s+/g, ' ').trim() : '';
  if (typed) return typed;
  if (mode === 'forward') return 'Forward';
  if (mode === 'reply' || mode === 'replyAll') return 'Reply';
  return 'New Message';
}

/** Same parser as RecipientField: separators, display names and <angle> addresses. */
export function pendingAddresses(raw: string | null | undefined): string[] {
  return parseRecipients(raw);
}

/**
 * Send is offered only when at least one To address (committed chip or text still in the field)
 * is valid. Mixed valid/invalid input stays sendable so send() can name the invalid addresses.
 */
export function hasSendableRecipient(
  to: readonly string[],
  toInput: string | null | undefined,
  isValid: (address: string) => boolean,
): boolean {
  return [...to, ...pendingAddresses(toInput)].some((address) => isValid(address));
}

/** Cc/Bcc start expanded whenever they already hold an address (reply-all, reopened drafts). */
export function ccBlockStartsOpen(cc: readonly string[] | null | undefined, bcc?: readonly string[] | null): boolean {
  return (cc?.length ?? 0) > 0 || (bcc?.length ?? 0) > 0;
}

/** Signature block put into an untouched body. Only an explicit `true` enables it (server default is off). */
export function signatureSeed(signature: string | null | undefined, enabled: boolean | null | undefined): string {
  const text = typeof signature === 'string' ? signature.trim() : '';
  return enabled === true && text ? `\n\n-- \n${text}\n` : '';
}

/**
 * Body to show once the reply/forward quote has loaded, or null to leave the body alone.
 * An empty body takes the quote; a body that is only the seeded signature keeps it above the quote;
 * anything the user typed is never replaced.
 */
export function bodyAfterQuote(current: string, seed: string, quoted: string): string | null {
  if (current.trim() === '') return quoted;
  if (seed && current === seed) return `${seed}${quoted}`;
  return null;
}

/**
 * Body after the signature preference loads. An empty body takes the seed; a body that is exactly
 * the reply quote gets the seed above it; anything else (typed text, mailto body) is kept.
 */
export function bodyWithSignature(current: string, seed: string, quote: string): string {
  if (!seed) return current;
  if (current.trim() === '') return seed;
  if (quote && current === quote) return `${seed}${current}`;
  return current;
}

/** Text of the collapsed row, e.g. "Cc/Bcc, From: me@example.com". */
export function collapsedAddressSummary(fromEmail: string | null | undefined): string {
  const from = typeof fromEmail === 'string' ? fromEmail.trim() : '';
  return from ? `Cc/Bcc, From: ${from}` : 'Cc/Bcc, From';
}

/**
 * Recipient text parsing for To/Cc/Bcc. Accepts what people paste from contacts, other mail apps
 * and keyboard suggestions:
 * - `Jane Doe <jane@x.com>`, `"Doe, Jane" <jane@x.com>`, `<jane@x.com>` -> `jane@x.com`
 * - `jane@x.com (Jane Doe)` -> `jane@x.com`, `mailto:jane@x.com?subject=hi` -> `jane@x.com`
 * - lists separated by commas, semicolons, newlines or plain spaces.
 * Ambiguous or malformed text never yields a valid address it should not: an omitted separator
 * keeps each distinct bare address; an unclosed `<` or quote hides no words (they stay separate
 * entries, the stray `<` or `>` removed); mailto parameters never become recipients; a (comment),
 * closed or not (an unclosed one runs to the end of the line), never becomes a recipient: one that
 * contains `@` is always dropped, any other is dropped next to an address and otherwise kept as
 * an invalid entry (`(note)`); other words that are not addresses are kept for flagging.
 */
type Word = { kind: 'angle' | 'quoted' | 'comment' | 'bare'; text: string };

const LIST_SEPARATOR = /[,;\r\n]/;
const SPACE = /\s/;
const ADDRESS_LIKE = /^[^\s@]+@[^\s@]+$/;

/** Index of the closing quote for the quote at `start`, honoring backslash escapes, or -1. */
function closingQuote(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i += 1) {
    if (text.charAt(i) === '\\') {
      i += 1;
    } else if (text.charAt(i) === '"') {
      return i;
    }
  }
  return -1;
}

/** Index of the parenthesis closing the one at `start` (comments may nest), or -1. */
function closingParen(text: string, start: number): number {
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (ch === '\\') {
      i += 1;
    } else if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Splits raw text into list entries at top-level commas, semicolons and line breaks. */
function splitEntries(raw: string): string[] {
  const entries: string[] = [];
  let start = 0;
  let i = 0;
  while (i < raw.length) {
    const ch = raw.charAt(i);
    if (ch === '"') {
      const end = closingQuote(raw, i);
      i = end < 0 ? i + 1 : end + 1;
    } else if (ch === '(') {
      const end = closingParen(raw, i);
      // Like an unclosed angle bracket, an unclosed comment runs to the end of the current line, so
      // a comma inside it cannot start a new recipient.
      if (end < 0) {
        const lineEnd = raw.slice(i).search(/[\r\n]/);
        i = lineEnd < 0 ? raw.length : i + lineEnd;
      } else {
        i = end + 1;
      }
    } else if (ch === '<') {
      const end = raw.indexOf('>', i + 1);
      // An unclosed angle bracket runs to the end of the current line.
      if (end < 0) {
        const lineEnd = raw.slice(i).search(/[\r\n]/);
        i = lineEnd < 0 ? raw.length : i + lineEnd;
      } else {
        i = end + 1;
      }
    } else if (LIST_SEPARATOR.test(ch)) {
      entries.push(raw.slice(start, i));
      i += 1;
      start = i;
    } else {
      i += 1;
    }
  }
  entries.push(raw.slice(start));
  return entries;
}

/** Splits one entry into whitespace-separated words, keeping quoted, <angle> and (comment) parts whole. */
function splitWords(entry: string): Word[] {
  const words: Word[] = [];
  let bare = '';
  const flush = (): void => {
    if (bare) words.push({ kind: 'bare', text: bare });
    bare = '';
  };
  let i = 0;
  while (i < entry.length) {
    const ch = entry.charAt(i);
    if (SPACE.test(ch)) {
      flush();
      i += 1;
    } else if (ch === '"' && closingQuote(entry, i) >= 0) {
      flush();
      const end = closingQuote(entry, i);
      words.push({ kind: 'quoted', text: entry.slice(i, end + 1) });
      i = end + 1;
    } else if (ch === '(') {
      flush();
      // An unclosed comment takes the rest of the entry.
      const close = closingParen(entry, i);
      const end = close < 0 ? entry.length : close + 1;
      words.push({ kind: 'comment', text: entry.slice(i, end) });
      i = end;
    } else if (ch === '<' && entry.indexOf('>', i + 1) >= 0) {
      flush();
      const end = entry.indexOf('>', i + 1);
      words.push({ kind: 'angle', text: entry.slice(i + 1, end) });
      i = end + 1;
    } else {
      bare += ch;
      i += 1;
    }
  }
  flush();
  return words;
}

/** Strips wrapping that is never part of an address: mailto:, stray brackets, quotes around an address. */
function cleanAddress(value: string): string {
  let next = value.trim();
  next = next.replace(/^<+/, '').replace(/>+$/, '').trim();
  const mailto = /^mailto:([^?#]*)/i.exec(next);
  if (mailto !== null) next = safeDecode(mailto[1] ?? '').trim();
  const quoted = /^(["'])(.*)\1$/.exec(next);
  const inner = quoted === null ? undefined : quoted[2];
  if (inner !== undefined && inner.includes('@')) next = inner.trim();
  return next;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function sameAddress(a: string, b: string): boolean {
  return cleanAddress(a).toLowerCase() === b.toLowerCase();
}

function parseEntry(entry: string): string[] {
  const words = splitWords(entry);
  const out: string[] = [];
  let phrase: Word[] = [];

  for (const word of words) {
    if (word.kind !== 'angle') {
      phrase.push(word);
      continue;
    }
    const address = cleanAddress(word.text);
    // An empty <> is not an address; keep the words before it so they are not lost.
    if (!address) continue;
    // Words before <address> are its display name. A bare word containing "@" is never a display
    // name (RFC 5322 needs it quoted), so one that differs from <address> is kept as its own entry:
    // a real address with a missing comma ("a@x.com <b@x.com>") is sent, a malformed one ("a@")
    // stays as an invalid chip. cleanAddress only removes wrapping, so it cannot make it valid.
    for (const part of phrase) {
      if (part.kind === 'bare' && part.text.includes('@') && !sameAddress(part.text, address)) {
        out.push(cleanAddress(part.text));
      }
    }
    phrase = [];
    out.push(address);
  }

  // Trailing words with no <address>: each is its own recipient, as before. A comment is never a
  // recipient: one containing "@" is dropped (`(bob@y.com` would pass the composer's address check),
  // others are dropped next to a real address (`jane@x.com (Jane)`) and otherwise kept as invalid.
  const hasAddress = out.length > 0 || phrase.some((part) => part.kind === 'bare' && ADDRESS_LIKE.test(part.text));
  for (const part of phrase) {
    if (part.kind === 'comment' && (hasAddress || part.text.includes('@'))) continue;
    const value = part.kind === 'bare' ? cleanAddress(part.text) : part.text;
    if (value) out.push(value);
  }
  return out;
}

/**
 * Removes the `?query` / `#fragment` of every mailto: link so header fields such as
 * `cc=a@x.com,"b@x.com"` or `bcc=<c@x.com>` can never become recipients. A URL cannot contain raw
 * whitespace, quotes or angle brackets, so the query runs to the next whitespace; inside
 * `<mailto:...>` it stops at the closing `>`.
 */
function stripMailtoQueries(raw: string): string {
  const pattern = /mailto:[^?#\s<>",;]*/gi;
  let out = '';
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(raw)) !== null) {
    const queryStart = match.index + match[0].length;
    const next = raw.charAt(queryStart);
    if (next !== '?' && next !== '#') continue;
    const inAngle = raw.charAt(match.index - 1) === '<';
    let end = queryStart;
    while (end < raw.length && !SPACE.test(raw.charAt(end)) && !(inAngle && raw.charAt(end) === '>')) end += 1;
    out += raw.slice(last, queryStart);
    last = end;
    pattern.lastIndex = end;
  }
  return out + raw.slice(last);
}

/**
 * Recipients in pasted or typed text, in order. Display names, comments, angle brackets and
 * mailto: are removed; anything unrecognised is returned as-is for the caller to flag.
 */
export function parseRecipients(raw: string | null | undefined): string[] {
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  return splitEntries(stripMailtoQueries(raw)).flatMap(parseEntry).filter((value) => value.length > 0);
}

/**
 * True when text typed into a recipient field ends in a separator outside any quote, (comment) or
 * angle address, so it can be turned into chips now. `"Doe, `, `a@x.com (Jane, ` or `Jane <jane@`
 * stay in the field.
 */
export function endsWithCommittableSeparator(text: string): boolean {
  if (!/[,;\s]$/.test(text) || text.trim().length === 0) return false;
  let i = 0;
  while (i < text.length) {
    const ch = text.charAt(i);
    if (ch === '"') {
      const end = closingQuote(text, i);
      if (end < 0) return false;
      i = end + 1;
    } else if (ch === '(') {
      const end = closingParen(text, i);
      if (end < 0) return false;
      i = end + 1;
    } else if (ch === '<') {
      const end = text.indexOf('>', i + 1);
      if (end < 0) return false;
      i = end + 1;
    } else {
      i += 1;
    }
  }
  return true;
}
