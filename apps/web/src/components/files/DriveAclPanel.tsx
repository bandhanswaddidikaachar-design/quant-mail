'use client';

/**
 * Sharing panel for one My Drive file (B2b). Owner-only: the server enforces acl_manage, and a
 * non-owner's list call returns 403, which the panel shows as text. Nothing is cached as truth.
 */
import { UserPlus, X } from 'lucide-react';
import { useEffect, useState, type FormEvent, type ReactElement } from 'react';
import { grantDriveAccess, listDriveGrants, revokeDriveAccess, type DriveGrant } from '@/lib/api-drive';
import { aclErrorText, expiryFromInput, normalizeGrantEmail, type AclRole } from './acl-sharing';

export interface DriveAclPanelProps {
  fileId: string;
  fileName: string;
  onClose: () => void;
}

export default function DriveAclPanel({ fileId, fileName, onClose }: DriveAclPanelProps): ReactElement {
  const [grants, setGrants] = useState<DriveGrant[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<AclRole>('viewer');
  const [expires, setExpires] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    setGrants(null);
    setError(null);
    listDriveGrants(fileId)
      .then((list) => {
        if (alive) setGrants(list);
      })
      .catch((cause: unknown) => {
        if (alive) setError(aclErrorText(cause));
      });
    return () => {
      alive = false;
    };
  }, [fileId]);

  const share = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setError(null);
    setNotice(null);
    const principal = normalizeGrantEmail(email);
    if (!principal) {
      setError('Enter a valid email address.');
      return;
    }
    const expiry = expiryFromInput(expires, Date.now());
    if ('error' in expiry) {
      setError(expiry.error);
      return;
    }
    setBusy(true);
    try {
      setGrants(await grantDriveAccess(fileId, { principalEmail: principal, role, expiresAt: expiry.iso }));
      setEmail('');
      setExpires('');
      setNotice(`Shared with ${principal} as ${role}.`);
    } catch (cause) {
      setError(aclErrorText(cause));
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (grant: DriveGrant) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      setGrants(await revokeDriveAccess(fileId, grant.principalId));
      setNotice(`Removed ${grant.principalId}.`);
    } catch (cause) {
      setError(aclErrorText(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="qf-acl" aria-label={`Sharing for ${fileName}`} data-drive-acl={fileId}>
      <header className="qf-versions-head">
        <h3 className="qf-acl-title">Sharing</h3>
        <button type="button" className="qf-icon-btn" aria-label="Close sharing" onClick={onClose}>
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
      {grants === null && !error ? <p className="qf-meta-sm">Loading sharing…</p> : null}
      {grants && grants.length === 0 ? <p className="qf-meta-sm">Not shared with anyone yet.</p> : null}
      {grants && grants.length > 0 ? (
        <ul className="qf-acl-list">
          {grants.map((grant) => (
            <li key={grant.id} className="qf-acl-row" data-principal={grant.principalId}>
              <span className="qf-name" title={grant.principalId}>
                {grant.principalId}
              </span>
              <span className="qf-meta-sm">
                {grant.role}
                {grant.expiresAt ? ` · expires ${new Date(grant.expiresAt).toLocaleDateString()}` : ''}
              </span>
              <button
                type="button"
                className="qf-btn"
                aria-label={`Remove access for ${grant.principalId}`}
                disabled={busy}
                onClick={() => void revoke(grant)}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <form className="qf-acl-form" aria-label={`Share ${fileName}`} onSubmit={(event) => void share(event)}>
        <label className="qf-field">
          <span>Email</span>
          <input
            className="qf-input"
            type="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            placeholder="person@quantmail.in"
            autoComplete="off"
          />
        </label>
        <label className="qf-field">
          <span>Access</span>
          <select className="qf-input" value={role} onChange={(event) => setRole(event.target.value as AclRole)}>
            <option value="viewer">Viewer</option>
            <option value="editor">Editor</option>
          </select>
        </label>
        <label className="qf-field">
          <span>Expires (optional)</span>
          <input className="qf-input" type="date" value={expires} onChange={(event) => setExpires(event.target.value)} />
        </label>
        <button type="submit" className="qf-btn qf-primary" disabled={busy}>
          <UserPlus size={14} aria-hidden /> Share
        </button>
      </form>
    </section>
  );
}
