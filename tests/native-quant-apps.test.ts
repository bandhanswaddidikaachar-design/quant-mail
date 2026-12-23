import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ADD_APP_PLACEHOLDER,
  QUANT_APPS,
  QUANT_APP_HOSTS,
  appsTabPress,
  isAllowedAppUrl,
} from '../apps/mobile/src/lib/quant-apps.js';

const source = (path: string): string =>
  readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

describe('Quant apps list', () => {
  it('lists Quanty, QuantGit, QuantZing, QuantCooks and QuantID in that order', () => {
    expect(QUANT_APPS.map((app) => app.label)).toEqual(['Quanty', 'QuantGit', 'QuantZing', 'QuantCooks', 'QuantID']);
  });

  it('opens Quanty in the app and every other app through an allowed https URL', () => {
    const [quanty, ...external] = QUANT_APPS;
    expect(quanty?.action).toEqual({ kind: 'quanty' });
    for (const app of external) {
      expect(app.action.kind).toBe('external');
      if (app.action.kind === 'external') expect(isAllowedAppUrl(app.action.url)).toBe(true);
    }
  });

  it('uses the same destinations as the web app launcher', () => {
    const web = source('../apps/web/src/lib/app-shell.ts');
    for (const app of QUANT_APPS) {
      if (app.action.kind === 'external') expect(web).toContain(`href: '${app.action.url}'`);
    }
  });

  it('has unique ids and a placeholder that promises nothing', () => {
    expect(new Set(QUANT_APPS.map((app) => app.id)).size).toBe(QUANT_APPS.length);
    expect(ADD_APP_PLACEHOLDER).toEqual({ label: 'Add app', description: 'Coming soon' });
  });
});

describe('app URL allowlist', () => {
  it('accepts allowed hosts over https, with paths, any case', () => {
    expect(isAllowedAppUrl('https://git.quantrinity.in')).toBe(true);
    expect(isAllowedAppUrl('https://id.quantmail.in/account')).toBe(true);
    expect(isAllowedAppUrl('https://COOKS.quantrinity.in/?ref=app')).toBe(true);
  });

  it('rejects other schemes, hosts, look-alikes and malformed input', () => {
    for (const bad of [
      'http://git.quantrinity.in',
      'javascript:alert(1)',
      'mailto:a@quantmail.in',
      '//git.quantrinity.in',
      'https://evil.example',
      'https://git.quantrinity.in.evil.example',
      'https://evilgit.quantrinity.in',
      'https://user@git.quantrinity.in',
      'https://git.quantrinity.in@evil.example',
      'https://git.quantrinity.in:8443',
      'https://git.quantrinity.in\\@evil.example',
      'https://git.quantrinity.in/ x',
      'https://git.quantrinity.in/\u0000',
      'https://',
      '',
      `https://git.quantrinity.in/${'a'.repeat(2100)}`,
    ]) {
      expect(isAllowedAppUrl(bad), bad).toBe(false);
    }
    expect(isAllowedAppUrl(undefined)).toBe(false);
    expect(isAllowedAppUrl(42)).toBe(false);
  });

  it('keeps the allowlist to Quant hosts only', () => {
    for (const host of QUANT_APP_HOSTS) expect(host).toMatch(/^[a-z]+\.(quantrinity|quantmail)\.in$/);
  });
});

describe('Apps tab press', () => {
  it('never navigates and toggles the sheet', () => {
    expect(appsTabPress(false)).toEqual({ preventDefault: true, open: true });
    expect(appsTabPress(true)).toEqual({ preventDefault: true, open: false });
  });
});

describe('tab bar source guards', () => {
  const nav = source('../apps/mobile/src/navigation/index.tsx');
  const sheet = source('../apps/mobile/src/components/AppsSheet.tsx');
  const tabs = nav.slice(nav.indexOf('function MainTabNavigatorInner'), nav.indexOf('export function MainTabNavigator('));
  const screen = (name: string): string => {
    const start = tabs.indexOf(`name="${name}"`);
    return tabs.slice(start, tabs.indexOf('/>\n      <Tab.Screen', start) > 0 ? tabs.indexOf('/>\n      <Tab.Screen', start) : undefined);
  };

  it('shows Mail, Calendar, People, Files and Apps; hides Search and Settings buttons', () => {
    const order = ['Mail', 'Calendar', 'People', 'Files', 'Search', 'Apps', 'Settings'].map((n) => tabs.indexOf(`name="${n}"`));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    for (const hidden of ['Search', 'Settings']) {
      expect(screen(hidden)).toContain('tabBarButton: () => null');
    }
    for (const shown of ['Mail', 'Calendar', 'People', 'Files', 'Apps']) {
      expect(screen(shown)).not.toContain('tabBarButton');
    }
  });

  it('keeps the Search route for Quanty and the scroll-hiding tab bar', () => {
    expect(tabs).toContain('component={NotionSearchScreen}');
    expect(tabs).toContain('tabBar={(props: any) => <AnimatedTabBar {...props} />}');
    expect(nav).toContain('setTabBarHeight(height)');
  });

  it('opens the sheet from the Apps tab without navigating, and Quanty through the real Mail route', () => {
    expect(screen('Apps')).toContain('event.preventDefault()');
    expect(screen('Apps')).toContain('appsTabPress(appsOpen)');
    expect(tabs).toContain("navigate('Mail', { openQuanty: true })");
  });

  it('opens external apps only through the allowlist and the existing opener', () => {
    expect(sheet).toContain('isAllowedAppUrl(url)');
    expect(sheet).toContain('openExternalUrl(url)');
    expect(sheet).not.toMatch(/Linking\.openURL/);
    expect(sheet).toContain('accessibilityState={{ disabled: true }}');
    expect(sheet).toContain('useSafeAreaInsets()');
    expect(sheet).toMatch(/minHeight: MIN_TOUCH_TARGET/);
    expect(sheet).not.toMatch(/theme\/colors/);
  });
});
