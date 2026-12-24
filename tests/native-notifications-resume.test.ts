/**
 * Wave 69 regression checks for resuming push registration after OS permission is granted.
 * Behavior tests mock all native/network dependencies; no device, network or prompt is touched.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

interface PushResumeInputTest {
  previousPermission: 'granted' | 'denied' | 'undetermined';
  nextPermission: 'granted' | 'denied' | 'undetermined';
  enabled: boolean;
  loading: boolean;
  saving: boolean;
  inFlight: boolean;
  alreadyRegistered: boolean;
  sameAccount: boolean;
  pending?: boolean;
}

interface PushRegistrationResultTest {
  ok: boolean;
  status: string;
  platform?: string;
  tokenType?: string;
  id?: string;
  reason?: string;
  message?: string;
}

interface PushModule {
  shouldResumePushRegistration(input: PushResumeInputTest): boolean;
  registerPushNotifications(
    target?: unknown,
    options?: { isCurrent?: () => boolean | Promise<boolean> }
  ): Promise<PushRegistrationResultTest>;
}

const mobileRequire = createRequire(resolve(process.cwd(), 'apps/mobile/package.json'));

const mocks = vi.hoisted(() => ({
  permission: { status: 'granted', canAskAgain: true } as {
    status: 'granted' | 'denied' | 'undetermined';
    canAskAgain: boolean;
  },
  requestPermissionsAsync: vi.fn(async (..._args: unknown[]) => undefined as unknown),
  getExpoPushTokenAsync: vi.fn(async (..._args: unknown[]) => ({ data: 'ExponentPushToken[abc]' })),
  getDevicePushTokenAsync: vi.fn(async (..._args: unknown[]) => ({ data: 'device-token' })),
  registerPushToken: vi.fn(async (..._args: unknown[]) => ({ ok: true, id: 'push-1' })),
  storage: new Map<string, string>(),
  storageSetItem: vi.fn(async (key: string, value: string) => {
    mocks.storage.set(key, value);
  }),
  deviceToken: null as null | Promise<{ data: string }>,
  settings: {
    expoProjectId: undefined as string | undefined,
  },
  notifications: () => ({
    setNotificationHandler: vi.fn(),
    getPermissionsAsync: vi.fn(async () => mocks.permission),
    requestPermissionsAsync: (...args: unknown[]) => mocks.requestPermissionsAsync(...args),
    getExpoPushTokenAsync: (...args: unknown[]) => mocks.getExpoPushTokenAsync(...args),
    getDevicePushTokenAsync: (...args: unknown[]) =>
      mocks.deviceToken ?? mocks.getDevicePushTokenAsync(...args),
  }),
  constants: () => ({
    default: {
      get expoConfig() {
        return mocks.settings.expoProjectId
          ? { extra: { eas: { projectId: mocks.settings.expoProjectId } } }
          : {};
      },
      easConfig: undefined,
    },
  }),
  rn: () => ({ Platform: { OS: 'android' } }),
}));

vi.mock('expo', () => ({ isRunningInExpoGo: () => false }));
vi.mock('../apps/mobile/src/types/index.js', () => ({}));
vi.mock('expo-modules-core', () => ({ CodedError: Error, requireOptionalNativeModule: () => null }));

vi.mock('../apps/mobile/src/lib/api-client.js', () => {
  class ApiClient {
    registerPushToken = (...args: unknown[]) => mocks.registerPushToken(...args);
    unregisterPushToken = vi.fn(async () => ({ ok: true, removed: true }));
  }
  return {
    ApiClient,
    apiClient: new ApiClient(),
    isApiError: () => false,
  };
});

vi.mock('../apps/mobile/src/lib/storage.js', () => ({
  STORAGE_KEYS: {
    PUSH_TOKEN: 'quantmail:push_token',
    PUSH_TOKEN_TYPE: 'quantmail:push_token_type',
  },
  storage: {
    getItem: vi.fn(async (key: string) => mocks.storage.get(key) ?? null),
    setItem: (...args: [key: string, value: string]) => mocks.storageSetItem(...args),
    removeItem: vi.fn(async (key: string) => {
      mocks.storage.delete(key);
    }),
  },
}));

let pushModule: PushModule;

beforeAll(async () => {
  // Resolve the Expo/RN packages from apps/mobile so the mock targets the exact copied module.
  vi.doMock(mobileRequire.resolve('expo-notifications'), () => mocks.notifications());
  vi.doMock(mobileRequire.resolve('expo-constants'), () => mocks.constants());
  vi.doMock(mobileRequire.resolve('react-native'), () => mocks.rn());
  // Non-literal dynamic specifier keeps the runtime real module out of the root tsc program
  // (push.ts -> api-client.ts imports react-native globals).
  const pushModulePath = pathToFileURL(resolve(process.cwd(), 'apps/mobile/src/lib/push.ts')).href;
  pushModule = (await import(/* @vite-ignore */ pushModulePath)) as PushModule;
});

