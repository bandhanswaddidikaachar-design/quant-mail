export function isTauriDesktop(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.__TAURI_INTERNALS__?.invoke === "function"
  );
}

function normalizeCount(count: number): number {
  if (!Number.isFinite(count)) {
    return 0;
  }
  return Math.max(0, Math.floor(count));
}

export async function setUnreadBadge(count: number): Promise<boolean> {
  const safeCount = normalizeCount(count);

  if (!isTauriDesktop()) {
    if (typeof document !== "undefined") {
      document.title = safeCount > 0 ? `(${safeCount}) QuantMail` : "QuantMail";
    }
    return false;
  }

  try {
    await window.__TAURI_INTERNALS__!.invoke("set_unread_badge", { count: safeCount });
    return true;
  } catch (error) {
    console.warn("[quantmail-desktop] set_unread_badge failed", error);
    return false;
  }
}

export async function notifyNewMail(title: string, body: string): Promise<boolean> {
  if (!isTauriDesktop()) {
    return false;
  }

  try {
    await window.__TAURI_INTERNALS__!.invoke("notify_new_mail", {
      title: String(title || "New mail"),
      body: String(body || ""),
    });
    return true;
  } catch (error) {
    console.warn("[quantmail-desktop] notify_new_mail failed", error);
    return false;
  }
}

if (typeof window !== "undefined") {
  window.QuantMailDesktop = { isTauriDesktop, setUnreadBadge, notifyNewMail };
}
