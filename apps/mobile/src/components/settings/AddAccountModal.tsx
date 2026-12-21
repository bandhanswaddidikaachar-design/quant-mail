import React, { useEffect, useState } from 'react';
import { Modal, Platform, ScrollView, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { CheckCircle, Eye, EyeOff, XCircle } from 'lucide-react-native';
import { makeStyles, useTheme } from '../../theme/ThemeProvider';
import { radii, spacing, typography } from '../../theme/spacing';
import { Account } from '../../types';
import {
  connectMailbox,
  errorText,
  MailboxConnectInput,
  MailboxServerConfig,
  MailboxTestResult,
  PROVIDER_PRESETS,
  testMailbox,
} from '../../lib/api-settings';
import { isValidEmail } from '../../lib/mail-utils';
import { storage } from '../../lib/storage';
import { InlineState, ObsidianSwitch, SettingsSection, SheetHeader } from './SettingsPrimitives';

export type AddAccountProvider = MailboxConnectInput['provider'];

const PROVIDERS: { key: AddAccountProvider; label: string; hint: string }[] = [
  {
    key: 'GMAIL',
    label: 'Gmail',
    hint: 'Turn on 2-Step Verification in your Google Account, then create an app password under Security > App passwords.',
  },
  {
    key: 'OUTLOOK',
    label: 'Outlook',
    hint: 'In your Microsoft account security settings, turn on two-step verification and create an app password.',
  },
  {
    key: 'IMAP',
    label: 'IMAP / SMTP',
    hint: 'Use the server details from your mail provider. Most providers use port 993 for IMAP and 465 or 587 for SMTP.',
  },
];

export interface AddAccountModalProps {
  visible: boolean;
  onClose: () => void;
  onConnected: (account: Account) => void;
  initialProvider?: AddAccountProvider;
}

interface ServerFields {
  host: string;
  port: string;
  secure: boolean;
}

const EMPTY_IMAP: ServerFields = { host: '', port: '993', secure: true };
const EMPTY_SMTP: ServerFields = { host: '', port: '465', secure: true };

function toServer(fields: ServerFields): MailboxServerConfig | null {
  const port = Number(fields.port);
  if (!fields.host.trim() || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host: fields.host.trim().toLowerCase(), port, secure: fields.secure };
}

/** Adds the account to the local list and makes it active. */
export async function rememberConnectedAccount(account: Account): Promise<void> {
  const existing = await storage.getAccounts();
  await storage.saveAccounts([account, ...existing.filter((a) => a.accountId !== account.accountId)]);
  await storage.setActiveAccountId(account.accountId);
}

export function AddAccountModal({
  visible,
  onClose,
  onConnected,
  initialProvider = 'GMAIL',
}: AddAccountModalProps): React.ReactNode {
  const insets = useSafeAreaInsets();
  const styles = useStyles();
  const { colors } = useTheme();
  const [provider, setProvider] = useState<AddAccountProvider>(initialProvider);
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [username, setUsername] = useState('');
  const [imap, setImap] = useState<ServerFields>(EMPTY_IMAP);
  const [smtp, setSmtp] = useState<ServerFields>(EMPTY_SMTP);
  const [testing, setTesting] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [testResult, setTestResult] = useState<MailboxTestResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (visible) {
      setProvider(initialProvider);
      setEmail('');
      setDisplayName('');
      setPassword('');
      setShowPassword(false);
      setUsername('');
      setImap(EMPTY_IMAP);
      setSmtp(EMPTY_SMTP);
      setTestResult(null);
      setError(null);
    }
  }, [visible, initialProvider]);

  const invalidateTest = () => {
    setTestResult(null);
    setError(null);
  };

  const buildInput = (): MailboxConnectInput | string => {
    const address = email.trim().toLowerCase();
    if (!isValidEmail(address)) return 'Enter a valid email address.';
    if (!password) return provider === 'IMAP' ? 'Enter the mailbox password.' : 'Enter the app password.';
    if (provider !== 'IMAP') {
      return { provider, email: address, displayName: displayName.trim() || undefined, password };
    }
    const imapServer = toServer(imap);
    const smtpServer = toServer(smtp);
    if (!imapServer) return 'Enter a valid IMAP server and port.';
    if (!smtpServer) return 'Enter a valid SMTP server and port.';
    return {
      provider,
      email: address,
      displayName: displayName.trim() || undefined,
      username: username.trim() || undefined,
      password,
      imap: imapServer,
      smtp: smtpServer,
    };
  };

  const runTest = async () => {
    const input = buildInput();
    if (typeof input === 'string') {
      setError(input);
      return;
    }
    setTesting(true);
    setError(null);
    setTestResult(null);
    try {
      const result = await testMailbox(input);
      if (!result?.imap || !result?.smtp) throw new Error('The server returned an incomplete test result.');
      setTestResult(result);
    } catch (err) {
      setError(errorText(err, 'Connection test failed.'));
    } finally {
      setTesting(false);
    }
  };

  const connect = async () => {
    const input = buildInput();
    if (typeof input === 'string') {
      setError(input);
      return;
    }
    setConnecting(true);
    setError(null);
    try {
      const account = await connectMailbox(input);
      if (!account?.accountId) throw new Error('The server did not return the connected account.');
      await rememberConnectedAccount(account);
      onConnected(account);
    } catch (err) {
      setError(errorText(err, 'Account could not be connected.'));
    } finally {
      setConnecting(false);
    }
  };

  const testPassed = !!testResult?.imap.ok && !!testResult?.smtp.ok;
  const busy = testing || connecting;
  const active = PROVIDERS.find((p) => p.key === provider) ?? PROVIDERS[0];
  const preset = provider === 'IMAP' ? null : PROVIDER_PRESETS[provider];

  const renderServer = (
    title: string,
    fields: ServerFields,
    onChange: (next: ServerFields) => void,
    placeholder: string
  ) => (
    <View style={styles.serverBlock}>
      <Text style={styles.fieldLabel}>{title}</Text>
      <View style={styles.serverRow}>
        <TextInput
          style={[styles.input, styles.hostInput]}
          value={fields.host}
          onChangeText={(host: string) => {
            onChange({ ...fields, host });
            invalidateTest();
          }}
          placeholder={placeholder}
          placeholderTextColor={colors.muted}
          autoCapitalize="none"
          autoCorrect={false}
          editable={!busy}
          accessibilityLabel={`${title} host`}
        />
        <TextInput
          style={[styles.input, styles.portInput]}
          value={fields.port}
          onChangeText={(port: string) => {
            onChange({ ...fields, port: port.replace(/[^0-9]/g, '') });
            invalidateTest();
          }}
          placeholder="Port"
          placeholderTextColor={colors.muted}
          keyboardType="number-pad"
          maxLength={5}
          editable={!busy}
          accessibilityLabel={`${title} port`}
        />
      </View>
      <View style={styles.switchRow}>
        <Text style={styles.switchLabel}>Use SSL/TLS</Text>
        <ObsidianSwitch
          value={fields.secure}
          onValueChange={(secure) => {
            onChange({ ...fields, secure });
            invalidateTest();
          }}
          disabled={busy}
          accessibilityLabel={`${title} SSL`}
        />
      </View>
    </View>
  );

  const renderCheck = (label: string, result?: { ok: boolean; error?: string }) => {
    if (!result) return null;
    return (
      <View style={styles.checkRow}>
        {result.ok ? (
          <CheckCircle size={16} color={colors.success} />
        ) : (
          <XCircle size={16} color={colors.danger} />
        )}
        <Text style={[styles.checkText, { color: result.ok ? colors.success : colors.danger }]}>
          {label}: {result.ok ? 'connected' : result.error || 'failed'}
        </Text>
      </View>
    );
  };

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <View style={[styles.container, { paddingTop: Platform.OS === 'android' ? insets.top : 0 }]}>
        <SheetHeader
          title="Add account"
          onClose={onClose}
          actionLabel="Connect"
          onAction={connect}
          actionDisabled={!testPassed || busy}
          actionBusy={connecting}
        />
        <ScrollView
          contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + spacing.xxl }]}
          keyboardShouldPersistTaps="handled"
        >
          <View style={styles.segment} accessibilityRole="radiogroup">
            {PROVIDERS.map((item) => {
              const selected = item.key === provider;
              return (
                <TouchableOpacity
                  key={item.key}
                  style={[styles.segmentItem, selected && styles.segmentItemActive]}
                  onPress={() => {
                    setProvider(item.key);
                    invalidateTest();
                  }}
                  disabled={busy}
                  accessibilityRole="radio"
                  accessibilityState={{ selected }}
                >
                  <Text style={[styles.segmentText, selected && styles.segmentTextActive]}>{item.label}</Text>
                </TouchableOpacity>
              );
            })}
          </View>
          <Text style={styles.hint}>{active.hint}</Text>

          <SettingsSection>
            <View style={styles.form}>
              <Text style={styles.fieldLabel}>Email address</Text>
              <TextInput
                style={styles.input}
                value={email}
                onChangeText={(text: string) => {
                  setEmail(text);
                  invalidateTest();
                }}
                placeholder={provider === 'GMAIL' ? 'you@gmail.com' : provider === 'OUTLOOK' ? 'you@outlook.com' : 'you@example.com'}
                placeholderTextColor={colors.muted}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="email-address"
                editable={!busy}
                accessibilityLabel="Email address"
              />
              <Text style={styles.fieldLabel}>Display name (optional)</Text>
              <TextInput
                style={styles.input}
                value={displayName}
                onChangeText={setDisplayName}
                placeholder="Name shown to recipients"
                placeholderTextColor={colors.muted}
                editable={!busy}
                accessibilityLabel="Display name"
              />
              {provider === 'IMAP' ? (
                <>
                  <Text style={styles.fieldLabel}>Username (if different from email)</Text>
                  <TextInput
                    style={styles.input}
                    value={username}
                    onChangeText={(text: string) => {
                      setUsername(text);
                      invalidateTest();
                    }}
                    placeholder="Login name"
                    placeholderTextColor={colors.muted}
                    autoCapitalize="none"
                    autoCorrect={false}
                    editable={!busy}
                    accessibilityLabel="Username"
                  />
                </>
              ) : null}
              <Text style={styles.fieldLabel}>{provider === 'IMAP' ? 'Password' : 'App password'}</Text>
              <View style={styles.passwordRow}>
                <TextInput
                  style={[styles.input, styles.passwordInput]}
                  value={password}
                  onChangeText={(text: string) => {
                    setPassword(text);
                    invalidateTest();
                  }}
                  placeholder={provider === 'IMAP' ? 'Mailbox password' : '16-character app password'}
                  placeholderTextColor={colors.muted}
                  secureTextEntry={!showPassword}
                  autoCapitalize="none"
                  autoCorrect={false}
                  editable={!busy}
                  accessibilityLabel={provider === 'IMAP' ? 'Password' : 'App password'}
                />
                <TouchableOpacity
                  style={styles.passwordToggle}
                  onPress={() => setShowPassword((prev) => !prev)}
                  accessibilityRole="button"
                  accessibilityLabel={showPassword ? 'Hide password' : 'Show password'}
                >
                  {showPassword ? (
                    <EyeOff size={18} color={colors.textSecondary} />
                  ) : (
                    <Eye size={18} color={colors.textSecondary} />
                  )}
                </TouchableOpacity>
              </View>
            </View>
          </SettingsSection>

          {provider === 'IMAP' ? (
            <SettingsSection title="Servers">
              <View style={styles.form}>
                {renderServer('Incoming (IMAP)', imap, setImap, 'imap.example.com')}
                {renderServer('Outgoing (SMTP)', smtp, setSmtp, 'smtp.example.com')}
              </View>
            </SettingsSection>
          ) : preset ? (
            <Text style={styles.hint}>
              Servers: {preset.imap.host}:{preset.imap.port} (IMAP) and {preset.smtp.host}:{preset.smtp.port} (SMTP)
            </Text>
          ) : null}

          <TouchableOpacity
            style={[styles.testButton, busy && styles.disabled]}
            onPress={runTest}
            disabled={busy}
            accessibilityRole="button"
            accessibilityState={{ busy: testing }}
          >
            <Text style={styles.testButtonText}>{testing ? 'Testing connection...' : 'Test connection'}</Text>
          </TouchableOpacity>

          {testResult ? (
            <View style={styles.results} accessibilityLiveRegion="polite">
              {renderCheck('Incoming mail', testResult.imap)}
              {renderCheck('Outgoing mail', testResult.smtp)}
              <Text style={styles.hint}>
                {testPassed ? 'Both servers answered. Tap Connect to add this account.' : 'Fix the failing server and test again.'}
              </Text>
            </View>
          ) : null}

          {error ? <InlineState error={error} /> : null}

          {testPassed ? (
            <TouchableOpacity
              style={[styles.connectButton, busy && styles.disabled]}
              onPress={connect}
              disabled={busy}
              accessibilityRole="button"
              accessibilityState={{ busy: connecting }}
            >
              <Text style={styles.connectText}>{connecting ? 'Connecting...' : 'Connect account'}</Text>
            </TouchableOpacity>
          ) : null}
        </ScrollView>
      </View>
    </Modal>
  );
}

