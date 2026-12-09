import { describe, expect, it } from 'vitest';
import {
  base64urlToBuffer,
  bufferToBase64url,
  isPasskeyCancelled,
  serializeAssertion,
  toCreationOptions,
  toRequestOptions,
} from './webauthn';

const bytes = (b: ArrayBuffer) => Array.from(new Uint8Array(b));

describe('base64url', () => {
  it('round-trips bytes without padding', () => {
    const input = Uint8Array.of(0xfb, 0xff, 0xbf, 0x00, 0x01);
    const encoded = bufferToBase64url(input);
    expect(encoded).toBe('-_-_AAE');
    expect(bytes(base64urlToBuffer(encoded))).toEqual(Array.from(input));
  });

  it('encodes a view without leaking the rest of its buffer', () => {
    const backing = Uint8Array.of(1, 2, 3, 4);
    expect(bufferToBase64url(backing.subarray(1, 3))).toBe(bufferToBase64url(Uint8Array.of(2, 3)));
  });

  it('rejects standard base64 and padding', () => {
    expect(() => base64urlToBuffer('a+b/')).toThrow(TypeError);
    expect(() => base64urlToBuffer('AQ==')).toThrow(TypeError);
  });
});

describe('options conversion', () => {
  it('decodes creation options', () => {
    const options = toCreationOptions({
      rp: { id: 'quantmail.in', name: 'QuantMail' },
      user: { id: 'AQID', name: 'alice@quantmail.in', displayName: 'Alice' },
      challenge: 'BAUG',
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      excludeCredentials: [{ type: 'public-key', id: 'BwgJ', transports: ['internal'] }],
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });
    expect(bytes(options.user.id as ArrayBuffer)).toEqual([1, 2, 3]);
    expect(bytes(options.challenge as ArrayBuffer)).toEqual([4, 5, 6]);
    expect(bytes(options.excludeCredentials![0]!.id as ArrayBuffer)).toEqual([7, 8, 9]);
    expect(options.attestation).toBe('none');
  });

  it('decodes request options and defaults to required user verification', () => {
    const options = toRequestOptions({ challenge: 'BAUG', rpId: 'quantmail.in', allowCredentials: [] });
    expect(bytes(options.challenge as ArrayBuffer)).toEqual([4, 5, 6]);
    expect(options.userVerification).toBe('required');
    expect(options.allowCredentials).toEqual([]);
  });
});

describe('serializeAssertion', () => {
  it('encodes every field and drops an empty user handle', () => {
    const fake = {
      id: 'AQID',
      rawId: Uint8Array.of(1, 2, 3).buffer,
      type: 'public-key',
      authenticatorAttachment: 'platform',
      getClientExtensionResults: () => ({}),
      response: {
        clientDataJSON: Uint8Array.of(1).buffer,
        authenticatorData: Uint8Array.of(2).buffer,
        signature: Uint8Array.of(3).buffer,
        userHandle: new ArrayBuffer(0),
      },
    } as unknown as PublicKeyCredential;
    const json = serializeAssertion(fake);
    expect(json).toEqual({
      id: 'AQID',
      rawId: 'AQID',
      type: 'public-key',
      response: { clientDataJSON: 'AQ', authenticatorData: 'Ag', signature: 'Aw' },
      clientExtensionResults: {},
      authenticatorAttachment: 'platform',
    });
  });
});

describe('isPasskeyCancelled', () => {
  it('recognises cancel and abort errors only', () => {
    expect(isPasskeyCancelled(new DOMException('x', 'NotAllowedError'))).toBe(true);
    expect(isPasskeyCancelled(new DOMException('x', 'AbortError'))).toBe(true);
    expect(isPasskeyCancelled(new DOMException('x', 'SecurityError'))).toBe(false);
    expect(isPasskeyCancelled(new Error('x'))).toBe(false);
  });
});
