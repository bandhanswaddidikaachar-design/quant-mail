import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  MAX_TRUSTED_SENDERS,
  addTrustedSender,
  canAutoLoadImages,
  isTrustedSender,
  loadTrustedSenders,
  normalizeSenderAddress,
  removeTrustedSender,
  trustedSendersKey,
  type KeyValueStorage,
} from './trusted-image-senders';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

function memoryStorage(initial: Record<string, string> = {}): KeyValueStorage & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    getItem: (key) => (key in data ? (data[key] as string) : null),
    setItem: (key, value) => {
      data[key] = value;
    },
  };
}

const failingStorage = (): KeyValueStorage => ({
  getItem: () => {
    throw new Error('blocked');
  },
  setItem: () => {
    throw new Error('quota');
  },
});

describe('normalizeSenderAddress', () => {
  it('lowercases and trims a plain address', () => {
    expect(normalizeSenderAddress('  News@Example.COM ')).toBe('news@example.com');
  });

  it('rejects anything that is not one bare address', () => {
    for (const value of [
      '', '   ', 'no-at-sign', 'a@b', 'a@@b.com', 'A B <a@b.com>', '"x"@b.com', 'a@b.com, c@d.com', 'a@b.com;c@d.com',
      '<a@b.com>', 'a b@c.com', `${'a'.repeat(250)}@b.com`, null, undefined,
    ]) {
      expect(normalizeSenderAddress(value as string | null | undefined), String(value)).toBeNull();
    }
  });
});

describe('trustedSendersKey', () => {
  it('is scoped per account and absent without one', () => {
    expect(trustedSendersKey('user-1')).toBe('quantmail.trustedImageSenders.user-1');
    expect(trustedSendersKey('user-1')).not.toBe(trustedSendersKey('user-2'));
    expect(trustedSendersKey('')).toBeNull();
    expect(trustedSendersKey('   ')).toBeNull();
    expect(trustedSendersKey(undefined)).toBeNull();
  });
});

describe('trusted sender storage', () => {
  it('starts empty: nobody is trusted by default', () => {
    const storage = memoryStorage();
    expect(loadTrustedSenders(storage, 'user-1').size).toBe(0);
    expect(isTrustedSender(loadTrustedSenders(storage, 'user-1'), 'a@example.com')).toBe(false);
  });

  it('adds a normalized sender and reads it back', () => {
    const storage = memoryStorage();
    const next = addTrustedSender(storage, 'user-1', ' Shop@Example.com ');
    expect([...next]).toEqual(['shop@example.com']);
    expect(isTrustedSender(loadTrustedSenders(storage, 'user-1'), 'SHOP@example.com')).toBe(true);
    expect(JSON.parse(storage.data['quantmail.trustedImageSenders.user-1'] as string)).toEqual(['shop@example.com']);
  });

  it('does not duplicate and keeps other senders', () => {
    const storage = memoryStorage();
    addTrustedSender(storage, 'user-1', 'a@example.com');
    addTrustedSender(storage, 'user-1', 'b@example.com');
    const next = addTrustedSender(storage, 'user-1', 'A@example.com');
    expect([...next].sort()).toEqual(['a@example.com', 'b@example.com']);
  });

  it('never leaks trust between accounts', () => {
    const storage = memoryStorage();
    addTrustedSender(storage, 'user-1', 'a@example.com');
    expect(isTrustedSender(loadTrustedSenders(storage, 'user-2'), 'a@example.com')).toBe(false);
    expect(Object.keys(storage.data)).toEqual(['quantmail.trustedImageSenders.user-1']);
  });

  it('ignores invalid addresses and a missing account without writing', () => {
    const storage = memoryStorage();
    expect(addTrustedSender(storage, 'user-1', 'not an address').size).toBe(0);
    expect(addTrustedSender(storage, 'user-1', 'A B <a@b.com>').size).toBe(0);
    expect(addTrustedSender(storage, '', 'a@example.com').size).toBe(0);
    expect(storage.data).toEqual({});
  });

  it('removes one sender and leaves the rest (undo)', () => {
    const storage = memoryStorage();
    addTrustedSender(storage, 'user-1', 'a@example.com');
    addTrustedSender(storage, 'user-1', 'b@example.com');
    const next = removeTrustedSender(storage, 'user-1', 'A@Example.com');
    expect([...next]).toEqual(['b@example.com']);
    expect(isTrustedSender(loadTrustedSenders(storage, 'user-1'), 'a@example.com')).toBe(false);
  });

  it('drops corrupt or hostile stored data instead of trusting it', () => {
    for (const raw of ['not json', '{"a":1}', '"a@b.com"', '[1,null,{"x":1},"A B <a@b.com>","ok@example.com"]']) {
      const storage = memoryStorage({ 'quantmail.trustedImageSenders.user-1': raw });
      const loaded = loadTrustedSenders(storage, 'user-1');
      expect([...loaded].every((entry) => normalizeSenderAddress(entry) === entry), raw).toBe(true);
    }
    const mixed = memoryStorage({ 'quantmail.trustedImageSenders.user-1': '[1,"A B <a@b.com>","ok@example.com"]' });
    expect([...loadTrustedSenders(mixed, 'user-1')]).toEqual(['ok@example.com']);
  });

  it('caps the list and keeps the newest entries', () => {
    const storage = memoryStorage();
    for (let i = 0; i < MAX_TRUSTED_SENDERS + 5; i += 1) addTrustedSender(storage, 'user-1', `s${i}@example.com`);
    const loaded = loadTrustedSenders(storage, 'user-1');
    expect(loaded.size).toBe(MAX_TRUSTED_SENDERS);
    expect(loaded.has(`s${MAX_TRUSTED_SENDERS + 4}@example.com`)).toBe(true);
    expect(loaded.has('s0@example.com')).toBe(false);
  });

  it('fails closed when storage throws: nothing becomes trusted', () => {
    const storage = failingStorage();
    expect(loadTrustedSenders(storage, 'user-1').size).toBe(0);
    expect(isTrustedSender(addTrustedSender(storage, 'user-1', 'a@example.com'), 'a@example.com')).toBe(false);
    expect(removeTrustedSender(storage, 'user-1', 'a@example.com').size).toBe(0);
  });
});

