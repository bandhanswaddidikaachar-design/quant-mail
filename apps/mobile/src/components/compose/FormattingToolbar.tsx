import React, { useEffect, useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import { Paperclip } from 'lucide-react-native';
import { makeStyles, useTheme, type ThemeColors } from '../../theme/ThemeProvider';
import { radii, spacing, typography } from '../../theme/spacing';
import { MIN_TOUCH_TARGET } from '../../lib/compose-layout';
import { ActiveFormats, InlineKind, ListKind } from './markdown';

export interface FormattingToolbarProps {
  formats: ActiveFormats;
  expanded: boolean;
  linkOpen: boolean;
  onToggleExpanded: () => void;
  onInline: (kind: InlineKind) => void;
  onList: (kind: ListKind) => void;
  onOpenLink: () => void;
  onCloseLink: () => void;
  onSubmitLink: (url: string) => boolean;
  /** The single Attach entry point of the composer. */
  onAttach: () => void;
  onDone: () => void;
  /** A picker or file read is in flight: shows a spinner and blocks a second tap. */
  attaching?: boolean;
  /** Files are already staged: tints the paperclip. */
  hasAttachments?: boolean;
  /** A send is in flight: disable content changes but allow keyboard dismissal. */
  disabled?: boolean;
  /** Extra actions appended to the scrolling row (schedule, availability, importance, signature). */
  extras?: React.ReactNode;
}

function tick(): void {
  // Haptics are best effort: simulators and some Android devices reject.
  Haptics.selectionAsync().catch(() => undefined);
}

function ListGlyph({ numbered, color }: { numbered: boolean; color: string }): React.ReactNode {
  const styles = useStyles();
  return (
    <View style={styles.glyph}>
      {[1, 2, 3].map((n) => (
        <View key={n} style={styles.glyphRow}>
          {numbered ? (
            <Text style={[styles.glyphNumber, { color }]}>{n}</Text>
          ) : (
            <View style={[styles.glyphDot, { backgroundColor: color }]} />
          )}
          <View style={[styles.glyphLine, { backgroundColor: color }]} />
        </View>
      ))}
    </View>
  );
}

interface ToolButtonProps {
  label: string;
  active?: boolean;
  busy?: boolean;
  disabled?: boolean;
  onPress: () => void;
  children: React.ReactNode;
  outlined?: boolean;
}

function ToolButton({ label, active, busy, disabled, onPress, children, outlined }: ToolButtonProps): React.ReactNode {
  const styles = useStyles();
  return (
    <TouchableOpacity
      style={[styles.tool, active && styles.toolActive, outlined && styles.toolOutlined, disabled && styles.toolDisabled]}
      onPress={() => {
        tick();
        onPress();
      }}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: !!active, disabled: !!disabled, busy: !!busy }}
    >
      {children}
    </TouchableOpacity>
  );
}

export function FormattingToolbar({
  formats,
  expanded,
  linkOpen,
  onToggleExpanded,
  onInline,
  onList,
  onOpenLink,
  onCloseLink,
  onSubmitLink,
  onAttach,
  onDone,
  attaching = false,
  hasAttachments = false,
  disabled = false,
  extras,
}: FormattingToolbarProps): React.ReactNode {
  const styles = useStyles();
  const { colors } = useTheme();
  const [url, setUrl] = useState('');
  const [urlError, setUrlError] = useState(false);

  useEffect(() => {
    if (!linkOpen) {
      setUrl('');
      setUrlError(false);
    }
  }, [linkOpen]);

  if (linkOpen) {
    return (
      <View style={styles.bar} accessibilityRole="toolbar" accessibilityLabel="Insert link">
        <TextInput
          editable={!disabled}
          value={url}
          onChangeText={(text: string) => {
            setUrl(text);
            setUrlError(false);
          }}
          placeholder="Paste or type a link"
          placeholderTextColor={colors.muted}
          style={[styles.linkInput, urlError && styles.linkInputError]}
          autoFocus
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          returnKeyType="done"
          onSubmitEditing={() => {
            if (!disabled && !onSubmitLink(url)) setUrlError(true);
          }}
          accessibilityLabel="Link address"
        />
        <TouchableOpacity
          style={styles.textButton}
          disabled={disabled}
          onPress={() => {
            if (!onSubmitLink(url)) setUrlError(true);
          }}
          accessibilityRole="button"
          accessibilityLabel="Add link"
        >
          <Text style={styles.textButtonAccent}>Add</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.textButton}
          onPress={onCloseLink}
          accessibilityRole="button"
          accessibilityLabel="Cancel link"
        >
          <Text style={styles.textButtonMuted}>Cancel</Text>
        </TouchableOpacity>
      </View>
    );
  }

  const attachBlocked = disabled || attaching;

  return (
    <View style={styles.bar} accessibilityRole="toolbar" accessibilityLabel="Compose actions">
      <ScrollView
        horizontal
        style={styles.scroller}
        contentContainerStyle={styles.row}
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        <ToolButton
          label={expanded ? 'Hide text formatting' : 'Show text formatting'}
          active={expanded}
          disabled={disabled}
          onPress={onToggleExpanded}
          outlined={!expanded}
        >
          {expanded ? <Text style={styles.chevrons}>{'\u00AB'}</Text> : <Text style={styles.aa}>Aa</Text>}
        </ToolButton>
        <ToolButton label="Attach" busy={attaching} disabled={attachBlocked} onPress={onAttach}>
          {attaching ? (
            <ActivityIndicator size="small" color={colors.textSecondary} />
          ) : (
            <Paperclip size={20} color={hasAttachments ? colors.accent : colors.textSecondary} />
          )}
        </ToolButton>
        {expanded ? (
          <>
            <View style={styles.divider} />
            <ToolButton label="Bold" active={formats.bold} disabled={disabled} onPress={() => onInline('bold')}>
              <Text style={[styles.glyphText, styles.bold, formats.bold && styles.glyphTextActive]}>B</Text>
            </ToolButton>
            <ToolButton label="Italic" active={formats.italic} disabled={disabled} onPress={() => onInline('italic')}>
              <Text style={[styles.glyphText, styles.italic, formats.italic && styles.glyphTextActive]}>I</Text>
            </ToolButton>
            <ToolButton label="Underline" active={formats.underline} disabled={disabled} onPress={() => onInline('underline')}>
              <Text style={[styles.glyphText, styles.underline, formats.underline && styles.glyphTextActive]}>U</Text>
            </ToolButton>
            <ToolButton label="Bulleted list" active={formats.bullet} disabled={disabled} onPress={() => onList('bullet')}>
              <ListGlyph numbered={false} color={formats.bullet ? colors.accent : colors.textSecondary} />
            </ToolButton>
            <ToolButton label="Numbered list" active={formats.numbered} disabled={disabled} onPress={() => onList('numbered')}>
              <ListGlyph numbered color={formats.numbered ? colors.accent : colors.textSecondary} />
            </ToolButton>
            <ToolButton label="Insert link" disabled={disabled} onPress={onOpenLink}>
              <Text style={[styles.glyphText, styles.underline]}>Link</Text>
            </ToolButton>
          </>
        ) : null}
        {extras ? (
          <>
            <View style={styles.divider} />
            {extras}
          </>
        ) : null}
      </ScrollView>
      <TouchableOpacity style={styles.textButton} onPress={onDone} accessibilityRole="button" accessibilityLabel="Hide keyboard">
        <Text style={styles.textButtonAccent}>Done</Text>
      </TouchableOpacity>
    </View>
  );
}

