'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Clapperboard, GitBranch, Mail, MessageSquare, Search, ShieldCheck, Sparkles } from 'lucide-react';
import { QUANTRINITY_APPS, SUITE_MODULES, type EcosystemApp, type SuiteModule, type SuiteTarget } from '@/lib/app-shell';
import { MODULE_LABEL, ModuleIcon, QuantMailLogo, QuantyMark } from './icons';
import { navToggleShownOnPhone } from './nav-toggle-scope';
import SuiteSearch from './SuiteSearch';
import { hasActiveSearch, mobileSearchEntry, mobileSearchLabel } from '@/lib/search-entry';

const ECOSYSTEM_ICON: Record<EcosystemApp['id'], typeof Sparkles> = {
  quantmail: Mail,
  quanty: Sparkles,
  quantgit: GitBranch,
  quantzing: MessageSquare,
  quantcooks: Clapperboard,
  quantid: ShieldCheck,
};

interface TopBarProps {
  module: SuiteModule;
  userName: string;
  email: string;
  avatarLabel: string;
  searchValue: string;
  onSearchChange: (value: string) => void;
  onSearchSubmit: (value: string) => void;
  /** A result in the search dropdown was chosen. */
  onSearchPick?: (target: SuiteTarget) => void;
  /** prefs.search.saveHistory (default true). */
  saveSearchHistory?: boolean;
  /** prefs.search.includeDeleted (default false). */
  searchIncludeDeleted?: boolean;
  onToggleNav?: () => void;
  onOpenSettings: () => void;
  onOpenQuanty?: () => void;
  /** Whether the Quanty drawer is currently open (for aria-expanded parity). */
  quantyOpen?: boolean;
  onOpenNotifications?: () => void;
  onSignOut: () => void;
  onOpenPalette?: () => void;
  onSelectModule?: (module: SuiteModule) => void;
  /** Replaces the built-in avatar flyout (e.g. the account switcher). */
  accountSlot?: ReactNode;
}

function useDismiss(open: boolean, ref: RefObject<HTMLElement | null>, close: () => void) {
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) close();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    window.addEventListener('mousedown', onPointer);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onPointer);
      window.removeEventListener('keydown', onKey);
    };
  }, [open, ref, close]);
}

function WaffleIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden focusable="false">
      {[2, 8, 14].flatMap((y) =>
        [2, 8, 14].map((x) => <rect key={`${x}-${y}`} x={x - 1} y={y - 1} width="3" height="3" rx="0.6" fill="currentColor" />),
      )}
    </svg>
  );
}

function BellIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden focusable="false">
      <path
        d="M9 2.5a4.5 4.5 0 0 0-4.5 4.5v2.6L3.2 12.2a.6.6 0 0 0 .5.9h10.6a.6.6 0 0 0 .5-.9l-1.3-2.6V7A4.5 4.5 0 0 0 9 2.5Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      <path d="M7.2 14.6a1.9 1.9 0 0 0 3.6 0" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

function GearIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden focusable="false">
      <circle cx="9" cy="9" r="2.4" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path
        d="M9 1.8v2M9 14.2v2M1.8 9h2M14.2 9h2M3.9 3.9l1.4 1.4M12.7 12.7l1.4 1.4M3.9 14.1l1.4-1.4M12.7 5.3l1.4-1.4"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  );
}

function MenuIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden focusable="false">
      <path d="M3 5h12M3 9h12M3 13h12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

