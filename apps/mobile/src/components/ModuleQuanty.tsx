/**
 * QuantMail Mobile - Quanty for Calendar, People and Files (Wave 66 phase 2).
 * Each of those screens hosts the same QuantyChatModal sheet locally, so the pill's Quanty button
 * opens it in place instead of switching the user to the Mail tab. Routes mirror quanty-navigation:
 * detail screens are stack routes, Search and Settings are reached through MainTabs.
 */
import React, { useState } from 'react';
import { QuantyChatModal } from './QuantyChatModal';
import { QuantyPillButton } from './QuantyPillButton';

type Navigate = (screen: string, params?: unknown) => void;

export interface ModuleQuanty {
  /** The ✦ button for the search pill's trailing slot. */
  button: React.ReactNode;
  /** The sheet itself; render it once at the end of the screen. */
  sheet: React.ReactNode;
  open: boolean;
}

export function useModuleQuanty(navigation: { navigate: Navigate } | undefined): ModuleQuanty {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  const go = (screen: string, params?: unknown) => {
    close();
    navigation?.navigate(screen, params);
  };
  const button = <QuantyPillButton onPress={() => setOpen(true)} />;
  const sheet = (
    <QuantyChatModal
      visible={open}
      onClose={close}
      onOpenThread={(threadId) => go('ThreadDetail', { threadId, subject: '' })}
      onOpenCompose={(params) => go('Compose', params)}
      onOpenEvent={(eventId, occurrenceStart) => go('EventDetail', { eventId, occurrenceStart })}
      onOpenFile={(fileId) => go('FileViewer', { fileId })}
      onOpenPerson={(contactId) => go('ContactDetail', { contactId })}
      onOpenSettings={() => go('MainTabs', { screen: 'Settings' })}
      onOpenSearch={(query) => go('MainTabs', { screen: 'Search', params: { query } })}
      onApplySearch={(query) => go('MainTabs', { screen: 'Search', params: { query } })}
    />
  );
  return { button, sheet, open };
}
