/**
 * Unsaved-changes guard for in-place Settings sub-screens (pure; no React Native imports).
 *
 * SettingsScreen renders sub-screens without navigator routes, so both back paths (the header
 * chevron and Android hardware Back) end in setPage(null), which unmounts the page and drops its
 * local draft. A page with a draft registers a guard on this gate; every back request runs the
 * guard first and only closes when the guard does not consume it.
 */

/** Returns true when it handled the back request itself (prompted or blocked), so the page stays. */
export type PageBackGuard = () => boolean;

export interface PageBackGate {
  /** Installs the current page's guard; the returned cleanup removes it only if still current. */
  register(guard: PageBackGuard | null): () => void;
  /** Runs the guard, then calls close() unless the guard consumed the request. */
  request(close: () => void): void;
}

export function createPageBackGate(): PageBackGate {
  let current: PageBackGuard | null = null;
  return {
    register(guard) {
      current = guard;
      return () => {
        if (current === guard) current = null;
      };
    },
    request(close) {
      const guard = current;
      if (guard && guard()) return;
      close();
    },
  };
}

export type UnsavedBackDecision = 'close' | 'confirm' | 'block';

/**
 * While a save is in flight, back is blocked so the request finishes and either closes the page
 * (success) or leaves the error and draft visible (failure). A dirty draft asks before discarding.
 */
export function unsavedBackDecision(state: { dirty: boolean; saving: boolean }): UnsavedBackDecision {
  if (state.saving) return 'block';
  return state.dirty ? 'confirm' : 'close';
}

export interface SignatureDraft {
  signature: string;
  enabled: boolean;
}

/** Initial draft from prefs, matching what SignatureScreen shows on open. */
export function signatureDraftFromPrefs(prefs: { signature?: unknown; signatureEnabled?: unknown }): SignatureDraft {
  return {
    signature: typeof prefs.signature === 'string' ? prefs.signature : '',
    enabled: prefs.signatureEnabled === true,
  };
}

export function signatureDraftDirty(initial: SignatureDraft, draft: SignatureDraft): boolean {
  return initial.signature !== draft.signature || initial.enabled !== draft.enabled;
}
