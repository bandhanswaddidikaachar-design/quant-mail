/**
 * QuantMail Mobile - Contact card: big avatar, quick actions, details, favorite, edit, delete.
 * Contract: $TEMP/kilo/qm-engines-contract.md.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, ScrollView, Text, TouchableOpacity, View } from 'react-native';
import { makeStyles, useTheme } from '../theme/ThemeProvider';
import { openExternalUrl, rn } from '../lib/mail-utils';
import { dialerUrl } from '../lib/dial-url';
import {
  favoriteActionState,
  isContactForRoute,
  mergeContactRefresh,
  rollbackContactFavorite,
  setContactFavorite,
  shouldPreserveLocalFavorite,
} from '../lib/contact-presentation';
import { Contact, deleteContact, getContact, onPeopleChanged, updateContact } from '../lib/api-people';
import { Avatar } from '../components/people/Avatar';
import { HeaderBar, HeaderIconButton, StateView, errorText } from '../components/calendar/common';
import {
  IconBriefcase,
  IconBuilding,
  IconCake,
  IconEdit,
  IconGlobe,
  IconMail,
  IconNote,
  IconPhone,
  IconPin,
  IconStar,
  IconTag,
  IconTrash,
} from '../components/calendar/icons';
import { MONTHS, calendarColorHex } from '../components/calendar/dates';

const TYPE_LABEL: Record<string, string> = { work: 'Work', home: 'Home', mobile: 'Mobile', other: 'Other' };

const useStyles = makeStyles((c) => ({
  root: { flex: 1, backgroundColor: c.background },
  scroll: { paddingBottom: 48 },
  hero: { alignItems: 'center', paddingTop: 16, paddingBottom: 12 },
  name: { color: c.text, fontSize: 24, fontWeight: '700', marginTop: 12, textAlign: 'center', paddingHorizontal: 24 },
  job: { color: c.textSecondary, fontSize: 15, marginTop: 4, textAlign: 'center', paddingHorizontal: 24 },
  actions: { flexDirection: 'row', justifyContent: 'center', paddingVertical: 12 },
  action: { alignItems: 'center', marginHorizontal: 14, width: 64 },
  actionCircle: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: c.accentSubtle,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionLabel: { color: c.text, fontSize: 12, marginTop: 6 },
  section: { borderTopWidth: 1, borderTopColor: c.borderSubtle, paddingVertical: 4 },
  row: { flexDirection: 'row', alignItems: 'flex-start', paddingHorizontal: 16, paddingVertical: 10 },
  rowIcon: { width: 36, paddingTop: 2 },
  rowBody: { flex: 1 },
  value: { color: c.text, fontSize: 16 },
  link: { color: c.accent, fontSize: 16 },
  label: { color: c.textSecondary, fontSize: 13, marginTop: 2 },
  catWrap: { flexDirection: 'row', flexWrap: 'wrap' },
  cat: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 12,
    backgroundColor: c.surface,
    marginRight: 6,
    marginBottom: 6,
  },
  catDot: { width: 8, height: 8, borderRadius: 4, marginRight: 6 },
  catText: { color: c.text, fontSize: 13 },
  error: { color: c.danger, fontSize: 14, paddingHorizontal: 16, paddingTop: 10, textAlign: 'center' },
  headerIconBtn: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderRadius: 22 },
}));

function formatBirthday(value: string): string {
  const m = /^(\d{4}|-{2})-?(\d{2})-(\d{2})$/.exec(value);
  if (!m) return value;
  const month = MONTHS[Number(m[2]) - 1];
  if (!month) return value;
  return /^\d{4}$/.test(m[1]!) ? `${month} ${Number(m[3])}, ${m[1]}` : `${month} ${Number(m[3])}`;
}

function formatAddress(a: Contact['addresses'][number]): string {
  return [a.street, [a.city, a.region].filter(Boolean).join(', '), a.postalCode, a.country]
    .filter((part) => !!part && String(part).trim())
    .join('\n');
}

export function ContactDetailScreen(props: { navigation?: any; route?: any }): React.ReactElement {
  const styles = useStyles();
  const { colors } = useTheme();
  const navigation = props.navigation;
  const contactId: string | undefined = props.route?.params?.contactId;

  const [loadedContact, setContact] = useState<Contact | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorState, setErrorState] = useState<{ contactId: string | undefined; message: string } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [favoriteBusy, setFavoriteBusy] = useState(false);
  const favoriteInFlightRef = useRef(false);
  const favoriteRequestRef = useRef(0);
  const loadRequestRef = useRef(0);
  const mountedRef = useRef(true);
  const routeContactIdRef = useRef<string | undefined>(contactId);
  routeContactIdRef.current = contactId;

  // Derive route identity during render so a previous contact is never exposed while a new id loads or fails.
  const contact = isContactForRoute(loadedContact, contactId) ? loadedContact : null;
  const error = errorState && errorState.contactId === contactId ? errorState.message : null;
  const loadingForRoute = loading || (!contact && !error);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    // Invalidate every load and favorite callback from the previous route, including a missing id.
    loadRequestRef.current += 1;
    favoriteRequestRef.current += 1;
    favoriteInFlightRef.current = false;
    setContact(null);
    setErrorState(null);
    setActionError(null);
    setFavoriteBusy(false);
    setLoading(!!contactId);
    return () => {
      loadRequestRef.current += 1;
    };
  }, [contactId]);

  const load = useCallback(
    async (initial: boolean) => {
      if (routeContactIdRef.current !== contactId) return;
      const request = (loadRequestRef.current += 1);
      if (!contactId) {
        if (!mountedRef.current || request !== loadRequestRef.current || routeContactIdRef.current !== contactId) return;
        setContact(null);
        setActionError(null);
        setErrorState({ contactId, message: 'This contact could not be found.' });
        setLoading(false);
        return;
      }
      const favoritePendingAtStart = favoriteInFlightRef.current;
      const favoriteGenerationAtStart = favoriteRequestRef.current;
      if (initial) setLoading(true);
      try {
        const fresh = await getContact(contactId);
        if (!mountedRef.current || request !== loadRequestRef.current || routeContactIdRef.current !== contactId) return;
        const preserveFavorite = shouldPreserveLocalFavorite(
          favoritePendingAtStart,
          favoriteGenerationAtStart,
          favoriteRequestRef.current,
          favoriteInFlightRef.current
        );
        setContact((current) => mergeContactRefresh(current, fresh, preserveFavorite));
        setErrorState(null);
      } catch (e) {
        if (!mountedRef.current || request !== loadRequestRef.current || routeContactIdRef.current !== contactId) return;
        setErrorState({ contactId, message: errorText(e) });
      } finally {
        if (mountedRef.current && request === loadRequestRef.current && routeContactIdRef.current === contactId) {
          setLoading(false);
        }
      }
    },
    [contactId]
  );

  useEffect(() => {
    void load(true);
  }, [load]);
  useEffect(() => onPeopleChanged(() => void load(false)), [load]);

  const goBack = () => navigation?.goBack?.();

  const toggleFavorite = async () => {
    if (
      !contact ||
      favoriteInFlightRef.current ||
      loadingForRoute ||
      error ||
      contact.id !== routeContactIdRef.current
    ) {
      return;
    }
    const id = contact.id;
    const previous = !!contact.favorite;
    const next = !previous;
    const request = (favoriteRequestRef.current += 1);
    favoriteInFlightRef.current = true;
    setFavoriteBusy(true);
    setContact((current) => setContactFavorite(current, id, next));
    setActionError(null);
    try {
      await updateContact(id, { favorite: next });
      if (!mountedRef.current || request !== favoriteRequestRef.current || routeContactIdRef.current !== id) return;
      setContact((current) => setContactFavorite(current, id, next));
    } catch (e) {
      if (!mountedRef.current || request !== favoriteRequestRef.current || routeContactIdRef.current !== id) return;
      // Revert only this request's flag on the latest contact so fresh concurrent edits are preserved.
      setContact((current) => rollbackContactFavorite(current, id, next, previous));
      setActionError(errorText(e));
    } finally {
      if (request === favoriteRequestRef.current) {
        favoriteInFlightRef.current = false;
        if (mountedRef.current) setFavoriteBusy(false);
      }
    }
  };

  const onDelete = () => {
    if (!contact || contact.id !== routeContactIdRef.current) return;
    const id = contact.id;
    Alert.alert('Delete contact', `${contact.displayName || 'This contact'} will be removed from People.`, [
      {
        text: 'Delete',
        style: 'destructive',
        onPress: async () => {
          if (routeContactIdRef.current !== id) return;
          try {
            await deleteContact(id);
            goBack();
          } catch (e) {
            if (mountedRef.current && routeContactIdRef.current === id) setActionError(errorText(e));
          }
        },
      },
      { text: 'Cancel', style: 'cancel' },
    ]);
  };

  const email = (address: string) => navigation?.navigate('Compose', { to: [address] });
  const call = async (number: string) => {
    const routeId = routeContactIdRef.current;
    const url = dialerUrl(number);
    setActionError(null);
    let ok = false;
    if (url) {
      try {
        // openURL on a tel: link only opens the dialer with the number filled in; the user still taps Call.
        // canOpenURL is skipped because Android 11+ reports false for tel: without a manifest <queries> entry.
        await rn.Linking.openURL(url);
        ok = true;
      } catch {
        ok = false;
      }
    }
    if (!ok && mountedRef.current && routeContactIdRef.current === routeId) {
      setActionError(
        url ? 'Calling is not available on this device.' : 'This phone number cannot be dialed from QuantMail.'
      );
    }
  };

  const favorite = favoriteActionState(!!contact?.favorite);

  const header = (
    <HeaderBar
      onBack={goBack}
      right={
        contact && !loadingForRoute && !error ? (
          <>
            <TouchableOpacity
              style={[styles.headerIconBtn, favoriteBusy ? { opacity: 0.4 } : null]}
              disabled={favoriteBusy}
              onPress={() => void toggleFavorite()}
              accessibilityRole="button"
              accessibilityLabel={favorite.accessibilityLabel}
              accessibilityState={{ selected: !!contact.favorite, disabled: favoriteBusy, busy: favoriteBusy }}
            >
              <IconStar
                size={22}
                color={contact.favorite ? colors.warning : colors.text}
                fill={contact.favorite ? colors.warning : 'none'}
              />
            </TouchableOpacity>
            <HeaderIconButton label="Edit contact" onPress={() => navigation?.navigate('ContactEditor', { contactId: contact.id })}>
              <IconEdit size={20} color={colors.text} />
            </HeaderIconButton>
            <HeaderIconButton label="Delete contact" onPress={onDelete}>
              <IconTrash size={20} color={colors.danger} />
            </HeaderIconButton>
          </>
        ) : undefined
      }
    >
      <View style={{ flex: 1 }} />
    </HeaderBar>
  );

  if (loadingForRoute || error || !contact) {
    return (
      <View style={styles.root}>
        {header}
        <StateView loading={loadingForRoute} error={error} onRetry={() => void load(true)} />
      </View>
    );
  }

  const primaryEmail = contact.emails[0]?.address;
  const primaryPhone = contact.phones[0]?.number;
  const job = [contact.jobTitle, contact.department].filter(Boolean).join(', ');

  return (
    <View style={styles.root}>
      {header}
      <ScrollView contentContainerStyle={styles.scroll}>
        <View style={styles.hero}>
          <Avatar
            name={contact.displayName}
            seed={primaryEmail || contact.id}
            size={96}
            contactId={contact.id}
            hasPhoto={contact.hasPhoto}
            version={contact.updatedAt}
            initials={contact.initials}
          />
          <Text style={styles.name}>{contact.displayName || primaryEmail || '(No name)'}</Text>
          {job || contact.company ? (
            <Text style={styles.job}>{[job, contact.company].filter(Boolean).join(' - ')}</Text>
          ) : null}
        </View>

        <View style={styles.actions}>
          <TouchableOpacity
            style={[styles.action, !primaryEmail ? { opacity: 0.4 } : null]}
            disabled={!primaryEmail}
            onPress={() => primaryEmail && email(primaryEmail)}
            accessibilityLabel="Email"
          >
            <View style={styles.actionCircle}>
              <IconMail size={22} color={colors.accent} />
            </View>
            <Text style={styles.actionLabel}>Email</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.action, !primaryPhone ? { opacity: 0.4 } : null]}
            disabled={!primaryPhone}
            onPress={() => primaryPhone && void call(primaryPhone)}
            accessibilityLabel="Call"
          >
            <View style={styles.actionCircle}>
              <IconPhone size={22} color={colors.accent} />
            </View>
            <Text style={styles.actionLabel}>Call</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.action, favoriteBusy ? { opacity: 0.4 } : null]}
            disabled={favoriteBusy}
            onPress={() => void toggleFavorite()}
            accessibilityRole="button"
            accessibilityLabel={favorite.accessibilityLabel}
            accessibilityState={{ selected: !!contact.favorite, disabled: favoriteBusy, busy: favoriteBusy }}
          >
            <View style={styles.actionCircle}>
              <IconStar size={22} color={colors.accent} fill={contact.favorite ? colors.accent : 'none'} />
            </View>
            <Text style={styles.actionLabel}>{favorite.text}</Text>
          </TouchableOpacity>
        </View>

        {actionError ? <Text style={styles.error}>{actionError}</Text> : null}

        {contact.emails.length > 0 ? (
          <View style={styles.section}>
            {contact.emails.map((e, i) => (
              <TouchableOpacity key={`${e.address}-${i}`} style={styles.row} onPress={() => email(e.address)} accessibilityLabel={`Email ${e.address}`}>
                <View style={styles.rowIcon}>{i === 0 ? <IconMail size={20} color={colors.muted} /> : null}</View>
                <View style={styles.rowBody}>
                  <Text style={styles.link}>{e.address}</Text>
                  <Text style={styles.label}>{TYPE_LABEL[e.type] ?? 'Other'}</Text>
                </View>
              </TouchableOpacity>
            ))}
          </View>
        ) : null}

        {contact.phones.length > 0 ? (
          <View style={styles.section}>
            {contact.phones.map((p, i) => (
              <TouchableOpacity key={`${p.number}-${i}`} style={styles.row} onPress={() => void call(p.number)} accessibilityLabel={`Call ${p.number}`}>
                <View style={styles.rowIcon}>{i === 0 ? <IconPhone size={20} color={colors.muted} /> : null}</View>
                <View style={styles.rowBody}>
                  <Text style={styles.link}>{p.number}</Text>
                  <Text style={styles.label}>{TYPE_LABEL[p.type] ?? 'Other'}</Text>
                </View>
              </TouchableOpacity>
            ))}
          </View>
        ) : null}

        {contact.company || job ? (
          <View style={styles.section}>
            {contact.company ? (
              <View style={styles.row}>
                <View style={styles.rowIcon}>
                  <IconBuilding size={20} color={colors.muted} />
                </View>
                <View style={styles.rowBody}>
                  <Text style={styles.value}>{contact.company}</Text>
                  <Text style={styles.label}>Company</Text>
                </View>
              </View>
            ) : null}
            {job ? (
              <View style={styles.row}>
                <View style={styles.rowIcon}>
                  <IconBriefcase size={20} color={colors.muted} />
                </View>
                <View style={styles.rowBody}>
                  <Text style={styles.value}>{job}</Text>
                  <Text style={styles.label}>Job title</Text>
                </View>
              </View>
            ) : null}
          </View>
        ) : null}

        {contact.addresses.filter((a) => formatAddress(a)).length > 0 ? (
          <View style={styles.section}>
            {contact.addresses
              .filter((a) => formatAddress(a))
              .map((a, i) => (
                <View key={i} style={styles.row}>
                  <View style={styles.rowIcon}>{i === 0 ? <IconPin size={20} color={colors.muted} /> : null}</View>
                  <View style={styles.rowBody}>
                    <Text style={styles.value}>{formatAddress(a)}</Text>
                    <Text style={styles.label}>{TYPE_LABEL[a.type] ?? 'Other'}</Text>
                  </View>
                </View>
              ))}
          </View>
        ) : null}

        {contact.birthday || contact.website ? (
          <View style={styles.section}>
            {contact.birthday ? (
              <View style={styles.row}>
                <View style={styles.rowIcon}>
                  <IconCake size={20} color={colors.muted} />
                </View>
                <View style={styles.rowBody}>
                  <Text style={styles.value}>{formatBirthday(contact.birthday)}</Text>
                  <Text style={styles.label}>Birthday</Text>
                </View>
              </View>
            ) : null}
            {contact.website ? (
              <TouchableOpacity
                style={styles.row}
                onPress={() => {
                  const url = /^https?:\/\//i.test(contact.website!) ? contact.website! : `https://${contact.website}`;
                  void openExternalUrl(url);
                }}
                accessibilityLabel="Open website"
              >
                <View style={styles.rowIcon}>
                  <IconGlobe size={20} color={colors.muted} />
                </View>
                <View style={styles.rowBody}>
                  <Text style={styles.link}>{contact.website}</Text>
                  <Text style={styles.label}>Website</Text>
                </View>
              </TouchableOpacity>
            ) : null}
          </View>
        ) : null}

        {contact.categories.length > 0 ? (
          <View style={styles.section}>
            <View style={styles.row}>
              <View style={styles.rowIcon}>
                <IconTag size={20} color={colors.muted} />
              </View>
              <View style={[styles.rowBody, styles.catWrap]}>
                {contact.categories.map((name) => (
                  <View key={name} style={styles.cat}>
                    <View style={[styles.catDot, { backgroundColor: calendarColorHex(undefined) }]} />
                    <Text style={styles.catText}>{name}</Text>
                  </View>
                ))}
              </View>
            </View>
          </View>
        ) : null}

        {contact.notes ? (
          <View style={styles.section}>
            <View style={styles.row}>
              <View style={styles.rowIcon}>
                <IconNote size={20} color={colors.muted} />
              </View>
              <View style={styles.rowBody}>
                <Text style={styles.value}>{contact.notes}</Text>
                <Text style={styles.label}>Notes</Text>
              </View>
            </View>
          </View>
        ) : null}
      </ScrollView>
    </View>
  );
}

export default ContactDetailScreen;
