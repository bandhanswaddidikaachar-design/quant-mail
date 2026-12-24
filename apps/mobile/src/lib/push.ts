/**
 * QuantMail Mobile - Push notification registration (expo-notifications).
 *
 * With existing permission, obtains an Expo push token when an EAS project id is configured (else
 * the native device token), and binds it to the signed-in account through POST /v1/push/register.
 * Every failure is returned as a structured result; this module never crashes the app.
 */

import * as Notifications from 'expo-notifications';
import Constants from 'expo-constants';
import { Platform } from 'react-native';
import { ApiClient, apiClient, isApiError } from './api-client';
import { STORAGE_KEYS, storage } from './storage';

export type PushPlatform = 'ios' | 'android' | 'web';
export type PushTokenType = 'expo' | 'device';

export interface PushRegistrationResult {
  ok: boolean;
  status: 'registered' | 'denied' | 'unavailable' | 'skipped' | 'error';
  platform?: PushPlatform;
  tokenType?: PushTokenType;
  id?: string;
  reason?: string;
  message?: string;
}

export interface PushUnregisterResult {
  ok: boolean;
  status: 'unregistered' | 'skipped' | 'error';
  platform?: PushPlatform;
  removed?: boolean;
  reason?: string;
  message?: string;
}

export type PushClientTarget = ApiClient | string | undefined;

let notificationHandlerConfigured = false;

/** Shows incoming notifications while the app is foregrounded (no-op when unsupported). */
export function configurePushNotifications(): void {
  if (notificationHandlerConfigured) return;
  try {
    Notifications.setNotificationHandler({
      handleNotification: async () => ({
        shouldShowAlert: true,
        shouldPlaySound: true,
        shouldSetBadge: true,
      }),
    });
    notificationHandlerConfigured = true;
  } catch {
    // Notifications unavailable in this runtime (e.g. web/test); ignore.
  }
}

function currentPlatform(): PushPlatform {
  if (Platform.OS === 'ios') return 'ios';
  if (Platform.OS === 'android') return 'android';
  return 'web';
}

function deviceLabelFor(platform: PushPlatform): string {
  if (platform === 'ios') return 'iOS device';
  if (platform === 'android') return 'Android device';
  return 'Web browser';
}

function resolveClient(target?: PushClientTarget): ApiClient {
  if (target instanceof ApiClient) return target;
  if (target && typeof target === 'object' && typeof (target as ApiClient).registerPushToken === 'function') {
    return target as ApiClient;
  }
  if (typeof target === 'string' && target.trim().length > 0) {
    return new ApiClient({ baseUrl: target.trim() });
  }
  return apiClient;
}

function expoProjectId(): string | null {
  try {
    const extra = Constants.expoConfig?.extra as
      | { eas?: { projectId?: unknown } }
      | undefined;
    const fromConfig = extra?.eas?.projectId;
    const fromEas = (Constants as unknown as { easConfig?: { projectId?: unknown } }).easConfig?.projectId;
    const value = typeof fromConfig === 'string' && fromConfig.trim() ? fromConfig : fromEas;
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
  } catch {
    return null;
  }
}

async function obtainPushToken(): Promise<{ token: string; tokenType: PushTokenType } | null> {
  const projectId = expoProjectId();
  if (projectId) {
    try {
      const expoToken = await Notifications.getExpoPushTokenAsync({ projectId });
      if (expoToken?.data) return { token: expoToken.data, tokenType: 'expo' };
    } catch {
      // Fall back to the native device token below.
    }
  }
  try {
    const deviceToken = await Notifications.getDevicePushTokenAsync();
    const data = deviceToken && typeof deviceToken.data === 'string' ? deviceToken.data : null;
    if (data) return { token: data, tokenType: 'device' };
  } catch {
    // Device token unavailable; try the default Expo project below.
  }
  // Expo can resolve the project id itself in EAS builds even without extra.eas.projectId.
  try {
    const expoToken = await Notifications.getExpoPushTokenAsync({});
    if (expoToken?.data) return { token: expoToken.data, tokenType: 'expo' };
  } catch {
    // Not available in this runtime.
  }
  return null;
}

function errorSummary(error: unknown): string {
  if (isApiError(error)) return error.code || error.message || `HTTP ${error.status}`;
  if (error instanceof Error && error.message) return error.message.slice(0, 200);
  return 'Push registration failed';
}

export type PushResumePermission = 'granted' | 'denied' | 'undetermined';

export interface PushResumeInput {
  previousPermission: PushResumePermission;
  nextPermission: PushResumePermission;
  enabled: boolean;
  loading: boolean;
  saving: boolean;
  inFlight: boolean;
  alreadyRegistered: boolean;
  sameAccount: boolean;
  pending?: boolean;
}

/**
 * Returns true only for a confirmed permission transition to granted (or a retained pending
 * transition) for the current account when alerts are already enabled and nothing else is in flight.
 */
export function shouldResumePushRegistration(input: PushResumeInput): boolean {
  return (
    (input.pending === true || input.previousPermission !== 'granted') &&
    input.nextPermission === 'granted' &&
    input.enabled &&
    !input.loading &&
    !input.saving &&
    !input.inFlight &&
    !input.alreadyRegistered &&
    input.sameAccount
  );
}

