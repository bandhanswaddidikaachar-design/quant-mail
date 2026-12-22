/**
 * QuantMail Mobile - Persistent & Offline Storage Abstraction
 * High-performance dual-tier storage combining fast in-memory caching with AsyncStorage persistence.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { Account, Thread, Folder } from '../types';
import { mapAccount } from './account-mapping';

export const STORAGE_KEYS = {
  ACCOUNTS: 'quantmail:accounts',
  ACTIVE_ACCOUNT_ID: 'quantmail:active_account_id',
  OFFLINE_THREADS_PREFIX: 'quantmail:threads:',
  CUSTOM_SERVER_URL: 'quantmail:custom_server_url',
  OFFLINE_DRAFTS: 'quantmail:drafts',
  AUTH_TOKEN: 'quantmail:auth_token',
  USER_PROFILE: 'quantmail:user_profile',
  PUSH_TOKEN: 'quantmail:push_token',
  PUSH_TOKEN_TYPE: 'quantmail:push_token_type',
} as const;

export class StorageClient {
  private memoryCache: Map<string, string> = new Map();
  private authListeners: Set<(token: string | null) => void> = new Set();

  /**
   * Subscribes to authentication state changes.
   */
  onAuthChange(listener: (token: string | null) => void): () => void {
    this.authListeners.add(listener);
    return () => {
      this.authListeners.delete(listener);
    };
  }

  private notifyAuthChange(token: string | null): void {
    this.authListeners.forEach((listener) => {
      try {
        listener(token);
      } catch {
        // Ignored
      }
    });
  }

  /**
   * Safely retrieves a raw string value from memory cache or AsyncStorage.
   */
  async getItem(key: string): Promise<string | null> {
    if (this.memoryCache.has(key)) {
      return this.memoryCache.get(key) ?? null;
    }

    try {
      const val = await AsyncStorage.getItem(key);
      if (val !== null) {
        this.memoryCache.set(key, val);
      }
      return val;
    } catch {
      return null;
    }
  }

  /**
   * Sets a raw string value into both in-memory cache and AsyncStorage.
   */
  async setItem(key: string, value: string): Promise<void> {
    this.memoryCache.set(key, value);
    try {
      await AsyncStorage.setItem(key, value);
    } catch {
      // In-memory fallback persists across app session
    }
  }

  /**
   * Removes a key from both in-memory cache and AsyncStorage.
   */
  async removeItem(key: string): Promise<void> {
    this.memoryCache.delete(key);
    try {
      await AsyncStorage.removeItem(key);
    } catch {
      // Fallback
    }
  }

  /**
   * Retrieves all cached Accounts.
   */
  async getAccounts(): Promise<Account[]> {
    const raw = await this.getItem(STORAGE_KEYS.ACCOUNTS);
    if (!raw) return [];
    try {
      // Older versions cached the server wire shape rather than the native model.
      const accounts: unknown = JSON.parse(raw);
      return Array.isArray(accounts) ? accounts.map(mapAccount) : [];
    } catch {
      return [];
    }
  }

  /**
   * Saves updated Accounts to storage.
   */
  async saveAccounts(accounts: Account[]): Promise<void> {
    await this.setItem(STORAGE_KEYS.ACCOUNTS, JSON.stringify(accounts.map(mapAccount)));
  }

  /**
   * Retrieves the currently active account ID.
   */
  async getActiveAccountId(): Promise<string | null> {
    return this.getItem(STORAGE_KEYS.ACTIVE_ACCOUNT_ID);
  }

  /**
   * Updates the active account ID.
   */
  async setActiveAccountId(accountId: string | null): Promise<void> {
    if (accountId === null) {
      await this.removeItem(STORAGE_KEYS.ACTIVE_ACCOUNT_ID);
    } else {
      await this.setItem(STORAGE_KEYS.ACTIVE_ACCOUNT_ID, accountId);
    }
  }

  /**
   * Retrieves cached offline threads for a given folder.
   */
  async getOfflineThreads(folder: Folder = 'INBOX'): Promise<Thread[]> {
    const key = `${STORAGE_KEYS.OFFLINE_THREADS_PREFIX}${folder}`;
    const raw = await this.getItem(key);
    if (!raw) return [];
    try {
      return JSON.parse(raw) as Thread[];
    } catch {
      return [];
    }
  }

  /**
   * Persists threads for offline browsing.
   */
  async saveOfflineThreads(threads: Thread[], folder: Folder = 'INBOX'): Promise<void> {
    const key = `${STORAGE_KEYS.OFFLINE_THREADS_PREFIX}${folder}`;
    await this.setItem(key, JSON.stringify(threads));
  }

  /**
   * Retrieves custom server URL override (e.g. self-hosted Mox instance or tunnel).
   */
  async getCustomServerUrl(): Promise<string | null> {
    return this.getItem(STORAGE_KEYS.CUSTOM_SERVER_URL);
  }

  /**
   * Sets custom server URL override.
   */
  async setCustomServerUrl(url: string | null): Promise<void> {
    if (url === null || url.trim() === '') {
      await this.removeItem(STORAGE_KEYS.CUSTOM_SERVER_URL);
    } else {
      await this.setItem(STORAGE_KEYS.CUSTOM_SERVER_URL, url.trim());
    }
  }

  /**
   * Retrieves the stored auth session token.
   */
  async getAuthToken(): Promise<string | null> {
    return this.getItem(STORAGE_KEYS.AUTH_TOKEN);
  }

  /**
   * Persists the auth session token.
   */
  async setAuthToken(token: string): Promise<void> {
    await this.setItem(STORAGE_KEYS.AUTH_TOKEN, token);
    this.notifyAuthChange(token);
  }

  /**
   * Removes the auth session token.
   */
  async removeAuthToken(): Promise<void> {
    await this.removeItem(STORAGE_KEYS.AUTH_TOKEN);
    this.notifyAuthChange(null);
  }

  /**
   * Retrieves user profile information.
   */
  async getUserProfile<T = any>(): Promise<T | null> {
    const raw = await this.getItem(STORAGE_KEYS.USER_PROFILE);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  /**
   * Persists user profile information.
   */
  async setUserProfile(profile: any): Promise<void> {
    if (profile === null || profile === undefined) {
      await this.removeItem(STORAGE_KEYS.USER_PROFILE);
    } else {
      await this.setItem(STORAGE_KEYS.USER_PROFILE, JSON.stringify(profile));
    }
  }

  /**
   * Removes user profile information.
   */
  async removeUserProfile(): Promise<void> {
    await this.removeItem(STORAGE_KEYS.USER_PROFILE);
  }

  /**
   * Clears all cached data in storage.
   */
  async clearAll(): Promise<void> {
    this.memoryCache.clear();
    this.notifyAuthChange(null);
    try {
      await AsyncStorage.clear();
    } catch {
      // Ignored
    }
  }
}

export const storage = new StorageClient();
