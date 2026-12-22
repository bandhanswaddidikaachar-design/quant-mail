import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// Resolved from the repo root (vitest and tsc run there); avoids ESM-only syntax so the root build accepts this file.
const require = createRequire(path.resolve(process.cwd(), 'tests', 'ios-scene-plugin.test.ts'));
const plugin = require(path.resolve(process.cwd(), 'apps/mobile/plugins/with-ios-scene-delegate.js')) as {
  applySceneManifest(p: Record<string, unknown>): Record<string, unknown>;
  SCENE_SOURCE: string;
  RISK_CHECKLIST: string[];
};

type Manifest = {
  UIApplicationSupportsMultipleScenes: boolean;
  UISceneConfigurations: { UIWindowSceneSessionRoleApplication: Array<{ UISceneDelegateClassName: string }> };
};

describe('with-ios-scene-delegate', () => {
  it('adds a single-scene manifest naming SceneDelegate', () => {
    const m = plugin.applySceneManifest({ CFBundleName: 'x' }).UIApplicationSceneManifest as Manifest;
    expect(m.UIApplicationSupportsMultipleScenes).toBe(false);
    expect(m.UISceneConfigurations.UIWindowSceneSessionRoleApplication[0]?.UISceneDelegateClassName).toBe('SceneDelegate');
  });

  it('is idempotent and refuses a foreign manifest', () => {
    const once = plugin.applySceneManifest({});
    expect(plugin.applySceneManifest({ ...once })).toEqual(once);
    expect(() => plugin.applySceneManifest({ UIApplicationSceneManifest: { other: 1 } })).toThrow(/already declared/);
  });

  it('forwards launch URLs, URL opens and user activities', () => {
    const s = plugin.SCENE_SOURCE;
    for (const needle of [
      'willConnectToSession',
      'connectionOptions.URLContexts',
      'openURLContexts',
      'continueUserActivity',
      'windowScene = windowScene',
      'makeKeyAndVisible',
    ]) {
      expect(s).toContain(needle);
    }
  });

  it('forwards the four scene lifecycle events to the app delegate', () => {
    const s = plugin.SCENE_SOURCE;
    for (const [scene, app] of [
      ['sceneDidBecomeActive', 'applicationDidBecomeActive'],
      ['sceneWillResignActive', 'applicationWillResignActive'],
      ['sceneWillEnterForeground', 'applicationWillEnterForeground'],
      ['sceneDidEnterBackground', 'applicationDidEnterBackground'],
    ] as const) {
      expect(s).toContain(`- (void)${scene}:`);
      expect(s).toContain(`respondsToSelector:@selector(${app}:)`);
    }
  });

  it('logs a runtime marker and a four-item risk checklist', () => {
    expect(plugin.SCENE_SOURCE).toContain('RISK-2');
    expect(plugin.RISK_CHECKLIST).toHaveLength(4);
    expect(plugin.RISK_CHECKLIST.map((x) => x.slice(0, 6))).toEqual(['RISK-1', 'RISK-2', 'RISK-3', 'RISK-4']);
  });
});
