'use client';

import { useState, type FormEvent } from 'react';
import { Loader2 } from 'lucide-react';
import { replaceImapCredentials, type MailAccount } from '@/lib/api';
import { accountErrorMessage } from '@/lib/account-errors';
import { probeMailbox } from '@/lib/api-settings';

export interface ReplaceImapFormProps {
  account: Pick<MailAccount, 'accountId' | 'email' | 'displayName'>;
  /** Called after the server accepted the new credentials (same accountId). */
  onReplaced: (account: MailAccount) => void;
  onCancel: () => void;
}

/** Hostnames and ports are checked here so a typo never reaches the server as a half-saved account. */
export function validateReplaceImap(values: {
  imapHost: string;
  imapPort: string;
  smtpHost: string;
  smtpPort: string;
  username: string;
  password: string;
}): string | null {
  const host = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/i;
  const port = (value: string) => {
    const n = Number(value);
    return Number.isInteger(n) && n > 0 && n < 65536;
  };
  if (!host.test(values.imapHost.trim()) || !port(values.imapPort)) return 'Check the IMAP server and port.';
  if (!host.test(values.smtpHost.trim()) || !port(values.smtpPort)) return 'Check the SMTP server and port.';
  if (!values.username.trim()) return 'Enter the username.';
  if (!values.password) return 'Enter the app password.';
  return null;
}

/**
 * Replaces the credentials of an existing IMAP mailbox in place. The accountId, address, aliases
 * and threads stay as they are. Used when the server reports NEEDS_REAUTH or the password changed.
 */
export default function ReplaceImapForm({ account, onReplaced, onCancel }: ReplaceImapFormProps) {
  const [imapHost, setImapHost] = useState('');
  const [imapPort, setImapPort] = useState('993');
  const [smtpHost, setSmtpHost] = useState('');
  const [smtpPort, setSmtpPort] = useState('587');
  const [username, setUsername] = useState(account.email);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const problem = validateReplaceImap({ imapHost, imapPort, smtpHost, smtpPort, username, password });
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    const credentials = {
      imapHost: imapHost.trim(),
      imapPort: Number(imapPort),
      smtpHost: smtpHost.trim(),
      smtpPort: Number(smtpPort),
      username: username.trim(),
      password,
    };
    try {
      // Probe first: a wrong password must not replace working credentials.
      const probe = await probeMailbox({ provider: 'CUSTOM_IMAP', email: account.email, credentials });
      if (!probe.ok) {
        setError(probe.error ?? 'Could not sign in with these details.');
        return;
      }
      const updated = await replaceImapCredentials({
        accountId: account.accountId,
        email: account.email,
        displayName: account.displayName,
        credentials,
      });
      setPassword('');
      onReplaced(updated);
    } catch (cause) {
      setError(accountErrorMessage(cause, 'Could not save the new credentials.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="qs-reconnect-form"
      aria-label={`Update credentials for ${account.email}`}
      onSubmit={(event) => void submit(event)}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        margin: '8px 0 12px',
        padding: 14,
        borderRadius: 10,
        border: '1px solid var(--border)',
        background: 'var(--surface-2, var(--card))',
      }}
    >
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 96px', gap: 10 }}>
        <label className="qs-field">
          <span>IMAP server</span>
          <input className="qs-input" value={imapHost} onChange={(e) => setImapHost(e.target.value)} placeholder="imap.example.com" autoComplete="off" />
        </label>
        <label className="qs-field">
          <span>IMAP port</span>
          <input className="qs-input" inputMode="numeric" value={imapPort} onChange={(e) => setImapPort(e.target.value)} />
        </label>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 96px', gap: 10 }}>
        <label className="qs-field">
          <span>SMTP server</span>
          <input className="qs-input" value={smtpHost} onChange={(e) => setSmtpHost(e.target.value)} placeholder="smtp.example.com" autoComplete="off" />
        </label>
        <label className="qs-field">
          <span>SMTP port</span>
          <input className="qs-input" inputMode="numeric" value={smtpPort} onChange={(e) => setSmtpPort(e.target.value)} />
        </label>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
        <label className="qs-field">
          <span>Username</span>
          <input className="qs-input" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" />
        </label>
        <label className="qs-field">
          <span>App password</span>
          <input
            className="qs-input"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="new-password"
            aria-invalid={Boolean(error) && !password}
          />
        </label>
      </div>
      {error ? (
        <div className="qs-field-error" role="alert">
          {error}
        </div>
      ) : null}
      <div style={{ display: 'flex', gap: 8 }}>
        <button type="submit" className="qs-btn sm primary" disabled={busy}>
          {busy ? <Loader2 className="qs-spin" aria-hidden /> : null}
          Save and reconnect
        </button>
        <button type="button" className="qs-btn sm" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
      </div>
    </form>
  );
}
