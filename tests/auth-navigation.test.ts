import { describe, expect, it } from 'vitest';
import * as web from '../apps/web/src/lib/auth-navigation.js';
import * as native from '../apps/mobile/src/lib/auth-navigation.js';

const BLANK = { origin: 'identifier', signinIdentifier: '', recoveryIdentifier: '' } as const;

describe('identifier rules (web and native share the same behavior)', () => {
  for (const [name, mod] of [
    ['web', web],
    ['native', native],
  ] as const) {
    describe(name, () => {
      it('rejects blank, spaced and lone @ input', () => {
        for (const value of ['', '   ', '@', ' @ ', 'two words', '@@', 'a@', '@x@y.test', 'a@b@c']) {
          expect(mod.isUsableIdentifier(value), JSON.stringify(value)).toBe(false);
          expect(mod.identityLabel(value), JSON.stringify(value)).toBe('');
        }
      });

      it('formats handles and addresses without doubling the domain', () => {
        expect(mod.identityLabel('Rosa')).toBe('rosa@quantmail.in');
        expect(mod.identityLabel('  @Rosa ')).toBe('rosa@quantmail.in');
        expect(mod.identityLabel('rosa@quantmail.in')).toBe('rosa@quantmail.in');
        expect(mod.identityLabel('Person@Example.test')).toBe('person@example.test');
      });

      it('treats the same account typed two ways as one identity', () => {
        expect(mod.sameIdentity('rosa', '@rosa')).toBe(true);
        expect(mod.sameIdentity('rosa', 'ROSA@quantmail.in')).toBe(true);
        expect(mod.sameIdentity('rosa', 'una')).toBe(false);
        expect(mod.sameIdentity('', '')).toBe(false);
      });

      it('keeps very long identifiers usable', () => {
        const long = `${'a'.repeat(200)}@example.test`;
        expect(mod.isUsableIdentifier(long)).toBe(true);
        expect(mod.identityLabel(long)).toBe(long);
      });
    });
  }
});

describe('web recovery navigation', () => {
  it('goes back to the address step when recovery opened from an empty address field', () => {
    const ctx = { ...BLANK };
    expect(web.previousStep('forgot-id', ctx)).toBe('signin-id');
    expect(web.recoveryExit(ctx)).toEqual({ step: 'signin-id', identifier: '' });
  });

  it('goes back to the address step when the page opened straight on recovery', () => {
    const ctx = { origin: 'direct', signinIdentifier: '', recoveryIdentifier: 'rosa' } as const;
    expect(web.previousStep('forgot-id', ctx)).toBe('signin-id');
  });

  it('returns to the password step only for the same account', () => {
    const same = { origin: 'password', signinIdentifier: 'rosa', recoveryIdentifier: 'Rosa@quantmail.in' } as const;
    expect(web.previousStep('forgot-id', same)).toBe('signin-password');
    expect(web.recoveryExit(same)).toEqual({ step: 'signin-password', identifier: 'rosa' });
  });

  it('never sends a different or blank recovery address to the password step', () => {
    const edited = { origin: 'password', signinIdentifier: 'rosa', recoveryIdentifier: 'una' } as const;
    expect(web.recoveryExit(edited)).toEqual({ step: 'signin-id', identifier: 'una' });
    const blank = { origin: 'password', signinIdentifier: 'rosa', recoveryIdentifier: '  ' } as const;
    expect(web.recoveryExit(blank)).toEqual({ step: 'signin-id', identifier: 'rosa' });
  });

  it('opened from the address step stays on the address step with the recovery text', () => {
    const ctx = { origin: 'identifier', signinIdentifier: 'rosa', recoveryIdentifier: 'rosa' } as const;
    expect(web.recoveryExit(ctx)).toEqual({ step: 'signin-id', identifier: 'rosa' });
  });

  it('walks back from the code step to the recovery address step, and the rest of the flow stays linear', () => {
    expect(web.previousStep('reset-password', BLANK)).toBe('forgot-id');
    expect(web.previousStep('signin-password', BLANK)).toBe('signin-id');
    expect(web.previousStep('signin-totp', BLANK)).toBe('signin-password');
    expect(web.previousStep('signin-id', BLANK)).toBe('welcome');
    expect(web.previousStep('welcome', BLANK)).toBeUndefined();
    expect(web.previousStep('su-password', BLANK)).toBe('su-name');
    expect(web.previousStep('su-done', BLANK)).toBeUndefined();
  });
});

describe('native recovery navigation', () => {
  it('goes back to the address step when recovery opened from an empty address field', () => {
    expect(native.previousStep('reset-id', BLANK)).toBe('signin-id');
  });

  it('returns to the password step only for the same account', () => {
    const same = { origin: 'password', signinIdentifier: '@rosa', recoveryIdentifier: 'rosa' } as const;
    expect(native.previousStep('reset-id', same)).toBe('signin-password');
    const edited = { origin: 'password', signinIdentifier: 'rosa', recoveryIdentifier: 'una@example.test' } as const;
    expect(native.recoveryExit(edited)).toEqual({ step: 'signin-id', identifier: 'una@example.test' });
  });

  it('walks back from the code step to the recovery address step and keeps signup separate', () => {
    expect(native.previousStep('reset-code', BLANK)).toBe('reset-id');
    expect(native.previousStep('signin-totp', BLANK)).toBe('signin-password');
    expect(native.previousStep('su-code', BLANK)).toBe('su-email');
    expect(native.previousStep('welcome', BLANK)).toBeUndefined();
  });
});

describe('recovery request guard (web and native)', () => {
  for (const [name, mod] of [
    ['web', web],
    ['native', native],
  ] as const) {
    describe(name, () => {
      it('rejects a missing, non-string, empty or whitespace request id', () => {
        for (const bad of [undefined, null, 42, {}, [], '', '   ', '\t\n']) {
          expect(mod.recoveryRequest('rosa', bad), JSON.stringify(bad)).toBeNull();
        }
      });

      it('rejects a blank or unusable identifier even with a valid request id', () => {
        for (const bad of ['', '   ', '@', 'two words']) {
          expect(mod.recoveryRequest(bad, 'req_123'), JSON.stringify(bad)).toBeNull();
        }
      });

      it('binds the trimmed identifier and keeps the opaque request id exactly as received', () => {
        expect(mod.recoveryRequest('  rosa@example.test ', 'Req_AbC-123')).toEqual({
          identifier: 'rosa@example.test',
          resetId: 'Req_AbC-123',
        });
        expect(mod.recoveryRequest('rosa', ' padded ')).toEqual({ identifier: 'rosa', resetId: ' padded ' });
      });
    });
  }
});