const useStyles = makeStyles((c) => ({
  container: { flex: 1, backgroundColor: c.modalBackground },
  content: { padding: spacing.base, gap: spacing.md },
  segment: {
    flexDirection: 'row',
    backgroundColor: c.surface,
    borderRadius: radii.md,
    padding: spacing.xxs,
  },
  segmentItem: { flex: 1, minHeight: 36, borderRadius: radii.sm, alignItems: 'center', justifyContent: 'center' },
  segmentItemActive: { backgroundColor: c.background, borderWidth: 1, borderColor: c.border },
  segmentText: { fontSize: typography.fontSizes.sm, color: c.textSecondary, fontWeight: typography.fontWeights.medium },
  segmentTextActive: { color: c.text, fontWeight: typography.fontWeights.semibold },
  hint: { fontSize: typography.fontSizes.xs, color: c.muted, lineHeight: typography.lineHeights.xs },
  form: { padding: spacing.md, gap: spacing.xs },
  fieldLabel: {
    fontSize: typography.fontSizes.xs,
    color: c.textSecondary,
    fontWeight: typography.fontWeights.medium,
    marginTop: spacing.xs,
  },
  input: {
    minHeight: 42,
    borderWidth: 1,
    borderColor: c.border,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    fontSize: typography.fontSizes.base,
    color: c.text,
    backgroundColor: c.background,
  },
  passwordRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  passwordInput: { flex: 1 },
  passwordToggle: {
    width: 44,
    height: 42,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: c.border,
    backgroundColor: c.surface,
  },
  serverBlock: { gap: spacing.xs, marginBottom: spacing.sm },
  serverRow: { flexDirection: 'row', gap: spacing.sm },
  hostInput: { flex: 1 },
  portInput: { width: 84 },
  switchRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: spacing.xs },
  switchLabel: { fontSize: typography.fontSizes.sm, color: c.text },
  testButton: {
    minHeight: 44,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: c.border,
    backgroundColor: c.surface,
    alignItems: 'center',
    justifyContent: 'center',
  },
  testButtonText: { color: c.text, fontSize: typography.fontSizes.base, fontWeight: typography.fontWeights.semibold },
  results: { gap: spacing.xs },
  checkRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  checkText: { fontSize: typography.fontSizes.sm, flex: 1 },
  connectButton: {
    minHeight: 44,
    borderRadius: radii.md,
    backgroundColor: c.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  connectText: { color: c.textInverse, fontSize: typography.fontSizes.base, fontWeight: typography.fontWeights.semibold },
  disabled: { opacity: 0.5 },
}));
