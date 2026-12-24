/**
 * Automatic replies form rules (pure; no React Native imports so root vitest/tsc can load it).
 * Mirrors the server contract: src/user-data-store.ts validators (autoReply keys, optional ISO
 * start/end) and src/server.ts auto-reply delivery (internal senders get internalMessage, falling
 * back to externalMessage; outside senders get nothing when externalAudience is 'none', otherwise
 * externalMessage with internalMessage as fallback). Contract check: an enabled reply with only an
 * outside message and audience 'none' still replies to internal senders via that fallback, but
 * never to outside senders, which is what the UI now explains instead of accepting silently.
 */

export type AutoReplyAudienceKey = 'none' | 'contacts' | 'all';

/** Same shape as api-settings AutoReplyPrefs, declared locally to keep this module RN-free. */
export interface AutoReplyValue {
  enabled: boolean;
  start: string | null;
  end: string | null;
  internalMessage: string;
  externalMessage: string;
  externalAudience: AutoReplyAudienceKey;
}

/** Editable form state; start/end text is kept while the range switch is off, but not saved. */
export interface AutoReplyForm {
  enabled: boolean;
  useRange: boolean;
  startText: string;
  endText: string;
  internalMessage: string;
  externalMessage: string;
  audience: AutoReplyAudienceKey;
}

const DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?$/;

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** ISO string -> "YYYY-MM-DD HH:MM" in local time for editing. */
export function toLocalText(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * "YYYY-MM-DD[ HH:MM]" (local) -> ISO, null when empty, undefined when invalid. The parsed date must
 * round-trip to the typed fields, so 2025-02-31, month 13, 24:00 or a skipped DST minute are
 * rejected instead of silently rolling over to another date.
 */
export function fromLocalText(text: string): string | null | undefined {
  const t = text.trim();
  if (!t) return null;
  const m = DATE_TIME_RE.exec(t);
  if (!m) return undefined;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4] ?? 0);
  const minute = Number(m[5] ?? 0);
  const d = new Date(year, month - 1, day, hour, minute);
  if (Number.isNaN(d.getTime())) return undefined;
  if (
    d.getFullYear() !== year ||
    d.getMonth() !== month - 1 ||
    d.getDate() !== day ||
    d.getHours() !== hour ||
    d.getMinutes() !== minute
  ) {
    return undefined;
  }
  return d.toISOString();
}

export function autoReplyFormFromPrefs(current: Partial<AutoReplyValue> | undefined | null): AutoReplyForm {
  const audience = current?.externalAudience;
  return {
    enabled: current?.enabled === true,
    useRange: Boolean(current?.start || current?.end),
    startText: toLocalText(current?.start),
    endText: toLocalText(current?.end),
    internalMessage: typeof current?.internalMessage === 'string' ? current.internalMessage : '',
    externalMessage: typeof current?.externalMessage === 'string' ? current.externalMessage : '',
    audience: audience === 'contacts' || audience === 'all' ? audience : 'none',
  };
}

export function autoReplyFormDirty(initial: AutoReplyForm, form: AutoReplyForm): boolean {
  return (Object.keys(initial) as (keyof AutoReplyForm)[]).some((k) => initial[k] !== form[k]);
}

/** With 'none', the server never replies to outside senders, so the outside message goes unused. */
export function externalMessageUnused(audience: AutoReplyAudienceKey): boolean {
  return audience === 'none';
}

export type AutoReplyValidation = { ok: true; value: AutoReplyValue } | { ok: false; error: string };

export function validateAutoReplyForm(form: AutoReplyForm): AutoReplyValidation {
  let start: string | null = null;
  let end: string | null = null;
  if (form.useRange) {
    const s = fromLocalText(form.startText);
    if (s === undefined) {
      return { ok: false, error: 'Check the start time. Enter a real date as YYYY-MM-DD or YYYY-MM-DD HH:MM.' };
    }
    const e = fromLocalText(form.endText);
    if (e === undefined) {
      return { ok: false, error: 'Check the end time. Enter a real date as YYYY-MM-DD or YYYY-MM-DD HH:MM.' };
    }
    if (s && e && Date.parse(e) <= Date.parse(s)) {
      return { ok: false, error: 'The end time must be after the start time.' };
    }
    start = s;
    end = e;
  }
  const hasInternal = form.internalMessage.trim().length > 0;
  const hasExternal = form.externalMessage.trim().length > 0;
  if (form.enabled && !hasInternal && !hasExternal) {
    return { ok: false, error: 'Write a reply message before turning automatic replies on.' };
  }
  if (form.enabled && form.audience === 'none' && !hasInternal && hasExternal) {
    return {
      ok: false,
      error:
        'People outside your organization get no reply while "No one outside" is selected. ' +
        'Choose who outside gets replies, or write a message for people in your organization.',
    };
  }
  // Messages are saved exactly as typed, even when not used by the current audience, so switching
  // the audience later does not lose them.
  return {
    ok: true,
    value: {
      enabled: form.enabled,
      start,
      end,
      internalMessage: form.internalMessage,
      externalMessage: form.externalMessage,
      externalAudience: form.audience,
    },
  };
}
