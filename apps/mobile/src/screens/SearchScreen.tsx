/**
 * QuantMail Mobile - Search
 *  - Autofocused field with clear and cancel
 *  - 300 ms debounced query against GET /v1/mail/threads (q, unread, hasAttachment)
 *  - People from GET /v1/contacts; falls back to matching thread participants if that call fails
 *  - Recent searches stored on the device
 *  - Highlighted matches and explicit loading / error / no-results states
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, FlatList, RefreshControl, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useNavigation, useRoute } from '@react-navigation/native';
import type { RootTabParamList } from '../types';
import { Clock, Mail, Paperclip, Search, User, XCircle } from 'lucide-react-native';
import { makeStyles, useTheme } from '../theme/ThemeProvider';
import { radii, spacing, typography } from '../theme/spacing';
import { storage } from '../lib/storage';
import { avatarColor, formatMailDate, initialsFor, threadSenderName } from '../lib/mail-utils';
import { ContactSuggestion, errorText, searchContacts, SearchThread, searchThreads } from '../lib/api-settings';

const RECENTS_KEY = 'quantmail:search:recents';
const RECENTS_MAX = 8;
const DEBOUNCE_MS = 300;
const RESULT_LIMIT = 40;
const PEOPLE_MAX = 5;

type SearchStatus = 'idle' | 'loading' | 'done' | 'error';

interface Filters {
  unread: boolean;
  hasAttachment: boolean;
}

interface PersonRow {
  email: string;
  name?: string;
  count?: number;
}

type ListRow =
  | { key: string; kind: 'header'; title: string }
  | { key: string; kind: 'person'; person: PersonRow }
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

function parseRecents(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function participantsMatching(threads: SearchThread[], q: string): PersonRow[] {
  const needle = q.toLowerCase();
  const counts = new Map<string, number>();
  for (const thread of threads) {
    for (const address of thread.participants ?? []) {
      if (address.toLowerCase().includes(needle)) counts.set(address, (counts.get(address) ?? 0) + 1);
    }
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, PEOPLE_MAX)
    .map(([email, count]) => ({ email, count }));
}

function fromContacts(contacts: ContactSuggestion[]): PersonRow[] {
  return contacts.slice(0, PEOPLE_MAX).map((c) => ({ email: c.email, name: c.name, count: c.count }));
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
  const [filters, setFilters] = useState<Filters>({ unread: false, hasAttachment: false });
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
    setRefreshing(true);
    setRetryToken((n) => n + 1);
  };

  useEffect(() => {
    if (initialQuery === undefined) return;
    setQuery(initialQuery);
    setDebouncedQuery(initialQuery.trim());
    setFilters({ unread: false, hasAttachment: false });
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

  const hasFilter = filters.unread || filters.hasAttachment;

  useEffect(() => {
    const seq = ++requestSeq.current;
    const key = JSON.stringify([debouncedQuery, filters.unread, filters.hasAttachment]);
    const sameSearch = key === lastSearch.current;
    lastSearch.current = key;
    if (!debouncedQuery && !hasFilter) {
      pending.current = false;
      setRefreshing(false);
      setResults([]);
      setPeople([]);
      setError(null);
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
    const threadsReq = searchThreads({
      q: debouncedQuery || undefined,
      unread: filters.unread,
      hasAttachment: filters.hasAttachment,
      limit: RESULT_LIMIT,
    });
    const contactsReq = debouncedQuery ? searchContacts(debouncedQuery) : Promise.resolve<ContactSuggestion[]>([]);

    Promise.allSettled([threadsReq, contactsReq]).then(([threadsRes, contactsRes]) => {
      if (seq !== requestSeq.current) return;
      pending.current = false;
      setRefreshing(false);
      if (threadsRes.status === 'rejected') {
        setError(errorText(threadsRes.reason, 'Search request failed.'));
        setStatus('error');
        return;
      }
      const threads = threadsRes.value;
      setResults(threads);
      if (!debouncedQuery) setPeople([]);
      else if (contactsRes.status === 'fulfilled' && contactsRes.value.length > 0) setPeople(fromContacts(contactsRes.value));
      else setPeople(participantsMatching(threads, debouncedQuery));
      setStatus('done');
    });
  }, [debouncedQuery, filters.unread, filters.hasAttachment, hasFilter, retryToken]);

  const persistRecent = (term: string) => {
    const value = term.trim();
    if (!value) return;
    setRecents((prev) => {
      const next = [value, ...prev.filter((r) => r.toLowerCase() !== value.toLowerCase())].slice(0, RECENTS_MAX);
      storage.setItem(RECENTS_KEY, JSON.stringify(next)).catch(() => {});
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
    if (people.length > 0) {
      out.push({ key: 'h-people', kind: 'header', title: 'People' });
      people.forEach((person) => out.push({ key: `p-${person.email}`, kind: 'person', person }));
    }
    if (results.length > 0) {
      out.push({ key: 'h-messages', kind: 'header', title: 'Messages' });
      results.forEach((thread) => out.push({ key: `t-${thread.threadId}`, kind: 'thread', thread }));
    }
    return out;
  }, [people, results]);

  const renderPerson = (person: PersonRow) => (
    <TouchableOpacity
      style={styles.row}
      activeOpacity={0.7}
      accessibilityRole="button"
      accessibilityLabel={`Search mail from ${person.name || person.email}`}
      onPress={() => {
        persistRecent(debouncedQuery || query);
        setQuery(person.email);
      }}
    >
      <View style={[styles.avatar, { backgroundColor: avatarColor(person.email) }]}>
        {person.name ? (
          <Text style={styles.avatarText}>{initialsFor(person.name)}</Text>
        ) : (
          <User size={16} color={colors.headerText} />
        )}
      </View>
      <View style={styles.rowBody}>
        {person.name ? (
          <Highlighted
            text={person.name}
            needle={debouncedQuery}
            style={styles.personName}
            highlightStyle={styles.highlight}
            numberOfLines={1}
          />
        ) : null}
        <Highlighted
          text={person.email}
          needle={debouncedQuery}
          style={person.name ? styles.metaText : styles.personName}
          highlightStyle={styles.highlight}
          numberOfLines={1}
        />
      </View>
      {typeof person.count === 'number' ? (
        <Text style={styles.metaText}>
          {person.count} {person.count === 1 ? 'thread' : 'threads'}
        </Text>
      ) : null}
    </TouchableOpacity>
  );

  const renderThread = (thread: SearchThread) => (
    <TouchableOpacity
      style={styles.row}
      activeOpacity={0.7}
      onPress={() => openThread(thread)}
      accessibilityRole="button"
    >
      <View style={styles.unreadDotSlot}>{thread.unread ? <View style={styles.unreadDot} /> : null}</View>
      <View style={[styles.threadAvatar, { backgroundColor: avatarColor(threadSenderName(thread) || thread.threadId) }]}>
        <Text style={styles.avatarText}>{initialsFor(threadSenderName(thread) || '?')}</Text>
      </View>
      <View style={styles.rowBody}>
        <View style={styles.threadHeaderRow}>
          <Text style={[styles.senderText, thread.unread ? styles.unreadText : null]} numberOfLines={1}>
            {threadSenderName(thread) || 'Unknown sender'}
          </Text>
          {thread.hasAttachments ? <Paperclip size={12} color={colors.muted} /> : null}
          <Text style={styles.metaText}>{thread.lastMessageAt ? formatMailDate(thread.lastMessageAt) : ''}</Text>
        </View>
        <Highlighted
          text={thread.subject || '(no subject)'}
          needle={debouncedQuery}
          style={[styles.subjectText, thread.unread ? styles.unreadText : null]}
          highlightStyle={styles.highlight}
          numberOfLines={1}
        />
        <Highlighted
          text={thread.snippet}
          needle={debouncedQuery}
          style={styles.snippetText}
          highlightStyle={styles.highlight}
          numberOfLines={2}
        />
      </View>
    </TouchableOpacity>
  );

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
            <Text style={styles.emptySubtitle}>Search by sender, subject or message text across your accounts.</Text>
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
              <Text style={styles.sectionHeaderText}>Recent searches</Text>
              <TouchableOpacity onPress={clearRecents} hitSlop={8} accessibilityRole="button">
                <Text style={styles.clearRecentsText}>Clear</Text>
              </TouchableOpacity>
            </View>
          }
          renderItem={({ item }: { item: string }) => (
            <TouchableOpacity style={styles.row} activeOpacity={0.7} onPress={() => setQuery(item)}>
              <Clock size={16} color={colors.muted} />
              <Text style={styles.recentText} numberOfLines={1}>
                {item}
              </Text>
            </TouchableOpacity>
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
            ? `Nothing matched "${debouncedQuery}". Try a different sender, subject or keyword.`
            : 'No messages match these filters.'}
        </Text>
      </View>
    );

    return (
      <FlatList
        data={rows}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={colors.accent} />}
        ListHeaderComponent={error ? (
          <TouchableOpacity onPress={refresh} style={styles.retryButton} accessibilityRole="button">
            <Text style={styles.emptySubtitle}>{error}</Text>
            <Text style={styles.retryText}>Try again</Text>
          </TouchableOpacity>
        ) : null}
        ListEmptyComponent={status === 'done' ? noResults : null}
        keyExtractor={(item: ListRow) => item.key}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentContainerStyle={{ flexGrow: 1, paddingBottom: insets.bottom + 80 }}
        renderItem={({ item }: { item: ListRow }) => {
          if (item.kind === 'header') {
            return (
              <View style={styles.sectionHeader}>
                <Text style={styles.sectionHeaderText}>{item.title}</Text>
              </View>
            );
          }
          if (item.kind === 'person') return renderPerson(item.person);
          return renderThread(item.thread);
        }}
      />
    );
  };

  const toggleFilter = (key: keyof Filters) => setFilters((f) => ({ ...f, [key]: !f[key] }));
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
            <TouchableOpacity onPress={clearQuery} hitSlop={8} accessibilityLabel="Clear search">
              <XCircle size={18} color={colors.headerTextSecondary} />
            </TouchableOpacity>
          ) : null}
        </View>
        {showCancel ? (
          <TouchableOpacity onPress={cancelSearch} hitSlop={8} accessibilityRole="button">
            <Text style={styles.cancelText}>Cancel</Text>
          </TouchableOpacity>
        ) : null}
      </View>
      </View>

      <View style={styles.chips}>
        <TouchableOpacity
          style={[styles.chip, filters.unread ? styles.chipActive : null]}
          onPress={() => toggleFilter('unread')}
          accessibilityRole="button"
          accessibilityState={{ selected: filters.unread }}
        >
          <Text style={[styles.chipText, filters.unread ? styles.chipTextActive : null]}>Unread</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.chip, filters.hasAttachment ? styles.chipActive : null]}
          onPress={() => toggleFilter('hasAttachment')}
          accessibilityRole="button"
          accessibilityState={{ selected: filters.hasAttachment }}
        >
          <Paperclip size={12} color={filters.hasAttachment ? colors.brand : colors.textSecondary} />
          <Text style={[styles.chipText, filters.hasAttachment ? styles.chipTextActive : null]}>Attachments</Text>
        </TouchableOpacity>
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
  chips: {
    flexDirection: 'row',
    gap: spacing.sm,
    paddingHorizontal: spacing.base,
    paddingVertical: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: c.borderSubtle,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: radii.full,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  chipActive: {
    borderColor: c.accent,
    backgroundColor: c.accentSubtle,
  },
  chipText: {
    color: c.textSecondary,
    fontSize: typography.fontSizes.sm,
  },
  chipTextActive: {
    color: c.accent,
    fontWeight: typography.fontWeights.medium,
  },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.base,
    paddingTop: spacing.lg,
    paddingBottom: spacing.sm,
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
    paddingHorizontal: spacing.base,
    paddingVertical: spacing.md,
  },
  rowBody: {
    flex: 1,
    minWidth: 0,
  },
  avatar: {
    width: 32,
    height: 32,
    borderRadius: radii.full,
    alignItems: 'center',
    justifyContent: 'center',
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
  personName: {
    color: c.text,
    fontSize: typography.fontSizes.base,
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
    marginTop: spacing.sm,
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
