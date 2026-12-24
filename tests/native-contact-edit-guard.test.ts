import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { contactDraftSnapshot, favoriteActionState } from '../apps/mobile/src/lib/contact-presentation.js';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const editorSource = read('../apps/mobile/src/screens/ContactEditorScreen.tsx');
const detailSource = read('../apps/mobile/src/screens/ContactDetailScreen.tsx');
const peopleSource = read('../apps/mobile/src/screens/PeopleScreen.tsx');

type ContactDraft = Parameters<typeof contactDraftSnapshot>[0];
const baseDraft: ContactDraft = {
  givenName: 'Ada',
  surname: 'Lovelace',
  nickname: '',
  company: 'Analytical Engines',
  jobTitle: '',
  department: '',
  emails: [{ type: 'work', address: 'ada@example.com' }],
  phones: [{ type: 'mobile', number: '555-0100' }],
  address: { type: 'home', street: '1 St', city: 'London', region: '', postalCode: '', country: '' },
  birthday: '1815-12-10',
  website: '',
  notes: '',
  categories: ['Work', 'VIP'],
  favorite: false,
  photo: null,
};

describe('contactDraftSnapshot: changed-only dirty detection', () => {
  it('treats whitespace, blank rows and categories order as unchanged', () => {
    const original = contactDraftSnapshot(baseDraft);
    expect(contactDraftSnapshot({ ...baseDraft, givenName: '  Ada  ', notes: '   ' })).toBe(original);
    expect(
      contactDraftSnapshot({
        ...baseDraft,
        emails: [{ type: 'work', address: ' ada@example.com ' }, { type: 'home', address: '   ' }],
        phones: [{ type: 'mobile', number: ' 555-0100' }, { type: 'work', number: '' }],
      })
    ).toBe(original);
    expect(contactDraftSnapshot({ ...baseDraft, categories: ['VIP', 'Work', ' '] })).toBe(original);
    expect(
      contactDraftSnapshot({
        ...baseDraft,
        address: { type: 'home', street: '1 St', city: 'London', region: '', postalCode: '', country: '' },
      })
    ).toBe(original);
  });

  it('treats an all-blank address as no address, but adding/removing a real address as a change', () => {
    const original = contactDraftSnapshot(baseDraft);
    expect(contactDraftSnapshot({ ...baseDraft, address: { type: 'home', street: ' ', city: '' } })).not.toBe(original);
    expect(contactDraftSnapshot({ ...baseDraft, address: null })).not.toBe(original);
    const withoutAddress = contactDraftSnapshot({ ...baseDraft, address: null });
    expect(contactDraftSnapshot({ ...baseDraft, address: { type: 'home', street: ' ', city: '' } })).toBe(withoutAddress);
  });

  it('detects a real change in every editable field and photo decision', () => {
    const original = contactDraftSnapshot(baseDraft);
    const changes: ContactDraft[] = [
      { givenName: 'Augusta' },
      { nickname: 'Countess' },
      { surname: 'King' },
      { company: 'Other Co' },
      { jobTitle: 'Mathematician' },
      { department: 'Research' },
      { emails: [{ type: 'home', address: 'ada@example.com' }] },
      { emails: [{ type: 'work', address: 'ada@example.com' }, { type: 'home', address: 'a2@example.com' }] },
      { phones: [{ type: 'mobile', number: '555-0199' }] },
      { phones: [{ type: 'work', number: '555-0100' }] },
      { address: { type: 'work', street: '1 St', city: 'London', region: '', postalCode: '', country: '' } },
      { address: { type: 'home', street: '2 St', city: 'London', region: '', postalCode: '', country: '' } },
      { birthday: '1815-12-11' },
      { website: 'example.com' },
      { notes: 'Remembered' },
      { categories: ['Work'] },
      { newCategory: 'Unread proposals' },
      { favorite: true },
      { photo: 'pending' },
      { photo: 'remove' },
    ];
    for (const change of changes) {
      expect(contactDraftSnapshot({ ...baseDraft, ...change }), JSON.stringify(change)).not.toBe(original);
    }
  });

  it('treats the create-form defaults and prefilled params as a clean baseline', () => {
    const blankCreate = contactDraftSnapshot({
      givenName: '',
      surname: '',
      emails: [{ type: 'work', address: '' }],
      phones: [{ type: 'mobile', number: '' }],
    });
    expect(
      contactDraftSnapshot({
        givenName: '',
        surname: '',
        emails: [{ type: 'work', address: '   ' }],
        phones: [{ type: 'mobile', number: '' }],
        categories: [],
        favorite: false,
      })
    ).toBe(blankCreate);
    const prefilled = contactDraftSnapshot({ givenName: 'Grace', emails: [{ type: 'work', address: 'grace@example.com' }] });
    expect(contactDraftSnapshot({ givenName: 'Grace', emails: [{ type: 'work', address: 'grace@example.com' }] })).toBe(prefilled);
    expect(contactDraftSnapshot({ givenName: 'Grace', emails: [{ type: 'work', address: '' }] })).not.toBe(prefilled);
  });
});

