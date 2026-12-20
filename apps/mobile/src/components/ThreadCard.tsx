import React, { useEffect, useMemo, useRef } from 'react';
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
import { FlagIcon, MailOpenIcon, PinIcon, PinOffIcon } from './mail-icons';

export type ThreadAction = 'toggleRead' | 'toggleFlag' | 'togglePin' | 'archive' | 'trash' | 'snooze';

export interface SwipePrefs {
  left: ThreadAction | null;
  right: ThreadAction | null;
}

export const SWIPE_PREFS_KEY = 'quantmail.swipePrefs';

export const DEFAULT_SWIPE_PREFS: SwipePrefs = { left: 'archive', right: 'toggleRead' };

function normalizeSwipeAction(value: unknown, fallback: ThreadAction | null): ThreadAction | null {
  if (value === null) return null;
  // Settings stores an ordered list per side (short swipe first); the row acts on the first entry.
  if (Array.isArray(value)) return value.length === 0 ? null : normalizeSwipeAction(value[0], fallback);
  if (typeof value !== 'string') return fallback;
  const key = value.toLowerCase().replace(/[^a-z]/g, '');
  switch (key) {
    case 'archive':
      return 'archive';
    case 'trash':
    case 'delete':
      return 'trash';
    case 'read':
    case 'unread':
    case 'markread':
    case 'markunread':
    case 'toggleread':
    case 'readtoggle':
      return 'toggleRead';
    case 'star':
    case 'starred':
    case 'flag':
    case 'toggleflag':
    case 'togglestar':
      return 'toggleFlag';
    case 'pin':
    case 'unpin':
    case 'pinned':
    case 'togglepin':
      return 'togglePin';
    case 'snooze':
      return 'snooze';
    case 'none':
    case 'off':
    case 'disabled':
      return null;
    default:
      return fallback;
  }
}

/** Converts the raw stored swipe preference object into canonical actions with safe defaults. */
export function resolveSwipePrefs(raw: unknown): SwipePrefs {
  if (!raw || typeof raw !== 'object') return DEFAULT_SWIPE_PREFS;
  const record = raw as Record<string, unknown>;
  return {
    left: normalizeSwipeAction(record.left, DEFAULT_SWIPE_PREFS.left),
    right: normalizeSwipeAction(record.right, DEFAULT_SWIPE_PREFS.right),
  };
}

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
  swipeLeft?: ThreadAction | null;
  /** Action fired when the row is swiped to the right. `null` disables the gesture. Defaults to read toggle. */
  swipeRight?: ThreadAction | null;
  /** Called when a horizontal swipe begins; lets the parent refresh swipe preferences. */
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

const SWIPE_THRESHOLD = 96;
const SWIPE_MAX = 132;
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

interface SwipeRowProps {
  /** Spec revealed while the row is dragged to the left. */
  leftAction: SwipeActionSpec | null;
  /** Spec revealed while the row is dragged to the right. */
  rightAction: SwipeActionSpec | null;
  onTrigger: (key: string) => void;
  onSwipeStart?: () => void;
  disabled?: boolean;
  resetKey: string;
  children: React.ReactNode;
}

