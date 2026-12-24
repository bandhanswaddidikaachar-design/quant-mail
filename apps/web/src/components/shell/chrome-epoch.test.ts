import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const app = read('../MailApp.tsx');
const shellTypes = read('../../lib/app-shell.ts');

describe('shell chrome epoch wiring', () => {
  it('exposes the epoch to every module through SuiteAppProps', () => {
    expect(shellTypes).toContain('chromeEpoch?: number;');
    expect(app).toContain('    chromeEpoch,\n  };');
  });

  it('routes forced reveals and reports through the one atomic state transition', () => {
    expect(app).toContain('const [chrome, setChrome] = useState<ChromeVisibilityState>(() => createChromeVisibilityState(suppressed));');
    expect(app).toContain('setChrome(forceChromeShown)');
    const report = /const reportChrome = useCallback\(\(hidden: boolean\) => \{([\s\S]*?)\n  \}, \[\]\);/.exec(app)?.[1] ?? '';
    const reportCode = report.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    expect(reportCode).toContain('const holdFocus = hidden && keyboardChromeFocusHoldsVisible(document.activeElement);');
    expect(reportCode).toMatch(/setChrome\(\(current\) => reportChromeHiddenWithFocus\(current, hidden, holdFocus\)\);/);
    expect(reportCode.indexOf('const holdFocus')).toBeLessThan(reportCode.indexOf('setChrome('));
    expect(app).toContain('setChrome(syncChromeSuppression(chrome, suppressed))');
    expect(app).not.toContain('chromeHiddenRef');
    expect(app).not.toContain('setChromeEpoch');
  });

  it('counts the stale-scroller safety net through the same forced-reveal transition', () => {
    const safety = app.slice(app.indexOf('if (!chrome.hidden) return;'), app.indexOf('const openSettings'));
    expect(safety).toContain('isChromeStale(lastScrollerRef.current, true)');
    expect(safety).toContain('setChrome(forceChromeShown)');
  });

  it('does not bump the epoch for the module reports themselves', () => {
    const start = app.indexOf('const handleSuiteChromeHidden = useCallback(');
    const body = app.slice(start, app.indexOf('// Browser Back', start));
    expect(body).not.toContain('setChromeEpoch');
    expect(body).not.toContain('forceChromeShown');
  });

  it('uses one suppression-derived attribute for both the suite and the list', () => {
    expect(app).toContain('const chromeAttr = chromeAttribute(chrome.hidden, suppressed);');
    expect(app).toContain('data-chrome-hidden={chromeAttr}');
    expect(app).toContain("chromeHidden={chromeAttr === 'true'}");
  });

  it('does not mount separate passive effects that double-force a single close', () => {
    expect(app).not.toContain('suppressionCleared');
    // Only navigation should rebase through a passive effect. Keyboard focus is
    // an independent event, not a second effect for the same overlay close.
    const effects = [...app.matchAll(/^  useEffect\(\(\) => \{([\s\S]*?)^  \}, \[([^\]]*)\]\);/gm)];
    const reveals = effects.filter(([, body]) => body?.includes('forceShowChrome()'));
    expect(reveals).toHaveLength(1);
    expect(reveals[0]?.[2]).toBe('view, folderKey, readerOpen, selectedId, forceShowChrome');
  });

  it('restores keyboard focus only when it enters a hidden control group', () => {
    const handler = /onFocusCapture=\{\(event\) => \{([\s\S]*?)\n      \}\}/.exec(app)?.[1] ?? '';
    const handlerCode = handler.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    expect(handlerCode).toMatch(/if \(chromeAttr && event\.target\.closest\(KEYBOARD_CHROME_FOCUS_SELECTOR\)\) \{\s*forceShowChrome\(\);/);
    expect(app).toMatch(/import\s*\{[^}]*KEYBOARD_CHROME_FOCUS_SELECTOR[^}]*\}\s*from\s*'@\/lib\/chrome-focus';/);
    const focus = read('../../lib/chrome-focus.ts');
    for (const selector of ['.qm-tabbar', '.qm-pill', '.qm-fab', '.focus-filter-sticky']) {
      expect(focus).toContain(selector);
    }
  });
});

describe('phone sheets at rest (coordinator #553)', () => {
  // The audit measured sheets 24px and 28px past the viewport. Those equal the first frame of each
  // 200ms entrance animation, so the end state must be identity and the box must fit the viewport.
  const shell = read('../../styles/shell.css');
  const globals = read('../../app/globals.css');
  const keyframe = (css: string, name: string) => {
    const at = css.indexOf(`@keyframes ${name} {`);
    return css.slice(at, css.indexOf('\n}\n', at));
  };

  it.each([
    [shell, 'qmAppsSheetUp', 24],
    [globals, 'qmQuantySheetUp', 28],
  ] as const)('%s ends at identity and starts %ipx low', (css, name, offset) => {
    const body = keyframe(css, name);
    expect(body).toContain(`from { transform: translateY(${offset}px); opacity: 0.6; }`);
    expect(body).toContain('to { transform: translateY(0); opacity: 1; }');
  });

  it('keeps the Apps sheet inside the viewport once settled', () => {
    const scrim = /\.qm-apps-scrim \{([^}]*)\}/.exec(shell)?.[1] ?? '';
    const sheet = /\.qm-apps-sheet \{([^}]*)\}/.exec(shell)?.[1] ?? '';
    expect(scrim).toContain('position: fixed;');
    expect(scrim).toContain('inset: 0;');
    expect(scrim).toContain('align-items: flex-end;');
    expect(sheet).toContain('max-height: min(calc(100dvh - 24px), 520px);');
    expect(sheet).toContain('animation: qmAppsSheetUp 200ms');
    expect(sheet).toContain('padding-bottom: env(safe-area-inset-bottom, 0px);');
    // A 200ms animation never runs under reduced motion, so a measurement there is the settled box.
    expect(shell).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\n  \.qm-apps-sheet \{\n    animation: none !important;/);
  });

  it('keeps the Quanty phone sheet pinned to the visible area by inline frame, not by the animation', () => {
    const drawer = read('../QuantyDrawer.tsx');
    expect(drawer).toContain("{ ...sheetFrame(viewport), bottom: 'auto' }");
    const quanty = read('../../styles/quanty.css');
    expect(quanty).toContain('.qm-quanty-drawer.is-sheet {\n    max-height: 100%;');
  });
});
