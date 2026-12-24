/**
 * QuantMail Mobile - New / edit contact (modal): names, work, typed emails and phones,
 * address, birthday, website, categories, notes, photo.
 * Contract: $TEMP/kilo/qm-engines-contract.md.
 */

import React, { useEffect, useRef, useState } from 'react';
import { UNSTABLE_usePreventRemove } from '@react-navigation/native';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import { makeStyles, useTheme } from '../theme/ThemeProvider';
import { rn } from '../lib/mail-utils';
import { contactDraftSnapshot } from '../lib/contact-presentation';
import { liveSaveError } from '../lib/editor-save-error';
import {
  Contact,
  ContactAddress,
  ContactCategory,
  ContactEmail,
  ContactInput,
  ContactPhone,
  EmailType,
  PhoneType,
  createCategory,
  createContact,
  deleteContactPhoto,
  getContact,
  listCategories,
  updateContact,
  uploadContactPhoto,
} from '../lib/api-people';
import { Avatar } from '../components/people/Avatar';
import { HeaderBar, HeaderTextButton, OptionSheet, StateView, errorText } from '../components/calendar/common';
import { PickerSheet } from '../components/calendar/MonthViews';
import {
  IconBuilding,
  IconCake,
  IconCamera,
  IconCheck,
  IconDown,
  IconGlobe,
  IconMail,
  IconNote,
  IconPhone,
  IconPin,
  IconPlus,
  IconTag,
  IconTrash,
  IconUser,
  IconX,
} from '../components/calendar/icons';
import { MONTHS } from '../components/calendar/dates';

const MAX_PHOTO_BYTES = 512 * 1024;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TYPE_LABEL: Record<string, string> = { work: 'Work', home: 'Home', mobile: 'Mobile', other: 'Other' };
const CATEGORY_COLORS = ['#0F6CBD', '#107C10', '#D83B01', '#C50F1F', '#8764B8', '#038387', '#C239B3', '#B8860B'];

const useStyles = makeStyles((c) => ({
  root: { flex: 1, backgroundColor: c.background },
  scroll: { paddingBottom: 60 },
  photoWrap: { alignItems: 'center', paddingVertical: 16 },
  photoBtns: { flexDirection: 'row', marginTop: 10 },
  photoBtn: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 10, paddingVertical: 4 },
  photoBtnText: { color: c.accent, fontSize: 14, fontWeight: '600', marginLeft: 4 },
  section: { borderTopWidth: 1, borderTopColor: c.borderSubtle, paddingVertical: 4 },
  sectionTitle: { color: c.textSecondary, fontSize: 13, fontWeight: '600', paddingHorizontal: 16, paddingTop: 10 },
  row: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, minHeight: 48 },
  rowIcon: { width: 36 },
  input: {
    flex: 1,
    color: c.text,
    fontSize: 16,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: c.borderSubtle,
  },
  multiline: { minHeight: 90, textAlignVertical: 'top' },
  typeBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    paddingVertical: 6,
    marginLeft: 8,
    borderRadius: 6,
    backgroundColor: c.surface,
  },
  typeText: { color: c.text, fontSize: 13, marginRight: 2 },
  removeBtn: { padding: 8, marginLeft: 2 },
  addRow: { flexDirection: 'row', alignItems: 'center', paddingLeft: 52, paddingVertical: 10 },
  addText: { color: c.accent, fontSize: 15, fontWeight: '600', marginLeft: 6 },
  value: { flex: 1, color: c.text, fontSize: 16, paddingVertical: 12 },
  placeholder: { color: c.muted },
  cats: { flexDirection: 'row', flexWrap: 'wrap', paddingLeft: 52, paddingRight: 16, paddingVertical: 8 },
  cat: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: c.border,
    marginRight: 6,
    marginBottom: 6,
  },
  catActive: { borderColor: c.accent, backgroundColor: c.accentSubtle },
  catDot: { width: 8, height: 8, borderRadius: 4, marginRight: 6 },
  catText: { color: c.text, fontSize: 13 },
  error: { color: c.danger, fontSize: 14, paddingHorizontal: 16, paddingVertical: 10 },
  errorBanner: { backgroundColor: c.dangerSubtle, borderBottomWidth: 1, borderBottomColor: c.danger },
}));

