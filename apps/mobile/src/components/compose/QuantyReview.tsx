import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { Check } from 'lucide-react-native';
import { makeStyles, useTheme } from '../../theme/ThemeProvider';
import { radii, spacing, typography } from '../../theme/spacing';
import {
  archiveQuantyCleanup, createQuantyMeeting, type QuantyChatSource, type QuantyCleanupCandidate,
  type QuantyCleanupResult,
} from '../../lib/api-ai';
import { notifyCalendarChanged } from '../../lib/api-calendar';
import { createDraft } from '../../lib/api-compose';
import { listFiles, type FileItem } from '../../lib/api-files';
import { moveThread } from '../../lib/api-mail';
import { listAllContacts, listPeopleSuggestions } from '../../lib/api-people';
import { MAX_ATTACHMENT_BYTES } from '../../lib/compose-drafts';
import { formatBytes, formatMailDate } from '../../lib/mail-utils';
import { deviceTimeZone } from '../../lib/quanty-chat';
import {
  fileReply, meetingContacts, restoreArchived, reviewMeeting, type MeetingContact, type MeetingFields, type ReplyHeaders,
} from '../../lib/quanty-actions';
import type { ComposeParams } from '../../screens/ComposeScreen';

function Action({ label, onPress, disabled }: { label: string; onPress: () => void; disabled?: boolean }) {
  const styles = useStyles();
  return (
    <TouchableOpacity style={[styles.action, disabled && styles.disabled]} accessibilityRole="button"
      accessibilityState={{ disabled: !!disabled }} disabled={disabled} onPress={onPress}>
      <Text style={styles.actionLabel}>{label}</Text>
    </TouchableOpacity>
  );
}

export function CleanupReview({ candidates, approvalId }: {
  candidates: QuantyCleanupCandidate[]; approvalId: string;
}) {
  const styles = useStyles();
  const { colors } = useTheme();
  const [selected, setSelected] = useState<string[]>([]);
  const [result, setResult] = useState<QuantyCleanupResult | null>(null);
  const [remaining, setRemaining] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const locked = useRef(false);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  const archive = async () => {
    if (locked.current || result || !selected.length) return;
    const threadIds = candidates.filter((row) => selected.includes(row.threadId)).map((row) => row.threadId);
    if (threadIds.length !== selected.length) return;
    locked.current = true;
    setBusy(true);
    try {
      const verified = await archiveQuantyCleanup({ approvalId, threadIds });
      if (!active.current) return;
      setRemaining(verified.archived);
      setResult(verified);
    } catch {
      if (active.current) setError('Could not confirm the archive. Check your inbox and request a new preview.');
    } finally {
      if (active.current) setBusy(false);
      locked.current = false;
    }
  };

  const undo = async () => {
    if (locked.current || !remaining.length) return;
    locked.current = true;
    setError('');
    setBusy(true);
    const failed = await restoreArchived(remaining, moveThread, () => active.current);
    if (!active.current) return;
    setRemaining(failed);
    if (failed.length) setError(`Could not confirm ${failed.length} restored. Retry Undo for those threads.`);
    setBusy(false);
    locked.current = false;
  };

  return (
    <View style={styles.card}>
      {result ? (
        <>
          <Text accessibilityLiveRegion="polite" style={styles.title}>
            Archived {result.archived.length} · Skipped {result.skipped.length} · Restored {result.archived.length - remaining.length}
          </Text>
          {candidates.filter((row) => result.skipped.includes(row.threadId)).map((row) => (
            <Text key={row.threadId} style={styles.note} numberOfLines={2}>Skipped: {row.subject || '(No subject)'} · {row.sender}</Text>
          ))}
          {remaining.length ? <Action label={busy ? 'Restoring…' : `Undo archive (${remaining.length})`} disabled={busy} onPress={undo} /> : null}
        </>
      ) : !error ? (
        <>
          <Text style={styles.title}>Review promotions</Text>
          <Text style={styles.note}>Select threads to move to Archive. This preview expires in 10 minutes.</Text>
          {candidates.map(({ threadId, subject, sender, lastMessageAt }) => {
            const checked = selected.includes(threadId);
            return (
              <TouchableOpacity key={threadId} style={styles.row} accessibilityRole="checkbox" disabled={busy}
                accessibilityState={{ checked, disabled: busy }} onPress={() => setSelected((prev) => prev.includes(threadId)
                  ? prev.filter((id) => id !== threadId) : [...prev, threadId])}>
                <View style={[styles.box, checked && styles.checked]}>{checked ? <Check size={15} color={colors.onBrand} /> : null}</View>
                <View style={styles.detail}>
                  <Text numberOfLines={2} style={styles.label}>{subject || '(No subject)'}</Text>
                  <Text numberOfLines={1} style={styles.note}>{sender} · {formatMailDate(lastMessageAt)}</Text>
                </View>
              </TouchableOpacity>
            );
          })}
          <Action label={busy ? 'Archiving…' : `Archive ${selected.length} selected`} disabled={busy || !selected.length} onPress={archive} />
        </>
      ) : null}
      {error ? <Text style={styles.error} accessibilityLiveRegion="polite">{error}</Text> : null}
    </View>
  );
}

