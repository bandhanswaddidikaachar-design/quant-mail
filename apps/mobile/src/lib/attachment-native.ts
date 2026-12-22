/**
 * QuantMail Mobile - native "save to cache and share/open" runtime for attachments.
 *
 * This is the no-new-dependency version: the app has no expo-file-system / expo-sharing in
 * apps/mobile/package.json, so `available` is false and attachment-runtime.ts skips the
 * 'native-share' and 'inline-share' steps. The gated patch B (native-share.patch) replaces this
 * single file and adds the two dependencies; no other file changes.
 */

import { AttachmentOpenError } from './attachment-open';

export interface NativeSaveShareInput {
  filename: string;
  contentType: string;
  /** Authenticated download: absolute content URL plus the Authorization header. */
  download?: { uri: string; headers: Record<string, string> };
  /** Inline bytes (base64) already present in the thread payload. */
  base64?: string;
}

export interface NativeAttachmentRuntime {
  available: boolean;
  saveAndShare(input: NativeSaveShareInput): Promise<void>;
}

export const nativeAttachmentRuntime: NativeAttachmentRuntime = {
  available: false,
  async saveAndShare(): Promise<void> {
    throw new AttachmentOpenError('unsupported', 'Saving attachments needs expo-file-system and expo-sharing');
  },
};
