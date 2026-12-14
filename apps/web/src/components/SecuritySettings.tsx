'use client';

import { useCallback, useEffect, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import {
  addPasskey,
  deletePasskey,
  listPasskeys,
  listSessions,
  renamePasskey,
  revokeOtherSessions,
  revokeSession,
  signOutEverywhere,
  type Passkey,
  type Session as AccountSession,
} from '@/lib/api-security';
import { errorMessage } from '@/lib/api-settings';
import { isPasskeyCancelled, isPasskeySupported } from '@/lib/webauthn';
import ConfirmDialog from './ConfirmDialog';
import { LoadError, Loading } from './settings/parts';

interface PendingConfirm {
  title: string;
  message: string;
  confirmLabel: string;
  run: () => Promise<void>;
}

function shortDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Unknown';
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function lastActive(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Unknown';
  const elapsed = Math.max(0, Date.now() - date.getTime());
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  return shortDate(value);
}

export default function SecuritySettings() {
  const [sessions, setSessions] = useState<AccountSession[] | null>(null);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [sessionActionError, setSessionActionError] = useState<string | null>(null);
  const [passkeys, setPasskeys] = useState<Passkey[] | null>(null);
  const [passkeysError, setPasskeysError] = useState<string | null>(null);
  const [passkeyActionError, setPasskeyActionError] = useState<string | null>(null);
  const [passkeySupport, setPasskeySupport] = useState<boolean | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingConfirm | null>(null);

  const loadSessions = useCallback(async () => {
    setSessionsError(null);
    try {
      setSessions(await listSessions());
    } catch (err) {
      setSessionsError(errorMessage(err, 'Couldn’t load your sessions.'));
    }
  }, []);

  const loadPasskeys = useCallback(async () => {
    setPasskeysError(null);
    try {
      setPasskeys(await listPasskeys());
    } catch (err) {
      setPasskeysError(errorMessage(err, 'Couldn’t load your passkeys.'));
    }
  }, []);

  useEffect(() => {
    setPasskeySupport(isPasskeySupported());
    void loadSessions();
    void loadPasskeys();
  }, [loadPasskeys, loadSessions]);

  const removeSession = (session: AccountSession) =>
    setPending({
      title: 'Sign out of this device?',
      message: `${session.deviceLabel} will be signed out of QuantMail.`,
      confirmLabel: 'Sign out',
      run: () => performRemoveSession(session),
    });

  const performRemoveSession = async (session: AccountSession) => {
    setBusy(`session:${session.id}`);
    setStatus(null);
    setSessionActionError(null);
    try {
      await revokeSession(session.id);
      setSessions((current) => (current ? current.filter((item) => item.id !== session.id) : current));
      setStatus(`${session.deviceLabel} was signed out.`);
    } catch (err) {
      setSessionActionError(errorMessage(err, 'Couldn’t sign out that device.'));
    } finally {
      setBusy(null);
    }
  };

  const removeOtherSessions = () =>
    setPending({
      title: 'Sign out of all other devices?',
      message: 'You will stay signed in on this device. All other sessions will be signed out.',
      confirmLabel: 'Sign out others',
      run: performRemoveOtherSessions,
    });

  const performRemoveOtherSessions = async () => {
    setBusy('sessions:others');
    setStatus(null);
    setSessionActionError(null);
    try {
      const count = await revokeOtherSessions();
      setSessions((current) => (current ? current.filter((session) => session.current) : current));
      setStatus(
        count > 0
          ? `Signed out of ${count} other device${count === 1 ? '' : 's'}.`
          : 'No other devices were signed in.',
      );
    } catch (err) {
      setSessionActionError(errorMessage(err, 'Couldn’t sign out other devices.'));
    } finally {
      setBusy(null);
    }
  };

  const removeEverySession = () =>
    setPending({
      title: 'Sign out everywhere?',
      message: 'You will be signed out of QuantMail on every device, including this one.',
      confirmLabel: 'Sign out everywhere',
      run: performRemoveEverySession,
    });

  const performRemoveEverySession = async () => {
    setBusy('sessions:all');
    setStatus(null);
    setSessionActionError(null);
    try {
      await signOutEverywhere();
      setStatus('Signed out everywhere.');
    } catch (err) {
      setSessionActionError(errorMessage(err, 'Couldn’t sign out everywhere.'));
    } finally {
      setBusy(null);
    }
  };

  const saveRename = async (id: string) => {
    const name = renameValue.trim();
    if (name.length < 1 || name.length > 64) {
      setPasskeyActionError('Use 1 to 64 characters.');
      return;
    }
    setBusy(`passkey:rename:${id}`);
    setStatus(null);
    setPasskeyActionError(null);
    try {
      const updated = await renamePasskey(id, name);
      setPasskeys((current) => (current ? current.map((key) => (key.id === id ? updated : key)) : current));
      setRenamingId(null);
      setRenameValue('');
      setStatus('Passkey renamed.');
    } catch (err) {
      setPasskeyActionError(errorMessage(err, 'Couldn’t rename the passkey.'));
    } finally {
      setBusy(null);
    }
  };

  const removePasskey = (passkey: Passkey) =>
    setPending({
      title: 'Remove this passkey?',
      message: `You will no longer be able to sign in with ${passkey.name}.`,
      confirmLabel: 'Remove',
      run: () => performRemovePasskey(passkey),
    });

  const performRemovePasskey = async (passkey: Passkey) => {
    setBusy(`passkey:remove:${passkey.id}`);
    setStatus(null);
    setPasskeyActionError(null);
    try {
      await deletePasskey(passkey.id);
      setPasskeys((current) => (current ? current.filter((key) => key.id !== passkey.id) : current));
      setStatus('Passkey removed.');
    } catch (err) {
      setPasskeyActionError(errorMessage(err, 'Couldn’t remove the passkey.'));
    } finally {
      setBusy(null);
    }
  };

  const createPasskey = async () => {
    setBusy('passkey:add');
    setStatus(null);
    setPasskeyActionError(null);
    try {
      const created = await addPasskey();
      setPasskeys((current) => [...(current ?? []), created]);
      setStatus('Passkey added.');
    } catch (err) {
      if (!isPasskeyCancelled(err)) setPasskeyActionError(errorMessage(err, 'Couldn’t add the passkey.'));
    } finally {
      setBusy(null);
    }
  };

  const otherSessionCount = (sessions ?? []).filter((session) => !session.current).length;

  return (
    <>
      {status ? (
        <div className="qs-banner ok" role="status" aria-live="polite">
          {status}
        </div>
      ) : null}

      <h3 className="qs-section-title">QuantID Single Sign-On</h3>
      <div className="qs-row" data-quantid="sso-card">
        <div className="qs-row-text">
          <div className="qs-row-title qs-inline">
            <ShieldCheck size={16} aria-hidden />
            <span>QuantID Identity Provider</span>
            <span className="qs-status ok">Active</span>
          </div>
          <div className="qs-row-desc">
            Passkey + Password SSO active for QuantOS apps · <code>https://id.quantmail.in/oidc</code>
          </div>
          <div className="qs-row-desc">
            {passkeys && passkeys.length > 0
              ? `${passkeys.length} registered passkey${passkeys.length === 1 ? '' : 's'} enabled for QuantID cross-app sign-in.`
              : 'Add a passkey below to unlock one-tap biometric sign-in across QuantOS apps.'}
          </div>
        </div>
      </div>

      <h3 className="qs-section-title">Where you&apos;re signed in</h3>
      {sessionActionError ? (
        <div className="qs-field-error" role="alert">
          {sessionActionError}
        </div>
      ) : null}
      {sessionsError ? (
        <LoadError text={sessionsError} onRetry={() => void loadSessions()} />
      ) : !sessions ? (
        <Loading text="Loading sessions…" />
      ) : (
        <>
          {sessions.length === 0 ? <div className="qs-empty">No active sessions.</div> : null}
          {sessions.map((session) => (
            <div className="qs-row" key={session.id}>
              <div className="qs-row-text">
                <div className="qs-row-title">
                  {session.deviceLabel}{' '}
                  {session.current ? <span className="qs-status ok">This device</span> : null}
                </div>
                <div className="qs-row-desc">Last active {lastActive(session.lastSeenAt)}</div>
              </div>
              {!session.current ? (
                <div className="qs-row-control">
                  <button
                    type="button"
                    className="qs-btn sm"
                    disabled={busy !== null}
                    aria-label={`Sign out of ${session.deviceLabel}, last active ${lastActive(session.lastSeenAt)}`}
                    onClick={() => removeSession(session)}
                  >
                    Sign out
                  </button>
                </div>
              ) : null}
            </div>
          ))}
          <div className="qs-actions">
            <button
              type="button"
              className="qs-btn"
              disabled={busy !== null || otherSessionCount === 0}
              onClick={removeOtherSessions}
            >
              Sign out of all other devices
            </button>
            <button
              type="button"
              className="qs-btn danger solid"
              disabled={busy !== null}
              onClick={removeEverySession}
            >
              Sign out everywhere
            </button>
          </div>
        </>
      )}

      <h3 className="qs-section-title">Passkeys</h3>
      {passkeyActionError ? (
        <div className="qs-field-error" role="alert">
          {passkeyActionError}
        </div>
      ) : null}
      {passkeysError ? (
        <LoadError text={passkeysError} onRetry={() => void loadPasskeys()} />
      ) : !passkeys ? (
        <Loading text="Loading passkeys…" />
      ) : (
        <>
          {passkeys.length === 0 ? (
            <div className="qs-empty">
              No passkeys yet. Passkeys let you sign in with your fingerprint, face or screen lock instead of a password.
            </div>
          ) : null}
          {passkeys.map((passkey) =>
            renamingId === passkey.id ? (
              <div className="qs-row stack" key={passkey.id}>
                <form
                  className="qs-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void saveRename(passkey.id);
                  }}
                >
                  <label className="qs-field">
                    <span>Passkey name</span>
                    <input
                      className="qs-input"
                      value={renameValue}
                      maxLength={64}
                      autoFocus
                      disabled={busy === `passkey:rename:${passkey.id}`}
                      onChange={(event) => setRenameValue(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Escape') {
                          event.preventDefault();
                          setRenamingId(null);
                          setRenameValue('');
                        }
                      }}
                    />
                  </label>
                  <div className="qs-actions">
                    <button type="submit" className="qs-btn primary sm" disabled={busy !== null}>
                      Save
                    </button>
                    <button
                      type="button"
                      className="qs-btn sm"
                      disabled={busy !== null}
                      onClick={() => {
                        setRenamingId(null);
                        setRenameValue('');
                      }}
                    >
                      Cancel
                    </button>
                  </div>
                </form>
              </div>
            ) : (
              <div className="qs-row" key={passkey.id}>
                <div className="qs-row-text">
                  <div className="qs-row-title">
                    {passkey.name}{' '}
                    <span className="qs-status off">
                      {passkey.deviceType === 'multiDevice' ? 'Synced' : 'This device only'}
                    </span>
                  </div>
                  <div className="qs-row-desc">
                    Created {shortDate(passkey.createdAt)} · Last used {passkey.lastUsedAt ? shortDate(passkey.lastUsedAt) : 'Never'}
                  </div>
                </div>
                <div className="qs-row-control">
                  <button
                    type="button"
                    className="qs-btn sm"
                    disabled={busy !== null}
                    aria-label={`Rename passkey ${passkey.name}`}
                    onClick={() => {
                      setRenamingId(passkey.id);
                      setRenameValue(passkey.name);
                      setPasskeyActionError(null);
                    }}
                  >
                    Rename
                  </button>
                  <button
                    type="button"
                    className="qs-btn sm danger"
                    disabled={busy !== null}
                    aria-label={`Remove passkey ${passkey.name}`}
                    onClick={() => removePasskey(passkey)}
                  >
                    Remove
                  </button>
                </div>
              </div>
            ),
          )}
          <div className="qs-actions">
            {passkeySupport ? (
              <button type="button" className="qs-btn primary" disabled={busy !== null} onClick={() => void createPasskey()}>
                Add a passkey
              </button>
            ) : null}
            {passkeySupport === false ? <p className="qs-row-desc">This browser doesn&apos;t support passkeys.</p> : null}
          </div>
        </>
      )}

      {pending ? (
        <ConfirmDialog
          title={pending.title}
          message={pending.message}
          confirmLabel={pending.confirmLabel}
          danger
          onCancel={() => setPending(null)}
          onConfirm={() => {
            const run = pending.run;
            setPending(null);
            return run();
          }}
        />
      ) : null}
    </>
  );
}
