import { describe, expect, it } from 'vitest';
import {
  autoReplyFormDirty,
  autoReplyFormFromPrefs,
  AutoReplyForm,
  externalMessageUnused,
  fromLocalText,
  toLocalText,
  validateAutoReplyForm,
} from '../apps/mobile/src/lib/auto-reply-form.js';

const base: AutoReplyForm = {
  enabled: true,
  useRange: false,
  startText: '',
  endText: '',
  internalMessage: 'Away',
  externalMessage: '',
  audience: 'none',
};

describe('auto-reply dates (#948 secondary)', () => {
  it('accepts real dates and round-trips them in local time', () => {
    const iso = fromLocalText('2025-03-01 09:30');
    expect(typeof iso).toBe('string');
    expect(toLocalText(iso as string)).toBe('2025-03-01 09:30');
    expect(toLocalText(fromLocalText('2024-02-29') as string)).toBe('2024-02-29 00:00');
  });

  it('rejects dates that would silently roll over', () => {
    expect(fromLocalText('2025-02-31')).toBeUndefined();
    expect(fromLocalText('2025-02-29')).toBeUndefined();
    expect(fromLocalText('2025-13-01')).toBeUndefined();
    expect(fromLocalText('2025-00-10')).toBeUndefined();
    expect(fromLocalText('2025-04-31 10:00')).toBeUndefined();
    expect(fromLocalText('2025-05-01 24:00')).toBeUndefined();
    expect(fromLocalText('2025-05-01 10:60')).toBeUndefined();
    expect(fromLocalText('May 1')).toBeUndefined();
  });

  it('treats blank as no bound', () => {
    expect(fromLocalText('   ')).toBeNull();
  });

  it('blocks save on an impossible date with a field-specific message', () => {
    const r = validateAutoReplyForm({ ...base, useRange: true, startText: '2025-02-31', endText: '' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/start time/);
    const r2 = validateAutoReplyForm({ ...base, useRange: true, startText: '', endText: '2025-13-01' });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error).toMatch(/end time/);
  });

  it('still requires end after start', () => {
    const r = validateAutoReplyForm({ ...base, useRange: true, startText: '2025-03-02', endText: '2025-03-01' });
    expect(r).toEqual({ ok: false, error: 'The end time must be after the start time.' });
  });
});

describe('auto-reply audience vs messages (#948)', () => {
  it('rejects an outside-only message while the audience is "No one outside"', () => {
    const r = validateAutoReplyForm({ ...base, internalMessage: '', externalMessage: 'Out of office', audience: 'none' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/No one outside/);
  });

  it('accepts the outside-only message once an outside audience is chosen', () => {
    for (const audience of ['contacts', 'all'] as const) {
      const r = validateAutoReplyForm({ ...base, internalMessage: '', externalMessage: 'Out of office', audience });
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.value.externalAudience).toBe(audience);
    }
  });

  it('allows saving the outside draft when replies are off, and keeps both messages as typed', () => {
    const r = validateAutoReplyForm({
      ...base,
      enabled: false,
      internalMessage: '',
      externalMessage: '  Kept text ',
      audience: 'none',
    });
    expect(r).toEqual({
      ok: true,
      value: {
        enabled: false,
        start: null,
        end: null,
        internalMessage: '',
        externalMessage: '  Kept text ',
        externalAudience: 'none',
      },
    });
  });

  it('keeps an unused outside message when an internal one exists (not dropped on save)', () => {
    const r = validateAutoReplyForm({ ...base, externalMessage: 'Later', audience: 'none' });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.externalMessage).toBe('Later');
  });

  it('still requires some message when enabled', () => {
    const r = validateAutoReplyForm({ ...base, internalMessage: ' ', externalMessage: '' });
    expect(r).toEqual({ ok: false, error: 'Write a reply message before turning automatic replies on.' });
  });

  it('flags the outside message as unused only for "none"', () => {
    expect(externalMessageUnused('none')).toBe(true);
    expect(externalMessageUnused('contacts')).toBe(false);
    expect(externalMessageUnused('all')).toBe(false);
  });

  it('saves only keys the server validator accepts', () => {
    const r = validateAutoReplyForm({ ...base, useRange: true, startText: '2025-03-01', endText: '2025-03-05 17:00' });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(Object.keys(r.value).sort()).toEqual(
        ['enabled', 'end', 'externalAudience', 'externalMessage', 'internalMessage', 'start'].sort(),
      );
    }
  });
});

describe('auto-reply form baseline and dirty state', () => {
  it('reads prefs defensively, defaulting the audience to none', () => {
    expect(autoReplyFormFromPrefs(undefined)).toEqual({
      enabled: false,
      useRange: false,
      startText: '',
      endText: '',
      internalMessage: '',
      externalMessage: '',
      audience: 'none',
    });
    const fromServer = autoReplyFormFromPrefs({ enabled: true, internalMessage: 'A', externalMessage: 'B', externalAudience: 'all' });
    expect(fromServer.audience).toBe('all');
    expect(fromServer.useRange).toBe(false);
  });

  it('is dirty after any edit and clean after reverting it', () => {
    const initial = autoReplyFormFromPrefs({ enabled: true, internalMessage: 'A', externalMessage: '', externalAudience: 'none' });
    expect(autoReplyFormDirty(initial, { ...initial })).toBe(false);
    expect(autoReplyFormDirty(initial, { ...initial, audience: 'all' })).toBe(true);
    expect(autoReplyFormDirty(initial, { ...initial, useRange: true })).toBe(true);
    expect(autoReplyFormDirty(initial, { ...initial, externalMessage: 'x' })).toBe(true);
    const edited = { ...initial, audience: 'all' as const };
    expect(autoReplyFormDirty(initial, { ...edited, audience: 'none' })).toBe(false);
  });
});
