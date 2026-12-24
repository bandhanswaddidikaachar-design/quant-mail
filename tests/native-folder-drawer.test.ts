import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = (path: string): string =>
  readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const drawerSource = source('../apps/mobile/src/components/FolderDrawer.tsx');

const styleBlock = (name: string): string => {
  const match = drawerSource.match(new RegExp(`${name}:\\s*\\{([^}]*)\\}`));
  return match?.[1] ?? '';
};

describe('FolderDrawer safe-area insets', () => {
  it('uses real safe-area insets instead of the fixed top constant', () => {
    expect(drawerSource).toContain("import { useSafeAreaInsets } from 'react-native-safe-area-context';");
    expect(drawerSource).toContain('const insets = useSafeAreaInsets();');
    expect(drawerSource).not.toContain('spacing.quad');
    expect(styleBlock('drawer')).not.toMatch(/paddingTop:/);
    expect(drawerSource).toContain('paddingTop: insets.top + spacing.md');
  });

  it('clears the bottom navigation and landscape left cutout with insets', () => {
    expect(drawerSource).toContain('paddingBottom: insets.bottom');
    expect(drawerSource).toContain('paddingLeft: insets.left');
  });
});

describe('FolderDrawer focus and modal isolation', () => {
  it('traps modal accessibility and exposes the escape gesture', () => {
    expect(drawerSource).toContain('accessibilityViewIsModal');
    expect(drawerSource).toContain('onAccessibilityEscape={close}');
    expect(drawerSource).toContain('onRequestClose={close}');
  });

  it('keeps the inert backdrop out of the accessibility tree', () => {
    expect(drawerSource).toMatch(/style=\{styles\.backdrop\}\s+activeOpacity=\{1\}\s+accessible=\{false\}\s+importantForAccessibility="no"/);
    expect(drawerSource).not.toContain('accessibilityLabel="Close folder drawer"');
  });

  it('announces the drawer heading and the account-row long press', () => {
    expect(drawerSource).toMatch(/<Text style=\{styles\.brand\}[^>]*accessibilityRole="header"/);
    expect(drawerSource).toContain("accessibilityHint={onOpenSettings ? 'Long press to open Settings' : undefined}");
  });
});

describe('FolderDrawer close/settings touch separation', () => {
  it('exposes the 44pt minimum touch target constant', () => {
    expect(drawerSource).toContain('const MIN_TOUCH_TARGET = 44;');
  });

  it('sizes both brand-row controls to distinct 44pt boxes without overlapping hitSlop', () => {
    const button = styleBlock('brandButton');
    expect(button).toMatch(/width:\s*MIN_TOUCH_TARGET/);
    expect(button).toMatch(/height:\s*MIN_TOUCH_TARGET/);
    expect(styleBlock('brandActions')).toContain('gap: spacing.base');
    expect(drawerSource).not.toContain('hitSlop');
    expect(drawerSource.match(/style=\{styles\.brandButton\}/g)).toHaveLength(2);
  });

  it('renders a real close icon instead of the tiny x glyph', () => {
    expect(drawerSource).toContain('  X,\n} from \'lucide-react-native\';');
    expect(drawerSource).toContain('<X size={22} color={colors.textSecondary} />');
    expect(drawerSource).not.toContain('styles.close');
    expect(drawerSource).not.toContain('>x</Text>');
    expect(drawerSource).toContain('accessibilityLabel="Close drawer"');
    expect(drawerSource).toContain('accessibilityLabel="Settings"');
  });

  it('gives the inline retry action a 44pt target', () => {
    const retry = styleBlock('retryButton');
    expect(retry).toMatch(/minHeight:\s*MIN_TOUCH_TARGET/);
    expect(retry).toMatch(/minWidth:\s*MIN_TOUCH_TARGET/);
    expect(drawerSource).toContain('style={styles.retryButton}');
  });
});

describe('FolderDrawer behavior retained', () => {
  it('keeps the folder order, account switching, settings handoff and retry wiring', () => {
    for (const folder of ['INBOX', 'SENT', 'DRAFTS', 'SNOOZED', 'SCHEDULED', 'ARCHIVE', 'SPAM', 'TRASH']) {
      expect(drawerSource).toContain(`  ${folder}: { label:`);
    }
    expect(drawerSource).toContain('accessibilityLabel={`Switch to ${account.email}`}');
    expect(drawerSource).toContain('onLongPress={onOpenSettings ? openSettings : undefined}');
    expect(drawerSource).toContain('onPress={onRetryLists}');
    expect(drawerSource).toContain('accessibilityLabel={`Account and settings${activeAccount ? ` for ${activeAccount.email}` : \'\'}`}');
    expect(drawerSource).toMatch(/const openSettings = \(\) => \{\s+onClose\(\);\s+onOpenSettings\?\.\(\);\s+\};/);
    expect(drawerSource).toContain('duration: 220');
    expect(drawerSource).toContain('duration: 170');
  });
});
