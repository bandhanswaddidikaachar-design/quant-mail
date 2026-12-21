/**
 * QuantMail Mobile - People tab: search, favorites row, A-Z list, category filter, suggestions.
 * Contract: $TEMP/kilo/qm-engines-contract.md.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FlatList, RefreshControl, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { makeStyles, useTheme } from '../theme/ThemeProvider';
import {
  Contact,
  ContactCategory,
  ContactSuggestion,
  listAllContacts,
  listCategories,
  listPeopleSuggestions,
  onPeopleChanged,
} from '../lib/api-people';
import { Avatar } from '../components/people/Avatar';
import { createMobileScrollChromeState, stepMobileScrollChrome, useScrollChrome } from '../lib/scroll-chrome';
import {
  Fab,
  HeaderBar,
  HeaderIconButton,
  OptionSheet,
  StateView,
  errorText,
} from '../components/calendar/common';
import { IconFilter, IconSearch, IconStar, IconUserPlus, IconUsers, IconX } from '../components/calendar/icons';

type Filter = { kind: 'all' } | { kind: 'favorites' } | { kind: 'category'; name: string };

type Row =
  | { type: 'favorites'; key: string; contacts: Contact[] }
  | { type: 'suggestions'; key: string; items: ContactSuggestion[] }
  | { type: 'header'; key: string; letter: string }
  | { type: 'contact'; key: string; contact: Contact };

const useStyles = makeStyles((c) => ({
  root: { flex: 1, backgroundColor: c.background },
  title: { flex: 1, color: c.text, fontSize: 20, fontWeight: '700', paddingHorizontal: 10 },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: 16,
    marginVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 10,
    backgroundColor: c.surface,
    height: 44,
  },
  searchInput: { flex: 1, color: c.text, fontSize: 16, marginLeft: 8, paddingVertical: 0 },
  filterBar: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingBottom: 6 },
  filterChip: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 14,
    backgroundColor: c.accentSubtle,
  },
  filterChipText: { color: c.accent, fontSize: 13, fontWeight: '600', marginRight: 4 },
  sectionTitle: {
    color: c.textSecondary,
    fontSize: 13,
    fontWeight: '600',
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 6,
  },
  favRow: { paddingHorizontal: 8, paddingBottom: 8 },
  fav: { width: 76, alignItems: 'center', paddingVertical: 4 },
  favName: { color: c.text, fontSize: 12, marginTop: 6, textAlign: 'center' },
  letter: {
    color: c.accent,
    fontSize: 13,
    fontWeight: '700',
    paddingHorizontal: 16,
    paddingVertical: 4,
    backgroundColor: c.surface,
  },
  row: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 10 },
  rowBody: { flex: 1, marginLeft: 12 },
  name: { color: c.text, fontSize: 16 },
  sub: { color: c.textSecondary, fontSize: 13, marginTop: 1 },
  suggestion: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 8 },
  addBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: c.accent,
  },
  addText: { color: c.accent, fontSize: 13, fontWeight: '600' },
}));

function sortKey(contact: Contact): string {
  return (contact.displayName || contact.emails[0]?.address || '').trim().toLocaleLowerCase();
}

function letterOf(contact: Contact): string {
  const first = sortKey(contact).charAt(0).toUpperCase();
  return /[A-Z]/.test(first) ? first : '#';
}

function subtitle(contact: Contact): string {
  const job = [contact.jobTitle, contact.company].filter(Boolean).join(', ');
  return job || contact.emails[0]?.address || contact.phones[0]?.number || '';
}

export function PeopleScreen(props: { navigation?: any; route?: any }): React.ReactElement {
  const styles = useStyles();
  const { colors } = useTheme();
  const navigation = props.navigation;

  const [contacts, setContacts] = useState<Contact[]>([]);
  const [categories, setCategories] = useState<ContactCategory[]>([]);
  const [suggestions, setSuggestions] = useState<ContactSuggestion[]>([]);
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  const [filter, setFilter] = useState<Filter>({ kind: 'all' });
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showFilter, setShowFilter] = useState(false);
  const { setChromeHidden } = useScrollChrome();
  const scrollChromeRef = useRef(createMobileScrollChromeState());
  const requestId = useRef(0);
  const chromeLocked = showFilter || query.length > 0;

  useEffect(() => {
    if (chromeLocked) {
      scrollChromeRef.current = createMobileScrollChromeState();
      setChromeHidden(false);
    }
  }, [chromeLocked, setChromeHidden]);

  useEffect(() => {
    scrollChromeRef.current = createMobileScrollChromeState();
    setChromeHidden(false);
  }, [filter, setChromeHidden]);

  useEffect(() => () => setChromeHidden(false), [setChromeHidden]);

  const handleScroll = useCallback(
    (event: any) => {
      const y = event?.nativeEvent?.contentOffset?.y ?? 0;
      const next = stepMobileScrollChrome(scrollChromeRef.current, y, chromeLocked);
      const changed = next.hidden !== scrollChromeRef.current.hidden;
      scrollChromeRef.current = next;
      if (changed) setChromeHidden(next.hidden);
    },
    [chromeLocked, setChromeHidden]
  );

  useEffect(() => {
    const t = setTimeout(() => setDebounced(query), 250);
    return () => clearTimeout(t);
  }, [query]);

  const load = useCallback(
    async (mode: 'initial' | 'refresh' | 'silent') => {
      const id = (requestId.current += 1);
      if (mode === 'initial') setLoading(true);
      if (mode === 'refresh') setRefreshing(true);
      try {
        const [list, cats, sugg] = await Promise.all([
          listAllContacts({
            q: debounced,
            favorite: filter.kind === 'favorites' ? true : undefined,
            category: filter.kind === 'category' ? filter.name : undefined,
          }),
          listCategories().catch(() => [] as ContactCategory[]),
          filter.kind === 'all'
            ? listPeopleSuggestions(debounced, 5).catch(() => [] as ContactSuggestion[])
            : Promise.resolve([] as ContactSuggestion[]),
        ]);
        if (id !== requestId.current) return;
        setContacts(list);
        setCategories(cats);
        setSuggestions(sugg);
        setError(null);
      } catch (e) {
        if (id !== requestId.current) return;
        setError(errorText(e));
      } finally {
        if (id === requestId.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [debounced, filter]
  );

  useEffect(() => {
    void load(contacts.length === 0 ? 'initial' : 'silent');
  }, [load]);

  useEffect(() => onPeopleChanged(() => void load('silent')), [load]);

  const rows = useMemo<Row[]>(() => {
    const out: Row[] = [];
    const sorted = [...contacts].sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
    const favorites = sorted.filter((c) => c.favorite);
    if (filter.kind === 'all' && !debounced.trim() && favorites.length > 0) {
      out.push({ type: 'favorites', key: 'favorites', contacts: favorites });
    }
    let current = '';
    for (const contact of sorted) {
      const letter = letterOf(contact);
      if (letter !== current) {
        current = letter;
        out.push({ type: 'header', key: `h-${letter}`, letter });
      }
      out.push({ type: 'contact', key: contact.id, contact });
    }
    if (suggestions.length > 0) out.push({ type: 'suggestions', key: 'suggestions', items: suggestions });
    return out;
  }, [contacts, suggestions, filter, debounced]);

  const open = (contact: Contact) => navigation?.navigate('ContactDetail', { contactId: contact.id });

  const filterLabel = filter.kind === 'favorites' ? 'Favorites' : filter.kind === 'category' ? filter.name : null;
  const filterValue = filter.kind === 'all' ? 'all' : filter.kind === 'favorites' ? 'favorites' : `cat:${filter.name}`;

  const renderItem = ({ item }: { item: Row }) => {
    if (item.type === 'favorites') {
      return (
        <View>
          <Text style={styles.sectionTitle}>Favorites</Text>
          <FlatList
            horizontal
            data={item.contacts}
            keyExtractor={(c: Contact) => c.id}
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.favRow}
            renderItem={({ item: c }: { item: Contact }) => (
              <TouchableOpacity style={styles.fav} onPress={() => open(c)} accessibilityLabel={c.displayName}>
                <Avatar name={c.displayName} seed={c.emails[0]?.address || c.id} size={52} contactId={c.id} hasPhoto={c.hasPhoto} version={c.updatedAt} initials={c.initials} />
                <Text style={styles.favName} numberOfLines={1}>
                  {(c.givenName || c.displayName).split(' ')[0]}
                </Text>
              </TouchableOpacity>
            )}
          />
        </View>
      );
    }
    if (item.type === 'header') return <Text style={styles.letter}>{item.letter}</Text>;
    if (item.type === 'suggestions') {
      return (
        <View>
          <Text style={styles.sectionTitle}>Suggested contacts</Text>
          {item.items.map((s) => (
            <View key={s.email} style={styles.suggestion}>
              <Avatar name={s.name || s.email} seed={s.email} size={36} />
              <View style={styles.rowBody}>
                <Text style={styles.name} numberOfLines={1}>
                  {s.name || s.email}
                </Text>
                {s.name ? (
                  <Text style={styles.sub} numberOfLines={1}>
                    {s.email}
                  </Text>
                ) : null}
              </View>
              <TouchableOpacity
                style={styles.addBtn}
                onPress={() => navigation?.navigate('ContactEditor', { email: s.email, name: s.name })}
                accessibilityLabel={`Add ${s.name || s.email}`}
              >
                <Text style={styles.addText}>Add</Text>
              </TouchableOpacity>
            </View>
          ))}
        </View>
      );
    }
    const c = item.contact;
    return (
      <TouchableOpacity style={styles.row} onPress={() => open(c)} accessibilityLabel={c.displayName}>
        <Avatar name={c.displayName} seed={c.emails[0]?.address || c.id} size={40} contactId={c.id} hasPhoto={c.hasPhoto} version={c.updatedAt} initials={c.initials} />
        <View style={styles.rowBody}>
          <Text style={styles.name} numberOfLines={1}>
            {c.displayName || c.emails[0]?.address || '(No name)'}
          </Text>
          {subtitle(c) ? (
            <Text style={styles.sub} numberOfLines={1}>
              {subtitle(c)}
            </Text>
          ) : null}
        </View>
        {c.favorite ? <IconStar size={16} color={colors.warning} fill={colors.warning} /> : null}
      </TouchableOpacity>
    );
  };

  const empty = !loading && !error && contacts.length === 0 && suggestions.length === 0;

  return (
    <View style={styles.root}>
      <HeaderBar left={<Avatar name="Me" seed="me" size={32} />}>
        <Text style={styles.title}>People</Text>
        <HeaderIconButton label="Filter contacts" onPress={() => setShowFilter(true)}>
          <IconFilter size={22} color={filter.kind === 'all' ? colors.text : colors.accent} />
        </HeaderIconButton>
        <HeaderIconButton label="New contact" onPress={() => navigation?.navigate('ContactEditor')}>
          <IconUserPlus size={22} color={colors.text} />
        </HeaderIconButton>
      </HeaderBar>

      <View style={styles.searchBox}>
        <IconSearch size={18} color={colors.muted} />
        <TextInput
          style={styles.searchInput}
          value={query}
          onChangeText={setQuery}
          placeholder="Search people"
          placeholderTextColor={colors.muted}
          autoCapitalize="none"
          autoCorrect={false}
          accessibilityLabel="Search people"
        />
        {query ? (
          <TouchableOpacity onPress={() => setQuery('')} accessibilityLabel="Clear search">
            <IconX size={18} color={colors.muted} />
          </TouchableOpacity>
        ) : null}
      </View>

      {filterLabel ? (
        <View style={styles.filterBar}>
          <TouchableOpacity style={styles.filterChip} onPress={() => setFilter({ kind: 'all' })} accessibilityLabel="Clear filter">
            <Text style={styles.filterChipText}>{filterLabel}</Text>
            <IconX size={14} color={colors.accent} />
          </TouchableOpacity>
        </View>
      ) : null}

      {(loading && contacts.length === 0) || (error && contacts.length === 0) || empty ? (
        <StateView
          loading={loading && contacts.length === 0}
          error={contacts.length === 0 ? error : null}
          onRetry={() => void load('initial')}
          empty={empty}
          emptyIcon={<IconUsers size={40} color={colors.muted} />}
          emptyTitle={debounced || filterLabel ? 'No matching contacts' : 'No contacts yet'}
          emptyHint={debounced || filterLabel ? 'Try a different search or filter.' : 'Tap + to add your first contact.'}
        />
      ) : (
        <FlatList
          data={rows}
          keyExtractor={(row: Row) => row.key}
          renderItem={renderItem}
          keyboardShouldPersistTaps="handled"
          onScroll={handleScroll}
          scrollEventThrottle={16}
          refreshControl={
            <RefreshControl refreshing={refreshing} onRefresh={() => void load('refresh')} tintColor={colors.accent} />
          }
          ListFooterComponent={<View style={{ height: 96 }} />}
        />
      )}

      <Fab label="New contact" onPress={() => navigation?.navigate('ContactEditor')} />

      <OptionSheet<string>
        visible={showFilter}
        title="Show"
        selected={filterValue}
        options={[
          { value: 'all', label: 'All contacts', icon: <IconUsers size={20} color={colors.text} /> },
          { value: 'favorites', label: 'Favorites', icon: <IconStar size={20} color={colors.warning} /> },
          ...categories.map((cat) => ({
            value: `cat:${cat.name}`,
            label: `${cat.name} (${cat.count})`,
            icon: <View style={{ width: 14, height: 14, borderRadius: 7, marginHorizontal: 3, backgroundColor: cat.color || colors.accent }} />,
          })),
        ]}
        onSelect={(value) => {
          if (value === 'all') setFilter({ kind: 'all' });
          else if (value === 'favorites') setFilter({ kind: 'favorites' });
          else setFilter({ kind: 'category', name: value.slice(4) });
        }}
        onClose={() => setShowFilter(false)}
      />
    </View>
  );
}

export default PeopleScreen;
