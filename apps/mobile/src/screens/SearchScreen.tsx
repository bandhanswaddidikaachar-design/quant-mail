/**
 * QuantMail Mobile - Search
 *  - Autofocused field with clear and cancel
 *  - 300 ms debounced query against GET /v1/mail/threads (q, unread, hasAttachments, flaggedOnly, pinned, mentions)
 *  - People from GET /v1/contacts; falls back to matching thread participants if that call fails
 *  - Filter pills (Unread, Flagged, Attachments, Mentions me, Pinned) in the header; All clears them
 *  - Horizontal People strip; tapping a person searches their address
 *  - Recent searches stored on the device, each removable
 *  - Highlighted matches and explicit loading / error / no-results states
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AccessibilityInfo, ActivityIndicator, FlatList, RefreshControl, ScrollView, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useNavigation, useRoute } from '@react-navigation/native';
import type { RootTabParamList } from '../types';
import { Clock, Mail, Paperclip, Search, X, XCircle } from 'lucide-react-native';
import { makeStyles, useTheme } from '../theme/ThemeProvider';
import { radii, spacing, typography } from '../theme/spacing';
import { storage } from '../lib/storage';
import { previewWithoutLinkQueries } from '../lib/snippet-links';
import { avatarColor, formatMailDate, initialsFor, threadSenderName } from '../lib/mail-utils';
import { ContactSuggestion, errorText, searchContacts, SearchThread } from '../lib/api-settings';
import { apiClient } from '../lib/api-client';
import {
  addRecent,
  buildSearchParams,
  dedupePeople,
  EMPTY_FILTERS,
  hasActiveFilter,
  parseRecents,
  peopleFromParticipants,
  type PersonCandidate,
  personShortLabel,
  removeRecent,
  resultSummary,
  searchKey,
  SEARCH_FILTER_PILLS,
  type SearchFilterKey,
  type SearchFilters,
  threadResultLabel,
  toggleFilter,
} from '../lib/search-core';

const RECENTS_KEY = 'quantmail:search:recents';
const DEBOUNCE_MS = 300;
const RESULT_LIMIT = 40;
const PEOPLE_MAX = 5;

type SearchStatus = 'idle' | 'loading' | 'done' | 'error';

type PersonRow = PersonCandidate;

type ListRow =
  | { key: string; kind: 'header'; title: string }
  | { key: string; kind: 'thread'; thread: SearchThread };

/** Renders text with every case-insensitive occurrence of `needle` highlighted. */
function Highlighted({
  text,
  needle,
  style,
  highlightStyle,
  numberOfLines,
}: {
  text: string;
  needle: string;
  style: object;
  highlightStyle: object;
  numberOfLines?: number;
}): React.ReactElement {
  const target = needle.trim().toLowerCase();
  if (!target || !text) {
    return (
      <Text style={style} numberOfLines={numberOfLines}>
        {text}
      </Text>
    );
  }
  const lower = text.toLowerCase();
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  let idx = lower.indexOf(target);
  while (idx !== -1) {
    if (idx > cursor) parts.push(<Text key={`p-${cursor}`}>{text.slice(cursor, idx)}</Text>);
    parts.push(
      <Text key={`h-${idx}`} style={highlightStyle}>
        {text.slice(idx, idx + target.length)}
      </Text>
    );
    cursor = idx + target.length;
    idx = lower.indexOf(target, cursor);
  }
  if (cursor < text.length) parts.push(<Text key={`p-${cursor}`}>{text.slice(cursor)}</Text>);
  return (
    <Text style={style} numberOfLines={numberOfLines}>
      {parts}
    </Text>
  );
}

/**
 * Thread search with every filter the /v1/mail/threads route reads (search-core.buildSearchParams).
 * api-settings.searchThreads only forwards unread and hasAttachments, so flagged, pinned and
 * mentions go through the same endpoint here.
 */
async function fetchSearchThreads(query: string, filters: SearchFilters): Promise<SearchThread[]> {
  const res = await apiClient.call<{ threads?: SearchThread[] }>('/v1/mail/threads', {
    params: buildSearchParams(query, filters, RESULT_LIMIT),
  });
  return Array.isArray(res?.threads) ? res.threads : [];
}

