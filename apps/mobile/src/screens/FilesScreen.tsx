/**
 * QuantMail Mobile - Files tab: attachments across mail with search, type chips and sort.
 * Contract: $TEMP/kilo/qm-engines-contract.md.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, FlatList, RefreshControl, ScrollView, Text, TouchableOpacity, View } from 'react-native';
import { makeStyles, useTheme } from '../theme/ThemeProvider';
import { radii, spacing } from '../theme/spacing';
import { FileItem, FileKind, FileQuery, listFiles } from '../lib/api-files';
import { appendUnique, listScopeKey, scoped, scopedValue, type Scoped } from '../lib/list-scope';
import { Avatar } from '../components/people/Avatar';
import { useTabScrollChrome } from '../lib/scroll-chrome';
import { HeaderBar, HeaderIconButton, OptionSheet, StateView, errorText } from '../components/calendar/common';
import { IconFilter, IconPaperclip } from '../components/calendar/icons';
import { ModuleSearchBar } from '../components/ModuleSearchBar';
import { useModuleQuanty } from '../components/ModuleQuanty';
import { UnifiedResults } from '../components/UnifiedResults';
import { MODULE_SEARCH, NO_MAIL_FILTERS, type UnifiedTarget } from '../lib/unified-search';
import { FileTypeIcon, formatBytes, formatFileDate, senderLabel } from '../components/files/FileParts';

type Chip = 'all' | 'image' | 'document' | 'pdf' | 'spreadsheet' | 'presentation';
type SortKey = 'date' | 'name' | 'size';

const CHIPS: { value: Chip; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'image', label: 'Images' },
  { value: 'document', label: 'Documents' },
  { value: 'pdf', label: 'PDFs' },
  { value: 'spreadsheet', label: 'Spreadsheets' },
  { value: 'presentation', label: 'Presentations' },
];

const PAGE = 50;
const NO_RESULTS: { files: FileItem[]; total: number } = { files: [], total: 0 };

const useStyles = makeStyles((c) => ({
  root: { flex: 1, backgroundColor: c.background },
  title: { flex: 1, color: c.text, fontSize: 20, fontWeight: '700', paddingHorizontal: 10 },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: 16,
    marginTop: 8,
    paddingHorizontal: 12,
    borderRadius: 10,
    backgroundColor: c.surface,
    height: 44,
  },
  searchInput: { flex: 1, color: c.text, fontSize: 16, marginLeft: 8, paddingVertical: 0 },
  chips: { paddingHorizontal: spacing.md, paddingVertical: spacing.xs, alignItems: 'center' },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 44,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: radii.full,
    borderWidth: 1,
    borderColor: c.border,
    marginHorizontal: 4,
  },
  chipActive: { backgroundColor: c.accent, borderColor: c.accent },
  chipText: { color: c.text, fontSize: 14 },
  chipTextActive: { color: c.onBrand, fontWeight: '600' },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: c.borderSubtle,
  },
  rowBody: { flex: 1, marginLeft: 12 },
  name: { color: c.text, fontSize: 15, fontWeight: '500' },
  meta: { flexDirection: 'row', alignItems: 'center', marginTop: 3 },
  metaText: { color: c.textSecondary, fontSize: 13, marginLeft: 6, flexShrink: 1 },
  right: { alignItems: 'flex-end', marginLeft: 8 },
  date: { color: c.textSecondary, fontSize: 12 },
  size: { color: c.muted, fontSize: 12, marginTop: 3 },
  count: { color: c.muted, fontSize: 12, paddingHorizontal: 16, paddingBottom: 4 },
}));

export function FilesScreen(props: { navigation?: any; route?: any }): React.ReactElement {
  const styles = useStyles();
  const { colors } = useTheme();
  const navigation = props.navigation;

  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  const [chip, setChip] = useState<Chip>('all');
  const [sort, setSort] = useState<SortKey>('date');
  // Results and errors remember which search/type/sort produced them, so a late or failed request for
  // another query can never show under the current chip (#926).
  const [loaded, setLoaded] = useState<Scoped<{ files: FileItem[]; total: number }>>(() =>
    scoped<{ files: FileItem[]; total: number }>(null, { files: [], total: 0 })
  );
  const [errorState, setErrorState] = useState<Scoped<string | null>>(() => scoped<string | null>(null, null));
  const [moreFailed, setMoreFailed] = useState<Scoped<boolean>>(() => scoped(null, false));
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [showSort, setShowSort] = useState(false);
  const requestId = useRef(0);
  const inFlight = useRef(false);
  const [searchFocused, setSearchFocused] = useState(false);
  const [searchCommit, setSearchCommit] = useState(0);
  const quanty = useModuleQuanty(navigation);
  const scrollHandlers = useTabScrollChrome(showSort || searchFocused || !!query || quanty.open, `${chip}:${sort}`);
  const openUnified = (target: UnifiedTarget) => {
    setSearchCommit((n) => n + 1);
    navigation?.navigate(target.screen, target.params);
  };

  useEffect(() => {
    const t = setTimeout(() => setDebounced(query), 300);
    return () => clearTimeout(t);
  }, [query]);

  const scopeKey = useMemo(() => listScopeKey([debounced.trim(), chip, sort]), [debounced, chip, sort]);
  const files = useMemo(() => scopedValue(loaded, scopeKey, NO_RESULTS).files, [loaded, scopeKey]);
  const total = scopedValue(loaded, scopeKey, NO_RESULTS).total;
  const error = scopedValue(errorState, scopeKey, null);
  const loadMoreFailed = scopedValue(moreFailed, scopeKey, false);
  // Between a filter change and its first response nothing is loaded for the new key: show a spinner.
  const showLoading = loading || (loaded.key !== scopeKey && !error);

  const baseQuery = useCallback(
    (): FileQuery => ({
      q: debounced,
      kind: chip === 'all' ? undefined : (chip as FileKind),
      sort,
      limit: PAGE,
    }),
    [debounced, chip, sort]
  );

  const load = useCallback(
    async (mode: 'initial' | 'refresh') => {
      if (mode === 'refresh') {
        setRefreshing(true);
        if (inFlight.current) return;
      }
      inFlight.current = true;
      const id = (requestId.current += 1);
      const key = scopeKey;
      if (mode === 'initial') setLoading(true);
      try {
        const res = await listFiles({ ...baseQuery(), offset: 0 });
        if (id !== requestId.current) return;
        setLoaded(scoped(key, { files: res.files, total: res.total }));
        setErrorState(scoped(key, null));
        setMoreFailed(scoped(key, false));
      } catch (e) {
        if (id !== requestId.current) return;
        setErrorState(scoped(key, errorText(e)));
      } finally {
        if (id === requestId.current) {
          inFlight.current = false;
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [baseQuery, scopeKey]
  );

  useEffect(() => {
    void load('initial');
  }, [load]);

  const loadMore = async (manual = false) => {
    if (loadingMore || showLoading || refreshing || files.length >= total) return;
    // After a failure the list sits at the end, so scrolling cannot retry; only the footer button does.
    if (loadMoreFailed && !manual) return;
    const id = requestId.current;
    const key = scopeKey;
    setLoadingMore(true);
    setMoreFailed(scoped(key, false));
    try {
      const res = await listFiles({ ...baseQuery(), offset: files.length });
      if (id !== requestId.current) return;
      setLoaded((prev) =>
        prev.key === key ? scoped(key, { files: appendUnique(prev.value.files, res.files), total: res.total }) : prev
      );
    } catch {
      if (id === requestId.current) setMoreFailed(scoped(key, true));
    } finally {
      setLoadingMore(false);
    }
  };

  const open = (file: FileItem) =>
    navigation?.navigate('FileViewer', { fileId: file.id, filename: file.filename, contentType: file.contentType });

  const renderItem = ({ item }: { item: FileItem }) => (
    <TouchableOpacity style={styles.row} onPress={() => open(item)} accessibilityLabel={item.filename}>
      <FileTypeIcon kind={item.kind} />
      <View style={styles.rowBody}>
        <Text style={styles.name} numberOfLines={1}>
          {item.filename || 'Untitled'}
        </Text>
        <View style={styles.meta}>
          <Avatar name={senderLabel(item)} seed={item.from?.address || 'me'} size={16} />
          <Text style={styles.metaText} numberOfLines={1}>
            {senderLabel(item)}
            {item.subject ? ` - ${item.subject}` : ''}
          </Text>
        </View>
      </View>
      <View style={styles.right}>
        <Text style={styles.date}>{formatFileDate(item.date)}</Text>
        <Text style={styles.size}>{formatBytes(item.sizeBytes)}</Text>
      </View>
    </TouchableOpacity>
  );

  const filtered = !!debounced.trim() || chip !== 'all';

  return (
    <View style={styles.root}>
      <HeaderBar left={<Avatar name="Me" seed="me" size={32} />}>
        <Text style={styles.title}>Files</Text>
        <HeaderIconButton label="Sort files" onPress={() => setShowSort(true)}>
          <IconFilter size={22} color={sort === 'date' ? colors.text : colors.accent} />
        </HeaderIconButton>
      </HeaderBar>


      <View>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips}>
          {CHIPS.map((c) => {
            const active = c.value === chip;
            return (
              <TouchableOpacity
                key={c.value}
                style={[styles.chip, active ? styles.chipActive : null]}
                onPress={() => setChip(c.value)}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                accessibilityLabel={c.label}
              >
                <Text style={[styles.chipText, active ? styles.chipTextActive : null]}>{c.label}</Text>
              </TouchableOpacity>
            );
          })}
        </ScrollView>
      </View>

      {error && files.length > 0 ? (
        <TouchableOpacity
          onPress={() => void load('refresh')}
          style={{ minHeight: 44, justifyContent: 'center' }}
          accessibilityRole="button"
        >
          <Text style={{ paddingHorizontal: 12, paddingVertical: 12, color: colors.danger }}>Could not refresh. Tap to retry.</Text>
        </TouchableOpacity>
      ) : null}
      <FlatList
        data={files}
        style={{ flex: 1 }}
        contentContainerStyle={{ flexGrow: 1, paddingBottom: 80 }}
        ListEmptyComponent={
          <StateView
            loading={showLoading}
            error={error}
            onRetry={() => void load('initial')}
            empty={!showLoading && !error}
            emptyIcon={<IconPaperclip size={40} color={colors.muted} />}
            emptyTitle={filtered ? 'No matching files' : 'No files yet'}
            emptyHint={filtered ? 'Try a different search or type.' : 'Attachments you send and receive appear here.'}
          />
        }
        keyExtractor={(f: FileItem) => f.id}
        renderItem={renderItem}
        keyboardShouldPersistTaps="handled"
        {...scrollHandlers}
        onEndReached={() => void loadMore()}
        onEndReachedThreshold={0.5}
        ListHeaderComponent={
          <View>
            {/* Other apps' hits for the pill query; this list below is the Files results. */}
            <UnifiedResults
              query={query}
              focused={searchFocused}
              filters={NO_MAIL_FILTERS}
              onToggleFilter={() => undefined}
              onPickRecent={setQuery}
              onOpen={openUnified}
              commitToken={searchCommit}
              showMailFilters={false}
              ownGroup="files"
            />
            {files.length ? <Text style={styles.count}>{total === 1 ? '1 file' : `${total} files`}</Text> : null}
          </View>
        }
        ListFooterComponent={
          loadingMore ? (
            <View style={{ padding: 16 }}>
              <ActivityIndicator color={colors.accent} />
            </View>
          ) : loadMoreFailed ? (
            <TouchableOpacity
              onPress={() => void loadMore(true)}
              style={{ minHeight: 44, justifyContent: 'center' }}
              accessibilityRole="button"
              accessibilityLabel="Could not load more files. Tap to retry."
            >
              <Text style={{ paddingHorizontal: 16, paddingVertical: 12, color: colors.danger }}>
                Could not load more files. Tap to retry.
              </Text>
            </TouchableOpacity>
          ) : (
            <View style={{ height: 32 }} />
          )
        }
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={() => void load('refresh')} tintColor={colors.accent} />
        }
      />

      <OptionSheet<SortKey>
        visible={showSort}
        title="Sort by"
        selected={sort}
        options={[
          { value: 'date', label: 'Date (newest first)' },
          { value: 'name', label: 'Name (A to Z)' },
          { value: 'size', label: 'Size (largest first)' },
        ]}
        onSelect={setSort}
        onClose={() => setShowSort(false)}
      />

      <ModuleSearchBar
        value={query}
        onChangeText={setQuery}
        placeholder={MODULE_SEARCH.files.placeholder}
        onFocusChange={setSearchFocused}
        onSubmit={() => setSearchCommit((n) => n + 1)}
        trailing={quanty.button}
        locked={searchFocused || !!query}
      />
      {quanty.sheet}
    </View>
  );
}

export default FilesScreen;