describe('favoriteActionState: favorite state label', () => {
  it('gives distinct visible and accessible labels for each favorite state', () => {
    const off = favoriteActionState(false);
    const on = favoriteActionState(true);
    expect(off).toEqual({ text: 'Favorite', accessibilityLabel: 'Add to favorites' });
    expect(on).toEqual({ text: 'Favorited', accessibilityLabel: 'Remove from favorites' });
    expect(off.text).not.toBe(on.text);
    expect(off.accessibilityLabel).not.toBe(on.accessibilityLabel);
  });

  it('imports the shared helper and wires both header star and hero action to it', () => {
    expect(detailSource).toMatch(/import \{[\s\S]*\bfavoriteActionState\b[\s\S]*\} from '\.\.\/lib\/contact-presentation';/);
    expect(detailSource).toContain('const favorite = favoriteActionState(!!contact?.favorite);');
    expect(detailSource).toContain('accessibilityLabel={favorite.accessibilityLabel}');
    expect(detailSource).toContain('<Text style={styles.actionLabel}>{favorite.text}</Text>');
    expect(detailSource).toContain('accessibilityState={{ selected: !!contact.favorite, disabled: favoriteBusy, busy: favoriteBusy }}');
    expect(detailSource).not.toContain('export function favoriteActionState');
  });
});

