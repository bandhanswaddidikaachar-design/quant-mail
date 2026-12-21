'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArrowDown,
  ArrowUp,
  CalendarDays,
  CheckCheck,
  Clapperboard,
  CornerDownLeft,
  Eye,
  FileEdit,
  FolderOpen,
  GitBranch,
  Inbox,
  LayoutGrid,
  Mail,
  MessageSquare,
  PanelLeft,
  Plus,
  Search,
  Send,
  Settings,
  ShieldAlert,
  Sparkles,
  Star,
  Tag,
  Trash2,
  Users,
} from 'lucide-react';
import { QUANTOS_ECOSYSTEM, type EcosystemApp, type SuiteModule } from '@/lib/app-shell';
import { useDialogFocus } from '@/lib/use-dialog-focus';

const ECOSYSTEM_ICON: Record<EcosystemApp['id'], typeof Inbox> = {
  quanty: Sparkles,
  quantgit: GitBranch,
  quantzing: MessageSquare,
  quantcooks: Clapperboard,
};

export interface CommandPaletteProps {
  isOpen: boolean;
  onClose: () => void;
  onCompose: () => void;
  onNavigate: (folder: string) => void;
  onOpenSettings: () => void;
  onToggleDensity: () => void;
  onMarkAllRead: () => void;
  labels?: Array<{ id: string; name: string }>;
  views?: Array<{ id: string; name: string }>;
  onOpenLabel?: (labelId: string) => void;
  onOpenView?: (viewId: string) => void;
  onCreateLabel?: () => void;
  onCreateView?: () => void;
  onToggleSidebar?: () => void;
  onOpenQuanty?: () => void;
  onOpenMcpSettings?: () => void;
  /** Switch the suite to another module (Mail / Calendar / People / Files). */
  onNavigateModule?: (module: SuiteModule) => void;
  /** Focus the workspace search field. */
  onFocusSearch?: () => void;
}

interface CommandItem {
  id: string;
  label: string;
  section: 'Workspace' | 'Quick Actions' | 'Mailbox' | 'Labels' | 'Views' | 'QuantOS';
  hint: string;
  icon: typeof Inbox;
  keywords: string[];
  run: () => void;
}

