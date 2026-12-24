import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Modal, Platform, ScrollView, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Check, Trash2 } from 'lucide-react-native';
import { makeStyles, useTheme } from '../../theme/ThemeProvider';
import { radii, spacing, typography } from '../../theme/spacing';
import { createLabel, deleteLabel, errorText, Label, listLabels, updateLabel } from '../../lib/api-settings';
import { InlineState, SettingsRow, SettingsSection, SheetHeader } from './SettingsPrimitives';

export const LABEL_COLORS = ['#1A8CD8', '#0A8F5F', '#E66E00', '#D92D20', '#6B4A8A', '#D0136B', '#8A8A85'];

export interface LabelsModalProps {
  visible: boolean;
  onClose: () => void;
}

interface Draft {
  id: string | null;
  name: string;
  color: string;
}

const EMPTY_DRAFT: Draft = { id: null, name: '', color: LABEL_COLORS[0] };

export function LabelsModal({ visible, onClose }: LabelsModalProps): React.ReactNode {
  const insets = useSafeAreaInsets();
  const styles = useStyles();
  const { colors } = useTheme();
  const [labels, setLabels] = useState<Label[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const scrollRef = useRef<any>(null);
  // Bumped only when the user opens the editor (New or a row tap), never while typing, so the list
  // scrolls to the editor at the top once per open and not on every keystroke.
  const [editorOpenCount, setEditorOpenCount] = useState(0);

  const openDraft = (next: Draft) => {
    setDraft(next);
    setEditorOpenCount((count) => count + 1);
  };

  useEffect(() => {
    if (editorOpenCount > 0) scrollRef.current?.scrollTo({ y: 0, animated: true });
  }, [editorOpenCount]);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const next = await listLabels();
      setLabels(next.sort((a, b) => a.name.localeCompare(b.name)));
    } catch (err) {
      setLoadError(errorText(err, 'Could not load labels.'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (visible) {
      setDraft(null);
      setActionError(null);
      load();
    }
  }, [visible, load]);

  const saveDraft = async () => {
    if (!draft) return;
    const name = draft.name.trim();
    if (!name) {
      setActionError('Give the label a name.');
      return;
    }
    const clash = labels.find((l) => l.name.toLowerCase() === name.toLowerCase() && l.id !== draft.id);
    if (clash) {
      setActionError(`A label named "${clash.name}" already exists.`);
      return;
    }
    setSaving(true);
    setActionError(null);
    try {
      if (draft.id) {
        const updated = await updateLabel(draft.id, { name, color: draft.color });
        setLabels((prev) =>
          prev.map((l) => (l.id === draft.id ? { ...l, ...(updated ?? {}), name, color: draft.color } : l))
        );
      } else {
        const created = await createLabel({ name, color: draft.color });
        if (!created?.id) throw new Error('The server did not return the new label.');
        setLabels((prev) => [...prev, created].sort((a, b) => a.name.localeCompare(b.name)));
      }
      setDraft(null);
    } catch (err) {
      setActionError(errorText(err, 'Label was not saved.'));
    } finally {
      setSaving(false);
    }
  };

  const confirmDelete = (label: Label) => {
    Alert.alert('Delete label?', `"${label.name}" will be removed from every thread. Mail is not deleted.`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: async () => {
          setBusyId(label.id);
          setActionError(null);
          try {
            await deleteLabel(label.id);
            setLabels((prev) => prev.filter((l) => l.id !== label.id));
            if (draft?.id === label.id) setDraft(null);
          } catch (err) {
            setActionError(errorText(err, 'Label was not deleted.'));
          } finally {
            setBusyId(null);
          }
        },
      },
    ]);
  };

  const renderEditor = () => {
    if (!draft) return null;
    return (
      <SettingsSection title={draft.id ? 'Edit label' : 'New label'}>
        <View style={styles.editor}>
          <TextInput
            style={styles.input}
            value={draft.name}
            onChangeText={(name: string) => {
              setDraft({ ...draft, name });
              if (actionError) setActionError(null);
            }}
            placeholder="Label name"
            placeholderTextColor={colors.muted}
            autoFocus
            maxLength={48}
            returnKeyType="done"
            onSubmitEditing={saveDraft}
            accessibilityLabel="Label name"
          />
          <View style={styles.swatchRow}>
            {LABEL_COLORS.map((color) => {
              const active = draft.color === color;
              return (
                <TouchableOpacity
                  key={color}
                  style={styles.swatchHit}
                  onPress={() => setDraft({ ...draft, color })}
                  accessibilityRole="radio"
                  accessibilityLabel={`Color ${color}`}
                  accessibilityState={{ selected: active }}
                >
                  <View style={[styles.swatch, { backgroundColor: color }, active && styles.swatchActive]}>
                    {active ? <Check size={14} color="#FFFFFF" /> : null}
                  </View>
                </TouchableOpacity>
              );
            })}
          </View>
          <View style={styles.editorActions}>
            <TouchableOpacity
              style={[styles.button, styles.secondaryButton]}
              onPress={() => setDraft(null)}
              disabled={saving}
              accessibilityRole="button"
            >
              <Text style={styles.secondaryText}>Cancel</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.button, styles.primaryButton, (saving || !draft.name.trim()) && styles.buttonDisabled]}
              onPress={saveDraft}
              disabled={saving || !draft.name.trim()}
              accessibilityRole="button"
              accessibilityState={{ busy: saving }}
            >
              <Text style={styles.primaryText}>{saving ? 'Saving...' : draft.id ? 'Save' : 'Create'}</Text>
            </TouchableOpacity>
          </View>
        </View>
      </SettingsSection>
    );
  };

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <View style={[styles.container, { paddingTop: Platform.OS === 'android' ? insets.top : 0 }]}>
        <SheetHeader
          title="Labels"
          onClose={onClose}
          actionLabel={draft ? undefined : 'New'}
          onAction={draft ? undefined : () => openDraft({ ...EMPTY_DRAFT })}
          actionDisabled={!!loadError}
        />
        <ScrollView
          ref={scrollRef}
          contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + spacing.xxl }]}
          keyboardShouldPersistTaps="handled"
        >
          {renderEditor()}
          {actionError ? <InlineState error={actionError} /> : null}
          {loading || loadError ? (
            <InlineState loading={loading} error={loadError} onRetry={load} />
          ) : labels.length === 0 ? (
            <InlineState empty="No labels yet. Tap New to create one." />
          ) : (
            <SettingsSection title="Your labels" footer="Tap a label to rename it or change its color.">
              {labels.map((label, index) => (
                <SettingsRow
                  key={label.id}
                  icon={<View style={[styles.dot, { backgroundColor: label.color || colors.muted }]} />}
                  label={label.name}
                  onPress={() => {
                    setActionError(null);
                    openDraft({ id: label.id, name: label.name, color: label.color || LABEL_COLORS[0] });
                  }}
                  disabled={busyId === label.id}
                  isLast={index === labels.length - 1}
                  rightElement={
                    <TouchableOpacity
                      onPress={() => confirmDelete(label)}
                      disabled={busyId === label.id}
                      style={styles.deleteButton}
                      accessibilityRole="button"
                      accessibilityLabel={`Delete ${label.name}`}
                    >
                      <Trash2 size={16} color={colors.danger} />
                    </TouchableOpacity>
                  }
                />
              ))}
            </SettingsSection>
          )}
        </ScrollView>
      </View>
    </Modal>
  );
}

