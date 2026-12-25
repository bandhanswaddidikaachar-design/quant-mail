import type { RootStackParamList } from '../types';

interface DetailNavigator {
  <K extends 'ThreadDetail' | 'EventDetail' | 'FileViewer' | 'ContactDetail'>(screen: K, params: RootStackParamList[K]): void;
  (screen: 'Compose', params?: RootStackParamList['Compose']): void;
}

export interface MailNavigator extends DetailNavigator {
  (screen: 'Search', params: { query: string }): void;
  (screen: 'Settings'): void;
}

export interface ThreadNavigator extends DetailNavigator {
  (screen: 'MainTabs', params: NonNullable<RootStackParamList['MainTabs']>): void;
}

type Origin =
  | { screen: 'Mail'; navigate: MailNavigator; subjectFor: (id: string) => string | undefined }
  | { screen: 'ThreadDetail'; navigate: ThreadNavigator; threadId: string };

/**
 * Route params for opening a saved draft. Only the ids travel: ComposeScreen loads the draft
 * (GET /v1/mail/drafts/:id) and saves back with PATCH, so a stale list row can never overwrite it.
 */
export function draftComposeParams(draft: { draftId: string; accountId: string }): NonNullable<RootStackParamList['Compose']> {
  return { draftId: draft.draftId, accountId: draft.accountId };
}

/** Search and Settings are sibling tabs from Mail, but nested destinations from a stack detail. */
export function quantyNavigation(origin: Origin, onClose: () => void, accountId?: string) {
  const navigate: DetailNavigator = origin.navigate;
  const onOpenSearch = (query: string) => {
    onClose();
    if (origin.screen === 'Mail') origin.navigate('Search', { query });
    else origin.navigate('MainTabs', { screen: 'Search', params: { query } });
  };
  return {
    accountId,
    onClose,
    onOpenSearch,
    onApplySearch: onOpenSearch,
    onOpenSettings() {
      onClose();
      if (origin.screen === 'Mail') origin.navigate('Settings');
      else origin.navigate('MainTabs', { screen: 'Settings' });
    },
    onOpenThread(threadId: string) {
      onClose();
      if (origin.screen === 'ThreadDetail' && origin.threadId === threadId) return;
      const subject = origin.screen === 'Mail' ? origin.subjectFor(threadId) ?? '' : '';
      navigate('ThreadDetail', { threadId, subject });
    },
    onOpenCompose(params?: RootStackParamList['Compose']) {
      onClose();
      // Keep the exact reply headers and file ids supplied by Quanty, not a detached draft.
      navigate('Compose', params);
    },
    onOpenEvent(eventId: string, occurrenceStart?: string) {
      onClose();
      navigate('EventDetail', { eventId, occurrenceStart });
    },
    onOpenFile(fileId: string) {
      onClose();
      navigate('FileViewer', { fileId });
    },
    onOpenPerson(contactId: string) {
      onClose();
      navigate('ContactDetail', { contactId });
    },
  };
}
