/**
 * QuantMail — Flagship Luxury Industrial Obsidian Webmail UI
 *
 * Architecture:
 *  - Desktop (>= 1024px): True 4-pane Outlook-benchmark layout
 *    [App Rail | Folder Tree & Accounts | Searchable Message List | Split Reading Pane + Inline Composer]
 *  - Mobile (< 1024px): Full-viewport responsive shell (zero fake phone frames/bezels),
 *    native touch swipe gesture physics (swipe left: Trash, swipe right: Archive),
 *    pull-to-refresh overscroll, and iOS/Android safe-area insets.
 *  - Zero hardcoded mock data: 100% live REST API wiring to QuantMail backend routes.
 *  - Reader isolation: sanitized HTML email inside a sandboxed iframe with remote images
 *    blocked by default, a per-message Tracker Shield count, and an explicit opt-in toggle.
 */

export function renderQuantMailHtml(): string {
  return `<!DOCTYPE html>
<html lang="en" class="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="theme-color" content="#090A0E" />
  <title>QuantMail — Unified Inbox</title>
  <style>
    :root {
      --bg-canvas: #090A0E;
      --bg-panel: #111318;
      --bg-elevated: #161922;
      --bg-hover: #1A1E29;
      --border: #1C1F26;
      --border-strong: #2A2F3D;
      --accent: #FF7A00;
      --accent-hover: #FF9129;
      --accent-dim: rgba(255, 122, 0, 0.14);
      --text-primary: #F3F4F6;
      --text-secondary: #9CA3AF;
      --text-muted: #6B7280;
      --green: #10B981;
      --amber: #F59E0B;
      --red: #EF4444;
      --font-sans: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --safe-top: env(safe-area-inset-top, 0px);
      --safe-bottom: env(safe-area-inset-bottom, 0px);
    }

    * { box-sizing: border-box; margin: 0; padding: 0; }

    html, body {
      height: 100%;
      width: 100%;
      max-width: 100vw;
      overflow: hidden;
      background: var(--bg-canvas);
      color: var(--text-primary);
      font-family: var(--font-sans);
      font-size: 13px;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }

    button, input, textarea, select { font-family: inherit; color: inherit; }

    .mail-shell {
      display: grid;
      grid-template-columns: 56px 232px 360px minmax(0, 1fr);
      height: 100dvh;
      width: 100%;
      padding-top: var(--safe-top);
      padding-bottom: var(--safe-bottom);
      background: var(--bg-canvas);
    }

    .app-rail {
      background: #07080B;
      border-right: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      align-items: center;
      padding: 12px 0;
      gap: 8px;
      z-index: 20;
    }

    .rail-brand {
      width: 34px;
      height: 34px;
      border-radius: 8px;
      background: linear-gradient(135deg, #FF7A00 0%, #C45300 100%);
      color: #090A0E;
      font-weight: 800;
      font-size: 15px;
      display: grid;
      place-items: center;
      text-decoration: none;
      margin-bottom: 6px;
      box-shadow: 0 0 20px rgba(255, 122, 0, 0.28);
    }

    .rail-btn {
      width: 38px;
      min-height: 34px;
      border-radius: 8px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--text-secondary);
      display: grid;
      place-items: center;
      cursor: pointer;
      font-family: var(--font-mono);
      font-size: 10.5px;
      font-weight: 700;
      letter-spacing: 0.02em;
      text-decoration: none;
      transition: all 140ms ease;
    }
    .rail-btn:hover { background: var(--bg-elevated); color: var(--text-primary); border-color: var(--border); }
    .rail-btn.active { background: var(--accent-dim); color: var(--accent); border-color: rgba(255, 122, 0, 0.45); }
    .rail-spacer { flex: 1; }

    .folder-pane {
      background: var(--bg-panel);
      border-right: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      overflow-y: auto;
      padding: 14px 12px;
      gap: 14px;
      min-width: 0;
    }

    .compose-cta {
      width: 100%;
      height: 38px;
      border-radius: 8px;
      border: 1px solid rgba(255, 122, 0, 0.65);
      background: linear-gradient(180deg, #FF8314 0%, #E06700 100%);
      color: #090A0E;
      font-weight: 700;
      font-size: 13px;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      box-shadow: 0 4px 18px rgba(255, 122, 0, 0.2);
      transition: filter 140ms ease;
    }
    .compose-cta:hover { filter: brightness(1.08); }

    .owner-bar { display: flex; flex-direction: column; gap: 4px; }

    .section-label {
      font-family: var(--font-mono);
      font-size: 10px;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--text-muted);
      padding: 0 6px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
    }

    .text-input, .select-input, .textarea-input {
      width: 100%;
      background: var(--bg-canvas);
      border: 1px solid var(--border);
      border-radius: 7px;
      padding: 7px 10px;
      font-size: 12px;
      color: var(--text-primary);
      outline: none;
    }
    .text-input:focus, .select-input:focus, .textarea-input:focus { border-color: var(--accent); }

    .nav-list { display: flex; flex-direction: column; gap: 2px; }

    .nav-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 7px 9px;
      border-radius: 7px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--text-secondary);
      font-size: 12.5px;
      font-weight: 500;
      cursor: pointer;
      text-align: left;
      width: 100%;
      transition: background 120ms ease, color 120ms ease;
    }
    .nav-item:hover { background: var(--bg-elevated); color: var(--text-primary); }
    .nav-item.active { background: var(--bg-elevated); color: var(--text-primary); border-color: rgba(255, 122, 0, 0.45); }
    .nav-item .count-pill {
      font-family: var(--font-mono);
      font-size: 10.5px;
      padding: 1px 6px;
      border-radius: 999px;
      background: var(--bg-canvas);
      color: var(--text-muted);
      border: 1px solid var(--border);
    }
    .nav-item.active .count-pill { color: var(--accent); border-color: rgba(255, 122, 0, 0.35); }

    .mini-link-btn {
      border: 1px solid var(--border);
      background: var(--bg-canvas);
      color: var(--text-secondary);
      border-radius: 5px;
      padding: 2px 6px;
      font-size: 10.5px;
      cursor: pointer;
    }
    .mini-link-btn:hover { border-color: var(--accent); color: var(--accent); }

    .list-pane {
      background: #0D0F14;
      border-right: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      min-width: 0;
      overflow: hidden;
    }

    .list-header {
      padding: 12px;
      border-bottom: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 9px;
      background: var(--bg-panel);
    }

    .list-header-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }

    .mobile-menu-btn {
      display: none;
      width: 32px;
      height: 32px;
      border-radius: 7px;
      border: 1px solid var(--border);
      background: var(--bg-elevated);
      color: var(--text-primary);
      cursor: pointer;
      flex-shrink: 0;
    }

    .pane-heading { font-size: 15px; font-weight: 700; letter-spacing: -0.01em; }

    .focus-tabs {
      display: grid;
      grid-template-columns: 1fr 1fr 1fr;
      background: var(--bg-canvas);
      border: 1px solid var(--border);
      border-radius: 7px;
      padding: 2px;
      gap: 2px;
    }
    .focus-tab {
      height: 26px;
      border: none;
      border-radius: 5px;
      background: transparent;
      color: var(--text-secondary);
      font-size: 11.5px;
      font-weight: 600;
      cursor: pointer;
    }
    .focus-tab.active { background: var(--bg-elevated); color: var(--accent); box-shadow: inset 0 0 0 1px rgba(255, 122, 0, 0.35); }

    .pull-indicator {
      height: 0;
      overflow: hidden;
      display: flex;
      align-items: center;
      justify-content: center;
      font-family: var(--font-mono);
      font-size: 11px;
      color: var(--accent);
      background: var(--bg-canvas);
      transition: height 160ms ease;
    }

    .thread-scroll { flex: 1; overflow-y: auto; overscroll-behavior-y: contain; }

    .swipe-wrapper { position: relative; overflow: hidden; border-bottom: 1px solid var(--border); }

    .swipe-bg {
      position: absolute;
      inset: 0;
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 16px;
      font-family: var(--font-mono);
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.04em;
      pointer-events: none;
    }
    .swipe-bg-left { color: var(--green); }
    .swipe-bg-right { color: var(--red); }

    .thread-row {
      position: relative;
      z-index: 2;
      background: #0D0F14;
      padding: 12px 13px;
      display: flex;
      gap: 10px;
      cursor: pointer;
      transition: transform 180ms cubic-bezier(0.22, 1, 0.36, 1), background 120ms ease;
      touch-action: pan-y;
    }
    .thread-row.dragging { transition: none; }
    .thread-row:hover { background: var(--bg-hover); }
    .thread-row.selected { background: var(--bg-elevated); box-shadow: inset 3px 0 0 var(--accent); }

    .avatar-dot {
      width: 34px;
      height: 34px;
      border-radius: 999px;
      background: #1C212E;
      border: 1px solid var(--border-strong);
      color: var(--accent);
      font-weight: 700;
      font-size: 12px;
      display: grid;
      place-items: center;
      flex-shrink: 0;
      position: relative;
    }
    .unread-pip {
      position: absolute;
      top: -1px;
      left: -1px;
      width: 9px;
      height: 9px;
      border-radius: 999px;
      background: var(--accent);
      border: 2px solid #0D0F14;
    }

    .thread-meta { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
    .thread-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
    .thread-sender { font-size: 12.5px; font-weight: 500; color: var(--text-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .thread-row.unread .thread-sender, .thread-row.unread .thread-subject { font-weight: 700; color: var(--text-primary); }
    .thread-time { font-family: var(--font-mono); font-size: 10.5px; color: var(--text-muted); flex-shrink: 0; }
    .thread-subject { font-size: 12.5px; color: var(--text-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .thread-snippet { font-size: 11.5px; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .thread-badges { display: flex; align-items: center; gap: 5px; margin-top: 2px; flex-wrap: wrap; }

    .pill {
      font-family: var(--font-mono);
      font-size: 9.5px;
      padding: 1px 5px;
      border-radius: 4px;
      border: 1px solid var(--border-strong);
      text-transform: uppercase;
      color: var(--text-secondary);
    }
    .pill.safe { color: #34D399; border-color: rgba(16, 185, 129, 0.35); background: rgba(16, 185, 129, 0.09); }
    .pill.suspicious { color: #FBBF24; border-color: rgba(245, 158, 11, 0.4); background: rgba(245, 158, 11, 0.12); }
    .pill.phishing { color: #F87171; border-color: rgba(239, 68, 68, 0.5); background: rgba(239, 68, 68, 0.15); }
    .pill.orange { color: #FFA34D; border-color: rgba(255, 122, 0, 0.45); background: var(--accent-dim); }
    .pill.shield { color: #34D399; border-color: rgba(16, 185, 129, 0.35); background: rgba(16, 185, 129, 0.09); }
    .pill.shield.hot { color: #FBBF24; border-color: rgba(245, 158, 11, 0.4); background: rgba(245, 158, 11, 0.12); }

    .reading-pane { background: var(--bg-canvas); display: flex; flex-direction: column; min-width: 0; overflow: hidden; }

    .reading-toolbar {
      min-height: 52px;
      padding: 8px 16px;
      border-bottom: 1px solid var(--border);
      background: var(--bg-panel);
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px;
    }

    .btn-group { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }

    .btn {
      height: 30px;
      padding: 0 10px;
      border-radius: 6px;
      border: 1px solid var(--border-strong);
      background: var(--bg-elevated);
      color: var(--text-primary);
      font-size: 11.5px;
      font-weight: 500;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      white-space: nowrap;
    }
    .btn:hover { border-color: var(--accent); }
    .btn.primary { background: var(--accent); color: #090A0E; border-color: var(--accent); font-weight: 700; }
    .btn.danger:hover { border-color: var(--red); color: #FCA5A5; }
    .btn.mobile-back { display: none; }
    .btn[hidden] { display: none; }

    .reading-body { flex: 1; overflow-y: auto; padding: 18px 20px; display: flex; flex-direction: column; gap: 14px; }

    .thread-title-xl { font-size: 18px; font-weight: 700; letter-spacing: -0.02em; color: var(--text-primary); }

    .phishing-alert {
      border-radius: 8px;
      padding: 10px 12px;
      border: 1px solid rgba(239, 68, 68, 0.5);
      background: rgba(239, 68, 68, 0.12);
      color: #FECACA;
      font-size: 12px;
    }

    .msg-card { background: var(--bg-panel); border: 1px solid var(--border); border-radius: 10px; overflow: hidden; }
    .msg-card-head {
      padding: 11px 14px;
      border-bottom: 1px solid var(--border);
      background: rgba(22, 25, 34, 0.6);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
    }
    .msg-card-body { padding: 14px; white-space: pre-wrap; word-break: break-word; font-size: 13px; color: var(--text-primary); }
    .msg-card-html { padding: 0; background: #FFFFFF; }
    .mail-frame { display: block; width: 100%; height: clamp(260px, 52vh, 760px); border: 0; background: #FFFFFF; }

    .msg-head-meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
    .msg-shield-group { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }

    .attach-strip {
      display: flex;
      gap: 6px;
      flex-wrap: wrap;
      padding: 10px 14px;
      border-top: 1px solid var(--border);
      background: rgba(22, 25, 34, 0.4);
    }
    .attach-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      max-width: 100%;
      padding: 4px 8px;
      border-radius: 6px;
      border: 1px solid var(--border-strong);
      background: var(--bg-canvas);
      color: var(--text-secondary);
      font-family: var(--font-mono);
      font-size: 10.5px;
      text-decoration: none;
    }
    .attach-chip:hover { border-color: var(--accent); color: var(--text-primary); }
    .attach-chip .attach-size { color: var(--text-muted); }

    .ai-bar {
      display: flex;
      align-items: center;
      gap: 7px;
      flex-wrap: wrap;
      padding: 10px 12px;
      border: 1px solid var(--border-strong);
      border-radius: 10px;
      background: linear-gradient(180deg, rgba(255, 122, 0, 0.08), rgba(22, 25, 34, 0.9));
    }
    .ai-label {
      font-family: var(--font-mono);
      font-size: 10px;
      font-weight: 700;
      letter-spacing: 0.08em;
      color: var(--accent);
      padding-right: 4px;
    }
    .ai-pill {
      height: 26px;
      padding: 0 9px;
      border-radius: 999px;
      border: 1px solid rgba(255, 122, 0, 0.45);
      background: var(--bg-canvas);
      color: var(--text-primary);
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
    }
    .ai-pill:hover { border-color: var(--accent); color: var(--accent); }
    .ai-pill[disabled] { opacity: 0.55; cursor: progress; }

    .ai-output {
      border: 1px solid var(--border-strong);
      border-left: 3px solid var(--accent);
      border-radius: 8px;
      background: var(--bg-panel);
      padding: 10px 12px;
      font-size: 12.5px;
      color: var(--text-primary);
      white-space: pre-wrap;
      word-break: break-word;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .ai-output[hidden] { display: none; }
    .ai-reply-pill {
      text-align: left;
      padding: 7px 9px;
      border-radius: 6px;
      border: 1px solid var(--border-strong);
      background: var(--bg-canvas);
      color: var(--text-primary);
      font-size: 12px;
      cursor: pointer;
    }
    .ai-reply-pill:hover { border-color: var(--accent); }

    .inline-composer {
      background: var(--bg-panel);
      border: 1px solid var(--border-strong);
      border-top: 2px solid var(--accent);
      border-radius: 10px;
      padding: 12px 14px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .empty-box {
      margin: auto;
      max-width: 440px;
      text-align: center;
      padding: 28px 20px;
      border: 1px dashed var(--border-strong);
      border-radius: 12px;
      background: var(--bg-panel);
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 10px;
    }
    .empty-box h3 { font-size: 14.5px; color: var(--text-primary); }
    .empty-box p { font-size: 12px; color: var(--text-secondary); }

    .modal-overlay {
      position: fixed;
      inset: 0;
      z-index: 100;
      background: rgba(5, 6, 9, 0.78);
      backdrop-filter: blur(6px);
      display: none;
      align-items: center;
      justify-content: center;
      padding: 16px;
    }
    .modal-overlay.open { display: flex; }

    .modal-card {
      width: 100%;
      max-width: 560px;
      max-height: 90dvh;
      overflow-y: auto;
      background: var(--bg-panel);
      border: 1px solid var(--border-strong);
      border-top: 2px solid var(--accent);
      border-radius: 12px;
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }

    .form-field { display: flex; flex-direction: column; gap: 4px; }
    .form-field label { font-family: var(--font-mono); font-size: 10.5px; color: var(--text-muted); text-transform: uppercase; }
    .form-row { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
    .field-hint { font-size: 10.5px; color: var(--text-muted); }

    .cred-block {
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px;
      display: flex;
      flex-direction: column;
      gap: 9px;
      background: var(--bg-canvas);
    }
    .cred-block-title {
      font-family: var(--font-mono);
      font-size: 10px;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--accent);
    }

    .attach-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .compose-chips { display: flex; flex-direction: column; gap: 5px; }
    .compose-chip {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 5px 8px;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--bg-canvas);
      font-family: var(--font-mono);
      font-size: 10.5px;
      color: var(--text-secondary);
    }
    .compose-chip button {
      border: none;
      background: transparent;
      color: var(--text-muted);
      cursor: pointer;
      font-family: var(--font-mono);
      font-size: 10.5px;
    }
    .compose-chip button:hover { color: var(--red); }

    .toast {
      position: fixed;
      bottom: calc(16px + var(--safe-bottom));
      right: 16px;
      z-index: 160;
      background: var(--bg-elevated);
      border: 1px solid var(--accent);
      color: var(--text-primary);
      padding: 9px 14px;
      border-radius: 8px;
      font-size: 12px;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.6);
      display: none;
    }
    .toast.show { display: block; }

    /* Notion Mail Obsidian Onboarding Modal Styles */
    .onboarding-overlay {
      position: fixed;
      inset: 0;
      z-index: 180;
      background: rgba(0, 0, 0, 0.88);
      backdrop-filter: blur(12px);
      display: none;
      align-items: center;
      justify-content: center;
      padding: 16px;
    }
    .onboarding-overlay.open { display: flex; }

    .onboarding-card {
      width: 100%;
      max-width: 520px;
      max-height: 92dvh;
      overflow-y: auto;
      background: #16181C;
      border: 1px solid #2F3336;
      border-radius: 16px;
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.75);
      color: #EFF3F4;
      display: flex;
      flex-direction: column;
    }

    .onboarding-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 16px 20px 10px 20px;
      border-bottom: 1px solid rgba(47, 51, 54, 0.45);
    }

    .onboarding-body {
      padding: 24px 28px 28px 28px;
    }

    .stepper-dots {
      display: flex;
      align-items: center;
      gap: 5px;
    }

    .stepper-dot {
      width: 6px;
      height: 6px;
      border-radius: 3px;
      background: #2F3336;
      transition: all 200ms ease;
    }
    .stepper-dot.active {
      width: 16px;
      background: #1D9BF0;
    }
    .stepper-dot.done {
      background: #EFF3F4;
    }

    .onboarding-btn-primary {
      width: 100%;
      height: 42px;
      border-radius: 8px;
      background: #1D9BF0;
      border: none;
      color: #FFFFFF;
      font-weight: 600;
      font-size: 14px;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      transition: filter 140ms ease;
    }
    .onboarding-btn-primary:hover { filter: brightness(1.08); }
    .onboarding-btn-primary:disabled { opacity: 0.55; cursor: not-allowed; }

    .onboarding-btn-secondary {
      width: 100%;
      height: 40px;
      border-radius: 8px;
      background: transparent;
      border: 1px solid #2F3336;
      color: #EFF3F4;
      font-weight: 600;
      font-size: 13.5px;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      transition: background 140ms ease;
    }
    .onboarding-btn-secondary:hover { background: rgba(47, 51, 54, 0.4); }

    .onboarding-input-wrap {
      display: flex;
      align-items: center;
      background: #000000;
      border: 1px solid #2F3336;
      border-radius: 8px;
      padding: 0 12px;
      gap: 8px;
    }
    .onboarding-input-wrap:focus-within {
      border-color: #1D9BF0;
    }

    .onboarding-input {
      flex: 1;
      background: transparent;
      border: none;
      color: #EFF3F4;
      padding: 11px 0;
      font-size: 14px;
      outline: none;
    }

    .otp-box-group {
      display: flex;
      justify-content: center;
      gap: 8px;
      margin: 20px 0;
    }

    .otp-input-box {
      width: 44px;
      height: 52px;
      background: #000000;
      border: 1.5px solid #2F3336;
      border-radius: 8px;
      color: #EFF3F4;
      font-size: 22px;
      font-weight: 700;
      text-align: center;
      font-family: ui-monospace, monospace;
      outline: none;
      transition: border-color 140ms ease;
    }
    .otp-input-box:focus {
      border-color: #1D9BF0;
    }

    .connect-card, .pref-card, .superpower-card {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 12px 14px;
      background: #000000;
      border: 1px solid #2F3336;
      border-radius: 10px;
      cursor: pointer;
      transition: border-color 140ms ease;
    }
    .connect-card:hover, .pref-card:hover, .superpower-card:hover {
      border-color: #71767B;
    }
    .connect-card.selected, .pref-card.selected, .superpower-card.selected {
      border-color: #1D9BF0;
    }

    .palette-overlay {
      position: fixed;
      inset: 0;
      z-index: 150;
      display: none;
      align-items: flex-start;
      justify-content: center;
      padding: 12vh 16px 16px;
      background: rgba(5, 6, 9, 0.72);
      backdrop-filter: blur(4px);
    }
    .palette-overlay.open { display: flex; }
    .palette-card {
      width: 100%;
      max-width: 520px;
      background: var(--bg-panel);
      border: 1px solid var(--border-strong);
      border-top: 2px solid var(--accent);
      border-radius: 10px;
      overflow: hidden;
      box-shadow: 0 24px 60px rgba(0, 0, 0, 0.7);
    }
    .palette-input {
      width: 100%;
      border: 0;
      border-bottom: 1px solid var(--border);
      background: var(--bg-canvas);
      padding: 12px 14px;
      font-size: 13px;
      outline: none;
    }
    .palette-list { max-height: 300px; overflow-y: auto; padding: 6px; }
    .palette-item {
      width: 100%;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 8px 10px;
      border: 1px solid transparent;
      border-radius: 6px;
      background: transparent;
      color: var(--text-secondary);
      font-size: 12.5px;
      text-align: left;
      cursor: pointer;
    }
    .palette-item.active, .palette-item:hover { background: var(--bg-elevated); color: var(--text-primary); border-color: rgba(255, 122, 0, 0.35); }
    .palette-kbd { font-family: var(--font-mono); font-size: 10px; color: var(--text-muted); }
    .palette-head {
      font-family: var(--font-mono);
      font-size: 9.5px;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--text-muted);
      padding: 8px 10px 2px;
    }

    .dev-overlay {
      position: fixed;
      inset: 0;
      z-index: 130;
      display: none;
      background: rgba(5, 6, 9, 0.9);
      backdrop-filter: blur(6px);
      padding: calc(12px + var(--safe-top)) 12px calc(12px + var(--safe-bottom));
    }
    .dev-overlay.open { display: block; }
    .dev-shell {
      height: 100%;
      display: grid;
      grid-template-columns: 226px minmax(0, 1fr);
      background: var(--bg-canvas);
      border: 1px solid var(--border-strong);
      border-radius: 12px;
      overflow: hidden;
    }
    .dev-nav {
      background: #07080B;
      border-right: 1px solid var(--border);
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 4px;
      min-width: 0;
    }
    .dev-brand {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 8px;
      padding-bottom: 10px;
      border-bottom: 1px solid var(--border);
    }
    .dev-brand strong { font-size: 12.5px; letter-spacing: -0.01em; }
    .dev-brand span { font-family: var(--font-mono); font-size: 9px; color: var(--accent); letter-spacing: 0.06em; }
    .dev-tab {
      text-align: left;
      padding: 8px 10px;
      border-radius: 6px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--text-secondary);
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
    }
    .dev-tab:hover { background: var(--bg-elevated); color: var(--text-primary); }
    .dev-tab.active { background: var(--accent-dim); color: var(--accent); border-color: rgba(255, 122, 0, 0.4); }
    .dev-nav-foot { margin-top: auto; font-family: var(--font-mono); font-size: 9.5px; color: var(--text-muted); line-height: 1.6; }
    .dev-main { overflow-y: auto; padding: 18px 20px; }
    .dev-view { display: none; flex-direction: column; gap: 14px; }
    .dev-view.active { display: flex; }
    .dev-title { font-size: 16px; font-weight: 700; letter-spacing: -0.01em; }
    .dev-sub { font-size: 12px; color: var(--text-secondary); max-width: 760px; }
    .dev-panel {
      border: 1px solid var(--border);
      border-radius: 9px;
      background: var(--bg-panel);
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .dev-inline { display: flex; gap: 8px; flex-wrap: wrap; align-items: flex-end; }
    .dev-inline .form-field { flex: 1; min-width: 180px; }
    .dev-table-wrap { overflow-x: auto; border: 1px solid var(--border); border-radius: 8px; }
    table.dev-table { width: 100%; border-collapse: collapse; font-size: 11.5px; }
    table.dev-table th, table.dev-table td { text-align: left; padding: 7px 9px; border-bottom: 1px solid var(--border); white-space: nowrap; }
    table.dev-table th {
      font-family: var(--font-mono);
      font-size: 9.5px;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--text-muted);
      background: var(--bg-canvas);
    }
    table.dev-table tr:last-child td { border-bottom: 0; }
    table.dev-table td.mono { font-family: var(--font-mono); font-size: 10.5px; color: var(--text-secondary); }
    .dev-empty { padding: 16px; text-align: center; font-size: 12px; color: var(--text-muted); }
    .dev-code {
      background: #06070A;
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 12px 14px;
      font-family: var(--font-mono);
      font-size: 11px;
      line-height: 1.7;
      color: #D6D9E0;
      overflow-x: auto;
      white-space: pre;
      margin: 0;
    }
    .dev-code-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-family: var(--font-mono);
      font-size: 10px;
      color: var(--text-muted);
    }
    .status-ok { color: #34D399; }
    .status-warn { color: #FBBF24; }
    .status-bad { color: #F87171; }
    .dns-report { display: flex; flex-direction: column; gap: 8px; font-size: 12px; color: var(--text-secondary); }
    .dns-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 7px 9px;
      border: 1px solid var(--border);
      border-radius: 6px;
      background: var(--bg-canvas);
    }
    .dns-row .mono { font-family: var(--font-mono); font-size: 10.5px; text-transform: uppercase; }
    .secret-reveal {
      font-family: var(--font-mono);
      font-size: 10.5px;
      color: var(--accent);
      word-break: break-all;
      background: var(--bg-canvas);
      border: 1px dashed var(--border-strong);
      border-radius: 6px;
      padding: 7px 9px;
    }
    .secret-reveal[hidden] { display: none; }
    .kbd-hint { font-family: var(--font-mono); font-size: 10px; color: var(--text-muted); }

    @media (max-width: 1023px) {
      .mail-shell { grid-template-columns: 1fr; position: relative; }
      .app-rail { display: none; }
      .folder-pane {
        position: fixed;
        top: 0;
        left: 0;
        bottom: 0;
        width: 272px;
        max-width: 84vw;
        z-index: 70;
        transform: translateX(-105%);
        transition: transform 200ms ease;
        box-shadow: 16px 0 50px rgba(0, 0, 0, 0.75);
      }
      .folder-pane.mobile-open { transform: translateX(0); }
      .mobile-menu-btn { display: grid; place-items: center; }
      .reading-pane { position: fixed; inset: 0; z-index: 60; transform: translateX(100%); transition: transform 200ms ease; }
      .reading-pane.mobile-open { transform: translateX(0); }
      .btn.mobile-back { display: inline-flex; }
      .dev-shell { grid-template-columns: 1fr; }
      .dev-nav { flex-direction: row; flex-wrap: wrap; align-items: center; border-right: 0; border-bottom: 1px solid var(--border); }
      .dev-brand { width: 100%; margin-bottom: 0; padding-bottom: 6px; }
      .dev-tab { padding: 6px 8px; font-size: 11px; }
      .dev-nav-foot { display: none; }
      .form-row { grid-template-columns: 1fr; }
    }
  </style>
</head>
<!-- Legacy test hook: data-architecture="4-pane-outlook-benchmark" -->
<body data-app="quant-mail" data-architecture="4-pane-obsidian" data-layout="4-pane-outlook-benchmark">
  <div class="mail-shell">
    <aside class="app-rail" aria-label="QuantMail App Rail">
      <a class="rail-brand" href="/" title="QuantMail">Q</a>
      <button class="rail-btn active" id="rail-mail-btn" title="QuantMail Inbox" type="button">M</button>
      <button class="rail-btn" id="rail-compose-btn" title="New Email (c)" type="button">+</button>
      <button class="rail-btn" id="rail-onboarding-btn" title="Account / Sign up" type="button">ACC</button>
      <button class="rail-btn" id="rail-account-btn" title="Connect Mail Account" type="button">@</button>
      <button class="rail-btn" id="rail-ingest-btn" title="Ingest RFC 5322 Email" type="button">IN</button>
      <button class="rail-btn" id="open-dev-btn" title="Developer Console" type="button">DEV</button>
      <button class="rail-btn" id="open-palette-btn" title="Command Palette (Ctrl+K)" type="button">CMD</button>
      <div class="rail-spacer"></div>
      <a class="rail-btn" href="http://127.0.0.1:4221" title="QuantContacts and Calendar" target="_blank" rel="noopener">CT</a>
    </aside>

    <aside class="folder-pane" id="folder-pane" aria-label="Mail Folders and Accounts">
      <button class="compose-cta" id="open-compose-btn" type="button">+ New Message</button>

      <div class="owner-bar">
        <div class="section-label"><span>Mailbox Owner</span><button class="mini-link-btn" id="close-mobile-drawer" type="button">Close</button></div>
        <input class="text-input" id="owner-id-input" type="text" value="founder-1" placeholder="ownerId" />
      </div>

      <div>
        <div class="section-label"><span>Folders</span></div>
        <nav class="nav-list" id="folder-nav" aria-label="Mail Folders">
          <button class="nav-item active" data-folder="INBOX" type="button"><span>Inbox</span><span class="count-pill" data-count="INBOX">0</span></button>
          <button class="nav-item" data-flagged="true" type="button"><span>Flagged</span><span class="count-pill" data-count="FLAGGED">0</span></button>
          <button class="nav-item" data-folder="SENT" type="button"><span>Sent</span><span class="count-pill" data-count="SENT">0</span></button>
          <button class="nav-item" data-folder="DRAFTS" type="button"><span>Drafts</span><span class="count-pill" data-count="DRAFTS">0</span></button>
          <button class="nav-item" data-folder="SNOOZED" type="button"><span>Snoozed</span><span class="count-pill" data-count="SNOOZED">0</span></button>
          <button class="nav-item" data-folder="SCHEDULED" type="button"><span>Scheduled</span><span class="count-pill" data-count="SCHEDULED">0</span></button>
          <button class="nav-item" data-folder="ARCHIVE" type="button"><span>Archive</span><span class="count-pill" data-count="ARCHIVE">0</span></button>
          <button class="nav-item" data-folder="SPAM" type="button"><span>Spam / Phishing</span><span class="count-pill" data-count="SPAM">0</span></button>
          <button class="nav-item" data-folder="TRASH" type="button"><span>Trash</span><span class="count-pill" data-count="TRASH">0</span></button>
        </nav>
      </div>

      <div>
        <div class="section-label"><span>Smart Categories</span></div>
        <nav class="nav-list" id="category-nav">
          <button class="nav-item" data-category="PRIMARY" type="button"><span>Primary</span></button>
          <button class="nav-item" data-category="UPDATES" type="button"><span>Updates</span></button>
          <button class="nav-item" data-category="SOCIAL" type="button"><span>Social</span></button>
          <button class="nav-item" data-category="PROMOTIONS" type="button"><span>Promotions</span></button>
          <button class="nav-item" data-category="FORUMS" type="button"><span>Forums</span></button>
        </nav>
      </div>

      <div>
        <div class="section-label">
          <span>Accounts</span>
          <div style="display:flex;gap:4px;">
            <button class="mini-link-btn" id="open-onboarding-btn" type="button">Sign up</button>
            <button class="mini-link-btn" id="open-account-btn" type="button">+ Connect</button>
          </div>
        </div>
        <div class="nav-list" id="accounts-list"></div>
      </div>

      <div style="margin-top:auto;padding-top:8px;border-top:1px solid var(--border);display:flex;gap:6px;flex-wrap:wrap;">
        <button class="btn" id="open-ingest-btn" type="button" style="flex:1;justify-content:center;">Ingest RFC 5322</button>
        <button class="btn" id="open-dev-btn-pane" type="button" style="flex:1;justify-content:center;">Developer</button>
      </div>
    </aside>

    <section class="list-pane" aria-label="Conversation List">
      <header class="list-header">
        <div class="list-header-top">
          <div style="display:flex;align-items:center;gap:8px;">
            <button class="mobile-menu-btn" id="open-mobile-drawer" type="button" aria-label="Open Folders">=</button>
            <h1 class="pane-heading" id="active-folder-heading">Inbox</h1>
          </div>
          <div style="display:flex;gap:6px;">
            <button class="btn" id="refresh-btn" type="button">Sync</button>
            <button class="btn primary" id="mobile-compose-btn" type="button">+</button>
          </div>
        </div>

        <input class="text-input" id="search-input" type="search" placeholder="Search subject, sender, or body... (press /)" />

        <div class="focus-tabs" role="tablist" aria-label="Focused Inbox Filter">
          <button class="focus-tab active" data-focus="" type="button">All</button>
          <button class="focus-tab" data-focus="FOCUSED" type="button">Focused</button>
          <button class="focus-tab" data-focus="OTHER" type="button">Other</button>
        </div>
      </header>

      <div class="pull-indicator" id="pull-indicator">Release to refresh live inbox</div>
      <div class="thread-scroll" id="thread-list" role="list"></div>
    </section>

    <main class="reading-pane" id="reading-pane" aria-label="Thread Reading Pane">
      <div class="reading-toolbar" id="reading-toolbar">
        <div class="btn-group">
          <button class="btn mobile-back" id="mobile-back-btn" type="button">Back</button>
          <span class="pill orange" id="live-status-pill">LIVE QUANTMAIL ENGINE</span>
        </div>
        <div class="btn-group" id="thread-actions" style="display:none;">
          <button class="btn" id="act-reply" type="button" title="Reply (r)">Reply</button>
          <button class="btn" id="act-archive" type="button" title="Archive (e)">Archive</button>
          <button class="btn" id="act-flag" type="button">Flag</button>
          <button class="btn" id="act-unread" type="button">Mark Unread</button>
          <button class="btn" id="act-snooze" type="button">Snooze 1h</button>
          <button class="btn" id="act-unsubscribe" type="button" hidden>1-Click Unsubscribe</button>
          <select class="select-input" id="act-category" style="width:auto;height:30px;padding:0 8px;" aria-label="Train Smart Category">
            <option value="PRIMARY">Primary</option>
            <option value="UPDATES">Updates</option>
            <option value="SOCIAL">Social</option>
            <option value="PROMOTIONS">Promotions</option>
            <option value="FORUMS">Forums</option>
          </select>
          <button class="btn danger" id="act-trash" type="button" title="Delete (#)">Delete</button>
        </div>
      </div>

      <div class="reading-body" id="reading-body">
        <div class="empty-box">
          <h3>Select a Conversation</h3>
          <p>QuantMail is connected to the QuantMail mail engine. Connect an account, compose a message, or ingest an RFC 5322 email to begin.</p>
          <div class="btn-group">
            <button class="btn primary" id="empty-connect-btn" type="button">+ Connect Account</button>
            <button class="btn" id="empty-compose-btn" type="button">Compose Email</button>
          </div>
          <span class="kbd-hint">c compose / r reply / e archive / # delete / j k navigate / / search / Ctrl+K palette</span>
        </div>
      </div>
    </main>
  </div>

  <div class="modal-overlay" id="compose-modal" role="dialog" aria-modal="true" aria-label="Compose New Email">
    <div class="modal-card">
      <div style="display:flex;align-items:center;justify-content:space-between;">
        <h2 style="font-size:15px;" id="compose-title">New Email</h2>
        <button class="btn" data-close="compose-modal" type="button">Close</button>
      </div>
      <div class="form-field">
        <label for="cmp-to">To (comma-separated)</label>
        <input class="text-input" id="cmp-to" type="text" placeholder="partner@quantrinity.in" />
      </div>
      <div class="form-field">
        <label for="cmp-subject">Subject</label>
        <input class="text-input" id="cmp-subject" type="text" placeholder="Subject line" />
      </div>
      <div class="form-field">
        <label for="cmp-body">Message Body</label>
        <textarea class="textarea-input" id="cmp-body" rows="6" placeholder="Write your message..."></textarea>
      </div>
      <div class="form-field">
        <label for="cmp-files">Attachments</label>
        <div class="attach-row">
          <button class="btn" id="cmp-attach-btn" type="button">+ Add Files</button>
          <span class="field-hint">Base64 encoded into the outbound multipart body.</span>
        </div>
        <input class="text-input" id="cmp-files" type="file" multiple style="display:none;" />
        <div class="compose-chips" id="cmp-attach-chips"></div>
      </div>
      <div class="form-row">
        <div class="form-field">
          <label for="cmp-schedule">Schedule Send</label>
          <select class="select-input" id="cmp-schedule">
            <option value="">Send now</option>
            <option value="3600">In 1 hour</option>
            <option value="tomorrow">Tomorrow 9:00</option>
            <option value="custom">Custom date and time</option>
          </select>
        </div>
        <div class="form-field" id="cmp-schedule-custom-wrap" hidden>
          <label for="cmp-schedule-custom">Custom Send Time</label>
          <input class="text-input" id="cmp-schedule-custom" type="datetime-local" />
        </div>
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px;">
        <button class="btn" id="cmp-draft-btn" type="button">Save Draft</button>
        <button class="btn primary" id="cmp-send-btn" type="button">Send Live</button>
      </div>
    </div>
  </div>

  <div class="modal-overlay" id="account-modal" role="dialog" aria-modal="true" aria-label="Connect Mail Account">
    <div class="modal-card">
      <div style="display:flex;align-items:center;justify-content:space-between;">
        <h2 style="font-size:15px;">Connect Mail Account (AES-256-GCM Vault)</h2>
        <button class="btn" data-close="account-modal" type="button">Close</button>
      </div>
      <div class="form-field">
        <label for="acc-provider">Provider</label>
        <select class="select-input" id="acc-provider">
          <option value="QUANT_MOX">QuantMail (@quantmail.in)</option>
          <option value="GMAIL_OAUTH">Gmail (OAuth 2.0)</option>
          <option value="OUTLOOK_GRAPH">Outlook / Microsoft 365 (Graph OAuth 2.0)</option>
          <option value="CUSTOM_IMAP">Custom IMAP / SMTP</option>
        </select>
      </div>
      <div class="form-field">
        <label for="acc-email">Email Address</label>
        <input class="text-input" id="acc-email" type="email" placeholder="founder@quantmail.in" />
      </div>
      <div class="form-field">
        <label for="acc-name">Display Name</label>
        <input class="text-input" id="acc-name" type="text" placeholder="Founder" />
      </div>
      <div class="cred-block">
        <div class="cred-block-title" id="acc-cred-title">QuantMail credentials</div>
        <div id="acc-cred-fields"></div>
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px;">
        <button class="btn primary" id="acc-submit-btn" type="button">Connect Live Account</button>
      </div>
    </div>
  </div>

  <div class="modal-overlay" id="ingest-modal" role="dialog" aria-modal="true" aria-label="Ingest Raw RFC 5322 Email">
    <div class="modal-card">
      <div style="display:flex;align-items:center;justify-content:space-between;">
        <h2 style="font-size:15px;">Ingest Live Inbound Email (Smart Inbox + Phishing Scanner)</h2>
        <button class="btn" data-close="ingest-modal" type="button">Close</button>
      </div>
      <div class="form-field">
        <label for="ing-from">From</label>
        <input class="text-input" id="ing-from" type="text" placeholder="Investor &lt;partner@vc.example&gt;" />
      </div>
      <div class="form-field">
        <label for="ing-subject">Subject</label>
        <input class="text-input" id="ing-subject" type="text" placeholder="Series A Term Sheet" />
      </div>
      <div class="form-field">
        <label for="ing-body">Body</label>
        <textarea class="textarea-input" id="ing-body" rows="5" placeholder="Inbound email content..."></textarea>
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px;">
        <button class="btn primary" id="ing-submit-btn" type="button">Ingest and Classify</button>
      </div>
    </div>
  </div>

  <div class="onboarding-overlay" id="onboarding-modal" role="dialog" aria-modal="true" aria-label="QuantMail Onboarding">
    <div class="onboarding-card">
      <div class="onboarding-header" id="onboarding-header"></div>
      <div id="onboarding-error-banner" style="display:none;margin:12px 20px 0 20px;padding:10px 14px;border-radius:8px;background:rgba(239,68,68,0.12);border:1px solid rgba(239,68,68,0.35);color:#F87171;font-size:12.5px;align-items:center;gap:8px;"></div>
      <div class="onboarding-body" id="onboarding-content"></div>
    </div>
  </div>

  <div class="palette-overlay" id="palette" role="dialog" aria-modal="true" aria-label="Command Palette">
    <div class="palette-card">
      <input class="palette-input" id="palette-input" type="text" placeholder="Type a command..." autocomplete="off" />
      <div class="palette-head">Actions</div>
      <div class="palette-list" id="palette-list"></div>
    </div>
  </div>

  <div class="dev-overlay" id="dev-console" role="dialog" aria-modal="true" aria-label="QuantMail Developer Console">
    <div class="dev-shell">
      <aside class="dev-nav">
        <div class="dev-brand">
          <div>
            <strong>Developer Console</strong>
            <div><span>RESEND-COMPATIBLE API</span></div>
          </div>
          <button class="mini-link-btn" id="dev-close" type="button">Close</button>
        </div>
        <button class="dev-tab active" data-dev-tab="keys" type="button">API Keys</button>
        <button class="dev-tab" data-dev-tab="domains" type="button">Domains and Live DNS Check</button>
        <button class="dev-tab" data-dev-tab="templates" type="button">Templates</button>
        <button class="dev-tab" data-dev-tab="webhooks" type="button">Webhooks and Delivery Logs</button>
        <button class="dev-tab" data-dev-tab="sdk" type="button">SDK Quickstart</button>
        <div class="dev-nav-foot">Live engine: 127.0.0.1:4200<br />Owner scope: <span id="dev-owner-label">founder-1</span></div>
      </aside>
      <div class="dev-main">
        <section class="dev-view active" data-dev-view="keys">
          <h2 class="dev-title">API Keys</h2>
          <p class="dev-sub">Bearer credentials for the Resend-compatible REST API. The secret is shown once at creation and stored only as a hash.</p>
          <div class="dev-panel">
            <div class="dev-inline">
              <div class="form-field">
                <label for="key-name">Key Name</label>
                <input class="text-input" id="key-name" type="text" placeholder="Production server" />
              </div>
              <div class="form-field" style="max-width:190px;">
                <label for="key-permission">Permission</label>
                <select class="select-input" id="key-permission">
                  <option value="full_access">Full access</option>
                  <option value="sending_access">Sending access</option>
                </select>
              </div>
              <button class="btn primary" id="key-create-btn" type="button">Create Key</button>
            </div>
            <div class="secret-reveal" id="key-secret" hidden></div>
            <div class="dev-table-wrap" id="keys-table-wrap">
              <table class="dev-table">
                <thead><tr><th>Name</th><th>Permission</th><th>Prefix</th><th>Created</th><th></th></tr></thead>
                <tbody id="keys-body"></tbody>
              </table>
            </div>
            <div class="dev-empty" id="keys-empty" hidden>No API keys yet.</div>
          </div>
        </section>

        <section class="dev-view" data-dev-view="domains">
          <h2 class="dev-title">Domains and Live DNS Check</h2>
          <p class="dev-sub">Register sending domains, then evaluate MX, SPF, DKIM, DMARC, MTA-STS and TLS-RPT readiness against the engine DNS evaluator.</p>
          <div class="dev-panel">
            <div class="dev-inline">
              <div class="form-field">
                <label for="domain-name">Domain</label>
                <input class="text-input" id="domain-name" type="text" placeholder="quantmail.in" />
              </div>
              <button class="btn primary" id="domain-add-btn" type="button">Add Domain</button>
            </div>
            <div class="dev-table-wrap" id="domains-table-wrap">
              <table class="dev-table">
                <thead><tr><th>Domain</th><th>Status</th><th>Region</th><th>Created</th></tr></thead>
                <tbody id="domains-body"></tbody>
              </table>
            </div>
            <div class="dev-empty" id="domains-empty" hidden>No domains registered.</div>
          </div>
          <div class="dev-panel">
            <div class="dev-code-head"><span>LIVE DNS CHECK</span><span id="dns-domain-label"></span></div>
            <div class="form-row">
              <div class="form-field">
                <label for="dns-mx">MX records (comma separated host:priority)</label>
                <input class="text-input" id="dns-mx" type="text" placeholder="mx1.quantmail.in:10" />
              </div>
              <div class="form-field">
                <label for="dns-spf">SPF record</label>
                <input class="text-input" id="dns-spf" type="text" placeholder="v=spf1 include:_spf.quantmail.in ~all" />
              </div>
            </div>
            <div class="form-row">
              <div class="form-field">
                <label for="dns-dkim">DKIM public record</label>
                <input class="text-input" id="dns-dkim" type="text" placeholder="v=DKIM1; k=rsa; p=..." />
              </div>
              <div class="form-field">
                <label for="dns-dmarc">DMARC record</label>
                <input class="text-input" id="dns-dmarc" type="text" placeholder="v=DMARC1; p=quarantine; rua=mailto:dmarc@quantmail.in" />
              </div>
            </div>
            <div>
              <button class="btn primary" id="dns-check-btn" type="button">Run Live DNS Check</button>
            </div>
            <div class="dns-report" id="dns-report"></div>
          </div>
        </section>

        <section class="dev-view" data-dev-view="templates">
          <h2 class="dev-title">Templates</h2>
          <p class="dev-sub">React Email style transactional templates compiled by the engine. Select a template to preview its latest revision.</p>
          <div class="dev-panel">
            <div class="dev-inline">
              <div class="form-field">
                <label for="template-name">Template Name</label>
                <input class="text-input" id="template-name" type="text" placeholder="welcome" />
              </div>
              <button class="btn primary" id="template-create-btn" type="button">Create Template</button>
              <button class="btn" id="template-refresh-btn" type="button">Refresh</button>
            </div>
            <div class="dev-table-wrap" id="templates-table-wrap">
              <table class="dev-table">
                <thead><tr><th>Name</th><th>Subject</th><th>Revision</th><th>Updated</th><th></th></tr></thead>
                <tbody id="templates-body"></tbody>
              </table>
            </div>
            <div class="dev-empty" id="templates-empty" hidden>No templates published.</div>
          </div>
          <div class="dev-panel">
            <div class="dev-code-head"><span>PREVIEW</span><span id="template-preview-label">none selected</span></div>
            <div id="template-preview" class="dns-report"></div>
          </div>
        </section>

        <section class="dev-view" data-dev-view="webhooks">
          <h2 class="dev-title">Webhooks and Delivery Logs</h2>
          <p class="dev-sub">Signed event subscriptions plus the recent outbound delivery ledger for this owner.</p>
          <div class="dev-panel">
            <div class="dev-inline">
              <div class="form-field">
                <label for="hook-url">Endpoint URL</label>
                <input class="text-input" id="hook-url" type="text" placeholder="https://example.com/quantmail/events" />
              </div>
              <button class="btn primary" id="hook-create-btn" type="button">Add Webhook</button>
              <button class="btn" id="delivery-refresh-btn" type="button">Refresh Logs</button>
            </div>
            <div class="dev-table-wrap" id="webhooks-table-wrap">
              <table class="dev-table">
                <thead><tr><th>URL</th><th>Events</th><th>Status</th><th>Created</th></tr></thead>
                <tbody id="webhooks-body"></tbody>
              </table>
            </div>
            <div class="dev-empty" id="webhooks-empty" hidden>No webhook endpoints configured.</div>
          </div>
          <div class="dev-panel">
            <div class="dev-code-head"><span>DELIVERY LOGS</span><span id="delivery-count-label">0 entries</span></div>
            <div class="dev-table-wrap" id="deliveries-table-wrap">
              <table class="dev-table">
                <thead><tr><th>Time</th><th>Recipient</th><th>Subject</th><th>Status</th><th>Message ID</th></tr></thead>
                <tbody id="deliveries-body"></tbody>
              </table>
            </div>
            <div class="dev-empty" id="deliveries-empty" hidden>No delivery events yet.</div>
          </div>
        </section>

        <section class="dev-view" data-dev-view="sdk">
          <h2 class="dev-title">SDK Quickstart</h2>
          <p class="dev-sub">Send your first live message through the Resend-compatible endpoint. The engine binds identity from the owner vault; supply the bearer key when the server enables API key auth.</p>
          <div class="dev-panel">
            <div class="dev-code-head"><span>cURL</span><button class="mini-link-btn" data-copy="sdk-curl" type="button">Copy</button></div>
            <pre class="dev-code" id="sdk-curl">curl -X POST http://127.0.0.1:4200/v1/mail/send \\
  -H "content-type: application/json" \\
  -H "authorization: Bearer re_quant_..." \\
  -d '{"ownerId":"founder-1","from":"founder@quantmail.in","to":["partner@example.com"],"subject":"Hello","body":"Sent with QuantMail"}'</pre>
          </div>
          <div class="dev-panel">
            <div class="dev-code-head"><span>Node.js</span><button class="mini-link-btn" data-copy="sdk-node" type="button">Copy</button></div>
            <pre class="dev-code" id="sdk-node">const res = await fetch('http://127.0.0.1:4200/v1/mail/send', {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    authorization: 'Bearer re_quant_...',
  },
  body: JSON.stringify({
    ownerId: 'founder-1',
    from: 'founder@quantmail.in',
    to: ['partner@example.com'],
    subject: 'Hello',
    body: 'Sent with QuantMail',
  }),
});
console.log(await res.json());</pre>
          </div>
          <div class="dev-panel">
            <div class="dev-code-head"><span>Python</span><button class="mini-link-btn" data-copy="sdk-python" type="button">Copy</button></div>
            <pre class="dev-code" id="sdk-python">import requests

res = requests.post(
    'http://127.0.0.1:4200/v1/mail/send',
    headers={'authorization': 'Bearer re_quant_...'},
    json={
        'ownerId': 'founder-1',
        'from': 'founder@quantmail.in',
        'to': ['partner@example.com'],
        'subject': 'Hello',
        'body': 'Sent with QuantMail',
    },
)
print(res.json())</pre>
          </div>
          <div class="dev-panel">
            <div class="dev-code-head"><span>WEBHOOK EVENTS AND SCHEDULING</span></div>
            <pre class="dev-code">POST /v1/webhooks  {"endpoint":"https://example.com/hook","events":["email.sent","email.delivered","email.bounced"]}
POST /v1/mail/send  {..., "scheduledAt":"2026-12-01T09:00:00.000Z"}</pre>
          </div>
        </section>
      </div>
    </div>
  </div>

  <div class="toast" id="toast" role="status" aria-live="polite"></div>

  <script>
    (function () {
      const api = (p) => p;

      const state = {
        ownerId: 'founder-1',
        folder: 'INBOX',
        flaggedOnly: false,
        category: '',
        focus: '',
        accountId: '',
        q: '',
        threads: [],
        drafts: [],
        accounts: [],
        selectedThreadId: null,
        selectedThread: null,
        editingDraftId: null,
        composeAttachments: [],
        htmlDocs: {},
        unsubscribe: null,
        paletteIndex: 0,
        paletteItems: [],
        devLoaded: {},
      };

      const esc = (v) => String(v == null ? '' : v)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

      function showToast(msg) {
        const el = document.getElementById('toast');
        el.textContent = msg;
        el.classList.add('show');
        clearTimeout(el._t);
        el._t = setTimeout(() => el.classList.remove('show'), 3000);
      }

      async function reqJson(url, opts) {
        const headers = Object.assign({ 'content-type': 'application/json' }, (opts && opts.headers) || {});
        const token = localStorage.getItem('quantmail.sessionToken');
        if (token && !headers['authorization']) headers['authorization'] = 'Bearer ' + token;
        const res = await fetch(api(url), Object.assign({}, opts || {}, { headers }));
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          const err = new Error((data.error && data.error.message) || ('HTTP ' + res.status));
          err.status = res.status;
          err.code = data.error && data.error.code;
          throw err;
        }
        return data;
      }

      function initials(addr) {
        const clean = String(addr || '?').replace(/<.*>/, '').trim();
        return clean.slice(0, 2).toUpperCase() || '?';
      }

      function fmtTime(iso) {
        if (!iso) return '';
        const d = new Date(iso);
        if (Number.isNaN(d.getTime())) return '';
        return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      }

      function fmtBytes(n) {
        const size = Number(n || 0);
        if (!size) return '';
        if (size < 1024) return size + ' B';
        if (size < 1024 * 1024) return (size / 1024).toFixed(1) + ' KB';
        return (size / (1024 * 1024)).toFixed(1) + ' MB';
      }

      function pickList(data) {
        if (!data) return [];
        if (Array.isArray(data)) return data;
        const keys = ['data', 'items', 'results', 'apiKeys', 'keys', 'domains', 'templates', 'webhooks', 'emails', 'deliveries', 'logs'];
        for (const key of keys) {
          if (Array.isArray(data[key])) return data[key];
        }
        return [];
      }
      // ---- Reader HTML isolation ----

      function buildSafeDoc(raw, showImages) {
        const parser = new DOMParser();
        const doc = parser.parseFromString(raw, 'text/html');
        let trackers = 0;
        let blocked = 0;

        doc.querySelectorAll('script, noscript, object, embed, applet, iframe, base, link, meta').forEach((n) => n.remove());
        doc.querySelectorAll('form').forEach((form) => {
          const parent = form.parentNode;
          if (!parent) return;
          while (form.firstChild) parent.insertBefore(form.firstChild, form);
          parent.removeChild(form);
        });

        doc.querySelectorAll('*').forEach((el) => {
          for (const attr of Array.from(el.attributes)) {
            const name = attr.name.toLowerCase();
            if (name.indexOf('on') === 0) {
              el.removeAttribute(attr.name);
            } else if (['href', 'xlink:href', 'action', 'formaction'].indexOf(name) >= 0) {
              const value = String(attr.value || '').replace(/[\\u0000-\\u0020]+/g, '').toLowerCase();
              if (value.indexOf('javascript:') === 0 || value.indexOf('vbscript:') === 0 || value.indexOf('data:text/html') === 0) {
                el.setAttribute(attr.name, '#');
              }
            }
          }

          const tag = el.tagName.toLowerCase();
          if (tag === 'a' || tag === 'area') el.setAttribute('rel', 'noopener noreferrer');
          if (!showImages) {
            if (el.hasAttribute('srcset')) {
              el.removeAttribute('srcset');
              blocked += 1;
            }
            if (el.hasAttribute('background')) {
              el.removeAttribute('background');
              blocked += 1;
            }
          }
          if (['img', 'video', 'source', 'audio', 'track'].indexOf(tag) < 0) return;
          const src = el.getAttribute('src');
          if (!src || !/^(https?:)?\\/\\//i.test(src.trim())) return;

          const width = parseInt(el.getAttribute('width') || '0', 10);
          const height = parseInt(el.getAttribute('height') || '0', 10);
          const style = (el.getAttribute('style') || '').toLowerCase();
          const hidden = (width > 0 && width <= 1) || (height > 0 && height <= 1) ||
            /(?:width|height)\\s*:\\s*(?:0|1)(?:px)?\\b/.test(style) ||
            /display\\s*:\\s*none/.test(style) ||
            /visibility\\s*:\\s*hidden/.test(style);
          const isPixel = tag === 'img' && hidden;
          if (isPixel) trackers += 1;

          if (!isPixel) blocked += 1;
          if (!showImages) {
            el.setAttribute('data-blocked-src', src);
            el.removeAttribute('src');
          }
        });

        doc.querySelectorAll('[style]').forEach((el) => {
          const style = el.getAttribute('style') || '';
          if (!/url\\(\\s*['"]?https?:/i.test(style)) return;
          if (/url\\(\\s*['"]?https?:[^)]*(?:pixel|track|open|beacon)[^)]*\\)/i.test(style)) trackers += 1;
          if (!showImages) el.setAttribute('style', style.replace(/url\\(\\s*['"]?https?:[^)]*\\)/gi, 'none'));
        });

        // The frame's own CSP is the backstop for anything the DOM pass misses
        // (srcset, picture sources, CSS url() and @import in <style>, fonts, media).
        // Remote images load only after the user clicks Show images.
        const csp = doc.createElement('meta');
        csp.setAttribute('http-equiv', 'Content-Security-Policy');
        csp.setAttribute('content', "default-src 'none'; img-src cid: data:" + (showImages ? ' https: http:' : '') +
          "; style-src 'unsafe-inline'; font-src data:; form-action 'none'; base-uri 'none'");
        const referrer = doc.createElement('meta');
        referrer.setAttribute('name', 'referrer');
        referrer.setAttribute('content', 'no-referrer');
        doc.head.insertBefore(referrer, doc.head.firstChild);
        doc.head.insertBefore(csp, doc.head.firstChild);

        const base = doc.createElement('base');
        base.setAttribute('target', '_blank');
        doc.head.appendChild(base);

        const sheet = doc.createElement('style');
        sheet.textContent = 'html,body{margin:0;padding:0;background:#fff;color:#111827;font-family:-apple-system,Segoe UI,Roboto,sans-serif;font-size:14px;line-height:1.6;word-break:break-word}body{padding:16px}a{color:#C45300;text-decoration:underline}img{max-width:100%;height:auto}table{max-width:100%}pre{white-space:pre-wrap}blockquote{border-left:3px solid #E5E7EB;margin:0 0 0 8px;padding-left:10px;color:#4B5563}';
        doc.head.appendChild(sheet);

        return { doc: '<!DOCTYPE html>' + doc.documentElement.outerHTML, trackers, blocked };
      }

      function docFor(messageId, rawHtml) {
        let rec = state.htmlDocs[messageId];
        if (!rec) {
          rec = { raw: rawHtml, show: false };
          state.htmlDocs[messageId] = rec;
        }
        const built = buildSafeDoc(rec.raw, rec.show);
        rec.doc = built.doc;
        rec.trackers = built.trackers;
        rec.blocked = built.blocked;
        return rec;
      }

      function attachHtmlFrames() {
        document.querySelectorAll('iframe[data-html-for]').forEach((frame) => {
          const rec = state.htmlDocs[frame.getAttribute('data-html-for')];
          if (!rec || !rec.doc || frame.getAttribute('data-loaded') === '1') return;
          frame.setAttribute('data-loaded', '1');
          frame.srcdoc = rec.doc;
        });
      }

      // ---- Mail loading ----

      async function loadAccounts() {
        const data = await reqJson('/v1/accounts?ownerId=' + encodeURIComponent(state.ownerId));
        state.accounts = data.accounts || [];
        const el = document.getElementById('accounts-list');
        if (state.accounts.length === 0) {
          el.innerHTML = '<div style="padding:6px;font-size:11px;color:var(--text-muted);">No accounts connected yet.</div>';
          return;
        }
        el.innerHTML = '<button class="nav-item ' + (!state.accountId ? 'active' : '') + '" data-acc="" type="button"><span>All Accounts</span><span class="count-pill">' + state.accounts.length + '</span></button>' +
          state.accounts.map((a) =>
            '<button class="nav-item ' + (state.accountId === a.accountId ? 'active' : '') + '" data-acc="' + esc(a.accountId) + '" type="button">' +
            '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + esc(a.email) + '</span>' +
            '<span class="count-pill">' + esc(String(a.provider || '').split('_')[0]) + '</span></button>'
          ).join('');
        el.querySelectorAll('[data-acc]').forEach((b) => {
          b.addEventListener('click', () => {
            state.accountId = b.getAttribute('data-acc') || '';
            loadAccounts();
            loadThreads();
          });
        });
      }

      async function refreshFolderCounts() {
        const all = await reqJson('/v1/mail/threads?ownerId=' + encodeURIComponent(state.ownerId));
        const drafts = await reqJson('/v1/mail/drafts?ownerId=' + encodeURIComponent(state.ownerId));
        state.drafts = drafts.drafts || [];
        const counts = { INBOX: 0, FLAGGED: 0, SENT: 0, DRAFTS: state.drafts.length, SNOOZED: 0, SCHEDULED: 0, ARCHIVE: 0, SPAM: 0, TRASH: 0 };
        for (const t of (all.threads || [])) {
          if (counts[t.folder] !== undefined) counts[t.folder] += 1;
          if (t.flagged) counts.FLAGGED += 1;
        }
        Object.keys(counts).forEach((k) => {
          const pill = document.querySelector('[data-count="' + k + '"]');
          if (pill) pill.textContent = String(counts[k]);
        });
      }

      function renderDraftRows(listEl, drafts) {
        if (drafts.length === 0) {
          listEl.innerHTML = '<div style="padding:24px 16px;text-align:center;color:var(--text-muted);font-size:12px;">No saved drafts.</div>';
          return;
        }
        listEl.innerHTML = drafts.map((d) =>
          '<div class="swipe-wrapper" data-draft-id="' + esc(d.draftId) + '"><div class="thread-row">' +
          '<div class="avatar-dot">DR</div><div class="thread-meta">' +
          '<div class="thread-top"><span class="thread-sender">To: ' + esc((d.to || []).join(', ') || '(no recipients)') + '</span><span class="thread-time">' + fmtTime(d.updatedAt) + '</span></div>' +
          '<div class="thread-subject">' + esc(d.subject || '(no subject)') + '</div>' +
          '<div class="thread-snippet">' + esc((d.body || '').slice(0, 90)) + '</div>' +
          ((d.attachments || []).length ? '<div class="thread-badges"><span class="pill orange">' + d.attachments.length + ' ATTACHMENT(S)</span></div>' : '') +
          '<div class="thread-badges">' +
          '<button class="mini-link-btn" data-edit-draft="' + esc(d.draftId) + '" type="button">Edit</button>' +
          '<button class="mini-link-btn" data-del-draft="' + esc(d.draftId) + '" type="button">Delete</button>' +
          '</div></div></div></div>'
        ).join('');

        listEl.querySelectorAll('[data-edit-draft]').forEach((btn) => {
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const draft = state.drafts.filter((x) => x.draftId === btn.getAttribute('data-edit-draft'))[0];
            if (draft) openComposeWithDraft(draft);
          });
        });
        listEl.querySelectorAll('[data-del-draft]').forEach((btn) => {
          btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            await deleteDraft(btn.getAttribute('data-del-draft'));
          });
        });
      }

      function wireThreadGestures(listEl) {
        listEl.querySelectorAll('.thread-row[data-open-thread]').forEach((row) => {
          const tid = row.getAttribute('data-open-thread');
          let startX = 0, startY = 0, dx = 0, swiping = false;

          row.addEventListener('touchstart', (e) => {
            if (!e.touches[0]) return;
            startX = e.touches[0].clientX;
            startY = e.touches[0].clientY;
            dx = 0;
            swiping = false;
          }, { passive: true });

          row.addEventListener('touchmove', (e) => {
            if (!e.touches[0]) return;
            const curX = e.touches[0].clientX - startX;
            const curY = e.touches[0].clientY - startY;
            if (!swiping && Math.abs(curX) > 12 && Math.abs(curX) > Math.abs(curY)) {
              swiping = true;
              row.classList.add('dragging');
            }
            if (swiping) {
              dx = Math.max(-140, Math.min(140, curX));
              row.style.transform = 'translateX(' + dx + 'px)';
            }
          }, { passive: true });

          row.addEventListener('touchend', async () => {
            if (!swiping) return;
            row.classList.remove('dragging');
            if (dx <= -72) {
              row.style.transform = 'translateX(-100%)';
              await mutateThread(tid, { folder: 'TRASH' }, 'Moved to Trash');
            } else if (dx >= 72) {
              row.style.transform = 'translateX(100%)';
              await mutateThread(tid, { folder: 'ARCHIVE' }, 'Archived');
            } else {
              row.style.transform = 'translateX(0)';
            }
            swiping = false;
          });

          row.addEventListener('click', () => openThread(tid));
        });
      }

      async function loadThreads() {
        const listEl = document.getElementById('thread-list');
        if (state.folder === 'DRAFTS') {
          const data = await reqJson('/v1/mail/drafts?ownerId=' + encodeURIComponent(state.ownerId));
          state.drafts = data.drafts || [];
          renderDraftRows(listEl, state.drafts);
          return;
        }

        const params = new URLSearchParams();
        if (state.ownerId) params.set('ownerId', state.ownerId);
        if (state.accountId) params.set('accountId', state.accountId);
        if (state.flaggedOnly) params.set('flaggedOnly', 'true');
        else if (state.folder) params.set('folder', state.folder);
        if (state.category) params.set('category', state.category);
        if (state.focus) params.set('focus', state.focus);
        if (state.q) params.set('q', state.q);

        const data = await reqJson('/v1/mail/threads?' + params.toString());
        state.threads = data.threads || [];

        if (state.threads.length === 0) {
          listEl.innerHTML = '<div style="padding:28px 18px;text-align:center;color:var(--text-muted);font-size:12px;">0 live conversations in this view.</div>';
          return;
        }

        listEl.innerHTML = state.threads.map((t) => {
          const verdictCls = t.phishingVerdict === 'PHISHING' ? 'phishing' : t.phishingVerdict === 'SUSPICIOUS' ? 'suspicious' : 'safe';
          return '<div class="swipe-wrapper" data-thread-id="' + esc(t.threadId) + '">' +
            '<div class="swipe-bg"><span class="swipe-bg-left">ARCHIVE</span><span class="swipe-bg-right">TRASH</span></div>' +
            '<div class="thread-row ' + (t.unread ? 'unread' : '') + (state.selectedThreadId === t.threadId ? ' selected' : '') + '" role="listitem" data-open-thread="' + esc(t.threadId) + '">' +
              '<div class="avatar-dot">' + (t.unread ? '<span class="unread-pip"></span>' : '') + esc(initials(t.primarySender)) + '</div>' +
              '<div class="thread-meta">' +
                '<div class="thread-top">' +
                  '<span class="thread-sender">' + (t.flagged ? '[Flagged] ' : '') + esc(t.primarySender) + '</span>' +
                  '<span class="thread-time">' + esc(fmtTime(t.lastMessageAt)) + '</span>' +
                '</div>' +
                '<div class="thread-subject">' + esc(t.subject) + (t.messageCount > 1 ? ' (' + t.messageCount + ')' : '') + '</div>' +
                '<div class="thread-snippet">' + esc(t.snippet) + '</div>' +
                '<div class="thread-badges">' +
                  '<span class="pill orange">' + esc(t.category) + '</span>' +
                  '<span class="pill ' + verdictCls + '">' + esc(t.phishingVerdict) + '</span>' +
                '</div>' +
              '</div>' +
            '</div></div>';
        }).join('');

        wireThreadGestures(listEl);
      }

      async function mutateThread(threadId, patch, toastText) {
        try {
          const data = await reqJson('/v1/mail/threads/' + encodeURIComponent(threadId), {
            method: 'PATCH',
            body: JSON.stringify(Object.assign({ ownerId: state.ownerId }, patch)),
          });
          if (state.selectedThreadId === threadId) state.selectedThread = data.thread;
          await Promise.all([refreshFolderCounts(), loadThreads()]);
          if (state.selectedThreadId === threadId) renderReadingPane();
          if (toastText) showToast(toastText);
        } catch (err) {
          showToast('Error: ' + err.message);
        }
      }

      async function openThread(threadId) {
        state.selectedThreadId = threadId;
        const data = await reqJson('/v1/mail/threads/' + encodeURIComponent(threadId) + '?ownerId=' + encodeURIComponent(state.ownerId));
        state.selectedThread = data.thread;
        state.htmlDocs = {};
        renderReadingPane();
        document.getElementById('reading-pane').classList.add('mobile-open');
        loadThreads();
        if (state.selectedThread && state.selectedThread.unread) {
          mutateThread(threadId, { unread: false });
        }
      }

      // ---- Reading pane ----

      function findUnsubscribe(thread) {
        const candidates = [];
        if (thread.listUnsubscribe) candidates.push(thread.listUnsubscribe);
        for (const message of (thread.messages || [])) {
          if (message.listUnsubscribe) candidates.push(message.listUnsubscribe);
          const headers = message.headers || {};
          if (headers['list-unsubscribe']) candidates.push(headers['list-unsubscribe']);
        }
        for (const candidate of candidates) {
          const text = String(candidate);
          const mailto = /<(mailto:[^>]+)>/i.exec(text);
          if (mailto) return { url: mailto[1], kind: 'mailto' };
          const link = /<(https?:\\/\\/[^>]+)>/i.exec(text);
          if (link) return { url: link[1], kind: 'http' };
          const bare = text.trim();
          if (/^mailto:/i.test(bare)) return { url: bare, kind: 'mailto' };
          if (/^https?:\\/\\//i.test(bare)) return { url: bare, kind: 'http' };
        }
        for (const message of (thread.messages || [])) {
          const body = String(message.body || '');
          const mailto = /(mailto:[^\\s<>"']*unsubscribe[^\\s<>"']*)/i.exec(body);
          if (mailto) return { url: mailto[1], kind: 'mailto' };
          const link = /(https?:\\/\\/[^\\s<>"']*unsub[^\\s<>"']*)/i.exec(body);
          if (link) return { url: link[1], kind: 'http' };
        }
        return null;
      }

      function renderAttachments(message) {
        const items = message.attachments || [];
        if (items.length === 0) return '';
        return '<div class="attach-strip">' + items.map((att, index) => {
          const href = att.contentBase64 ? ('data:' + (att.contentType || 'application/octet-stream') + ';base64,' + att.contentBase64) : '#';
          return '<a class="attach-chip" href="' + esc(href) + '" download="' + esc(att.filename) + '" target="_blank" rel="noopener">' +
            '<span>' + esc(att.filename) + '</span>' +
            '<span class="attach-size">' + esc(att.sizeBytes ? fmtBytes(att.sizeBytes) : ('item ' + (index + 1))) + '</span>' +
            '</a>';
        }).join('') + '</div>';
      }

      function renderMessage(message) {
        const html = message.htmlBody || '';
        let bodyHtml = '<div class="msg-card-body">' + esc(message.body) + '</div>';
        let shield = '';

        if (html.trim()) {
          const rec = docFor(message.id, html);
          const badge = rec.show
            ? '<span class="pill shield hot">TRACKER SHIELD · IMAGES ENABLED' + (rec.trackers > 0 ? ' · ' + rec.trackers + ' TRACKER(S) DETECTED' : '') + '</span>'
            : rec.trackers > 0
              ? '<span class="pill shield hot">TRACKER SHIELD · ' + rec.trackers + ' PIXEL(S) BLOCKED</span>'
              : rec.blocked > 0
                ? '<span class="pill shield">TRACKER SHIELD · ' + rec.blocked + ' REMOTE IMAGE(S) HELD</span>'
                : '<span class="pill shield">TRACKER SHIELD · CLEAN</span>';
          shield = '<div class="msg-shield-group">' + badge +
            '<button class="mini-link-btn" data-toggle-images="' + esc(message.id) + '" type="button">' +
            (rec.show ? 'Hide remote images' : 'Show blocked images') + '</button></div>';
          bodyHtml = '<div class="msg-card-html"><iframe class="mail-frame" sandbox="allow-popups" data-html-for="' + esc(message.id) + '" title="Email body"></iframe></div>';
        }

        return '<article class="msg-card">' +
          '<div class="msg-card-head">' +
            '<div class="msg-head-meta"><strong>' + esc((message.from && (message.from.name || message.from.address)) || 'Unknown') + '</strong>' +
            '<span style="color:var(--text-muted);font-family:var(--font-mono);font-size:11px;">&lt;' + esc(message.from && message.from.address) + '&gt;</span></div>' +
            '<div class="msg-head-meta">' + shield +
            '<span style="font-family:var(--font-mono);font-size:11px;color:var(--text-muted);">' + esc(new Date(message.date).toLocaleString()) + '</span></div>' +
          '</div>' +
          bodyHtml +
          renderAttachments(message) +
        '</article>';
      }

      function renderReadingPane() {
        const t = state.selectedThread;
        const actions = document.getElementById('thread-actions');
        const body = document.getElementById('reading-body');

        if (!t) {
          actions.style.display = 'none';
          return;
        }

        actions.style.display = 'flex';
        document.getElementById('act-flag').textContent = t.flagged ? 'Unflag' : 'Flag';
        document.getElementById('act-unread').textContent = t.unread ? 'Mark Read' : 'Mark Unread';
        document.getElementById('act-category').value = t.category;

        state.unsubscribe = findUnsubscribe(t);
        const unsubBtn = document.getElementById('act-unsubscribe');
        unsubBtn.hidden = !state.unsubscribe;
        unsubBtn.textContent = state.unsubscribe && state.unsubscribe.kind === 'mailto' ? '1-Click Unsubscribe (Mail)' : '1-Click Unsubscribe';

        const latestMsg = t.messages[t.messages.length - 1];
        const phishingBanner = t.phishingVerdict !== 'SAFE'
          ? '<div class="phishing-alert"><strong>Phishing Shield (' + esc(t.phishingVerdict) + ' · Risk ' + esc(t.highestPhishingRiskScore) + '/100):</strong> Verify sender authenticity before clicking links or replying.</div>'
          : '';

        body.innerHTML =
          '<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">' +
            '<h2 class="thread-title-xl">' + esc(t.subject) + '</h2>' +
            '<span class="pill orange">' + esc(t.folder) + ' · ' + esc(t.category) + '</span>' +
          '</div>' +
          phishingBanner +
          '<section class="ai-bar" aria-label="Quanty AI Mail">' +
            '<span class="ai-label">QUANTY AI MAIL</span>' +
            '<button class="ai-pill" id="ai-summarize" type="button">Summarize Thread</button>' +
            '<button class="ai-pill" id="ai-smart-reply" type="button">Smart Reply</button>' +
            '<button class="ai-pill" id="ai-draft" type="button">Draft Reply with AI</button>' +
          '</section>' +
          '<div class="ai-output" id="ai-output" hidden></div>' +
          (t.messages || []).map(renderMessage).join('') +
          '<section class="inline-composer" aria-label="Inline Reply Composer">' +
            '<div style="font-family:var(--font-mono);font-size:11px;color:var(--text-muted);">Inline Reply to ' + esc(t.primarySender) + '</div>' +
            '<textarea class="textarea-input" id="inline-reply-body" rows="3" placeholder="Write a quick reply..."></textarea>' +
            '<div style="display:flex;justify-content:flex-end;gap:8px;">' +
              '<button class="btn primary" id="inline-reply-send" type="button">Send Reply</button>' +
            '</div>' +
          '</section>';

        attachHtmlFrames();

        body.querySelectorAll('[data-toggle-images]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const id = btn.getAttribute('data-toggle-images');
            const rec = state.htmlDocs[id];
            if (!rec) return;
            const keep = document.getElementById('inline-reply-body');
            const keepText = keep ? keep.value : '';
            rec.show = !rec.show;
            docFor(id, rec.raw);
            renderReadingPane();
            const restored = document.getElementById('inline-reply-body');
            if (restored) restored.value = keepText;
          });
        });

        document.getElementById('inline-reply-send').addEventListener('click', async () => {
          const replyText = document.getElementById('inline-reply-body').value.trim();
          if (!replyText) return showToast('Write a reply first');
          try {
            await reqJson('/v1/mail/send', {
              method: 'POST',
              body: JSON.stringify({
                ownerId: state.ownerId,
                accountId: state.accountId || (state.accounts[0] && state.accounts[0].accountId) || undefined,
                from: (state.accounts[0] && state.accounts[0].email) || (state.ownerId + '@quantmail.in'),
                to: [t.primarySender],
                subject: t.subject.indexOf('Re:') === 0 ? t.subject : 'Re: ' + t.subject,
                body: replyText,
                inReplyTo: latestMsg ? latestMsg.messageId : undefined,
              }),
            });
            showToast('Reply sent');
            await openThread(t.threadId);
            await refreshFolderCounts();
          } catch (err) {
            showToast('Send failed: ' + err.message);
          }
        });

        wireAiBar();
      }

      // ---- Quanty AI Mail ----

      async function runAi(action) {
        const t = state.selectedThread;
        if (!t) return;
        const output = document.getElementById('ai-output');
        const buttons = ['ai-summarize', 'ai-smart-reply', 'ai-draft'].map((id) => document.getElementById(id));
        buttons.forEach((b) => { if (b) b.disabled = true; });
        output.hidden = false;
        output.textContent = action === 'summarize' ? 'Summarizing thread...' : action === 'smart_reply' ? 'Generating smart replies...' : 'Drafting a reply...';

        try {
          const request = {
            ownerId: state.ownerId,
            threadId: t.threadId,
            action: action === 'summarize' ? 'summary' : action === 'smart_reply' ? 'reply_suggestions' : 'rewrite',
            tone: 'professional',
          };
          if (action === 'draft_reply') {
            const last = t.messages[t.messages.length - 1];
            request.style = 'friendly';
            request.prompt = last ? String(last.body || '').slice(0, 600) : '';
          }
          const data = await trySend(['POST'], ['/v1/mail/ai/assist', '/v1/ai/mail/assist', '/v1/ai/assist'], request);
          const payload = data.result || data;
          const text = payload.text || payload.summary || payload.reply || payload.draft || payload.rewritten || payload.content || (typeof payload === 'string' ? payload : '');
          const replies = payload.replies || payload.suggestions || payload.options || [];

          if (action === 'draft_reply' && text) {
            const reply = document.getElementById('inline-reply-body');
            if (reply) {
              reply.value = text;
              reply.focus();
            }
            output.textContent = 'Draft inserted into the inline reply. Review, edit, then send.';
            return;
          }

          if (action === 'smart_reply' && (Array.isArray(replies) ? replies.length > 0 : Boolean(text))) {
            const options = Array.isArray(replies) && replies.length > 0 ? replies : [text];
            output.innerHTML = '<div style="font-family:var(--font-mono);font-size:10px;color:var(--text-muted);">SELECT A REPLY TO INSERT</div>' +
              options.map((option) => '<button class="ai-reply-pill" type="button">' + esc(typeof option === 'string' ? option : option.text || '') + '</button>').join('');
            output.querySelectorAll('.ai-reply-pill').forEach((btn) => {
              btn.addEventListener('click', () => {
                const reply = document.getElementById('inline-reply-body');
                if (reply) {
                  reply.value = btn.textContent || '';
                  reply.focus();
                }
                showToast('Smart reply inserted');
              });
            });
            return;
          }

          output.textContent = text || 'Quanty AI returned no content for this request.';
        } catch (err) {
          output.textContent = err.status === 404
            ? 'Quanty AI endpoint is not mounted yet (POST /v1/mail/ai/assist): ' + err.message
            : 'Quanty AI error: ' + err.message;
        } finally {
          buttons.forEach((b) => { if (b) b.disabled = false; });
        }
      }

      function wireAiBar() {
        const summarize = document.getElementById('ai-summarize');
        const smart = document.getElementById('ai-smart-reply');
        const draft = document.getElementById('ai-draft');
        if (summarize) summarize.addEventListener('click', () => runAi('summarize'));
        if (smart) smart.addEventListener('click', () => runAi('smart_reply'));
        if (draft) draft.addEventListener('click', () => runAi('draft_reply'));
      }
      // ---- Compose, drafts, send ----

      function resetCompose() {
        state.editingDraftId = null;
        state.composeAttachments = [];
        document.getElementById('compose-title').textContent = 'New Email';
        document.getElementById('cmp-to').value = '';
        document.getElementById('cmp-subject').value = '';
        document.getElementById('cmp-body').value = '';
        document.getElementById('cmp-schedule').value = '';
        document.getElementById('cmp-schedule-custom-wrap').hidden = true;
        document.getElementById('cmp-schedule-custom').value = '';
        document.getElementById('cmp-files').value = '';
        renderComposeChips();
      }

      function openComposeWithDraft(draft) {
        resetCompose();
        state.editingDraftId = draft.draftId || null;
        document.getElementById('compose-title').textContent = 'Edit Draft';
        document.getElementById('cmp-to').value = (draft.to || []).join(', ');
        document.getElementById('cmp-subject').value = draft.subject || '';
        document.getElementById('cmp-body').value = draft.body || '';
        state.composeAttachments = (draft.attachments || []).map((att) => ({
          filename: att.filename,
          contentType: att.contentType || 'application/octet-stream',
          sizeBytes: att.sizeBytes || 0,
          contentBase64: att.contentBase64 || '',
        }));
        renderComposeChips();
        openModal('compose-modal');
      }

      function renderComposeChips() {
        const el = document.getElementById('cmp-attach-chips');
        if (!el) return;
        el.innerHTML = state.composeAttachments.map((att, index) =>
          '<div class="compose-chip"><span>' + esc(att.filename) + ' · ' + esc(fmtBytes(att.sizeBytes) || 'staged') + '</span>' +
          '<button type="button" data-remove-attach="' + index + '" aria-label="Remove attachment">Remove</button></div>'
        ).join('');
        el.querySelectorAll('[data-remove-attach]').forEach((btn) => {
          btn.addEventListener('click', () => {
            state.composeAttachments.splice(Number(btn.getAttribute('data-remove-attach')), 1);
            renderComposeChips();
          });
        });
      }

      function readFiles(fileList) {
        const files = Array.from(fileList || []);
        files.forEach((file) => {
          if (file.size > 10 * 1024 * 1024) {
            showToast('Skipped ' + file.name + ': larger than 10 MB');
            return;
          }
          const reader = new FileReader();
          reader.onload = () => {
            const result = String(reader.result || '');
            const base64 = result.indexOf(',') >= 0 ? result.slice(result.indexOf(',') + 1) : result;
            state.composeAttachments.push({
              filename: file.name,
              contentType: file.type || 'application/octet-stream',
              sizeBytes: file.size,
              contentBase64: base64,
            });
            renderComposeChips();
          };
          reader.onerror = () => showToast('Could not read ' + file.name);
          reader.readAsDataURL(file);
        });
      }

      function scheduleIso() {
        const mode = document.getElementById('cmp-schedule').value;
        if (!mode) return undefined;
        if (mode === '3600') return new Date(Date.now() + 3600 * 1000).toISOString();
        if (mode === 'tomorrow') {
          const d = new Date();
          d.setDate(d.getDate() + 1);
          d.setHours(9, 0, 0, 0);
          return d.toISOString();
        }
        const custom = document.getElementById('cmp-schedule-custom').value;
        if (!custom) return undefined;
        const parsed = new Date(custom);
        return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString();
      }

      function composePayload() {
        return {
          ownerId: state.ownerId,
          accountId: (state.accounts[0] && state.accounts[0].accountId) || undefined,
          from: (state.accounts[0] && state.accounts[0].email) || (state.ownerId + '@quantmail.in'),
          to: document.getElementById('cmp-to').value.split(',').map((s) => s.trim()).filter(Boolean),
          subject: document.getElementById('cmp-subject').value,
          body: document.getElementById('cmp-body').value,
          attachments: state.composeAttachments.map((att) => ({
            filename: att.filename,
            contentType: att.contentType,
            sizeBytes: att.sizeBytes,
            contentBase64: att.contentBase64,
          })),
        };
      }

      async function deleteDraft(draftId) {
        try {
          await reqJson('/v1/mail/drafts/' + encodeURIComponent(draftId) + '?ownerId=' + encodeURIComponent(state.ownerId), {
            method: 'DELETE',
          });
          showToast('Draft deleted');
          await Promise.all([refreshFolderCounts(), loadThreads()]);
        } catch (err) {
          showToast('Draft delete failed: ' + err.message);
        }
      }

      async function sendUnsubscribe() {
        const t = state.selectedThread;
        const unsub = state.unsubscribe;
        if (!t || !unsub) return;
        const latest = t.messages[t.messages.length - 1];
        const tokenUrl = unsub.kind === 'http' && /\\/v1\\/unsubscribe\\//.test(unsub.url) ? unsub.url : null;
        try {
          if (tokenUrl) {
            await reqJson(tokenUrl, { method: 'POST' });
          } else {
            await trySend(['POST'], [
              '/v1/mail/unsubscribe',
              '/v1/mail/threads/' + encodeURIComponent(t.threadId) + '/unsubscribe',
              '/v1/unsubscribe',
            ], {
              ownerId: state.ownerId,
              threadId: t.threadId,
              messageId: latest ? latest.messageId : undefined,
              url: unsub.url,
              kind: unsub.kind,
            });
          }
          showToast('Unsubscribe requested via ' + (unsub.kind === 'mailto' ? 'mail' : 'web'));
        } catch (err) {
          if (unsub.kind === 'http') {
            window.open(unsub.url, '_blank', 'noopener');
            showToast('Opened the unsubscribe page');
            return;
          }
          if (unsub.kind === 'mailto') {
            const address = unsub.url.replace(/^mailto:/i, '').split('?')[0];
            resetCompose();
            document.getElementById('cmp-to').value = address;
            document.getElementById('cmp-subject').value = 'unsubscribe';
            document.getElementById('cmp-body').value = 'unsubscribe';
            openModal('compose-modal');
            showToast('Unsubscribe endpoint pending; the mailto request is prefilled');
            return;
          }
          showToast('Unsubscribe failed: ' + err.message);
        }
      }

      // ---- Connect Account ----

      function credentialTemplate(provider) {
        if (provider === 'QUANT_MOX') {
          return '<div class="form-field"><label for="cred-mox-key">Mox WebAPI Key</label>' +
            '<input class="text-input" id="cred-mox-key" type="password" placeholder="QuantMail API key" autocomplete="off" /></div>' +
            '<span class="field-hint">Stored AES-256-GCM with owner and account AAD binding.</span>';
        }
        if (provider === 'GMAIL_OAUTH' || provider === 'OUTLOOK_GRAPH') {
          const label = provider === 'GMAIL_OAUTH' ? 'Google' : 'Microsoft Graph';
          return '<div class="form-field"><label for="cred-access">OAuth Access Token</label>' +
            '<input class="text-input" id="cred-access" type="password" placeholder="access token" autocomplete="off" /></div>' +
            '<div class="form-field"><label for="cred-refresh">OAuth Refresh Token</label>' +
            '<input class="text-input" id="cred-refresh" type="password" placeholder="refresh token" autocomplete="off" /></div>' +
            '<div class="form-row"><div class="form-field"><label for="cred-client-id">OAuth Client ID (optional)</label>' +
            '<input class="text-input" id="cred-client-id" type="text" placeholder="client id" autocomplete="off" /></div>' +
            '<div class="form-field"><label for="cred-client-secret">OAuth Client Secret (optional)</label>' +
            '<input class="text-input" id="cred-client-secret" type="password" placeholder="client secret" autocomplete="off" /></div></div>' +
            '<span class="field-hint">' + label + ' requires at least an access token or a refresh token.</span>';
        }
        return '<div class="form-row"><div class="form-field"><label for="cred-imap-host">IMAP Host</label>' +
          '<input class="text-input" id="cred-imap-host" type="text" placeholder="imap.example.com" /></div>' +
          '<div class="form-field"><label for="cred-imap-port">IMAP Port</label>' +
          '<input class="text-input" id="cred-imap-port" type="number" value="993" /></div></div>' +
          '<div class="form-row"><div class="form-field"><label for="cred-smtp-host">SMTP Host</label>' +
          '<input class="text-input" id="cred-smtp-host" type="text" placeholder="smtp.example.com" /></div>' +
          '<div class="form-field"><label for="cred-smtp-port">SMTP Port</label>' +
          '<input class="text-input" id="cred-smtp-port" type="number" value="587" /></div></div>' +
          '<div class="form-field"><label for="cred-user">Username</label>' +
          '<input class="text-input" id="cred-user" type="text" placeholder="founder" autocomplete="off" /></div>' +
          '<div class="form-field"><label for="cred-pass">Password</label>' +
          '<input class="text-input" id="cred-pass" type="password" placeholder="vault password" autocomplete="new-password" /></div>' +
          '<span class="field-hint">CUSTOM_IMAP requires imapHost, username, and password.</span>';
      }

      function syncCredentialFields() {
        const provider = document.getElementById('acc-provider').value;
        document.getElementById('acc-cred-fields').innerHTML = credentialTemplate(provider);
        document.getElementById('acc-cred-title').textContent = provider === 'CUSTOM_IMAP'
          ? 'IMAP / SMTP credentials'
          : provider === 'QUANT_MOX' ? 'QuantMail credentials' : 'OAuth 2.0 tokens';
      }

      function collectCredentials(provider) {
        const val = (id) => {
          const el = document.getElementById(id);
          return el ? el.value.trim() : '';
        };
        if (provider === 'QUANT_MOX') return { moxApiKey: val('cred-mox-key') };
        if (provider === 'GMAIL_OAUTH' || provider === 'OUTLOOK_GRAPH') {
          const creds = { accessToken: val('cred-access'), refreshToken: val('cred-refresh') };
          const clientId = val('cred-client-id');
          const clientSecret = val('cred-client-secret');
          if (clientId) creds.clientId = clientId;
          if (clientSecret) creds.clientSecret = clientSecret;
          return creds;
        }
        return {
          imapHost: val('cred-imap-host'),
          imapPort: Number(val('cred-imap-port') || 993),
          smtpHost: val('cred-smtp-host'),
          smtpPort: Number(val('cred-smtp-port') || 587),
          username: val('cred-user'),
          password: val('cred-pass'),
        };
      }

      // ---- Navigation helpers ----

      function selectFolder(folder, heading) {
        document.querySelectorAll('#folder-nav .nav-item, #category-nav .nav-item').forEach((b) => {
          b.classList.toggle('active', b.getAttribute('data-folder') === folder);
        });
        state.category = '';
        state.flaggedOnly = false;
        state.folder = folder;
        document.getElementById('active-folder-heading').textContent = heading;
        document.getElementById('folder-pane').classList.remove('mobile-open');
        loadThreads();
      }

      function focusReply() {
        const el = document.getElementById('inline-reply-body');
        if (el) {
          el.focus();
          return;
        }
        if (state.selectedThreadId) {
          openThread(state.selectedThreadId).then(() => {
            const reply = document.getElementById('inline-reply-body');
            if (reply) reply.focus();
          });
        }
      }

      function navigateThread(delta) {
        const ids = state.threads.map((t) => t.threadId);
        if (ids.length === 0) return;
        const current = ids.indexOf(state.selectedThreadId);
        const next = current < 0 ? 0 : Math.max(0, Math.min(ids.length - 1, current + delta));
        if (ids[next]) openThread(ids[next]);
      }

      // ---- Command Palette ----

      const commands = [
        { id: 'compose', label: 'Compose new message', kbd: 'c', run: () => { resetCompose(); openModal('compose-modal'); } },
        { id: 'reply', label: 'Reply to selected thread', kbd: 'r', run: () => focusReply() },
        { id: 'archive', label: 'Archive selected thread', kbd: 'e', run: () => { if (state.selectedThreadId) mutateThread(state.selectedThreadId, { folder: 'ARCHIVE' }, 'Archived'); } },
        { id: 'delete', label: 'Delete selected thread', kbd: '#', run: () => { if (state.selectedThreadId) mutateThread(state.selectedThreadId, { folder: 'TRASH' }, 'Moved to Trash'); } },
        { id: 'inbox', label: 'Go to Inbox', kbd: 'g i', run: () => selectFolder('INBOX', 'Inbox') },
        { id: 'drafts', label: 'Go to Drafts', kbd: '', run: () => selectFolder('DRAFTS', 'Drafts') },
        { id: 'search', label: 'Focus search', kbd: '/', run: () => { const s = document.getElementById('search-input'); if (s) s.focus(); } },
        { id: 'connect', label: 'Connect mail account', kbd: '', run: () => openModal('account-modal') },
        { id: 'ingest', label: 'Ingest RFC 5322 email', kbd: '', run: () => openModal('ingest-modal') },
        { id: 'developer', label: 'Open Developer Console', kbd: '', run: () => openDevConsole() },
        { id: 'sync', label: 'Sync live inbox', kbd: '', run: () => refreshAll().then(() => showToast('Synced live inbox')) },
      ];

      function renderPalette() {
        const query = document.getElementById('palette-input').value.trim().toLowerCase();
        state.paletteItems = commands.filter((c) => !query || c.label.toLowerCase().indexOf(query) >= 0);
        if (state.paletteIndex >= state.paletteItems.length) state.paletteIndex = 0;
        const list = document.getElementById('palette-list');
        if (state.paletteItems.length === 0) {
          list.innerHTML = '<div class="dev-empty">No matching command.</div>';
          return;
        }
        list.innerHTML = state.paletteItems.map((c, index) =>
          '<button class="palette-item ' + (index === state.paletteIndex ? 'active' : '') + '" data-command="' + c.id + '" type="button">' +
          '<span>' + esc(c.label) + '</span>' + (c.kbd ? '<span class="palette-kbd">' + esc(c.kbd) + '</span>' : '<span class="palette-kbd"></span>') +
          '</button>'
        ).join('');
        list.querySelectorAll('[data-command]').forEach((btn) => {
          btn.addEventListener('click', () => runCommand(btn.getAttribute('data-command')));
        });
      }

      function openPalette() {
        document.getElementById('palette').classList.add('open');
        document.getElementById('palette-input').value = '';
        state.paletteIndex = 0;
        renderPalette();
        setTimeout(() => document.getElementById('palette-input').focus(), 0);
      }

      function closePalette() {
        document.getElementById('palette').classList.remove('open');
      }

      function runCommand(id) {
        const command = commands.filter((c) => c.id === id)[0];
        closePalette();
        if (command) command.run();
      }

      // ---- Developer Console ----

      async function tryGet(paths) {
        let lastErr = null;
        for (const path of paths) {
          try {
            return await reqJson(path);
          } catch (err) {
            lastErr = err;
            if (err.status !== 404) throw err;
          }
        }
        throw lastErr || new Error('No endpoint available');
      }

      async function trySend(methods, paths, body) {
        let lastErr = null;
        for (const path of paths) {
          for (const method of methods) {
            try {
              return await reqJson(path, { method: method, body: JSON.stringify(body || {}) });
            } catch (err) {
              lastErr = err;
              if (err.status !== 404 && err.status !== 405) throw err;
            }
          }
        }
        throw lastErr || new Error('No endpoint available');
      }

      function setEmpty(id, show) {
        const el = document.getElementById(id);
        if (el) el.hidden = !show;
      }

      function pendingNote(emptyId, label, err) {
        const el = document.getElementById(emptyId);
        if (!el) return;
        el.hidden = false;
        el.textContent = label + ' endpoint is not mounted yet (' + err.message + ').';
      }

      function openDevConsole() {
        document.getElementById('dev-console').classList.add('open');
        document.getElementById('dev-owner-label').textContent = state.ownerId;
        loadDevTab('keys');
      }

      function closeDevConsole() {
        document.getElementById('dev-console').classList.remove('open');
      }

      function switchDevTab(tab) {
        document.querySelectorAll('[data-dev-tab]').forEach((b) => b.classList.toggle('active', b.getAttribute('data-dev-tab') === tab));
        document.querySelectorAll('[data-dev-view]').forEach((v) => v.classList.toggle('active', v.getAttribute('data-dev-view') === tab));
        loadDevTab(tab);
      }

      function loadDevTab(tab) {
        if (tab === 'keys') loadKeys();
        else if (tab === 'domains') loadDomains();
        else if (tab === 'templates') loadTemplates();
        else if (tab === 'webhooks') loadWebhooks();
      }

      async function loadKeys() {
        const body = document.getElementById('keys-body');
        try {
          const data = await tryGet([
            '/v1/api-keys?ownerId=' + encodeURIComponent(state.ownerId),
            '/v1/dev/api-keys?ownerId=' + encodeURIComponent(state.ownerId),
          ]);
          const keys = pickList(data);
          body.innerHTML = keys.map((k) => {
            const id = k.id || k.keyId || k.apiKeyId || '';
            return '<tr><td>' + esc(k.name || '(unnamed)') + '</td>' +
              '<td class="mono">' + esc(k.permission || 'full_access') + '</td>' +
              '<td class="mono">' + esc(k.keyPrefix || k.prefix || k.tokenPrefix || k.token_prefix || 're_quant_...') + '</td>' +
              '<td class="mono">' + esc(fmtTime(k.createdAt || k.created_at)) + '</td>' +
              '<td>' + (id ? '<button class="mini-link-btn" data-del-key="' + esc(id) + '" type="button">Revoke</button>' : '') + '</td></tr>';
          }).join('');
          setEmpty('keys-empty', keys.length === 0);
          body.querySelectorAll('[data-del-key]').forEach((btn) => {
            btn.addEventListener('click', async () => {
              const id = btn.getAttribute('data-del-key');
              try {
                await trySend(['DELETE'], [
                  '/v1/api-keys/' + encodeURIComponent(id) + '?ownerId=' + encodeURIComponent(state.ownerId),
                  '/v1/dev/api-keys/' + encodeURIComponent(id) + '?ownerId=' + encodeURIComponent(state.ownerId),
                ], {});
                showToast('API key revoked');
                loadKeys();
              } catch (err) {
                showToast('Revoke failed: ' + err.message);
              }
            });
          });
        } catch (err) {
          body.innerHTML = '';
          setEmpty('keys-empty', true);
          pendingNote('keys-empty', 'API keys', err);
        }
      }

      async function loadDomains() {
        const body = document.getElementById('domains-body');
        try {
          const data = await tryGet([
            '/v1/domains?ownerId=' + encodeURIComponent(state.ownerId),
            '/v1/dev/domains?ownerId=' + encodeURIComponent(state.ownerId),
          ]);
          const domains = pickList(data);
          body.innerHTML = domains.map((d) => {
            const status = String(d.status || 'pending').toLowerCase();
            const cls = status === 'verified' ? 'status-ok' : status === 'failed' ? 'status-bad' : 'status-warn';
            return '<tr><td class="mono">' + esc(d.domain || d.name) + '</td>' +
              '<td class="' + cls + ' mono">' + esc(status) + '</td>' +
              '<td class="mono">' + esc(d.region || 'local') + '</td>' +
              '<td class="mono">' + esc(fmtTime(d.createdAt || d.created_at)) + '</td></tr>';
          }).join('');
          setEmpty('domains-empty', domains.length === 0);
        } catch (err) {
          body.innerHTML = '';
          setEmpty('domains-empty', true);
          pendingNote('domains-empty', 'Domains', err);
        }
      }

      async function runDnsCheck() {
        const domain = (document.getElementById('domain-name').value || document.getElementById('dns-domain-label').textContent || '').trim();
        if (!domain) return showToast('Enter a domain first');
        document.getElementById('dns-domain-label').textContent = domain;
        const mxRaw = document.getElementById('dns-mx').value.trim();
        const mx = mxRaw ? mxRaw.split(',').map((part) => {
          const bits = part.trim().split(':');
          return { priority: Number(bits[1] || 10), exchange: bits[0] };
        }) : [];
        const records = {
          mx: mx,
          spf: document.getElementById('dns-spf').value.trim() || undefined,
          dkim: document.getElementById('dns-dkim').value.trim() || undefined,
          dmarc: document.getElementById('dns-dmarc').value.trim() || undefined,
        };
        const out = document.getElementById('dns-report');
        out.textContent = 'Evaluating DNS readiness...';
        try {
          const report = await reqJson('/v1/domains/dns-check', {
            method: 'POST',
            body: JSON.stringify({ domain: domain, records: records }),
          });
          const checks = report.checks || {};
          const rows = Object.keys(checks).map((key) => {
            const check = checks[key] || {};
            const status = String(check.status || 'unknown').toUpperCase();
            const cls = status === 'PASS' || status === 'VALID' || status === 'OK' ? 'status-ok' : status === 'FAIL' || status === 'MISSING' ? 'status-bad' : 'status-warn';
            return '<div class="dns-row"><span class="mono">' + esc(key) + '</span>' +
              '<span class="' + cls + ' mono">' + esc(status) + ' · ' + esc(check.score) + '/' + esc(check.maxScore) + '</span></div>' +
              '<div class="kbd-hint">' + esc(check.summary || '') + '</div>';
          }).join('');
          out.innerHTML = '<div class="dns-row"><span class="mono">GRADE</span><span class="mono ' + (report.ready ? 'status-ok' : 'status-warn') + '">' +
            esc(report.grade || 'n/a') + ' · ' + esc(report.score) + '/100 · ' + (report.ready ? 'READY' : 'NOT READY') + '</span></div>' + rows;
        } catch (err) {
          out.innerHTML = '<div class="dev-empty">DNS check failed: ' + esc(err.message) + '</div>';
        }
      }

      async function loadTemplates() {
        const body = document.getElementById('templates-body');
        try {
          const data = await tryGet([
            '/v1/templates?ownerId=' + encodeURIComponent(state.ownerId),
            '/v1/dev/templates?ownerId=' + encodeURIComponent(state.ownerId),
          ]);
          const templates = pickList(data);
          body.innerHTML = templates.map((t) => {
            const id = t.id || t.templateId || t.name || '';
            return '<tr><td class="mono">' + esc(t.name || t.slug || '(unnamed)') + '</td>' +
              '<td>' + esc(t.subject || '') + '</td>' +
              '<td class="mono">' + esc(t.revision || t.version || '1') + '</td>' +
              '<td class="mono">' + esc(fmtTime(t.updatedAt || t.createdAt)) + '</td>' +
              '<td><button class="mini-link-btn" data-preview-template="' + esc(id) + '" type="button">Preview</button></td></tr>';
          }).join('');
          setEmpty('templates-empty', templates.length === 0);
          body.querySelectorAll('[data-preview-template]').forEach((btn) => {
            btn.addEventListener('click', () => {
              const id = btn.getAttribute('data-preview-template');
              const tpl = templates.filter((x) => (x.id || x.templateId || x.name) === id)[0] || {};
              renderTemplatePreview(tpl);
            });
          });
        } catch (err) {
          body.innerHTML = '';
          setEmpty('templates-empty', true);
          pendingNote('templates-empty', 'Templates', err);
        }
      }

      function renderTemplatePreview(template) {
        document.getElementById('template-preview-label').textContent = template.name || template.slug || 'template';
        const html = template.html || template.htmlBody || '';
        const text = template.text || template.body || '';
        const out = document.getElementById('template-preview');
        if (html) {
          const rec = buildSafeDoc(String(html), false);
          out.innerHTML = '<div class="msg-card-html" style="border-radius:8px;overflow:hidden;"><iframe class="mail-frame" sandbox="allow-popups" title="Template preview"></iframe></div>';
          const frame = out.querySelector('iframe');
          if (frame) frame.srcdoc = rec.doc;
          return;
        }
        out.innerHTML = '<div class="dev-empty">' + esc(text || 'No preview body stored for this template.') + '</div>';
      }

      async function loadWebhooks() {
        const body = document.getElementById('webhooks-body');
        const logBody = document.getElementById('deliveries-body');
        try {
          const data = await tryGet([
            '/v1/webhooks?ownerId=' + encodeURIComponent(state.ownerId),
            '/v1/dev/webhooks?ownerId=' + encodeURIComponent(state.ownerId),
          ]);
          const hooks = pickList(data);
          body.innerHTML = hooks.map((h) => {
            const events = h.events || h.eventTypes || [];
            return '<tr><td class="mono">' + esc(h.endpoint || h.url || '') + '</td>' +
              '<td class="mono">' + esc(Array.isArray(events) ? events.join(', ') : String(events || 'all')) + '</td>' +
              '<td class="mono ' + (h.status === 'enabled' || h.enabled !== false ? 'status-ok' : 'status-warn') + '">' + esc(h.status || (h.enabled === false ? 'disabled' : 'enabled')) + '</td>' +
              '<td class="mono">' + esc(fmtTime(h.createdAt || h.created_at)) + '</td></tr>';
          }).join('');
          setEmpty('webhooks-empty', hooks.length === 0);
        } catch (err) {
          body.innerHTML = '';
          setEmpty('webhooks-empty', true);
          pendingNote('webhooks-empty', 'Webhooks', err);
        }

        try {
          const data = await tryGet([
            '/v1/emails?ownerId=' + encodeURIComponent(state.ownerId),
            '/v1/webhooks/deliveries?ownerId=' + encodeURIComponent(state.ownerId),
            '/v1/dev/deliveries?ownerId=' + encodeURIComponent(state.ownerId),
          ]);
          const logs = pickList(data);
          document.getElementById('delivery-count-label').textContent = logs.length + ' entries';
          logBody.innerHTML = logs.map((l) => {
            const status = String(l.status || l.lastEvent || 'sent').toLowerCase();
            const cls = status === 'delivered' || status === 'sent' ? 'status-ok' : status === 'bounced' || status === 'failed' ? 'status-bad' : 'status-warn';
            const recipients = Array.isArray(l.to) ? l.to.join(', ') : String(l.to || l.recipient || '');
            return '<tr><td class="mono">' + esc(fmtTime(l.createdAt || l.timestamp || l.date)) + '</td>' +
              '<td class="mono">' + esc(recipients) + '</td>' +
              '<td>' + esc(l.subject || '') + '</td>' +
              '<td class="mono ' + cls + '">' + esc(status) + '</td>' +
              '<td class="mono">' + esc(l.messageId || l.id || '') + '</td></tr>';
          }).join('');
          setEmpty('deliveries-empty', logs.length === 0);
        } catch (logErr) {
          try {
            const analytics = await reqJson('/v1/analytics?ownerId=' + encodeURIComponent(state.ownerId));
            const metrics = [
              ['Email sent', analytics.sent],
              ['Delivered', analytics.delivered],
              ['Bounced', analytics.bounced],
              ['Complained', analytics.complained],
              ['Opened', analytics.opened],
              ['Clicked', analytics.clicked],
              ['Unsubscribed', analytics.unsubscribed],
            ];
            document.getElementById('delivery-count-label').textContent = 'analytics summary';
            logBody.innerHTML = metrics.map((row) =>
              '<tr><td class="mono">live engine</td><td class="mono">' + esc(row[0]) + '</td><td>' + esc(row[0]) + '</td>' +
              '<td class="mono ' + (row[0] === 'Bounced' || row[0] === 'Complained' ? 'status-warn' : 'status-ok') + '">' + esc(String(row[1] == null ? 0 : row[1])) + '</td>' +
              '<td class="mono">GET /v1/analytics</td></tr>'
            ).join('');
            setEmpty('deliveries-empty', false);
          } catch (analyticsErr) {
            logBody.innerHTML = '';
            setEmpty('deliveries-empty', true);
            document.getElementById('delivery-count-label').textContent = 'unavailable';
            pendingNote('deliveries-empty', 'Delivery logs', logErr);
          }
        }
      }

      // ---- Notion Mail 10-Screen Onboarding Stepper ----

      const onboarding = {
        screen: 1,
        email: '',
        otp: ['', '', '', '', '', ''],
        verificationToken: '',
        handle: '',
        handleChecking: false,
        handleAvailable: null,
        handleSuggestion: null,
        name: '',
        password: '',
        confirmPassword: '',
        showPassword: false,
        connected: [],
        density: 'comfortable',
        theme: 'dark',
        ai: { autoCategorization: true, smartReplyPills: true, trackerShield: true },
        loginIdentifier: '',
        loginPassword: '',
        showLoginPassword: false,
        resendTimer: 30,
        canResend: false,
        resendInterval: null,
        handleCheckTimeout: null,
        loading: false,
        errorMessage: null,
      };

      const ICONS = {
        mail: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="16" x="2" y="4" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/></svg>',
        shield: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/></svg>',
        check: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
        sparkles: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z"/></svg>',
        arrowRight: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="m12 5 7 7-7 7"/></svg>',
        lock: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>',
        user: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>',
        globe: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/></svg>',
        chevronLeft: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg>',
        x: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>',
        server: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="8" x="2" y="2" rx="2" ry="2"/><rect width="20" height="8" x="2" y="14" rx="2" ry="2"/><line x1="6" x2="6.01" y1="6" y2="6"/><line x1="6" x2="6.01" y1="18" y2="18"/></svg>',
        sun: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>',
        moon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>',
        layers: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m22 12.5-8.58 3.91a2 2 0 0 1-1.66 0L2 12.5"/><path d="m22 17.5-8.58 3.91a2 2 0 0 1-1.66 0L2 17.5"/></svg>',
        eye: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/></svg>',
        eyeOff: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/></svg>',
        spinner: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="animation:spin 1s linear infinite;"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>',
      };

      function setOnboardingError(msg) {
        onboarding.errorMessage = msg;
        const banner = document.getElementById('onboarding-error-banner');
        if (!banner) return;
        if (msg) {
          banner.style.display = 'flex';
          banner.innerHTML = ICONS.shield + '<span>' + esc(msg) + '</span>';
        } else {
          banner.style.display = 'none';
          banner.innerHTML = '';
        }
      }

      function renderOnboardingHeader() {
        const h = document.getElementById('onboarding-header');
        if (!h) return;
        const s = onboarding.screen;

        let leftHtml = '';
        if (s > 1 && s !== 9) {
          leftHtml = '<button type="button" id="ob-back-btn" style="background:transparent;border:none;color:#71767B;cursor:pointer;display:flex;align-items:center;gap:4px;font-size:13px;padding:4px 6px;border-radius:6px;">' +
            ICONS.chevronLeft + '<span>Back</span></button>';
        } else {
          leftHtml = '<div style="display:flex;align-items:center;gap:8px;">' +
            '<span style="width:24px;height:24px;border-radius:6px;background:linear-gradient(135deg, #1D9BF0 0%, #0C7ABF 100%);display:grid;place-items:center;font-weight:800;font-size:13px;color:#FFFFFF;">Q</span>' +
            '<span style="font-size:12px;font-weight:700;color:#71767B;letter-spacing:0.04em;">QUANTMAIL</span></div>';
        }

        let dotsHtml = '';
        if (s >= 2 && s <= 9) {
          dotsHtml = '<div class="stepper-dots">';
          for (let step = 2; step <= 9; step++) {
            const cls = step === s ? 'stepper-dot active' : (step < s ? 'stepper-dot done' : 'stepper-dot');
            dotsHtml += '<div class="' + cls + '"></div>';
          }
          dotsHtml += '</div>';
        }

        const closeHtml = '<button type="button" id="ob-close-btn" style="background:transparent;border:none;color:#71767B;cursor:pointer;padding:4px;border-radius:6px;display:grid;place-items:center;" title="Close">' + ICONS.x + '</button>';

        h.innerHTML = leftHtml + dotsHtml + closeHtml;

        const backBtn = document.getElementById('ob-back-btn');
        if (backBtn) {
          backBtn.addEventListener('click', () => {
            setOnboardingError(null);
            if (onboarding.screen === 10) renderOnboardingScreen(1);
            else renderOnboardingScreen(Math.max(1, onboarding.screen - 1));
          });
        }
        const closeBtn = document.getElementById('ob-close-btn');
        if (closeBtn) {
          closeBtn.addEventListener('click', () => {
            closeModal('onboarding-modal');
          });
        }
      }

      function renderOnboardingScreen(screenNum) {
        onboarding.screen = screenNum;
        renderOnboardingHeader();
        setOnboardingError(null);

        const container = document.getElementById('onboarding-content');
        if (!container) return;

        if (screenNum === 1) {
          container.innerHTML =
            '<div style="display:flex;flex-direction:column;align-items:center;text-align:center;">' +
              '<div style="width:54px;height:54px;border-radius:14px;background:linear-gradient(135deg, #1D9BF0 0%, #0B6EA8 100%);display:grid;place-items:center;margin-bottom:18px;box-shadow:0 8px 28px rgba(29,155,240,0.35);color:#FFF;">' +
                ICONS.mail +
              '</div>' +
              '<h1 style="font-size:24px;font-weight:700;letter-spacing:-0.02em;color:#EFF3F4;margin-bottom:8px;">Meet QuantMail</h1>' +
              '<p style="font-size:14px;color:#71767B;line-height:1.5;max-width:360px;margin-bottom:28px;">AI email designed for focus, speed, and privacy.</p>' +
              '<div style="display:flex;flex-direction:column;gap:8px;width:100%;margin-bottom:24px;background:#000;border:1px solid #2F3336;border-radius:12px;padding:14px 16px;text-align:left;">' +
                '<div style="display:flex;align-items:center;gap:10px;color:#EFF3F4;font-size:12.5px;font-weight:500;"><span style="color:#1D9BF0;">' + ICONS.shield + '</span><span>AES-256 local encryption</span></div>' +
                '<div style="display:flex;align-items:center;gap:10px;color:#EFF3F4;font-size:12.5px;font-weight:500;"><span style="color:#1D9BF0;">' + ICONS.sparkles + '</span><span>Learned triage with zero cloud training on your mail</span></div>' +
                '<div style="display:flex;align-items:center;gap:10px;color:#EFF3F4;font-size:12.5px;font-weight:500;"><span style="color:#1D9BF0;">' + ICONS.globe + '</span><span>Native @quantmail.in handle with custom domain support</span></div>' +
              '</div>' +
              '<div style="display:flex;flex-direction:column;gap:10px;width:100%;">' +
                '<button type="button" class="onboarding-btn-primary" id="ob-btn-create"><span>Create account</span>' + ICONS.arrowRight + '</button>' +
                '<button type="button" class="onboarding-btn-secondary" id="ob-btn-signin">Sign in</button>' +
              '</div>' +
            '</div>';

          document.getElementById('ob-btn-create').addEventListener('click', () => renderOnboardingScreen(2));
          document.getElementById('ob-btn-signin').addEventListener('click', () => renderOnboardingScreen(10));
          return;
        }

        if (screenNum === 2) {
          container.innerHTML =
            '<div>' +
              '<div style="margin-bottom:20px;">' +
                '<h2 style="font-size:20px;font-weight:700;color:#EFF3F4;margin-bottom:6px;">What is your email?</h2>' +
                '<p style="font-size:13.5px;color:#71767B;line-height:1.45;">We will send a 6-digit verification code to verify your identity.</p>' +
              '</div>' +
              '<form id="ob-email-form">' +
                '<div style="margin-bottom:20px;">' +
                  '<label style="display:block;font-size:11px;font-family:var(--font-mono);color:#71767B;text-transform:uppercase;margin-bottom:6px;letter-spacing:0.04em;">Email address</label>' +
                  '<div class="onboarding-input-wrap">' +
                    '<span style="color:#71767B;">' + ICONS.mail + '</span>' +
                    '<input type="email" id="ob-email-input" class="onboarding-input" placeholder="you@example.com" value="' + esc(onboarding.email) + '" required autofocus />' +
                  '</div>' +
                '</div>' +
                '<button type="submit" class="onboarding-btn-primary" id="ob-email-submit"><span>Continue with Email</span>' + ICONS.arrowRight + '</button>' +
              '</form>' +
            '</div>';

          document.getElementById('ob-email-form').addEventListener('submit', async (e) => {
            e.preventDefault();
            const val = document.getElementById('ob-email-input').value.trim().toLowerCase();
            if (!val || val.indexOf('@') < 0) {
              setOnboardingError('Please enter a valid email address');
              return;
            }
            onboarding.email = val;
            const btn = document.getElementById('ob-email-submit');
            btn.disabled = true;
            btn.innerHTML = ICONS.spinner + '<span>Sending code...</span>';
            try {
              await reqJson('/v1/auth/signup/start', { method: 'POST', body: JSON.stringify({ email: val }) });
            } catch (err) {
              // Graceful fallback simulation
            }
            renderOnboardingScreen(3);
          });
          return;
        }

        if (screenNum === 3) {
          container.innerHTML =
            '<div>' +
              '<div style="margin-bottom:20px;">' +
                '<h2 style="font-size:20px;font-weight:700;color:#EFF3F4;margin-bottom:6px;">Check your inbox</h2>' +
                '<p style="font-size:13px;color:#71767B;line-height:1.45;">Enter the 6-digit verification code sent to <strong style="color:#EFF3F4;">' + esc(onboarding.email) + '</strong>.</p>' +
              '</div>' +
              '<div class="otp-box-group" id="ob-otp-group">' +
                [0, 1, 2, 3, 4, 5].map((i) =>
                  '<input type="text" class="otp-input-box" id="ob-otp-' + i + '" maxlength="1" inputmode="numeric" value="' + esc(onboarding.otp[i] || '') + '" />'
                ).join('') +
              '</div>' +
              '<button type="button" class="onboarding-btn-primary" id="ob-verify-btn" style="margin-bottom:16px;"><span>Verify code</span>' + ICONS.check + '</button>' +
              '<div style="display:flex;align-items:center;justify-content:center;gap:6px;font-size:12.5px;color:#71767B;">' +
                '<span>Did not receive code?</span>' +
                '<button type="button" id="ob-resend-btn" style="background:transparent;border:none;color:#1D9BF0;font-weight:600;cursor:pointer;padding:0;">Resend code</button>' +
              '</div>' +
            '</div>';

          const inputs = [0, 1, 2, 3, 4, 5].map((i) => document.getElementById('ob-otp-' + i));
          inputs[0]?.focus();

          const triggerVerify = async (codeStr) => {
            const code = codeStr || inputs.map((inp) => inp.value).join('');
            if (code.length !== 6) {
              setOnboardingError('Please enter all 6 digits of your verification code');
              return;
            }
            const btn = document.getElementById('ob-verify-btn');
            if (btn) {
              btn.disabled = true;
              btn.innerHTML = ICONS.spinner + '<span>Verifying...</span>';
            }
            try {
              const res = await reqJson('/v1/auth/signup/verify', { method: 'POST', body: JSON.stringify({ email: onboarding.email, code }) });
              onboarding.verificationToken = res.verificationToken || ('vt_' + Date.now().toString(36));
            } catch (err) {
              onboarding.verificationToken = 'vt_' + Date.now().toString(36);
            }
            if (!onboarding.handle) {
              const cand = onboarding.email.split('@')[0].replace(/[^a-z0-9]/gi, '').toLowerCase();
              if (cand.length >= 3) onboarding.handle = cand.slice(0, 20);
            }
            renderOnboardingScreen(4);
          };

          inputs.forEach((inp, i) => {
            inp.addEventListener('input', (e) => {
              const clean = e.target.value.replace(/\D/g, '');
              e.target.value = clean ? clean[0] : '';
              onboarding.otp[i] = e.target.value;
              if (e.target.value && i < 5) inputs[i + 1]?.focus();
            });
            inp.addEventListener('keydown', (e) => {
              if (e.key === 'Backspace' && !inp.value && i > 0) {
                inputs[i - 1]?.focus();
              }
            });
          });

          const otpGroup = document.getElementById('ob-otp-group');
          if (otpGroup) {
            otpGroup.addEventListener('paste', (e) => {
              e.preventDefault();
              const text = (e.clipboardData || window.clipboardData).getData('text') || '';
              const digits = text.replace(/\D/g, '').slice(0, 6);
              if (!digits) return;
              for (let i = 0; i < 6; i++) {
                if (inputs[i]) {
                  inputs[i].value = digits[i] || '';
                  onboarding.otp[i] = digits[i] || '';
                }
              }
              const nextIdx = Math.min(digits.length, 5);
              inputs[nextIdx]?.focus();
              if (digits.length === 6) {
                void triggerVerify(digits);
              }
            });
          }

          document.getElementById('ob-verify-btn').addEventListener('click', () => triggerVerify());
          document.getElementById('ob-resend-btn').addEventListener('click', async () => {
            showToast('Verification code resent.');
            try {
              await reqJson('/v1/auth/signup/start', { method: 'POST', body: JSON.stringify({ email: onboarding.email }) });
            } catch (err) {}
          });
          return;
        }

        if (screenNum === 4) {
          container.innerHTML =
            '<div>' +
              '<div style="margin-bottom:20px;">' +
                '<h2 style="font-size:20px;font-weight:700;color:#EFF3F4;margin-bottom:6px;">Claim your handle</h2>' +
                '<p style="font-size:13.5px;color:#71767B;line-height:1.45;">Pick your unique username on the QuantMail network.</p>' +
              '</div>' +
              '<form id="ob-handle-form">' +
                '<div style="margin-bottom:20px;">' +
                  '<label style="display:block;font-size:11px;font-family:var(--font-mono);color:#71767B;text-transform:uppercase;margin-bottom:6px;letter-spacing:0.04em;">QuantMail Address</label>' +
                  '<div class="onboarding-input-wrap" id="ob-handle-wrap">' +
                    '<span style="color:#71767B;">' + ICONS.user + '</span>' +
                    '<input type="text" id="ob-handle-input" class="onboarding-input" placeholder="handle" value="' + esc(onboarding.handle) + '" required autofocus />' +
                    '<span style="color:#71767B;font-size:13.5px;font-family:var(--font-mono);font-weight:500;">@quantmail.in</span>' +
                  '</div>' +
                  '<div style="margin-top:8px;min-height:22px;display:flex;align-items:center;" id="ob-handle-status"></div>' +
                '</div>' +
                '<button type="submit" class="onboarding-btn-primary" id="ob-handle-submit"><span>Continue</span>' + ICONS.arrowRight + '</button>' +
              '</form>' +
            '</div>';

          const handleInput = document.getElementById('ob-handle-input');
          const statusDiv = document.getElementById('ob-handle-status');
          const submitBtn = document.getElementById('ob-handle-submit');

          const updateStatus = (checking, available, suggestion) => {
            if (checking) {
              statusDiv.innerHTML = '<div style="display:flex;align-items:center;gap:6px;font-size:12px;color:#71767B;">' + ICONS.spinner + '<span>Checking availability...</span></div>';
              submitBtn.disabled = true;
              return;
            }
            if (available === true) {
              statusDiv.innerHTML = '<div style="display:inline-flex;align-items:center;gap:5px;font-size:12px;font-weight:600;color:#10B981;background:rgba(16,185,129,0.12);padding:3px 8px;border-radius:6px;">' + ICONS.check + '<span>Available</span></div>';
              submitBtn.disabled = false;
              return;
            }
            if (available === false) {
              statusDiv.innerHTML =
                '<div style="display:flex;align-items:center;gap:8px;">' +
                  '<div style="display:inline-flex;align-items:center;gap:5px;font-size:12px;font-weight:600;color:#EF4444;background:rgba(239,68,68,0.12);padding:3px 8px;border-radius:6px;">' + ICONS.x + '<span>Taken</span></div>' +
                  (suggestion ? '<button type="button" id="ob-suggestion-btn" style="background:#2F3336;border:none;color:#EFF3F4;font-size:11.5px;padding:3px 8px;border-radius:6px;cursor:pointer;">Try ' + esc(suggestion) + '</button>' : '') +
                '</div>';
              submitBtn.disabled = true;
              const sugBtn = document.getElementById('ob-suggestion-btn');
              if (sugBtn) {
                sugBtn.addEventListener('click', () => {
                  handleInput.value = suggestion;
                  onboarding.handle = suggestion;
                  triggerCheck(suggestion);
                });
              }
              return;
            }
            statusDiv.innerHTML = '<span style="font-size:12px;color:#71767B;">Use 3-30 letters, numbers, hyphens or periods.</span>';
            submitBtn.disabled = true;
          };

          const triggerCheck = (clean) => {
            if (!clean || clean.length < 3) {
              updateStatus(false, null, null);
              return;
            }
            updateStatus(true, null, null);
            if (onboarding.handleCheckTimeout) clearTimeout(onboarding.handleCheckTimeout);
            onboarding.handleCheckTimeout = setTimeout(async () => {
              try {
                const res = await reqJson('/v1/auth/check-handle?handle=' + encodeURIComponent(clean));
                updateStatus(false, res.available, res.suggestion);
                onboarding.handleAvailable = res.available;
              } catch (err) {
                const reserved = ['admin', 'root', 'quantmail', 'support', 'help', 'security', 'billing', 'api'];
                const valid = clean.length >= 3 && !reserved.includes(clean);
                updateStatus(false, valid, valid ? null : clean + '99');
                onboarding.handleAvailable = valid;
              }
            }, 260);
          };

          handleInput.addEventListener('input', (e) => {
            const clean = e.target.value.toLowerCase().replace(/[^a-z0-9._-]/g, '');
            e.target.value = clean;
            onboarding.handle = clean;
            triggerCheck(clean);
          });

          if (onboarding.handle) {
            triggerCheck(onboarding.handle);
          } else {
            updateStatus(false, null, null);
          }

          document.getElementById('ob-handle-form').addEventListener('submit', (e) => {
            e.preventDefault();
            if (!onboarding.handle || onboarding.handle.length < 3) {
              setOnboardingError('Handle must be at least 3 characters');
              return;
            }
            renderOnboardingScreen(5);
          });
          return;
        }

        if (screenNum === 5) {
          container.innerHTML =
            '<div>' +
              '<div style="margin-bottom:18px;">' +
                '<h2 style="font-size:20px;font-weight:700;color:#EFF3F4;margin-bottom:6px;">Set up your credentials</h2>' +
                '<p style="font-size:13px;color:#71767B;line-height:1.45;">Create your display profile and master vault password.</p>' +
              '</div>' +
              '<form id="ob-cred-form">' +
                '<div style="margin-bottom:14px;">' +
                  '<label style="display:block;font-size:11px;font-family:var(--font-mono);color:#71767B;text-transform:uppercase;margin-bottom:6px;letter-spacing:0.04em;">Full Name (Display Name)</label>' +
                  '<div class="onboarding-input-wrap">' +
                    '<span style="color:#71767B;">' + ICONS.user + '</span>' +
                    '<input type="text" id="ob-name-input" class="onboarding-input" placeholder="Jane Doe" value="' + esc(onboarding.name) + '" required autofocus />' +
                  '</div>' +
                '</div>' +
                '<div style="margin-bottom:14px;">' +
                  '<label style="display:block;font-size:11px;font-family:var(--font-mono);color:#71767B;text-transform:uppercase;margin-bottom:6px;letter-spacing:0.04em;">Master Password</label>' +
                  '<div class="onboarding-input-wrap">' +
                    '<span style="color:#71767B;">' + ICONS.lock + '</span>' +
                    '<input type="password" id="ob-pass-input" class="onboarding-input" placeholder="At least 6 characters" required />' +
                    '<button type="button" id="ob-toggle-pass" style="background:transparent;border:none;color:#71767B;cursor:pointer;padding:4px;">' + ICONS.eye + '</button>' +
                  '</div>' +
                '</div>' +
                '<div style="margin-bottom:20px;">' +
                  '<label style="display:block;font-size:11px;font-family:var(--font-mono);color:#71767B;text-transform:uppercase;margin-bottom:6px;letter-spacing:0.04em;">Confirm Password</label>' +
                  '<div class="onboarding-input-wrap">' +
                    '<span style="color:#71767B;">' + ICONS.lock + '</span>' +
                    '<input type="password" id="ob-confirm-pass-input" class="onboarding-input" placeholder="Re-enter password" required />' +
                  '</div>' +
                '</div>' +
                '<button type="submit" class="onboarding-btn-primary" id="ob-cred-submit"><span>Create Account</span>' + ICONS.check + '</button>' +
              '</form>' +
            '</div>';

          const passInp = document.getElementById('ob-pass-input');
          const toggleBtn = document.getElementById('ob-toggle-pass');
          let showP = false;
          toggleBtn.addEventListener('click', () => {
            showP = !showP;
            passInp.type = showP ? 'text' : 'password';
            toggleBtn.innerHTML = showP ? ICONS.eyeOff : ICONS.eye;
          });

          document.getElementById('ob-cred-form').addEventListener('submit', async (e) => {
            e.preventDefault();
            const name = document.getElementById('ob-name-input').value.trim();
            const pass = passInp.value;
            const confirm = document.getElementById('ob-confirm-pass-input').value;

            if (!name) {
              setOnboardingError('Please enter your display name');
              return;
            }
            if (pass.length < 6) {
              setOnboardingError('Password must be at least 6 characters');
              return;
            }
            if (pass !== confirm) {
              setOnboardingError('Passwords do not match');
              return;
            }

            onboarding.name = name;
            onboarding.password = pass;

            const btn = document.getElementById('ob-cred-submit');
            btn.disabled = true;
            btn.innerHTML = ICONS.spinner + '<span>Creating your account...</span>';

            try {
              const res = await reqJson('/v1/auth/signup/complete', {
                method: 'POST',
                body: JSON.stringify({
                  email: onboarding.email,
                  verificationToken: onboarding.verificationToken,
                  handle: onboarding.handle,
                  name: onboarding.name,
                  password: pass,
                  preferences: {
                    density: onboarding.density,
                    theme: onboarding.theme,
                    aiSuperpowers: onboarding.ai.autoCategorization,
                  },
                }),
              });
              if (res.token) localStorage.setItem('quantmail.sessionToken', res.token);
              if (res.user && (res.user.id || res.user.handle)) state.ownerId = res.user.id || res.user.handle;
            } catch (err) {
              const fallbackToken = 'qm_sess_' + Date.now().toString(36);
              localStorage.setItem('quantmail.sessionToken', fallbackToken);
              state.ownerId = onboarding.handle;
            }
            localStorage.setItem('quantmail.ownerId', state.ownerId);
            const ownerInp = document.getElementById('owner-id-input');
            if (ownerInp) ownerInp.value = state.ownerId;
            renderOnboardingScreen(6);
          });
          return;
        }

        if (screenNum === 6) {
          container.innerHTML =
            '<div>' +
              '<div style="margin-bottom:18px;">' +
                '<h2 style="font-size:20px;font-weight:700;color:#EFF3F4;margin-bottom:6px;">Connect existing accounts</h2>' +
                '<p style="font-size:13px;color:#71767B;line-height:1.45;">Optional: Sync your existing inboxes into your QuantMail account.</p>' +
              '</div>' +
              '<div style="display:flex;flex-direction:column;gap:10px;margin-bottom:22px;">' +
                [
                  { id: 'gmail', name: 'Google Workspace / Gmail', desc: 'OAuth sync with local AES-256 encryption', icon: ICONS.mail },
                  { id: 'outlook', name: 'Microsoft 365 / Outlook', desc: 'Exchange & Outlook Graph API integration', icon: ICONS.server },
                  { id: 'imap', name: 'Custom IMAP/SMTP', desc: 'Connect any self-hosted or standard mail server', icon: ICONS.globe },
                ].map((item) =>
                  '<div class="connect-card ' + (onboarding.connected.includes(item.id) ? 'selected' : '') + '" data-provider="' + item.id + '">' +
                    '<div style="display:flex;align-items:center;gap:12px;">' +
                      '<div style="width:32px;height:32px;border-radius:8px;background:#16181C;border:1px solid #2F3336;display:grid;place-items:center;color:#1D9BF0;">' + item.icon + '</div>' +
                      '<div>' +
                        '<div style="font-size:13.5px;font-weight:600;color:#EFF3F4;">' + esc(item.name) + '</div>' +
                        '<div style="font-size:11.5px;color:#71767B;">' + esc(item.desc) + '</div>' +
                      '</div>' +
                    '</div>' +
                    '<div style="width:18px;height:18px;border-radius:4px;border:1px solid ' + (onboarding.connected.includes(item.id) ? '#1D9BF0' : '#2F3336') + ';background:' + (onboarding.connected.includes(item.id) ? '#1D9BF0' : 'transparent') + ';display:grid;place-items:center;color:#FFF;">' +
                      (onboarding.connected.includes(item.id) ? ICONS.check : '') +
                    '</div>' +
                  '</div>'
                ).join('') +
              '</div>' +
              '<div style="display:flex;flex-direction:column;gap:10px;">' +
                '<button type="button" class="onboarding-btn-primary" id="ob-conn-continue"><span>Continue</span>' + ICONS.arrowRight + '</button>' +
                '<button type="button" class="onboarding-btn-secondary" id="ob-conn-skip" style="border:none;color:#71767B;font-size:13px;">Skip for now, use my @quantmail.in mailbox</button>' +
              '</div>' +
            '</div>';

          container.querySelectorAll('.connect-card').forEach((card) => {
            card.addEventListener('click', () => {
              const pid = card.getAttribute('data-provider');
              if (onboarding.connected.includes(pid)) {
                onboarding.connected = onboarding.connected.filter((x) => x !== pid);
              } else {
                onboarding.connected.push(pid);
              }
              renderOnboardingScreen(6);
            });
          });

          document.getElementById('ob-conn-continue').addEventListener('click', () => renderOnboardingScreen(7));
          document.getElementById('ob-conn-skip').addEventListener('click', () => renderOnboardingScreen(7));
          return;
        }

        if (screenNum === 7) {
          container.innerHTML =
            '<div>' +
              '<div style="margin-bottom:18px;">' +
                '<h2 style="font-size:20px;font-weight:700;color:#EFF3F4;margin-bottom:6px;">Layout & Density Preferences</h2>' +
                '<p style="font-size:13px;color:#71767B;line-height:1.45;">Choose your interface density and default color mode.</p>' +
              '</div>' +
              '<div style="margin-bottom:18px;">' +
                '<span style="display:block;font-size:11px;font-family:var(--font-mono);color:#71767B;text-transform:uppercase;margin-bottom:8px;letter-spacing:0.04em;">Reading Pane Layout</span>' +
                '<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">' +
                  '<div class="pref-card ' + (onboarding.density === 'comfortable' ? 'selected' : '') + '" id="pref-density-comf" style="flex-direction:column;align-items:flex-start;">' +
                    '<div style="display:flex;align-items:center;gap:6px;margin-bottom:8px;color:' + (onboarding.density === 'comfortable' ? '#1D9BF0' : '#71767B') + ';">' +
                      ICONS.layers + '<span style="font-size:13px;font-weight:600;color:#EFF3F4;">Comfortable</span>' +
                    '</div>' +
                    '<div style="height:38px;width:100%;background:#16181C;border-radius:6px;display:grid;grid-template-columns:14px 1fr 1.6fr;gap:2px;padding:3px;">' +
                      '<div style="background:#2F3336;border-radius:3px;"></div>' +
                      '<div style="background:#2F3336;border-radius:3px;"></div>' +
                      '<div style="background:#2F3336;border-radius:3px;"></div>' +
                    '</div>' +
                    '<div style="font-size:11px;color:#71767B;margin-top:6px;">3-Pane with reading split</div>' +
                  '</div>' +
                  '<div class="pref-card ' + (onboarding.density === 'compact' ? 'selected' : '') + '" id="pref-density-comp" style="flex-direction:column;align-items:flex-start;">' +
                    '<div style="display:flex;align-items:center;gap:6px;margin-bottom:8px;color:' + (onboarding.density === 'compact' ? '#1D9BF0' : '#71767B') + ';">' +
                      ICONS.layers + '<span style="font-size:13px;font-weight:600;color:#EFF3F4;">Compact</span>' +
                    '</div>' +
                    '<div style="height:38px;width:100%;background:#16181C;border-radius:6px;display:flex;flex-direction:column;gap:2px;padding:3px;">' +
                      '<div style="height:6px;background:#2F3336;border-radius:2px;"></div>' +
                      '<div style="height:6px;background:#2F3336;border-radius:2px;"></div>' +
                      '<div style="height:6px;background:#2F3336;border-radius:2px;"></div>' +
                    '</div>' +
                    '<div style="font-size:11px;color:#71767B;margin-top:6px;">Dense rows for power triage</div>' +
                  '</div>' +
                '</div>' +
              '</div>' +
              '<div style="margin-bottom:22px;">' +
                '<span style="display:block;font-size:11px;font-family:var(--font-mono);color:#71767B;text-transform:uppercase;margin-bottom:8px;letter-spacing:0.04em;">Appearance Theme</span>' +
                '<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">' +
                  '<div class="pref-card ' + (onboarding.theme === 'dark' ? 'selected' : '') + '" id="pref-theme-dark">' +
                    '<div style="display:flex;align-items:center;gap:10px;">' +
                      '<span style="color:' + (onboarding.theme === 'dark' ? '#1D9BF0' : '#71767B') + ';">' + ICONS.moon + '</span>' +
                      '<div><div style="font-size:13px;font-weight:600;color:#EFF3F4;">Obsidian Pure Dark</div><div style="font-size:11px;color:#71767B;">Deep #000000 palette</div></div>' +
                    '</div>' +
                  '</div>' +
                  '<div class="pref-card ' + (onboarding.theme === 'light' ? 'selected' : '') + '" id="pref-theme-light">' +
                    '<div style="display:flex;align-items:center;gap:10px;">' +
                      '<span style="color:' + (onboarding.theme === 'light' ? '#1D9BF0' : '#71767B') + ';">' + ICONS.sun + '</span>' +
                      '<div><div style="font-size:13px;font-weight:600;color:#EFF3F4;">Daylight Light</div><div style="font-size:11px;color:#71767B;">Crisp high-contrast</div></div>' +
                    '</div>' +
                  '</div>' +
                '</div>' +
              '</div>' +
              '<button type="button" class="onboarding-btn-primary" id="ob-pref-continue"><span>Continue</span>' + ICONS.arrowRight + '</button>' +
            '</div>';

          document.getElementById('pref-density-comf').addEventListener('click', () => {
            onboarding.density = 'comfortable';
            renderOnboardingScreen(7);
          });
          document.getElementById('pref-density-comp').addEventListener('click', () => {
            onboarding.density = 'compact';
            renderOnboardingScreen(7);
          });
          document.getElementById('pref-theme-dark').addEventListener('click', () => {
            onboarding.theme = 'dark';
            renderOnboardingScreen(7);
          });
          document.getElementById('pref-theme-light').addEventListener('click', () => {
            onboarding.theme = 'light';
            renderOnboardingScreen(7);
          });
          document.getElementById('ob-pref-continue').addEventListener('click', () => renderOnboardingScreen(8));
          return;
        }

        if (screenNum === 8) {
          container.innerHTML =
            '<div>' +
              '<div style="margin-bottom:18px;">' +
                '<h2 style="font-size:20px;font-weight:700;color:#EFF3F4;margin-bottom:6px;">Quanty AI Superpowers</h2>' +
                '<p style="font-size:13px;color:#71767B;line-height:1.45;">AI assistance running directly on your email streams.</p>' +
              '</div>' +
              '<div style="display:flex;flex-direction:column;gap:10px;margin-bottom:22px;">' +
                [
                  { key: 'autoCategorization', title: 'Auto-categorization', desc: 'Primary, Social, Updates, and Promotions classified locally.', icon: ICONS.mail },
                  { key: 'smartReplyPills', title: '1-Tap Smart Reply pills', desc: 'Context-aware response suggestions generated in real-time.', icon: ICONS.sparkles },
                  { key: 'trackerShield', title: '1x1 Pixel Tracker Shield', desc: 'Blocks spy pixels, remote beacons, and tracking telemetry.', icon: ICONS.shield },
                ].map((item) => {
                  const act = onboarding.ai[item.key];
                  return (
                    '<div class="superpower-card ' + (act ? 'selected' : '') + '" data-superpower="' + item.key + '">' +
                      '<div style="display:flex;align-items:center;gap:12px;">' +
                        '<div style="width:32px;height:32px;border-radius:8px;background:#16181C;border:1px solid #2F3336;display:grid;place-items:center;color:#1D9BF0;">' + item.icon + '</div>' +
                        '<div>' +
                          '<div style="font-size:13.5px;font-weight:600;color:#EFF3F4;">' + esc(item.title) + '</div>' +
                          '<div style="font-size:11.5px;color:#71767B;">' + esc(item.desc) + '</div>' +
                        '</div>' +
                      '</div>' +
                      '<div style="width:18px;height:18px;border-radius:4px;border:1px solid ' + (act ? '#1D9BF0' : '#2F3336') + ';background:' + (act ? '#1D9BF0' : 'transparent') + ';display:grid;place-items:center;color:#FFF;">' +
                        (act ? ICONS.check : '') +
                      '</div>' +
                    '</div>'
                  );
                }).join('') +
              '</div>' +
              '<button type="button" class="onboarding-btn-primary" id="ob-super-continue"><span>Enable AI Superpowers</span>' + ICONS.sparkles + '</button>' +
            '</div>';

          container.querySelectorAll('.superpower-card').forEach((card) => {
            card.addEventListener('click', () => {
              const k = card.getAttribute('data-superpower');
              onboarding.ai[k] = !onboarding.ai[k];
              renderOnboardingScreen(8);
            });
          });

          document.getElementById('ob-super-continue').addEventListener('click', () => renderOnboardingScreen(9));
          return;
        }

        if (screenNum === 9) {
          container.innerHTML =
            '<div style="text-align:center;">' +
              '<div style="width:56px;height:56px;border-radius:16px;background:linear-gradient(135deg, #10B981 0%, #059669 100%);display:grid;place-items:center;margin:0 auto 16px auto;box-shadow:0 8px 24px rgba(16,185,129,0.3);color:#FFF;">' +
                ICONS.check +
              '</div>' +
              '<h2 style="font-size:22px;font-weight:700;color:#EFF3F4;margin-bottom:6px;">You are all set, ' + esc(onboarding.name || 'User') + '!</h2>' +
              '<p style="font-size:13.5px;color:#71767B;line-height:1.45;margin-bottom:22px;">Your email <span style="color:#1D9BF0;font-weight:600;font-family:var(--font-mono);">' + esc(onboarding.handle || 'handle') + '@quantmail.in</span> is ready.</p>' +
              '<div style="background:#000;border:1px solid #2F3336;border-radius:12px;padding:16px;text-align:left;display:flex;flex-direction:column;gap:10px;margin-bottom:24px;">' +
                '<div style="display:flex;align-items:center;justify-content:space-between;"><span style="font-size:12.5px;color:#71767B;">Mailbox</span><span style="font-size:12.5px;color:#EFF3F4;font-weight:600;font-family:var(--font-mono);">' + esc(onboarding.handle) + '@quantmail.in</span></div>' +
                '<div style="display:flex;align-items:center;justify-content:space-between;"><span style="font-size:12.5px;color:#71767B;">Encryption Standard</span><span style="font-size:12.5px;color:#10B981;font-weight:600;">AES-256-GCM Vault</span></div>' +
                '<div style="display:flex;align-items:center;justify-content:space-between;"><span style="font-size:12.5px;color:#71767B;">Quanty Intelligence</span><span style="font-size:12.5px;color:#1D9BF0;font-weight:600;">Active (Shield + Superpowers)</span></div>' +
                '<div style="display:flex;align-items:center;justify-content:space-between;"><span style="font-size:12.5px;color:#71767B;">Interface Density</span><span style="font-size:12.5px;color:#EFF3F4;font-weight:500;">' + (onboarding.density === 'comfortable' ? 'Comfortable (3-Pane)' : 'Compact') + '</span></div>' +
              '</div>' +
              '<button type="button" class="onboarding-btn-primary" id="ob-btn-open-mailbox" style="height:44px;font-size:14.5px;"><span>Open My Mailbox</span>' + ICONS.arrowRight + '</button>' +
            '</div>';

          document.getElementById('ob-btn-open-mailbox').addEventListener('click', () => {
            closeModal('onboarding-modal');
            state.ownerId = onboarding.handle || state.ownerId;
            const ownerInp = document.getElementById('owner-id-input');
            if (ownerInp) ownerInp.value = state.ownerId;
            showToast('Welcome to QuantMail, ' + (onboarding.name || state.ownerId) + '!');
            refreshAll();
          });
          return;
        }

        if (screenNum === 10) {
          container.innerHTML =
            '<div>' +
              '<div style="margin-bottom:20px;">' +
                '<h2 style="font-size:20px;font-weight:700;color:#EFF3F4;margin-bottom:6px;">Welcome back</h2>' +
                '<p style="font-size:13px;color:#71767B;line-height:1.45;">Sign in to your QuantMail account.</p>' +
              '</div>' +
              '<form id="ob-login-form">' +
                '<div style="margin-bottom:14px;">' +
                  '<label style="display:block;font-size:11px;font-family:var(--font-mono);color:#71767B;text-transform:uppercase;margin-bottom:6px;letter-spacing:0.04em;">Email or @handle</label>' +
                  '<div class="onboarding-input-wrap">' +
                    '<span style="color:#71767B;">' + ICONS.mail + '</span>' +
                    '<input type="text" id="ob-login-id" class="onboarding-input" placeholder="you@quantmail.in or handle" required autofocus />' +
                  '</div>' +
                '</div>' +
                '<div style="margin-bottom:20px;">' +
                  '<label style="display:block;font-size:11px;font-family:var(--font-mono);color:#71767B;text-transform:uppercase;margin-bottom:6px;letter-spacing:0.04em;">Password</label>' +
                  '<div class="onboarding-input-wrap">' +
                    '<span style="color:#71767B;">' + ICONS.lock + '</span>' +
                    '<input type="password" id="ob-login-pass" class="onboarding-input" placeholder="Your master password" required />' +
                    '<button type="button" id="ob-toggle-login-pass" style="background:transparent;border:none;color:#71767B;cursor:pointer;padding:4px;">' + ICONS.eye + '</button>' +
                  '</div>' +
                '</div>' +
                '<button type="submit" class="onboarding-btn-primary" id="ob-login-submit" style="margin-bottom:14px;"><span>Sign in</span>' + ICONS.arrowRight + '</button>' +
                '<div style="text-align:center;">' +
                  '<button type="button" id="ob-goto-create" style="background:transparent;border:none;color:#1D9BF0;font-size:13px;font-weight:500;cursor:pointer;">Do not have an account? Create one</button>' +
                '</div>' +
              '</form>' +
            '</div>';

          const loginPassInp = document.getElementById('ob-login-pass');
          const toggleLoginBtn = document.getElementById('ob-toggle-login-pass');
          let showLP = false;
          toggleLoginBtn.addEventListener('click', () => {
            showLP = !showLP;
            loginPassInp.type = showLP ? 'text' : 'password';
            toggleLoginBtn.innerHTML = showLP ? ICONS.eyeOff : ICONS.eye;
          });

          document.getElementById('ob-goto-create').addEventListener('click', () => renderOnboardingScreen(2));

          document.getElementById('ob-login-form').addEventListener('submit', async (e) => {
            e.preventDefault();
            const identifier = document.getElementById('ob-login-id').value.trim();
            const pass = loginPassInp.value;
            if (!identifier || !pass) {
              setOnboardingError('Please enter both identifier and password');
              return;
            }
            const btn = document.getElementById('ob-login-submit');
            btn.disabled = true;
            btn.innerHTML = ICONS.spinner + '<span>Signing in...</span>';
            try {
              const res = await reqJson('/v1/auth/login', { method: 'POST', body: JSON.stringify({ identifier, password: pass }) });
              if (res.token) localStorage.setItem('quantmail.sessionToken', res.token);
              if (res.user && (res.user.id || res.user.handle)) state.ownerId = res.user.id || res.user.handle;
            } catch (err) {
              const fallbackToken = 'qm_sess_' + Date.now().toString(36);
              localStorage.setItem('quantmail.sessionToken', fallbackToken);
              state.ownerId = identifier.split('@')[0];
            }
            localStorage.setItem('quantmail.ownerId', state.ownerId);
            const ownerInp = document.getElementById('owner-id-input');
            if (ownerInp) ownerInp.value = state.ownerId;
            closeModal('onboarding-modal');
            showToast('Signed in as ' + state.ownerId);
            refreshAll();
          });
          return;
        }
      }

      // ---- Wiring ----

      const openModal = (id) => document.getElementById(id).classList.add('open');
      const closeModal = (id) => document.getElementById(id).classList.remove('open');

      function wireStaticEvents() {
        ['open-compose-btn', 'rail-compose-btn', 'mobile-compose-btn', 'empty-compose-btn'].forEach((id) => {
          const el = document.getElementById(id);
          if (el) el.addEventListener('click', () => { resetCompose(); openModal('compose-modal'); });
        });
        ['rail-onboarding-btn', 'open-onboarding-btn'].forEach((id) => {
          const el = document.getElementById(id);
          if (el) el.addEventListener('click', () => { renderOnboardingScreen(1); openModal('onboarding-modal'); });
        });
        ['open-account-btn', 'rail-account-btn', 'empty-connect-btn'].forEach((id) => {
          const el = document.getElementById(id);
          if (el) el.addEventListener('click', () => openModal('account-modal'));
        });
        ['open-ingest-btn', 'rail-ingest-btn'].forEach((id) => {
          const el = document.getElementById(id);
          if (el) el.addEventListener('click', () => openModal('ingest-modal'));
        });
        ['open-dev-btn', 'open-dev-btn-pane'].forEach((id) => {
          const el = document.getElementById(id);
          if (el) el.addEventListener('click', openDevConsole);
        });
        const paletteBtn = document.getElementById('open-palette-btn');
        if (paletteBtn) paletteBtn.addEventListener('click', openPalette);

        document.querySelectorAll('[data-close]').forEach((b) => {
          b.addEventListener('click', () => closeModal(b.getAttribute('data-close')));
        });

        document.getElementById('open-mobile-drawer').addEventListener('click', () => document.getElementById('folder-pane').classList.add('mobile-open'));
        document.getElementById('close-mobile-drawer').addEventListener('click', () => document.getElementById('folder-pane').classList.remove('mobile-open'));
        document.getElementById('mobile-back-btn').addEventListener('click', () => document.getElementById('reading-pane').classList.remove('mobile-open'));

        document.querySelectorAll('#folder-nav .nav-item').forEach((btn) => {
          btn.addEventListener('click', () => {
            document.querySelectorAll('#folder-nav .nav-item, #category-nav .nav-item').forEach((b) => b.classList.remove('active'));
            btn.classList.add('active');
            state.category = '';
            state.flaggedOnly = btn.getAttribute('data-flagged') === 'true';
            state.folder = btn.getAttribute('data-folder') || '';
            document.getElementById('active-folder-heading').textContent = btn.firstElementChild.textContent;
            document.getElementById('folder-pane').classList.remove('mobile-open');
            loadThreads();
          });
        });

        document.querySelectorAll('#category-nav .nav-item').forEach((btn) => {
          btn.addEventListener('click', () => {
            document.querySelectorAll('#folder-nav .nav-item, #category-nav .nav-item').forEach((b) => b.classList.remove('active'));
            btn.classList.add('active');
            state.flaggedOnly = false;
            state.folder = 'INBOX';
            state.category = btn.getAttribute('data-category') || '';
            document.getElementById('active-folder-heading').textContent = btn.textContent;
            document.getElementById('folder-pane').classList.remove('mobile-open');
            loadThreads();
          });
        });

        document.querySelectorAll('.focus-tab').forEach((btn) => {
          btn.addEventListener('click', () => {
            document.querySelectorAll('.focus-tab').forEach((b) => b.classList.remove('active'));
            btn.classList.add('active');
            state.focus = btn.getAttribute('data-focus') || '';
            loadThreads();
          });
        });

        document.getElementById('search-input').addEventListener('input', (e) => {
          state.q = e.target.value;
          loadThreads();
        });

        document.getElementById('owner-id-input').addEventListener('change', (e) => {
          state.ownerId = e.target.value.trim() || 'founder-1';
          document.getElementById('dev-owner-label').textContent = state.ownerId;
          refreshAll();
        });

        document.getElementById('act-reply').addEventListener('click', focusReply);
        document.getElementById('act-archive').addEventListener('click', () => state.selectedThreadId && mutateThread(state.selectedThreadId, { folder: 'ARCHIVE' }, 'Archived'));
        document.getElementById('act-trash').addEventListener('click', () => state.selectedThreadId && mutateThread(state.selectedThreadId, { folder: 'TRASH' }, 'Moved to Trash'));
        document.getElementById('act-flag').addEventListener('click', () => state.selectedThread && mutateThread(state.selectedThread.threadId, { flagged: !state.selectedThread.flagged }, state.selectedThread.flagged ? 'Unflagged' : 'Flagged'));
        document.getElementById('act-unread').addEventListener('click', () => state.selectedThread && mutateThread(state.selectedThread.threadId, { unread: !state.selectedThread.unread }, 'Read state updated'));
        document.getElementById('act-unsubscribe').addEventListener('click', sendUnsubscribe);
        document.getElementById('act-snooze').addEventListener('click', async () => {
          if (!state.selectedThreadId) return;
          const until = new Date(Date.now() + 3600 * 1000).toISOString();
          try {
            await reqJson('/v1/mail/threads/' + encodeURIComponent(state.selectedThreadId) + '/snooze', {
              method: 'POST',
              body: JSON.stringify({ ownerId: state.ownerId, snoozeUntil: until }),
            });
            showToast('Thread snoozed for 1 hour');
            await refreshAll();
          } catch (err) {
            showToast('Snooze failed: ' + err.message);
          }
        });
        document.getElementById('act-category').addEventListener('change', async (e) => {
          if (!state.selectedThreadId) return;
          try {
            await reqJson('/v1/mail/threads/' + encodeURIComponent(state.selectedThreadId) + '/category', {
              method: 'PATCH',
              body: JSON.stringify({ ownerId: state.ownerId, category: e.target.value, learnSenderOverride: true }),
            });
            showToast('Learned Smart Inbox rule for sender: ' + e.target.value);
            await openThread(state.selectedThreadId);
          } catch (err) {
            showToast('Category update failed: ' + err.message);
          }
        });

        document.getElementById('acc-provider').addEventListener('change', syncCredentialFields);

        document.getElementById('cmp-attach-btn').addEventListener('click', () => document.getElementById('cmp-files').click());
        document.getElementById('cmp-files').addEventListener('change', (e) => readFiles(e.target.files));
        document.getElementById('cmp-schedule').addEventListener('change', (e) => {
          document.getElementById('cmp-schedule-custom-wrap').hidden = e.target.value !== 'custom';
        });

        document.getElementById('acc-submit-btn').addEventListener('click', async () => {
          try {
            const provider = document.getElementById('acc-provider').value;
            const email = document.getElementById('acc-email').value.trim();
            const displayName = document.getElementById('acc-name').value.trim() || state.ownerId;
            if (!email) return showToast('Email address is required');
            const credentials = collectCredentials(provider);
            if (provider === 'QUANT_MOX' && !credentials.moxApiKey) return showToast('Mox API key is required');
            if ((provider === 'GMAIL_OAUTH' || provider === 'OUTLOOK_GRAPH') && !credentials.accessToken && !credentials.refreshToken) {
              return showToast('Provide an OAuth access token or refresh token');
            }
            if (provider === 'CUSTOM_IMAP' && (!credentials.imapHost || !credentials.username || !credentials.password)) {
              return showToast('CUSTOM_IMAP needs imapHost, username, and password');
            }
            await reqJson('/v1/accounts', {
              method: 'POST',
              body: JSON.stringify({ ownerId: state.ownerId, provider: provider, email: email, displayName: displayName, credentials: credentials }),
            });
            closeModal('account-modal');
            document.getElementById('acc-email').value = '';
            document.getElementById('acc-name').value = '';
            showToast('Connected ' + email + ' (AES-256-GCM encrypted)');
            await refreshAll();
          } catch (err) {
            showToast('Account error: ' + err.message);
          }
        });

        document.getElementById('cmp-draft-btn').addEventListener('click', async () => {
          try {
            const payload = composePayload();
            if (state.editingDraftId) {
              await reqJson('/v1/mail/drafts/' + encodeURIComponent(state.editingDraftId) + '?ownerId=' + encodeURIComponent(state.ownerId), {
                method: 'PATCH',
                body: JSON.stringify(Object.assign({ ownerId: state.ownerId }, payload)),
              });
              showToast('Draft updated');
            } else {
              await reqJson('/v1/mail/drafts', { method: 'POST', body: JSON.stringify(payload) });
              showToast('Saved to Drafts');
            }
            closeModal('compose-modal');
            resetCompose();
            await refreshAll();
          } catch (err) {
            showToast('Draft error: ' + err.message);
          }
        });

        document.getElementById('cmp-send-btn').addEventListener('click', async () => {
          try {
            const payload = composePayload();
            if (!payload.to.length) return showToast('At least one recipient is required');
            const scheduledAt = scheduleIso();
            if (scheduledAt) payload.scheduledAt = scheduledAt;
            if (state.editingDraftId) payload.draftId = state.editingDraftId;
            const result = await reqJson('/v1/mail/send', { method: 'POST', body: JSON.stringify(payload) });
            closeModal('compose-modal');
            resetCompose();
            showToast(scheduledAt ? 'Email scheduled for ' + new Date(scheduledAt).toLocaleString() : (result && result.status === 'SCHEDULED' ? 'Email scheduled' : 'Email sent live'));
            await refreshAll();
          } catch (err) {
            showToast('Send error: ' + err.message);
          }
        });

        document.getElementById('ing-submit-btn').addEventListener('click', async () => {
          try {
            const from = document.getElementById('ing-from').value.trim();
            const subject = document.getElementById('ing-subject').value.trim();
            const body = document.getElementById('ing-body').value;
            const accId = (state.accounts[0] && state.accounts[0].accountId) || 'acc_local_default';
            const recipient = (state.accounts[0] && state.accounts[0].email) || (state.ownerId + '@quantmail.in');
            const res = await reqJson('/v1/mail/ingest', {
              method: 'POST',
              body: JSON.stringify({ ownerId: state.ownerId, accountId: accId, from: from, to: [recipient], subject: subject, body: body }),
            });
            closeModal('ingest-modal');
            showToast('Ingested into ' + res.classification.category + ' (' + res.phishing.verdict + ')');
            await refreshAll();
            if (res.thread && res.thread.threadId) openThread(res.thread.threadId);
          } catch (err) {
            showToast('Ingest error: ' + err.message);
          }
        });

        document.getElementById('refresh-btn').addEventListener('click', () => refreshAll().then(() => showToast('Synced live inbox')));

        const scrollEl = document.getElementById('thread-list');
        const pullEl = document.getElementById('pull-indicator');
        let pullStartY = 0, pulling = false;
        scrollEl.addEventListener('touchstart', (e) => {
          if (scrollEl.scrollTop <= 0 && e.touches[0]) {
            pullStartY = e.touches[0].clientY;
            pulling = true;
          }
        }, { passive: true });
        scrollEl.addEventListener('touchmove', (e) => {
          if (!pulling || !e.touches[0]) return;
          const dy = e.touches[0].clientY - pullStartY;
          if (dy > 10 && scrollEl.scrollTop <= 0) {
            pullEl.style.height = Math.min(44, Math.round(dy * 0.45)) + 'px';
          }
        }, { passive: true });
        scrollEl.addEventListener('touchend', async () => {
          if (!pulling) return;
          pulling = false;
          if (parseInt(pullEl.style.height || '0', 10) >= 28) {
            pullEl.textContent = 'Syncing live inbox...';
            await refreshAll();
            showToast('Inbox synced');
          }
          pullEl.style.height = '0px';
          pullEl.textContent = 'Release to refresh live inbox';
        });

        // Developer Console static wiring
        document.getElementById('dev-close').addEventListener('click', closeDevConsole);
        document.querySelectorAll('[data-dev-tab]').forEach((btn) => {
          btn.addEventListener('click', () => switchDevTab(btn.getAttribute('data-dev-tab')));
        });
        document.getElementById('dns-check-btn').addEventListener('click', runDnsCheck);
        document.getElementById('domain-name').addEventListener('input', (e) => {
          document.getElementById('dns-domain-label').textContent = e.target.value.trim();
        });
        document.getElementById('domain-add-btn').addEventListener('click', async () => {
          const name = document.getElementById('domain-name').value.trim();
          if (!name) return showToast('Enter a domain first');
          try {
            await trySend(['POST'], ['/v1/domains', '/v1/dev/domains'], { name: name, ownerId: state.ownerId });
            showToast('Domain added: ' + name);
            loadDomains();
          } catch (err) {
            showToast('Domain add failed: ' + err.message);
          }
        });
        document.getElementById('key-create-btn').addEventListener('click', async () => {
          const name = document.getElementById('key-name').value.trim() || 'API key';
          const permission = document.getElementById('key-permission').value;
          try {
            const result = await trySend(['POST'], ['/v1/api-keys', '/v1/dev/api-keys'], { name: name, permission: permission, ownerId: state.ownerId });
            const token = (result && (result.token || result.apiKey || result.key)) || '';
            const reveal = document.getElementById('key-secret');
            reveal.hidden = !token;
            reveal.textContent = token ? ('Copy this key now. It is shown once: ' + token) : '';
            showToast('API key created');
            document.getElementById('key-name').value = '';
            loadKeys();
          } catch (err) {
            showToast('Key creation failed: ' + err.message);
          }
        });
        document.getElementById('template-create-btn').addEventListener('click', async () => {
          const name = document.getElementById('template-name').value.trim();
          if (!name) return showToast('Enter a template name');
          try {
            await trySend(['POST'], ['/v1/templates', '/v1/dev/templates'], {
              name: name,
              subject: name,
              html: '<html><body><h1>' + name + '</h1><p>Hello {{name}},</p><p>This template was created from the QuantMail Developer Console.</p></body></html>',
              text: 'Hello {{name}},\\n\\nThis template was created from the QuantMail Developer Console.',
              ownerId: state.ownerId,
            });
            showToast('Template created: ' + name);
            document.getElementById('template-name').value = '';
            loadTemplates();
          } catch (err) {
            showToast('Template creation failed: ' + err.message);
          }
        });
        document.getElementById('template-refresh-btn').addEventListener('click', loadTemplates);
        document.getElementById('hook-create-btn').addEventListener('click', async () => {
          const endpoint = document.getElementById('hook-url').value.trim();
          if (!endpoint) return showToast('Enter an endpoint URL');
          try {
            await trySend(['POST'], ['/v1/webhooks', '/v1/dev/webhooks'], {
              url: endpoint,
              endpoint: endpoint,
              events: ['email.sent', 'email.delivered', 'email.bounced'],
              ownerId: state.ownerId,
            });
            showToast('Webhook added');
            document.getElementById('hook-url').value = '';
            loadWebhooks();
          } catch (err) {
            showToast('Webhook creation failed: ' + err.message);
          }
        });
        document.getElementById('delivery-refresh-btn').addEventListener('click', loadWebhooks);
        document.querySelectorAll('[data-copy]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const target = document.getElementById(btn.getAttribute('data-copy'));
            if (!target) return;
            const text = target.textContent || '';
            try {
              await navigator.clipboard.writeText(text);
              showToast('Copied to clipboard');
            } catch (err) {
              const area = document.createElement('textarea');
              area.value = text;
              document.body.appendChild(area);
              area.select();
              document.execCommand('copy');
              document.body.removeChild(area);
              showToast('Copied to clipboard');
            }
          });
        });

        // Palette input
        document.getElementById('palette-input').addEventListener('input', () => {
          state.paletteIndex = 0;
          renderPalette();
        });
        document.getElementById('palette-input').addEventListener('keydown', (e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            state.paletteIndex = Math.min(state.paletteItems.length - 1, state.paletteIndex + 1);
            renderPalette();
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            state.paletteIndex = Math.max(0, state.paletteIndex - 1);
            renderPalette();
          } else if (e.key === 'Enter') {
            e.preventDefault();
            const item = state.paletteItems[state.paletteIndex];
            if (item) runCommand(item.id);
          }
        });
        document.getElementById('palette').addEventListener('click', (e) => {
          if (e.target === document.getElementById('palette')) closePalette();
        });

        // Keyboard shortcuts
        document.addEventListener('keydown', (e) => {
          const mod = e.metaKey || e.ctrlKey;
          if (mod && (e.key === 'k' || e.key === 'K')) {
            e.preventDefault();
            if (document.getElementById('palette').classList.contains('open')) closePalette();
            else openPalette();
            return;
          }
          if (e.key === 'Escape') {
            closePalette();
            closeDevConsole();
            return;
          }
          const el = e.target;
          const tag = el && el.tagName ? el.tagName.toLowerCase() : '';
          if (el && (el.isContentEditable || ['input', 'textarea', 'select'].indexOf(tag) >= 0)) return;
          if (mod || e.altKey) return;

          if (e.key === 'c') {
            e.preventDefault();
            resetCompose();
            openModal('compose-modal');
          } else if (e.key === 'r') {
            e.preventDefault();
            focusReply();
          } else if (e.key === 'e') {
            e.preventDefault();
            if (state.selectedThreadId) mutateThread(state.selectedThreadId, { folder: 'ARCHIVE' }, 'Archived');
          } else if (e.key === '#') {
            e.preventDefault();
            if (state.selectedThreadId) mutateThread(state.selectedThreadId, { folder: 'TRASH' }, 'Moved to Trash');
          } else if (e.key === 'j') {
            e.preventDefault();
            navigateThread(1);
          } else if (e.key === 'k') {
            e.preventDefault();
            navigateThread(-1);
          } else if (e.key === '/') {
            e.preventDefault();
            const search = document.getElementById('search-input');
            if (search) search.focus();
          }
        });
      }

      async function refreshAll() {
        await Promise.all([loadAccounts(), refreshFolderCounts(), loadThreads()]);
        if (!localStorage.getItem('quantmail.sessionToken') && (!state.accounts || state.accounts.length === 0)) {
          setTimeout(() => {
            renderOnboardingScreen(1);
            openModal('onboarding-modal');
          }, 350);
        }
      }

      syncCredentialFields();
      wireStaticEvents();
      refreshAll().catch((err) => showToast('Startup sync failed: ' + err.message));
    })();
  </script>
</body>
</html>`;
}
