import { ApiError } from '@/lib/api';

/** Message for a failed restore. A viewer's restore returns 403, so the copy says why. */
export function restoreErrorText(cause: unknown): string {
  if (cause instanceof ApiError) {
    if (cause.status === 403) return 'You need edit access to restore an earlier version.';
    if (cause.status === 404) return 'This file is no longer available.';
    if (cause.status === 409) return 'This file is still uploading. Try again when it is ready.';
  }
  return 'Could not restore this version. Try again.';
}
