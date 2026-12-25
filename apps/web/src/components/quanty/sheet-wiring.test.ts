import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SHEET_QUERY } from './sheet';

const here = dirname(fileURLToPath(import.meta.url));
const read = (...parts: string[]) => readFileSync(resolve(here, ...parts), 'utf8').replace(/\r\n/g, '\n');

const drawer = read('..', 'QuantyDrawer.tsx');
const css = read('..', '..', 'styles', 'quanty.css');
const pill = read('QuantyPillButton.tsx');
const hooks = read('use-sheet.ts');

/** Text of every `@media <query> { ... }` block, brace matched. */
function mediaBlocks(source: string, query: string): string[] {
  const out: string[] = [];
  let from = 0;
  for (;;) {
    const at = source.indexOf(`@media ${query}`, from);
    if (at === -1) return out;
    const open = source.indexOf('{', at);
    let depth = 0;
    let i = open;
    for (; i < source.length; i += 1) {
      if (source[i] === '{') depth += 1;
      else if (source[i] === '}') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    out.push(source.slice(open + 1, i));
    from = i + 1;
  }
}

const rulesFor = (block: string, selector: string): string | null => {
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (let m = re.exec(block); m; m = re.exec(block)) {
    const list = (m[1] ?? '').replace(/\/\*[\s\S]*?\*\//g, '').split(',').map((s) => s.trim());
    if (list.includes(selector)) return m[2] ?? '';
  }
  return null;
};

describe('sheet mode wiring in QuantyDrawer', () => {
  it('shows the sheet only for the overlay placement, so the dock and the desktop overlay are untouched', () => {
    expect(drawer).toContain('const sheetMode = !docked && phoneWidth;');
    expect(drawer).toContain('const phoneWidth = useSheetMode();');
    expect(SHEET_QUERY).toBe('(max-width: 767px)');
  });

  it('keeps the modal dialog contract: panelMode drives role, aria-modal and the focus trap', () => {
    expect(drawer).toContain('const mode = panelMode(docked);');
    expect(drawer).toContain("useDialogFocus(panelRef, onClose, 'button[aria-label=\"Close Quanty\"]', mode.trapFocus);");
    expect(drawer).toMatch(/\.\.\.\(mode\.modal\s+\? \{ role: mode\.role, 'aria-modal': true \}/);
  });

  it('renders the drag handle as a real labelled button with keyboard support, only in the sheet', () => {
    expect(drawer).toMatch(/\{sheetMode \? \(\s+<button\s+type="button"\s+className="qm-sheet-grab"/);
    expect(drawer).toContain('aria-label={handleLabel(snap)}');
    expect(drawer).toContain("aria-expanded={snap === 'full'}");
    expect(drawer).toContain('handleKeyTarget(event.key, snap)');
    expect(drawer).toContain('onPointerCancel={(event) => finishGrab(event, true)}');
  });

  it('sizes the sheet from the visible viewport and keeps the drag live', () => {
    expect(drawer).toContain('sheetHeight(shownSnap, viewport.height)');
    expect(drawer).toContain('dragHeight(snap, dragPx, viewport.height)');
    expect(drawer).toContain('effectiveSnap(snap, viewport.keyboardOpen)');
  });

  it('anchors the phone overlay to the visible area, not to inset: 0 (#493)', () => {
    expect(drawer).toContain("style={sheetMode && viewport.height > 0 ? { ...sheetFrame(viewport), bottom: 'auto' } : undefined}");
    // The frame sets top and height inline, so the base `inset: 0` bottom must be released.
    const overlayRule = rulesFor(css, '.qm-quanty-overlay.is-sheet-overlay') ?? mediaBlocks(css, SHEET_QUERY).map((b) => rulesFor(b, '.qm-quanty-overlay.is-sheet-overlay')).find(Boolean) ?? '';
    expect(overlayRule).toMatch(/align-items:\s*flex-end/);
  });

  it('measures release velocity including the pointerup sample (#493)', () => {
    expect(drawer).toContain('releaseVelocity(withRelease(drag.samples, event.clientY, event.timeStamp))');
    expect(drawer).not.toContain('velocity: releaseVelocity(drag.samples)');
  });

  it('reads the previous turn count outside the state updater, before storing the new one (#493)', () => {
    const effect = drawer.slice(drawer.indexOf('const previousTurnCount = useRef'), drawer.indexOf('const changeSnap = useCallback'));
    const read = effect.indexOf('const before = previousTurnCount.current;');
    const store = effect.indexOf('previousTurnCount.current = turns.length;');
    const update = effect.indexOf('setSnap((cur) => snapAfterTurns(cur, before, turns.length, last));');
    expect(read).toBeGreaterThan(-1);
    expect(store).toBeGreaterThan(read);
    expect(update).toBeGreaterThan(store);
    // The updater must not read the ref: it may run after the ref was already overwritten.
    expect(effect).not.toMatch(/snapAfterTurns\(cur, previousTurnCount\.current/);
  });

  it('shows the connection line and the settings link only in the sheet, and never renders keys', () => {
    expect(drawer).toMatch(/\{sheetMode \? \(\s+<div className=\{`qm-quanty-mcp-status is-\$\{mcpStatus\.kind\}`\} role="status">/);
    expect(drawer).toContain('Quanty &amp; MCP settings');
    expect(drawer).not.toMatch(/apiKey|api_key|listApiKeys|createApiKey/);
    expect(drawer).toContain('Quanty can make mistakes. Check important details.');
  });

  it('keeps every Wave 62 to 65 chat feature in place', () => {
    for (const needle of ['stopChat', 'retryBase(turns)', 'resetChat', 'AssistantReply', 'staleReviewCards', 'quantySessions', 'requestMessages(next)']) {
      expect(drawer, needle).toContain(needle);
    }
  });
});

describe('MCP probe', () => {
  it('runs a single authenticated tools/list per open and drops a late answer', () => {
    expect(hooks).toContain("mcpJsonRpc<{ tools?: unknown[] }>('tools/list')");
    expect(hooks).toContain('if (!enabled || started.current) return;');
    expect(hooks).toContain('if (alive.current)');
    expect((hooks.match(/mcpJsonRpc</g) ?? []).length).toBe(1);
  });

  it('keeps only the tool count, never names, keys or results', () => {
    expect(hooks).toContain('toolCount: toolCountOf(out.result)');
    expect(hooks).not.toMatch(/localStorage|sessionStorage|apiKey/);
  });
});

describe('quanty.css sheet rules', () => {
  const phone = mediaBlocks(css, SHEET_QUERY).join('\n');

  it('applies the sheet layout only at 767px and below', () => {
    const blocks = mediaBlocks(css, SHEET_QUERY);
    const outside = blocks.reduce((rest, block) => rest.replace(block, ''), css);
    expect(rulesFor(phone, '.qm-quanty-overlay.is-sheet-overlay')).toMatch(/align-items:\s*flex-end/);
    expect(rulesFor(phone, '.qm-quanty-drawer.is-sheet')).toMatch(/transition:\s*height 220ms/);
    // The same selector must not appear outside the phone block (the reduced-motion rule is a different query).
    expect(rulesFor(outside, '.qm-quanty-overlay.is-sheet-overlay')).toBeNull();
    expect(rulesFor(outside, '.qm-sheet-grab')).toBeNull();
  });

  it('gives the handle button and the Quanty settings link a 44px target', () => {
    expect(rulesFor(phone, '.qm-sheet-grab')).toMatch(/height:\s*44px/);
    expect(rulesFor(css, '.qm-quanty-mcp-status .qm-mcp-link')).toMatch(/min-height:\s*44px/);
    expect(rulesFor(css, '.qm-quanty-pill-btn')).toMatch(/width:\s*44px/);
    expect(rulesFor(css, '.qm-quanty-pill-btn')).toMatch(/height:\s*44px/);
  });

  it('turns the transition off while dragging and for reduced motion', () => {
    expect(rulesFor(phone, '.qm-quanty-drawer.is-sheet.is-dragging')).toMatch(/transition:\s*none/);
    const reduced = mediaBlocks(css, '(prefers-reduced-motion: reduce)').join('\n');
    expect(rulesFor(reduced, '.qm-quanty-drawer.is-sheet')).toMatch(/transition:\s*none/);
  });

  it('colors the status dot from tokens and never with a hard-coded color', () => {
    const status = css.slice(css.indexOf('.qm-quanty-mcp-status {'), css.indexOf('@media (max-width: 767px)', css.indexOf('.qm-quanty-mcp-status {')));
    expect(status).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgb\(/);
    expect(status).toContain('var(--ok)');
    expect(status).toContain('var(--warn)');
  });
});

describe('QuantyPillButton', () => {
  it('is a labelled dialog trigger that owns no state and renders no text outside its icon', () => {
    expect(pill).toContain('aria-label="Ask Quanty"');
    expect(pill).toContain('aria-haspopup="dialog"');
    expect(pill).toContain('aria-controls="qm-quanty-drawer"');
    expect(pill).toContain('onClick={onOpen}');
    expect(pill).not.toMatch(/useState|useEffect/);
  });
});

describe('drawer stop and pending copy (#1391)', () => {
  it('shows a generic working row with a visible Stop, not a fake step', () => {
    expect(drawer).toContain('Working on your request…');
    expect(drawer).not.toContain('Checking your workspace');
    expect(drawer).toContain('aria-label="Stop generating"');
  });

  it('never claims the server cancelled or rolled back on Stop', () => {
    expect(drawer).toContain('Stopped waiting. Quanty may still finish this request.');
    expect(drawer).not.toContain('Stopped. Nothing was changed.');
    expect(drawer).not.toMatch(/rolled back|was cancelled on the server/i);
  });
});
