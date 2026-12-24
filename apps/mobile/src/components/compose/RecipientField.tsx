import React, { useEffect, useRef, useState } from 'react';
import { Text, TextInput, TouchableOpacity, View } from 'react-native';
import { makeStyles, useTheme } from '../../theme/ThemeProvider';
import { radii, spacing, typography } from '../../theme/spacing';
import { isValidEmail } from '../../lib/mail-utils';
import { MIN_TOUCH_TARGET } from '../../lib/compose-layout';
import { endsWithCommittableSeparator, parseRecipients } from '../../lib/compose-header';

export interface RecipientSuggestion {
  email: string;
  name?: string;
}

type TextInputReturnKeyType = 'done' | 'go' | 'next' | 'search' | 'send' | 'none' | 'previous' | 'default' | 'emergency-call';

export interface RecipientFieldProps {
  label: string;
  values: string[];
  onChange: (values: string[]) => void;
  input: string;
  onInputChange: (text: string) => void;
  autoFocus?: boolean;
  disabled?: boolean;
  /** Optional contact lookup. Called (debounced) with the current input text. */
  suggest?: (query: string) => Promise<RecipientSuggestion[]>;
  /** Optional ref to the inner input so the composer can advance focus. */
  inputRef?: { current: any };
  /** Optional handler for the keyboard action key. Pending text is committed first. */
  onSubmitEditing?: () => void;
  /** Keyboard action key label. Defaults to "next". */
  returnKeyType?: TextInputReturnKeyType;
}

const SUGGEST_DEBOUNCE_MS = 200;

export function uniqueAddresses(values: string[]): string[] {
  const seen = new Set<string>();
  const next: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    const key = trimmed.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    next.push(trimmed);
  }
  return next;
}

/**
 * Recipients in typed or pasted text. Separators are commas, semicolons and whitespace;
 * `Name <addr>`, quoted names, `(comments)` and `mailto:` reduce to the bare address.
 */
export function splitAddresses(raw: string): string[] {
  return parseRecipients(raw);
}

export function RecipientField({
  label,
  values,
  onChange,
  input,
  onInputChange,
  autoFocus,
  disabled,
  suggest,
  inputRef,
  onSubmitEditing,
  returnKeyType = 'next',
}: RecipientFieldProps): React.ReactNode {
  const styles = useStyles();
  const { colors } = useTheme();
  const [suggestions, setSuggestions] = useState<RecipientSuggestion[]>([]);
  const requestSeq = useRef(0);
  const ownInputRef = useRef<any>(null);
  const fieldRef = inputRef ?? ownInputRef;
  // Suppress commit-on-blur while a suggestion tap is in flight.
  const pickingRef = useRef(false);

  useEffect(() => {
    const query = input.trim();
    if (!suggest || query.length < 1) {
      setSuggestions([]);
      return;
    }
    const seq = ++requestSeq.current;
    const timer = setTimeout(() => {
      suggest(query)
        .then((list) => {
          if (seq !== requestSeq.current) return;
          const taken = new Set(values.map((v) => v.toLowerCase()));
          setSuggestions(list.filter((s) => !taken.has(s.email.toLowerCase())).slice(0, 6));
        })
        .catch(() => {
          // Autocomplete is best-effort; manual entry still works.
          if (seq === requestSeq.current) setSuggestions([]);
        });
    }, SUGGEST_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      // Invalidate an already-started lookup even when clearing or committing the
      // field causes the next effect to return before issuing a new request.
      requestSeq.current += 1;
    };
  }, [input, suggest, values]);

  const commit = (raw: string): void => {
    const parts = splitAddresses(raw);
    if (parts.length > 0) onChange(uniqueAddresses([...values, ...parts]));
    onInputChange('');
    setSuggestions([]);
  };

  const pick = (s: RecipientSuggestion): void => {
    pickingRef.current = false;
    requestSeq.current += 1;
    onChange(uniqueAddresses([...values, s.email]));
    onInputChange('');
    setSuggestions([]);
    // Keep the keyboard up so the next recipient can be typed right away.
    fieldRef.current?.focus();
  };

  return (
    <View>
      <View style={styles.row}>
        <Text style={styles.label}>{label}</Text>
        <View style={styles.body}>
          {values.map((value) => {
            const valid = isValidEmail(value);
            return (
              <TouchableOpacity
                key={value}
                style={[styles.chip, !valid && styles.chipInvalid]}
                onPress={() => {
                  onChange(values.filter((candidate) => candidate !== value));
                  fieldRef.current?.focus();
                }}
                disabled={disabled}
                accessibilityRole="button"
                accessibilityLabel={`${valid ? 'Remove' : 'Remove invalid address'} ${value}`}
              >
                <Text style={[styles.chipText, !valid && styles.chipTextInvalid]} numberOfLines={1}>
                  {value}
                </Text>
              </TouchableOpacity>
            );
          })}
          <TextInput
            ref={fieldRef}
            value={input}
            onChangeText={(text: string) => {
              // Wait while a quoted name or <address> is still open, e.g. `"Doe, ` or `Jane <jane@`.
              if (endsWithCommittableSeparator(text)) {
                commit(text);
              } else {
                onInputChange(text);
              }
            }}
            onBlur={() => {
              if (pickingRef.current) return;
              if (input.trim().length > 0) commit(input);
            }}
            onSubmitEditing={() => {
              if (input.trim().length > 0) commit(input);
              onSubmitEditing?.();
            }}
            onKeyPress={(event: any) => {
              if (event?.nativeEvent?.key === 'Backspace' && input.length === 0 && values.length > 0) {
                onChange(values.slice(0, -1));
              }
            }}
            placeholder={values.length === 0 ? 'Add an email' : ''}
            placeholderTextColor={colors.muted}
            style={styles.input}
            keyboardType="email-address"
            autoCapitalize="none"
            autoCorrect={false}
            autoFocus={autoFocus}
            editable={!disabled}
            blurOnSubmit={false}
            returnKeyType={returnKeyType}
            accessibilityLabel={label}
            accessibilityHint="Separate multiple addresses with a comma"
          />
        </View>
      </View>
      {suggestions.length > 0 ? (
        <View style={styles.suggestList} accessibilityRole="menu">
          {suggestions.map((s) => (
            <TouchableOpacity
              key={s.email}
              style={styles.suggestRow}
              onPressIn={() => {
                pickingRef.current = true;
              }}
              onPress={() => pick(s)}
              accessibilityRole="menuitem"
              accessibilityLabel={`Add ${s.name ? `${s.name}, ` : ''}${s.email}`}
            >
              <View style={styles.avatar}>
                <Text style={styles.avatarText}>{(s.name || s.email).charAt(0).toUpperCase()}</Text>
              </View>
              <View style={styles.suggestTextCol}>
                {s.name ? (
                  <Text style={styles.suggestName} numberOfLines={1}>
                    {s.name}
                  </Text>
                ) : null}
                <Text style={styles.suggestEmail} numberOfLines={1}>
                  {s.email}
                </Text>
              </View>
            </TouchableOpacity>
          ))}
        </View>
      ) : null}
    </View>
  );
}

