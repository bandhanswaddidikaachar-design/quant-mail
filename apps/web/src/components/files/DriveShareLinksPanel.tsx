'use client';

/**
 * Share-link panel for one My Drive file (B2c). The owner creates, lists and revokes links. The
 * token is shown once, right after creation, because the server keeps only its hash.
 */
import { Link2, X } from 'lucide-react';
import { useEffect, useState, type FormEvent, type ReactElement } from 'react';
import { createDriveShare, listDriveShares, revokeDriveShare, type DriveShare } from '@/lib/api-drive';
import {
  expiresInSecondsFor,
  publicShareUrl,
  shareErrorText,
  SHARE_MAX_PASSWORD_LENGTH,
  type ShareExpiryChoice,
} from './share-links';

export interface DriveShareLinksPanelProps {
  fileId: string;
  fileName: string;
  onClose: () => void;
}

export default function DriveShareLinksPanel({ fileId, fileName, onClose }: DriveShareLinksPanelProps): ReactElement {
  const [shares, setShares] = useState<DriveShare[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [created, setCreated] = useState<{ url: string } | null>(null);
  const [expiry, setExpiry] = useState<ShareExpiryChoice>('7d');
  const [allowDownload, setAllowDownload] = useState(true);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    setShares(null);
    setError(null);
    setCreated(null);
    listDriveShares(fileId)
      .then((list) => {
        if (alive) setShares(list);
      })
      .catch((cause: unknown) => {
        if (alive) setError(shareErrorText(cause));
      });
    return () => {
      alive = false;
    };
  }, [fileId]);

  const create = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setError(null);
    setNotice(null);
    if (password.length > SHARE_MAX_PASSWORD_LENGTH) {
      setError(`Password must be ${SHARE_MAX_PASSWORD_LENGTH} characters or fewer.`);
      return;
    }
    setBusy(true);
    try {
      const result = await createDriveShare(fileId, {
        expiresInSeconds: expiresInSecondsFor(expiry),
        allowDownload,
        password: password || undefined,
      });
      const url = publicShareUrl(window.location.origin, result.resolvePath);
      if (!url) throw new Error('Share link is not an http URL');
      setCreated({ url });
      setPassword('');
      setShares(await listDriveShares(fileId));
      setNotice('Link created. Copy it now. You will not see it again.');
    } catch (cause) {
      setError(shareErrorText(cause));
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (share: DriveShare) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await revokeDriveShare(share.id);
      setShares(await listDriveShares(fileId));
      setNotice('Link revoked. It no longer works.');
    } catch (cause) {
      setError(shareErrorText(cause));
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    if (!created) return;
    try {
      await navigator.clipboard.writeText(created.url);
      setNotice('Link copied.');
    } catch {
      setError('Could not copy. Select the link and copy it by hand.');
    }
  };

  return (
    <section className="qf-acl" aria-label={`Share links for ${fileName}`} data-drive-share-links={fileId}>
      <header className="qf-versions-head">
        <h3 className="qf-acl-title">Share links</h3>
        <button type="button" className="qf-icon-btn" aria-label="Close share links" onClick={onClose}>
          <X size={16} />
        </button>
      </header>
      {error ? (
        <p className="qf-acl-error" role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p className="qf-acl-notice" role="status">
          {notice}
        </p>
      ) : null}
      {created ? (
        <div className="qf-share-created">
          <input className="qf-input" readOnly value={created.url} aria-label="New share link" onFocus={(e) => e.currentTarget.select()} />
          <button type="button" className="qf-btn" onClick={() => void copy()}>
            Copy link
          </button>
        </div>
      ) : null}
      {shares === null && !error ? <p className="qf-meta-sm">Loading links…</p> : null}
      {shares && shares.length === 0 ? <p className="qf-meta-sm">No share links yet.</p> : null}
      {shares && shares.length > 0 ? (
        <ul className="qf-acl-list">
          {shares.map((share) => {
            const revoked = Boolean(share.revokedAt);
            return (
              <li key={share.id} className="qf-acl-row" data-share-id={share.id}>
                <span className="qf-meta-sm">
                  {revoked ? 'Revoked' : `Expires ${new Date(share.expiresAt).toLocaleDateString()}`}
                  {share.hasPassword ? ' · password' : ''}
                  {share.allowDownload ? '' : ' · view only'}
                </span>
                <span className="qf-meta-sm">Created {share.createdAt ? new Date(share.createdAt).toLocaleDateString() : ''}</span>
                {revoked ? null : (
                  <button
                    type="button"
                    className="qf-btn"
                    aria-label={`Revoke link created ${share.createdAt}`}
                    disabled={busy}
                    onClick={() => void revoke(share)}
                  >
                    Revoke
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
      <form className="qf-acl-form" aria-label={`Create share link for ${fileName}`} onSubmit={(event) => void create(event)}>
        <label className="qf-field">
          <span>Expires</span>
          <select className="qf-input" value={expiry} onChange={(event) => setExpiry(event.target.value as ShareExpiryChoice)}>
            <option value="1d">1 day</option>
            <option value="7d">7 days</option>
            <option value="30d">30 days</option>
          </select>
        </label>
        <label className="qf-field">
          <span>Password (optional)</span>
          <input
            className="qf-input"
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete="new-password"
            maxLength={SHARE_MAX_PASSWORD_LENGTH}
          />
        </label>
        <label className="qf-inline">
          <input type="checkbox" checked={allowDownload} onChange={(event) => setAllowDownload(event.target.checked)} />
          <span>Allow download</span>
        </label>
        <button type="submit" className="qf-btn qf-primary" disabled={busy}>
          <Link2 size={14} aria-hidden /> Create link
        </button>
      </form>
    </section>
  );
}
