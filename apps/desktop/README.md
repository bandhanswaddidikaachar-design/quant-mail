# QuantMail Desktop (Tauri v2)

Minimal, production-clean Tauri v2 desktop shell for QuantMail. The Rust host opens
`https://quantmail.in/` in a native webview, keeps QuantMail origins in-app, pushes
everything else to the system browser, and adds native tray, notification, and
deep-link (`mailto:`, `quantmail:`) hooks.

## Layout

```
apps/desktop/
├── package.json                 # @quant-os/quant-mail-desktop (private)
├── tsconfig.json
├── splash/index.html            # offline/reconnecting splash source (tracked)
├── dist/index.html              # generated splash (frontendDist; dist/ is gitignored)
├── scripts/
│   ├── ensure-dist.mjs          # copies splash/index.html -> dist/index.html
│   └── gen-icons.mjs            # fallback icon copy script
├── src/
│   ├── main.ts                  # typed setUnreadBadge / notifyNewMail helpers
│   └── types.d.ts               # window.__TAURI_INTERNALS__ typings
└── src-tauri/
    ├── Cargo.toml
    ├── build.rs
    ├── tauri.conf.json
    ├── capabilities/default.json
    ├── icons/                   # real icons derived from apps/web/public/icon-512.png
    └── src/{main.rs,lib.rs}
```

## Local prerequisites

- Node.js 22+ (CI uses Node 24) and `pnpm@10.28.1`
- Rust stable (`rustup default stable`)
- Linux only: `libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf build-essential curl wget file libssl-dev libayatana-appindicator3-dev`
- macOS: Xcode Command Line Tools; Windows: WebView2 runtime + MSVC build tools

> This repository's laptop host has 7.65 GB RAM. Do not run `cargo build` / `tauri build`
> locally; push and trigger the CI workflow (or use a larger machine/OCI runner).

## Commands

Run from `apps/desktop`:

```sh
pnpm install --no-frozen-lockfile
node scripts/ensure-dist.mjs            # creates dist/index.html (also hooked as beforeBuildCommand)
pnpm icons                              # optional fallback icons from apps/web/public/icon-512.png
pnpm exec tauri icon ../web/public/icon-512.png   # full resized PNG/ICO/ICNS set
pnpm typecheck                          # tsc --noEmit
pnpm tauri dev                          # dev run
pnpm tauri build                        # release bundles (heavy; prefer CI)
```

`dist/` is gitignored by the repo root `.gitignore`; `scripts/ensure-dist.mjs` (and the
`build.beforeBuildCommand` hook) guarantees `dist/index.html` exists before bundling.

## CI workflow

`.github/workflows/build-quantmail-desktop.yml` is manual (`workflow_dispatch`) and also
runs on `desktop-v*` tags. It builds a matrix of `windows-latest`, `macos-latest`, and
`ubuntu-22.04` with `fail-fast: false`, regenerates icons via `tauri icon`, typechecks the
TypeScript helpers, runs `tauri build`, and uploads
`apps/desktop/src-tauri/target/release/bundle/**/*` as per-OS artifacts. No secrets are
required.

## Navigation allowlist

`src-tauri/src/lib.rs` constructs the `main` window from `tauri.conf.json`
(`create: false`) with `WebviewWindowBuilder::from_config(...).on_navigation(...)`:

- Allowed in-webview hosts: `quantmail.in`, `www.quantmail.in`, `id.quantmail.in`,
  `api.quantmail.in`, `*.quantmail.in`, `*.quantrinity.in`, plus `tauri.localhost`
  (bundled splash) and `localhost`/`127.0.0.1` in debug builds.
- `tauri://` internal navigation is allowed.
- `mailto:` links are opened through `tauri-plugin-opener` in the OS default mail client
  and the in-webview navigation is denied.
- Any other `http(s)` URL opens in the system default browser via `tauri-plugin-opener`
  and is denied in the webview. All other schemes are denied.

## Deep links

`plugins.deep-link.desktop.schemes` registers `mailto` and `quantmail`. While running,
`deep-link://new-url` events are forwarded to the webview as `quantmail://deep-link`
(payload: array of URL strings) and focus the main window. On Linux (AppImage/dev) and
Windows debug builds, `register_all()` registers the schemes at runtime; release
installers register them at install time (NSIS on Windows, bundle metadata on
macOS/Linux).

## Tray, unread badge, and notifications

- Tray id `quantmail-tray` with menu items **Open QuantMail** and **Quit**; left-click
  focuses/restores the main window. Built in Rust with `TrayIconBuilder`.
- `set_unread_badge({ count })` updates tray tooltip/title to `QuantMail — N unread` and
  emits the `quantmail://unread` event with `count`.
- `notify_new_mail({ title, body })` sends a native OS notification through
  `tauri-plugin-notification`.

The remote web client can call these commands when running inside the desktop shell:

```ts
const tauri = (window as any).__TAURI_INTERNALS__;
if (tauri?.invoke) {
  await tauri.invoke("set_unread_badge", { count: 4 });
  await tauri.invoke("notify_new_mail", { title: "New mail", body: "Ada Lovelace — Re: Q3" });
}
```

`src/main.ts` exposes the same helpers as `window.QuantMailDesktop` (used if the bundled
frontend is loaded) and falls back to updating `document.title` in a normal browser:

```ts
import { setUnreadBadge, notifyNewMail } from "./src/main";
await setUnreadBadge(4);
await notifyNewMail("New mail", "Ada Lovelace — Re: Q3");
```

Capabilities (`src-tauri/capabilities/default.json`) grant `core:default`,
`opener:default`, `notification:default`, and `deep-link:default` to the `main` window.
Because the webview loads the remote QuantMail origins, the capability also declares
`remote.urls` for `https://quantmail.in`, `https://*.quantmail.in`, and
`https://*.quantrinity.in` so the hosted web client is allowed to invoke the two
commands/events above; bundled local assets (the splash fallback) keep `local: true`.
No other origins receive IPC access, and navigation to them is blocked by `lib.rs`.