function announce(message: string): void {
  // accessibilityLiveRegion is Android-only; VoiceOver needs an explicit announcement.
  const info = AccessibilityInfo as { announceForAccessibility?: (text: string) => void };
  info.announceForAccessibility?.(message);
}

function fromContacts(contacts: ContactSuggestion[]): PersonRow[] {
  return dedupePeople(contacts.map((c) => ({ email: c.email, name: c.name, count: c.count })), PEOPLE_MAX);
}

export const SearchScreen: React.FC = () => {
  const insets = useSafeAreaInsets();
  const navigation = useNavigation<any>();
  const styles = useStyles();
  const { colors } = useTheme();
  const inputRef = useRef<any>(null);
  const requestSeq = useRef(0);

  const route = useRoute<{ params?: RootTabParamList['Search'] }>();
  const initialQuery = route.params?.query;
  const [query, setQuery] = useState(initialQuery ?? '');
  const [debouncedQuery, setDebouncedQuery] = useState(initialQuery?.trim() ?? '');
  const [filters, setFilters] = useState<SearchFilters>(EMPTY_FILTERS);
  const [summary, setSummary] = useState('');
  const [focused, setFocused] = useState(false);
  const [recents, setRecents] = useState<string[]>([]);
  const [results, setResults] = useState<SearchThread[]>([]);
  const [people, setPeople] = useState<PersonRow[]>([]);
  const [status, setStatus] = useState<SearchStatus>('idle');
  const [error, setError] = useState<string | null>(null);
  const [retryToken, setRetryToken] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const pending = useRef(false);
  const lastSearch = useRef('');

  const refresh = () => {
    if (pending.current) return;
    pending.current = true;
    // The effect clears the error banner as soon as it reruns; without this the list would sit
    // blank (status stays 'error', which renders no loading state) until the retry resolves.
    if (status === 'error') setStatus('loading');
    setRefreshing(true);
    setRetryToken((n) => n + 1);
  };

  useEffect(() => {
    if (initialQuery === undefined) return;
    setQuery(initialQuery);
    setDebouncedQuery(initialQuery.trim());
    setFilters(EMPTY_FILTERS);
    navigation.setParams({ query: undefined });
  }, [initialQuery, navigation]);

  useEffect(() => {
    if (initialQuery) return;
    const timer = setTimeout(() => inputRef.current?.focus(), 50);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    let active = true;
    storage
      .getItem(RECENTS_KEY)
      .then((raw) => {
        if (active) setRecents(parseRecents(raw));
      })
      .catch(() => {
        // Recents are optional; a failed read just shows none.
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query.trim()), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query]);

  const hasFilter = hasActiveFilter(filters);
  const currentKey = searchKey(debouncedQuery, filters);

  useEffect(() => {
    const seq = ++requestSeq.current;
    const key = currentKey;
    const sameSearch = key === lastSearch.current;
    lastSearch.current = key;
    if (!debouncedQuery && !hasFilter) {
      pending.current = false;
      setRefreshing(false);
      setResults([]);
      setPeople([]);
      setError(null);
      setSummary('');
      setStatus('idle');
      return;
    }

    pending.current = true;
    if (!sameSearch) {
      setResults([]);
      setPeople([]);
      setStatus('loading');
    }
    setError(null);
    const threadsReq = fetchSearchThreads(debouncedQuery, filters);
    const contactsReq = debouncedQuery ? searchContacts(debouncedQuery) : Promise.resolve<ContactSuggestion[]>([]);

    Promise.allSettled([threadsReq, contactsReq]).then(([threadsRes, contactsRes]) => {
      if (seq !== requestSeq.current) return;
      pending.current = false;
      setRefreshing(false);
      if (threadsRes.status === 'rejected') {
        const message = errorText(threadsRes.reason, 'Search request failed.');
        setError(message);
        setStatus('error');
        announce(message);
        return;
      }
      const threads = threadsRes.value;
      let nextPeople: PersonRow[] = [];
      if (debouncedQuery) {
        nextPeople =
          contactsRes.status === 'fulfilled' && contactsRes.value.length > 0
            ? fromContacts(contactsRes.value)
            : peopleFromParticipants(threads.map((thread) => thread.participants), debouncedQuery, PEOPLE_MAX);
      }
      setResults(threads);
      setPeople(nextPeople);
      setStatus('done');
      const spoken = resultSummary(threads.length, nextPeople.length, RESULT_LIMIT);
      setSummary(spoken);
      if (!sameSearch) announce(spoken);
    });
    // currentKey covers the query and every filter.
  }, [currentKey, hasFilter, retryToken]);

  const persistRecent = (term: string) => {
    if (!term.trim()) return;
    setRecents((prev) => {
      const next = addRecent(prev, term);
      storage.setItem(RECENTS_KEY, JSON.stringify(next)).catch(() => {});
      return next;
    });
  };

  const forgetRecent = (term: string) => {
    setRecents((prev) => {
      const next = removeRecent(prev, term);
      if (next.length === 0) storage.removeItem(RECENTS_KEY).catch(() => {});
      else storage.setItem(RECENTS_KEY, JSON.stringify(next)).catch(() => {});
      return next;
    });
  };

  const clearRecents = () => {
    setRecents([]);
    storage.removeItem(RECENTS_KEY).catch(() => {});
  };

  const clearQuery = () => {
    setQuery('');
    inputRef.current?.focus();
  };

  const cancelSearch = () => {
    setQuery('');
    inputRef.current?.blur();
    if (navigation.canGoBack && navigation.canGoBack()) navigation.goBack();
  };

  const openThread = (thread: SearchThread) => {
    persistRecent(debouncedQuery || query);
    navigation.navigate('ThreadDetail', { threadId: thread.threadId, subject: thread.subject });
  };

  const rows = useMemo<ListRow[]>(() => {
    const out: ListRow[] = [];
    if (results.length > 0) {
      out.push({ key: 'h-messages', kind: 'header', title: 'Messages' });
      results.forEach((thread) => out.push({ key: `t-${thread.threadId}`, kind: 'thread', thread }));
    }
    return out;
  }, [results]);

  const searchPerson = (person: PersonRow) => {
    persistRecent(debouncedQuery || query);
    setQuery(person.email);
  };

  /** Horizontal people strip (Outlook iOS search: avatars with the name underneath). */
  const renderPeople = () =>
    people.length === 0 ? null : (
      <View style={styles.peopleSection}>
        <Text style={styles.sectionHeaderText} accessibilityRole="header">
          People
        </Text>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.peopleStrip}
        >
          {people.map((person) => (
            <TouchableOpacity
              key={person.email}
              style={styles.personTile}
              activeOpacity={0.7}
              accessibilityRole="button"
              accessibilityLabel={`Search mail from ${person.name || person.email}`}
              onPress={() => searchPerson(person)}
            >
              <View style={[styles.personAvatar, { backgroundColor: avatarColor(person.email) }]}>
                <Text style={styles.personAvatarText}>{initialsFor(person.name || person.email)}</Text>
              </View>
              <Text style={styles.personLabel} numberOfLines={1}>
                {personShortLabel(person)}
              </Text>
            </TouchableOpacity>
          ))}
        </ScrollView>
      </View>
    );

  const renderThread = (thread: SearchThread) => {
    const sender = threadSenderName(thread) || 'Unknown sender';
    const date = thread.lastMessageAt ? formatMailDate(thread.lastMessageAt) : '';
    return (
      <TouchableOpacity
        style={styles.row}
        activeOpacity={0.7}
        onPress={() => openThread(thread)}
        accessibilityRole="button"
        accessibilityLabel={threadResultLabel({
          unread: thread.unread === true,
          flagged: thread.flagged === true,
          hasAttachments: thread.hasAttachments === true,
          sender,
          subject: thread.subject,
          date,
        })}
        accessibilityHint="Opens the conversation"
      >
        <View style={styles.unreadDotSlot}>{thread.unread ? <View style={styles.unreadDot} /> : null}</View>
        <View style={[styles.threadAvatar, { backgroundColor: avatarColor(sender || thread.threadId) }]}>
          <Text style={styles.avatarText}>{initialsFor(sender || '?')}</Text>
        </View>
        <View style={styles.rowBody}>
          <View style={styles.threadHeaderRow}>
            <Text style={[styles.senderText, thread.unread ? styles.unreadText : null]} numberOfLines={1}>
              {sender}
            </Text>
            {thread.hasAttachments ? <Paperclip size={12} color={colors.muted} /> : null}
            <Text style={styles.metaText}>{date}</Text>
          </View>
          <Highlighted
            text={thread.subject || '(no subject)'}
            needle={debouncedQuery}
            style={[styles.subjectText, thread.unread ? styles.unreadText : null]}
            highlightStyle={styles.highlight}
            numberOfLines={1}
          />
          <Highlighted
            text={previewWithoutLinkQueries(thread.snippet)}
            needle={debouncedQuery}
            style={styles.snippetText}
            highlightStyle={styles.highlight}
            numberOfLines={2}
          />
        </View>
      </TouchableOpacity>
    );
  };

  const trimmedQuery = query.trim();
  const awaitingDebounce = trimmedQuery !== debouncedQuery;
  const idle = !trimmedQuery && !hasFilter;

  const renderBody = () => {
    if (idle) {
      if (recents.length === 0) {
        return (
          <View style={styles.centerBox}>
            <Search size={36} color={colors.border} />
            <Text style={styles.emptyTitle}>Search your email</Text>
            <Text style={styles.emptySubtitle}>
              Search by sender, subject or message text, or tap a filter such as Unread, Flagged or Mentions me.
            </Text>
          </View>
        );
      }
      return (
        <FlatList
          data={recents}
          keyExtractor={(item: string) => item}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          contentContainerStyle={{ paddingBottom: insets.bottom + 80 }}
          ListHeaderComponent={
            <View style={styles.sectionHeader}>
              <Text style={styles.sectionHeaderText} accessibilityRole="header">
                Recent searches
              </Text>
              <TouchableOpacity
                onPress={clearRecents}
                style={styles.textButton}
                accessibilityRole="button"
                accessibilityLabel="Clear all recent searches"
              >
                <Text style={styles.clearRecentsText}>Clear</Text>
              </TouchableOpacity>
            </View>
          }
          renderItem={({ item }: { item: string }) => (
            <View style={styles.recentRow}>
              <TouchableOpacity
                style={styles.recentMain}
                activeOpacity={0.7}
                onPress={() => setQuery(item)}
                accessibilityRole="button"
                accessibilityLabel={`Search for ${item}`}
              >
                <Clock size={16} color={colors.muted} />
                <Text style={styles.recentText} numberOfLines={1}>
                  {item}
                </Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.iconButton}
                onPress={() => forgetRecent(item)}
                accessibilityRole="button"
                accessibilityLabel={`Remove ${item} from recent searches`}
              >
                <X size={16} color={colors.muted} />
              </TouchableOpacity>
            </View>
          )}
        />
      );
    }

    if (awaitingDebounce || status === 'loading') {
      return (
        <View style={styles.centerBox}>
          <ActivityIndicator size="small" color={colors.brand} />
          <Text style={styles.metaText}>Searching…</Text>
        </View>
      );
    }

    const noResults = (
      <View style={styles.centerBox}>
        <Mail size={36} color={colors.border} />
        <Text style={styles.emptyTitle}>No results</Text>
        <Text style={styles.emptySubtitle}>
          {debouncedQuery
            ? `Nothing matched "${debouncedQuery}". Try a different sender, subject or keyword${hasFilter ? ', or turn a filter off' : ''}.`
            : 'No messages match these filters. Turn a filter off to see more.'}
        </Text>
      </View>
    );

    return (
      <FlatList
        data={rows}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={colors.accent} />}
        ListHeaderComponent={
          <View>
            {error ? (
              <TouchableOpacity
                onPress={refresh}
                style={styles.retryButton}
                accessibilityRole="button"
                accessibilityLabel={`${error} Try again`}
              >
                <Text style={styles.emptySubtitle}>{error}</Text>
                <Text style={styles.retryText}>Try again</Text>
              </TouchableOpacity>
            ) : null}
            {status === 'done' && summary ? (
              <Text style={styles.summaryText} accessibilityLiveRegion="polite">
                {summary}
              </Text>
            ) : null}
            {renderPeople()}
          </View>
        }
        ListEmptyComponent={status === 'done' && people.length === 0 ? noResults : null}
        keyExtractor={(item: ListRow) => item.key}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentContainerStyle={{ flexGrow: 1, paddingBottom: insets.bottom + 80 }}
        renderItem={({ item }: { item: ListRow }) => {
          if (item.kind === 'header') {
            return (
              <View style={styles.sectionHeader}>
                <Text style={styles.sectionHeaderText} accessibilityRole="header">
                  {item.title}
                </Text>
              </View>
            );
          }
          return renderThread(item.thread);
        }}
      />
    );
  };

  const onToggle = (key: SearchFilterKey) => setFilters((f) => toggleFilter(f, key));
  const showCancel = focused || query.length > 0;

  return (
    <View style={styles.container}>
      <View style={[styles.header, { paddingTop: insets.top }]}>
        <View style={styles.headerRow}>
          <View style={styles.inputWrapper}>
            <Search size={18} color={colors.headerTextSecondary} />
            <TextInput
              ref={inputRef}
              style={styles.input}
              placeholder="Search mail"
              placeholderTextColor={colors.headerTextSecondary}
              value={query}
              onChangeText={setQuery}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              onSubmitEditing={() => persistRecent(query)}
              returnKeyType="search"
              autoCapitalize="none"
              autoCorrect={false}
              accessibilityLabel="Search emails"
            />
            {query.length > 0 ? (
              <TouchableOpacity
                onPress={clearQuery}
                style={styles.clearButton}
                accessibilityRole="button"
                accessibilityLabel="Clear search"
              >
                <XCircle size={18} color={colors.headerTextSecondary} />
              </TouchableOpacity>
            ) : null}
          </View>
          {showCancel ? (
            <TouchableOpacity
              onPress={cancelSearch}
              style={styles.textButton}
              accessibilityRole="button"
              accessibilityLabel="Cancel search"
            >
              <Text style={styles.cancelText}>Cancel</Text>
            </TouchableOpacity>
          ) : null}
        </View>

        {/* Filter pills sit in the header like Outlook iOS; tapping an active pill removes it. */}
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.chips}
          accessibilityRole="toolbar"
          accessibilityLabel="Search filters"
        >
          <TouchableOpacity
            style={[styles.chip, !hasFilter ? styles.chipActive : null]}
            onPress={() => setFilters(EMPTY_FILTERS)}
            accessibilityRole="button"
            accessibilityState={{ selected: !hasFilter }}
            accessibilityLabel="All mail, no filters"
          >
            <Text style={[styles.chipText, !hasFilter ? styles.chipTextActive : null]}>All</Text>
          </TouchableOpacity>
          {SEARCH_FILTER_PILLS.map((pill) => {
            const active = filters[pill.key];
            return (
              <TouchableOpacity
                key={pill.key}
                style={[styles.chip, active ? styles.chipActive : null]}
                onPress={() => onToggle(pill.key)}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                accessibilityLabel={active ? `${pill.label} filter on` : `${pill.label} filter off`}
                accessibilityHint={active ? 'Double tap to remove this filter' : 'Double tap to filter results'}
              >
                {pill.key === 'hasAttachment' ? (
                  <Paperclip size={12} color={active ? colors.headerBackground : colors.headerText} />
                ) : null}
                <Text style={[styles.chipText, active ? styles.chipTextActive : null]}>{pill.label}</Text>
              </TouchableOpacity>
            );
          })}
        </ScrollView>
      </View>

      {renderBody()}
    </View>
  );
};

