import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  bodyAfterQuote,
  bodyWithSignature,
  ccBlockStartsOpen,
  collapsedAddressSummary,
  signatureSeed,
  composeTitle,
  hasSendableRecipient,
  pendingAddresses,
} from '../apps/mobile/src/lib/compose-header.js';

// Same rule as apps/mobile/src/lib/mail-utils.ts isValidEmail (that module imports react-native).
const isValid = (value: string): boolean => /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]{2,}$/.test(value.trim());

const source = (path: string): string =>
  readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

describe('compose header title', () => {
  it('shows the typed subject, collapsing whitespace', () => {
    expect(composeTitle('  Quarterly   plan\n', 'new')).toBe('Quarterly plan');
    expect(composeTitle('Re: Lunch', 'reply')).toBe('Re: Lunch');
  });

  it('falls back to a label for the compose mode', () => {
    expect(composeTitle('', 'new')).toBe('New Message');
    expect(composeTitle('   ', 'reply')).toBe('Reply');
    expect(composeTitle(undefined, 'replyAll')).toBe('Reply');
    expect(composeTitle(null, 'forward')).toBe('Forward');
  });
});

describe('send availability', () => {
  it('needs at least one valid To address', () => {
    expect(hasSendableRecipient([], '', isValid)).toBe(false);
    expect(hasSendableRecipient([], '   ', isValid)).toBe(false);
    expect(hasSendableRecipient([], 'alex', isValid)).toBe(false);
    expect(hasSendableRecipient(['not-an-address'], '', isValid)).toBe(false);
  });

  it('accepts committed chips or text still in the field', () => {
    expect(hasSendableRecipient(['sam@example.com'], '', isValid)).toBe(true);
    expect(hasSendableRecipient([], 'sam@example.com', isValid)).toBe(true);
    expect(hasSendableRecipient([], 'bad, sam@example.com', isValid)).toBe(true);
  });

  it('stays enabled for mixed input so send() can name the invalid address', () => {
    expect(hasSendableRecipient(['oops@'], 'sam@example.com', isValid)).toBe(true);
  });

  it('splits pending text like RecipientField does', () => {
    expect(pendingAddresses('a@x.io; b@x.io , c@x.io\n')).toEqual(['a@x.io', 'b@x.io', 'c@x.io']);
    expect(pendingAddresses('"Doe, Jane" <jane@x.io>, Sam <sam@x.io>')).toEqual(['jane@x.io', 'sam@x.io']);
    expect(pendingAddresses(undefined)).toEqual([]);
  });
});

describe('collapsed Cc/Bcc/From row', () => {
  it('opens when Cc or Bcc already hold addresses', () => {
    expect(ccBlockStartsOpen([], [])).toBe(false);
    expect(ccBlockStartsOpen(undefined)).toBe(false);
    expect(ccBlockStartsOpen(['a@x.io'])).toBe(true);
    expect(ccBlockStartsOpen([], ['b@x.io'])).toBe(true);
  });

  it('summarizes the real From account', () => {
    expect(collapsedAddressSummary('me@quantmail.app')).toBe('Cc/Bcc, From: me@quantmail.app');
    expect(collapsedAddressSummary('  ')).toBe('Cc/Bcc, From');
    expect(collapsedAddressSummary(null)).toBe('Cc/Bcc, From');
  });
});

describe('signature in new messages', () => {
  const seed = '\n\n-- \nAlex\n';
  const quote = '\nOn Mon, Sam wrote:\n> hi';

  it('seeds only when explicitly enabled and non-empty', () => {
    expect(signatureSeed(' Alex ', true)).toBe(seed);
    expect(signatureSeed('Alex', undefined)).toBe('');
    expect(signatureSeed('Alex', false)).toBe('');
    expect(signatureSeed('   ', true)).toBe('');
    expect(signatureSeed(null, true)).toBe('');
  });

  it('fills an empty body once and never repeats', () => {
    expect(bodyWithSignature('', seed, '')).toBe(seed);
    expect(bodyWithSignature(seed, seed, '')).toBe(seed);
    expect(bodyWithSignature('', '', '')).toBe('');
  });

  it('never overwrites typed or prefilled text', () => {
    expect(bodyWithSignature('Hello', seed, '')).toBe('Hello');
    expect(bodyWithSignature('Hello', seed, quote)).toBe('Hello');
  });

  it('puts the signature above a reply quote in either load order', () => {
    // Quote first, then signature.
    expect(bodyWithSignature(quote, seed, quote)).toBe(`${seed}${quote}`);
    // Signature first, then quote.
    expect(bodyAfterQuote(seed, seed, quote)).toBe(`${seed}${quote}`);
    expect(bodyAfterQuote('', '', quote)).toBe(quote);
    // The user typed below the signature before the quote arrived: leave it.
    expect(bodyAfterQuote(`${seed}typed`, seed, quote)).toBeNull();
    expect(bodyAfterQuote('typed', '', quote)).toBeNull();
  });
});

describe('compose header source guards', () => {
  const screen = source('../apps/mobile/src/screens/ComposeScreen.tsx');

  it('drives Send from a valid recipient and announces the disabled state', () => {
    expect(screen).toContain('hasSendableRecipient(to, toInput, isValidEmail)');
    expect(screen).toMatch(/const canSend = [^;]*hasRecipient;/);
    expect(screen).toContain('accessibilityState={{ disabled: !canSend, busy: sending }}');
    expect(screen).toContain("'Add a valid recipient to send'");
  });

  it('titles the header and keeps the draft status visible', () => {
    expect(screen).toContain('composeTitle(subject, composeMode)');
    expect(screen).toContain('accessibilityRole="header"');
    expect(screen).toContain('{statusLabel}');
  });

  it('folds Cc, Bcc and From into one row and opens the real account list', () => {
    expect(screen).toContain('collapsedAddressSummary(activeAccount?.email ?? null)');
    expect(screen).toContain('Show Cc, Bcc and From');
    expect(screen).toContain('onPress={() => setAccountMenuOpen(true)}');
    expect(screen).toContain('{accounts.map((account) => {');
    expect(screen).not.toContain('styles.ccToggle');
    // The From row appears once: inside the expanded block only.
    expect(screen.match(/<Text style=\{styles\.fromLabel\}>From<\/Text>/g)).toHaveLength(1);
  });

  it('never hides Cc or Bcc while they hold an address', () => {
    expect(screen).toContain('cc.length === 0 && bcc.length === 0 && !ccInput.trim() && !bccInput.trim()');
  });

  it('does not seed the signature into reopened drafts or file replies, and does not mark the draft dirty', () => {
    const prefs = screen.slice(screen.indexOf('readCachedPrefs()'), screen.indexOf('const insertSignature'));
    expect(prefs).toContain('signatureSeed(text, prefs.signatureEnabled)');
    expect(prefs).toContain('!params.draftId && !params.fileIds?.length');
    expect(prefs).toContain('setBody((prev) => bodyWithSignature(prev, seed, hydratedQuote.current))');
    expect(prefs).not.toContain('touch()');
    expect(screen).toContain('setBody((prev) => bodyAfterQuote(prev, seed, quoted) ?? prev)');
    // The toolbar re-insert button is kept.
    expect(screen).toContain('accessibilityLabel="Insert signature"');
  });

  it('keeps address rows at the 44pt minimum', () => {
    expect(screen).toMatch(/addressRow: \{\s*minHeight: MIN_TOUCH_TARGET,/);
  });
});
