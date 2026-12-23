/**
 * QuantMail Mobile - Files tab: attachments across mail with search, type chips and sort.
 * Contract: $TEMP/kilo/qm-engines-contract.md.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, FlatList, RefreshControl, ScrollView, Text, TouchableOpacity, View } from 'react-native';
import { makeStyles, useTheme } from '../theme/ThemeProvider';
import { FileItem, FileKind, FileQuery, listFiles } from '../lib/api-files';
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
  chips: { paddingHorizontal: 12, paddingVertical: 10 },
  chip: {
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: c.border,
    marginHorizontal: 4,
  },
  chipActive: { backgroundColor: c.accent, borderColor: c.accent },
  chipText: { color: c.text, fontSize: 14 },
  chipTextActive: { color: '#FFFFFF', fontWeight: '600' },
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
  const [files, setFiles] = useState<FileItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
      if (mode === 'initial') setLoading(true);
      try {
        const res = await listFiles({ ...baseQuery(), offset: 0 });
        if (id !== requestId.current) return;
        setFiles(res.files);
        setTotal(res.total);
        setError(null);
      } catch (e) {
        if (id !== requestId.current) return;
        setError(errorText(e));
      } finally {
        if (id === requestId.current) {
          inFlight.current = false;
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [baseQuery]
  );

  useEffect(() => {
    void load('initial');
  }, [load]);

  const loadMore = async () => {
    if (loadingMore || loading || refreshing || files.length >= total) return;
    const id = requestId.current;
    setLoadingMore(true);
    try {
      const res = await listFiles({ ...baseQuery(), offset: files.length });
      if (id !== requestId.current) return;
      const seen = new Set(files.map((f) => f.id));
      setFiles([...files, ...res.files.filter((f) => !seen.has(f.id))]);
      setTotal(res.total);
    } catch {
      // Keep the loaded page; the next scroll retries.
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
                accessibilityLabel={c.label}
              >
                <Text style={[styles.chipText, active ? styles.chipTextActive : null]}>{c.label}</Text>
              </TouchableOpacity>
            );
          })}
        </ScrollView>
      </View>

      {error && files.length > 0 ? (
        <TouchableOpacity onPress={() => void load('refresh')} accessibilityRole="button">
          <Text style={{ padding: 12, color: colors.danger }}>Could not refresh. Tap to retry.</Text>
        </TouchableOpacity>
      ) : null}
      <FlatList
        data={files}
        style={{ flex: 1 }}
        contentContainerStyle={{ flexGrow: 1, paddingBottom: 80 }}
        ListEmptyComponent={
          <StateView
            loading={loading}
            error={error}
            onRetry={() => void load('initial')}
            empty={!loading && !error}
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
              resultsTitle="Files"
            />
            {files.length ? <Text style={styles.count}>{total === 1 ? '1 file' : `${total} files`}</Text> : null}
          </View>
        }
        ListFooterComponent={
          loadingMore ? (
            <View style={{ padding: 16 }}>
              <ActivityIndicator color={colors.accent} />
            </View>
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