const useStyles = makeStyles((c) => ({
  container: {
    flex: 1,
    backgroundColor: c.background,
  },
  header: {
    backgroundColor: c.headerBackground,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.base,
    paddingVertical: spacing.sm,
  },
  inputWrapper: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    backgroundColor: c.headerChip,
    borderRadius: radii.full,
    paddingHorizontal: spacing.md,
    height: 40,
  },
  input: {
    flex: 1,
    color: c.headerText,
    fontSize: typography.fontSizes.base,
    paddingVertical: 0,
  },
  cancelText: {
    color: c.headerText,
    fontSize: typography.fontSizes.base,
    fontWeight: typography.fontWeights.medium,
  },
  textButton: {
    minHeight: 44,
    minWidth: 44,
    paddingHorizontal: spacing.xs,
    alignItems: 'center',
    justifyContent: 'center',
  },
  clearButton: {
    width: 44,
    height: 44,
    marginRight: -spacing.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconButton: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  chips: {
    flexDirection: 'row',
    gap: spacing.sm,
    paddingHorizontal: spacing.base,
    paddingBottom: spacing.sm,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    minHeight: 44,
    borderRadius: radii.full,
    paddingHorizontal: spacing.base,
    backgroundColor: c.headerChip,
  },
  chipActive: {
    backgroundColor: c.headerText,
  },
  chipText: {
    color: c.headerText,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.medium,
  },
  chipTextActive: {
    color: c.headerBackground,
    fontWeight: typography.fontWeights.semibold,
  },
  peopleSection: {
    paddingTop: spacing.base,
    gap: spacing.sm,
  },
  peopleStrip: {
    paddingHorizontal: spacing.base,
    gap: spacing.base,
  },
  personTile: {
    width: 64,
    minHeight: 44,
    alignItems: 'center',
    gap: spacing.xs,
  },
  personAvatar: {
    width: 52,
    height: 52,
    borderRadius: radii.full,
    alignItems: 'center',
    justifyContent: 'center',
  },
  personAvatarText: {
    color: c.headerText,
    fontSize: typography.fontSizes.base,
    fontWeight: typography.fontWeights.semibold,
  },
  personLabel: {
    maxWidth: 64,
    color: c.text,
    fontSize: typography.fontSizes.xs,
    textAlign: 'center',
  },
  summaryText: {
    color: c.muted,
    fontSize: typography.fontSizes.xs,
    paddingHorizontal: spacing.base,
    paddingTop: spacing.sm,
  },
  recentRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingRight: spacing.xs,
  },
  recentMain: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    minHeight: 44,
    paddingHorizontal: spacing.base,
  },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.base,
    paddingTop: spacing.lg,
    paddingBottom: spacing.xs,
  },
  sectionHeaderText: {
    color: c.textSecondary,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.semibold,
  },
  clearRecentsText: {
    color: c.accent,
    fontSize: typography.fontSizes.sm,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    minHeight: 44,
    paddingHorizontal: spacing.base,
    paddingVertical: spacing.md,
  },
  rowBody: {
    flex: 1,
    minWidth: 0,
  },
  avatarText: {
    color: c.headerText,
    fontSize: typography.fontSizes.xs,
    fontWeight: typography.fontWeights.semibold,
  },
  threadAvatar: {
    width: 40,
    height: 40,
    borderRadius: radii.full,
    alignItems: 'center',
    justifyContent: 'center',
  },
  unreadDotSlot: {
    width: 8,
    alignItems: 'center',
  },
  unreadDot: {
    width: 8,
    height: 8,
    borderRadius: radii.full,
    backgroundColor: c.accent,
  },
  threadHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  senderText: {
    flex: 1,
    color: c.text,
    fontSize: typography.fontSizes.base,
  },
  unreadText: {
    fontWeight: typography.fontWeights.semibold,
  },
  subjectText: {
    color: c.text,
    fontSize: typography.fontSizes.sm,
    marginTop: spacing.xxs,
  },
  snippetText: {
    color: c.textSecondary,
    fontSize: typography.fontSizes.sm,
    lineHeight: typography.lineHeights.sm,
    marginTop: spacing.xxs,
  },
  metaText: {
    color: c.muted,
    fontSize: typography.fontSizes.xs,
  },
  highlight: {
    color: c.accent,
    fontWeight: typography.fontWeights.semibold,
  },
  recentText: {
    flex: 1,
    color: c.text,
    fontSize: typography.fontSizes.base,
  },
  centerBox: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.xxl,
    paddingBottom: spacing.huge,
  },
  emptyTitle: {
    color: c.text,
    fontSize: typography.fontSizes.md,
    fontWeight: typography.fontWeights.semibold,
  },
  emptySubtitle: {
    color: c.textSecondary,
    fontSize: typography.fontSizes.sm,
    lineHeight: typography.lineHeights.sm,
    textAlign: 'center',
  },
  retryButton: {
    minHeight: 44,
    marginTop: spacing.sm,
    marginHorizontal: spacing.base,
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: radii.lg,
    paddingHorizontal: spacing.base,
    paddingVertical: spacing.sm,
  },
  retryText: {
    color: c.text,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.medium,
  },
}));
