import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';
import {
  AlertTriangle,
  Calendar,
  Check,
  ChevronDown,
  Clock,
  FileText,
  Paperclip,
  SquarePen,
  Send,
  Sparkles,
  X,
  XCircle,
} from 'lucide-react-native';
import { ThemeColors, makeStyles, useTheme } from '../theme/ThemeProvider';
import { radii, spacing, typography } from '../theme/spacing';
import { Account, AiAssistRequest, EmailTemplateSnippet } from '../types';
import { apiClient } from '../lib/api-client';
import {
  AvailabilitySlot,
  cancelScheduledSend,
  createDraft,
  deleteDraft,
  describeComposeError,
  fetchFreeSlots,
  getDraft,
  isNotFoundError,
  isUndoTooLateError,
  listTemplates,
  readUndoSendSeconds,
  searchContacts,
  sendJobFailureMessage,
  sendMail,
  undoPendingSend,
  undoSendParam,
  updateDraft,
  waitForSendJob,
} from '../lib/api-compose';
import { readCachedPrefs } from '../lib/api-settings';
import { fileContentSource, getFile } from '../lib/api-files';
import { AttachmentError, attachmentPayload, saveComposeDraft, stageAttachment, stageReplyFiles } from '../lib/compose-drafts';
import { storage } from '../lib/storage';
import { countOutbox, enqueueOutboxItem, isOfflineError } from '../lib/offline-cache';
import type { SendMailRequest } from '../lib/api-compose';
import {
  ccListOf,
  errorMessage,
  formatScheduledAt,
  isValidEmail,
  quoteMessage,
  recipientListOf,
  rn,
  senderAddressOf,
  subjectWithPrefix,
  threadMessages,
} from '../lib/mail-utils';
import { AttachmentChips } from '../components/compose/AttachmentChips';
import { ComposeSheet } from '../components/compose/ComposeSheet';
import { FormattingToolbar } from '../components/compose/FormattingToolbar';
import { RecipientField, splitAddresses, uniqueAddresses } from '../components/compose/RecipientField';
import { ScheduleSheet } from '../components/compose/ScheduleSheet';
import {
  MAX_ATTACHMENT_BYTES,
  StagedAttachment,
  readUriAsBase64,
} from '../components/compose/attachments';
import {
  EditResult,
  InlineKind,
  ListKind,
  activeFormats,
  continueList,
  insertLink,
  markdownToHtml,
  markdownToPlain,
  toggleInline,
  toggleList,
} from '../components/compose/markdown';

export interface ComposeParams {
  threadId?: string;
  inReplyTo?: string;
  subject?: string;
  to?: string[];
  cc?: string[];
  body?: string;
  references?: string[];
  /** Opaque Files ids only. Download bytes into local staged state, never navigation. */
  fileIds?: string[];
  mode?: 'reply' | 'replyAll' | 'forward';
  /** Reopen an existing server draft. */
  draftId?: string;
  /** Preselect the From account. */
  accountId?: string;
}

export interface ComposeScreenProps {
  navigation: { goBack: () => void };
  route?: { params?: ComposeParams };
}

type WireAction = 'reply_suggestions' | 'summary' | 'rewrite';

interface WireAssistResult {
  suggestions?: string[];
  summary?: string;
  rewritten?: string;
  keyPoints?: string[];
  actionItems?: string[];
  result?: string;
}

interface ComposeSnapshot {
  accounts: Account[];
  account: Account | null;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  staged: StagedAttachment[];
}

interface ToastState {
  message: string;
  jobId?: string;
  /** Pending send inside the undo window: compose stays open until this ends. */
  pending?: boolean;
  /** Epoch ms when the pending send goes out. */
  sendAtMs?: number;
}

type DraftStatus = 'idle' | 'saving' | 'saved' | 'error';

const AUTOSAVE_DELAY_MS = 1500;

export function ComposeScreen(props: ComposeScreenProps): React.ReactNode {
  const params = props.route?.params;
  // A reused navigation screen must not carry an old draft id, editor contents or downloads across targets.
  const key = JSON.stringify([params?.draftId, params?.accountId, params?.threadId, params?.inReplyTo, params?.fileIds]);
  return <ComposeEditor key={key} {...props} />;
}

