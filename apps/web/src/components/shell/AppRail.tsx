'use client';

import { useRef, type KeyboardEvent } from 'react';
import { SUITE_MODULES, type SuiteModule } from '@/lib/app-shell';
import { MODULE_LABEL, ModuleIcon, SettingsIcon } from './icons';

interface AppRailProps {
  active: SuiteModule;
  onSelect: (module: SuiteModule) => void;
  badges?: Partial<Record<SuiteModule, number>>;
  /** Low-weight footer entry. Omit to render no footer. */
  onOpenSettings?: () => void;
}

export default function AppRail({ active, onSelect, badges, onOpenSettings }: AppRailProps) {
  const refs = useRef<Array<HTMLAnchorElement | null>>([]);

  const onKeyDown = (event: KeyboardEvent<HTMLAnchorElement>, index: number) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return;
    event.preventDefault();
    const last = SUITE_MODULES.length - 1;
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? last
          : event.key === 'ArrowDown'
            ? (index + 1) % SUITE_MODULES.length
            : (index - 1 + SUITE_MODULES.length) % SUITE_MODULES.length;
    refs.current[next]?.focus();
  };

  return (
    <nav className="qm-rail" aria-label="Apps">
      {SUITE_MODULES.map((module, index) => {
        const isActive = module === active;
        const badge = badges?.[module] ?? 0;
        return (
          <a
            key={module}
            ref={(node) => {
              refs.current[index] = node;
            }}
            href={`#${module}`}
            className={`qm-rail-item${isActive ? ' active' : ''}`}
            aria-label={badge > 0 ? `${MODULE_LABEL[module]}, ${badge} unread` : MODULE_LABEL[module]}
            aria-current={isActive ? 'page' : undefined}
            data-tip={MODULE_LABEL[module]}
            onClick={(event) => {
              event.preventDefault();
              onSelect(module);
            }}
            onKeyDown={(event) => onKeyDown(event, index)}
          >
            <ModuleIcon module={module} />
            {badge > 0 ? (
              <span className="qm-rail-badge" aria-hidden>
                {badge > 99 ? '99+' : badge}
              </span>
            ) : null}
          </a>
        );
      })}
      {onOpenSettings ? (
        <div className="qm-rail-foot">
          <button type="button" className="qm-rail-item qm-rail-settings" onClick={onOpenSettings} aria-label="Settings" data-tip="Settings">
            <SettingsIcon />
          </button>
        </div>
      ) : null}
    </nav>
  );
}
