import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  endsWithCommittableSeparator,
  hasSendableRecipient,
  parseRecipients,
  pendingAddresses,
} from '../apps/mobile/src/lib/compose-header.js';

// Same rule as apps/mobile/src/lib/mail-utils.ts isValidEmail (that module imports react-native).
const isValid = (value: string): boolean => /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]{2,}$/.test(value.trim());

const source = (path: string): string =>
  readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

describe('pasted recipients with display names', () => {
  it('reduces a contact copy to one address', () => {
    expect(parseRecipients('Jane Doe <jane@x.com>')).toEqual(['jane@x.com']);
    expect(parseRecipients('  Jane   Doe  < jane@x.com >  ')).toEqual(['jane@x.com']);
    expect(parseRecipients('<jane@x.com>')).toEqual(['jane@x.com']);
    expect(parseRecipients('Jane<jane@x.com>')).toEqual(['jane@x.com']);
  });

  it('keeps commas and semicolons inside quoted names', () => {
    expect(parseRecipients('"Doe, Jane" <jane@x.com>, "Roe; Sam" <sam@x.com>')).toEqual(['jane@x.com', 'sam@x.com']);
    expect(parseRecipients('"Jane \\"JD\\" Doe" <jane@x.com>')).toEqual(['jane@x.com']);
  });

  it('handles mixed lists, comments, mailto and the same address as name', () => {
    expect(parseRecipients('Jane Doe <jane@x.com>; bob@x.com\nSam <sam@x.com>')).toEqual([
      'jane@x.com', 'bob@x.com', 'sam@x.com',
    ]);
    expect(parseRecipients('jane@x.com (Jane Doe)')).toEqual(['jane@x.com']);
    expect(parseRecipients('mailto:jane@x.com')).toEqual(['jane@x.com']);
    expect(parseRecipients('Jane <mailto:jane@x.com>')).toEqual(['jane@x.com']);
    expect(parseRecipients('jane@x.com <jane@x.com>')).toEqual(['jane@x.com']);
    expect(parseRecipients("'jane@x.com' <jane@x.com>")).toEqual(['jane@x.com']);
  });

  it('keeps a different bare address that was missing its comma', () => {
    expect(parseRecipients('a@x.com Jane <jane@x.com>')).toEqual(['a@x.com', 'jane@x.com']);
  });

  it('produces only valid addresses for well-formed pastes', () => {
    for (const raw of ['Jane Doe <jane@x.com>', '"Doe, Jane" <jane@x.com>', 'jane@x.com (J)']) {
      const parsed = parseRecipients(raw);
      expect(parsed).toHaveLength(1);
      expect(parsed.every(isValid)).toBe(true);
      expect(parsed[0]).not.toMatch(/[<>"]/);
    }
  });
});

describe('existing plain-address behavior', () => {
  it('splits on commas, semicolons and whitespace as before', () => {
    expect(parseRecipients('a@x.io; b@x.io , c@x.io\n')).toEqual(['a@x.io', 'b@x.io', 'c@x.io']);
    expect(parseRecipients('a@x.io b@x.io')).toEqual(['a@x.io', 'b@x.io']);
    expect(parseRecipients(',,; ')).toEqual([]);
    expect(parseRecipients('')).toEqual([]);
    expect(parseRecipients(undefined)).toEqual([]);
    expect(parseRecipients(null)).toEqual([]);
  });
});

describe('malformed input is kept, not dropped', () => {
  it('returns unrecognised words so the field can flag them', () => {
    expect(parseRecipients('alex')).toEqual(['alex']);
    expect(parseRecipients('Jane Doe')).toEqual(['Jane', 'Doe']);
    expect(parseRecipients('oops@')).toEqual(['oops@']);
    expect(parseRecipients('"Jane"')).toEqual(['"Jane"']);
    expect(parseRecipients('(note)')).toEqual(['(note)']);
  });

  it('keeps unclosed brackets and quotes as text', () => {
    expect(parseRecipients('Jane <jane@x.com')).toEqual(['Jane', 'jane@x.com']);
    expect(parseRecipients('Jane <')).toEqual(['Jane']);
    expect(parseRecipients('"Doe, Jane <jane@x.com>')).toEqual(['"Doe', 'jane@x.com']);
    expect(parseRecipients('Jane <> bob@x.com')).toEqual(['Jane', 'bob@x.com']);
  });

  it('does not turn a broken angle address into a valid one', () => {
    const parsed = parseRecipients('Jane <jane@>');
    expect(parsed).toEqual(['jane@']);
    expect(parsed.some(isValid)).toBe(false);
  });

  it('never adds recipients from mailto parameters', () => {
    expect(parseRecipients('mailto:jane@x.com?subject=Hi&cc=a@x.com,b@x.com')).toEqual(['jane@x.com']);
    expect(parseRecipients('Jane <mailto:jane@x.com?bcc=evil@x.com>')).toEqual(['jane@x.com']);
    expect(parseRecipients('mailto:jane%40x.com')).toEqual(['jane@x.com']);
    expect(parseRecipients('mailto:%E0%A4%A')).toEqual(['%E0%A4%A']);
  });

  it('never adds recipients from quoted or angled mailto parameters', () => {
    expect(parseRecipients('mailto:jane@x.com?subject=Hi&cc="evil@x.com"')).toEqual(['jane@x.com']);
    expect(parseRecipients('mailto:jane@x.com?subject=Hi&cc=<evil@x.com>')).toEqual(['jane@x.com']);
    expect(parseRecipients('mailto:jane@x.com#cc=evil@x.com, bob@x.com')).toEqual(['jane@x.com', 'bob@x.com']);
    expect(parseRecipients('Jane <mailto:jane@x.com?cc="evil@x.com">, bob@x.com')).toEqual(['jane@x.com', 'bob@x.com']);
    expect(parseRecipients('mailto:jane@x.com?cc=a@x.com bob@x.com')).toEqual(['jane@x.com', 'bob@x.com']);
  });

  it('keeps malformed bare words before <address> as invalid entries, never as valid ones', () => {
    expect(parseRecipients('a@ <b@x.com>')).toEqual(['a@', 'b@x.com']);
    expect(parseRecipients('not@an@addr <b@x.com>')).toEqual(['not@an@addr', 'b@x.com']);
    expect(parseRecipients('a@ <b@x.com>').filter(isValid)).toEqual(['b@x.com']);
    expect(parseRecipients('not@an@addr <b@x.com>').filter(isValid)).toEqual(['b@x.com']);
    // A quoted display name that looks like an address is only a name.
    expect(parseRecipients('"evil@x.com" <jane@x.com>')).toEqual(['jane@x.com']);
  });

  it('does not add a comment address or a display-name word as a recipient', () => {
    expect(parseRecipients('jane@x.com (old: sam@x.com)')).toEqual(['jane@x.com']);
    expect(parseRecipients('Jane Doe <jane@x.com>').filter(isValid)).toEqual(['jane@x.com']);
  });

  it('never takes a recipient from inside an unclosed comment', () => {
    expect(parseRecipients('a@x.com (bob@y.com')).toEqual(['a@x.com']);
    expect(parseRecipients('a@x.com (Jane, bob@y.com')).toEqual(['a@x.com']);
    expect(parseRecipients('a@x.com (Jane (JD, bob@y.com)')).toEqual(['a@x.com']);
    expect(parseRecipients('(bob@y.com')).toEqual([]);
    expect(parseRecipients('(bob@y.com)')).toEqual([]);
    // The unclosed comment ends at the line break; the next line is parsed normally.
    expect(parseRecipients('a@x.com (Jane, bob@y.com\nsam@x.com')).toEqual(['a@x.com', 'sam@x.com']);
    expect(parseRecipients('(note')).toEqual(['(note']);
    expect(parseRecipients('(note)')).toEqual(['(note)']);
  });

  it('omitted separators keep each distinct address, as plain lists always did', () => {
    expect(parseRecipients('a@x.com b@x.com')).toEqual(['a@x.com', 'b@x.com']);
    expect(parseRecipients('Jane <jane@x.com> Sam <sam@x.com>')).toEqual(['jane@x.com', 'sam@x.com']);
  });
});

describe('commit while typing', () => {
  it('commits at a separator outside quotes and angle brackets', () => {
    expect(endsWithCommittableSeparator('a@x.io,')).toBe(true);
    expect(endsWithCommittableSeparator('a@x.io ')).toBe(true);
    expect(endsWithCommittableSeparator('Jane <jane@x.com>, ')).toBe(true);
    expect(endsWithCommittableSeparator('"Doe, Jane" <jane@x.com>;')).toBe(true);
  });

  it('waits while a quoted name or angle address is open', () => {
    expect(endsWithCommittableSeparator('"Doe, ')).toBe(false);
    expect(endsWithCommittableSeparator('Jane <jane@x.com ')).toBe(false);
    expect(endsWithCommittableSeparator('a@x.io')).toBe(false);
    expect(endsWithCommittableSeparator('  ')).toBe(false);
  });

  it('waits while a (comment) is open', () => {
    expect(endsWithCommittableSeparator('a@x.com (Jane, ')).toBe(false);
    expect(endsWithCommittableSeparator('a@x.com (Jane (JD), ')).toBe(false);
    expect(endsWithCommittableSeparator('a@x.com (Jane, Doe), ')).toBe(true);
    expect(parseRecipients('a@x.com (Jane, Doe), ')).toEqual(['a@x.com']);
  });
});

describe('recipient field wiring', () => {
  const field = source('../apps/mobile/src/components/compose/RecipientField.tsx');
  const screen = source('../apps/mobile/src/screens/ComposeScreen.tsx');

  it('uses the shared parser for commits and for every composer caller', () => {
    expect(field).toContain("import { endsWithCommittableSeparator, parseRecipients } from '../../lib/compose-header';");
    expect(field).toMatch(/export function splitAddresses\(raw: string\): string\[\] \{\s*return parseRecipients\(raw\);/);
    expect(field).toContain('if (endsWithCommittableSeparator(text)) {');
    expect(field).toMatch(/const commit = \(raw: string\): void => \{\s*const parts = splitAddresses\(raw\);/);
    // Send, autosave snapshot and unsaved checks all go through splitAddresses.
    expect(screen).toContain("import { RecipientField, splitAddresses, uniqueAddresses } from '../components/compose/RecipientField';");
    expect(screen).toContain('const finalTo = uniqueAddresses([...to, ...splitAddresses(toInput)]);');
  });

  it('keeps the parser free of react-native', () => {
    expect(source('../apps/mobile/src/lib/compose-header.ts')).not.toMatch(/from 'react-native'/);
  });

  it('drives Send availability from the same parser', () => {
    expect(source('../apps/mobile/src/lib/compose-header.ts')).toMatch(
      /export function pendingAddresses\(raw: string \| null \| undefined\): string\[\] \{\s*return parseRecipients\(raw\);/,
    );
    expect(pendingAddresses('Jane Doe <jane@x.com>')).toEqual(['jane@x.com']);
    expect(hasSendableRecipient([], '"Doe, Jane" <jane@x.com>', isValid)).toBe(true);
    expect(hasSendableRecipient([], 'Jane Doe', isValid)).toBe(false);
  });
});