/** Ignore both stale results and stale errors when a query changes or its review unmounts. */
function usePicker<T>(query: string, load: (q: string) => Promise<T[]>) {
  const [items, setItems] = useState<T[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setFailed(false);
    setItems([]);
    const timer = setTimeout(() => {
      void load(query).then((rows) => {
        if (active) setItems(rows);
      }).catch(() => {
        if (active) setFailed(true);
      }).finally(() => {
        if (active) setLoading(false);
      });
    }, 250);
    return () => { active = false; clearTimeout(timer); };
  }, [query, load, attempt]);
  return { items, loading, failed, retry: () => setAttempt((n) => n + 1) };
}

async function findFiles(q: string) {
  const { files } = await listFiles({ q, limit: 50 });
  return files.filter((file) => file.hasContent === true && file.id && file.filename);
}

export function FileReplyReview({ headers, sources, body, onCompose }: {
  headers: ReplyHeaders; sources: QuantyChatSource[]; body: string; onCompose: (params: ComposeParams) => void;
}) {
  const styles = useStyles();
  const { colors } = useTheme();
  const [query, setQuery] = useState(sources.find((s) => s.kind === 'file' && s.hasContent)?.title ?? '');
  const { items, loading, failed, retry } = usePicker(query, findFiles);
  const open = (file: FileItem) => {
    const params = fileReply(headers, file, body);
    if (params) onCompose(params);
  };
  return (
    <View style={styles.card}>
      <Text style={styles.title}>Choose a file for your reply</Text>
      <Text style={styles.label} numberOfLines={2}>{headers.subject}</Text>
      <Text style={styles.note}>To: {headers.to.join(', ')} · Review in Compose before sending.</Text>
      <TextInput value={query} onChangeText={setQuery} style={styles.field} placeholder="Search Files"
        accessibilityLabel="Search Files" placeholderTextColor={colors.muted} autoCapitalize="none" />
      {loading ? <ActivityIndicator color={colors.brand} /> : failed ? (
        <Action label="Could not load files. Retry" onPress={retry} />
      ) : !items.length ? <Text style={styles.note}>No downloadable matches. Try another file name.</Text> : null}
      {items.slice(0, 8).map((file) => {
        const tooLarge = file.sizeBytes > MAX_ATTACHMENT_BYTES;
        return (
          <TouchableOpacity key={file.id} style={styles.row} onPress={() => open(file)} disabled={tooLarge}
            accessibilityRole="button" accessibilityState={{ disabled: tooLarge }} accessibilityLabel={`Reply with ${file.filename}`}>
            <View style={styles.detail}>
              <Text numberOfLines={2} style={styles.label}>{file.filename}</Text>
              <Text numberOfLines={1} style={styles.note}>{formatBytes(file.sizeBytes)} · {file.subject}</Text>
            </View>
            <Text style={tooLarge ? styles.error : styles.link}>{tooLarge ? 'Over 20 MiB' : 'Attach'}</Text>
          </TouchableOpacity>
        );
      })}
    </View>
  );
}

async function findContacts(q: string): Promise<MeetingContact[]> {
  const [saved, suggested] = await Promise.allSettled([listAllContacts({ q }), listPeopleSuggestions(q)]);
  if (saved.status === 'rejected' && suggested.status === 'rejected') throw new Error('Contacts unavailable');
  return [
    ...(saved.status === 'fulfilled' ? saved.value.flatMap((c) =>
      (c.emails ?? []).map(({ address }) => ({ name: c.displayName, email: address }))) : []),
    ...(suggested.status === 'fulfilled' ? suggested.value : []),
  ];
}

