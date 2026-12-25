import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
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
import * as Haptics from 'expo-haptics';
import { UNSTABLE_usePreventRemove as usePreventRemove } from '@react-navigation/native';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  AlertTriangle,
  Calendar,
  Check,
  ChevronDown,
  Clock,
  FileText,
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
  createDraft,
  deleteDraft,
  describeComposeError,
  fetchFreeSlots,
  getDraft,
  isNotFoundError,
  listTemplates,
  readUndoSendSeconds,
  searchContacts,
  sendMail,
  withNewSendIdempotencyKey,
  undoSendParam,
  updateDraft,
} from '../lib/api-compose';
import { captureSendSession, isCurrentSendSession, undoSend } from '../lib/undo-send';
import { readCachedPrefs } from '../lib/api-settings';
import { fileContentSource, getFile } from '../lib/api-files';
import { AttachmentError, attachmentPayload, saveComposeDraft, stageAttachment, stageReplyFiles } from '../lib/compose-drafts';
import { keyboardLift } from '../lib/keyboard-padding';
import { storage } from '../lib/storage';
import {
  KeyboardFrame,
  MIN_TOUCH_TARGET,
  composeHeaderTopPadding,
  composeKeyboardStrategy,
  composeSideInsets,
  dockedKeyboardTop,
  keyboardOverlap,
} from '../lib/compose-layout';
import {
  ComposeMode,
  ccBlockStartsOpen,
  collapsedAddressSummary,
  composeTitle,
  bodyAfterQuote,
  bodyWithSignature,
  hasSendableRecipient,
  signatureSeed,
} from '../lib/compose-header';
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
  navigation: { goBack: () => void; dispatch?: (action: import('@react-navigation/routers').NavigationAction) => void };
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
  toInput: string;
  ccInput: string;
  bccInput: string;
  subject: string;
  body: string;
  staged: StagedAttachment[];
}

interface ToastState {
  message: string;
}

type DraftStatus = 'idle' | 'saving' | 'saved' | 'error';

const AUTOSAVE_DELAY_MS = 1500;

function tick(): void {
  // Haptics are best effort: simulators and some Android devices reject.
  Haptics.selectionAsync().catch(() => undefined);
}

export function ComposeScreen(props: ComposeScreenProps): React.ReactNode {
  const params = props.route?.params;
  // A reused navigation screen must not carry an old draft id, editor contents or downloads across targets.
  const key = JSON.stringify([params?.draftId, params?.accountId, params?.threadId, params?.inReplyTo, params?.fileIds]);
  // Measure the presented surface, not the window behind an iOS sheet. Compact/full-screen
  // presentations can have a nonzero top inset even on the same device.
  return (
    <SafeAreaProvider>
      <ComposeEditor key={key} {...props} />
    </SafeAreaProvider>
  );
}

