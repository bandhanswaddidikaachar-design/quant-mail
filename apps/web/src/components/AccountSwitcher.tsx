'use client';

/**
 * Sidebar / top-bar account switcher. MailApp mounts it; keep the props
 * contract stable (new props must stay optional).
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Check, ChevronDown, LogOut, Plus, Settings } from 'lucide-react';
import {
  getActiveAccountId,
  getMe,
  listAccounts,
  setActiveAccountId,
  type AuthUser,
  type MailAccount,
} from '@/lib/api';
import { logout } from '@/lib/api-settings';
import { accountHealth } from '@/lib/mail-refresh';
import { avatarInitials } from '@/lib/avatar';

export interface AccountSwitcherProps {
  /** The shell already owns this state; avoids extra fetches and out-of-date menu copies. */
  mailbox?: { accounts: MailAccount[]; activeId?: string; name: string; email: string; handle: string };
  onMenuOpenChange?: (open: boolean) => void;
  /** Called after the active account changes (undefined = all/primary). */
  onAccountChange?: (accountId: string | undefined) => void;
  /** Opens the connect-email flow (Settings > Accounts). */
  onAddAccount?: () => void;
  /** Opens Settings. */
  onOpenSettings?: () => void;
  /** Called after sign-out; defaults to reloading the page. */
  onSignOut?: () => void;
  /** Collapsed sidebar renders avatar only. */
  compact?: boolean;
}

/** Same rule as every other avatar in the app, so the top bar and sidebar always match. */
function initials(name: string, email: string): string {
  return avatarInitials(name.trim() || email.split('@')[0] || '?');
}