export interface PushRegistrationOptions {
  /** Rechecked around awaits so stale/disabled/hidden registration does not touch network or storage. */
  isCurrent?: () => boolean | Promise<boolean>;
}

async function isRegistrationCurrent(options?: PushRegistrationOptions): Promise<boolean> {
  if (!options?.isCurrent) return true;
  try {
    return (await options.isCurrent()) !== false;
  } catch {
    return false;
  }
}

/**
 * Registers this device for new-mail push alerts. Safe to call on every sign-in/boot:
 * the backend upserts by (account, token) and rotates updated_at.
 */
export async function registerPushNotifications(
  target?: PushClientTarget,
  options?: PushRegistrationOptions
): Promise<PushRegistrationResult> {
  const platform = currentPlatform();
  const superseded = (): PushRegistrationResult => ({
    ok: false,
    status: 'skipped',
    platform,
    reason: 'registration_superseded',
  });
  try {
    configurePushNotifications();

    let permission: Notifications.NotificationPermissionsStatus;
    try {
      // This runs on sign-in and session restoration. Only an explicit action in
      // Notifications settings should open the OS prompt, never an app launch.
      permission = await Notifications.getPermissionsAsync();
    } catch (error) {
      return {
        ok: false,
        status: 'unavailable',
        platform,
        reason: 'permissions_unavailable',
        message: errorSummary(error),
      };
    }
    if (!(await isRegistrationCurrent(options))) return superseded();

    if (permission.status === 'undetermined') {
      return { ok: false, status: 'skipped', platform, reason: 'permission_not_requested' };
    }
    if (permission.status !== 'granted') {
      return { ok: false, status: 'denied', platform, reason: 'permission_denied' };
    }

    if (!(await isRegistrationCurrent(options))) return superseded();
    const tokenInfo = await obtainPushToken();
    if (!tokenInfo) {
      return { ok: false, status: 'unavailable', platform, reason: 'token_unavailable' };
    }
    if (!(await isRegistrationCurrent(options))) return superseded();

    const client = resolveClient(target);
    try {
      const response = await client.registerPushToken({
        token: tokenInfo.token,
        platform,
        deviceLabel: deviceLabelFor(platform),
      });
      if (!(await isRegistrationCurrent(options))) return superseded();
      await storage.setItem(STORAGE_KEYS.PUSH_TOKEN, tokenInfo.token);
      if (!(await isRegistrationCurrent(options))) return superseded();
      await storage.setItem(STORAGE_KEYS.PUSH_TOKEN_TYPE, tokenInfo.tokenType);
      if (!(await isRegistrationCurrent(options))) return superseded();
      return {
        ok: true,
        status: 'registered',
        platform,
        tokenType: tokenInfo.tokenType,
        id: response?.id,
      };
    } catch (error) {
      return {
        ok: false,
        status: 'error',
        platform,
        tokenType: tokenInfo.tokenType,
        reason: isApiError(error) ? `HTTP_${error.status}` : 'register_failed',
        message: errorSummary(error),
      };
    }
  } catch (error) {
    return {
      ok: false,
      status: 'error',
      platform,
      reason: 'unexpected_error',
      message: errorSummary(error),
    };
  }
}

async function clearStoredPushToken(): Promise<void> {
  try {
    await storage.removeItem(STORAGE_KEYS.PUSH_TOKEN);
    await storage.removeItem(STORAGE_KEYS.PUSH_TOKEN_TYPE);
  } catch {
    // Best-effort.
  }
}

/**
 * Removes this device's push token from the signed-in account. Call before clearing the
 * session so the request still carries a valid bearer token.
 */
export async function unregisterPushNotifications(target?: PushClientTarget): Promise<PushUnregisterResult> {
  const platform = currentPlatform();
  try {
    let token: string | null = null;
    try {
      token = await storage.getItem(STORAGE_KEYS.PUSH_TOKEN);
    } catch {
      token = null;
    }

    if (!token) {
      // Best effort without prompting: only read a token when permission is already granted.
      try {
        const permission = await Notifications.getPermissionsAsync();
        if (permission.status === 'granted') {
          token = (await obtainPushToken())?.token ?? null;
        }
      } catch {
        token = null;
      }
    }

    if (!token) {
      await clearStoredPushToken();
      return { ok: true, status: 'skipped', platform, reason: 'no_token' };
    }

    const client = resolveClient(target);
    try {
      const response = await client.unregisterPushToken(token);
      await clearStoredPushToken();
      return {
        ok: true,
        status: 'unregistered',
        platform,
        removed: response?.removed === true,
      };
    } catch (error) {
      await clearStoredPushToken();
      return {
        ok: false,
        status: 'error',
        platform,
        reason: isApiError(error) ? `HTTP_${error.status}` : 'unregister_failed',
        message: errorSummary(error),
      };
    }
  } catch (error) {
    return {
      ok: false,
      status: 'error',
      platform,
      reason: 'unexpected_error',
      message: errorSummary(error),
    };
  }
}
