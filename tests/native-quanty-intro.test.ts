import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { snapHeights } from '../apps/mobile/src/lib/quanty-sheet.js';

const modal = readFileSync(
  new URL('../apps/mobile/src/components/QuantyChatModal.tsx', import.meta.url),
  'utf8',
).replace(/\r\n/g, '\n');

function sliceBetween(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  if (from < 0 || to < 0) throw new Error(`could not find block: ${start}`);
  return source.slice(from, to);
}

describe('native Quanty half-sheet intro', () => {
  it('measures the body and switches to the compact welcome on short viewports', () => {
    const body = sliceBetween(modal, '<ScrollView\n        ref={scrollRef}', '</ScrollView>');
    expect(body).toContain('onLayout=');
    expect(body).toContain('setBodyHeight(');
    expect(modal).toMatch(/const compactWelcome = !hasTurns && bodyHeight > 0 && bodyHeight < COMPACT_WELCOME_HEIGHT;/);
    // Compact mode hides only the decorative badge; title and hint stay intact.
    expect(body).toMatch(/\{compactWelcome \? null : \(\s*<View style=\{styles\.welcomeBadge\}>/);
    expect(body).toContain('Ask Quanty anything about your mail');
    expect(body).toContain("'Summarize threads, find unread items, copy OTPs, or draft emails in seconds.'");
  });

  it('lays out starters in a compact two-column grid that still fits 44pt targets', () => {
    expect(modal).toMatch(/promptGridCompact:\s*\{[^}]*flexDirection: 'row'[^}]*flexWrap: 'wrap'/s);
    expect(modal).toMatch(/promptChipCompact:\s*\{[^}]*flexGrow: 1[^}]*flexBasis: '46%'/s);
    const baseChip = sliceBetween(modal, 'promptChip: {', 'promptChipCompact:');
    expect(baseChip).toContain('minHeight: 44');
    expect(modal).toMatch(/welcomeCompact:\s*\{[^}]*paddingTop: 0/s);
    // The body stays scrollable for large fonts and very short windows.
    expect(modal).toContain('keyboardShouldPersistTaps="handled"');
  });

  it('disables pending starter prompts while a request is in flight', () => {
    const starters = sliceBetween(modal, '{prompts.map((prompt) => (', '))}');
    expect(starters).toContain('disabled={sending}');
    expect(starters).toContain('accessibilityState={{ disabled: sending }}');
    expect(starters).toMatch(/sending && styles\.disabled/);
    expect(starters).toContain('onPress={() => void sendPrompt(prompt)}');
  });

  it('keeps real safe-area side and composer padding without double top inset', () => {
    // QuantySheet already places the sheet top at insetTop + FULL_TOP_GAP (8) at full snap.
    const heights = snapHeights({ windowHeight: 800, insetTop: 47 });
    expect(heights.full).toBe(800 - 47 - 8);
    expect(heights.half).toBeLessThanOrEqual(heights.full);
    // So the header must not add pad.headerTop on top of the sheet's own inset.
    expect(modal).not.toMatch(/paddingTop:\s*pad\.headerTop/);
    expect(modal).toContain('paddingTop: spacing.xs, paddingLeft: pad.side.left, paddingRight: pad.side.right');
    expect(modal).toContain('paddingBottom: pad.composerBottom, paddingLeft: pad.side.left, paddingRight: pad.side.right');
  });

  it('preserves real services, actions and markdown rendering', () => {
    for (const marker of [
      'chatWithQuanty(',
      "apiClient.call<unknown>('/mcp'",
      'Clipboard.setStringAsync(',
      '<QuantyMarkdown',
      'accessibilityLabel="Close Quanty"',
      'accessibilityLabel="New chat"',
      'accessibilityLabel="Message Quanty"',
      'accessibilityLabel="Send message to Quanty"',
      'accessibilityLabel="Stop"',
      'accessibilityLabel="Retry"',
      'onOpenCompose',
      'onOpenSettings',
      'onOpenThread',
    ]) {
      expect(modal).toContain(marker);
    }
  });
});
