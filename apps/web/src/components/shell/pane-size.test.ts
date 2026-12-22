import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { paneBounds, paneDelta, paneKey, panePreference, paneValue, type Pane } from './pane-size';

describe('mail pane preferences', () => {
  it('accepts positive integer pixel sizes only', () => {
    for (const bad of [null, '', '0', '1.5', '-320', '320px', '1e3', 'NaN', 'Infinity', '9'.repeat(30)]) {
      expect(panePreference(bad)).toBeNull();
    }
    expect(panePreference('392')).toBe(392);
  });

  it('restores a persisted width after the dock or a narrow viewport temporarily clamps it', () => {
    const saved = panePreference('515');
    expect(paneValue(paneBounds('right', 650), saved)).toBe(310);
    expect(paneValue(paneBounds('right', 1000), saved)).toBe(515);
  });

  it.each([1024, 1279, 1280, 1440, 1920])('reserves a readable list and reader at %ipx', width => {
    for (const dock of width >= 1280 ? [0, paneBounds('dock', width).max] : [0]) {
      const app = width - dock - 48;
      for (const nav of [0, paneBounds('folders', app).max]) {
        const list = paneBounds('right', app - nav);
        expect(list.min).toBeGreaterThanOrEqual(300);
        expect(app - nav - list.max).toBeGreaterThanOrEqual(340);
      }
    }
  });

  it.each([110, 220, 310, 590, 770])('keeps both panes usable within a %ipx stack', height => {
    const bounds = paneBounds('bottom', height);
    expect(bounds.min).toBeGreaterThan(0);
    expect(bounds.max).toBeLessThan(height);
    expect(paneValue(bounds, NaN)).toBe(bounds.initial);
    expect(paneValue(bounds, 5000)).toBe(bounds.max);
    expect(paneValue(bounds, -200)).toBe(bounds.min);
  });

  it.each(['folders', 'right', 'bottom', 'dock'] as Pane[])('maps pointer deltas and key direction for %s', pane => {
    const bounds = paneBounds(pane, 1400);
    const value = bounds.initial;
    const step = pane === 'dock' ? -8 : 8;
    const vertical = pane !== 'bottom';
    expect(paneDelta(pane, 8)).toBe(step);
    expect(paneKey(pane, vertical ? 'ArrowRight' : 'ArrowDown', false, value, bounds)).toBe(value + step);
    expect(paneKey(pane, vertical ? 'ArrowLeft' : 'ArrowUp', true, value, bounds)).toBe(paneValue(bounds, value - step * 5));
    expect(paneKey(pane, vertical ? 'ArrowDown' : 'ArrowRight', true, value, bounds)).toBeUndefined();
    expect(paneKey(pane, 'Tab', false, value, bounds)).toBeUndefined();
    expect(paneKey(pane, 'Enter', false, bounds.max, bounds)).toBe(value);
    expect(paneKey(pane, 'Home', false, value, bounds)).toBe(bounds.min);
    expect(paneKey(pane, 'End', false, value, bounds)).toBe(bounds.max);
  });

  it('keeps the separator between list and reader, outside keyboard capture, and desktop-only', () => {
    const source = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');
    const app = source('../MailApp.tsx');
    const separator = source('./PaneSplitter.tsx');
    const css = source('../../styles/shell.css');
    expect(app).toMatch(/<MailList\s[\s\S]*?readingPane !== 'off' \? <PaneSplitter[\s\S]*?<ThreadView\s/);
    expect(app).toContain('[role="separator"], .qm-dock');
    for (const attr of ['role="separator"', 'tabIndex={0}', 'aria-label=', 'aria-orientation=', 'aria-valuenow=', 'aria-valuemin=', 'aria-valuemax=', 'onPointerCancel=', 'onLostPointerCapture=']) {
      expect(separator).toContain(attr);
    }
    expect(css).toMatch(/\.qm-splitter \{ display: none; \}[\s\S]*?@media \(min-width: 1024px\)[\s\S]*?\.qm-splitter:focus-visible/);
    expect(css).toContain('.qm-suite-body[data-docked] > .qm-dock');
  });
});