const useStyles = makeStyles((c) => ({
  container: { flex: 1, backgroundColor: c.modalBackground },
  content: { padding: spacing.base },
  editor: { padding: spacing.md, gap: spacing.md },
  input: {
    minHeight: 44,
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    fontSize: typography.fontSizes.base,
    color: c.text,
    backgroundColor: c.background,
  },
  swatchRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
  swatchHit: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  swatch: { width: 28, height: 28, borderRadius: radii.full, alignItems: 'center', justifyContent: 'center' },
  swatchActive: { borderWidth: 2, borderColor: c.text },
  editorActions: { flexDirection: 'row', gap: spacing.sm },
  button: { flex: 1, minHeight: 44, borderRadius: radii.md, alignItems: 'center', justifyContent: 'center' },
  deleteButton: {
    minWidth: 44,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    marginVertical: -spacing.sm,
    marginRight: -spacing.md,
  },
  secondaryButton: { borderWidth: 1, borderColor: c.border, backgroundColor: c.background },
  secondaryText: { color: c.text, fontSize: typography.fontSizes.sm, fontWeight: typography.fontWeights.semibold },
  primaryButton: { backgroundColor: c.accent },
  primaryText: { color: c.textInverse, fontSize: typography.fontSizes.sm, fontWeight: typography.fontWeights.semibold },
  buttonDisabled: { opacity: 0.5 },
  dot: { width: 12, height: 12, borderRadius: radii.full },
}));
