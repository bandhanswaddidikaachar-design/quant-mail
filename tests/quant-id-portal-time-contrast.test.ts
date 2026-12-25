import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  renderAccountPortalPage,
  unixSecondsToMs,
  type AccountPortalDeps,
  type PortalSession,
} from '../src/quant-id/account-portal.js';

// 2026-01-11 00:00:00 UTC in unix seconds.
const SESSION_SECONDS = 1_768_089_600;

function channel(hex: string): number {
  const value = parseInt(hex, 16) / 255;
  return value <= 0.03928 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
}

function luminance(hex: string): number {
  const h = hex.replace('#', '');
  return 0.2126 * channel(h.slice(0, 2)) + 0.7152 * channel(h.slice(2, 4)) + 0.0722 * channel(h.slice(4, 6));
}

function contrastRatio(fg: string, bg: string): number {
  const [light, dark] = [luminance(fg), luminance(bg)].sort((a, b) => b - a) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}

describe('QuantID portal timestamps', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'quantid-portal-time-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('converts unix seconds to milliseconds', () => {
    expect(unixSecondsToMs(SESSION_SECONDS)).toBe(1_768_089_600_000);
    expect(unixSecondsToMs(Number.NaN)).toBe(0);
  });

  it('renders session times as dates, not 1970, when the store supplies seconds', () => {
    const sessions: PortalSession[] = [
      {
        id: 'sess_a',
        label: 'Chrome on Windows',
        createdAt: unixSecondsToMs(SESSION_SECONDS),
        lastSeenAt: unixSecondsToMs(SESSION_SECONDS + 3600),
        kind: 'browser',
        current: true,
      },
    ];
    const deps = {
      dataDir: dir,
      listSessions: () => sessions,
    } as unknown as AccountPortalDeps;
    const html = renderAccountPortalPage({
      account: { id: 'usr_time', email: 'alice@quantmail.in', handle: 'alice', displayName: 'Alice' },
      tab: 'devices',
      deps,
      csrfToken: 'test-csrf',
      avatarRev: 0,
    });
    expect(html).toContain('Signed in 2026-01-11 00:00 UTC');
    expect(html).toContain('Last seen 2026-01-11 01:00 UTC');
    expect(html).not.toContain('1970-01-21');
  });

  it('gives the profile avatar initials at least 4.5:1 contrast', () => {
    const deps = { dataDir: dir } as unknown as AccountPortalDeps;
    const html = renderAccountPortalPage({
      account: { id: 'usr_contrast', email: 'alice@quantmail.in', handle: 'alice', displayName: 'Alice Baker' },
      tab: 'profile',
      deps,
      csrfToken: 'test-csrf',
      avatarRev: 0,
    });
    const rule = /\.avatar-fallback\{([^}]*)\}/.exec(html)?.[1] ?? '';
    const background = /(?:^|;)\s*background:\s*(#[0-9A-Fa-f]{6})\s*;/.exec(rule)?.[1];
    const color = /(?:^|[;\s{])color:\s*(#[0-9A-Fa-f]{6})\s*;/.exec(rule)?.[1];
    expect(background).toBeDefined();
    expect(color).toBeDefined();
    expect(contrastRatio(color ?? '#000000', background ?? '#ffffff')).toBeGreaterThanOrEqual(4.5);
    expect(html).toContain('<span class="avatar-fallback" aria-hidden="true">AB</span>');
  });
});
