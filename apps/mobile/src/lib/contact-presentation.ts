/**
 * QuantMail Mobile - pure contact presentation helpers (no React Native imports so they can be unit tested).
 */
import type { ContactAddress, ContactEmail, ContactPhone } from './contact-types';

export interface ContactDraftSnapshotInput {
  givenName?: string | null;
  surname?: string | null;
  nickname?: string | null;
  company?: string | null;
  jobTitle?: string | null;
  department?: string | null;
  emails?: ContactEmail[] | null;
  phones?: ContactPhone[] | null;
  address?: ContactAddress | null;
  birthday?: string | null;
  website?: string | null;
  notes?: string | null;
  categories?: string[] | null;
  newCategory?: string | null;
  favorite?: boolean | null;
  photo?: 'pending' | 'remove' | null;
}

/**
 * Canonical form of everything ContactEditor can save. Two drafts are the same edit
 * when their snapshots match: whitespace save() trims, blank rows save() drops and an
 * all-blank address save() omits do not count as changes.
 */
export function contactDraftSnapshot(draft: ContactDraftSnapshotInput): string {
  const text = (value: string | null | undefined): string => (value ?? '').trim();
  const emails = (draft.emails ?? [])
    .map((email) => ({ type: email.type, address: text(email.address) }))
    .filter((email) => !!email.address);
  const phones = (draft.phones ?? [])
    .map((phone) => ({ type: phone.type, number: text(phone.number) }))
    .filter((phone) => !!phone.number);
  const address = draft.address
    ? {
        type: draft.address.type,
        street: text(draft.address.street),
        city: text(draft.address.city),
        region: text(draft.address.region),
        postalCode: text(draft.address.postalCode),
        country: text(draft.address.country),
      }
    : null;
  const hasAddress =
    !!address && [address.street, address.city, address.region, address.postalCode, address.country].some(Boolean);
  return JSON.stringify({
    givenName: text(draft.givenName),
    surname: text(draft.surname),
    nickname: text(draft.nickname),
    company: text(draft.company),
    jobTitle: text(draft.jobTitle),
    department: text(draft.department),
    emails,
    phones,
    address: hasAddress ? address : null,
    birthday: text(draft.birthday),
    website: text(draft.website),
    notes: text(draft.notes),
    newCategory: text(draft.newCategory),
    categories: (draft.categories ?? [])
      .map((category) => category.trim())
      .filter(Boolean)
      .sort(),
    favorite: !!draft.favorite,
    photo: draft.photo ?? null,
  });
}

export interface FavoriteActionState {
  /** Visible label under the star quick action. */
  text: string;
  /** Accessibility label describing what tapping the control does. */
  accessibilityLabel: string;
}

/** Favorite quick action label for both hero button and header star. */
export function favoriteActionState(favorite: boolean): FavoriteActionState {
  return favorite
    ? { text: 'Favorited', accessibilityLabel: 'Remove from favorites' }
    : { text: 'Favorite', accessibilityLabel: 'Add to favorites' };
}

export interface ContactFavoriteLike {
  id: string;
  favorite: boolean;
}

/**
 * A contact may be rendered or acted on only when it belongs to the route's current contactId.
 * This guards both the one render before the reset effect runs and a failed load for a new id.
 */
export function isContactForRoute<T extends { id: string }>(
  contact: T | null | undefined,
  contactId: string | null | undefined
): contact is T {
  return !!contact && !!contactId && contact.id === contactId;
}

/** Apply a favorite value to the current contact only; null input stays null. */
export function setContactFavorite<T extends ContactFavoriteLike>(current: T, id: string, favorite: boolean): T;
export function setContactFavorite<T extends ContactFavoriteLike>(
  current: T | null,
  id: string,
  favorite: boolean
): T | null;
export function setContactFavorite<T extends ContactFavoriteLike>(
  current: T | null,
  id: string,
  favorite: boolean
): T | null {
  return current && current.id === id ? { ...current, favorite } : current;
}

/**
 * Revert one failed toggle only when the latest contact is still the same id and still holds
 * the optimistic value from this request, so fresh fields and newer toggles are never clobbered.
 */
export function rollbackContactFavorite<T extends ContactFavoriteLike>(current: T, id: string, expected: boolean, previous: boolean): T;
export function rollbackContactFavorite<T extends ContactFavoriteLike>(
  current: T | null,
  id: string,
  expected: boolean,
  previous: boolean
): T | null;
export function rollbackContactFavorite<T extends ContactFavoriteLike>(
  current: T | null,
  id: string,
  expected: boolean,
  previous: boolean
): T | null {
  return current && current.id === id && current.favorite === expected
    ? { ...current, favorite: previous }
    : current;
}

/** Merge a server refresh while preserving a local favorite that is pending or changed during the load. */
export function mergeContactRefresh<T extends ContactFavoriteLike>(
  current: T | null,
  fresh: T,
  preserveFavorite: boolean
): T {
  return preserveFavorite && current && current.id === fresh.id
    ? { ...fresh, favorite: current.favorite }
    : fresh;
}

/** True when a load overlapped a favorite toggle (pending now/at start or any toggle generation since). */
export function shouldPreserveLocalFavorite(
  pendingAtStart: boolean,
  generationAtStart: number,
  generationNow: number,
  pendingNow: boolean
): boolean {
  return pendingAtStart || generationAtStart !== generationNow || pendingNow;
}