function ContactPicker({ sources, onPick }: { sources: QuantyChatSource[]; onPick: (c: MeetingContact) => void }) {
  const styles = useStyles();
  const { colors } = useTheme();
  const [query, setQuery] = useState('');
  const { items, loading, failed, retry } = usePicker(query, findContacts);
  const matches = meetingContacts([
    ...sources.flatMap((s) => s.kind === 'person' && s.email ? [{ name: s.title, email: s.email }] : []),
    ...items,
  ], query);
  return (
    <View style={styles.fields}>
      <TextInput value={query} onChangeText={setQuery} style={styles.field} autoCapitalize="none"
        accessibilityLabel="Search people" placeholder="Search people" placeholderTextColor={colors.muted} />
      {loading ? <ActivityIndicator color={colors.brand} /> : failed ? <Action label="Could not load contacts. Retry" onPress={retry} />
        : !matches.length ? <Text style={styles.note}>No matching contacts with an email address.</Text> : null}
      {matches.slice(0, 6).map((contact) => (
        <TouchableOpacity style={styles.row} key={contact.email} accessibilityRole="button" onPress={() => onPick(contact)}>
          <View style={styles.detail}>
            {contact.name ? <Text style={styles.label}>{contact.name}</Text> : null}
            <Text style={styles.link}>{contact.email}</Text>
          </View>
        </TouchableOpacity>
      ))}
    </View>
  );
}

export function MeetingReview({ accountId, sources, onEvent, onCompose }: {
  accountId?: string; sources: QuantyChatSource[]; onEvent?: (id: string, start?: string) => void;
  onCompose?: (params: ComposeParams) => void;
}) {
  const styles = useStyles();
  const { colors } = useTheme();
  const [fields, setFields] = useState<MeetingFields>({ title: '', date: '', time: '', duration: '' });
  const [contact, setContact] = useState<MeetingContact | null>(null);
  const [picking, setPicking] = useState(false);
  const [created, setCreated] = useState<{ id: string; start: string; timeZone: string } | null>(null);
  const [body, setBody] = useState('');
  const [draftId, setDraftId] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const [zone, setZone] = useState(deviceTimeZone);
  const event = reviewMeeting(fields, zone);

  const create = async () => {
    if (!event || locked.current || created) return;
    const currentZone = deviceTimeZone();
    if (event.timeZone !== currentZone || reviewMeeting(fields, currentZone)?.start !== event.start) {
      setZone(currentZone);
      setError('Your time zone changed. Review the time again.');
      return;
    }
    locked.current = true;
    setError('');
    setBusy(true);
    try {
      const made = await createQuantyMeeting(event, contact ? [contact] : [], accountId);
      setCreated({ id: made.eventId, start: event.start, timeZone: event.timeZone });
      setPicking(false);
      setBody(`Can we meet for ${event.title} on ${fields.date} at ${fields.time} (${event.timeZone}) for ${fields.duration} minutes?`);
      // The server saved the attendee on the event and wrote an editable draft. Nothing was sent.
      if (made.invitationDraftId) setDraftId(made.invitationDraftId);
      else if (made.invitationDraftError) setError(`Event saved. ${made.invitationDraftError} Save the invitation draft below.`);
      notifyCalendarChanged();
    } catch {
      setError('Could not confirm this event. Check your calendar before trying again.');
    } finally {
      locked.current = false;
      setBusy(false);
    }
  };

  const saveInvitation = async () => {
    if (!created || !contact || !body.trim() || locked.current || draftId) return;
    locked.current = true;
    setBusy(true);
    setError('');
    try {
      const draft = await createDraft({ accountId, to: [contact.email], cc: [], bcc: [], subject: fields.title.trim(), body });
      setDraftId(draft.draftId);
    } catch {
      setError('Could not confirm the invitation draft. Check Drafts before trying again.');
    } finally {
      locked.current = false;
      setBusy(false);
    }
  };

  const field = (name: keyof MeetingFields, label: string, maxLength: number) => (
    <TextInput value={fields[name]} editable={!busy} style={styles.field} placeholder={label} accessibilityLabel={label}
      placeholderTextColor={colors.muted} maxLength={maxLength} autoCorrect={false}
      keyboardType={name === 'duration' ? 'number-pad' : 'default'}
      onChangeText={(value: string) => setFields((prev) => ({ ...prev, [name]: value }))} />
  );
  return (
    <View style={styles.card}>
      <Text style={styles.title}>{created ? (contact && draftId ? 'Event created · Invitation not sent' : 'Event created · Only on your calendar') : 'Review meeting'}</Text>
      {created ? (
        <>
          <Text style={styles.label}>{fields.title} · {fields.date} {fields.time} ({created.timeZone}) · {fields.duration} min</Text>
          {onEvent ? <Action label="Open event" onPress={() => onEvent(created.id, created.start)} /> : null}
        </>
      ) : (
        <>
          {field('title', 'Meeting title', 200)}
          <Text style={styles.note}>Date and 24-hour time · {zone ?? 'Device time zone unavailable'}</Text>
          {field('date', 'Date (YYYY-MM-DD)', 10)}
          {field('time', 'Time (HH:mm)', 5)}
          {field('duration', 'Duration in minutes (1–1440)', 4)}
          {event ? <Text style={styles.label}>{fields.date} at {fields.time} · {fields.duration} min · {zone}</Text>
            : <Text style={styles.note}>Enter a title, valid date, time and duration.</Text>}
        </>
      )}
      <Text style={styles.note}>No invitations are sent. A chosen contact is saved as an attendee and gets an editable email draft that you review and send yourself.</Text>
      {draftId ? (
        <>
          <Text style={styles.label} accessibilityLiveRegion="polite">Invitation saved to Drafts. Not sent.</Text>
          {onCompose ? <Action label="Edit saved draft" onPress={() => onCompose({ draftId, accountId })} /> : null}
        </>
      ) : (
        <>
          <TouchableOpacity style={styles.row} disabled={busy} onPress={() => setPicking((open) => !open)} accessibilityRole="button">
            <Text style={styles.link}>{picking ? 'Close contact picker' : contact ? `To: ${contact.email} · Change` : 'Choose a contact (optional)'}</Text>
          </TouchableOpacity>
          {picking ? <ContactPicker sources={sources} onPick={(c) => { setContact(c); setPicking(false); }} /> : null}
          {!created ? <Action label={busy ? 'Creating…' : contact ? 'Create event and invitation draft' : 'Create event for me only'} disabled={busy || !event} onPress={create} />
            : contact && !picking ? (
              <>
                <TextInput multiline value={body} editable={!busy} style={[styles.field, styles.invitation]} onChangeText={setBody}
                  accessibilityLabel="Invitation text" placeholder="Invitation text" placeholderTextColor={colors.muted} />
                <Action label={busy ? 'Saving…' : 'Save invitation draft'} disabled={!body.trim() || busy} onPress={saveInvitation} />
              </>
            ) : null}
        </>
      )}
      {error ? <Text style={styles.error} accessibilityLiveRegion="polite">{error}</Text> : null}
    </View>
  );
}