export default function CommandPalette({
  isOpen,
  onClose,
  onCompose,
  onNavigate,
  onOpenSettings,
  onToggleDensity,
  onMarkAllRead,
  labels,
  views,
  onOpenLabel,
  onOpenView,
  onCreateLabel,
  onCreateView,
  onToggleSidebar,
  onOpenQuanty,
  onOpenMcpSettings,
  onNavigateModule,
  onFocusSearch,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const paletteRef = useRef<HTMLDivElement>(null);
  const listId = 'palette-listbox';

  const commands = useMemo<CommandItem[]>(
    () => [
      ...(onFocusSearch
        ? [
            {
              id: 'search-workspace',
              label: 'Search workspace',
              section: 'Workspace' as const,
              hint: '/',
              icon: Search,
              keywords: ['search', 'find', 'workspace', 'global', 'all', 'files', 'events', 'people', 'mail'],
              run: () => {
                onClose();
                onFocusSearch();
              },
            },
          ]
        : []),
      ...(onNavigateModule
        ? [
            {
              id: 'module-mail',
              label: 'Go to Mail',
              section: 'Workspace' as const,
              hint: 'G M',
              icon: Mail,
              keywords: ['mail', 'inbox', 'email', 'go', 'navigate'],
              run: () => {
                onClose();
                onNavigateModule('mail');
              },
            },
            {
              id: 'module-calendar',
              label: 'Go to Calendar',
              section: 'Workspace' as const,
              hint: 'G C',
              icon: CalendarDays,
              keywords: ['calendar', 'events', 'schedule', 'agenda', 'go', 'navigate'],
              run: () => {
                onClose();
                onNavigateModule('calendar');
              },
            },
            {
              id: 'module-people',
              label: 'Go to People',
              section: 'Workspace' as const,
              hint: 'G P',
              icon: Users,
              keywords: ['people', 'contacts', 'address book', 'go', 'navigate'],
              run: () => {
                onClose();
                onNavigateModule('people');
              },
            },
            {
              id: 'module-files',
              label: 'Go to Files',
              section: 'Workspace' as const,
              hint: 'G F',
              icon: FolderOpen,
              keywords: ['files', 'attachments', 'documents', 'drive', 'go', 'navigate'],
              run: () => {
                onClose();
                onNavigateModule('files');
              },
            },
          ]
        : []),
      {
        id: 'compose',
        label: 'Compose New Email',
        section: 'Quick Actions',
        hint: 'C',
        icon: Plus,
        keywords: ['compose', 'new', 'email', 'write', 'message', 'draft'],
        run: () => {
          onClose();
          onCompose();
        },
      },
      {
        id: 'inbox',
        label: 'Go to Inbox',
        section: 'Quick Actions',
        hint: 'G I',
        icon: Inbox,
        keywords: ['inbox', 'go', 'navigate', 'mailbox'],
        run: () => {
          onClose();
          onNavigate('INBOX');
        },
      },
      {
        id: 'starred',
        label: 'Go to Starred',
        section: 'Quick Actions',
        hint: 'G S',
        icon: Star,
        keywords: ['starred', 'flagged', 'important', 'go', 'star'],
        run: () => {
          onClose();
          onNavigate('FLAGGED');
        },
      },
      {
        id: 'sent',
        label: 'Go to Sent',
        section: 'Quick Actions',
        hint: 'G T',
        icon: Send,
        keywords: ['sent', 'outbox', 'go', 'navigate'],
        run: () => {
          onClose();
          onNavigate('SENT');
        },
      },
      ...(onOpenQuanty
        ? [
            {
              id: 'ask-quanty',
              label: 'Ask Quanty Assistant',
              section: 'Quick Actions' as const,
              hint: 'Q',
              icon: Sparkles,
              keywords: ['quanty', 'ai', 'assistant', 'mcp', 'briefing', 'summarize', 'draft'],
              run: () => {
                onClose();
                onOpenQuanty();
              },
            },
          ]
        : []),
      ...(onOpenMcpSettings
        ? [
            {
              id: 'quanty-mcp-settings',
              label: 'Quanty & MCP Settings',
              section: 'Quick Actions' as const,
              hint: '',
              icon: Sparkles,
              keywords: ['quanty', 'mcp', 'settings', 'api key', 'approval', 'connector'],
              run: () => {
                onClose();
                onOpenMcpSettings();
              },
            },
          ]
        : []),
      {
        id: 'settings',
        label: 'Open Settings',
        section: 'Quick Actions',
        hint: 'S',
        icon: Settings,
        keywords: ['settings', 'preferences', 'config', 'account', 'theme', 'aliases'],
        run: () => {
          onClose();
          onOpenSettings();
        },
      },
      {
        id: 'toggle-density',
        label: 'Toggle Density',
        section: 'Quick Actions',
        hint: 'V D',
        icon: LayoutGrid,
        keywords: ['density', 'layout', 'compact', 'cozy', 'roomy', 'toggle'],
        run: () => {
          onClose();
          onToggleDensity();
        },
      },
      {
        id: 'mark-all-read',
        label: 'Mark all read',
        section: 'Quick Actions',
        hint: 'Shift+I',
        icon: CheckCheck,
        keywords: ['mark', 'read', 'all', 'clear', 'unread'],
        run: () => {
          onClose();
          onMarkAllRead();
        },
      },
      {
        id: 'drafts',
        label: 'Go to Drafts',
        section: 'Mailbox',
        hint: 'G D',
        icon: FileEdit,
        keywords: ['drafts', 'unsent', 'go'],
        run: () => {
          onClose();
          onNavigate('DRAFTS');
        },
      },
      {
        id: 'archive',
        label: 'Go to Archive',
        section: 'Mailbox',
        hint: 'G A',
        icon: Archive,
        keywords: ['archive', 'archived', 'go'],
        run: () => {
          onClose();
          onNavigate('ARCHIVE');
        },
      },
      {
        id: 'spam',
        label: 'Go to Spam',
        section: 'Mailbox',
        hint: 'G !',
        icon: ShieldAlert,
        keywords: ['spam', 'junk', 'phishing', 'go'],
        run: () => {
          onClose();
          onNavigate('SPAM');
        },
      },
      {
        id: 'trash',
        label: 'Go to Trash',
        section: 'Mailbox',
        hint: 'G #',
        icon: Trash2,
        keywords: ['trash', 'deleted', 'bin', 'go'],
        run: () => {
          onClose();
          onNavigate('TRASH');
        },
      },
      ...(onToggleSidebar
        ? [
            {
              id: 'toggle-sidebar',
              label: 'Toggle Sidebar',
              section: 'Quick Actions' as const,
              hint: '',
              icon: PanelLeft,
              keywords: ['sidebar', 'collapse', 'hide', 'show', 'nav'],
              run: () => {
                onClose();
                onToggleSidebar();
              },
            },
          ]
        : []),
      ...(onCreateLabel
        ? [
            {
              id: 'create-label',
              label: 'Create Label',
              section: 'Labels' as const,
              hint: '',
              icon: Tag,
              keywords: ['label', 'new', 'create', 'tag'],
              run: () => {
                onClose();
                onCreateLabel();
              },
            },
          ]
        : []),
      ...(onOpenLabel
        ? (labels ?? []).map((entry) => ({
            id: `label:${entry.id}`,
            label: `Go to ${entry.name}`,
            section: 'Labels' as const,
            hint: '',
            icon: Tag,
            keywords: ['label', 'go', entry.name],
            run: () => {
              onClose();
              onOpenLabel(entry.id);
            },
          }))
        : []),
      ...(onCreateView
        ? [
            {
              id: 'create-view',
              label: 'Create View',
              section: 'Views' as const,
              hint: '',
              icon: Eye,
              keywords: ['view', 'new', 'create', 'filter', 'saved search'],
              run: () => {
                onClose();
                onCreateView();
              },
            },
          ]
        : []),
      ...(onOpenView
        ? (views ?? []).map((entry) => ({
            id: `view:${entry.id}`,
            label: `Go to ${entry.name}`,
            section: 'Views' as const,
            hint: '',
            icon: Eye,
            keywords: ['view', 'go', entry.name],
            run: () => {
              onClose();
              onOpenView(entry.id);
            },
          }))
        : []),
      ...QUANTOS_ECOSYSTEM.map((entry) => ({
        id: `quantos:${entry.id}`,
        label: `Open ${entry.label}`,
        section: 'QuantOS' as const,
        hint: '↗',
        icon: ECOSYSTEM_ICON[entry.id],
        keywords: entry.keywords,
        run: () => {
          onClose();
          window.open(entry.href, '_blank', 'noopener,noreferrer');
        },
      })),
    ],
    [
      labels,
      onClose,
      onCompose,
      onCreateLabel,
      onCreateView,
      onMarkAllRead,
      onNavigate,
      onNavigateModule,
      onOpenLabel,
      onOpenMcpSettings,
      onOpenQuanty,
      onOpenSettings,
      onOpenView,
      onToggleDensity,
      onToggleSidebar,
      onFocusSearch,
      views,
    ],
  );

  const filteredCommands = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return commands;
    return commands.filter(
      (cmd) =>
        cmd.label.toLowerCase().includes(needle) ||
        cmd.hint.toLowerCase().includes(needle) ||
        cmd.keywords.some((kw) => kw.toLowerCase().includes(needle)),
    );
  }, [commands, query]);

  useDialogFocus(paletteRef, onClose, 'input', isOpen);

  useEffect(() => {
    if (!isOpen) return;
    setQuery('');
    setSelectedIndex(0);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, [isOpen]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  useEffect(() => {
    if (filteredCommands.length === 0) {
      setSelectedIndex(0);
    } else if (selectedIndex >= filteredCommands.length) {
      setSelectedIndex(filteredCommands.length - 1);
    }
  }, [filteredCommands.length, selectedIndex]);

  useEffect(() => {
    const item = itemRefs.current[selectedIndex];
    if (item && listRef.current) {
      item.scrollIntoView({ block: 'nearest' });
    }
  }, [selectedIndex]);

  const moveSelection = useCallback(
    (delta: number) => {
      if (filteredCommands.length === 0) return;
      setSelectedIndex((prev) => (prev + delta + filteredCommands.length) % filteredCommands.length);
    },
    [filteredCommands.length],
  );

  const executeSelected = useCallback(() => {
    const cmd = filteredCommands[selectedIndex];
    if (cmd) {
      cmd.run();
    }
  }, [filteredCommands, selectedIndex]);

  useEffect(() => {
    if (!isOpen) return;
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        moveSelection(1);
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        moveSelection(-1);
      } else if (event.key === 'Enter') {
        event.preventDefault();
        executeSelected();
      }
    };
    window.addEventListener('keydown', onWindowKeyDown);
    return () => window.removeEventListener('keydown', onWindowKeyDown);
  }, [executeSelected, isOpen, moveSelection, onClose]);

  const handleOverlayMouseDown = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (event.target === event.currentTarget) {
        onClose();
      }
    },
    [onClose],
  );

  if (!isOpen) return null;

  const activeId = filteredCommands[selectedIndex] ? `palette-opt-${filteredCommands[selectedIndex].id}` : null;

  return (
    <div
      className="palette-overlay"
      onMouseDown={handleOverlayMouseDown}
      role="presentation"
      style={{ background: 'var(--overlay)' }}
    >
      <div
        ref={paletteRef}
        className="palette"
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        style={{
          border: '1px solid var(--border)',
          color: 'var(--text)',
        }}
      >
        <div
          className="palette-input-wrap"
          style={{ borderBottom: '1px solid var(--border)' }}
        >
          <Search size={15} aria-hidden style={{ color: 'var(--muted)' }} />
          <input
            className="palette-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search actions, workspace modules, folders, labels..."
            aria-label="Search commands"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={filteredCommands.length > 0}
            aria-controls={listId}
            aria-activedescendant={activeId ?? undefined}
            style={{ color: 'var(--text)' }}
            autoFocus
          />
          <span className="kbd" style={{ borderColor: 'var(--border)', color: 'var(--muted)', background: 'var(--card)' }}>
            Esc
          </span>
        </div>

        <div
          ref={listRef}
          className="palette-list"
          id={listId}
          role="listbox"
          aria-label="Commands"
        >
          {filteredCommands.length === 0 ? (
            <div className="palette-empty" role="status" style={{ color: 'var(--muted)' }}>
              No command matches "{query}".
            </div>
          ) : (
            filteredCommands.map((command, index) => {
              const Icon = command.icon;
              const isSelected = index === selectedIndex;
              const showSectionHeader =
                index === 0 || filteredCommands[index - 1]?.section !== command.section;
              return (
                <React.Fragment key={command.id}>
                  {showSectionHeader ? (
                    <div
                      style={{
                        padding: '6px 10px 4px',
                        fontSize: 10,
                        fontWeight: 700,
                        letterSpacing: '0.08em',
                        textTransform: 'uppercase',
                        color: 'var(--muted)',
                      }}
                    >
                      {command.section}
                    </div>
                  ) : null}
                  <button
                    ref={(el) => {
                      itemRefs.current[index] = el;
                    }}
                    type="button"
                    id={`palette-opt-${command.id}`}
                    role="option"
                    aria-selected={isSelected}
                    tabIndex={-1}
                    className="palette-item"
                    onMouseEnter={() => setSelectedIndex(index)}
                    onClick={() => command.run()}
                    style={{
                      background: isSelected ? 'var(--accent-soft)' : 'transparent',
                      color: isSelected ? 'var(--text)' : 'var(--muted)',
                      border: isSelected ? '1px solid var(--accent-line)' : '1px solid transparent',
                    }}
                  >
                    <Icon
                      size={14}
                      aria-hidden
                      style={{ color: isSelected ? 'var(--accent)' : 'var(--muted)' }}
                    />
                    <span style={{ color: 'var(--text)' }}>{command.label}</span>
                    {command.hint ? (
                      <span
                        className="kbd"
                        style={{
                          borderColor: 'var(--border)',
                          background: 'var(--card-raised)',
                          color: isSelected ? 'var(--accent)' : 'var(--muted)',
                        }}
                      >
                        {command.hint}
                      </span>
                    ) : null}
                  </button>
                </React.Fragment>
              );
            })
          )}
        </div>

        <div
          className="palette-foot"
          style={{
            borderTop: '1px solid var(--border)',
            color: 'var(--muted)',
            alignItems: 'center',
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <ArrowUp size={11} aria-hidden />
            <ArrowDown size={11} aria-hidden />
            Navigate
          </span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <CornerDownLeft size={11} aria-hidden />
            Execute
          </span>
          <span style={{ marginLeft: 'auto' }}>Cmd+K / Ctrl+K toggle</span>
        </div>
      </div>
    </div>
  );
}
