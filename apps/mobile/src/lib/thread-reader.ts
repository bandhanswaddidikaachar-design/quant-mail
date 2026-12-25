/**
 * QuantMail Mobile - thread reader rules (Wave 63).
 * Pure helpers (no React Native imports) so vitest can load them.
 *
 * Patterns (see NOTES.md for the Mobbin screens):
 *  - older messages collapse to a one-line sender + snippet card; the latest and any unread message start open;
 *  - every expanded message has its own Reply, and its own Reply all / Forward through a menu;
 *  - quoted history ("On ... wrote:" / "> ...") is folded behind a "Show quoted text" control.
 */

export interface ExpandItem {
  key: string;
  unread?: boolean;
}

/** Keys that start expanded: the latest message plus every unread one. */
export function initialExpandedKeys(items: ExpandItem[]): Set<string> {
  const open = new Set<string>();
  items.forEach((item, index) => {
    if (index === items.length - 1 || item.unread === true) open.add(item.key);
  });
  return open;
}

/** Expanded state: an explicit user choice wins, otherwise the default set decides. */
export function isExpanded(key: string, overrides: Record<string, boolean>, defaults: Set<string>): boolean {
  const explicit = overrides[key];
  return explicit === undefined ? defaults.has(key) : explicit;
}

export function toggledOverrides(
  key: string,
  overrides: Record<string, boolean>,
  defaults: Set<string>,
): Record<string, boolean> {
  return { ...overrides, [key]: !isExpanded(key, overrides, defaults) };
}

/** Expand or collapse every message at once. */
export function overridesForAll(keys: string[], expanded: boolean): Record<string, boolean> {
  const next: Record<string, boolean> = {};
  for (const key of keys) next[key] = expanded;
  return next;
}

const FOLDER_NAMES: Record<string, string> = {
  INBOX: 'Inbox',
  SENT: 'Sent',
  DRAFTS: 'Drafts',
  SNOOZED: 'Snoozed',
  SCHEDULED: 'Scheduled',
  ARCHIVE: 'Archive',
  SPAM: 'Spam',
  TRASH: 'Trash',
};

/** Human folder name for the chip under the subject ("ARCHIVE" -> "Archive"). Unknown values are title-cased. */
export function folderDisplayName(folder: unknown): string {
  const raw = typeof folder === 'string' ? folder.trim() : '';
  if (!raw) return 'Mail';
  const known = FOLDER_NAMES[raw.toUpperCase()];
  if (known) return known;
  const words = raw.replace(/[_-]+/g, ' ').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * Bottom padding for the message list so the floating Reply dock never covers the last message.
 * Uses the measured dock height (which already includes the bottom inset); before the first layout
 * it falls back to the old fixed estimates (136 with quick replies, 88 without) plus the inset.
 */
export function contentBottomPadding(measuredDock: number, bottomInset: number, hasSuggestions: boolean): number {
  const inset = Number.isFinite(bottomInset) && bottomInset > 0 ? bottomInset : 0;
  if (Number.isFinite(measuredDock) && measuredDock > 0) return Math.ceil(measuredDock) + 12;
  return inset + (hasSuggestions ? 136 : 88);
}

// ---------------------------------------------------------------------------
// Per-message reply / reply all / forward
// ---------------------------------------------------------------------------

export type ComposeMode = 'reply' | 'replyAll' | 'forward';

/** What the composer needs from the message being answered (already resolved from the raw message). */
export interface ReplySource {
  messageId?: string | null;
  references?: string[] | null;
  sender: string;
  to: string[];
  cc: string[];
  /** Quoted body for Forward ("On ... wrote:" + "> " lines). */
  quoted: string;
}

export interface ReplyContext {
  threadId: string;
  subject: string;
  accountId?: string | null;
  /** The user's own addresses; never put back into To/Cc on Reply all. */
  selfAddresses: string[];
}

export interface ComposeParams {
  threadId: string;
  accountId?: string;
  inReplyTo?: string;
  subject: string;
  references: string[];
  mode: ComposeMode;
  to: string[];
  cc?: string[];
  body?: string;
}

function prefixed(subject: string, prefix: 'Re' | 'Fwd'): string {
  const text = (subject ?? '').trim();
  const pattern = new RegExp(`^\\s*${prefix}\\s*:`, 'i');
  if (!text) return `${prefix}:`;
  return pattern.test(text) ? text : `${prefix}: ${text}`;
}

function lower(value: string): string {
  return value.trim().toLowerCase();
}

/** Trimmed addresses without blanks or case-insensitive duplicates, first spelling kept. */
function uniqueAddresses(list: ReadonlyArray<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list ?? []) {
    const address = (raw ?? '').trim();
    const key = address.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(address);
  }
  return out;
}

