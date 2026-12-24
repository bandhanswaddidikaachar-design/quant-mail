/**
 * QuantMail Mobile - People API (contract: People API in qm-engines-contract.md).
 */

import { apiClient } from './api-client';

import type { ContactAddress, ContactEmail, ContactPhone } from './contact-types';
export type { ContactAddress, ContactEmail, ContactPhone, EmailType, PhoneType } from './contact-types';

export interface Contact {
  id: string;
  displayName: string;
  givenName?: string;
  surname?: string;
  nickname?: string;
  company?: string;
  jobTitle?: string;
  department?: string;
  emails: ContactEmail[];
  phones: ContactPhone[];
  addresses: ContactAddress[];
  birthday?: string;
  website?: string;
  notes?: string;
  categories: string[];
  favorite: boolean;
  hasPhoto: boolean;
  initials: string;
  updatedAt?: string;
}

export interface ContactCategory {
  name: string;
  color?: string;
  count: number;
}

/** Writable fields. On PATCH `null` clears an optional text field. */
export interface ContactInput {
  displayName?: string | null;
  givenName?: string | null;
  surname?: string | null;
  nickname?: string | null;
  company?: string | null;
  jobTitle?: string | null;
  department?: string | null;
  emails?: ContactEmail[];
  phones?: ContactPhone[];
  addresses?: ContactAddress[];
  birthday?: string | null;
  website?: string | null;
  notes?: string | null;
  categories?: string[];
  favorite?: boolean;
}

export interface ContactQuery {
  q?: string;
  favorite?: boolean;
  category?: string;
}

const PAGE_SIZE = 100;
const MAX_PAGES = 10;

/** Loads every page of /v1/people (up to 1000 contacts) for a query. */
export async function listAllContacts(query: ContactQuery = {}): Promise<Contact[]> {
  const out: Contact[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const res = await apiClient.call<{ contacts?: Contact[]; nextCursor?: string }>('/v1/people', {
      params: {
        q: query.q?.trim() || undefined,
        favorite: query.favorite ? true : undefined,
        category: query.category || undefined,
        limit: PAGE_SIZE,
        cursor,
      },
    });
    out.push(...(res?.contacts ?? []));
    cursor = res?.nextCursor;
    if (!cursor) break;
  }
  return out;
}

export async function getContact(id: string): Promise<Contact> {
  const res = await apiClient.call<{ contact: Contact }>(`/v1/people/${encodeURIComponent(id)}`);
  return res.contact;
}

export async function createContact(body: ContactInput): Promise<Contact> {
  const res = await apiClient.call<{ contact: Contact }>('/v1/people', { method: 'POST', body });
  notifyPeopleChanged();
  return res.contact;
}

export async function updateContact(id: string, body: ContactInput): Promise<Contact> {
  const res = await apiClient.call<{ contact: Contact }>(`/v1/people/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body,
  });
  notifyPeopleChanged();
  return res.contact;
}

export async function deleteContact(id: string): Promise<void> {
  await apiClient.call<void>(`/v1/people/${encodeURIComponent(id)}`, { method: 'DELETE' });
  notifyPeopleChanged();
}

export async function listCategories(): Promise<ContactCategory[]> {
  const res = await apiClient.call<{ categories?: ContactCategory[] }>('/v1/people/categories');
  return res?.categories ?? [];
}

export async function uploadContactPhoto(id: string, dataUrl: string): Promise<void> {
  await apiClient.call<unknown>(`/v1/people/${encodeURIComponent(id)}/photo`, {
    method: 'PUT',
    body: { dataUrl },
  });
  notifyPeopleChanged();
}

export async function deleteContactPhoto(id: string): Promise<void> {
  await apiClient.call<unknown>(`/v1/people/${encodeURIComponent(id)}/photo`, { method: 'DELETE' });
  notifyPeopleChanged();
}

export async function createCategory(name: string, color: string): Promise<void> {
  await apiClient.call<unknown>('/v1/people/categories', { method: 'POST', body: { name, color } });
}

/** Frequent correspondents who are not saved contacts yet. */
export async function listPeopleSuggestions(q = '', limit = 10): Promise<ContactSuggestion[]> {
  const res = await apiClient.call<{ suggestions?: ContactSuggestion[]; contacts?: ContactSuggestion[] }>(
    '/v1/people/suggestions',
    { params: { q: q.trim() || undefined, limit } }
  );
  return (res?.suggestions ?? res?.contacts ?? []).filter((c) => !!c?.email);
}

export interface AuthedImageSource {
  uri: string;
  headers: Record<string, string>;
}

/** Image source for a contact photo, with the session token so `<Image>` can fetch it. */
export async function contactPhotoSource(id: string, version?: string): Promise<AuthedImageSource> {
  const base = await apiClient.getBaseUrl();
  const token = await apiClient.getAuthToken();
  const url = new URL(`/v1/people/${encodeURIComponent(id)}/photo`, base);
  if (version) url.searchParams.set('v', version);
  return { uri: url.toString(), headers: token ? { Authorization: `Bearer ${token}` } : {} };
}

export interface ContactSuggestion {
  email: string;
  name?: string;
}

/** Ranked recipients for attendee autocomplete (saved contacts first). */
export async function suggestContacts(q: string, limit = 6): Promise<ContactSuggestion[]> {
  const res = await apiClient.call<{ contacts?: ContactSuggestion[] }>('/v1/contacts', {
    params: { q: q.trim() || undefined, limit },
  });
  return (res?.contacts ?? []).filter((c) => !!c.email);
}

const listeners = new Set<() => void>();

export function onPeopleChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function notifyPeopleChanged(): void {
  listeners.forEach((listener) => {
    try {
      listener();
    } catch {
      // Ignore subscriber failures.
    }
  });
}