interface AddressDraft extends ContactAddress {}

function emptyAddress(): AddressDraft {
  return { type: 'home', street: '', city: '', region: '', postalCode: '', country: '' };
}

function parseBirthday(value: string | undefined): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value ?? '');
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
}

function birthdayKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function textOrNull(value: string, isEdit: boolean): string | null | undefined {
  const trimmed = value.trim();
  if (trimmed) return trimmed;
  return isEdit ? null : undefined;
}

export function ContactEditorScreen(props: { navigation?: any; route?: any }): React.ReactElement {
  const styles = useStyles();
  const { colors } = useTheme();
  const navigation = props.navigation;
  const params = props.route?.params ?? {};
  const contactId: string | undefined = params.contactId;
  const isEdit = !!contactId;

  const [loading, setLoading] = useState(isEdit);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const saveErrorSnapshotRef = useRef<string | null>(null);
  const latestSnapshotRef = useRef('');
  const [original, setOriginal] = useState<Contact | null>(null);
  const [baseline, setBaseline] = useState<string | null>(null);
  const [allowLeave, setAllowLeave] = useState(false);
  const savingRef = useRef(false);
  const allowLeaveRef = useRef(false);
  const pendingActionRef = useRef<any>(null);
  const prompting = useRef(false);
  const dirtyRef = useRef(false);
  const pendingCategoriesRef = useRef<Array<{ name: string; color: string }>>([]);

  const [givenName, setGivenName] = useState('');
  const [surname, setSurname] = useState('');
  const [nickname, setNickname] = useState('');
  const [company, setCompany] = useState('');
  const [jobTitle, setJobTitle] = useState('');
  const [department, setDepartment] = useState('');
  const [emails, setEmails] = useState<ContactEmail[]>([{ type: 'work', address: '' }]);
  const [phones, setPhones] = useState<ContactPhone[]>([{ type: 'mobile', number: '' }]);
  const [address, setAddress] = useState<AddressDraft | null>(null);
  const [birthday, setBirthday] = useState<Date | null>(null);
  const [website, setWebsite] = useState('');
  const [notes, setNotes] = useState('');
  const [categories, setCategories] = useState<string[]>([]);
  const [favorite, setFavorite] = useState(false);
  const [allCategories, setAllCategories] = useState<ContactCategory[]>([]);
  const [newCategory, setNewCategory] = useState('');

  // Photo: `pending` is a new data URL; `removePhoto` clears an existing one.
  const [pendingPhoto, setPendingPhoto] = useState<string | null>(null);
  const [removePhoto, setRemovePhoto] = useState(false);

  const [typeSheet, setTypeSheet] = useState<{ kind: 'email' | 'phone' | 'address'; index: number } | null>(null);
  const [showBirthday, setShowBirthday] = useState(false);

  const load = async () => {
    setLoadError(null);
    setBaseline(null);
    allowLeaveRef.current = false;
    setAllowLeave(false);
    pendingCategoriesRef.current = [];
    listCategories()
      .then(setAllCategories)
      .catch(() => undefined);
    if (!contactId) {
      let initialGiven = '';
      let initialSurname = '';
      let initialEmails: ContactEmail[] = [{ type: 'work', address: '' }];
      if (typeof params.email === 'string' && params.email) initialEmails = [{ type: 'work', address: params.email }];
      if (typeof params.name === 'string' && params.name.trim()) {
        const parts = params.name.trim().split(/\s+/);
        initialGiven = parts[0] ?? '';
        initialSurname = parts.slice(1).join(' ');
      }
      setEmails(initialEmails);
      setGivenName(initialGiven);
      setSurname(initialSurname);
      setBaseline(contactDraftSnapshot({ givenName: initialGiven, surname: initialSurname, emails: initialEmails }));
      return;
    }
    setLoading(true);
    try {
      const c = await getContact(contactId);
      setOriginal(c);
      let given = c.givenName ?? '';
      let sur = c.surname ?? '';
      if (!given && !sur && c.displayName) {
        const parts = c.displayName.trim().split(/\s+/);
        given = parts[0] ?? '';
        sur = parts.slice(1).join(' ');
      }
      const initialEmails: ContactEmail[] = c.emails.length ? c.emails : [{ type: 'work', address: '' }];
      const initialPhones: ContactPhone[] = c.phones.length ? c.phones : [{ type: 'mobile', number: '' }];
      const initialAddress = c.addresses[0] ? { ...emptyAddress(), ...c.addresses[0] } : null;
      const parsedBirthday = parseBirthday(c.birthday);
      setGivenName(given);
      setSurname(sur);
      setNickname(c.nickname ?? '');
      setCompany(c.company ?? '');
      setJobTitle(c.jobTitle ?? '');
      setDepartment(c.department ?? '');
      setEmails(initialEmails);
      setPhones(initialPhones);
      setAddress(initialAddress);
      setBirthday(parsedBirthday);
      setWebsite(c.website ?? '');
      setNotes(c.notes ?? '');
      setCategories(c.categories ?? []);
      setFavorite(!!c.favorite);
      setBaseline(
        contactDraftSnapshot({
          givenName: given,
          surname: sur,
          nickname: c.nickname,
          company: c.company,
          jobTitle: c.jobTitle,
          department: c.department,
          emails: initialEmails,
          phones: initialPhones,
          address: initialAddress,
          birthday: parsedBirthday ? birthdayKey(parsedBirthday) : '',
          website: c.website,
          notes: c.notes,
          categories: c.categories ?? [],
          favorite: !!c.favorite,
        })
      );
    } catch (e) {
      setLoadError(errorText(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const currentSnapshot = contactDraftSnapshot({
    givenName,
    surname,
    nickname,
    company,
    jobTitle,
    department,
    emails,
    phones,
    address,
    birthday: birthday ? birthdayKey(birthday) : '',
    website,
    notes,
    categories,
    newCategory,
    favorite,
    photo: pendingPhoto ? 'pending' : removePhoto && original?.hasPhoto ? 'remove' : null,
  });
  const hasUnsavedChanges = baseline !== null && !loading && !loadError && !saving && currentSnapshot !== baseline;
  dirtyRef.current = hasUnsavedChanges;

  // Errors are anchored to the snapshot that produced them: any edit clears them and reverting does not bring them back.
  // Async failures may land after further edits, so anchor to the latest rendered snapshot instead of the closure's.
  latestSnapshotRef.current = currentSnapshot;
  const recordSaveError = (message: string) => {
    saveErrorSnapshotRef.current = latestSnapshotRef.current;
    setSaveError(message);
  };
  const clearSaveError = () => {
    saveErrorSnapshotRef.current = null;
    setSaveError(null);
  };
  const bannerError = liveSaveError({
    error: saveError,
    errorSnapshot: saveErrorSnapshotRef.current,
    currentSnapshot,
    saving,
  });
  useEffect(() => {
    if (saveError && saveErrorSnapshotRef.current !== null && saveErrorSnapshotRef.current !== currentSnapshot) {
      saveErrorSnapshotRef.current = null;
      setSaveError(null);
    }
  }, [saveError, currentSnapshot]);

  const close = () => navigation?.goBack?.();

  const confirmDiscard = (onDiscard: () => void) => {
    if (prompting.current) return;
    prompting.current = true;
    Alert.alert(
      'Discard changes?',
      'Your changes to this contact will be lost.',
      [
        {
          text: 'Discard',
          style: 'destructive',
          onPress: () => {
            prompting.current = false;
            onDiscard();
          },
        },
        {
          text: 'Keep editing',
          style: 'cancel',
          onPress: () => {
            prompting.current = false;
          },
        },
      ],
      {
        cancelable: true,
        onDismiss: () => {
          prompting.current = false;
        },
      }
    );
  };

  const requestClose = () => {
    if (savingRef.current) return;
    close();
  };

  const finishLeave = (action?: any) => {
    pendingActionRef.current = action ?? null;
    allowLeaveRef.current = true;
    setAllowLeave(true);
  };

  // Android Back, the system back gesture and iOS modal swipe all remove this route.
  // Clean forms close immediately; changed or saving forms use the same prompt as header X.
  UNSTABLE_usePreventRemove(!allowLeave && (hasUnsavedChanges || saving), ({ data }) => {
    if (allowLeaveRef.current) {
      finishLeave(data?.action);
      return;
    }
    if (savingRef.current) return;
    if (!dirtyRef.current) {
      finishLeave(data?.action);
      return;
    }
    confirmDiscard(() => finishLeave(data?.action));
  });

  useEffect(() => {
    if (!allowLeave) return;
    const action = pendingActionRef.current;
    pendingActionRef.current = null;
    if (action && typeof navigation?.dispatch === 'function') navigation.dispatch(action);
    else close();
  }, [allowLeave, navigation]);

  const pickPhoto = async () => {
    try {
      const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!permission.granted) {
        recordSaveError('Allow photo access to add a contact photo.');
        return;
      }
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'] as ImagePicker.MediaType[],
        allowsEditing: true,
        aspect: [1, 1],
        quality: 0.5,
        base64: true,
      });
      if (result.canceled || !result.assets?.[0]?.base64) return;
      const asset = result.assets[0];
      const bytes = Math.floor((asset.base64!.length * 3) / 4);
      if (bytes > MAX_PHOTO_BYTES) {
        recordSaveError('That photo is larger than 512 KB. Choose a smaller one.');
        return;
      }
      const mime = asset.mimeType && /^image\/(png|jpeg|webp)$/.test(asset.mimeType) ? asset.mimeType : 'image/jpeg';
      setPendingPhoto(`data:${mime};base64,${asset.base64}`);
      setRemovePhoto(false);
      clearSaveError();
    } catch (e) {
      recordSaveError(errorText(e));
    }
  };

  const toggleCategory = (name: string) => {
    setCategories(categories.includes(name) ? categories.filter((c) => c !== name) : [...categories, name]);
  };

  const addCategory = () => {
    const name = newCategory.trim();
    if (!name) return;
    const known = allCategories.some((c) => c.name.toLowerCase() === name.toLowerCase());
    const pending = pendingCategoriesRef.current.some((c) => c.name.toLowerCase() === name.toLowerCase());
    if (!known && !pending) {
      const color = CATEGORY_COLORS[(allCategories.length + pendingCategoriesRef.current.length) % CATEGORY_COLORS.length]!;
      pendingCategoriesRef.current = [...pendingCategoriesRef.current, { name, color }];
      setAllCategories([...allCategories, { name, color, count: 0 }]);
    }
    if (!categories.includes(name)) setCategories([...categories, name]);
    setNewCategory('');
  };

  // New category names stay local until Save succeeds, so Discard never writes to the server.
  const flushPendingCategories = async (selected: string[]) => {
    const pending = pendingCategoriesRef.current;
    pendingCategoriesRef.current = [];
    const selectedNames = new Set(selected);
    for (const category of pending) {
      if (!selectedNames.has(category.name)) continue;
      try {
        await createCategory(category.name, category.color);
      } catch {
        // The category is still stored on the contact even if the shared list is unavailable.
      }
    }
  };

  const save = async () => {
    if (savingRef.current || allowLeaveRef.current) return;
    if (newCategory.trim()) {
      Alert.alert('Unfinished category', 'Add the new category or clear its name before saving.');
      return;
    }
    const cleanEmails = emails.map((e) => ({ ...e, address: e.address.trim() })).filter((e) => e.address);
    const cleanPhones = phones.map((p) => ({ ...p, number: p.number.trim() })).filter((p) => p.number);
    const bad = cleanEmails.find((e) => !EMAIL_RE.test(e.address));
    if (bad) {
      recordSaveError(`"${bad.address}" is not a valid email address.`);
      return;
    }
    const fullName = [givenName.trim(), surname.trim()].filter(Boolean).join(' ');
    if (!fullName && !company.trim() && cleanEmails.length === 0 && cleanPhones.length === 0) {
      recordSaveError('Add a name, email or phone number.');
      return;
    }
    const cleanAddress =
      address && [address.street, address.city, address.region, address.postalCode, address.country].some((v) => v?.trim())
        ? [
            {
              type: address.type,
              street: address.street?.trim() || undefined,
              city: address.city?.trim() || undefined,
              region: address.region?.trim() || undefined,
              postalCode: address.postalCode?.trim() || undefined,
              country: address.country?.trim() || undefined,
            },
          ]
        : [];
    const body: ContactInput = {
      givenName: textOrNull(givenName, isEdit),
      surname: textOrNull(surname, isEdit),
      nickname: textOrNull(nickname, isEdit),
      company: textOrNull(company, isEdit),
      jobTitle: textOrNull(jobTitle, isEdit),
      department: textOrNull(department, isEdit),
      emails: cleanEmails,
      phones: cleanPhones,
      addresses: cleanAddress,
      birthday: birthday ? birthdayKey(birthday) : isEdit ? null : undefined,
      website: textOrNull(website, isEdit),
      notes: textOrNull(notes, isEdit),
      categories,
      favorite,
    };
    if (fullName) body.displayName = fullName;
    else if (isEdit && original && !original.givenName && !original.surname) body.displayName = null;

    savingRef.current = true;
    setSaving(true);
    clearSaveError();
    try {
      const saved = contactId ? await updateContact(contactId, body) : await createContact(body);
      await flushPendingCategories(categories);
      try {
        if (pendingPhoto) await uploadContactPhoto(saved.id, pendingPhoto);
        else if (removePhoto && original?.hasPhoto) await deleteContactPhoto(saved.id);
      } catch (e) {
        savingRef.current = false;
        setSaving(false);
        Alert.alert('Photo not saved', `The contact was saved, but the photo could not be updated. ${errorText(e)}`, [
          {
            text: 'OK',
            onPress: () => {
              finishLeave();
            },
          },
        ]);
        return;
      }
      // The contact is saved: do not trigger the unsaved-changes prompt on close.
      finishLeave();
    } catch (e) {
      recordSaveError(errorText(e));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const header = (
    <HeaderBar
      onBack={requestClose}
      backIcon={<IconX size={24} color={colors.text} />}
      title={isEdit ? 'Edit contact' : 'New contact'}
      right={
        saving ? (
          <View style={{ paddingHorizontal: 14 }}>
            <ActivityIndicator color={colors.accent} />
          </View>
        ) : (
          <HeaderTextButton label="Save" onPress={() => void save()} disabled={loading || !!loadError} />
        )
      }
    />
  );

  if (loading || loadError) {
    return (
      <View style={styles.root}>
        {header}
        <StateView loading={loading} error={loadError} onRetry={() => void load()} />
      </View>
    );
  }

  const Image = rn.Image;
  const displayName = [givenName, surname].filter(Boolean).join(' ') || emails[0]?.address || 'New contact';
  const showExistingPhoto = !!original?.hasPhoto && !removePhoto && !pendingPhoto;

  const input = (
    value: string,
    onChange: (v: string) => void,
    placeholder: string,
    extra?: Record<string, unknown>
  ) => (
    <TextInput
      style={styles.input}
      value={value}
      onChangeText={onChange}
      placeholder={placeholder}
      placeholderTextColor={colors.muted}
      accessibilityLabel={placeholder}
      {...extra}
    />
  );

  const typeOptions =
    typeSheet?.kind === 'phone'
      ? (['mobile', 'work', 'home', 'other'] as PhoneType[])
      : (['work', 'home', 'other'] as EmailType[]);
  const currentType =
    typeSheet?.kind === 'email'
      ? emails[typeSheet.index]?.type
      : typeSheet?.kind === 'phone'
        ? phones[typeSheet.index]?.type
        : address?.type;

  const categoryNames = Array.from(new Set([...allCategories.map((c) => c.name), ...categories]));

  return (
    <View style={styles.root}>
      {header}
      {bannerError ? (
        <View style={styles.errorBanner} accessible accessibilityRole="alert" accessibilityLiveRegion="assertive">
          <Text style={styles.error}>{bannerError}</Text>
        </View>
      ) : null}
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
          <View style={styles.photoWrap}>
            {pendingPhoto ? (
              <Image source={{ uri: pendingPhoto }} style={{ width: 88, height: 88, borderRadius: 44 }} />
            ) : (
              <Avatar
                name={displayName}
                seed={emails[0]?.address || contactId || displayName}
                size={88}
                contactId={contactId}
                hasPhoto={showExistingPhoto}
                version={original?.updatedAt}
              />
            )}
            <View style={styles.photoBtns}>
              <TouchableOpacity style={styles.photoBtn} onPress={() => void pickPhoto()} accessibilityLabel="Choose photo">
                <IconCamera size={16} color={colors.accent} />
                <Text style={styles.photoBtnText}>{pendingPhoto || showExistingPhoto ? 'Change photo' : 'Add photo'}</Text>
              </TouchableOpacity>
              {pendingPhoto || showExistingPhoto ? (
                <TouchableOpacity
                  style={styles.photoBtn}
                  onPress={() => {
                    setPendingPhoto(null);
                    setRemovePhoto(true);
                  }}
                  accessibilityLabel="Remove photo"
                >
                  <IconTrash size={16} color={colors.danger} />
                  <Text style={[styles.photoBtnText, { color: colors.danger }]}>Remove</Text>
                </TouchableOpacity>
              ) : null}
            </View>
          </View>

          <View style={styles.section}>
            <View style={styles.row}>
              <View style={styles.rowIcon}>
                <IconUser size={20} color={colors.muted} />
              </View>
              {input(givenName, setGivenName, 'First name', { autoFocus: !isEdit && !params.email })}
            </View>
            <View style={styles.row}>
              <View style={styles.rowIcon} />
              {input(surname, setSurname, 'Last name')}
            </View>
            <View style={styles.row}>
              <View style={styles.rowIcon} />
              {input(nickname, setNickname, 'Nickname')}
            </View>
          </View>

          <View style={styles.section}>
            <View style={styles.row}>
              <View style={styles.rowIcon}>
                <IconBuilding size={20} color={colors.muted} />
              </View>
              {input(company, setCompany, 'Company')}
            </View>
            <View style={styles.row}>
              <View style={styles.rowIcon} />
              {input(jobTitle, setJobTitle, 'Job title')}
            </View>
            <View style={styles.row}>
              <View style={styles.rowIcon} />
              {input(department, setDepartment, 'Department')}
            </View>
          </View>

          <View style={styles.section}>
            {emails.map((e, i) => (
              <View key={`email-${i}`} style={styles.row}>
                <View style={styles.rowIcon}>{i === 0 ? <IconMail size={20} color={colors.muted} /> : null}</View>
                {input(e.address, (v) => setEmails(emails.map((x, j) => (j === i ? { ...x, address: v } : x))), 'Email', {
                  autoCapitalize: 'none',
                  keyboardType: 'email-address',
                  autoCorrect: false,
                })}
                <TouchableOpacity style={styles.typeBtn} onPress={() => setTypeSheet({ kind: 'email', index: i })} accessibilityLabel="Email type">
                  <Text style={styles.typeText}>{TYPE_LABEL[e.type]}</Text>
                  <IconDown size={14} color={colors.muted} />
                </TouchableOpacity>
                <TouchableOpacity
                  style={styles.removeBtn}
                  onPress={() => setEmails(emails.length > 1 ? emails.filter((_, j) => j !== i) : [{ type: 'work', address: '' }])}
                  accessibilityLabel="Remove email"
                >
                  <IconX size={16} color={colors.muted} />
                </TouchableOpacity>
              </View>
            ))}
            <TouchableOpacity style={styles.addRow} onPress={() => setEmails([...emails, { type: 'home', address: '' }])} accessibilityLabel="Add email">
              <IconPlus size={16} color={colors.accent} />
              <Text style={styles.addText}>Add email</Text>
            </TouchableOpacity>
          </View>

          <View style={styles.section}>
            {phones.map((p, i) => (
              <View key={`phone-${i}`} style={styles.row}>
                <View style={styles.rowIcon}>{i === 0 ? <IconPhone size={20} color={colors.muted} /> : null}</View>
                {input(p.number, (v) => setPhones(phones.map((x, j) => (j === i ? { ...x, number: v } : x))), 'Phone', {
                  keyboardType: 'phone-pad',
                })}
                <TouchableOpacity style={styles.typeBtn} onPress={() => setTypeSheet({ kind: 'phone', index: i })} accessibilityLabel="Phone type">
                  <Text style={styles.typeText}>{TYPE_LABEL[p.type]}</Text>
                  <IconDown size={14} color={colors.muted} />
                </TouchableOpacity>
                <TouchableOpacity
                  style={styles.removeBtn}
                  onPress={() => setPhones(phones.length > 1 ? phones.filter((_, j) => j !== i) : [{ type: 'mobile', number: '' }])}
                  accessibilityLabel="Remove phone"
                >
                  <IconX size={16} color={colors.muted} />
                </TouchableOpacity>
              </View>
            ))}
            <TouchableOpacity style={styles.addRow} onPress={() => setPhones([...phones, { type: 'work', number: '' }])} accessibilityLabel="Add phone">
              <IconPlus size={16} color={colors.accent} />
              <Text style={styles.addText}>Add phone</Text>
            </TouchableOpacity>
          </View>

          <View style={styles.section}>
            {address ? (
              <>
                <View style={styles.row}>
                  <View style={styles.rowIcon}>
                    <IconPin size={20} color={colors.muted} />
                  </View>
                  {input(address.street ?? '', (v) => setAddress({ ...address, street: v }), 'Street')}
                  <TouchableOpacity style={styles.typeBtn} onPress={() => setTypeSheet({ kind: 'address', index: 0 })} accessibilityLabel="Address type">
                    <Text style={styles.typeText}>{TYPE_LABEL[address.type]}</Text>
                    <IconDown size={14} color={colors.muted} />
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.removeBtn} onPress={() => setAddress(null)} accessibilityLabel="Remove address">
                    <IconX size={16} color={colors.muted} />
                  </TouchableOpacity>
                </View>
                <View style={styles.row}>
                  <View style={styles.rowIcon} />
                  {input(address.city ?? '', (v) => setAddress({ ...address, city: v }), 'City')}
                </View>
                <View style={styles.row}>
                  <View style={styles.rowIcon} />
                  {input(address.region ?? '', (v) => setAddress({ ...address, region: v }), 'State / region')}
                </View>
                <View style={styles.row}>
                  <View style={styles.rowIcon} />
                  {input(address.postalCode ?? '', (v) => setAddress({ ...address, postalCode: v }), 'Postal code')}
                </View>
                <View style={styles.row}>
                  <View style={styles.rowIcon} />
                  {input(address.country ?? '', (v) => setAddress({ ...address, country: v }), 'Country')}
                </View>
              </>
            ) : (
              <TouchableOpacity style={styles.addRow} onPress={() => setAddress(emptyAddress())} accessibilityLabel="Add address">
                <IconPlus size={16} color={colors.accent} />
                <Text style={styles.addText}>Add address</Text>
              </TouchableOpacity>
            )}
          </View>

          <View style={styles.section}>
            <View style={styles.row}>
              <View style={styles.rowIcon}>
                <IconCake size={20} color={colors.muted} />
              </View>
              <TouchableOpacity style={{ flex: 1 }} onPress={() => setShowBirthday(true)} accessibilityLabel="Birthday">
                <Text style={[styles.value, !birthday ? styles.placeholder : null]}>
                  {birthday ? `${MONTHS[birthday.getMonth()]} ${birthday.getDate()}, ${birthday.getFullYear()}` : 'Birthday'}
                </Text>
              </TouchableOpacity>
              {birthday ? (
                <TouchableOpacity style={styles.removeBtn} onPress={() => setBirthday(null)} accessibilityLabel="Clear birthday">
                  <IconX size={16} color={colors.muted} />
                </TouchableOpacity>
              ) : null}
            </View>
            <View style={styles.row}>
              <View style={styles.rowIcon}>
                <IconGlobe size={20} color={colors.muted} />
              </View>
              {input(website, setWebsite, 'Website', { autoCapitalize: 'none', keyboardType: 'url', autoCorrect: false })}
            </View>
          </View>

          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Categories</Text>
            <View style={styles.cats}>
              {categoryNames.map((name) => {
                const active = categories.includes(name);
                const color = allCategories.find((c) => c.name === name)?.color || colors.accent;
                return (
                  <TouchableOpacity
                    key={name}
                    style={[styles.cat, active ? styles.catActive : null]}
                    onPress={() => toggleCategory(name)}
                    accessibilityLabel={`${active ? 'Remove' : 'Add'} category ${name}`}
                  >
                    <View style={[styles.catDot, { backgroundColor: color }]} />
                    <Text style={styles.catText}>{name}</Text>
                    {active ? (
                      <View style={{ marginLeft: 4 }}>
                        <IconCheck size={12} color={colors.accent} />
                      </View>
                    ) : null}
                  </TouchableOpacity>
                );
              })}
            </View>
            <View style={styles.row}>
              <View style={styles.rowIcon}>
                <IconTag size={20} color={colors.muted} />
              </View>
              {input(newCategory, setNewCategory, 'New category', {
                onSubmitEditing: () => void addCategory(),
                returnKeyType: 'done',
              })}
              {newCategory.trim() ? (
                <TouchableOpacity style={styles.removeBtn} onPress={() => void addCategory()} accessibilityLabel="Add category">
                  <IconPlus size={18} color={colors.accent} />
                </TouchableOpacity>
              ) : null}
            </View>
          </View>

          <View style={styles.section}>
            <View style={[styles.row, { alignItems: 'flex-start' }]}>
              <View style={[styles.rowIcon, { paddingTop: 14 }]}>
                <IconNote size={20} color={colors.muted} />
              </View>
              <TextInput
                style={[styles.input, styles.multiline]}
                value={notes}
                onChangeText={setNotes}
                placeholder="Notes"
                placeholderTextColor={colors.muted}
                multiline
                accessibilityLabel="Notes"
              />
            </View>
          </View>

        </ScrollView>
      </KeyboardAvoidingView>

      <OptionSheet<string>
        visible={!!typeSheet}
        title="Label"
        selected={currentType}
        options={typeOptions.map((t) => ({ value: t, label: TYPE_LABEL[t]! }))}
        onSelect={(value) => {
          if (!typeSheet) return;
          if (typeSheet.kind === 'email') {
            setEmails(emails.map((x, j) => (j === typeSheet.index ? { ...x, type: value as EmailType } : x)));
          } else if (typeSheet.kind === 'phone') {
            setPhones(phones.map((x, j) => (j === typeSheet.index ? { ...x, type: value as PhoneType } : x)));
          } else if (address) {
            setAddress({ ...address, type: value as EmailType });
          }
        }}
        onClose={() => setTypeSheet(null)}
      />
      <PickerSheet
        visible={showBirthday}
        mode="date"
        title="Birthday"
        value={birthday ?? new Date(1990, 0, 1)}
        onChange={(next) => setBirthday(new Date(next.getFullYear(), next.getMonth(), next.getDate()))}
        onClose={() => setShowBirthday(false)}
      />
    </View>
  );
}

export default ContactEditorScreen;