function SwipeRow({
  leftAction,
  rightAction,
  onTrigger,
  onSwipeStart,
  disabled = false,
  resetKey,
  children,
}: SwipeRowProps): React.ReactNode {
  const { colors } = useTheme();
  const styles = useStyles();
  const translateX = useRef(new rn.Animated.Value(0)).current;
  const latest = useRef({ leftAction, rightAction, onTrigger, onSwipeStart, disabled });
  latest.current = { leftAction, rightAction, onTrigger, onSwipeStart, disabled };

  useEffect(() => {
    translateX.setValue(0);
  }, [resetKey, translateX]);

  const responder = useMemo(
    () =>
      rn.PanResponder.create({
        onMoveShouldSetPanResponder: (_event: any, gesture: any) => {
          const state = latest.current;
          if (state.disabled) return false;
          if (Math.abs(gesture.dx) < 12 || Math.abs(gesture.dx) <= Math.abs(gesture.dy)) return false;
          return gesture.dx > 0 ? state.rightAction !== null : state.leftAction !== null;
        },
        onPanResponderGrant: () => {
          const callback = latest.current.onSwipeStart;
          if (callback) callback();
        },
        onPanResponderMove: (_event: any, gesture: any) => {
          const state = latest.current;
          let dx: number = gesture.dx;
          if (dx > 0 && !state.rightAction) dx = 0;
          if (dx < 0 && !state.leftAction) dx = 0;
          translateX.setValue(Math.max(-SWIPE_MAX, Math.min(SWIPE_MAX, dx)));
        },
        onPanResponderRelease: (_event: any, gesture: any) => {
          const state = latest.current;
          if (gesture.dx >= SWIPE_THRESHOLD && state.rightAction) {
            state.onTrigger(state.rightAction.key);
          } else if (gesture.dx <= -SWIPE_THRESHOLD && state.leftAction) {
            state.onTrigger(state.leftAction.key);
          }
          settle(translateX);
        },
        onPanResponderTerminate: () => settle(translateX),
      }),
    [translateX],
  );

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

  const trigger = (key: string) => onAction(key as ThreadAction, thread);

  return (
    <SwipeRow
      leftAction={specFor(swipeLeft, thread, colors)}
      rightAction={specFor(swipeRight, thread, colors)}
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
        accessibilityLabel={`${selected ? 'Selected. ' : ''}${unread ? 'Unread. ' : ''}${displayName}. ${thread.subject}`}
        accessibilityHint="Tap to open, long press to select, swipe for quick actions"
        accessibilityActions={[
          { name: 'archive', label: 'Archive' },
          { name: 'trash', label: 'Trash' },
          { name: 'snooze', label: 'Snooze' },
          { name: 'flag', label: thread.flagged ? 'Unflag' : 'Flag' },
          { name: 'pin', label: thread.pinned ? 'Unpin' : 'Pin' },
          { name: 'read', label: unread ? 'Mark as read' : 'Mark as unread' },
        ]}
        onAccessibilityAction={(event: any) => {
          const name = event.nativeEvent.actionName;
          if (name === 'archive') onAction('archive', thread);
          else if (name === 'trash') onAction('trash', thread);
          else if (name === 'snooze') onAction('snooze', thread);
          else if (name === 'flag') onAction('toggleFlag', thread);
          else if (name === 'pin') onAction('togglePin', thread);
          else if (name === 'read') onAction('toggleRead', thread);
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
              <View style={styles.inlineIcon} accessibilityLabel="Pinned">
                <PinIcon size={12} color={colors.accent} />
              </View>
            ) : null}
            {risky ? (
              <View style={styles.inlineIcon}>
                <ShieldAlert size={13} color={riskColor} />
              </View>
            ) : null}
            {snoozedAt ? (
              <View style={styles.inlineIcon}>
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
              {formatMailDate(snoozedAt ?? thread.lastMessageAt)}
            </Text>
          </View>

          <Text style={[styles.subject, unread && styles.subjectUnread]} numberOfLines={1}>
            {thread.subject || '(no subject)'}
          </Text>

          <View style={styles.lineThree}>
            <Text style={styles.snippet} numberOfLines={1}>
              {thread.snippet || 'No preview text'}
            </Text>
            {hasAttachment ? (
              <View style={styles.inlineIcon} accessibilityLabel="Has attachments">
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
      leftAction={deleteSpec}
      rightAction={deleteSpec}
      onTrigger={() => onDelete(draft)}
      onSwipeStart={onSwipeStart}
      resetKey={draft.draftId}
    >
      <TouchableOpacity
        activeOpacity={0.85}
        onPress={() => onPress(draft)}
        accessibilityRole="button"
        accessibilityLabel={`Draft to ${recipientText}. ${draft.subject || 'No subject'}`}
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
            {draft.subject || '(no subject)'}
          </Text>
          <View style={styles.lineThree}>
            <Text style={styles.draftTag}>Draft</Text>
            <Text style={styles.snippet} numberOfLines={1}>
              {snippet || 'No content yet'}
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
