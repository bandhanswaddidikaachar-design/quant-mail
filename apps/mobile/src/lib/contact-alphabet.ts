/**
 * Alphabetical contact grouping for the People list. Pure (no React Native imports) so vitest can load it.
 *
 * Contact names may start with accents ("Émile") or non-Latin scripts. Accents are folded to their base
 * letter so they sort and label with the same letter, and everything without an A-Z leading letter goes
 * into one trailing "#" group (#927).
 */
export interface AlphabetContact {
  id: string;
  displayName?: string | null;
  emails?: readonly { address?: string | null }[];
}

export function contactSortKey(contact: AlphabetContact): string {
  const raw = (contact.displayName || contact.emails?.[0]?.address || '').trim();
  return raw.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase();
}

export function contactLetter(contact: AlphabetContact): string {
  const first = contactSortKey(contact).charAt(0).toUpperCase();
  return /^[A-Z]$/.test(first) ? first : '#';
}

/**
 * Sorts contacts by folded name with the "#" group last. Used for both the favorites row and the A-Z list.
 */
export function sortedContacts<T extends AlphabetContact>(contacts: readonly T[]): T[] {
  return [...contacts].sort((a, b) => {
    const la = contactLetter(a);
    const lb = contactLetter(b);
    if (la !== lb) {
      if (la === '#') return 1;
      if (lb === '#') return -1;
      return la < lb ? -1 : 1;
    }
    return contactSortKey(a).localeCompare(contactSortKey(b));
  });
}

export interface ContactSection<T> {
  letter: string;
  contacts: T[];
}

export function groupContacts<T extends AlphabetContact>(contacts: readonly T[]): ContactSection<T>[] {
  const sections: ContactSection<T>[] = [];
  for (const contact of sortedContacts(contacts)) {
    const letter = contactLetter(contact);
    const last = sections[sections.length - 1];
    if (last && last.letter === letter) last.contacts.push(contact);
    else sections.push({ letter, contacts: [contact] });
  }
  return sections;
}