const useStyles = makeStyles((colors) => ({
  card: {
    width: '100%', padding: spacing.md, gap: spacing.sm, borderRadius: radii.lg, borderWidth: 1,
    borderColor: colors.border, backgroundColor: colors.surfaceElevated,
  },
  title: { color: colors.text, fontSize: typography.fontSizes.base, fontWeight: typography.fontWeights.semibold },
  note: { color: colors.textSecondary, fontSize: typography.fontSizes.sm, lineHeight: typography.lineHeights.sm },
  label: { color: colors.text, fontSize: typography.fontSizes.sm, fontWeight: typography.fontWeights.medium },
  link: { color: colors.accent, fontSize: typography.fontSizes.sm, fontWeight: typography.fontWeights.semibold },
  error: { color: colors.danger, fontSize: typography.fontSizes.sm },
  row: { flexDirection: 'row', alignItems: 'center', minHeight: 44, gap: spacing.sm, paddingVertical: spacing.xs },
  detail: { flex: 1, gap: spacing.xxs },
  box: { width: 22, height: 22, borderRadius: radii.sm, borderWidth: 1, borderColor: colors.muted, alignItems: 'center', justifyContent: 'center' },
  checked: { backgroundColor: colors.brand, borderColor: colors.brand },
  action: { backgroundColor: colors.brand, minHeight: 44, justifyContent: 'center', alignItems: 'center', borderRadius: radii.md, paddingHorizontal: spacing.sm },
  actionLabel: { color: colors.onBrand, fontWeight: typography.fontWeights.semibold, fontSize: typography.fontSizes.sm },
  disabled: { opacity: 0.5 },
  fields: { gap: spacing.xs },
  field: {
    minHeight: 44, backgroundColor: colors.background, borderWidth: 1, borderColor: colors.border,
    color: colors.text, borderRadius: radii.md, padding: spacing.sm, fontSize: typography.fontSizes.base,
  },
  invitation: { minHeight: 100, textAlignVertical: 'top' },
}));