beforeEach(() => {
  mocks.permission = { status: 'granted', canAskAgain: true };
  mocks.requestPermissionsAsync.mockReset();
  mocks.registerPushToken.mockClear();
  mocks.registerPushToken.mockResolvedValue({ ok: true, id: 'push-1' });
  mocks.getExpoPushTokenAsync.mockClear();
  mocks.getDevicePushTokenAsync.mockClear();
  mocks.storageSetItem.mockClear();
  mocks.deviceToken = null;
  mocks.storage.clear();
  mocks.settings.expoProjectId = undefined;
});

describe('shouldResumePushRegistration', () => {
  const base = {
    previousPermission: 'undetermined' as const,
    nextPermission: 'granted' as const,
    enabled: true,
    loading: false,
    saving: false,
    inFlight: false,
    alreadyRegistered: false,
    sameAccount: true,
  };

  it('registers only on a confirmed transition to granted for the same account with alerts on', () => {
    const { shouldResumePushRegistration } = pushModule;
    expect(shouldResumePushRegistration(base)).toBe(true);
    expect(shouldResumePushRegistration({ ...base, previousPermission: 'denied' })).toBe(true);
  });

  it('never registers when permission was already granted, is still denied, or alerts are off', () => {
    const { shouldResumePushRegistration } = pushModule;
    expect(shouldResumePushRegistration({ ...base, previousPermission: 'granted' })).toBe(false);
    expect(shouldResumePushRegistration({ ...base, nextPermission: 'denied' })).toBe(false);
    expect(shouldResumePushRegistration({ ...base, nextPermission: 'undetermined' })).toBe(false);
    expect(shouldResumePushRegistration({ ...base, enabled: false })).toBe(false);
  });

  it('blocks while loading, saving, in flight, already registered, or the account changed', () => {
    const { shouldResumePushRegistration } = pushModule;
    expect(shouldResumePushRegistration({ ...base, loading: true })).toBe(false);
    expect(shouldResumePushRegistration({ ...base, saving: true })).toBe(false);
    expect(shouldResumePushRegistration({ ...base, inFlight: true })).toBe(false);
    expect(shouldResumePushRegistration({ ...base, alreadyRegistered: true })).toBe(false);
    expect(shouldResumePushRegistration({ ...base, sameAccount: false })).toBe(false);
  });

  it('retains a pending granted transition until loading/saving finishes or a retry succeeds', () => {
    const { shouldResumePushRegistration } = pushModule;
    const pending = {
      ...base,
      previousPermission: 'granted' as const,
      pending: true,
    };
    expect(shouldResumePushRegistration(pending)).toBe(true);
    expect(shouldResumePushRegistration({ ...pending, pending: false })).toBe(false);
    expect(shouldResumePushRegistration({ ...pending, loading: true })).toBe(false);
    expect(shouldResumePushRegistration({ ...pending, saving: true })).toBe(false);
    expect(shouldResumePushRegistration({ ...pending, enabled: false })).toBe(false);
    expect(shouldResumePushRegistration({ ...pending, alreadyRegistered: true })).toBe(false);
    expect(shouldResumePushRegistration({ ...pending, sameAccount: false })).toBe(false);
  });
});

describe('registerPushNotifications no-prompt resume helper', () => {
  it('skips an undetermined permission without calling requestPermissionsAsync', async () => {
    mocks.permission = { status: 'undetermined', canAskAgain: true };
    const { registerPushNotifications } = pushModule;
    const result = await registerPushNotifications();
    expect(result).toMatchObject({ ok: false, status: 'skipped', reason: 'permission_not_requested' });
    expect(mocks.requestPermissionsAsync).not.toHaveBeenCalled();
    expect(mocks.registerPushToken).not.toHaveBeenCalled();
  });

  it('does not register a denied permission', async () => {
    mocks.permission = { status: 'denied', canAskAgain: false };
    const { registerPushNotifications } = pushModule;
    const result = await registerPushNotifications();
    expect(result).toMatchObject({ ok: false, status: 'denied', reason: 'permission_denied' });
    expect(mocks.requestPermissionsAsync).not.toHaveBeenCalled();
    expect(mocks.registerPushToken).not.toHaveBeenCalled();
  });

  it('binds the granted token to the current account without prompting', async () => {
    mocks.permission = { status: 'granted', canAskAgain: true };
    const { registerPushNotifications } = pushModule;
    const result = await registerPushNotifications();
    expect(result).toMatchObject({ ok: true, status: 'registered', tokenType: 'device' });
    expect(mocks.requestPermissionsAsync).not.toHaveBeenCalled();
    expect(mocks.registerPushToken).toHaveBeenCalledWith({
      token: 'device-token',
      platform: 'android',
      deviceLabel: 'Android device',
    });
    expect(mocks.storage.get('quantmail:push_token')).toBe('device-token');
    expect(mocks.storage.get('quantmail:push_token_type')).toBe('device');
  });

  it('revalidates after token acquisition and skips registration/storage when superseded', async () => {
    mocks.permission = { status: 'granted', canAskAgain: true };
    let releaseToken: (value: { data: string }) => void = () => {};
    mocks.deviceToken = new Promise((resolveToken) => {
      releaseToken = resolveToken;
    });
    const { registerPushNotifications } = pushModule;
    let current = true;
    const pending = registerPushNotifications(undefined, { isCurrent: () => current });
    await Promise.resolve();
    await Promise.resolve();
    current = false;
    releaseToken({ data: 'device-token' });
    const result = await pending;
    expect(result).toMatchObject({ ok: false, status: 'skipped', reason: 'registration_superseded' });
    expect(mocks.registerPushToken).not.toHaveBeenCalled();
    expect(mocks.storageSetItem).not.toHaveBeenCalled();
    expect(mocks.storage.size).toBe(0);
  });

  it('revalidates after registerPushToken and does not store tokens when superseded', async () => {
    mocks.permission = { status: 'granted', canAskAgain: true };
    let current = true;
    mocks.registerPushToken.mockImplementationOnce(async () => {
      current = false;
      return { ok: true, id: 'push-1' };
    });
    const { registerPushNotifications } = pushModule;
    const result = await registerPushNotifications(undefined, { isCurrent: () => current });
    expect(result).toMatchObject({ ok: false, status: 'skipped', reason: 'registration_superseded' });
    expect(mocks.registerPushToken).toHaveBeenCalledTimes(1);
    expect(mocks.storageSetItem).not.toHaveBeenCalled();
    expect(mocks.storage.size).toBe(0);
  });
});

