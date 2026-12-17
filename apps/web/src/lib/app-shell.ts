/**
 * Shared contract between the suite shell (MailApp: top bar + app rail) and the
 * module apps rendered in its main area (Calendar, People, Files).
 */
import type { ComposePrefill } from '@/components/ComposeModal';
import type { NotifyKind } from '@/components/ThreadView';

export type SuiteModule = 'mail' | 'calendar' | 'people' | 'files';

export const SUITE_MODULES: readonly SuiteModule[] = ['mail', 'calendar', 'people', 'files'];

export interface EcosystemApp {
  id: 'quanty' | 'quantgit' | 'quantzing' | 'quantcooks';
  label: string;
  href: string;
  keywords: string[];
}

export const QUANTOS_ECOSYSTEM: readonly EcosystemApp[] = [
  {
    id: 'quanty',
    label: 'Quanty AI',
    href: 'https://quanty.quantrinity.in',
    keywords: ['quanty', 'ai', 'assistant', 'quantos', 'open'],
  },
  {
    id: 'quantgit',
    label: 'QuantGit',
    href: 'https://git.quantrinity.in',
    keywords: ['quantgit', 'git', 'code', 'repos', 'quantos', 'open'],
  },
  {
    id: 'quantzing',
    label: 'QuantZing',
    href: 'https://quantzing.quantrinity.in',
    keywords: ['quantzing', 'zing', 'social', 'quantos', 'open'],
  },
  {
    id: 'quantcooks',
    label: 'QuantCooks',
    href: 'https://cooks.quantrinity.in',
    keywords: ['quantcooks', 'cooks', 'recipes', 'quantos', 'open'],
  },
];

/** An item picked in the top-bar search that a module should open once it is showing. */
export type SuiteTarget =
  | { kind: 'mail'; threadId: string }
  | { kind: 'event'; id: string; calendarId: string; start: string; title: string }
  | { kind: 'person'; id: string; name: string }
  | { kind: 'file'; id: string; name: string };

export interface SuiteAppProps {
  /** Item to open on arrival (from suite search). The module calls `onTargetHandled` once it has acted on it. */
  target?: SuiteTarget | null;
  onTargetHandled?: () => void;
  /** Signed-in mailbox address (account email or handle@quantmail.in). */
  ownerEmail: string;
  /** Display name of the signed-in user, when known. */
  userName?: string;
  /** Opens the shared compose window (e.g. "Email attendees", "Send email" on a contact, "Share file"). */
  onCompose?: (prefill: ComposePrefill) => void;
  /** Shared toast. */
  onNotify?: (message: string, kind?: NotifyKind) => void;
  /** Switches the suite to another module (e.g. People -> Mail search for a contact). */
  onNavigate?: (module: SuiteModule, options?: { query?: string }) => void;
}