const useStyles = makeStyles((colors: ThemeColors) => StyleSheet.create({
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingLeft: spacing.sm,
    paddingRight: spacing.xs,
    paddingVertical: spacing.xs,
    backgroundColor: colors.surface,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    minHeight: MIN_TOUCH_TARGET + spacing.sm,
  },
  scroller: {
    flex: 1,
  },
  row: {
    alignItems: 'center',
    gap: spacing.xs,
    paddingRight: spacing.sm,
  },
  tool: {
    minWidth: MIN_TOUCH_TARGET,
    height: MIN_TOUCH_TARGET,
    paddingHorizontal: spacing.sm,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radii.md,
  },
  toolActive: {
    backgroundColor: colors.accentSubtle,
  },
  toolOutlined: {
    borderWidth: 1,
    borderColor: colors.accent,
  },
  toolDisabled: {
    opacity: 0.45,
  },
  aa: {
    color: colors.accent,
    fontSize: typography.fontSizes.base,
    fontWeight: typography.fontWeights.semibold,
  },
  chevrons: {
    color: colors.accent,
    fontSize: typography.fontSizes.lg,
    fontWeight: typography.fontWeights.bold,
  },
  glyphText: {
    color: colors.textSecondary,
    fontSize: typography.fontSizes.md,
  },
  glyphTextActive: {
    color: colors.accent,
  },
  bold: {
    fontWeight: typography.fontWeights.heavy,
  },
  italic: {
    fontStyle: 'italic',
    fontWeight: typography.fontWeights.semibold,
  },
  underline: {
    textDecorationLine: 'underline',
    fontWeight: typography.fontWeights.semibold,
  },
  divider: {
    width: 1,
    height: 20,
    backgroundColor: colors.border,
    marginHorizontal: spacing.xs,
  },
  glyph: {
    gap: 2,
    width: 18,
  },
  glyphRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    height: 6,
  },
  glyphDot: {
    width: 3,
    height: 3,
    borderRadius: 2,
  },
  glyphNumber: {
    fontSize: 6,
    width: 4,
    lineHeight: 7,
  },
  glyphLine: {
    flex: 1,
    height: 2,
    borderRadius: 1,
  },
  textButton: {
    minHeight: MIN_TOUCH_TARGET,
    minWidth: MIN_TOUCH_TARGET,
    paddingHorizontal: spacing.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  textButtonAccent: {
    color: colors.accent,
    fontSize: typography.fontSizes.base,
    fontWeight: typography.fontWeights.semibold,
  },
  textButtonMuted: {
    color: colors.muted,
    fontSize: typography.fontSizes.base,
  },
  linkInput: {
    flex: 1,
    minHeight: MIN_TOUCH_TARGET,
    color: colors.text,
    fontSize: typography.fontSizes.base,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.background,
  },
  linkInputError: {
    borderColor: colors.danger,
  },
}));
