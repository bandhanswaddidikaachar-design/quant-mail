interface QuantMailTauriInternals {
  invoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T>;
}

interface Window {
  __TAURI_INTERNALS__?: QuantMailTauriInternals;
  QuantMailDesktop?: {
    isTauriDesktop: () => boolean;
    setUnreadBadge: (count: number) => Promise<boolean>;
    notifyNewMail: (title: string, body: string) => Promise<boolean>;
  };
}
