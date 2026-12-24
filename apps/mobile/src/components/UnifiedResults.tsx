/**
 * QuantMail Mobile - cross-app results under the search pill (Wave 68).
 * - Pill focused and empty: the Wave 63 recent searches (same storage key as SearchScreen).
 * - Query of 2+ characters: extra mail filters on Inbox, then grouped hits for Mail, People,
 *   Events and Files from GET /v1/search. The current screen's own group is omitted above its
 *   own list (which keeps filtering live), and its title is shown last.
 * Every row opens its real target; a row without one is not rendered as a button.
 */
import React, { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, ActivityIndicator, ScrollView, Text, TouchableOpacity, View } from 'react-native';
import { Calendar, Clock, FileText, Mail, Paperclip, Users, X } from 'lucide-react-native';
import { makeStyles, useTheme } from '../theme/ThemeProvider';
import { radii, spacing, typography } from '../theme/spacing';
import { apiClient } from '../lib/api-client';
import { storage } from '../lib/storage';
import { avatarColor, formatMailDate, initialsFor } from '../lib/mail-utils';
import { addRecent, parseRecents, removeRecent } from '../lib/search-core';
import { previewWithoutLinkQueries } from '../lib/snippet-links';
import {
  EMPTY_UNIFIED,
  eventTarget,
  fileTarget,
  MAIL_SEARCH_FILTERS,
  mailTarget,
  normalizeUnified,
  personTarget,
  sizeText,
  UNIFIED_DEBOUNCE_MS,
  UNIFIED_GROUPS,
  unifiedDisplay,
  unifiedPanel,
  unifiedParams,
  unifiedQuery,
  unifiedSummary,
  visibleGroups,
  type MailSearchFilter,
  type MailSearchFilters,
  type UnifiedGroupKey,
  type UnifiedResults as Results,
  type UnifiedTarget,
} from '../lib/unified-search';
import { SearchSectionTitle } from './SearchPill';

/** Same key as SearchScreen, so recents survive the move from the Search tab to the pill. */
export const UNIFIED_RECENTS_KEY = 'quantmail:search:recents';

export interface UnifiedResultsProps {
  query: string;
  focused: boolean;
  filters: MailSearchFilters;
  onToggleFilter: (key: MailSearchFilter) => void;
  /** Re-runs a recent search in the pill. */
  onPickRecent: (term: string) => void;
  onOpen: (target: UnifiedTarget) => void;
  /** Bumped by the screen when a search is committed (submit or opening a result) to store it as recent. */
  commitToken?: number;
  /** Mail-only filter chips (Mentions me, Pinned, Attachments). Off on Calendar, People and Files. */
  showMailFilters?: boolean;
  /** Which screen's own list is below the groups; its group is omitted above that list. */
  ownGroup?: UnifiedGroupKey;
}

function announce(message: string): void {
  if (!message) return;
  const info = AccessibilityInfo as { announceForAccessibility?: (text: string) => void };
  info.announceForAccessibility?.(message);
}

const groupTitle = (key: UnifiedGroupKey): string => UNIFIED_GROUPS.find((group) => group.key === key)?.title ?? key;