/** Compose params for answering one specific message of the thread (not always the last one). */
export function composeParamsFor(
  mode: ComposeMode,
  source: ReplySource,
  context: ReplyContext,
  replyBody?: string,
): ComposeParams {
  const messageId = typeof source.messageId === 'string' && source.messageId.trim() ? source.messageId.trim() : undefined;
  const references = [...(source.references ?? []), ...(messageId ? [messageId] : [])].filter(
    (ref, index, all) => typeof ref === 'string' && ref.length > 0 && all.indexOf(ref) === index,
  );
  const base: ComposeParams = {
    threadId: context.threadId,
    ...(context.accountId ? { accountId: context.accountId } : {}),
    ...(messageId ? { inReplyTo: messageId } : {}),
    subject: prefixed(context.subject, mode === 'forward' ? 'Fwd' : 'Re'),
    references,
    mode,
    to: [],
  };
  if (mode === 'forward') return { ...base, body: source.quoted };

  const sender = source.sender.trim();
  const self = new Set(context.selfAddresses.map(lower).filter(Boolean));
  const senderIsSelf = sender !== '' && self.has(lower(sender));
  // Replying to your own message goes to its recipients, as mail clients do. Duplicates (including
  // case-only differences) and the user's own addresses never reach the composer.
  const primary = senderIsSelf ? uniqueAddresses(source.to).filter((a) => !self.has(lower(a))) : sender ? [sender] : [];

  if (mode === 'replyAll') {
    const taken = new Set(primary.map(lower));
    const cc: string[] = [];
    for (const address of [...source.to, ...source.cc]) {
      const key = lower(address);
      if (!key || self.has(key) || taken.has(key)) continue;
      taken.add(key);
      cc.push(address.trim());
    }
    return { ...base, to: primary, cc };
  }
  return { ...base, to: primary.slice(0, senderIsSelf ? primary.length : 1), ...(replyBody ? { body: replyBody } : {}) };
}

/**
 * Gmail-style one-line recipient summary shown under the sender ("to me", "to me, ana@x.com +2").
 * The user's own address collapses to "me" and comes first, duplicates are dropped, and at most
 * two entries are named. Full lists stay behind the details toggle, so nothing is hidden for good.
 */
export function recipientSummary(to: string[], cc: string[], selfAddresses: string[]): string {
  const self = new Set(selfAddresses.map(lower).filter(Boolean));
  const seen = new Set<string>();
  const names: string[] = [];
  let includesMe = false;
  for (const raw of [...(to ?? []), ...(cc ?? [])]) {
    const address = (raw ?? '').trim();
    const key = lower(address);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (self.has(key)) includesMe = true;
    else names.push(address);
  }
  const ordered = includesMe ? ['me', ...names] : names;
  if (ordered.length === 0) return 'to undisclosed recipients';
  const shown = ordered.slice(0, 2);
  const rest = ordered.length - shown.length;
  return `to ${shown.join(', ')}${rest > 0 ? ` +${rest}` : ''}`;
}

/**
 * True when the message involves more than one distinct person other than the user (sender, To and Cc,
 * ignoring the user's own addresses and duplicates), which is when Gmail shows Reply all. This also
 * covers a message the user sent to several people with no Cc: Reply all then addresses all of them
 * in To, and Reply would address them too, so the composer is valid either way.
 */
export function offersReplyAll(source: ReplySource, context: ReplyContext): boolean {
  const self = new Set(context.selfAddresses.map(lower).filter(Boolean));
  const others = uniqueAddresses([source.sender, ...(source.to ?? []), ...(source.cc ?? [])]).filter(
    (address) => !self.has(lower(address)),
  );
  return others.length > 1;
}

// ---------------------------------------------------------------------------
// Quoted history folding
// ---------------------------------------------------------------------------

const WROTE_LINE = /^\s*(on\b.{0,240}\bwrote:?|-{2,}\s*original message\s*-{2,})\s*$/i;
/** Forwarded mail is content the user needs to read, so it is never folded. */
const FORWARD_MARKER = /(-{2,}\s*forwarded message\s*-{2,}|begin forwarded message:?|forwarded message:)/i;

/** True when the message carries a forwarded block (Gmail, Apple Mail, Outlook markers). */
export function hasForwardMarker(text: string | null | undefined): boolean {
  return FORWARD_MARKER.test(text ?? '');
}

/**
 * Splits plain text into the new part and the quoted history. The history starts at the first
 * "On ... wrote:" / "-----Original Message-----" line, or at the first run of "> " lines.
 * Returns quoted '' when nothing is quoted, when the message is a forward, or when folding would
 * hide the whole message. A bare "From:" line is not a marker (it is ordinary text far too often).
 */
export function splitPlainQuoted(text: string): { visible: string; quoted: string } {
  const source = text ?? '';
  if (hasForwardMarker(source)) return { visible: source, quoted: '' };
  const lines = source.split(/\r?\n/);
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (WROTE_LINE.test(line) && i + 1 < lines.length) {
      start = i;
      break;
    }
    if (/^\s*>/.test(line)) {
      start = i;
      break;
    }
  }
  if (start <= 0) return { visible: source, quoted: '' };
  const visible = lines.slice(0, start).join('\n').replace(/\s+$/, '');
  if (!visible.trim()) return { visible: source, quoted: '' };
  return { visible, quoted: lines.slice(start).join('\n') };
}

export interface QuoteBlockLike {
  quote: boolean;
  text: string;
}

/**
 * Index of the first block of the trailing quoted history in a parsed HTML body, or -1.
 * The history is the last blockquote run plus an "On ... wrote:" paragraph right before it,
 * and only counts when real content stays visible above it.
 */
export function quotedTailIndex(blocks: QuoteBlockLike[]): number {
  if (blocks.some((block) => hasForwardMarker(block.text))) return -1;
  let start = blocks.length;
  while (start > 0 && (blocks[start - 1]?.quote === true || (blocks[start - 1]?.text ?? '').trim() === '')) start -= 1;
  if (start === blocks.length) return -1;
  if (!blocks.slice(start).some((block) => block.quote)) return -1;
  const header = blocks[start - 1];
  if (header && !header.quote && WROTE_LINE.test(header.text.trim())) start -= 1;
  const hasVisible = blocks.slice(0, start).some((block) => block.text.trim().length > 0);
  return hasVisible ? start : -1;
}
