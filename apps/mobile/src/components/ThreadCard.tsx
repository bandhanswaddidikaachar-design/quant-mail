import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  Check,
  Clock,
  FileText,
  Mail,
  Paperclip,
  ShieldAlert,
  Trash2,
} from 'lucide-react-native';
import * as Haptics from 'expo-haptics';
import { Text, TouchableOpacity, View } from 'react-native';
import { makeStyles, ThemeColors, useTheme } from '../theme/ThemeProvider';
import { radii, spacing, typography } from '../theme/spacing';
import { Draft, Message, Thread } from '../types';
import type { LabeledThread, MailLabel } from '../lib/api-mail';
import {
  avatarColor,
  formatMailDate,
  initialsFor,
  phishingKindOf,
  rn,
  threadMessages,
  threadSenderAddress,
  threadSenderName,
} from '../lib/mail-utils';
import { previewWithoutLinkQueries } from '../lib/snippet-links';
import { FlagIcon, MailOpenIcon, PinIcon, PinOffIcon } from './mail-icons';
import type { ThreadAction } from '../lib/swipe-core';
import {
  accessibilityActionOrder,
  decideSwipe,
  isHorizontalIntent,
  resolveRelease,
  swipeOffset,
  usableSwipeActions,
} from '../lib/swipe-feel';
export { DEFAULT_SWIPE_PREFS, resolveSwipePrefs, SWIPE_PREFS_KEY, type SwipePrefs, type ThreadAction } from '../lib/swipe-core';

/** Short verb phrase used in helper copy, e.g. "archive". */
export function swipeActionVerb(action: ThreadAction | null): string | null {
  switch (action) {
    case 'archive':
      return 'archive';
    case 'trash':
      return 'delete';
    case 'toggleRead':
      return 'mark read or unread';
    case 'toggleFlag':
      return 'flag';
    case 'togglePin':
      return 'pin or unpin';
    case 'snooze':
      return 'snooze';
    default:
      return null;
  }
}

export interface ThreadCardProps {
  thread: Thread;
  onPress: (thread: Thread) => void;
  onAction: (action: ThreadAction, thread: Thread) => void;
  onLongPress?: (thread: Thread) => void;
  selected?: boolean;
  selectionMode?: boolean;
  /** Action fired when the row is swiped to the left. `null` disables the gesture. Defaults to archive. */
  swipeLeft?: ThreadAction | ThreadAction[] | null;
  /** Action fired when the row is swiped to the right. `null` disables the gesture. Defaults to read toggle. */
  swipeRight?: ThreadAction | ThreadAction[] | null;
  onSwipeStart?: () => void;
  /** Show the recipients instead of the sender (Sent view). */
  recipientMode?: boolean;
  /** Label catalog from GET /v1/labels, used to render the thread's label chips. */
  labels?: MailLabel[];
}

const MAX_LABEL_CHIPS = 2;

export interface DraftRowProps {
  draft: Draft;
  onPress: (draft: Draft) => void;
  onDelete: (draft: Draft) => void;
  onSwipeStart?: () => void;
}

interface SwipeActionSpec {
  key: string;
  label: string;
  color: string;
  Icon: any;
}

const AVATAR_SIZE = 36;

function twoLetterInitials(name: string, address?: string): string {
  const init = initialsFor(name || address || 'QM');
  if (init.length >= 2) return init.slice(0, 2);
  const raw = (name || address || 'QM').replace(/[^a-zA-Z0-9]/g, '');
  if (raw.length >= 2) return raw.slice(0, 2).toUpperCase();
  return (raw + 'M').slice(0, 2).toUpperCase();
}

