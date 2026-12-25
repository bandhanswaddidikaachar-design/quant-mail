import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEEP_LINK_EVENT,
  isDesktopShell,
  normalizeUnreadCount,
  notifyNewMail,
  oauthClientForShell,
  onDeepLink,
  parseAccountDeepLink,
  setUnreadBadge,
} from "./desktop-bridge";

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

const PENDING = "quantmail://accounts/oauth?provider=google&status=connected&accountId=a1";
const LIVE = "quantmail://accounts/oauth?provider=microsoft&status=error&code=OAUTH_FAILED";

function installWindow(value: unknown): void {
  Object.assign(globalThis, { window: value });
}

function installDesktop(invoke: Invoke, transformCallback: (cb: (e: unknown) => void) => number) {
  installWindow({ __TAURI_INTERNALS__: { invoke, transformCallback } });
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
  vi.restoreAllMocks();
});

describe("parseAccountDeepLink", () => {
  it("parses a connected account link", () => {
    expect(parseAccountDeepLink("quantmail://accounts/oauth?provider=google&status=connected&accountId=abc%20d")).toEqual({
      provider: "google",
      status: "connected",
      accountId: "abc d",
      code: null,
    });
  });

  it("parses an error link with its code", () => {
    expect(parseAccountDeepLink(LIVE)).toEqual({
      provider: "microsoft",
      status: "error",
      accountId: null,
      code: "OAUTH_FAILED",
    });
  });

  it("rejects links that are not account OAuth returns", () => {
    expect(parseAccountDeepLink("https://quantmail.in/?connected=google")).toBeNull();
    expect(parseAccountDeepLink("quantmail://accounts/other?provider=google")).toBeNull();
    expect(parseAccountDeepLink("quantmail://accounts/oauth?provider=yahoo")).toBeNull();
    expect(parseAccountDeepLink("not a url")).toBeNull();
  });
});

describe("normalizeUnreadCount", () => {
  it("clamps and floors counts", () => {
    expect(normalizeUnreadCount(4.9)).toBe(4);
    expect(normalizeUnreadCount(-3)).toBe(0);
    expect(normalizeUnreadCount(Number.NaN)).toBe(0);
    expect(normalizeUnreadCount(Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe("browser (no Tauri internals)", () => {
  it("stays inert and does not touch the page", async () => {
    installWindow({});
    expect(isDesktopShell()).toBe(false);
    expect(oauthClientForShell()).toBe("web");
    expect(await setUnreadBadge(3)).toBe(false);
    expect(await notifyNewMail("t", "b")).toBe(false);
    const unsubscribe = onDeepLink(() => {
      throw new Error("must not deliver in browser");
    });
    unsubscribe();
  });
});

describe("desktop shell", () => {
  it("uses the desktop OAuth client and sends a clamped unread count", async () => {
    const invoke = vi.fn<Invoke>(async () => undefined);
    installDesktop(invoke, () => 1);
    expect(oauthClientForShell()).toBe("desktop");
    expect(await setUnreadBadge(4.7)).toBe(true);
    expect(invoke).toHaveBeenCalledWith("set_unread_badge", { count: 4 });
  });

  it("returns false when the badge command fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    installDesktop(async () => {
      throw new Error("ipc down");
    }, () => 1);
    expect(await setUnreadBadge(2)).toBe(false);
  });

  it("drains cold-start links and delivers live events, then unlistens", async () => {
    let captured: ((e: unknown) => void) | undefined;
    const calls: Array<[string, Record<string, unknown> | undefined]> = [];
    const invoke: Invoke = async (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === "plugin:event|listen") return 11;
      if (cmd === "take_pending_deep_links") return [PENDING];
      return undefined;
    };
    installDesktop(invoke, (cb) => {
      captured = cb;
      return 3;
    });

    const seen: string[] = [];
    const unsubscribe = onDeepLink((url) => seen.push(url));
    await flush();
    expect(seen).toEqual([PENDING]);
    expect(calls[0]).toEqual([
      "plugin:event|listen",
      { event: DEEP_LINK_EVENT, target: { kind: "Any" }, handler: 3 },
    ]);

    captured?.({ event: DEEP_LINK_EVENT, payload: [LIVE], id: 1 });
    expect(seen).toEqual([PENDING, LIVE]);

    unsubscribe();
    await flush();
    expect(calls[calls.length - 1]).toEqual([
      "plugin:event|unlisten",
      { event: DEEP_LINK_EVENT, eventId: 11 },
    ]);
  });
});