function ComposeEditor({ navigation, route }: ComposeScreenProps): React.ReactNode {
  const params = useRef(route?.params ?? {}).current;
  const styles = useStyles();
  const { colors } = useTheme();
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [accountsLoaded, setAccountsLoaded] = useState(false);
  const [accountId, setAccountId] = useState<string>(params.accountId ?? '');
  const [draftLoading, setDraftLoading] = useState(Boolean(params.draftId || params.fileIds?.length));
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [templates, setTemplates] = useState<EmailTemplateSnippet[] | null>(null);
  const [templatesError, setTemplatesError] = useState<string | null>(null);
  const [to, setTo] = useState<string[]>(params.to ?? []);
  const [cc, setCc] = useState<string[]>(params.cc ?? []);
  const [bcc, setBcc] = useState<string[]>([]);
  const [toInput, setToInput] = useState('');
  const [ccInput, setCcInput] = useState('');
  const [bccInput, setBccInput] = useState('');
  const [showCcBcc, setShowCcBcc] = useState<boolean>((params.cc?.length ?? 0) > 0);
  const [subject, setSubject] = useState<string>(params.subject ?? '');
  const [body, setBody] = useState<string>(params.body ?? '');
  const [selection, setSelection] = useState({ start: 0, end: 0 });
  const [staged, setStaged] = useState<StagedAttachment[]>([]);
  const [attaching, setAttaching] = useState(false);
  const [scheduledAt, setScheduledAt] = useState<string | null>(null);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [formatOpen, setFormatOpen] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [aiBusy, setAiBusy] = useState<WireAction | null>(null);
  const [aiResult, setAiResult] = useState<WireAssistResult | null>(null);
  const [aiError, setAiError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [queuedOffline, setQueuedOffline] = useState(false);
  const [outboxPending, setOutboxPending] = useState(0);
  const [draftStatus, setDraftStatus] = useState<DraftStatus>('idle');
  const [toast, setToast] = useState<ToastState | null>(null);
  const [importanceHigh, setImportanceHigh] = useState(false);
  const [closeSheetOpen, setCloseSheetOpen] = useState(false);
  const [signature, setSignature] = useState<string>('');
  const [availOpen, setAvailOpen] = useState(false);
  const [slots, setSlots] = useState<AvailabilitySlot[] | null>(null);
  const [slotsError, setSlotsError] = useState<string | null>(null);
  const [pickedSlots, setPickedSlots] = useState<string[]>([]);
  const bodyInputRef = useRef<any>(null);
  const draftIdRef = useRef<string | null>(params.draftId ?? null);
  const undoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const offlineCloseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dirty = useRef(false);
  const closed = useRef(false);
  const mounted = useRef(true);
  const attachmentVersion = useRef(0);
  const savedAttachmentVersion = useRef(0);
  const saveChain = useRef<Promise<unknown>>(Promise.resolve());
  const autosaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hydratedThread = useRef<string | null>(null);
  const draftThreadId = useRef<string | undefined>(params.threadId);
  const replyMeta = useRef<{ inReplyTo?: string; references: string[] }>({
    inReplyTo: params.inReplyTo,
    references: params.references ?? [],
  });

  const activeAccount = useMemo(
    () => (accountId ? accounts.find((account) => account.accountId === accountId) : accounts[0]) ?? null,
    [accounts, accountId],
  );

  const latest = useRef<ComposeSnapshot>({
    accounts,
    account: activeAccount,
    to,
    cc,
    bcc,
    subject,
    body,
    staged,
  });
  latest.current = { accounts, account: activeAccount, to, cc, bcc, subject, body, staged };

  const formats = useMemo(() => activeFormats(body, selection), [body, selection]);

  useEffect(() => {
    mounted.current = true;
    void countOutbox()
      .then((count) => {
        if (mounted.current) setOutboxPending(count);
      })
      .catch(() => undefined);
    return () => {
      mounted.current = false;
      if (autosaveTimer.current) clearTimeout(autosaveTimer.current);
      if (undoTimer.current) clearTimeout(undoTimer.current);
      if (offlineCloseTimer.current) clearTimeout(offlineCloseTimer.current);
    };
  }, []);

  // Gate the editor, autosave and send on the entire draft + file set, never a partial download.
  useEffect(() => {
    const { draftId, fileIds = [] } = params;
    if (!draftId && !fileIds.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    setDraftLoading(true);
    setLoadError(null);
    const hydrate = async () => {
      const draft = draftId ? await getDraft(draftId) : null;
      if (signal.aborted) return;
      const threadId = draft?.threadId ?? params.threadId;
      const inReplyTo = draft?.inReplyTo ?? params.inReplyTo;
      const references = draft?.references.length ? draft.references : params.references ?? [];
      const isReply = threadId || inReplyTo || references.length || params.mode === 'reply' || params.mode === 'replyAll';
      if (fileIds.length && isReply && (!threadId || !inReplyTo || !references.includes(inReplyTo) ||
          !(draft?.accountId || params.accountId) || !(draft?.to ?? params.to)?.length)) {
        throw new AttachmentError('Reply details are incomplete. Open the thread and choose the file again.');
      }
      const files = await stageReplyFiles(draft?.attachments ?? [], fileIds, async (id) => {
        if (signal.aborted) throw new Error('Cancelled');
        return getFile(id);
      }, async (id, remaining) => {
        if (signal.aborted) throw new Error('Cancelled');
        const { uri, headers } = await fileContentSource(id);
        return readUriAsBase64(uri, { headers, remaining, signal });
      });
      if (signal.aborted) return;
      draftIdRef.current = draftId ?? null;
      draftThreadId.current = threadId;
      replyMeta.current = { inReplyTo, references };
      if (draft) {
        setTo(draft.to);
        setCc(draft.cc);
        setBcc(draft.bcc);
        setShowCcBcc(draft.cc.length > 0 || draft.bcc.length > 0);
        setSubject(draft.subject);
        setBody(draft.body);
        if (draft.accountId) setAccountId(draft.accountId);
      }
      savedAttachmentVersion.current = 0;
      attachmentVersion.current = fileIds.length ? 1 : 0;
      dirty.current = fileIds.length > 0;
      setStaged(files);
      setDraftStatus(draft && !fileIds.length ? 'saved' : 'idle');
    };
    void hydrate().catch((cause) => {
      if (signal.aborted) return;
      setLoadError(cause instanceof AttachmentError ? cause.message : fileIds.length
        ? 'Could not load all attachments. Check your connection and retry, or choose another file.'
        : isNotFoundError(cause) ? 'Draft not found. It may have been sent or deleted.' : 'Could not open the draft. Try again.');
    }).finally(() => {
      if (!signal.aborted) setDraftLoading(false);
    });
    return () => controller.abort();
  }, [params.draftId, params.fileIds, loadAttempt]);

  useEffect(() => {
    let cancelled = false;
    Promise.all([apiClient.getAccounts(), storage.getActiveAccountId().catch(() => null)])
      .then(([rows, activeId]) => {
        if (cancelled) return;
        setAccounts(rows);
        const preferred = rows.find((row) => row.accountId === activeId) ?? rows[0];
        setAccountId((current) => current || preferred?.accountId || '');
        setAccountsLoaded(true);
      })
      .catch((cause) => {
        if (cancelled) return;
        setAccountsLoaded(true);
        setSendError(`Accounts unavailable: ${errorMessage(cause)}`);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const threadId = params.threadId;
    // A file reply is already bound to the message at prompt time; do not re-target it to newer mail.
    if (!threadId || params.draftId || params.fileIds?.length || !accountsLoaded || hydratedThread.current === threadId) return;
    hydratedThread.current = threadId;
    apiClient
      .getThread(threadId)
      .then((result) => {
        if (!mounted.current) return;
        const current = latest.current;
        const messages = result.messages && result.messages.length > 0 ? result.messages : threadMessages(result.thread);
        const last = messages[messages.length - 1];
        if (!last) return;
        const forward = params.mode === 'forward';
        if (current.to.length === 0 && !forward) {
          const sender = senderAddressOf(last);
          if (sender) setTo([sender]);
        }
        if (!current.subject) {
          setSubject(subjectWithPrefix(result.thread.subject || params.subject || '', forward ? 'Fwd' : 'Re'));
        }
        if (!current.body.trim()) {
          const quoted = forward ? quoteMessage(last) : `\n${quoteMessage(last)}`;
          setBody(quoted);
          setSelection({ start: 0, end: 0 });
        }
        if (!forward) {
          const priorRefs = Array.isArray(last.references) ? last.references : [];
          replyMeta.current = {
            inReplyTo: replyMeta.current.inReplyTo ?? last.messageId,
            references:
              replyMeta.current.references.length > 0
                ? replyMeta.current.references
                : uniqueAddresses([...priorRefs, last.messageId].filter(Boolean)),
          };
        }
        if (params.mode === 'replyAll') {
          const self = current.accounts.map((account) => account.email.toLowerCase());
          const sender = senderAddressOf(last).toLowerCase();
          const extras = [...recipientListOf(last), ...ccListOf(last)].filter(
            (address) => address && !self.includes(address.toLowerCase()) && address.toLowerCase() !== sender,
          );
          if (extras.length > 0) {
            setCc((existing) => uniqueAddresses([...existing, ...extras]));
            setShowCcBcc(true);
          }
        }
      })
      .catch(() => undefined);
  }, [params.threadId, params.mode, params.subject, params.draftId, params.fileIds, accountsLoaded]);

  // ---------------------------------------------------------------------------
  // Draft persistence (POST/PATCH /v1/mail/drafts)
  // ---------------------------------------------------------------------------

  const enqueue = useCallback(<T,>(task: () => Promise<T>): Promise<T> => {
    const run = saveChain.current.then(task);
    saveChain.current = run.catch(() => undefined);
    return run;
  }, []);

  const persistDraft = useCallback(
    (): Promise<string | null> =>
      enqueue(async () => {
        const snapshot = latest.current;
        const account = snapshot.account;
        if (!account || draftLoading || loadError || attaching) throw new Error('Wait for the account and attachments before saving.');
        const fields = {
          accountId: account.accountId,
          to: snapshot.to,
          cc: snapshot.cc,
          bcc: snapshot.bcc,
          subject: snapshot.subject,
          // Keep markdown in `body` so a reopened draft keeps its formatting.
          body: snapshot.body,
          htmlBody: markdownToHtml(snapshot.body),
          inReplyTo: replyMeta.current.inReplyTo,
          references: replyMeta.current.references,
          threadId: draftThreadId.current,
        };
        const versionAtStart = attachmentVersion.current;
        const attachments = attachmentPayload(snapshot.staged, params.fileIds);
        const changed = versionAtStart !== savedAttachmentVersion.current;
        const input = changed ? { ...fields, attachments } : fields;
        const id = await saveComposeDraft(draftIdRef.current, input, {
          createDraft, updateDraft, onCreated: (createdId) => { draftIdRef.current = createdId; },
        }, attachments);
        savedAttachmentVersion.current = versionAtStart;
        return id;
      }),
    [enqueue, draftLoading, loadError, attaching, params.fileIds],
  );

  const deleteServerDraft = useCallback(async (): Promise<void> => {
    await saveChain.current;
    const id = draftIdRef.current;
    if (!id) return;
    draftIdRef.current = null;
    try {
      await deleteDraft(id);
    } catch {
      // The draft may already be gone; nothing else to clean up.
    }
  }, []);

  const hasContent =
    to.length > 0 ||
    cc.length > 0 ||
    bcc.length > 0 ||
    subject.trim().length > 0 ||
    body.trim().length > 0 ||
    staged.length > 0;

  useEffect(() => {
    if (!dirty.current || closed.current || sending || draftLoading || loadError || attaching || !activeAccount || !hasContent) return;
    if (autosaveTimer.current) clearTimeout(autosaveTimer.current);
    autosaveTimer.current = setTimeout(() => {
      if (closed.current || !mounted.current) return;
      setDraftStatus('saving');
      persistDraft()
        .then(() => {
          if (mounted.current) setDraftStatus('saved');
        })
        .catch(() => {
          if (mounted.current) setDraftStatus('error');
        });
    }, AUTOSAVE_DELAY_MS);
    return () => {
      if (autosaveTimer.current) clearTimeout(autosaveTimer.current);
    };
  }, [to, cc, bcc, subject, body, staged, activeAccount, hasContent, sending, draftLoading, loadError, attaching, persistDraft]);

  // ---------------------------------------------------------------------------
  // Editing helpers
  // ---------------------------------------------------------------------------

  const touch = (): void => {
    dirty.current = true;
  };

  const applyEdit = (result: EditResult): void => {
    touch();
    setBody(result.text);
    setSelection(result.selection);
    bodyInputRef.current?.focus();
  };

  const handleBodyChange = (next: string): void => {
    touch();
    const continued = continueList(body, next);
    if (continued) {
      setBody(continued.text);
      setSelection(continued.selection);
    } else {
      setBody(next);
    }
  };

  const handleInline = (kind: InlineKind): void => applyEdit(toggleInline(body, selection, kind));
  const handleList = (kind: ListKind): void => applyEdit(toggleList(body, selection, kind));

  const handleLinkSubmit = (url: string): boolean => {
    const result = insertLink(body, selection, url);
    if (!result) return false;
    applyEdit(result);
    setLinkOpen(false);
    return true;
  };

  interface PickedAsset {
    uri: string;
    name: string;
    size?: number;
    mimeType?: string;
  }

  const stageAssets = async (assets: PickedAsset[]): Promise<void> => {
    let total = latest.current.staged.reduce((sum, item) => sum + item.sizeBytes, 0);
    const next: StagedAttachment[] = [];
    const rejected: string[] = [];
    for (const asset of assets) {
      const declared = typeof asset.size === 'number' ? asset.size : 0;
      if (total + declared > MAX_ATTACHMENT_BYTES) {
        rejected.push(asset.name);
        continue;
      }
      const contentBase64 = await readUriAsBase64(asset.uri);
      const item = stageAttachment(`${Date.now()}-${next.length}-${asset.name}`, {
        filename: asset.name, contentType: asset.mimeType, contentBase64,
      }, total);
      total += item.sizeBytes;
      next.push(item);
    }
    if (next.length > 0) {
      touch();
      attachmentVersion.current += 1;
      setStaged((current) => [...current, ...next]);
    }
    if (rejected.length > 0) {
      Alert.alert(
        'Attachment too large',
        `Attachments are limited to 20 MB in total. Not added: ${rejected.join(', ')}`,
      );
    }
  };

  const pickMedia = async (source: 'library' | 'camera'): Promise<void> => {
    setAttachMenuOpen(false);
    if (attaching) return;
    setAttaching(true);
    try {
      const permission =
        source === 'camera'
          ? await ImagePicker.requestCameraPermissionsAsync()
          : await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!permission.granted) {
        Alert.alert(
          source === 'camera' ? 'Camera access needed' : 'Photo access needed',
          'Allow access in Settings to attach photos.',
        );
        return;
      }
      const options = { mediaTypes: ['images', 'videos'] as ImagePicker.MediaType[], quality: 0.8 };
      const result =
        source === 'camera'
          ? await ImagePicker.launchCameraAsync(options)
          : await ImagePicker.launchImageLibraryAsync({ ...options, allowsMultipleSelection: true });
      if (result.canceled) return;
      await stageAssets(
        (result.assets ?? []).map((asset, index) => {
          const fallbackExt = asset.type === 'video' ? 'mp4' : 'jpg';
          return {
            uri: asset.uri,
            name: asset.fileName || `photo-${Date.now()}-${index}.${fallbackExt}`,
            size: asset.fileSize,
            mimeType: asset.mimeType ?? (asset.type === 'video' ? 'video/mp4' : 'image/jpeg'),
          };
        }),
      );
    } catch (cause) {
      Alert.alert('Attachment failed', errorMessage(cause));
    } finally {
      if (mounted.current) setAttaching(false);
    }
  };

  const pickFiles = async (): Promise<void> => {
    setAttachMenuOpen(false);
    if (attaching) return;
    setAttaching(true);
    try {
      const result = await DocumentPicker.getDocumentAsync({ multiple: true, copyToCacheDirectory: true });
      if (result.canceled) return;
      await stageAssets(
        (result.assets ?? []).map((asset) => ({
          uri: asset.uri,
          name: asset.name,
          size: asset.size,
          mimeType: asset.mimeType,
        })),
      );
    } catch (cause) {
      Alert.alert('Attachment failed', errorMessage(cause));
    } finally {
      if (mounted.current) setAttaching(false);
    }
  };

  const removeAttachment = (id: string): void => {
    touch();
    attachmentVersion.current += 1;
    setStaged((current) => current.filter((item) => item.id !== id));
  };

  // ---------------------------------------------------------------------------
  // Send, close, discard
  // ---------------------------------------------------------------------------

  const finish = (): void => {
    closed.current = true;
    navigation.goBack();
  };

  const send = async (override?: { skipSubjectCheck?: boolean }): Promise<void> => {
    if (sending || attaching || draftLoading || loadError || closed.current) return;
    const finalTo = uniqueAddresses([...to, ...splitAddresses(toInput)]);
    const finalCc = uniqueAddresses([...cc, ...splitAddresses(ccInput)]);
    const finalBcc = uniqueAddresses([...bcc, ...splitAddresses(bccInput)]);
    const invalid = [...finalTo, ...finalCc, ...finalBcc].filter((address) => !isValidEmail(address));

    if (!activeAccount) {
      setSendError('Connect an account before sending.');
      return;
    }
    if (finalTo.length === 0) {
      setSendError('Add at least one recipient.');
      return;
    }
    if (invalid.length > 0) {
      setSendError(`Fix or remove invalid addresses: ${invalid.join(', ')}`);
      return;
    }
    if (!override?.skipSubjectCheck && subject.trim().length === 0) {
      Alert.alert('Send without a subject?', 'This message has no subject.', [
        { text: 'Go back', style: 'cancel' },
        {
          text: 'Send anyway',
          onPress: () => {
            void send({ skipSubjectCheck: true });
          },
        },
      ]);
      return;
    }

    setTo(finalTo);
    setCc(finalCc);
    setBcc(finalBcc);
    setToInput('');
    setCcInput('');
    setBccInput('');
    latest.current = { ...latest.current, to: finalTo, cc: finalCc, bcc: finalBcc };
    if (autosaveTimer.current) clearTimeout(autosaveTimer.current);
    setSending(true);
    setSendError(null);
    let outboxPayload: SendMailRequest | null = null;

    try {
      await saveChain.current;
      // Server accepts an integer 1..60 and rejects it together with scheduledAt, so the field is
      // omitted for scheduled sends and when the undo window is off (0).
      const undoSeconds = undoSendParam(scheduledAt ? 0 : await readUndoSendSeconds(), scheduledAt);
      const attachments = attachmentPayload(latest.current.staged, params.fileIds);
      const payload: SendMailRequest = {
        accountId: activeAccount.accountId,
        to: finalTo,
        cc: finalCc.length > 0 ? finalCc : undefined,
        bcc: finalBcc.length > 0 ? finalBcc : undefined,
        subject,
        body: markdownToPlain(body),
        htmlBody: markdownToHtml(body),
        inReplyTo: replyMeta.current.inReplyTo,
        references: replyMeta.current.references.length > 0 ? replyMeta.current.references : undefined,
        threadId: draftThreadId.current,
        attachments: attachments.length ? attachments : undefined,
        scheduledAt: scheduledAt ?? undefined,
        undoSendSeconds: undoSeconds,
        importance: importanceHigh ? 'high' : undefined,
      };
      outboxPayload = payload;
      const result = await sendMail(payload);

      closed.current = true;
      if (!mounted.current) return;
      setSending(false);

      const leave = (): void => {
        if (!mounted.current || !closed.current) return;
        // The send contract carries no draftId, so the draft is removed once the send is final.
        void deleteServerDraft();
        navigation.goBack();
      };

      const finalize = (delayMs: number, heldJobId?: string): void => {
        if (undoTimer.current) clearTimeout(undoTimer.current);
        undoTimer.current = setTimeout(() => {
          undoTimer.current = null;
          if (!mounted.current || !closed.current) return;
          if (!heldJobId) {
            leave();
            return;
          }
          // The held message is dispatched in the background; a failure there (e.g. too large for
          // external delivery) would otherwise be silent and the content lost. Keep the screen open.
          setToast({ message: 'Sending' });
          void waitForSendJob(heldJobId).then((state) => {
            if (!mounted.current || !closed.current) return;
            if (state?.status === 'FAILED') {
              closed.current = false;
              dirty.current = true;
              attachmentVersion.current += 1;
              setToast(null);
              setSendError(sendJobFailureMessage(state.error));
              return;
            }
            leave();
          });
        }, Math.max(0, delayMs));
      };

      if (result.status === 'pending' && result.jobId) {
        const parsed = result.sendAt ? Date.parse(result.sendAt) : NaN;
        const sendAtMs = Number.isFinite(parsed) ? parsed : Date.now() + (undoSeconds ?? 0) * 1000;
        setToast({ message: 'Sending', jobId: result.jobId, pending: true, sendAtMs });
        finalize(sendAtMs - Date.now() + 1200, result.jobId);
      } else if (result.status === 'scheduled' || scheduledAt) {
        setToast({
          message: `Email scheduled for ${formatScheduledAt(result.sendAt ?? scheduledAt ?? '')}`,
          jobId: result.jobId,
        });
        finalize(3500);
      } else {
        setToast({ message: 'Email sent' });
        finalize(900);
      }
    } catch (cause) {
      if (!mounted.current) return;
      setSending(false);
      if (outboxPayload && isOfflineError(cause)) {
        try {
          await enqueueOutboxItem(outboxPayload);
          if (!mounted.current) return;
          closed.current = true;
          dirty.current = false;
          setSendError(null);
          setQueuedOffline(true);
          void countOutbox()
            .then((count) => {
              if (mounted.current) setOutboxPending(count);
            })
            .catch(() => setOutboxPending((current) => current + 1));
          setToast({ message: 'Saved to outbox — will send when back online' });
          // The full message is safe in the outbox; a lingering autosaved draft is not needed.
          void deleteServerDraft();
          if (offlineCloseTimer.current) clearTimeout(offlineCloseTimer.current);
          offlineCloseTimer.current = setTimeout(() => {
            offlineCloseTimer.current = null;
            if (mounted.current) navigation.goBack();
          }, 1800);
          return;
        } catch (queueError) {
          setSendError(describeComposeError(queueError, 'Could not save this message to the outbox.'));
          return;
        }
      }
      setSendError(describeComposeError(cause, 'Could not send this email.'));
    }
  };

  const undoScheduled = async (): Promise<void> => {
    const jobId = toast?.jobId;
    if (!jobId) return;
    // Hold the screen open while the cancel is in flight.
    if (undoTimer.current) clearTimeout(undoTimer.current);
    undoTimer.current = null;
    const wasPending = Boolean(toast?.pending);
    setToast({ message: 'Undoing' });
    try {
      if (wasPending) await undoPendingSend(jobId);
      else await cancelScheduledSend(jobId);
      if (!mounted.current) return;
      closed.current = false;
      dirty.current = true;
      attachmentVersion.current += 1;
      setToast(null);
      setScheduledAt(null);
      setSendError(null);
    } catch (cause) {
      if (!mounted.current) return;
      const message = isUndoTooLateError(cause)
        ? wasPending
          ? 'Too late to undo. The email was already sent.'
          : 'This scheduled send no longer exists.'
        : `Could not undo: ${describeComposeError(cause, 'Please try again.')}`;
      setToast({ message });
      undoTimer.current = setTimeout(() => {
        undoTimer.current = null;
        if (mounted.current && closed.current) {
          void deleteServerDraft();
          navigation.goBack();
        }
      }, 2500);
    }
  };

  // Countdown tick for the undo-send snackbar.
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!toast?.pending) return;
    const interval = setInterval(() => setNowMs(Date.now()), 250);
    return () => clearInterval(interval);
  }, [toast?.pending]);
  const undoSecondsLeft = toast?.pending && toast.sendAtMs
    ? Math.max(0, Math.ceil((toast.sendAtMs - nowMs) / 1000))
    : 0;

  // ---------------------------------------------------------------------------
  // Templates (GET /v1/templates)
  // ---------------------------------------------------------------------------

  const openTemplates = (): void => {
    setTemplatesOpen(true);
    setTemplatesError(null);
    listTemplates()
      .then((rows) => {
        if (mounted.current) setTemplates(rows);
      })
      .catch((cause) => {
        if (!mounted.current) return;
        setTemplates([]);
        setTemplatesError(describeComposeError(cause, 'Templates are unavailable.'));
      });
  };

  const insertTemplate = (template: EmailTemplateSnippet): void => {
    touch();
    if (!subject.trim() && template.subject) setSubject(template.subject);
    const insertAt = Math.min(selection.start, body.length);
    const next = `${body.slice(0, insertAt)}${template.body}${body.slice(Math.max(insertAt, selection.end))}`;
    const caret = insertAt + template.body.length;
    setBody(next);
    setSelection({ start: caret, end: caret });
    setTemplatesOpen(false);
  };

  const suggestContacts = useCallback((q: string) => searchContacts(q), []);

  const requestClose = (): void => {
    if (sending || attaching) return;
    Keyboard_dismiss();
    if (closed.current) {
      // A send is already accepted (pending or scheduled); leaving lets it go out.
      if (undoTimer.current) clearTimeout(undoTimer.current);
      undoTimer.current = null;
      void deleteServerDraft();
      finish();
      return;
    }
    if (!dirty.current) {
      finish();
      return;
    }
    if (!hasContent) {
      void deleteServerDraft().then(finish);
      return;
    }
    setCloseSheetOpen(true);
  };

  const saveDraftAndClose = (): void => {
    setCloseSheetOpen(false);
    setDraftStatus('saving');
    persistDraft()
      .then(finish)
      .catch((cause) => {
        setDraftStatus('error');
        setSendError(`Draft not saved: ${errorMessage(cause)}`);
      });
  };

  const discardAndClose = (): void => {
    setCloseSheetOpen(false);
    void deleteServerDraft().then(finish);
  };

  // ---------------------------------------------------------------------------
  // Signature and available times
  // ---------------------------------------------------------------------------

  useEffect(() => {
    let cancelled = false;
    readCachedPrefs()
      .then((prefs) => {
        if (cancelled) return;
        const text = typeof prefs.signature === 'string' ? prefs.signature.trim() : '';
        setSignature(prefs.signatureEnabled === false ? '' : text);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const insertSignature = (): void => {
    if (!signature) return;
    touch();
    const insertAt = Math.min(selection.start, body.length);
    const block = `\n\n-- \n${signature}\n`;
    const next = `${body.slice(0, insertAt)}${block}${body.slice(Math.max(insertAt, selection.end))}`;
    const caret = insertAt + block.length;
    setBody(next);
    setSelection({ start: caret, end: caret });
  };

  const formatSlot = (slot: AvailabilitySlot): string => {
    const start = new Date(slot.start);
    const end = new Date(slot.end);
    const day = start.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
    const time = (d: Date): string => d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    return `${day}, ${time(start)} - ${time(end)}`;
  };

  const openAvailability = (): void => {
    setAvailOpen(true);
    setPickedSlots([]);
    setSlotsError(null);
    setSlots(null);
    const start = new Date();
    const end = new Date(start.getTime() + 7 * 24 * 60 * 60 * 1000);
    fetchFreeSlots(start, end, 30)
      .then((rows) => {
        if (mounted.current) setSlots(rows.slice(0, 40));
      })
      .catch((cause) => {
        if (!mounted.current) return;
        setSlots([]);
        setSlotsError(describeComposeError(cause, 'Available times are unavailable.'));
      });
  };

  const togglePickedSlot = (iso: string): void => {
    setPickedSlots((current) => (current.includes(iso) ? current.filter((v) => v !== iso) : [...current, iso]));
  };

  const insertSlots = (): void => {
    const chosen = (slots ?? []).filter((slot) => pickedSlots.includes(slot.start));
    if (chosen.length === 0) return;
    touch();
    const text = `I'm available at:\n${chosen.map((slot) => `- ${formatSlot(slot)}`).join('\n')}\n`;
    const insertAt = Math.min(selection.start, body.length);
    const next = `${body.slice(0, insertAt)}${text}${body.slice(Math.max(insertAt, selection.end))}`;
    const caret = insertAt + text.length;
    setBody(next);
    setSelection({ start: caret, end: caret });
    setAvailOpen(false);
  };

  // ---------------------------------------------------------------------------
  // AI assistant (POST /v1/mail/ai/assist)
  // ---------------------------------------------------------------------------

  const assist = async (action: WireAction, extra: Record<string, unknown> = {}): Promise<void> => {
    if (aiBusy) return;
    setAiBusy(action);
    setAiError(null);
    setAiResult(null);
    try {
      const request = {
        threadId: params.threadId ?? '',
        subject,
        body,
        ...extra,
        action,
      } as unknown as AiAssistRequest;
      const response = (await apiClient.aiAssist(request)) as unknown as WireAssistResult;
      setAiResult(response);
    } catch (cause) {
      setAiError(errorMessage(cause));
    } finally {
      setAiBusy(null);
    }
  };

  const insertAiText = (value: string): void => {
    touch();
    const next = body.trim() ? `${body}\n\n${value}` : value;
    setBody(next);
    setSelection({ start: next.length, end: next.length });
    setAiOpen(false);
  };

  const aiResults: string[] = aiResult
    ? aiResult.suggestions && aiResult.suggestions.length > 0
      ? aiResult.suggestions
      : aiResult.rewritten
        ? [aiResult.rewritten]
        : aiResult.summary
          ? [aiResult.summary]
          : aiResult.result
            ? [aiResult.result]
            : []
    : [];

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  if (draftLoading || loadError) {
    return (
      <View style={[styles.screen, styles.loadingPanel]}>
        {draftLoading ? <ActivityIndicator color={colors.accent} /> : null}
        <Text style={loadError ? styles.statusError : styles.statusText} accessibilityLiveRegion="polite">
          {loadError ?? (params.fileIds?.length ? 'Loading attachments…' : 'Opening draft…')}
        </Text>
        {loadError ? (
          <TouchableOpacity style={styles.primaryButton} accessibilityRole="button" onPress={() => setLoadAttempt((n) => n + 1)}>
            <Text style={styles.primaryButtonText}>Retry</Text>
          </TouchableOpacity>
        ) : null}
        <TouchableOpacity style={styles.menuRow} accessibilityRole="button" onPress={finish}>
          <Text style={styles.menuLabel}>Go back</Text>
        </TouchableOpacity>
      </View>
    );
  }

  const canSend = !sending && !attaching && !toast && !!activeAccount && (to.length > 0 || toInput.trim().length > 0);
  const multipleAccounts = accounts.length > 1;
  const statusLabel = queuedOffline
    ? 'Saved to outbox'
    : draftStatus === 'saving'
      ? 'Saving draft'
      : draftStatus === 'saved'
        ? 'Draft saved'
        : draftStatus === 'error'
          ? 'Draft not saved'
          : outboxPending > 0
            ? `${outboxPending} queued in outbox`
            : '';

  return (
    <KeyboardAvoidingView
      style={styles.screen}
      enabled={Platform.OS === 'ios'}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <View style={styles.header}>
        <TouchableOpacity
          style={styles.iconButton}
          onPress={requestClose}
          disabled={sending || attaching}
          accessibilityRole="button"
          accessibilityLabel="Close"
        >
          <X size={22} color={colors.text} />
        </TouchableOpacity>
        <View style={styles.headerStatus}>
          <Text
            style={[styles.statusText, draftStatus === 'error' && styles.statusError]}
            numberOfLines={1}
          >
            {statusLabel}
          </Text>
        </View>
        <TouchableOpacity
          style={styles.iconButton}
          onPress={() => setAttachMenuOpen(true)}
          disabled={sending || attaching}
          accessibilityRole="button"
          accessibilityLabel="Attach"
        >
          {attaching ? (
            <ActivityIndicator size="small" color={colors.textSecondary} />
          ) : (
            <Paperclip size={20} color={staged.length > 0 ? colors.accent : colors.textSecondary} />
          )}
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.sendButton, !canSend && styles.sendPillDisabled]}
          onPress={() => {
            void send();
          }}
          disabled={!canSend}
          accessibilityRole="button"
          accessibilityLabel={scheduledAt ? 'Schedule message' : 'Send message'}
          accessibilityState={{ disabled: !canSend, busy: sending }}
        >
          {sending ? (
            <ActivityIndicator size="small" color={colors.textInverse} />
          ) : scheduledAt ? (
            <Calendar size={20} color={colors.textInverse} />
          ) : (
            <Send size={20} color={colors.textInverse} />
          )}
        </TouchableOpacity>
      </View>

      <ScrollView
        style={styles.scrollView}
        contentContainerStyle={styles.scroll}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
      >
        <TouchableOpacity
          style={styles.fromRow}
          onPress={() => setAccountMenuOpen(true)}
          disabled={!multipleAccounts || sending}
          accessibilityRole={multipleAccounts ? 'button' : 'text'}
          accessibilityLabel={`From ${activeAccount?.email ?? 'no account'}`}
        >
          <Text style={styles.fromLabel}>From</Text>
          <Text style={styles.fromValue} numberOfLines={1}>
            {activeAccount?.email ?? (accountsLoaded ? 'No connected account' : 'Loading')}
          </Text>
          {multipleAccounts ? <ChevronDown size={14} color={colors.muted} /> : null}
        </TouchableOpacity>

        <View style={styles.toRow}>
          <View style={styles.toField}>
            <RecipientField
              label="To"
              values={to}
              onChange={(values) => {
                touch();
                setTo(values);
              }}
              input={toInput}
              onInputChange={setToInput}
              autoFocus={to.length === 0 && !params.threadId && !params.draftId}
              disabled={sending}
              suggest={suggestContacts}
            />
          </View>
          <TouchableOpacity
            style={styles.ccToggle}
            onPress={() => setShowCcBcc((current) => !current)}
            accessibilityRole="button"
            accessibilityLabel={showCcBcc ? 'Hide Cc and Bcc' : 'Show Cc and Bcc'}
          >
            <Text style={styles.ccToggleText}>{showCcBcc ? 'Hide' : 'Cc/Bcc'}</Text>
          </TouchableOpacity>
        </View>

        {showCcBcc ? (
          <View>
            <RecipientField
              label="Cc"
              values={cc}
              onChange={(values) => {
                touch();
                setCc(values);
              }}
              input={ccInput}
              onInputChange={setCcInput}
              disabled={sending}
              suggest={suggestContacts}
            />
            <RecipientField
              label="Bcc"
              values={bcc}
              onChange={(values) => {
                touch();
                setBcc(values);
              }}
              input={bccInput}
              onInputChange={setBccInput}
              disabled={sending}
              suggest={suggestContacts}
            />
          </View>
        ) : null}

        <View style={styles.subjectRow}>
          <TextInput
            value={subject}
            onChangeText={(text: string) => {
              touch();
              setSubject(text);
            }}
            placeholder="Subject"
            placeholderTextColor={colors.muted}
            style={styles.subjectInput}
            returnKeyType="next"
            onSubmitEditing={() => bodyInputRef.current?.focus()}
            editable={!sending}
            accessibilityLabel="Subject"
          />
        </View>

        <TextInput
          ref={bodyInputRef}
          value={body}
          onChangeText={handleBodyChange}
          selection={selection}
          onSelectionChange={(event: any) => {
            const next = event?.nativeEvent?.selection;
            if (next) setSelection({ start: next.start, end: next.end });
          }}
          placeholder="Write your message"
          placeholderTextColor={colors.muted}
          style={styles.bodyInput}
          multiline
          scrollEnabled={false}
          textAlignVertical="top"
          editable={!sending}
          accessibilityLabel="Message body"
        />

        <AttachmentChips
          items={staged}
          onRemove={removeAttachment}
          disabled={sending || attaching}
        />

        {scheduledAt ? (
          <View style={styles.scheduledPill}>
            <Calendar size={14} color={colors.secondaryAccent} />
            <Text style={styles.scheduledText}>Scheduled for {formatScheduledAt(scheduledAt)}</Text>
            <TouchableOpacity
              onPress={() => setScheduledAt(null)}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              accessibilityRole="button"
              accessibilityLabel="Clear scheduled send"
            >
              <X size={14} color={colors.muted} />
            </TouchableOpacity>
          </View>
        ) : null}

        <View style={styles.assistRow}>
          <TouchableOpacity
            style={styles.aiButton}
            onPress={() => {
              setAiOpen(true);
            }}
            accessibilityRole="button"
            accessibilityLabel="Open Quanty AI assistant"
          >
            <Sparkles size={14} color={colors.secondaryAccent} />
            <Text style={styles.aiButtonText}>Quanty AI</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.aiButton}
            onPress={openTemplates}
            disabled={sending}
            accessibilityRole="button"
            accessibilityLabel="Insert template"
          >
            <FileText size={14} color={colors.textSecondary} />
            <Text style={styles.templateButtonText}>Templates</Text>
          </TouchableOpacity>
        </View>
      </ScrollView>

      {sendError ? (
        <View style={styles.errorBar}>
          <XCircle size={15} color={colors.danger} />
          <Text style={styles.errorText}>{sendError}</Text>
          <TouchableOpacity
            onPress={() => setSendError(null)}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            accessibilityRole="button"
            accessibilityLabel="Dismiss error"
          >
            <X size={14} color={colors.muted} />
          </TouchableOpacity>
        </View>
      ) : null}

      <View style={styles.extrasBar}>
        <TouchableOpacity
          style={[styles.extrasButton, scheduledAt ? styles.extrasButtonActive : null]}
          onPress={() => setScheduleOpen(true)}
          disabled={sending}
          accessibilityRole="button"
          accessibilityLabel={scheduledAt ? `Scheduled for ${formatScheduledAt(scheduledAt)}` : 'Schedule send'}
        >
          <Calendar size={20} color={scheduledAt ? colors.accent : colors.textSecondary} />
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.extrasButton}
          onPress={openAvailability}
          disabled={sending}
          accessibilityRole="button"
          accessibilityLabel="Available times"
        >
          <Clock size={20} color={colors.textSecondary} />
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.extrasButton, importanceHigh ? styles.extrasButtonActive : null]}
          onPress={() => {
            touch();
            setImportanceHigh((current) => !current);
          }}
          disabled={sending}
          accessibilityRole="button"
          accessibilityState={{ selected: importanceHigh }}
          accessibilityLabel={importanceHigh ? 'High importance on' : 'Mark as high importance'}
        >
          <AlertTriangle size={20} color={importanceHigh ? colors.danger : colors.textSecondary} />
        </TouchableOpacity>
        {signature ? (
          <TouchableOpacity
            style={styles.extrasButton}
            onPress={insertSignature}
            disabled={sending}
            accessibilityRole="button"
            accessibilityLabel="Insert signature"
          >
            <SquarePen size={20} color={colors.textSecondary} />
          </TouchableOpacity>
        ) : null}
      </View>

      <FormattingToolbar
        formats={formats}
        expanded={formatOpen}
        linkOpen={linkOpen}
        onToggleExpanded={() => setFormatOpen((current) => !current)}
        onInline={handleInline}
        onList={handleList}
        onOpenLink={() => setLinkOpen(true)}
        onCloseLink={() => setLinkOpen(false)}
        onSubmitLink={handleLinkSubmit}
        onAttach={() => setAttachMenuOpen(true)}
        onDone={() => Keyboard_dismiss()}
      />

      {sending || toast ? (
        <View style={styles.toast} pointerEvents="box-none" accessibilityLiveRegion="polite">
          <Text style={styles.toastText}>
            {toast
              ? toast.pending
                ? `Sending in ${undoSecondsLeft}s`
                : toast.message
              : scheduledAt
                ? 'Scheduling email'
                : 'Email sending'}
          </Text>
          {toast?.jobId ? (
            <TouchableOpacity
              onPress={() => {
                void undoScheduled();
              }}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              accessibilityRole="button"
              accessibilityLabel={toast.pending ? 'Undo send' : 'Undo scheduled send'}
            >
              <Text style={styles.toastAction}>Undo</Text>
            </TouchableOpacity>
          ) : null}
        </View>
      ) : null}

      <ScheduleSheet
        visible={scheduleOpen}
        onClose={() => setScheduleOpen(false)}
        onSchedule={(iso) => {
          touch();
          setScheduledAt(iso);
          setScheduleOpen(false);
        }}
      />

      <ComposeSheet visible={closeSheetOpen} onClose={() => setCloseSheetOpen(false)} dismissLabel="Dismiss close menu">
        <TouchableOpacity
          style={styles.menuRow}
          onPress={saveDraftAndClose}
          accessibilityRole="button"
          accessibilityLabel="Save draft"
        >
          <Text style={styles.menuLabel}>Save draft</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.menuRow}
          onPress={discardAndClose}
          accessibilityRole="button"
          accessibilityLabel="Discard"
        >
          <Text style={styles.destructiveText}>Discard</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.menuRow}
          onPress={() => setCloseSheetOpen(false)}
          accessibilityRole="button"
          accessibilityLabel="Keep editing"
        >
          <Text style={styles.menuLabel}>Keep editing</Text>
        </TouchableOpacity>
      </ComposeSheet>

      <ComposeSheet visible={availOpen} onClose={() => setAvailOpen(false)} dismissLabel="Dismiss available times">
        <Text style={styles.sheetTitle}>Available times</Text>
        <ScrollView style={{ maxHeight: 360 }} keyboardShouldPersistTaps="handled">
          {slots === null ? (
            <View style={styles.aiStatusRow}>
              <ActivityIndicator color={colors.textSecondary} />
              <Text style={styles.aiStatusText}>Checking your calendar</Text>
            </View>
          ) : null}
          {slotsError ? (
            <View style={styles.aiStatusRow}>
              <XCircle size={15} color={colors.danger} />
              <Text style={styles.aiErrorText}>{slotsError}</Text>
            </View>
          ) : null}
          {slots && slots.length === 0 && !slotsError ? (
            <Text style={styles.aiStatusText}>No free 30-minute slots in the next 7 days.</Text>
          ) : null}
          {(slots ?? []).map((slot) => {
            const on = pickedSlots.includes(slot.start);
            return (
              <TouchableOpacity
                key={slot.start}
                style={styles.slotRow}
                onPress={() => togglePickedSlot(slot.start)}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: on }}
                accessibilityLabel={formatSlot(slot)}
              >
                <View style={[styles.slotCheck, on && styles.slotCheckOn]}>
                  {on ? <Check size={14} color={colors.textInverse} /> : null}
                </View>
                <Text style={styles.menuLabel}>{formatSlot(slot)}</Text>
              </TouchableOpacity>
            );
          })}
        </ScrollView>
        <TouchableOpacity
          style={[styles.primaryButton, pickedSlots.length === 0 && styles.sendPillDisabled]}
          onPress={insertSlots}
          disabled={pickedSlots.length === 0}
          accessibilityRole="button"
          accessibilityLabel="Insert selected times"
        >
          <Text style={styles.primaryButtonText}>Insert times</Text>
        </TouchableOpacity>
      </ComposeSheet>

      <ComposeSheet visible={attachMenuOpen} onClose={() => setAttachMenuOpen(false)} dismissLabel="Dismiss attach menu">
        <TouchableOpacity
          style={styles.menuRow}
          onPress={() => {
            void pickMedia('library');
          }}
          accessibilityRole="button"
          accessibilityLabel="Choose photo or video"
        >
          <Text style={styles.menuLabel}>Choose Photo or Video</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.menuRow}
          onPress={() => {
            void pickMedia('camera');
          }}
          accessibilityRole="button"
          accessibilityLabel="Take photo"
        >
          <Text style={styles.menuLabel}>Take Photo</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.menuRow}
          onPress={() => {
            void pickFiles();
          }}
          accessibilityRole="button"
          accessibilityLabel="Attach file"
        >
          <Text style={styles.menuLabel}>Attach file</Text>
        </TouchableOpacity>
      </ComposeSheet>

      <ComposeSheet visible={templatesOpen} onClose={() => setTemplatesOpen(false)} dismissLabel="Dismiss templates">
        <Text style={styles.sheetTitle}>Insert template</Text>
        <ScrollView keyboardShouldPersistTaps="handled">
          {templates === null ? (
            <View style={styles.aiStatusRow}>
              <ActivityIndicator color={colors.textSecondary} />
              <Text style={styles.aiStatusText}>Loading templates</Text>
            </View>
          ) : null}
          {templatesError ? (
            <View style={styles.aiStatusRow}>
              <XCircle size={15} color={colors.danger} />
              <Text style={styles.aiErrorText}>{templatesError}</Text>
            </View>
          ) : null}
          {templates && templates.length === 0 && !templatesError ? (
            <Text style={styles.aiStatusText}>No templates yet. Create one in Settings.</Text>
          ) : null}
          {(templates ?? []).map((template) => (
            <TouchableOpacity
              key={template.templateId}
              style={styles.menuRow}
              onPress={() => insertTemplate(template)}
              accessibilityRole="button"
              accessibilityLabel={`Insert template ${template.title}`}
            >
              <Text style={styles.menuLabel}>{template.title}</Text>
              <Text style={styles.menuSub} numberOfLines={2}>
                {template.subject ? `${template.subject}: ` : ''}
                {template.body}
              </Text>
            </TouchableOpacity>
          ))}
        </ScrollView>
      </ComposeSheet>

      <ComposeSheet visible={accountMenuOpen} onClose={() => setAccountMenuOpen(false)} dismissLabel="Dismiss account menu">
        <Text style={styles.sheetTitle}>Send from</Text>
        {accounts.map((account) => {
          const selected = account.accountId === activeAccount?.accountId;
          return (
            <TouchableOpacity
              key={account.accountId}
              style={styles.menuRow}
              onPress={() => {
                touch();
                setAccountId(account.accountId);
                setAccountMenuOpen(false);
              }}
              accessibilityRole="button"
              accessibilityState={{ selected }}
              accessibilityLabel={`Send from ${account.email}`}
            >
              <Text style={[styles.menuLabel, selected && styles.menuLabelSelected]}>{account.email}</Text>
              {account.displayName ? <Text style={styles.menuSub}>{account.displayName}</Text> : null}
            </TouchableOpacity>
          );
        })}
      </ComposeSheet>

      <ComposeSheet visible={aiOpen} onClose={() => setAiOpen(false)} dismissLabel="Dismiss AI assistant">
        <View style={styles.aiHeader}>
          <Sparkles size={18} color={colors.secondaryAccent} />
          <Text style={styles.sheetTitleInline}>Quanty AI</Text>
        </View>
        <View style={styles.aiActions}>
          <TouchableOpacity
            style={styles.aiAction}
            onPress={() => {
              void assist(params.threadId ? 'reply_suggestions' : 'rewrite', {
                prompt: body.trim() || subject,
                style: 'friendly',
              });
            }}
            disabled={aiBusy !== null}
            accessibilityRole="button"
            accessibilityLabel="Draft with AI"
          >
            <Text style={styles.aiActionText}>Draft with AI</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.aiAction}
            onPress={() => {
              void assist('rewrite', { prompt: body, style: 'concise' });
            }}
            disabled={aiBusy !== null || body.trim().length === 0}
            accessibilityRole="button"
            accessibilityLabel="Improve writing"
          >
            <Text style={styles.aiActionText}>Improve writing</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.aiAction}
            onPress={() => {
              void assist('summary', { body: body || subject });
            }}
            disabled={aiBusy !== null}
            accessibilityRole="button"
            accessibilityLabel="Summarize"
          >
            <Text style={styles.aiActionText}>Summarize</Text>
          </TouchableOpacity>
        </View>

        <ScrollView keyboardShouldPersistTaps="handled">
          {aiBusy ? (
            <View style={styles.aiStatusRow}>
              <ActivityIndicator color={colors.secondaryAccent} />
              <Text style={styles.aiStatusText}>Thinking</Text>
            </View>
          ) : null}
          {aiError ? (
            <View style={styles.aiStatusRow}>
              <XCircle size={15} color={colors.danger} />
              <Text style={styles.aiErrorText}>{aiError}</Text>
            </View>
          ) : null}
          {aiResult && aiResult.keyPoints && aiResult.keyPoints.length > 0
            ? aiResult.keyPoints.map((point, index) => (
                <Text key={`${index}-${point.slice(0, 10)}`} style={styles.aiKeyPoint}>
                  - {point}
                </Text>
              ))
            : null}
          {aiResults.map((value, index) => (
            <TouchableOpacity
              key={`${index}-${value.slice(0, 12)}`}
              style={styles.aiSuggestion}
              onPress={() => insertAiText(value)}
              accessibilityRole="button"
              accessibilityLabel="Insert AI suggestion"
            >
              <Text style={styles.aiSuggestionText}>{value}</Text>
              <Text style={styles.aiInsert}>Insert</Text>
            </TouchableOpacity>
          ))}
          {aiResult && !aiBusy && !aiError && aiResults.length === 0 ? (
            <Text style={styles.aiStatusText}>No suggestion returned. Try again with more message context.</Text>
          ) : null}
        </ScrollView>
      </ComposeSheet>
    </KeyboardAvoidingView>
  );
}