export default function TopBar({
  module,
  userName,
  email,
  avatarLabel,
  searchValue,
  onSearchChange,
  onSearchSubmit,
  onSearchPick,
  saveSearchHistory = true,
  searchIncludeDeleted = false,
  onToggleNav,
  onOpenSettings,
  onOpenQuanty,
  quantyOpen = false,
  onOpenNotifications,
  onSignOut,
  onOpenPalette,
  onSelectModule,
  accountSlot,
}: TopBarProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [launcherOpen, setLauncherOpen] = useState(false);
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const launcherRef = useRef<HTMLDivElement | null>(null);
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  const closeLauncher = useCallback(() => setLauncherOpen(false), []);
  useDismiss(menuOpen, menuRef, closeMenu);
  useDismiss(launcherOpen, launcherRef, closeLauncher);

  useEffect(() => {
    if (!mobileSearchOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMobileSearchOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mobileSearchOpen]);

  useEffect(() => {
    setMobileSearchOpen(false);
  }, [module]);

  useEffect(() => {
    const onOpen = () => setMobileSearchOpen(true);
    window.addEventListener('qm:open-mobile-search', onOpen);
    return () => window.removeEventListener('qm:open-mobile-search', onOpen);
  }, []);

  return (
    <>
    <header className="qm-topbar" role="banner">
      <div className="qm-topbar-start">
        {onToggleNav ? (
          <button type="button" className="qm-topbar-btn qm-topbar-menu" data-phone-hidden={navToggleShownOnPhone(module) ? undefined : 'true'} onClick={onToggleNav} aria-label="Toggle navigation" title="Navigation">
            <MenuIcon />
          </button>
        ) : null}
        <div className="qm-launcher" ref={launcherRef}>
          <button
            type="button"
            className="qm-topbar-btn qm-topbar-waffle"
            onClick={() => setLauncherOpen((open) => !open)}
            aria-haspopup="menu"
            aria-expanded={launcherOpen}
            aria-label="App launcher"
            title="App launcher"
          >
            <WaffleIcon />
          </button>
          {launcherOpen ? (
            <div className="qm-launcher-menu" role="menu" aria-label="Apps">
              <div className="qm-launcher-title">QuantMail Workspace</div>
              <div className="qm-launcher-grid">
                {SUITE_MODULES.map((item) => (
                  <button
                    key={item}
                    type="button"
                    role="menuitem"
                    className={`qm-launcher-item${item === module ? ' active' : ''}`}
                    onClick={() => {
                      setLauncherOpen(false);
                      onSelectModule?.(item);
                    }}
                  >
                    <span className="qm-launcher-icon">
                      <ModuleIcon module={item} size={22} />
                    </span>
                    <span>{MODULE_LABEL[item]}</span>
                  </button>
                ))}
              </div>
              <div className="qm-launcher-divider" role="separator" />
              <div className="qm-launcher-title">Quantrinity apps</div>
              <div className="qm-launcher-grid">
                {QUANTRINITY_APPS.map((item) => {
                  const Icon = ECOSYSTEM_ICON[item.id] ?? Sparkles;
                  return (
                    <a
                      key={item.id}
                      href={item.href}
                      target="_blank"
                      rel="noopener noreferrer"
                      role="menuitem"
                      className="qm-launcher-item qm-launcher-ext"
                      onClick={() => setLauncherOpen(false)}
                    >
                      <span className="qm-launcher-icon">
                        <Icon size={20} aria-hidden />
                      </span>
                      <span>{item.label}</span>
                    </a>
                  );
                })}
              </div>
              {onOpenPalette ? (
                <>
                  <div className="qm-launcher-divider" role="separator" />
                  <button
                    type="button"
                    role="menuitem"
                    className="qm-me-item"
                    onClick={() => {
                      setLauncherOpen(false);
                      onOpenPalette();
                    }}
                  >
                    Command palette
                  </button>
                </>
              ) : null}
            </div>
          ) : null}
        </div>
        <span className="qm-brand">
          <QuantMailLogo size={28} className="qm-brand-logo" />
          <span className="qm-wordmark">QuantMail</span>
        </span>
      </div>

      <SuiteSearch
        module={module}
        value={searchValue}
        onChange={onSearchChange}
        onSubmit={onSearchSubmit}
        onPick={(target) => onSearchPick?.(target)}
        saveHistory={saveSearchHistory}
        includeDeleted={searchIncludeDeleted}
      />

      <div className="qm-topbar-end">
        {mobileSearchEntry(module) === 'sheet' ? (
          <button
            type="button"
            className={`qm-topbar-btn qm-topbar-mobile-search${hasActiveSearch(searchValue) ? ' has-query' : ''}`}
            onClick={() => setMobileSearchOpen(true)}
            aria-label={mobileSearchLabel(searchValue)}
            title={mobileSearchLabel(searchValue)}
            aria-haspopup="dialog"
            aria-expanded={mobileSearchOpen}
          >
            <Search size={18} aria-hidden />
          </button>
        ) : null}
        {onOpenQuanty ? (
          <button
            type="button"
            className="qm-topbar-btn qm-topbar-quanty"
            onClick={onOpenQuanty}
            aria-label="Quanty Assistant"
            title="Quanty Assistant"
            aria-expanded={quantyOpen}
            aria-controls="qm-quanty-drawer"
          >
            <QuantyMark size={22} />
          </button>
        ) : null}
        <button
          type="button"
          className="qm-topbar-btn qm-topbar-bell"
          onClick={onOpenNotifications}
          aria-label="Notifications"
          title="Notifications"
        >
          <BellIcon />
        </button>
        <button
          type="button"
          className="qm-topbar-btn qm-topbar-settings"
          onClick={onOpenSettings}
          aria-label="Settings"
          title="Settings"
        >
          <GearIcon />
        </button>
        {accountSlot ? (
          <div className="qm-me qm-me-slot">{accountSlot}</div>
        ) : (
        <div className="qm-me" ref={menuRef}>
          <button
            type="button"
            className="qm-me-btn"
            onClick={() => setMenuOpen((open) => !open)}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-label={`Account manager for ${userName || email}`}
            title={userName || email}
          >
            <span className="qm-me-avatar" aria-hidden>
              {avatarLabel}
            </span>
          </button>
          {menuOpen ? (
            <div className="qm-me-menu" role="menu" aria-label="Account">
              <div className="qm-me-head">
                <span className="qm-me-avatar lg" aria-hidden>
                  {avatarLabel}
                </span>
                <span className="qm-me-meta">
                  <span className="qm-me-name">{userName || email}</span>
                  <span className="qm-me-email">{email}</span>
                </span>
              </div>
              <button
                type="button"
                role="menuitem"
                className="qm-me-item"
                onClick={() => {
                  setMenuOpen(false);
                  onOpenSettings();
                }}
              >
                Settings
              </button>
              <button
                type="button"
                role="menuitem"
                className="qm-me-item"
                onClick={() => {
                  setMenuOpen(false);
                  onSignOut();
                }}
              >
                Sign out
              </button>
            </div>
          ) : null}
        </div>
        )}
      </div>
    </header>
    {mobileSearchOpen && mobileSearchEntry(module) === 'sheet' ? (
      <div
        className="qm-mobile-search-overlay"
        role="presentation"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) setMobileSearchOpen(false);
        }}
      >
        <div className="qm-mobile-search-sheet" role="dialog" aria-modal="true" aria-label="Search workspace">
          <SuiteSearch
            autoFocus
            module={module}
            value={searchValue}
            onChange={onSearchChange}
            onSubmit={(value) => {
              setMobileSearchOpen(false);
              onSearchSubmit(value);
            }}
            onPick={(target) => {
              setMobileSearchOpen(false);
              onSearchPick?.(target);
            }}
            onEscape={() => setMobileSearchOpen(false)}
            inputId="qm-mobile-search"
            saveHistory={saveSearchHistory}
            includeDeleted={searchIncludeDeleted}
          />
        </div>
      </div>
    ) : null}
    </>
  );
}
