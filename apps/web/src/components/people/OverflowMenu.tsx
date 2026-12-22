'use client';

/**
 * Small "more actions" menu. On phones People keeps one primary button in the header and moves
 * the rest (Import, Export) here. Keyboard: Arrow keys, Home and End move between items, Escape
 * closes and returns focus to the trigger, Tab closes. A tap outside closes it.
 */
import { MoreHorizontal } from 'lucide-react';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { nextMenuIndex } from './people-layout';

export interface OverflowItem {
  key: string;
  label: string;
  icon?: ReactNode;
  /** Shown dimmed and announced as disabled; selecting it does nothing. */
  disabled?: boolean;
  onSelect: () => void;
}

interface OverflowMenuProps {
  label: string;
  items: OverflowItem[];
  className?: string;
  /** Lets the host keep the shell bars visible while the menu is open. */
  onOpenChange?: (open: boolean) => void;
}

export default function OverflowMenu({ label, items, className, onOpenChange }: OverflowMenuProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const changeRef = useRef(onOpenChange);
  changeRef.current = onOpenChange;
  const menuId = useId();

  useEffect(() => {
    changeRef.current?.(open);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    itemRefs.current[0]?.focus();
    function onPointerDown(event: PointerEvent) {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  function close(returnFocus: boolean) {
    setOpen(false);
    if (returnFocus) triggerRef.current?.focus();
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (!open) return;
    if (event.key === 'Escape') {
      event.stopPropagation();
      close(true);
      return;
    }
    if (event.key === 'Tab') {
      setOpen(false);
      return;
    }
    const current = itemRefs.current.findIndex((el) => el === document.activeElement);
    const next = nextMenuIndex(current, event.key, items.length);
    if (next === null) return;
    event.preventDefault();
    itemRefs.current[next]?.focus();
  }

  return (
    <div ref={rootRef} className={`qp-menu${className ? ` ${className}` : ''}`} onKeyDown={onKeyDown}>
      <button
        ref={triggerRef}
        type="button"
        className="qp-btn qp-menu-trigger"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((value) => !value)}
      >
        <MoreHorizontal size={18} aria-hidden="true" />
      </button>
      {open ? (
        <div id={menuId} className="qp-menu-list" role="menu" aria-label={label}>
          {items.map((item, index) => (
            <button
              key={item.key}
              ref={(el) => {
                itemRefs.current[index] = el;
              }}
              type="button"
              role="menuitem"
              className="qp-menu-item"
              aria-disabled={item.disabled ? true : undefined}
              onClick={() => {
                if (item.disabled) return;
                item.onSelect();
                close(true);
              }}
            >
              {item.icon}
              <span>{item.label}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