describe('ContactEditorScreen: changed-only dismissal guard including Android Back', () => {
  const guardStart = editorSource.indexOf('// Android Back, the system back gesture and iOS modal swipe');
  const guardEnd = editorSource.indexOf('useEffect(() => {\n    if (!allowLeave) return;', guardStart);
  const guard = editorSource.slice(guardStart, guardEnd);
  const allowEffectStart = guardEnd;
  const allowEffectEnd = editorSource.indexOf('const pickPhoto = async () => {', allowEffectStart);
  const allowEffect = editorSource.slice(allowEffectStart, allowEffectEnd);
  const saveStart = editorSource.indexOf('const save = async () => {');
  const saveBody = editorSource.slice(saveStart, editorSource.indexOf('const header = (', saveStart));

  it('imports the installed v6 UNSTABLE_usePreventRemove hook', () => {
    expect(editorSource).toContain("import { UNSTABLE_usePreventRemove } from '@react-navigation/native';");
    expect(editorSource).not.toContain("addListener('beforeRemove'");
  });

  it('blocks removal only while changed or saving and routes clean/confirmed leaves through the captured action', () => {
    expect(guardStart).toBeGreaterThan(0);
    expect(guardEnd).toBeGreaterThan(guardStart);
    expect(guard).toContain('UNSTABLE_usePreventRemove(!allowLeave && (hasUnsavedChanges || saving), ({ data }) => {');
    const callback = guard.slice(guard.indexOf('({ data }) => {'));
    expect(callback).toContain('if (savingRef.current) return;');
    expect(callback).toContain('if (!dirtyRef.current) {\n      finishLeave(data?.action);\n      return;\n    }');
    expect(callback).toContain('confirmDiscard(() => finishLeave(data?.action));');
    expect(guard).toContain('if (allowLeaveRef.current) {\n      finishLeave(data?.action);\n      return;\n    }');
  });

  it('dispatches the captured navigation action once leave is approved', () => {
    expect(allowEffect).toContain('if (!allowLeave) return;');
    expect(allowEffect).toContain('const action = pendingActionRef.current;');
    expect(allowEffect).toContain('pendingActionRef.current = null;');
    expect(allowEffect).toContain('if (action && typeof navigation?.dispatch === \'function\') navigation.dispatch(action);');
    expect(allowEffect).toContain('else close();');
    expect(editorSource).toContain('const finishLeave = (action?: any) => {\n    pendingActionRef.current = action ?? null;\n    allowLeaveRef.current = true;\n    setAllowLeave(true);\n  };');
  });

  it('blocks header close while saving and lets a successful save close without a prompt', () => {
    expect(editorSource).toContain('const requestClose = () => {\n    if (savingRef.current) return;\n    close();\n  };');
    expect(saveBody).toContain('savingRef.current = true;');
    const savedIndex = saveBody.indexOf('finishLeave();');
    expect(savedIndex).toBeGreaterThan(0);
    expect(saveBody).not.toContain('allowLeave.current');
    expect(saveBody).toContain('savingRef.current = false;');
    expect(saveBody).toContain("text: 'OK',\n            onPress: () => {\n              finishLeave();\n            },");
  });

  it('uses the same confirm copy and routes header X through the guarded close', () => {
    expect(editorSource).toContain("'Discard changes?'");
    expect(editorSource).toContain("'Your changes to this contact will be lost.'");
    expect(editorSource).toContain("text: 'Discard'");
    expect(editorSource).toContain("text: 'Keep editing'");
    expect(editorSource).toContain('cancelable: true');
    expect(editorSource).toContain('onBack={requestClose}');
    expect(editorSource).not.toContain('confirmClose');
  });

  it('imports the shared snapshot helper and resets/loads the baseline after load', () => {
    expect(editorSource).toContain("import { contactDraftSnapshot } from '../lib/contact-presentation';");
    expect(editorSource).not.toContain('export function contactDraftSnapshot');
    expect(editorSource).toContain('dirtyRef.current = hasUnsavedChanges;');
    expect(editorSource).toContain('baseline !== null && !loading && !loadError && !saving && currentSnapshot !== baseline;');
    expect(editorSource).toContain('setBaseline(contactDraftSnapshot(');
    expect(editorSource).toContain("photo: pendingPhoto ? 'pending' : removePhoto && original?.hasPhoto ? 'remove' : null,");
    expect(editorSource).toContain('setBaseline(null);\n    allowLeaveRef.current = false;\n    setAllowLeave(false);');
  });

  it('keeps new categories local until Save, so Discard performs no server write', () => {
    const addStart = editorSource.indexOf('const addCategory = () => {');
    const addEnd = editorSource.indexOf('// New category names stay local until Save succeeds', addStart);
    const addBody = editorSource.slice(addStart, addEnd);
    expect(addStart).toBeGreaterThan(0);
    expect(addBody).not.toContain('createCategory(');
    expect(addBody).toContain('pendingCategoriesRef.current = [...pendingCategoriesRef.current,');
    expect(editorSource).toContain('await flushPendingCategories(categories);');
    const saveStart = editorSource.indexOf('const save = async () => {');
    const saveBody = editorSource.slice(saveStart, editorSource.indexOf('const header = (', saveStart));
    const savedLine = saveBody.indexOf('await updateContact(contactId, body)');
    expect(savedLine).toBeGreaterThan(0);
    expect(saveBody.indexOf('await flushPendingCategories(categories);', savedLine)).toBeGreaterThan(savedLine);
  });

  it('keeps PeopleScreen routing to ContactEditor unchanged', () => {
    expect(peopleSource.split("navigate('ContactEditor')").length - 1).toBe(1);
  });
});