function Keyboard_dismiss(): void {
  try {
    rn.Keyboard.dismiss();
  } catch {
    // Keyboard module unavailable on this platform.
  }
}

// Themed: `colors` here is the live palette from ThemeProvider. StyleSheet.create keeps
// literal style types; makeStyles memoizes per scheme.
const useStyles = makeStyles((colors: ThemeColors) => StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.background,
  },
  loadingPanel: {
    justifyContent: 'center',
    padding: spacing.xl,
    gap: spacing.sm,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingTop: spacing.quad,
    paddingBottom: spacing.sm,
  },
  iconButton: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerStatus: {
    flex: 1,
    minWidth: 0,
    paddingHorizontal: spacing.xs,
  },
  statusText: {
    color: colors.muted,
    fontSize: typography.fontSizes.xs,
  },
  statusError: {
    color: colors.danger,
  },
  sendButton: {
    width: 44,
    height: 44,
    marginLeft: spacing.xs,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radii.full,
    backgroundColor: colors.accent,
  },
  sendPillDisabled: {
    opacity: 0.45,
  },
  extrasBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    borderTopWidth: 1,
    borderTopColor: colors.borderSubtle,
    backgroundColor: colors.surface,
  },
  extrasButton: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radii.full,
  },
  extrasButtonActive: {
    backgroundColor: colors.accentSubtle,
  },
  slotRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.xs,
  },
  slotCheck: {
    width: 22,
    height: 22,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radii.full,
    borderWidth: 1.5,
    borderColor: colors.border,
  },
  slotCheckOn: {
    borderColor: colors.accent,
    backgroundColor: colors.accent,
  },
  primaryButton: {
    marginTop: spacing.md,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radii.full,
    backgroundColor: colors.accent,
  },
  primaryButtonText: {
    color: colors.textInverse,
    fontSize: typography.fontSizes.base,
    fontWeight: typography.fontWeights.semibold,
  },
  destructiveText: {
    color: colors.danger,
    fontSize: typography.fontSizes.md,
  },
  scrollView: {
    flex: 1,
  },
  scroll: {
    paddingHorizontal: spacing.base,
    paddingBottom: spacing.xl,
  },
  fromRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    minHeight: 44,
    paddingVertical: spacing.sm,
  },
  fromLabel: {
    width: 40,
    color: colors.muted,
    fontSize: typography.fontSizes.base,
  },
  fromValue: {
    flex: 1,
    minWidth: 0,
    flexShrink: 1,
    color: colors.text,
    fontSize: typography.fontSizes.base,
  },
  toRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  toField: {
    flex: 1,
  },
  ccToggle: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: spacing.sm,
  },
  ccToggleText: {
    color: colors.accent,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.semibold,
  },
  subjectRow: {
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: colors.borderSubtle,
    marginTop: spacing.xs,
  },
  subjectInput: {
    color: colors.text,
    fontSize: typography.fontSizes.base,
    fontWeight: typography.fontWeights.semibold,
    paddingVertical: spacing.md,
  },
  bodyInput: {
    minHeight: 220,
    color: colors.text,
    fontSize: typography.fontSizes.base,
    lineHeight: typography.lineHeights.base,
    paddingTop: spacing.md,
    paddingBottom: spacing.md,
  },
  scheduledPill: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: spacing.sm,
    marginTop: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderRadius: radii.full,
    borderWidth: 1,
    borderColor: colors.secondaryAccent,
    backgroundColor: colors.secondaryAccentSubtle,
  },
  scheduledText: {
    color: colors.secondaryAccent,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.medium,
  },
  aiButton: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    minHeight: 40,
    gap: spacing.xs,
    marginTop: spacing.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderRadius: radii.full,
    borderWidth: 1,
    borderColor: colors.border,
  },
  aiButtonText: {
    color: colors.textSecondary,
    fontSize: typography.fontSizes.sm,
  },
  assistRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  templateButtonText: {
    color: colors.textSecondary,
    fontSize: typography.fontSizes.sm,
  },
  errorBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.base,
    paddingVertical: spacing.sm,
    backgroundColor: colors.dangerSubtle,
    borderTopWidth: 1,
    borderTopColor: colors.danger,
  },
  errorText: {
    flex: 1,
    color: colors.danger,
    fontSize: typography.fontSizes.sm,
  },
  toast: {
    position: 'absolute',
    left: spacing.base,
    right: spacing.base,
    bottom: 76,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.base,
    paddingVertical: spacing.md,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceElevated,
    shadowColor: colors.overlay,
    shadowOpacity: 0.3,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
    elevation: 8,
  },
  toastText: {
    flex: 1,
    color: colors.text,
    fontSize: typography.fontSizes.base,
    fontWeight: typography.fontWeights.medium,
  },
  toastAction: {
    color: colors.accent,
    fontSize: typography.fontSizes.base,
    fontWeight: typography.fontWeights.semibold,
    paddingLeft: spacing.base,
  },
  menuRow: {
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.xs,
  },
  menuRowDisabled: {
    opacity: 0.6,
  },
  menuLabel: {
    color: colors.text,
    fontSize: typography.fontSizes.md,
  },
  menuLabelSelected: {
    color: colors.accent,
    fontWeight: typography.fontWeights.semibold,
  },
  menuLabelDisabled: {
    color: colors.textSecondary,
    fontSize: typography.fontSizes.md,
  },
  menuSub: {
    color: colors.muted,
    fontSize: typography.fontSizes.sm,
    marginTop: 2,
  },
  sheetTitle: {
    color: colors.muted,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.semibold,
    marginBottom: spacing.xs,
  },
  sheetTitleInline: {
    color: colors.text,
    fontSize: typography.fontSizes.md,
    fontWeight: typography.fontWeights.bold,
  },
  aiHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginBottom: spacing.md,
  },
  aiActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs,
    marginBottom: spacing.md,
  },
  aiAction: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderRadius: radii.full,
    borderWidth: 1,
    borderColor: colors.secondaryAccent,
    backgroundColor: colors.surface,
  },
  aiActionText: {
    color: colors.text,
    fontSize: typography.fontSizes.sm,
  },
  aiStatusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.sm,
  },
  aiStatusText: {
    color: colors.textSecondary,
    fontSize: typography.fontSizes.sm,
  },
  aiErrorText: {
    flex: 1,
    color: colors.danger,
    fontSize: typography.fontSizes.sm,
  },
  aiKeyPoint: {
    color: colors.textSecondary,
    fontSize: typography.fontSizes.sm,
    marginBottom: spacing.xs,
  },
  aiSuggestion: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.md,
    backgroundColor: colors.surface,
    padding: spacing.md,
    marginBottom: spacing.sm,
    gap: spacing.xs,
  },
  aiSuggestionText: {
    color: colors.text,
    fontSize: typography.fontSizes.sm,
    lineHeight: typography.lineHeights.sm,
  },
  aiInsert: {
    color: colors.secondaryAccent,
    fontSize: typography.fontSizes.xs,
    fontWeight: typography.fontWeights.heavy,
  },
}));
