'use client';

import { SUITE_MODULES, type SuiteModule } from '@/lib/app-shell';
import { LayoutGrid } from 'lucide-react';
import { MODULE_LABEL, ModuleIcon } from './icons';

interface MobileTabBarProps {
  active: SuiteModule;
  onSelect: (module: SuiteModule) => void;
  badges?: Partial<Record<SuiteModule, number>>;
  /** Opens the Apps sheet. The fifth tab is a button, not a module link. */
  onOpenApps?: () => void;
  appsOpen?: boolean;
}

export default function MobileTabBar({ active, onSelect, badges, onOpenApps, appsOpen = false }: MobileTabBarProps) {
  return (
    <nav className="qm-tabbar" aria-label="Apps">
      {SUITE_MODULES.map((module) => {
        const isActive = module === active;
        const badge = badges?.[module] ?? 0;
        return (
          <a
            key={module}
            href={`#${module}`}
            className={`qm-tab${isActive ? ' active' : ''}`}
            aria-current={isActive ? 'page' : undefined}
            onClick={(event) => {
              event.preventDefault();
              onSelect(module);
            }}
          >
            <span className="qm-tab-icon">
              <ModuleIcon module={module} size={22} />
              {badge > 0 ? (
                <span className="qm-rail-badge" aria-hidden>
                  {badge > 99 ? '99+' : badge}
                </span>
              ) : null}
            </span>
            <span className="qm-tab-label">{MODULE_LABEL[module]}</span>
          </a>
        );
      })}
      {onOpenApps ? (
        <button
          type="button"
          className={`qm-tab qm-tab-apps${appsOpen ? ' active' : ''}`}
          onClick={onOpenApps}
          aria-haspopup="dialog"
          aria-expanded={appsOpen}
        >
          <span className="qm-tab-icon">
            <LayoutGrid size={22} aria-hidden />
          </span>
          <span className="qm-tab-label">Apps</span>
        </button>
      ) : null}
    </nav>
  );
}
