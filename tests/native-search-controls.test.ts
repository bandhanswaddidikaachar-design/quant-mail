import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const pill = read('../apps/mobile/src/components/SearchPill.tsx');
const bar = read('../apps/mobile/src/components/ModuleSearchBar.tsx');
const count = (text: string, needle: string | RegExp) =>
  typeof needle === 'string' ? text.split(needle).length - 1 : (text.match(needle) ?? []).length;

describe('SearchPill narrow-screen and text-scale layout', () => {
  it('keeps one input and the exact search / clear / Quanty contract', () => {
    expect(count(pill, '<TextInput')).toBe(1);
    expect(pill).toContain('accessibilityLabel="Search mail, events, people and files"');
    expect(pill).toContain('accessibilityLabel="Clear search"');
    expect(pill).toContain('returnKeyType="search"');
    expect(pill).toContain('{trailing ? <View style={styles.trailing}>{trailing}</View> : null}');
    // Clear button remains a 44x44 target.
    expect(pill).toMatch(/iconButton: \{[^}]*width: 44,[^}]*height: 44,/s);
  });

  it('lets the pill grow with scaled text instead of clipping at a fixed 48pt height', () => {
    expect(pill).toMatch(/pill: \{[^}]*minHeight: 48,[^}]*paddingVertical: spacing\.xxs,/s);
    expect(pill).not.toMatch(/pill: \{[^}]*\n\s*height: 48,/s);
    expect(pill).toMatch(/input: \{[^}]*minHeight: 44,[^}]*paddingVertical: spacing\.xxs,/s);
    expect(pill).toContain("textAlignVertical=\"center\"");
  });

  it('never shrinks the clear or trailing controls on narrow widths', () => {
    expect(pill).toMatch(/iconButton: \{[^}]*flexShrink: 0,/s);
    expect(pill).toMatch(/trailing: \{[^}]*flexShrink: 0,/s);
  });
});

describe('ModuleSearchBar safe-area and touch layout', () => {
  it('keeps the real horizontal safe-area insets and a non-shrinking 56pt action button', () => {
    expect(bar).toContain('left: Math.max(spacing.md, insets.left),');
    expect(bar).toContain('right: Math.max(spacing.md, insets.right),');
    expect(bar).toMatch(/action: \{\s*width: 56,\s*height: 56,\s*flexShrink: 0,/s);
    expect(bar).not.toMatch(/row: \{[^}]*left: spacing\.md,/s);
  });

  it('still renders exactly one SearchPill inside the scrolling chrome row', () => {
    expect(count(bar, '<SearchPill')).toBe(1);
    expect(bar).toContain("import { SearchPill } from './SearchPill';");
    expect(bar).toContain('pointerEvents={chromeHidden && !locked ? \'none\' : \'box-none\'}');
    expect(bar).toContain('bottom: tabBarHeight + spacing.md,');
  });
});