export function UnifiedResults({
  query,
  focused,
  filters,
  onToggleFilter,
  onPickRecent,
  onOpen,
  commitToken = 0,
  showMailFilters = true,
  ownGroup = 'mail',
}: UnifiedResultsProps): React.ReactNode {
  const { colors } = useTheme();
  const styles = useStyles();
  const [recents, setRecents] = useState<string[]>([]);
  const [snapshot, setSnapshot] = useState<{ q: string; results: Results }>({ q: '', results: EMPTY_UNIFIED as Results });
  const [failedFor, setFailedFor] = useState<string | null>(null);
  const seq = useRef(0);
  const q = unifiedQuery(query);
  const { results, loading, failed } = unifiedDisplay(q, snapshot, failedFor);

  useEffect(() => {
    let active = true;
    storage
      .getItem(UNIFIED_RECENTS_KEY)
      .then((raw) => {
        if (active) setRecents(parseRecents(raw));
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  const saveRecents = (next: string[]) => {
    setRecents(next);
    const write = next.length > 0 ? storage.setItem(UNIFIED_RECENTS_KEY, JSON.stringify(next)) : storage.removeItem(UNIFIED_RECENTS_KEY);
    write.catch(() => undefined);
  };

  // A committed search (submit, or opening any result) becomes a recent.
  const committed = useRef(commitToken);
  useEffect(() => {
    if (committed.current === commitToken) return;
    committed.current = commitToken;
    if (q) saveRecents(addRecent(recents, q));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [commitToken]);

  useEffect(() => {
    const id = ++seq.current;
    let cancelled = false;
    if (!q) {
      setSnapshot({ q: '', results: EMPTY_UNIFIED as Results });
      setFailedFor(null);
      return;
    }
    const controller = typeof AbortController === 'undefined' ? null : new AbortController();
    const timer = setTimeout(() => {
      apiClient
        .call<unknown>('/v1/search', { params: unifiedParams(q), signal: controller?.signal })
        .then((body) => {
          if (cancelled || id !== seq.current) return;
          const next = normalizeUnified(body, q);
          setSnapshot({ q, results: next });
          setFailedFor(null);
          announce(unifiedSummary(next, ownGroup));
        })
        .catch(() => {
          if (cancelled || id !== seq.current) return;
          setSnapshot({ q, results: EMPTY_UNIFIED as Results });
          setFailedFor(q);
        });
    }, UNIFIED_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      if (seq.current === id) seq.current += 1;
      clearTimeout(timer);
      controller?.abort();
    };
  }, [q, ownGroup]);

  const panel = unifiedPanel({ focused, query, recentCount: recents.length });
  if (panel === 'none') return null;

  if (panel === 'recents') {
    return (
      <View style={styles.panel}>
        <View style={styles.sectionRow}>
          <SearchSectionTitle title="Recent searches" />
          <TouchableOpacity
            style={styles.textButton}
            onPress={() => saveRecents([])}
            accessibilityRole="button"
            accessibilityLabel="Clear all recent searches"
          >
            <Text style={styles.linkText}>Clear</Text>
          </TouchableOpacity>
        </View>
        {recents.map((term) => (
          <View key={term} style={styles.recentRow}>
            <TouchableOpacity
              style={styles.recentMain}
              onPress={() => onPickRecent(term)}
              accessibilityRole="button"
              accessibilityLabel={`Search for ${term}`}
            >
              <Clock size={16} color={colors.muted} />
              <Text style={styles.rowTitle} numberOfLines={1}>
                {term}
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.iconButton}
              onPress={() => saveRecents(removeRecent(recents, term))}
              accessibilityRole="button"
              accessibilityLabel={`Remove ${term} from recent searches`}
            >
              <X size={15} color={colors.muted} />
            </TouchableOpacity>
          </View>
        ))}
      </View>
    );
  }

  const open = (target: UnifiedTarget | null) => {
    if (!target) return;
    if (q) saveRecents(addRecent(recents, q));
    onOpen(target);
  };

  const groups = visibleGroups(results, ownGroup);
  const resultsTitle = groupTitle(ownGroup);
  return (
    <View style={styles.panel}>
      {showMailFilters ? (
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.chips}
        accessibilityLabel="Mail search filters"
      >
        {MAIL_SEARCH_FILTERS.map((entry) => {
          const on = filters[entry.key];
          return (
            <TouchableOpacity
              key={entry.key}
              style={[styles.chip, on ? styles.chipOn : null]}
              onPress={() => onToggleFilter(entry.key)}
              accessibilityRole="button"
              accessibilityState={{ selected: on }}
              accessibilityLabel={`${entry.label} filter ${on ? 'on' : 'off'}`}
            >
              {entry.key === 'hasAttachment' ? <Paperclip size={12} color={on ? colors.textInverse : colors.textSecondary} /> : null}
              <Text style={[styles.chipText, on ? styles.chipTextOn : null]}>{entry.label}</Text>
            </TouchableOpacity>
          );
        })}
      </ScrollView>
      ) : null}

      {loading && groups.length === 0 ? (
        <View style={styles.loading}>
          <ActivityIndicator size="small" color={colors.accent} />
        </View>
      ) : null}
      {failed ? (
        <Text style={styles.note} accessibilityLiveRegion="polite">
          Couldn’t search other apps.
        </Text>
      ) : null}

      {groups.map((key) => (
        <View key={key}>
          <SearchSectionTitle title={groupTitle(key)} />
          {key === 'mail'
            ? results.mail.map((mail) => {
                const target = mailTarget(mail);
                const when = mail.lastMessageAt ? formatMailDate(mail.lastMessageAt) : '';
                const meta = [mail.primarySender, when].filter(Boolean).join(' · ');
                return (
                  <TouchableOpacity
                    key={`m-${mail.threadId}`}
                    style={styles.row}
                    disabled={!target}
                    onPress={() => open(target)}
                    accessibilityRole="button"
                    accessibilityLabel={`Email ${mail.subject}${mail.primarySender ? `, ${mail.primarySender}` : ''}${when ? `, ${when}` : ''}`}
                  >
                    <View style={[styles.avatar, styles.iconTile]}>
                      <Mail size={15} color={colors.accent} />
                    </View>
                    <View style={styles.rowBody}>
                      <Text style={styles.rowTitle} numberOfLines={1}>
                        {mail.subject}
                      </Text>
                      {meta ? (
                        <Text style={styles.rowMeta} numberOfLines={1}>
                          {meta}
                        </Text>
                      ) : null}
                      {mail.snippet ? (
                        <Text style={styles.rowMeta} numberOfLines={1}>
                          {previewWithoutLinkQueries(mail.snippet)}
                        </Text>
                      ) : null}
                    </View>
                  </TouchableOpacity>
                );
              })
            : null}
          {key === 'people'
            ? results.people.map((person) => {
                const target = personTarget(person);
                const email = person.emails[0] ?? '';
                return (
                  <TouchableOpacity
                    key={`p-${person.id}`}
                    style={styles.row}
                    disabled={!target}
                    onPress={() => open(target)}
                    accessibilityRole="button"
                    accessibilityLabel={`Contact ${person.displayName}${email ? `, ${email}` : ''}`}
                  >
                    <View style={[styles.avatar, { backgroundColor: avatarColor(email || person.id) }]}>
                      <Text style={styles.avatarText}>{initialsFor(person.displayName)}</Text>
                    </View>
                    <View style={styles.rowBody}>
                      <Text style={styles.rowTitle} numberOfLines={1}>
                        {person.displayName}
                      </Text>
                      {email ? (
                        <Text style={styles.rowMeta} numberOfLines={1}>
                          {email}
                        </Text>
                      ) : null}
                    </View>
                    <Users size={15} color={colors.muted} />
                  </TouchableOpacity>
                );
              })
            : null}
          {key === 'events'
            ? results.events.map((event) => {
                const target = eventTarget(event);
                const when = event.start ? formatMailDate(event.start) : '';
                return (
                  <TouchableOpacity
                    key={`e-${event.id}`}
                    style={styles.row}
                    disabled={!target}
                    onPress={() => open(target)}
                    accessibilityRole="button"
                    accessibilityLabel={`Event ${event.title}${when ? `, ${when}` : ''}${event.location ? `, ${event.location}` : ''}`}
                  >
                    <View style={[styles.avatar, styles.iconTile]}>
                      <Calendar size={16} color={colors.accent} />
                    </View>
                    <View style={styles.rowBody}>
                      <Text style={styles.rowTitle} numberOfLines={1}>
                        {event.title}
                      </Text>
                      <Text style={styles.rowMeta} numberOfLines={1}>
                        {[when, event.location].filter(Boolean).join(' · ')}
                      </Text>
                    </View>
                  </TouchableOpacity>
                );
              })
            : null}
          {key === 'files'
            ? results.files.map((file) => {
                const target = fileTarget(file);
                const meta = [sizeText(file.size), file.updatedAt ? formatMailDate(file.updatedAt) : ''].filter(Boolean).join(' · ');
                return (
                  <TouchableOpacity
                    key={`f-${file.id}`}
                    style={styles.row}
                    disabled={!target}
                    onPress={() => open(target)}
                    accessibilityRole="button"
                    accessibilityLabel={`File ${file.name}${meta ? `, ${meta}` : ''}`}
                  >
                    <View style={[styles.avatar, styles.iconTile]}>
                      <FileText size={16} color={colors.accent} />
                    </View>
                    <View style={styles.rowBody}>
                      <Text style={styles.rowTitle} numberOfLines={1}>
                        {file.name}
                      </Text>
                      {meta ? (
                        <Text style={styles.rowMeta} numberOfLines={1}>
                          {meta}
                        </Text>
                      ) : null}
                    </View>
                  </TouchableOpacity>
                );
              })
            : null}
        </View>
      ))}
      <SearchSectionTitle title={resultsTitle} />
    </View>
  );
}

const useStyles = makeStyles((colors) => ({
  panel: {
    paddingBottom: spacing.xs,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
  },
  sectionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingRight: spacing.sm,
  },
  textButton: {
    minWidth: 44,
    minHeight: 44,
    paddingHorizontal: spacing.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  linkText: {
    color: colors.accent,
    fontSize: typography.fontSizes.sm,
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
    paddingVertical: spacing.sm,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    minHeight: 44,
    paddingHorizontal: spacing.base,
    borderRadius: radii.full,
    borderWidth: 1,
    borderColor: colors.border,
  },
  chipOn: {
    backgroundColor: colors.accent,
    borderColor: colors.accent,
  },
  chipText: {
    color: colors.textSecondary,
    fontSize: typography.fontSizes.sm,
    fontWeight: typography.fontWeights.medium,
  },
  chipTextOn: {
    color: colors.textInverse,
    fontWeight: typography.fontWeights.semibold,
  },
  loading: {
    paddingVertical: spacing.md,
    alignItems: 'center',
  },
  note: {
    color: colors.muted,
    fontSize: typography.fontSizes.xs,
    paddingHorizontal: spacing.base,
    paddingVertical: spacing.xs,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    minHeight: 56,
    paddingHorizontal: spacing.base,
    paddingVertical: spacing.sm,
  },
  avatar: {
    width: 36,
    height: 36,
    borderRadius: radii.full,
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconTile: {
    backgroundColor: colors.accentSubtle,
  },
  avatarText: {
    color: colors.headerText,
    fontSize: typography.fontSizes.xs,
    fontWeight: typography.fontWeights.semibold,
  },
  rowBody: {
    flex: 1,
    minWidth: 0,
  },
  rowTitle: {
    flex: 1,
    color: colors.text,
    fontSize: typography.fontSizes.base,
  },
  rowMeta: {
    color: colors.muted,
    fontSize: typography.fontSizes.xs,
    marginTop: 2,
  },
}));