function shortParticipant(value: string): string {
  const trimmed = value.trim();
  const angle = trimmed.indexOf('<');
  if (angle > 0) {
    const name = trimmed.slice(0, angle).replace(/["']/g, '').trim();
    return name || trimmed;
  }
  return trimmed;
}

function recipientLabel(thread: Thread, senderAddress: string, fallback: string): string {
  const sender = senderAddress.toLowerCase();
  const others = (thread.participants ?? [])
    .filter((entry) => !(sender && entry.toLowerCase().includes(sender)))
    .map(shortParticipant)
    .filter((entry) => entry.length > 0);
  if (others.length === 0) return fallback;
  const head = others.slice(0, 2).join(', ');
  return `To: ${head}${others.length > 2 ? ` +${others.length - 2}` : ''}`;
}

function draftSnippet(body: string): string {
  return (body ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
}

const MAX_PREVIEW_CHARS = 120;

/** Collapses whitespace and control characters so previews and spoken labels stay readable. */
function cleanPreviewText(value: string | null | undefined): string {
  return (value ?? '').replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function subjectPreview(subject: string | null | undefined): string {
  return cleanPreviewText(subject) || '(no subject)';
}

function snippetPreview(snippet: string | null | undefined, fallback: string): string {
  // Link queries and fragments can carry magic-link tokens; drop them before truncating so neither
  // the visible preview nor the spoken row label can expose a token or half of one.
  const clean = previewWithoutLinkQueries(cleanPreviewText(snippet));
  if (!clean) return fallback;
  if (clean.length <= MAX_PREVIEW_CHARS) return clean;
  return `${clean.slice(0, MAX_PREVIEW_CHARS - 1).trimEnd()}…`;
}

interface ThreadRowLabelInput {
  selected: boolean;
  unread: boolean;
  flagged: boolean;
  pinned: boolean;
  riskLabel: string | null;
  displayName: string;
  subject: string;
  snippet: string;
  messageCount: number;
  hasAttachment: boolean;
  snoozed: boolean;
  time: string;
}

/** Spoken row name: state first, then sender, subject, preview and visual metadata. */
function threadRowAccessibilityLabel(input: ThreadRowLabelInput): string {
  const parts: string[] = [];
  if (input.selected) parts.push('Selected');
  if (input.unread) parts.push('Unread');
  if (input.flagged) parts.push('Flagged');
  if (input.pinned) parts.push('Pinned');
  if (input.riskLabel) parts.push(input.riskLabel);
  parts.push(cleanPreviewText(input.displayName) || 'Unknown sender');
  parts.push(subjectPreview(input.subject));
  const snippet = snippetPreview(input.snippet, '');
  if (snippet) parts.push(snippet);
  if (input.messageCount > 1) parts.push(`${input.messageCount} messages`);
  if (input.hasAttachment) parts.push('Has attachments');
  if (input.snoozed) parts.push('Snoozed');
  const time = cleanPreviewText(input.time);
  if (time) parts.push(time);
  return parts.join('. ');
}

function specFor(action: ThreadAction | null, thread: Thread, colors: ThemeColors): SwipeActionSpec | null {
  switch (action) {
    case 'archive':
      return { key: 'archive', label: 'Archive', color: colors.swipeArchive, Icon: Archive };
    case 'trash':
      return { key: 'trash', label: 'Delete', color: colors.swipeDelete, Icon: Trash2 };
    case 'toggleRead':
      return {
        key: 'toggleRead',
        label: thread.unread ? 'Read' : 'Unread',
        color: colors.swipeRead,
        Icon: thread.unread ? MailOpenIcon : Mail,
      };
    case 'toggleFlag':
      return {
        key: 'toggleFlag',
        label: thread.flagged ? 'Unflag' : 'Flag',
        color: colors.swipeFlag,
        Icon: FlagIcon,
      };
    case 'togglePin':
      return {
        key: 'togglePin',
        label: thread.pinned ? 'Unpin' : 'Pin',
        color: colors.swipeFlag,
        Icon: thread.pinned ? PinOffIcon : PinIcon,
      };
    case 'snooze':
      return { key: 'snooze', label: 'Snooze', color: colors.swipeSnooze, Icon: Clock };
    default:
      return null;
  }
}

function settle(value: any): void {
  rn.Animated.spring(value, {
    toValue: 0,
    useNativeDriver: true,
    bounciness: 0,
    speed: 18,
  }).start();
}

type SwipeTick = 'arm' | 'deepen' | 'disarm';

/** Threshold feedback. Never throws: haptics are missing on some devices and simulators. */
function tick(kind: SwipeTick): void {
  try {
    const result =
      kind === 'arm'
        ? Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
        : kind === 'deepen'
          ? Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium)
          : Haptics.selectionAsync();
    void Promise.resolve(result).catch(() => undefined);
  } catch {
    // Feedback is optional.
  }
}

function asList(actions: ThreadAction | ThreadAction[] | null | undefined): ThreadAction[] {
  if (actions === null || actions === undefined) return [];
  return Array.isArray(actions) ? actions : [actions];
}

const A11Y_NAME: Record<ThreadAction, string> = {
  archive: 'archive',
  trash: 'trash',
  snooze: 'snooze',
  toggleFlag: 'flag',
  togglePin: 'pin',
  toggleRead: 'read',
};

const A11Y_ACTION: Record<string, ThreadAction> = {
  archive: 'archive',
  trash: 'trash',
  snooze: 'snooze',
  flag: 'toggleFlag',
  pin: 'togglePin',
  read: 'toggleRead',
};

function a11yLabel(action: ThreadAction, thread: Thread): string {
  switch (action) {
    case 'archive':
      return 'Archive';
    case 'trash':
      return 'Move to Trash';
    case 'snooze':
      return 'Snooze';
    case 'toggleFlag':
      return thread.flagged ? 'Unflag' : 'Flag';
    case 'togglePin':
      return thread.pinned ? 'Unpin' : 'Pin';
    default:
      return thread.unread ? 'Mark as read' : 'Mark as unread';
  }
}

interface SwipeRowProps {
  /** Spec revealed while the row is dragged to the left. */
  leftActions: SwipeActionSpec[];
  /** Spec revealed while the row is dragged to the right. */
  rightActions: SwipeActionSpec[];
  onTrigger: (key: string) => void;
  onSwipeStart?: () => void;
  disabled?: boolean;
  resetKey: string;
  children: React.ReactNode;
}

function SwipeRow({
  leftActions,
  rightActions,
  onTrigger,
  onSwipeStart,
  disabled = false,
  resetKey,
  children,
}: SwipeRowProps): React.ReactNode {
  const { colors } = useTheme();
  const styles = useStyles();
  const translateX = useRef(new rn.Animated.Value(0)).current;
  const latest = useRef({ leftActions, rightActions, onTrigger, onSwipeStart, disabled });
  latest.current = { leftActions, rightActions, onTrigger, onSwipeStart, disabled };
  const dragging = useRef(false);
  const armed = useRef<string | null>(null);
  const [previewKey, setPreviewKey] = useState<string | null>(null);
  const leftAction = leftActions.find((action) => action.key === previewKey) ?? leftActions[0];
  const rightAction = rightActions.find((action) => action.key === previewKey) ?? rightActions[0];

  useEffect(() => {
    dragging.current = false;
    armed.current = null;
    setPreviewKey(null);
    translateX.setValue(0);
  }, [resetKey, disabled, translateX]);

  const responder = useMemo(() => {
    const keys = () => ({
      left: latest.current.leftActions.map((action) => action.key),
      right: latest.current.rightActions.map((action) => action.key),
    });
    const finish = (dx: number, vx: number, cancelled: boolean) => {
      const state = latest.current;
      const { left, right } = keys();
      const live = !cancelled && !state.disabled && dragging.current;
      const key = live ? resolveRelease(left, right, dx, vx, armed.current) : null;
      const flicked = key !== null && key !== armed.current;
      dragging.current = false;
      armed.current = null;
      setPreviewKey(null);
      settle(translateX);
      if (key === null) return;
      if (flicked) tick('arm');
      state.onTrigger(key);
    };
    return rn.PanResponder.create({
      onMoveShouldSetPanResponder: (_event: any, gesture: any) => {
        const state = latest.current;
        const { dx, dy } = gesture;
        if (state.disabled || !isHorizontalIntent(dx, dy)) return false;
        return (dx > 0 ? state.rightActions : state.leftActions).length > 0;
      },
      onPanResponderGrant: () => {
        dragging.current = true;
        armed.current = null;
        latest.current.onSwipeStart?.();
      },
      // Once the row owns a horizontal drag, the list must not steal it halfway.
      onPanResponderTerminationRequest: () => !dragging.current,
      onPanResponderMove: (_event: any, { dx }: any) => {
        const state = latest.current;
        if (!dragging.current || state.disabled) return;
        const { left, right } = keys();
        const next = decideSwipe(left, right, dx);
        if (next.armed !== armed.current) {
          tick(next.armed === null ? 'disarm' : armed.current === null ? 'arm' : 'deepen');
        }
        armed.current = next.armed;
        setPreviewKey(next.preview);
        const side = dx < 0 ? state.leftActions : state.rightActions;
        translateX.setValue(next.preview ? swipeOffset(dx, side.length > 1) : 0);
      },
      onPanResponderRelease: (_event: any, { dx, vx }: any) => finish(dx, vx, false),
      onPanResponderTerminate: () => finish(0, 0, true),
    });
  }, [translateX]);

  const rightOpacity = translateX.interpolate({
    inputRange: [0, 24],
    outputRange: [0, 1],
    extrapolate: 'clamp',
  });
  const leftOpacity = translateX.interpolate({
    inputRange: [-24, 0],
    outputRange: [1, 0],
    extrapolate: 'clamp',
  });

  return (
    <View style={styles.swipeShell}>
      {rightAction ? (
        <rn.Animated.View
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={[
            styles.swipeLayer,
            styles.swipeLayerStart,
            { backgroundColor: rightAction.color, opacity: rightOpacity },
          ]}
        >
          <rightAction.Icon size={20} color={colors.headerText} />
          <Text style={styles.swipeLabel}>{rightAction.label}</Text>
        </rn.Animated.View>
      ) : null}
      {leftAction ? (
        <rn.Animated.View
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={[
            styles.swipeLayer,
            styles.swipeLayerEnd,
            { backgroundColor: leftAction.color, opacity: leftOpacity },
          ]}
        >
          <Text style={styles.swipeLabel}>{leftAction.label}</Text>
          <leftAction.Icon size={20} color={colors.headerText} />
        </rn.Animated.View>
      ) : null}
      <rn.Animated.View
        style={[styles.swipeContent, { transform: [{ translateX }] }]}
        {...responder.panHandlers}
      >
        {children}
      </rn.Animated.View>
    </View>
  );
}

export function ThreadCard({
  thread,
  onPress,
  onAction,
  onLongPress,
  selected = false,
  selectionMode = false,
  swipeLeft = 'archive',
  swipeRight = 'toggleRead',
  onSwipeStart,
  recipientMode = false,
  labels,
}: ThreadCardProps): React.ReactNode {
  const { colors } = useTheme();
  const styles = useStyles();
  const ORANGE = colors.secondaryAccent;
  const labeled = thread as LabeledThread;
  const threadLabels = useMemo(() => {
    const ids = labeled.labels ?? [];
    if (ids.length === 0 || !labels || labels.length === 0) return [];
    return ids
      .map((id) => labels.find((label) => label.id === id || label.name === id))
      .filter((label): label is MailLabel => label !== undefined);
  }, [labeled.labels, labels]);
  const senderName = threadSenderName(thread);
  const senderAddress = threadSenderAddress(thread);
  const displayName = recipientMode
    ? recipientLabel(thread, senderAddress, senderName)
    : senderName;
  const phishing = phishingKindOf(thread.phishingVerdict);
  const risky = phishing === 'phishing' || phishing === 'suspicious';
  const riskColor = phishing === 'phishing' ? colors.security.phishing : colors.security.suspicious;
  const hasAttachment =
    labeled.hasAttachments === true ||
    threadMessages(thread).some((message: Message) => (message.attachments?.length ?? 0) > 0);
  const snoozedAt = thread.folder === 'SNOOZED' && thread.snoozedUntil ? thread.snoozedUntil : null;
  const unread = thread.unread;
  const riskLabel =
    phishing === 'phishing' ? 'Phishing risk' : phishing === 'suspicious' ? 'Suspicious sender' : null;
  const timeLabel = formatMailDate(snoozedAt ?? thread.lastMessageAt);
  const rowLabel = threadRowAccessibilityLabel({
    selected,
    unread,
    flagged: thread.flagged,
    pinned: Boolean(thread.pinned),
    riskLabel,
    displayName,
    subject: thread.subject,
    snippet: thread.snippet,
    messageCount: thread.messageCount,
    hasAttachment,
    snoozed: Boolean(snoozedAt),
    time: timeLabel,
  });

  const specs = (actions: ThreadAction | ThreadAction[] | null) =>
    usableSwipeActions(asList(actions), thread.folder)
      .map((action) => specFor(action, thread, colors))
      .filter((spec): spec is SwipeActionSpec => spec !== null);
  const trigger = (key: string) => onAction(key as ThreadAction, thread);
  // Screen-reader actions mirror the swipe configuration, so the user's own actions come first.
  // In selection mode swipe and the inline Flag are off, so screen readers only get Select/Deselect.
  const a11yActions = selectionMode
    ? []
    : accessibilityActionOrder(asList(swipeLeft), asList(swipeRight), thread.folder);
  const selectActionName = 'select';

  return (
    <SwipeRow
      leftActions={specs(swipeLeft)}
      rightActions={specs(swipeRight)}
      onTrigger={trigger}
      onSwipeStart={onSwipeStart}
      disabled={selectionMode}
      resetKey={thread.threadId}
    >
      <TouchableOpacity
        activeOpacity={0.85}
        onPress={() => onPress(thread)}
        onLongPress={() => {
          if (onLongPress) onLongPress(thread);
        }}
        delayLongPress={260}
        accessibilityRole="button"
        accessibilityLabel={rowLabel}
        accessibilityHint={
          selectionMode
            ? 'Double tap to select or deselect.'
            : 'Double tap to open. Actions are available in the actions menu.'
        }
        accessibilityState={{ selected }}
        accessibilityActions={[
          ...a11yActions.map((action) => ({ name: A11Y_NAME[action], label: a11yLabel(action, thread) })),
          { name: selectActionName, label: selected ? 'Deselect' : 'Select' },
        ]}
        onAccessibilityAction={(event: any) => {
          const name = event.nativeEvent.actionName as string;
          if (name === selectActionName) {
            if (selectionMode) onPress(thread);
            else onLongPress?.(thread);
            return;
          }
          const action = A11Y_ACTION[name];
          if (action && !selectionMode) onAction(action, thread);
        }}
        style={[styles.card, selected && styles.cardSelected]}
      >
        <View style={styles.gutter}>{unread ? <View style={styles.unreadDot} /> : null}</View>

        <TouchableOpacity
          activeOpacity={0.72}
          hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
          onPress={() => {
            if (selectionMode) onPress(thread);
            else onLongPress?.(thread);
          }}
          accessibilityRole="checkbox"
          accessibilityState={{ checked: selected }}
          accessibilityLabel={selected ? `Deselect ${displayName}` : `Select ${displayName}`}
          style={[
            styles.avatar,
            selectionMode
              ? selected
                ? styles.selectedAvatar
                : styles.unselectedAvatar
              : { backgroundColor: avatarColor(senderAddress || senderName) },
          ]}
        >
          {selectionMode ? (
            selected ? <Check size={18} color={colors.textInverse} /> : null
          ) : (
            <Text style={styles.avatarText}>{twoLetterInitials(senderName, senderAddress)}</Text>
          )}
        </TouchableOpacity>

        <View style={styles.content}>
          <View style={styles.lineOne}>
            <Text
              style={[styles.sender, unread && styles.senderUnread]}
              numberOfLines={1}
            >
              {displayName}
            </Text>
            {thread.messageCount > 1 ? (
              <Text style={styles.count}>{thread.messageCount}</Text>
            ) : null}
            <View style={styles.flexSpacer} />
            {thread.pinned ? (
              <View
                style={styles.inlineIcon}
                accessible={false}
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
              >
                <PinIcon size={12} color={colors.accent} />
              </View>
            ) : null}
            {risky ? (
              <View
                style={styles.inlineIcon}
                accessible={false}
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
              >
                <ShieldAlert size={13} color={riskColor} />
              </View>
            ) : null}
            {snoozedAt ? (
              <View
                style={styles.inlineIcon}
                accessible={false}
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
              >
                <Clock size={12} color={ORANGE} />
              </View>
            ) : null}
            <Text
              style={[
                styles.time,
                unread && styles.timeUnread,
                snoozedAt ? { color: ORANGE } : null,
              ]}
              numberOfLines={1}
            >
              {timeLabel}
            </Text>
          </View>

          <Text style={[styles.subject, unread && styles.subjectUnread]} numberOfLines={1}>
            {subjectPreview(thread.subject)}
          </Text>

          <View style={styles.lineThree}>
            <Text style={styles.snippet} numberOfLines={2}>
              {snippetPreview(thread.snippet, 'No preview text')}
            </Text>
            {hasAttachment ? (
              <View
                style={styles.inlineIcon}
                accessible={false}
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
              >
                <Paperclip size={13} color={colors.muted} />
              </View>
            ) : null}
            <TouchableOpacity
              onPress={() => onAction('toggleFlag', thread)}
              disabled={selectionMode}
              hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
              style={styles.starToggle}
              accessibilityRole="button"
              accessibilityLabel={thread.flagged ? 'Remove flag' : 'Flag conversation'}
              accessibilityState={{ disabled: selectionMode, selected: thread.flagged }}
            >
              <FlagIcon
                size={15}
                color={thread.flagged ? colors.flag : colors.textDisabled}
                fill={thread.flagged ? colors.flag : 'transparent'}
              />
            </TouchableOpacity>
          </View>

          {threadLabels.length > 0 ? (
            <View style={styles.labelRow}>
              {threadLabels.slice(0, MAX_LABEL_CHIPS).map((label) => (
                <View
                  key={label.id}
                  style={[styles.labelChip, { borderColor: label.color || colors.border }]}
                >
                  <View style={[styles.labelDot, { backgroundColor: label.color || colors.muted }]} />
                  <Text style={styles.labelText} numberOfLines={1}>
                    {label.name}
                  </Text>
                </View>
              ))}
              {threadLabels.length > MAX_LABEL_CHIPS ? (
                <Text style={styles.labelMore}>+{threadLabels.length - MAX_LABEL_CHIPS}</Text>
              ) : null}
            </View>
          ) : null}
        </View>
        <View style={styles.separator} />
      </TouchableOpacity>
    </SwipeRow>
  );
}

export function DraftRow({
  draft,
  onPress,
  onDelete,
  onSwipeStart,
}: DraftRowProps): React.ReactNode {
  const { colors } = useTheme();
  const styles = useStyles();
  const recipients = (draft.to ?? []).map(shortParticipant).filter((entry) => entry.length > 0);
  const recipientText = recipients.length > 0 ? recipients.join(', ') : 'No recipient';
  const snippet = draftSnippet(draft.body);
  const deleteSpec: SwipeActionSpec = {
    key: 'delete',
    label: 'Delete',
    color: colors.danger,
    Icon: Trash2,
  };

  return (
    <SwipeRow
      leftActions={[deleteSpec]}
      rightActions={[deleteSpec]}
      onTrigger={() => onDelete(draft)}
      onSwipeStart={onSwipeStart}
      resetKey={draft.draftId}
    >
      <TouchableOpacity
        activeOpacity={0.85}
        onPress={() => onPress(draft)}
        accessibilityRole="button"
        accessibilityLabel={`Draft to ${cleanPreviewText(recipientText) || 'No recipient'}. ${subjectPreview(draft.subject)}. ${snippetPreview(snippet, 'No content yet')}. ${cleanPreviewText(formatMailDate(draft.updatedAt))}`}
        accessibilityHint="Tap to continue editing, swipe to delete"
        accessibilityActions={[{ name: 'delete', label: 'Delete draft' }]}
        onAccessibilityAction={(event: any) => {
          if (event.nativeEvent.actionName === 'delete') onDelete(draft);
        }}
        style={styles.card}
      >
        <View style={styles.gutter} />
        <View style={[styles.avatar, styles.draftAvatar]}>
          <FileText size={17} color={colors.muted} />
        </View>
        <View style={styles.content}>
          <View style={styles.lineOne}>
            <Text style={[styles.sender, styles.senderUnread]} numberOfLines={1}>
              {recipientText}
            </Text>
            <View style={styles.flexSpacer} />
            <Text style={styles.time} numberOfLines={1}>
              {formatMailDate(draft.updatedAt)}
            </Text>
          </View>
          <Text style={styles.subject} numberOfLines={1}>
            {subjectPreview(draft.subject)}
          </Text>
          <View style={styles.lineThree}>
            <Text style={styles.draftTag}>Draft</Text>
            <Text style={styles.snippet} numberOfLines={2}>
              {snippetPreview(snippet, 'No content yet')}
            </Text>
          </View>
        </View>
        <View style={styles.separator} />
      </TouchableOpacity>
    </SwipeRow>
  );
}

const SKELETON_WIDTHS: Array<[number, string, string]> = [
  [120, '78%', '92%'],
  [96, '64%', '84%'],
  [140, '88%', '70%'],
];

export function ThreadCardSkeleton({ index = 0 }: { index?: number }): React.ReactNode {
  const styles = useStyles();
  const pulse = useRef(new rn.Animated.Value(0.45)).current;

  useEffect(() => {
    const loop = rn.Animated.loop(
      rn.Animated.sequence([
        rn.Animated.timing(pulse, { toValue: 1, duration: 700, useNativeDriver: true }),
        rn.Animated.timing(pulse, { toValue: 0.45, duration: 700, useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [pulse]);

  const widths = SKELETON_WIDTHS[index % SKELETON_WIDTHS.length] ?? SKELETON_WIDTHS[0]!;

  return (
    <rn.Animated.View style={[styles.card, { opacity: pulse }]} accessibilityElementsHidden>
      <View style={styles.gutter} />
      <View style={[styles.avatar, styles.skeletonBlock]} />
      <View style={styles.content}>
        <View style={styles.lineOne}>
          <View style={[styles.skeletonBar, { width: widths[0] }]} />
          <View style={styles.flexSpacer} />
          <View style={[styles.skeletonBar, { width: 36 }]} />
        </View>
        <View style={[styles.skeletonBar, { width: widths[1], marginTop: 8 }]} />
        <View style={[styles.skeletonBar, { width: widths[2], marginTop: 8 }]} />
      </View>
    </rn.Animated.View>
  );
}

const useStyles = makeStyles((colors) => ({
  skeletonBlock: {
    backgroundColor: colors.surfaceElevated,
  },
  skeletonBar: {
    height: 10,
    borderRadius: radii.sm,
    backgroundColor: colors.surfaceElevated,
  },
  swipeShell: {
    backgroundColor: colors.background,
  },
  swipeLayer: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 0,
    right: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
  },
  swipeLayerStart: {
    justifyContent: 'flex-start',
  },
  swipeLayerEnd: {
    justifyContent: 'flex-end',
  },
  swipeLabel: {
    color: colors.headerText,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.bold,
  },
  swipeContent: {
    backgroundColor: colors.background,
  },
  card: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    minHeight: 64,
    backgroundColor: colors.background,
    paddingVertical: 11,
    paddingRight: 14,
  },
  cardSelected: {
    backgroundColor: colors.selected,
  },
  gutter: {
    width: 16,
    alignItems: 'center',
    paddingTop: 6,
  },
  unreadDot: {
    width: 8,
    height: 8,
    borderRadius: radii.full,
    backgroundColor: colors.unread,
  },
  avatar: {
    width: AVATAR_SIZE,
    height: AVATAR_SIZE,
    borderRadius: radii.full,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 10,
  },
  avatarText: {
    color: colors.text,
    fontSize: typography.fontSizes.xs,
    fontWeight: typography.fontWeights.heavy,
    letterSpacing: typography.letterSpacing.wide,
  },
  selectedAvatar: {
    backgroundColor: colors.brand,
  },
  unselectedAvatar: {
    borderWidth: 1.5,
    borderColor: colors.muted,
  },
  draftAvatar: {
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  content: {
    flex: 1,
    minWidth: 0,
  },
  lineOne: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  flexSpacer: {
    flex: 1,
  },
  sender: {
    color: colors.textSecondary,
    fontSize: typography.fontSizes.base,
    lineHeight: 20,
    fontWeight: typography.fontWeights.medium,
    flexShrink: 1,
  },
  senderUnread: {
    color: colors.text,
    fontWeight: typography.fontWeights.bold,
  },
  count: {
    color: colors.muted,
    fontSize: typography.fontSizes.xs,
    fontWeight: typography.fontWeights.medium,
  },
  inlineIcon: {
    justifyContent: 'center',
    alignItems: 'center',
  },
  time: {
    color: colors.muted,
    fontSize: typography.fontSizes.xs,
    flexShrink: 0,
  },
  timeUnread: {
    color: colors.unread,
    fontWeight: typography.fontWeights.semibold,
  },
  subject: {
    color: colors.textSecondary,
    fontSize: 14,
    lineHeight: 19,
    fontWeight: typography.fontWeights.regular,
    marginTop: 1,
  },
  subjectUnread: {
    color: colors.text,
    fontWeight: typography.fontWeights.semibold,
  },
  lineThree: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    marginTop: 1,
  },
  snippet: {
    flex: 1,
    minWidth: 0,
    color: colors.muted,
    fontSize: typography.fontSizes.sm,
    lineHeight: typography.lineHeights.sm,
  },
  starToggle: {
    minWidth: 44,
    minHeight: 44,
    marginVertical: -12,
    marginRight: -12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  draftTag: {
    color: colors.danger,
    fontSize: typography.fontSizes.sm,
    lineHeight: typography.lineHeights.sm,
    fontWeight: typography.fontWeights.semibold,
  },
  separator: {
    position: 'absolute',
    left: 16 + AVATAR_SIZE + 10,
    right: 0,
    bottom: 0,
    height: 1,
    backgroundColor: colors.borderSubtle,
  },
  labelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: spacing.xs,
    marginTop: 4,
  },
  labelChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    maxWidth: 140,
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: radii.full,
    borderWidth: 1,
    backgroundColor: colors.surface,
  },
  labelDot: {
    width: 6,
    height: 6,
    borderRadius: radii.full,
  },
  labelText: {
    flexShrink: 1,
    color: colors.textSecondary,
    fontSize: typography.fontSizes.tiny,
    fontWeight: typography.fontWeights.medium,
  },
  labelMore: {
    color: colors.muted,
    fontSize: typography.fontSizes.tiny,
  },
}));