function ComposeEditor({ navigation, route }: ComposeScreenProps): React.ReactNode {
  const params = useRef(route?.params ?? {}).current;
  const styles = useStyles();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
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
  const [showCcBcc, setShowCcBcc] = useState<boolean>(ccBlockStartsOpen(params.cc));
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
  const [hasUnsaved, setHasUnsaved] = useState(false);
  const [closing, setClosing] = useState(false);
  const [leaveApproved, setLeaveApproved] = useState(false);
  const [signature, setSignature] = useState<string>('');
  const [availOpen, setAvailOpen] = useState(false);
  const [slots, setSlots] = useState<AvailabilitySlot[] | null>(null);
  const [slotsError, setSlotsError] = useState<string | null>(null);
  const [pickedSlots, setPickedSlots] = useState<string[]>([]);
  const bodyInputRef = useRef<any>(null);
  const toInputRef = useRef<any>(null);
  const ccInputRef = useRef<any>(null);
  const bccInputRef = useRef<any>(null);
  const subjectInputRef = useRef<any>(null);
  const rootRef = useRef<any>(null);
  const keyboardFrame = useRef<KeyboardFrame | null>(null);
  const keyboardPadValue = useRef(0);
  const keyboardPad = useRef(new rn.Animated.Value(0)).current;
  const draftIdRef = useRef<string | null>(params.draftId ?? null);
  const offlineCloseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dirty = useRef(false);
  const closed = useRef(false);
  const closingRef = useRef(false);
  const leaveDispatched = useRef(false);
  const pendingLeaveAction = useRef<import('@react-navigation/routers').NavigationAction | null>(null);
  const lastSavedKey = useRef<string | null>(null);
  const editVersion = useRef(0);
  const sendingRef = useRef(false);
  const mounted = useRef(true);
  const attachmentVersion = useRef(0);
  const savedAttachmentVersion = useRef(0);
  const saveChain = useRef<Promise<unknown>>(Promise.resolve());
  const writesPending = useRef(0);
  const autosaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hydratedThread = useRef<string | null>(null);
  // Signature block seeded into an untouched body; the reply quote is placed below it.
  const seededSignature = useRef('');
  // Quote inserted by thread hydration, so a later signature seed can go above it.
  const hydratedQuote = useRef('');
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
    toInput,
    ccInput,
    bccInput,
    subject,
    body,
    staged,
  });
  latest.current = { accounts, account: activeAccount, to, cc, bcc, toInput, ccInput, bccInput, subject, body, staged };

  const formats = useMemo(() => activeFormats(body, selection), [body, selection]);

  // Keyboard avoidance. Android resizes the window (app.json softwareKeyboardLayoutMode), and
  // ComposeRoute already reserves the gesture-bar inset. iOS does not resize, and React Native's
  // KeyboardAvoidingView mis-measures inside the modal sheet, so the overlap is computed here from
  // the container's real window position and the docked keyboard frame.
  const syncKeyboardPad = useCallback((durationMs: number): void => {
    if (composeKeyboardStrategy(Platform.OS) !== 'overlap') return;
    const node = rootRef.current;
    if (!node || typeof node.measureInWindow !== 'function') return;
    node.measureInWindow((_x: number, y: number, _width: number, height: number) => {
      if (!mounted.current) return;
      const window = rn.Dimensions.get('window');
      const next = keyboardLift(
        Platform.OS,
        keyboardOverlap(y + height, dockedKeyboardTop(keyboardFrame.current, window.width, window.height)),
      );
      if (next === keyboardPadValue.current) return;
      keyboardPadValue.current = next;
      if (durationMs > 0) {
        rn.Animated.timing(keyboardPad, {
          toValue: next,
          duration: durationMs,
          easing: rn.Easing.out(rn.Easing.quad),
          useNativeDriver: false,
        }).start();
      } else {
        keyboardPad.setValue(next);
      }
    });
  }, [keyboardPad]);

  useEffect(() => {
    if (composeKeyboardStrategy(Platform.OS) !== 'overlap') return undefined;
    const change = rn.Keyboard.addListener('keyboardWillChangeFrame', (event: any) => {
      keyboardFrame.current = event?.endCoordinates ?? null;
      syncKeyboardPad(typeof event?.duration === 'number' ? event.duration : 250);
    });
    const shown = rn.Keyboard.addListener('keyboardDidShow', (event: any) => {
      keyboardFrame.current = event?.endCoordinates ?? null;
      syncKeyboardPad(0);
    });
    const hidden = rn.Keyboard.addListener('keyboardDidHide', () => {
      keyboardFrame.current = null;
      syncKeyboardPad(0);
    });
    return () => {
      change.remove();
      shown.remove();
      hidden.remove();
      keyboardPad.stopAnimation();
    };
  }, [keyboardPad, syncKeyboardPad]);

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
      dirty.current = false;
      setHasUnsaved(false);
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
        const quoted = forward ? quoteMessage(last) : `\n${quoteMessage(last)}`;
        const seed = seededSignature.current;
        hydratedQuote.current = quoted;
        seededSignature.current = '';
        // Seeing the seed first in `latest` is not guaranteed, so merge against the live state.
        if (bodyAfterQuote(current.body, seed, quoted) !== null) setSelection({ start: 0, end: 0 });
        setBody((prev) => bodyAfterQuote(prev, seed, quoted) ?? prev);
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
    writesPending.current += 1;
    const run = saveChain.current.then(task).finally(() => { writesPending.current -= 1; });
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
          to: uniqueAddresses([...snapshot.to, ...splitAddresses(snapshot.toInput)]),
          cc: uniqueAddresses([...snapshot.cc, ...splitAddresses(snapshot.ccInput)]),
          bcc: uniqueAddresses([...snapshot.bcc, ...splitAddresses(snapshot.bccInput)]),
          subject: snapshot.subject,
          // Keep markdown in `body` so a reopened draft keeps its formatting.
          body: snapshot.body,
          htmlBody: markdownToHtml(snapshot.body),
          inReplyTo: replyMeta.current.inReplyTo,
          references: replyMeta.current.references,
          threadId: draftThreadId.current,
        };
        const versionAtStart = attachmentVersion.current;
        // The serialized writer can already have saved the same edit while the
        // close menu was open. Compare the wire fields, not the attachment bytes.
        const key = JSON.stringify([fields, versionAtStart]);
        if (draftIdRef.current && lastSavedKey.current === key) return draftIdRef.current;
        const attachments = attachmentPayload(snapshot.staged, params.fileIds);
        const changed = versionAtStart !== savedAttachmentVersion.current;
        const input = changed ? { ...fields, attachments } : fields;
        const id = await saveComposeDraft(draftIdRef.current, input, {
          createDraft, updateDraft, onCreated: (createdId) => { draftIdRef.current = createdId; },
        }, attachments);
        savedAttachmentVersion.current = versionAtStart;
        lastSavedKey.current = key;
        return id;
      }),
    [enqueue, draftLoading, loadError, attaching, params.fileIds],
  );

  // Discard waits for any serialized save. Only a confirmed delete or 404
  // releases the id, so the same draft can be retried after a network error.
  const removeDraftStrict = useCallback(async (): Promise<void> => {
    await saveChain.current;
    const id = draftIdRef.current;
    if (!id) return;
    try {
      await deleteDraft(id);
    } catch (cause) {
      if (!isNotFoundError(cause)) throw cause;
    }
    draftIdRef.current = null;
    lastSavedKey.current = null;
  }, []);

  // Once delivery or durable outbox storage succeeded, failed cleanup must
  // never turn a successful send into a second attempt.
  const deleteServerDraft = () => removeDraftStrict().catch(() => undefined);

  const hasContent =
    to.length > 0 ||
    cc.length > 0 ||
    bcc.length > 0 ||
    splitAddresses(toInput).length > 0 ||
    splitAddresses(ccInput).length > 0 ||
    splitAddresses(bccInput).length > 0 ||
    subject.trim().length > 0 ||
    body.trim().length > 0 ||
    staged.length > 0;

  useEffect(() => {
    if (closingRef.current || !dirty.current || closed.current || sending || draftLoading || loadError || attaching || !activeAccount || !hasContent) return;
    if (autosaveTimer.current) clearTimeout(autosaveTimer.current);
    autosaveTimer.current = setTimeout(() => {
      if (closed.current || closingRef.current || !mounted.current) return;
      const version = editVersion.current;
      setDraftStatus('saving');
      persistDraft()
        .then(() => {
          if (mounted.current && !closingRef.current && version === editVersion.current) setDraftStatus('saved');
        })
        .catch(() => {
          if (mounted.current && !closingRef.current && version === editVersion.current) setDraftStatus('error');
        });
    }, AUTOSAVE_DELAY_MS);
    return () => {
      if (autosaveTimer.current) clearTimeout(autosaveTimer.current);
    };
  }, [to, cc, bcc, toInput, ccInput, bccInput, subject, body, staged, activeAccount, hasContent, sending, draftLoading, loadError, attaching, persistDraft]);

  // ---------------------------------------------------------------------------
  // Editing helpers
  // ---------------------------------------------------------------------------

  const touch = (): void => {
    editVersion.current += 1;
    setDraftStatus('idle');
    dirty.current = true;
    setHasUnsaved(true);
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
        `Attachments are limited to 20 MiB in total. Not added: ${rejected.join(', ')}`,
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
    if (offlineCloseTimer.current) clearTimeout(offlineCloseTimer.current);
    closed.current = true;
    dirty.current = false;
    setHasUnsaved(false);
    setLeaveApproved(true);
  };

  const send = async (override?: { skipSubjectCheck?: boolean }): Promise<void> => {
    if (sendingRef.current || sending || attaching || draftLoading || loadError || closed.current || closingRef.current) return;
    // Navigation can unmount this editor while the request is in flight. Only a change of
    // session invalidates the handoff; closing the editor itself must not lose Undo.
    const sendSession = captureSendSession();
    if (!isCurrentSendSession(sendSession)) {
      setSendError('Your session is unavailable. Reopen the mailbox before sending.');
      return;
    }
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
            if (mounted.current && isCurrentSendSession(sendSession)) void send({ skipSubjectCheck: true });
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
    latest.current = { ...latest.current, to: finalTo, cc: finalCc, bcc: finalBcc, toInput: '', ccInput: '', bccInput: '' };
    if (autosaveTimer.current) clearTimeout(autosaveTimer.current);
    sendingRef.current = true;
    setSending(true);
    setSendError(null);
    let outboxPayload: SendMailRequest | null = null;

    try {
      await saveChain.current;
      if (!isCurrentSendSession(sendSession)) return;
      // Server accepts an integer 1..60 and rejects it together with scheduledAt, so the field is
      // omitted for scheduled sends and when the undo window is off (0).
      const undoSeconds = undoSendParam(scheduledAt ? 0 : await readUndoSendSeconds(), scheduledAt);
      const attachments = attachmentPayload(latest.current.staged, params.fileIds);
      const payload = withNewSendIdempotencyKey({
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
      });
      if (!isCurrentSendSession(sendSession)) return;
      outboxPayload = payload;
      const result = await sendMail(payload);
      if (!isCurrentSendSession(sendSession)) return;
      // A local UI/queue failure after server acceptance must never enqueue a second send.
      outboxPayload = null;

      // Transfer both the countdown and ownership of the autosaved draft before unmount.
      if (result.jobId && (result.status === 'pending' || result.status === 'scheduled')) {
        undoSend.begin({
          jobId: result.jobId,
          kind: result.status === 'pending' ? 'send' : 'scheduled',
          sendAt: result.sendAt ?? scheduledAt,
          undoSeconds,
          draftId: draftIdRef.current,
          draft: {
            accountId: activeAccount.accountId,
            to: finalTo,
            cc: finalCc,
            bcc: finalBcc,
            subject,
            body,
            htmlBody: markdownToHtml(body),
            inReplyTo: replyMeta.current.inReplyTo,
            references: replyMeta.current.references,
            threadId: draftThreadId.current,
            attachments: attachments.length ? attachments : undefined,
          },
        });
        draftIdRef.current = null;
        closed.current = true;
        dirty.current = false;
        setHasUnsaved(false);
        if (mounted.current) {
          setSending(false);
          navigation.goBack();
        }
        return;
      }

      closed.current = true;
      dirty.current = false;
      setHasUnsaved(false);
      // Only a confirmed immediate delivery can delete its draft here. A response without
      // a job id cannot offer Undo; never claim a pending or scheduled email was sent.
      if (result.status === 'sent') void deleteServerDraft();
      if (!mounted.current) return;
      setSending(false);
      const scheduled = result.status === 'scheduled';
      setToast({ message: scheduled
        ? `Email scheduled for ${formatScheduledAt(result.sendAt ?? scheduledAt ?? '')}`
        : result.status === 'pending' ? 'Email queued' : 'Email sent' });
      offlineCloseTimer.current = setTimeout(() => {
        offlineCloseTimer.current = null;
        if (mounted.current && closed.current && isCurrentSendSession(sendSession)) navigation.goBack();
      }, scheduled ? 3500 : 900);
    } catch (cause) {
      if (!mounted.current || !isCurrentSendSession(sendSession)) return;
      if (outboxPayload && isOfflineError(cause)) {
        try {
          await enqueueOutboxItem(outboxPayload);
          if (!mounted.current || !isCurrentSendSession(sendSession)) return;
          closed.current = true;
          dirty.current = false;
          setHasUnsaved(false);
          setSendError(null);
          setSending(false);
          setQueuedOffline(true);
          void countOutbox()
            .then((count) => {
              if (mounted.current && isCurrentSendSession(sendSession)) setOutboxPending(count);
            })
            .catch(() => {
              if (mounted.current && isCurrentSendSession(sendSession)) setOutboxPending((current) => current + 1);
            });
          setToast({ message: 'Saved to outbox — will send when back online' });
          // The full message is safe in the outbox; a lingering autosaved draft is not needed.
          void deleteServerDraft();
          if (offlineCloseTimer.current) clearTimeout(offlineCloseTimer.current);
          offlineCloseTimer.current = setTimeout(() => {
            offlineCloseTimer.current = null;
            if (mounted.current && isCurrentSendSession(sendSession)) navigation.goBack();
          }, 1800);
          return;
        } catch (queueError) {
          if (!mounted.current || !isCurrentSendSession(sendSession)) return;
          setSendError(describeComposeError(queueError, 'Could not save this message to the outbox.'));
          return;
        }
      }
      setSendError(describeComposeError(cause, 'Could not send this email.'));
    } finally {
      sendingRef.current = false;
      if (mounted.current && !closed.current) setSending(false);
    }
  };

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
      // An accepted job's draft now belongs to the host, not this screen.
      finish();
      return;
    }
    if (closingRef.current) return;
    if (!dirty.current) {
      finish();
      return;
    }
    // Clearing an existing (or currently autosaving) draft is a destructive
    // action too. Never delete it merely because the last field is empty.
    if (!hasContent && !draftIdRef.current && !writesPending.current) {
      finish();
      return;
    }
    setCloseSheetOpen(true);
  };

  const closeWith = async (action: 'save' | 'discard'): Promise<void> => {
    if (closingRef.current || closed.current || sendingRef.current) return;
    closingRef.current = true;
    setClosing(true);
    if (autosaveTimer.current) clearTimeout(autosaveTimer.current);
    setCloseSheetOpen(false);
    try {
      if (action === 'save') {
        setDraftStatus('saving');
        await persistDraft();
      } else {
        await removeDraftStrict();
      }
      if (mounted.current) finish();
    } catch (cause) {
      if (!mounted.current) return;
      closingRef.current = false;
      setClosing(false);
      pendingLeaveAction.current = null;
      setDraftStatus('error');
      const message = action === 'save' ? 'Draft not saved' : 'Could not discard draft';
      setSendError(`${message}: ${errorMessage(cause)}`);
    }
  };

  const keepEditing = (): void => {
    pendingLeaveAction.current = null;
    setCloseSheetOpen(false);
  };

  // Android Back, the system back gesture and iOS modal swipe all remove this route.
  // Route unsaved or in-flight closes through the same Save draft / Discard sheet as Close.
  const preventRemoval = !leaveApproved && !closed.current && (hasUnsaved || sending || attaching);
  usePreventRemove(preventRemoval, ({ data }) => {
    if (closed.current) {
      pendingLeaveAction.current = data?.action ?? pendingLeaveAction.current;
      setLeaveApproved(true);
      return;
    }
    if (sending || attaching || closingRef.current) return;
    pendingLeaveAction.current = data?.action ?? null;
    requestClose();
  });

  useEffect(() => {
    if (!leaveApproved || leaveDispatched.current) return;
    leaveDispatched.current = true;
    const action = pendingLeaveAction.current;
    pendingLeaveAction.current = null;
    if (action && navigation.dispatch) {
      navigation.dispatch(action);
    } else {
      navigation.goBack();
    }
  }, [leaveApproved, navigation]);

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
        // Apple Mail 23cc90b2 shows the signature already in a new message. Only an explicit
        // signatureEnabled === true seeds it (the server default is off), and never into a reopened
        // draft, a file reply or a body the user or a mailto link already filled in.
        const seed = signatureSeed(text, prefs.signatureEnabled);
        if (seed && !params.draftId && !params.fileIds?.length) {
          seededSignature.current = seed;
          // Functional update so a body typed or quoted since the last render is respected.
          setBody((prev) => bodyWithSignature(prev, seed, hydratedQuote.current));
        }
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
      <View
        style={[
          styles.screen,
          styles.loadingPanel,
          { paddingTop: composeHeaderTopPadding(insets.top) + spacing.base },
        ]}
      >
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

  // Dimmed until a To address is valid (Apple Mail 23cc90b2); send() still names invalid ones.
  const hasRecipient = hasSendableRecipient(to, toInput, isValidEmail);
  const canSend = !sending && !closing && !attaching && !toast && !!activeAccount && hasRecipient;
  const multipleAccounts = accounts.length > 1;
  const composeMode: ComposeMode = params.mode ?? (params.threadId || params.inReplyTo ? 'reply' : 'new');
  const title = composeTitle(subject, composeMode);
  const fromEmail = activeAccount?.email ?? (accountsLoaded ? 'No connected account' : 'Loading');
  const sideInsets = composeSideInsets(insets);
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
    <rn.Animated.View
      ref={rootRef}
      pointerEvents={closing || closed.current ? 'none' : 'auto'}
      style={[
        styles.screen,
        { paddingLeft: sideInsets.left, paddingRight: sideInsets.right, paddingBottom: keyboardPad },
      ]}
      onLayout={() => syncKeyboardPad(0)}
    >
      <View style={[styles.header, { paddingTop: composeHeaderTopPadding(insets.top) }]}>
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
          <Text style={styles.headerTitle} numberOfLines={1} accessibilityRole="header">
            {title}
          </Text>
          {statusLabel ? (
            <Text
              style={[styles.statusText, draftStatus === 'error' && styles.statusError]}
              numberOfLines={1}
              accessibilityLiveRegion="polite"
            >
              {statusLabel}
            </Text>
          ) : null}
        </View>
        <TouchableOpacity
          style={[styles.sendButton, !canSend && styles.sendPillDisabled]}
          onPress={() => {
            void send();
          }}
          disabled={!canSend}
          accessibilityRole="button"
          accessibilityLabel={scheduledAt ? 'Schedule message' : 'Send message'}
          accessibilityHint={!hasRecipient && !sending ? 'Add a valid recipient to send' : undefined}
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
        keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
      >
        <View style={styles.addressRow}>
          <RecipientField
            label="To"
            values={to}
            onChange={(values) => {
              touch();
              setTo(values);
            }}
            input={toInput}
            onInputChange={(text) => {
              touch();
              setToInput(text);
            }}
            autoFocus={to.length === 0 && !params.threadId && !params.draftId}
            disabled={sending}
            suggest={suggestContacts}
            inputRef={toInputRef}
            onSubmitEditing={() => {
              if (showCcBcc) ccInputRef.current?.focus();
              else subjectInputRef.current?.focus();
            }}
          />
        </View>

        {/* Apple Mail 23cc90b2 / Gmail 12d32abb: Cc, Bcc and From fold into one row under To. */}
        {showCcBcc ? (
          <View>
            <View style={styles.addressRow}>
              <RecipientField
                label="Cc"
                values={cc}
                onChange={(values) => {
                  touch();
                  setCc(values);
                }}
                input={ccInput}
                onInputChange={(text) => {
                  touch();
                  setCcInput(text);
                }}
                disabled={sending}
                suggest={suggestContacts}
                inputRef={ccInputRef}
                onSubmitEditing={() => bccInputRef.current?.focus()}
              />
            </View>
            <View style={styles.addressRow}>
              <RecipientField
                label="Bcc"
                values={bcc}
                onChange={(values) => {
                  touch();
                  setBcc(values);
                }}
                input={bccInput}
                onInputChange={(text) => {
                  touch();
                  setBccInput(text);
                }}
                disabled={sending}
                suggest={suggestContacts}
                inputRef={bccInputRef}
                onSubmitEditing={() => subjectInputRef.current?.focus()}
              />
            </View>
            <View style={[styles.fromRow, styles.addressRow]}>
              <TouchableOpacity
                style={styles.fromButton}
                onPress={() => setAccountMenuOpen(true)}
                disabled={!multipleAccounts || sending}
                accessibilityRole={multipleAccounts ? 'button' : 'text'}
                accessibilityLabel={`From ${activeAccount?.email ?? 'no account'}`}
                accessibilityHint={multipleAccounts ? 'Choose the account to send from' : undefined}
              >
                <Text style={styles.fromLabel}>From</Text>
                <Text style={styles.fromValue} numberOfLines={1}>
                  {fromEmail}
                </Text>
                {multipleAccounts ? <ChevronDown size={16} color={colors.muted} /> : null}
              </TouchableOpacity>
              {cc.length === 0 && bcc.length === 0 && !ccInput.trim() && !bccInput.trim() ? (
                <TouchableOpacity
                  style={styles.iconButton}
                  onPress={() => setShowCcBcc(false)}
                  accessibilityRole="button"
                  accessibilityLabel="Hide Cc, Bcc and From"
                >
                  <View style={styles.flipped}>
                    <ChevronDown size={16} color={colors.muted} />
                  </View>
                </TouchableOpacity>
              ) : null}
            </View>
          </View>
        ) : (
          <TouchableOpacity
            style={[styles.fromRow, styles.addressRow]}
            onPress={() => {
              tick();
              setShowCcBcc(true);
            }}
            disabled={sending}
            accessibilityRole="button"
            accessibilityLabel={`Show Cc, Bcc and From. Sending from ${activeAccount?.email ?? 'no account'}`}
          >
            <Text style={styles.collapsedSummary} numberOfLines={1}>
              {collapsedAddressSummary(activeAccount?.email ?? null)}
            </Text>
            <ChevronDown size={16} color={colors.muted} />
          </TouchableOpacity>
        )}

        <View style={styles.subjectRow}>
          <TextInput
            ref={subjectInputRef}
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
            editable={!sending && !closing && !closed.current}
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
          editable={!sending && !closing && !closed.current}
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
              style={styles.iconButton}
              onPress={() => setScheduledAt(null)}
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
            style={styles.iconButton}
            onPress={() => setSendError(null)}
            accessibilityRole="button"
            accessibilityLabel="Dismiss error"
          >
            <X size={14} color={colors.muted} />
          </TouchableOpacity>
        </View>
      ) : null}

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
        attaching={attaching}
        hasAttachments={staged.length > 0}
        disabled={sending}
        extras={
          <>
            <TouchableOpacity
              style={[styles.extrasButton, scheduledAt ? styles.extrasButtonActive : null]}
              onPress={() => {
                tick();
                setScheduleOpen(true);
              }}
              disabled={sending}
              accessibilityRole="button"
              accessibilityLabel={scheduledAt ? `Scheduled for ${formatScheduledAt(scheduledAt)}` : 'Schedule send'}
            >
              <Calendar size={20} color={scheduledAt ? colors.accent : colors.textSecondary} />
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.extrasButton}
              onPress={() => {
                tick();
                openAvailability();
              }}
              disabled={sending}
              accessibilityRole="button"
              accessibilityLabel="Available times"
            >
              <Clock size={20} color={colors.textSecondary} />
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.extrasButton, importanceHigh ? styles.extrasButtonActive : null]}
              onPress={() => {
                tick();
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
                onPress={() => {
                  tick();
                  insertSignature();
                }}
                disabled={sending}
                accessibilityRole="button"
                accessibilityLabel="Insert signature"
              >
                <SquarePen size={20} color={colors.textSecondary} />
              </TouchableOpacity>
            ) : null}
          </>
        }
      />

      {sending || toast ? (
        <View style={styles.toast} pointerEvents="box-none" accessibilityLiveRegion="polite">
          <Text style={styles.toastText}>
            {toast ? toast.message : scheduledAt ? 'Scheduling email' : 'Email sending'}
          </Text>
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

      <ComposeSheet visible={closeSheetOpen} onClose={keepEditing} dismissLabel="Dismiss close menu">
        {hasContent ? <TouchableOpacity
          style={styles.menuRow}
          onPress={() => void closeWith('save')}
          accessibilityRole="button"
          accessibilityLabel="Save draft"
        >
          <Text style={styles.menuLabel}>Save draft</Text>
        </TouchableOpacity> : null}
        <TouchableOpacity
          style={styles.menuRow}
          onPress={() => void closeWith('discard')}
          accessibilityRole="button"
          accessibilityLabel="Discard"
        >
          <Text style={styles.destructiveText}>Discard</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.menuRow}
          onPress={keepEditing}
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
    </rn.Animated.View>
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
    paddingBottom: spacing.sm,
  },
  iconButton: {
    width: MIN_TOUCH_TARGET,
    height: MIN_TOUCH_TARGET,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerStatus: {
    flex: 1,
    minWidth: 0,
    alignItems: 'center',
    paddingHorizontal: spacing.xs,
  },
  headerTitle: {
    maxWidth: '100%',
    color: colors.text,
    fontSize: typography.fontSizes.md,
    fontWeight: typography.fontWeights.semibold,
    textAlign: 'center',
  },
  statusText: {
    color: colors.muted,
    fontSize: typography.fontSizes.xs,
  },
  statusError: {
    color: colors.danger,
  },
  sendButton: {
    width: MIN_TOUCH_TARGET,
    height: MIN_TOUCH_TARGET,
    marginLeft: spacing.xs,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radii.full,
    backgroundColor: colors.accent,
  },
  sendPillDisabled: {
    opacity: 0.45,
  },
  extrasButton: {
    width: MIN_TOUCH_TARGET,
    height: MIN_TOUCH_TARGET,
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
  fromButton: {
    flex: 1,
    minWidth: 0,
    minHeight: MIN_TOUCH_TARGET,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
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
  addressRow: {
    minHeight: MIN_TOUCH_TARGET,
    justifyContent: 'center',
    borderBottomWidth: 1,
    borderColor: colors.borderSubtle,
  },
  flipped: {
    transform: [{ rotate: '180deg' }],
  },
  collapsedSummary: {
    flex: 1,
    minWidth: 0,
    color: colors.muted,
    fontSize: typography.fontSizes.base,
  },
  subjectRow: {
    borderBottomWidth: 1,
    borderColor: colors.borderSubtle,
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
    flexShrink: 1,
    color: colors.secondaryAccent,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.medium,
  },
  aiButton: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    minHeight: MIN_TOUCH_TARGET,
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
  menuRow: {
    minHeight: MIN_TOUCH_TARGET,
    justifyContent: 'center',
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
    minHeight: MIN_TOUCH_TARGET,
    justifyContent: 'center',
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