describe('NotificationsModal resume wiring and stale guards', () => {
  const source = readFileSync(
    resolve(__dirname, '../apps/mobile/src/components/settings/NotificationsModal.tsx'),
    'utf8'
  );
  const appStateEffect = source.slice(
    source.indexOf("AppState.addEventListener('change'"),
    source.indexOf('return () => subscription.remove();')
  );

  it('checks permission on foreground and resumes only through the guarded no-prompt helper', () => {
    expect(appStateEffect).toContain('getPushPermission()');
    expect(appStateEffect).toContain('shouldResumePushRegistration({');
    expect(appStateEffect).toContain('attemptResumePending()');
    expect(appStateEffect).toContain('pendingResumeRef.current = true');
    expect(appStateEffect).not.toContain('registerForPushNotifications');
    expect(appStateEffect).not.toContain('requestPermissionsAsync');
    expect(appStateEffect).not.toContain('savePrefs');
    expect(appStateEffect).toContain('authEpochRef.current === epoch');
    expect(appStateEffect).toContain('apiClient.getOwnerId() === ownerId');
    expect(appStateEffect).toContain('mountedRef.current');
    expect(appStateEffect).toContain('visibleRef.current');
    expect(appStateEffect).toContain('requestId !== permissionRequestRef.current');
  });

  it('revalidates before every helper side effect and retries pending transitions after load/save', () => {
    expect(source).toContain('registerPushNotifications(undefined, {');
    expect(source).toContain('isCurrent: () =>');
    expect(source).toContain('prefsRef.current.enabled');
    expect(source).toContain('resumeAttemptRef.current === attemptId');
    expect(source).toContain('pendingEpochRef.current === epoch');
    expect(source).toContain('void attemptResumePending();');
    expect(source).toContain('setPrefsSafe(DEFAULT_NOTIFICATION_PREFS);');
    const helper = readFileSync(resolve(__dirname, '../apps/mobile/src/lib/push.ts'), 'utf8');
    expect(helper).toContain('reason: \'registration_superseded\'');
    expect(helper.split('isRegistrationCurrent(options)').length - 1).toBeGreaterThanOrEqual(5);
  });

  it('guards stale loads, unmount, and edits while loading', () => {
    expect(source).toContain('loadSeqRef.current');
    expect(source).toContain('editVersionRef.current');
    expect(source).toContain('mountedRef.current');
    expect(source).toContain('storage.onAuthChange(');
    expect(source).toContain('disabled={loading || !prefs.enabled || saving}');
    expect(source).toContain('editable={!loading && !saving}');
    expect(source).toContain('disabled={loading || saving || !senderDraft.trim()}');
    expect(source).toContain('disabled={loading || saving}');
  });

  it('keeps the explicit enabled toggle and single OS prompt path', () => {
    const registerBody = source.slice(
      source.indexOf('export async function registerForPushNotifications'),
      source.indexOf('export async function openSystemNotificationSettings')
    );
    expect(registerBody).toContain("requestPermissionsAsync()");
    expect(source.split('requestPermissionsAsync(').length - 1).toBe(1);
    expect(registerBody).toContain('registerPushDevice({ token: token.data, platform: Platform.OS })');
    expect(source).toContain('if (loadingRef.current || savingRef.current) return;');
    expect(source).toContain('if (enabled !== previous.enabled) await persist(');
  });
});