export default function AccountSwitcher({
  mailbox,
  onMenuOpenChange,
  onAccountChange,
  onAddAccount,
  onOpenSettings,
  onSignOut,
  compact = false,
}: AccountSwitcherProps) {
  const [open, setOpen] = useState(false);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [loadedAccounts, setAccounts] = useState<MailAccount[]>([]);
  const [selectedId, setActiveId] = useState<string | undefined>(undefined);
  const accounts = mailbox?.accounts ?? loadedAccounts;
  const activeId = mailbox ? mailbox.activeId : selectedId;
  const controlled = Boolean(mailbox);
  const [signingOut, setSigningOut] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const menuId = useId();

  const load = useCallback(() => {
    if (controlled) return;
    setActiveId(getActiveAccountId());
    getMe()
      .then((res) => setUser(res.user))
      .catch(() => undefined);
    listAccounts()
      .then(setAccounts)
      .catch(() => setAccounts([]));
  }, [controlled]);

  useEffect(() => {
    onMenuOpenChange?.(open);
    return () => onMenuOpenChange?.(false);
  }, [onMenuOpenChange, open]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (!open) return;
    load();
    const onDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [load, open]);

  const handle = mailbox?.handle || user?.handle;
  const name = mailbox?.name || user?.displayName?.trim() || user?.name?.trim() || handle || 'QuantMail user';
  const sovereignEmail = handle ? `${handle.toLowerCase()}@quantmail.in` : '';
  const primaryAccount =
    accounts.find((a) => a.provider === 'QUANT_MOX' && sovereignEmail && a.email.toLowerCase() === sovereignEmail) ??
    accounts.find((a) => a.provider === 'QUANT_MOX') ??
    null;
  const linkedAccounts = accounts.filter((a) => !primaryAccount || a.accountId !== primaryAccount.accountId);
  const primaryDisplayEmail = primaryAccount?.email || sovereignEmail || mailbox?.email || user?.email || '';
  const active = accounts.find((account) => account.accountId === activeId) ?? primaryAccount;
  const shownName = active?.displayName || name;
  const shownEmail = active?.email || primaryDisplayEmail;

  const choose = (accountId: string | undefined) => {
    setActiveAccountId(accountId);
    setActiveId(accountId);
    setOpen(false);
    onAccountChange?.(accountId);
  };

  const signOut = async () => {
    setSigningOut(true);
    try {
      await logout();
    } finally {
      setSigningOut(false);
      setOpen(false);
      if (onSignOut) onSignOut();
      else if (typeof window !== 'undefined') window.location.reload();
    }
  };

  const isPrimarySelected = !activeId || (primaryAccount !== null && activeId === primaryAccount.accountId);

  return (
    <div className={`qa-switch${compact ? ' is-compact' : ''}`} ref={rootRef}>
      <button
        type="button"
        className="qa-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        title={`${shownName} (${shownEmail})`}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="qa-avatar" aria-hidden>
          {user?.avatarUrl && !active ? <img src={user.avatarUrl} alt="" /> : initials(shownName, shownEmail)}
        </span>
        {compact ? null : (
          <>
            <span className="qa-ident">
              <span className="qa-name">{shownName}</span>
              <span className="qa-email" title={shownEmail}>{shownEmail}</span>
            </span>
            <ChevronDown size={14} aria-hidden className="qa-chevron" />
          </>
        )}
      </button>

      {open ? (
        <div className="qa-menu" id={menuId} role="menu" aria-label="Accounts">
          <div className="qa-head">
            <span className="qa-avatar qa-avatar-lg" aria-hidden>
              {user?.avatarUrl ? <img src={user.avatarUrl} alt="" /> : initials(name, primaryDisplayEmail)}
            </span>
            <span className="qa-ident">
              <span className="qa-name">{name}</span>
              <span className="qa-email">{primaryDisplayEmail}</span>
            </span>
          </div>

          {linkedAccounts.length > 0 ? (
            <button
              type="button"
              role="menuitemradio"
              aria-checked={!activeId}
              className="qa-item"
              onClick={() => choose(undefined)}
            >
              <span className="qa-avatar qa-avatar-sm" aria-hidden>
                All
              </span>
              <span className="qa-ident">
                <span className="qa-name">All inboxes</span>
                <span className="qa-email">{accounts.length} accounts unified</span>
              </span>
              {!activeId ? <Check size={14} aria-hidden className="qa-check" /> : null}
            </button>
          ) : null}

          <div className="qa-section-label">Primary account</div>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={linkedAccounts.length > 0 ? primaryAccount !== null && activeId === primaryAccount.accountId : isPrimarySelected}
            className="qa-item"
            onClick={() => choose(primaryAccount?.accountId)}
          >
            <span className="qa-avatar qa-avatar-sm" aria-hidden>
              {initials(primaryAccount?.displayName || name, primaryDisplayEmail)}
            </span>
            <span className="qa-ident">
              <span className="qa-name">{name !== primaryDisplayEmail ? name : primaryDisplayEmail || 'Primary mailbox'}</span>
              <span className="qa-email">{name !== primaryDisplayEmail ? primaryDisplayEmail || 'Quantum Mailbox' : 'Quantum Mailbox'}</span>
            </span>
            <span className="qa-role-pill">Primary</span>
            {(linkedAccounts.length > 0 ? primaryAccount !== null && activeId === primaryAccount.accountId : isPrimarySelected) ? (
              <Check size={14} aria-hidden className="qa-check" />
            ) : null}
          </button>

          {linkedAccounts.length > 0 ? (
            <>
              <div className="qa-section-label">Connected accounts</div>
              {linkedAccounts.map((account) => (
                <button
                  key={account.accountId}
                  type="button"
                  role="menuitemradio"
                  aria-checked={account.accountId === activeId}
                  className="qa-item"
                  onClick={() => choose(account.accountId)}
                >
                  <span className="qa-avatar qa-avatar-sm" aria-hidden>
                    {initials(account.displayName, account.email)}
                  </span>
                  <span className="qa-ident">
                    <span className="qa-name">{account.email}</span>
                    <span className="qa-email">
                      {account.providerName}
                      <span className={account.status !== 'CONNECTED' ? 'qa-warn' : undefined} title={accountHealth(account)}>
                        {' · '}
                        {accountHealth(account)}
                      </span>
                    </span>
                  </span>
                  {account.accountId === activeId ? <Check size={14} aria-hidden className="qa-check" /> : null}
                </button>
              ))}
            </>
          ) : null}

          <div className="qa-sep" role="separator" />
          {onAddAccount ? (
            <button
              type="button"
              role="menuitem"
              className="qa-item"
              onClick={() => {
                setOpen(false);
                onAddAccount();
              }}
            >
              <Plus size={16} aria-hidden />
              <span className="qa-name">Add account</span>
            </button>
          ) : null}
          {onOpenSettings ? (
            <button
              type="button"
              role="menuitem"
              className="qa-item"
              onClick={() => {
                setOpen(false);
                onOpenSettings();
              }}
            >
              <Settings size={16} aria-hidden />
              <span className="qa-name">Settings</span>
            </button>
          ) : null}
          <button type="button" role="menuitem" className="qa-item" onClick={() => void signOut()} disabled={signingOut}>
            <LogOut size={16} aria-hidden />
            <span className="qa-name">{signingOut ? 'Signing out...' : 'Sign out'}</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}
