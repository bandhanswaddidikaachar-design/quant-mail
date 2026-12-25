import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BOTTOM_SCRIM_BANDS, headerCaptionLines, inboxChromeLockedVisible, INBOX_CHROME_RETRACTS } from '../apps/mobile/src/lib/inbox-chrome.js';
import {
  createMobileScrollChromeState,
  stepMobileScrollChrome,
} from '../apps/mobile/src/lib/scroll-chrome-core.js';

const inbox = readFileSync(new URL('../apps/mobile/src/screens/InboxScreen.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

describe('Inbox chrome stays visible while the list scrolls', () => {
  it('the policy never retracts and keeps chrome locked visible for every overlay state', () => {
    expect(INBOX_CHROME_RETRACTS).toBe(false);
    expect(inboxChromeLockedVisible(false)).toBe(true);
    expect(inboxChromeLockedVisible(true)).toBe(true);
  });

  it('a long downward scroll with the Inbox lock never hides chrome, while an unlocked list would', () => {
    const sizes = { contentHeight: 5000, layoutHeight: 800 };
    let unlocked = createMobileScrollChromeState();
    let locked = createMobileScrollChromeState();
    let now = 1000;
    for (let y = 60; y <= 1200; y += 40) {
      now += 50;
      unlocked = stepMobileScrollChrome(unlocked, y, { ...sizes, now });
      locked = stepMobileScrollChrome(locked, y, { ...sizes, now, lockedVisible: inboxChromeLockedVisible(false) });
      expect(locked.hidden).toBe(false);
    }
    // Control: the same scroll does hide chrome without the lock, so the test can fail.
    expect(unlocked.hidden).toBe(true);
  });

  it('InboxScreen passes the policy to useTabScrollChrome and keeps its other scroll wiring', () => {
    expect(inbox).toContain("import { BOTTOM_SCRIM_BANDS, headerCaptionLines, inboxChromeLockedVisible } from '../lib/inbox-chrome';");
    expect(inbox).toContain('useTabScrollChrome(inboxChromeLockedVisible(chromeLocked), scope);');
    expect(inbox).not.toContain('useTabScrollChrome(chromeLocked, scope)');
    // Chrome never retracts here, so the list carries no per-frame JS scroll handlers.
    expect(inbox).not.toContain('{...scrollHandlers}');
    expect(inbox).not.toContain('const scrollHandlers');
    // Pull-to-refresh, header offset and clearance for the pill and tab bar are unchanged.
    expect(inbox).toContain('progressViewOffset={headerHeight}');
    expect(inbox).toContain('const bottomClearance = tabBarHeight + barHeight + 2 * spacing.md + keyboardLift;');
    expect(inbox).toContain("contentContainerStyle={{ paddingTop: headerHeight, paddingBottom: searchActive ? 0 : bottomClearance }}");
  });
});

describe('header caption', () => {
  it('keeps one line when email and status fit', () => {
    expect(headerCaptionLines(430, 'a@b.co', 'Updated just now')).toEqual(['a@b.co \u00b7 Updated just now']);
  });

  it('moves the status to its own line instead of cutting it, on narrow screens or long addresses', () => {
    const email = 'someone.with.a.long.name@quantrinity.example';
    expect(headerCaptionLines(360, email, 'Updated just now')).toEqual([email, 'Updated just now']);
    expect(headerCaptionLines(280, 'a@b.co', 'Updated 59 min ago')).toEqual(['a@b.co', 'Updated 59 min ago']);
  });

  it('shows only the email without a status, and never returns an empty line list', () => {
    expect(headerCaptionLines(360, 'a@b.co', null)).toEqual(['a@b.co']);
    expect(headerCaptionLines(0, 'a@b.co', 'Offline').length).toBeGreaterThan(0);
  });

  it('is wired to the header and renders one Text per line', () => {
    expect(inbox).toContain('headerCaptionLines(');
    expect(inbox).toContain("rn.Dimensions.get('window').width");
    expect(inbox).toMatch(/\)\.map\(\(line, index\) => \(\s*<Text key=\{index\} style=\{styles\.accountCaption\} numberOfLines=\{1\}>/);
  });
});

describe('bottom scrim behind the Search pill and Compose button', () => {
  it('bands cover the full height, get denser toward the bottom and stay below fully opaque', () => {
    const total = BOTTOM_SCRIM_BANDS.reduce((sum, band) => sum + band.heightShare, 0);
    expect(total).toBeCloseTo(1, 5);
    for (let i = 1; i < BOTTOM_SCRIM_BANDS.length; i++) {
      expect(BOTTOM_SCRIM_BANDS[i]!.opacity).toBeGreaterThan(BOTTOM_SCRIM_BANDS[i - 1]!.opacity);
    }
    expect(Math.max(...BOTTOM_SCRIM_BANDS.map((band) => band.opacity))).toBeLessThanOrEqual(1);
  });

  it('is decorative: ignores touches, hidden from screen readers, above the list and under the pill', () => {
    const start = inbox.indexOf('BOTTOM_SCRIM_BANDS.map');
    const block = inbox.slice(inbox.lastIndexOf('<View', start - 400), start + 300);
    expect(block).toContain('pointerEvents="none"');
    expect(block).toContain('accessibilityElementsHidden');
    expect(block).toContain('importantForAccessibility="no-hide-descendants"');
    expect(block).toContain('zIndex: 9');
    expect(inbox).toContain('zIndex: 10,'); // bottomBar (pill and Compose) stays above the scrim
    expect(block).toContain('colors.background');
    expect(inbox).toContain('{!isSelectionMode && !searchActive ? (');
  });
});

describe('row flag toggle', () => {
  const card = readFileSync(new URL('../apps/mobile/src/components/ThreadCard.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

  it('keeps its 44pt target and uses the readable muted token for the unflagged outline', () => {
    expect(card).toMatch(/starToggle: \{\s*minWidth: 44,\s*minHeight: 44,/);
    expect(card).toContain('color={thread.flagged ? colors.flag : colors.muted}');
    expect(card).not.toContain('colors.textDisabled');
  });
});