const useStyles = makeStyles((c) => ({
  row: {
    flexDirection: 'row' as const,
    alignItems: 'flex-start' as const,
    paddingVertical: spacing.xs,
    minHeight: 40,
  },
  label: {
    width: 40,
    color: c.muted,
    fontSize: typography.fontSizes.base,
    paddingTop: spacing.sm,
  },
  body: {
    flex: 1,
    flexDirection: 'row' as const,
    flexWrap: 'wrap' as const,
    alignItems: 'center' as const,
    gap: spacing.xs,
  },
  chip: {
    minHeight: MIN_TOUCH_TARGET,
    justifyContent: 'center' as const,
    paddingHorizontal: spacing.sm,
    borderRadius: radii.full,
    backgroundColor: c.surfaceElevated,
    borderWidth: 1,
    borderColor: c.surfaceElevated,
    maxWidth: 260,
  },
  chipInvalid: {
    borderColor: c.danger,
    backgroundColor: c.dangerSubtle,
  },
  chipText: {
    color: c.text,
    fontSize: typography.fontSizes.base,
  },
  chipTextInvalid: {
    color: c.danger,
  },
  input: {
    flexGrow: 1,
    minWidth: 120,
    color: c.text,
    fontSize: typography.fontSizes.base,
    paddingVertical: spacing.sm,
  },
  suggestList: {
    marginLeft: 40,
    marginBottom: spacing.xs,
    borderRadius: radii.md,
    backgroundColor: c.surfaceElevated,
    overflow: 'hidden' as const,
  },
  suggestRow: {
    flexDirection: 'row' as const,
    alignItems: 'center' as const,
    minHeight: MIN_TOUCH_TARGET,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
    gap: spacing.sm,
  },
  avatar: {
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: c.surface,
    alignItems: 'center' as const,
    justifyContent: 'center' as const,
  },
  avatarText: {
    color: c.text,
    fontSize: typography.fontSizes.sm,
    fontWeight: '600' as const,
  },
  suggestTextCol: {
    flex: 1,
  },
  suggestName: {
    color: c.text,
    fontSize: typography.fontSizes.base,
  },
  suggestEmail: {
    color: c.muted,
    fontSize: typography.fontSizes.sm,
  },
}));