describe('canAutoLoadImages', () => {
  it('allows ordinary conversations', () => {
    expect(canAutoLoadImages('CLEAN', 3)).toBe(true);
    expect(canAutoLoadImages(undefined, undefined)).toBe(true);
    expect(canAutoLoadImages(null, 44)).toBe(true);
  });

  it('refuses flagged conversations even for a trusted address', () => {
    expect(canAutoLoadImages('PHISHING', 0)).toBe(false);
    expect(canAutoLoadImages('SUSPICIOUS', 0)).toBe(false);
    expect(canAutoLoadImages('CLEAN', 45)).toBe(false);
    expect(canAutoLoadImages('CLEAN', 90)).toBe(false);
  });
});

describe('reader wiring', () => {
  const view = read('../components/ThreadView.tsx');

  it('keeps remote images blocked unless the sender is trusted or the reader tapped Show images', () => {
    expect(view).toContain('const imagesAllowed = autoImages || imagesAllowedFor.has(message.id);');
    expect(view).toContain('isTrustedSender(trustedSenders, message.from.address) &&');
    expect(view).toContain('canAutoLoadImages(thread?.phishingVerdict, thread?.highestPhishingRiskScore);');
    expect(view).toContain('const [trustedSenders, setTrustedSenders] = useState<ReadonlySet<string>>(() => new Set());');
  });

  it('only trusts on an explicit tap, never automatically', () => {
    const calls = view.match(/addTrustedSender\(/g) ?? [];
    expect(calls.length).toBe(1);
    const handler = view.slice(view.indexOf('const trustSender = useCallback('), view.indexOf('const untrustSender = useCallback('));
    expect(handler).toContain('addTrustedSender(storage, ownerId, address)');
    expect(view).toContain('onClick={() => trustSender(message.from.address, message.id)}');
    expect(view).toContain('Always show from {message.from.address}');
  });

  it('offers an undo link and clears manual allowances when trust is removed', () => {
    expect(view).toContain('Stop always showing');
    expect(view).toContain('onClick={() => untrustSender(message.from.address)}');
    const undo = view.slice(view.indexOf('const untrustSender = useCallback('), view.indexOf('useEffect(() => {', view.indexOf('const untrustSender = useCallback(')));
    expect(undo).toContain('removeTrustedSender(storage, ownerId, address)');
    expect(undo).toContain('setImagesAllowedFor(new Set())');
  });

  it('lets both image banners wrap so a long sender address cannot overflow a 390px reader', () => {
    const wrapped = "alignItems: 'center', flexWrap: 'wrap', gap: 8, margin: '6px 0', fontSize: 12, color: 'var(--text)', overflowWrap: 'anywhere'";
    expect(view.split(wrapped).length - 1).toBe(2);
    const blocked = view.indexOf('className="msg-images-blocked"');
    const trusted = view.indexOf('className="msg-images-trusted"');
    expect(view.indexOf(wrapped, blocked)).toBeGreaterThan(blocked);
    expect(view.indexOf(wrapped, trusted)).toBeGreaterThan(trusted);
  });

  it('scopes trust to the signed-in account and reloads it when the account changes', () => {
    expect(view).toContain('const ownerId = getOwnerId();');
    expect(view).toContain('loadTrustedSenders(storage, ownerId)');
    expect(view).toContain('}, [ownerId]);');
  });

  it('does not touch the sanitizer, the CSP or the sandbox', () => {
    expect(view).toContain('blockRemoteImages: !allowRemoteImages');
    expect(view).toContain("img-src cid: data:${allowRemoteImages ? ' https: http:' : ''}");
    expect(view).toContain('sandbox="allow-popups allow-same-origin"');
    expect(read('./html-sanitizer.ts')).not.toContain('trusted-image-senders');
    expect(read('./html-sanitizer.ts')).not.toMatch(/trustedSenders|isTrustedSender/);
  });
});
