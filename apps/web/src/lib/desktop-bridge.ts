/**
 * Bridge between the QuantMail web app and the Tauri desktop shell.
 *
 * Every export is inert in a normal browser: nothing touches `window` beyond
 * reading `__TAURI_INTERNALS__`, so the web app behaves exactly as before.
 */

export const DEEP_LINK_EVENT = "quantmail://deep-link";
export const MAILTO_EVENT = "quantmail://mailto";

interface TauriInternals {
  invoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  transformCallback(callback: (event: unknown) => void, once?: boolean): number;
}

interface TauriEventPayload {
  event: string;
  payload: unknown;
  id: number;
}

export interface AccountDeepLink {
  provider: "google" | "microsoft";
  status: "connected" | "error" | null;
  accountId: string | null;
  code: string | null;
}

function tauriInternals(): TauriInternals | null {
  if (typeof window === "undefined") return null;
  const internals = (window as unknown as { __TAURI_INTERNALS__?: Partial<TauriInternals> })
    .__TAURI_INTERNALS__;
  if (
    !internals ||
    typeof internals.invoke !== "function" ||
    typeof internals.transformCallback !== "function"
  ) {
    return null;
  }
  return internals as TauriInternals;
}

/** True only when the page runs inside the QuantMail desktop webview. */
export function isDesktopShell(): boolean {
  return tauriInternals() !== null;
}

/**
 * OAuth client the server should use for this page. Desktop returns through the
 * quantmail:// deep link into the webview; browsers keep the same-origin redirect.
 */
export function oauthClientForShell(): "desktop" | "web" {
  return isDesktopShell() ? "desktop" : "web";
}

/** Clamp a badge count to a non-negative integer. Non-finite values become 0. */
export function normalizeUnreadCount(count: number): number {
  if (!Number.isFinite(count)) return 0;
  return Math.max(0, Math.floor(count));
}

/** Update the tray badge and unread count in the desktop shell. No-op in browsers. */
export async function setUnreadBadge(count: number): Promise<boolean> {
  const internals = tauriInternals();
  if (!internals) return false;
  try {
    await internals.invoke("set_unread_badge", { count: normalizeUnreadCount(count) });
    return true;
  } catch (error) {
    console.warn("[quantmail-desktop] set_unread_badge failed", error);
    return false;
  }
}

/** Show a native notification for new mail. No-op in browsers. */
export async function notifyNewMail(title: string, body: string): Promise<boolean> {
  const internals = tauriInternals();
  if (!internals) return false;
  try {
    await internals.invoke("notify_new_mail", {
      title: String(title || "New mail"),
      body: String(body || ""),
    });
    return true;
  } catch (error) {
    console.warn("[quantmail-desktop] notify_new_mail failed", error);
    return false;
  }
}

/** Parse a `quantmail://accounts/oauth?...` link sent by the server after OAuth. */
export function parseAccountDeepLink(raw: string): AccountDeepLink | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "quantmail:" || url.host !== "accounts" || url.pathname !== "/oauth") {
    return null;
  }
  const provider = (url.searchParams.get("provider") ?? "").toLowerCase();
  if (provider !== "google" && provider !== "microsoft") return null;
  const status = url.searchParams.get("status");
  return {
    provider,
    status: status === "connected" || status === "error" ? status : null,
    accountId: url.searchParams.get("accountId"),
    code: url.searchParams.get("code"),
  };
}

/**
 * Subscribe to a Tauri event in the desktop webview. Returns an unsubscribe
 * function. No-op in browsers.
 */
function listenTauriEvent(event: string, handler: (payload: unknown) => void): () => void {
  const internals = tauriInternals();
  if (!internals) return () => {};

  const callbackId = internals.transformCallback((message) => {
    handler((message as TauriEventPayload).payload);
  });

  const listening = internals
    .invoke<number>("plugin:event|listen", { event, target: { kind: "Any" }, handler: callbackId })
    .catch((error: unknown) => {
      console.warn(`[quantmail-desktop] listen ${event} failed`, error);
      return null;
    });

  return () => {
    void listening.then((eventId) => {
      if (eventId === null) return;
      return internals.invoke("plugin:event|unlisten", { event, eventId });
    });
  };
}

/**
 * Receive quantmail:// deep links in the desktop webview. Links that arrived
 * before this listener existed (cold start) are drained from the Rust queue.
 * Returns an unsubscribe function. No-op in browsers.
 */
export function onDeepLink(handler: (url: string) => void): () => void {
  const internals = tauriInternals();
  if (!internals) return () => {};

  const deliver = (urls: unknown) => {
    if (!Array.isArray(urls)) return;
    for (const url of urls) {
      if (typeof url === "string") handler(url);
    }
  };

  const unsubscribe = listenTauriEvent(DEEP_LINK_EVENT, deliver);

  // Listen first, then drain, so no link falls between the two steps.
  internals
    .invoke<string[]>("take_pending_deep_links")
    .then(deliver)
    .catch((error: unknown) => {
      console.warn("[quantmail-desktop] take_pending_deep_links failed", error);
    });

  return unsubscribe;
}

/** Receive mailto: links clicked in the desktop webview, so the app can open Compose. */
export function onMailto(handler: (url: string) => void): () => void {
  return listenTauriEvent(MAILTO_EVENT, (payload) => {
    if (typeof payload === "string") handler(payload);
  });
}
