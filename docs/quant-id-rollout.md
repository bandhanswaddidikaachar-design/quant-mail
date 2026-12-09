# Quant ID rollout: current auth survey and integration plan

Status: research only. Date 2026-12-08. Sources: the nine named repos in `C:\antigravity\quant-os`
(read at their checked-out HEADs) and the design doc `.brain/research/quant-id-oidc.md`.
Nothing here is deployed or implemented. No secret value is reproduced; where a real secret exists
it is written `<redacted>`.

Method note: every claim below cites `file:line` in the named repo. Statements that could not be
proven from source are marked **unverified**. `quant-mail` is the IdP itself, not a relying party,
so it is not surveyed as an app.

---

## 1. Summary table

| App | Platforms | Current auth | Session / token format | Target integration | Effort | Main blockers |
|---|---|---|---|---|---|---|
| **quantgit-src** (QuantGit, Gitea/Forgejo fork) | Web (Go server), git-over-HTTPS, API | Local password DB + TOTP + WebAuthn passkeys, PATs, app tokens; OAuth2/OIDC **client** support built in | Gitea session cookie; PAT/`Authorization: token`; LFS JWT | (b) Add OpenID Connect auth source (`auto-discover-url`) + RP-initiated logout (already implemented) | S | goth sends no PKCE → confidential client + secret; callback/ROOT_URL; username mapping; must keep `ACCOUNT_LINKING=login` |
| **quant-dev** (QuantDev Engine + QuantStore) | Web/Node server, MCP | None. `owner`/`author` come from request body | No auth token | (a) Web RP for the UI; (c) verify Quant ID JWT for APIs/MCP | M | No user model at all; MCP tool calls unauthenticated |
| **quant-ai** | Web (Cloudflare Worker PWA), Node sidecar, CLI, OpenAI-compatible `/v1` | Worker: own sessions, password login delegated to QuantMail `/v1/auth/login`; `qk_live_` bearer API keys. Sidecar: none (`x-quant-owner-id`) | `__Host-qs` opaque cookie → `sessions.token_hash`; `qk_live_…` bearer | (a) Worker becomes public PKCE RP; (c) `/v1` accepts Quant ID JWT; sidecar verifies upstream identity | M | Worker has its own session table + logout; sidecar trusts a spoofable header; API keys are a parallel credential |
| **quant-pim** | Web (Node), MCP | None. `ownerUserId` is a query/body parameter; UI has editable "Owner User ID" (default `founder-1`) | None | (a) Web RP; map `ownerUserId` ← `sub` | S–M | No user DB; no CalDAV/CardDAV auth endpoint in repo; two product surfaces (Calendar, Contacts) |
| **quant-platform** | Node services (pay, router, backbone, core-sdk) | Shared HS256 JWT primitives exist but are **not wired**; services trust `ownerId` from body/header/query | HS256 `QuantPrincipal` (issuer `https://auth.quantrinity.in`, aud `quant-os`) | (a) RP helper in core-sdk; (b/c) verify ES256 JWTs from Quant ID JWKS with per-audience resource; retire HS256 | L | Shared HMAC secret model; apps accept any `ownerId`; Ory Kratos/Hydra infra to replace; `verifyQuantToken` is HS256-only |
| **quant-social** | Web/Node, MCP | None. Viewer/actor `userId`/`did` from query/body; in-memory ed25519 atproto identities; hard-coded default HMAC keys | In-memory atproto account + signing keys; HMAC bags | (d) Keep atproto identity; (a) RP for the web shell; (c) verify Quant ID JWT at the API | L | Identity signing keys not persisted; no auth at all; hard-coded default HMAC secrets |
| **quant-studio** | Web/Node, MCP, OpenCut client | None. `x-quant-user-id` / `actorId` / `body.ownerId` trusted | None | (a) Web RP; map actor ← `sub` | M | No user DB; OpenCut client sends raw `x-quant-user-id` |
| **quant-wave** | iOS, Android, Web (Expo RN), own PDS | atproto app-password/`PasswordSession` against its own PDS (`.quantwave.in`, scrypt passwords) | atproto `accessJwt`/`refreshJwt` in local storage | (d) Keep atproto identity; (a) "Continue with Quant ID" via system browser + PKCE; link by `sub` | L | Two identity systems; app passwords bypass OIDC; native redirect URIs; PDS account recovery |
| **quant-zing** | iOS, Android, Web (Expo RN), own PDS | atproto app-password/`PasswordSession` against its own PDS (`.quantzing.com/.in`, scrypt passwords); custom session-revoke API | atproto `accessJwt`/`refreshJwt`; session-bound tokens | (d) Keep atproto identity; (a) public PKCE client ("Continue with QuantMail") linking by `sub` | L | Same as quant-wave plus a richer custom session store; design doc already names it as the pilot public client |

---

## 2. Per-app detail

### 2.1 quantgit-src — QuantGit (Gitea/Forgejo fork)

**Platforms.** Web (`git.quantrinity.in` per registry), git over HTTPS, REST API, LFS.

**Current login.** A real Gitea 28.4.0 lineage with local accounts:
- Registration is disabled; admins create users (`quant-dev/quantgit-custom/conf/app.ini.fragment:4-8`).
- Passkeys are on: `ENABLE_PASSKEY_AUTHENTICATION = true` in `[service]`, which is the correct
  section (`quantgit-src/modules/setting/service.go:181`).
- TOTP/2FA and WebAuthn are enforced per user; Basic auth is refused once WebAuthn is enrolled
  (`quantgit-src/services/auth/basic.go:156-193`).
- PATs and scoped app tokens exist; the smoke test creates one in
  `/user/settings/applications` and pushes over HTTPS (`quant-dev/quantgit-custom/smoke/qg_pat_test.py:1-14`).
- Passkey end-to-end is exercised by `quant-dev/quantgit-custom/smoke/qg_passkey_test.js:1-70`
  (password+TOTP → register virtual authenticator → clear cookies → passkey-only sign-in).

**Session/token format.** Gitea's server session cookie; PAT/app token in `Authorization`;
LFS JWT (`JWT_SECRET`/`LFS_JWT_SECRET`, `quantgit-src/modules/setting/oauth2.go:135-139`).

**Trusts QuantMail?** No. SMTP only: password-reset mail is sent through
`mail.quantmail.in:587` (`quant-dev/quantgit-custom/conf/app.ini.fragment:19-29`). No
`QUANTMAIL_AUTH_SECRET` anywhere in the repo.

**Existing OIDC client support (the key enabler).**
- Provider registry includes `openidConnect`; it builds a goth provider with the auto-discovery URL
  (`quantgit-src/services/auth/source/oauth2/providers_openid.go:40-60`).
- Admin CLI exposes `--auto-discover-url` and validates it
  (`quantgit-src/cmd/admin_auth_oauth.go:42,177,199-202,246-247`).
- Callback route is `/user/oauth2/{id}/callback`
  (`quantgit-src/routers/web/web.go:882`, handler `routers/web/auth/oauth.go:78`).
- Settings defaults: `USERNAME = nickname` and `ACCOUNT_LINKING = login`
  (`quantgit-src/modules/setting/oauth2.go:66-74`).

**PKCE gap (confirmed).** goth's `openidConnect` is called without local `authCodeOptions`, so no
`code_challenge` is sent (`quantgit-src/services/auth/source/oauth2/providers_openid.go:46`). The
PKCE code in `routers/web/auth/oauth2_provider.go` is Gitea acting as a provider, not a client.
Therefore the QuantGit client must be a confidential, PKCE-exempt client with a pinned redirect
URI — exactly the carve-out the design doc defines.

**Logout is already better than the design doc assumes.** This fork implements OIDC RP-initiated
logout: `buildOIDCEndSessionURL` builds `end_session_endpoint?client_id=…&post_logout_redirect_uri=…`
from the provider's discovery document
(`quantgit-src/routers/web/auth/oauth.go:542-583`), and `SignOut` redirects there only when the
session came from OIDC (`quantgit-src/routers/web/auth/auth.go:458-525`). So QuantGit will get
logout propagation for free once Quant ID advertises `end_session_endpoint`.

**Target integration.** (b) Add one OIDC auth source with
`--auto-discover-url <issuer>/.well-known/openid-configuration`, scopes `openid email profile`,
`ACCOUNT_LINKING = login` (do not use `auto`, which links by e-mail), and a confidential client
secret supplied via `secretEnv`.

**Effort: S.** **Blockers/risks:** no PKCE (client secret must be stored as Gitea secret; rotate);
exact `ROOT_URL` decides the callback host (`git.quantrinity.in` per registry vs `git.quantmail.in`
assumed in the design doc — see open questions); `nickname`/`preferred_username` mapping must be
unique; existing local passwords/passkeys remain a second login path unless disabled.

---

### 2.2 quant-dev — QuantDev Engine + QuantStore

**Platforms.** Web/Node server (`PORT` default 4230, binds `0.0.0.0`,
`quant-dev/src/server.ts:718-750`), MCP endpoint, in-process git/HF hub and marketplace.

**Current login.** None. `createServer` (`quant-dev/src/server.ts:324`) has no auth gate; there is
no password, token, cookie or header check. Repository operations take `owner` from the request
(`quant-dev/src/git-hf-hub.ts:863-961`), and coding-agent runs take `requestedBy`/`owner` from the
caller (`quant-dev/src/coding-agent-bridge.ts:305-310`).

**Session/token format.** None.

**Trusts QuantMail?** No. Only e-mail defaults like `localPart@quantmail.in`
(`quant-dev/src/git-hf-hub.ts:457`) and commit identity.

**Target integration.** (a) Web RP for the engine UI so the operator identity is real, and (c)
verify a Quant ID JWT on `/mcp` and write APIs, replacing caller-supplied `owner`. QuantGit itself
is handled in 2.1.

**Effort: M.** **Blockers:** no user model, so `sub` must become the repo/owner namespace; MCP
tools are currently unauthenticated and take `owner` as data.

---

### 2.3 quant-ai — Quanty Personal AI

**Platforms.** Cloudflare Worker PWA (the user-facing app), Node sidecar (`PORT` 4240,
`src/server.ts:792`), CLI (`qk_live`/`Bearer`), OpenAI-compatible `/v1`.

**Current login (worker).** The worker keeps its **own** account/session store and delegates only
the password check to QuantMail:
- `login()` posts `{identifier,password}` to `${QUANTMAIL_API}/v1/auth/login`
  (`quant-ai/worker/src/worker.js:176-201`).
- The QuantMail token is explicitly discarded: "intentionally discarded"
  (`worker/src/worker.js:206`).
- A local user row is upserted keyed by `quantmail_user_id`
  (`worker/src/worker.js:209-213`; schema `worker/schema.sql:2-11`).
- A random opaque token is stored as SHA-256 in `sessions` and set as `__Host-qs`
  (`worker/src/worker.js:214-219`; schema `worker/schema.sql:13-20`).
- `getUser` resolves the cookie to a user (`worker/src/worker.js:160-165`); `logout` deletes the
  session row (`worker/src/worker.js:222-227`).
- Login has per-IP and per-identifier rate limiting (`worker/src/worker.js:183-187`).

**Developer API.** `qk_live_` keys are hashed and checked as bearer tokens for `/v1`
(`worker/src/worker.js:1330,1434-1462`; schema `worker/schema.sql:64-76`). UI copy still says
"Sign in with your QuantMail account" (`worker/public/index.html:64-75`).

**Node sidecar.** No auth. `resolveOwnerId` reads `body.ownerId`, `x-quant-owner-id`, or
`?ownerId=` (`quant-ai/src/server.ts:218-238`). The orchestrator forwards that header downstream
(`quant-ai/src/mcp-orchestrator.ts:978-990,1111`). Approval cards are HMAC-signed with a local key
(`mcp-orchestrator.ts:776,918-954`) — integrity of approvals, not caller identity.

**Trusts QuantMail?** Password delegation only; not tokens. No `QUANTMAIL_AUTH_SECRET` usage.

**Target integration.** (a) Make the Worker a public PKCE client: replace the password POST with
authorization-code + PKCE, keep the local session table but key it by Quant ID `sub`, and store
`sub`/`email`/`preferred_username` on first login. (c) For `/v1`, accept a Quant ID JWT
(`aud` = the app's resource) or keep `qk_live_` as a machine credential bound to `sub`. Add
internal auth (shared secret or Quant ID token) for the Node sidecar so `x-quant-owner-id` cannot
be spoofed.

**Effort: M.** **Blockers:** existing sessions/users must migrate without a second account; logout
must clear the Worker session **and** the Quant ID session; `qk_live_` keys are a parallel
credential that must map to a Quant ID `sub`; no client secret should live in the Worker (use a
public client with S256).

---

### 2.4 quant-pim — QuantCalendar + QuantContacts

**Platforms.** Web/Node (`PORT` 4221, binds `0.0.0.0`, `quant-pim/src/server.ts:548-569`), MCP.

**Current login.** None. `createServer` (`quant-pim/src/server.ts:235`) has no auth check. Identity
is `ownerUserId` from the query string on every route
(`src/server.ts:362,398,407,457,476-494`), and the UI exposes an editable "Owner User ID" input
defaulting to `founder-1` (`src/quant-pim-ui.ts:189,307`).

**Session/token format.** None.

**Trusts QuantMail?** No. `quantmail.in` appears only as sample test data
(`quant-pim/tests/quant-pim.test.ts:281,412`).

**CalDAV/CardDAV.** No CalDAV/CardDAV HTTP endpoints with an auth scheme are present in
`src/server.ts`; "CardDAV" appears in the vCard codec and UI labels
(`contacts/src/vcard-codec.ts:145`, `src/quant-pim-ui.ts:186`). Any future DAV surface needs its own
credential story (app-specific passwords), which OIDC cannot supply to a generic DAV client
(**unverified**: no DAV server code found to audit).

**Target integration.** (a) Web RP for the SPA; derive `ownerUserId` from `sub` server-side and
remove the query/body identity. For future DAV, issue per-device app passwords from the Quant ID
account center.

**Effort: S–M.** **Blockers:** no user DB; two products in one server; removing the caller-supplied
owner is a breaking API change for existing MCP callers.

---

### 2.5 quant-platform — core-sdk, QuantPay, QuantRouter, QuantBackbone

**Platforms.** Node services: `quant-pay` (4002), `quant-router` (4003), `quant-backbone`
(4004/4006), plus the `@quant/core-sdk` library. Ory Kratos/Hydra are scaffolded in
`infra/docker-compose.spine.yml:102-141` and `infra/ory/kratos.yml`.

**What exists (but is unused).** `packages/core-sdk/src/auth.ts` is a complete HS256
`QuantPrincipal` signer/verifier:
- default issuer `https://auth.quantrinity.in`, audience `quant-os` (`auth.ts:12-13`);
- `signQuantToken` (`auth.ts:165-220`), `verifyQuantToken` (`auth.ts:227-388`) with strict claim
  checks, and a non-throwing wrapper (`auth.ts:393-409`);
- `createOryHydraJwksBridgeConfig` returns discovery/JWKS/token/introspection/r evocation URLs but
  **nothing calls it** (`auth.ts:415-429`).
- `verifyQuantToken` accepts **only** `HS256` (`auth.ts:252-257`) and has no JWKS/ES256 path.
- Grep for importers finds none outside tests — no service imports `auth.ts`.

**How services actually authenticate today.** They do not:
- QuantPay: no auth gate in `createServer`; every route takes `ownerId` from the body/path
  (`services/quant-pay/src/server.ts:301-402,497-512`).
- QuantRouter: `/v1/chat/completions` takes `x-quant-owner-id`, then `body.user`, then
  `body.ownerId`, else `'default'` (`services/quant-router/src/server.ts:282-299`).
- QuantBackbone: `ownerId` from the query string (`services/quant-backbone/src/server.ts:105-121`).

**Policy engine.** `packages/core-sdk/src/mcp.ts:216-260` correctly fails closed on a missing
principal, enforces tenant isolation and scopes — but it is handed a `QuantPrincipal` object; it
never derives one from a token, and no server calls it.

**Trusts QuantMail?** No. The identity root it was designed around is Ory
(`registry.ts:546-556`, `infra/ory/kratos.yml`), not Quant ID.

**Target integration.** (a) Add an RP helper to core-sdk (see 3.3). (b/c) Replace HS256
verification with ES256 verification against `<issuer>/jwks`, check `iss`, per-service `aud`, `exp`
and required scopes, and derive `sub`/`tenantId` from the token. Make every service reject requests
without a valid principal. Retire the shared HMAC secret and the `auth.quantrinity.in` default.

**Effort: L.** **Blockers:** the shared-secret model (any holder can mint any identity); three
services have no auth; the `quant-os` audience is app-wide rather than per-resource (design doc uses
per-app resource indicators); Ory deployment/config must be decommissioned or repointed; tenant
claim is not in Quant ID's token set (see open questions).

---

### 2.6 quant-social — ATProto graph / QuanTube / QuantMax / QuantAds

**Platforms.** Web/Node server, MCP.

**Current login.** None on the HTTP surface: `createServer` (`quant-social/src/server.ts:341-344`)
has no auth check; viewer identity is `?viewer`/`?viewerDid`/`?userId` on feed routes
(`src/server.ts:557-560,594-598`). Writes take the actor from the body
(`src/server.ts:510-516`).

**Identity.** Accounts are created in-process by `createAccount`, which generates an ed25519 keypair
and stores it only in `Map`s (`src/atproto-social.ts:476-527`, particularly `498` and
`525-526`). Restarting the process loses the signing keys, so the "DID identity" is not durable
(**risk**).

**Token format.** In-memory atproto account objects plus HMAC envelopes for monetization:
QuantAds settlement (`src/quantads-exchange.ts:285,672`), QuantMax mini-app
(`src/quantmax-gaming.ts:296,581`), QuanTube tips (`src/quantube.ts:219,572`) — each has a
hard-coded default HMAC secret in source (`<redacted>`), which is a shared-secret risk.

**Trusts QuantMail?** No.

**Target integration.** (d) Keep atproto identity as the social identity. (a) Put the web shell
behind a Quant ID RP and (c) verify a Quant ID JWT at the API so `viewer`/`actor` come from the
token. Optionally bind `did` ↔ `sub` in a persisted table for account recovery/SSO. Do not replace
atproto DIDs with Quant ID.

**Effort: L.** **Blockers:** no auth at all; signing keys not persisted; hard-coded default HMAC
secrets; no durable `sub`↔`did` mapping; multiple sub-products share one server.

---

### 2.7 quant-studio — QuantCooks / OpenCut

**Platforms.** Web/Node (`PORT` from `DEFAULT_QUANT_STUDIO_PORT`, binds `0.0.0.0`,
`quant-studio/src/server.ts:724-746`), MCP, embedded OpenCut client.

**Current login.** None. `resolveActorId` reads `x-quant-user-id`, then `?actorId=`, then
`body.ownerId` (`src/server.ts:160-172`), and is used on timeline/pipeline routes
(`src/server.ts:402,475,533`). The OpenCut client sends `x-quant-user-id` and `ownerId` itself
(`opencut/src/platform/client.ts:31,65`).

**Intended design.** `OPENCUT_INTEGRATION_PLAN.md:61-62` states users "authenticate via QuantOS
Central Identity (`auth.quantrinity.in` / Ory Kratos+Hydra OIDC), and the client receives an opaque
access token containing `quant_user_id` and verified `@quantmail.in`" — i.e. the intended model is
already OIDC, just not built.

**Trusts QuantMail?** Only as intended claim content; nothing verified.

**Target integration.** (a) Web RP; derive `ownerId` from `sub` and ignore client-supplied
`x-quant-user-id`. (c) Require a Quant ID JWT on `/mcp` and pipeline writes.

**Effort: M.** **Blockers:** no user DB; the OpenCut client must stop asserting its own actor id;
default actor `studio-anonymous`/`studio-creator` fallbacks must become errors.

---

### 2.8 quant-wave — QuantWave (Bluesky social-app fork)

**Platforms.** iOS, Android, Web (Expo/React Native), own ATProto PDS (`scripts/quantwave-pds.mjs`).

**Current login.** atproto password/app-password session against the bundled PDS. The app uses
`@atproto/lex-password-session` (`package.json:123`; tests instantiate `PasswordSession`,
`src/state/session/__tests__/clients-test.ts:2,60-63`), storing `accessJwt`/`refreshJwt` in
persisted state (`src/state/session/expiry-rescue.ts` via `refreshJwt`/`accessJwt`).

The PDS is local: handle domain `.quantwave.in` (`scripts/quantwave-pds.mjs:28`), scrypt password
hashing (`:283-289`), `com.atproto.server.createSession` (`:1453-1479`).

**Native plumbing already present.** `expo-linking ~58.0.16` and `expo-web-browser ~58.0.7`
(`package.json:219,238`), scheme `quantwave` and bundle `xyz.blueskyweb.app`
(`app.config.js`). This is exactly what an OIDC mobile flow needs (ASWebAuthenticationSession /
Custom Tabs), but no OIDC client is wired.

**Trusts QuantMail?** No. `QUANTWAVE_FORK_NOTICE.md` describes a standalone fork; "QuantID" appears
only as a Pro marketing bullet (`src/screens/QuantWave/QuantWaveProScreen.tsx:66,85`).

**Target integration.** (d) Keep atproto identity and the PDS. (a) Add "Continue with Quant ID" as
a public PKCE client opened in the system browser, with `sub` stored as the linking key (never
e-mail). Use Quant ID for account recovery/SSO only; do not replace atproto DIDs or app passwords.

**Effort: L.** **Blockers:** two identity systems; app passwords bypass OIDC; native redirect URI
registration and app-link verification; PDS-local passwords mean a user can still sign in without
Quant ID; success/failure return path through the Expo deep link.

---

### 2.9 quant-zing — QuantZing (Bluesky social-app fork, richer fork)

**Platforms.** iOS, Android, Web (Expo/React Native), own PDS and a custom account/session API.

**Current login.** Same `@atproto/lex-password-session` model (`package.json:121`), plus a custom
session manager against the local PDS:
- PDS handle domains `.quantzing.com` / `.quantzing.in`, scrypt passwords, atproto JWT issuance
  (`scripts/quantzing-pds.mjs:47-48,1051-1082,824-831`).
- `/api/quantzing/account/sessions`, `/revoke`, `/revoke-others`
  (`scripts/quantzing-pds.mjs:5609-5720`; store `scripts/quantzing-store.mjs:1060,2473`).
- Client calls send the atproto `accessJwt` (`src/state/queries/account-sessions.ts:20-60`;
  `src/lib/quantos/client.ts:2364-2393`), including a `SessionUpgradeRequired` refresh path.

**Native plumbing.** `expo-linking ~58.0.16`, `expo-web-browser ~58.0.7`
(`package.json:217,236`), scheme `quantzing`, bundle `com.quantzing.app`, domains
`quantzing.com/.in/.quantrinity.in`, App Links + webcredentials (`app.config.js`).

**Trusts QuantMail?** No. The architecture doc lists `createSession`/`refreshSession`/password reset
as the account system (`QUANTZING_ARCHITECTURE.md:43`).

**Target integration.** (d) Keep atproto identity; (a) implement the design doc's
"Continue with QuantMail" public PKCE client that links by `sub`, never e-mail
(design doc §9). Reuse the existing `expo-web-browser` dependency and the `quantzing://` /
`https://quantzing.com` redirect URIs. This is the best social-app pilot because it already has a
session-management surface to hang SSO on.

**Effort: L.** **Blockers:** the PDS is a full second identity provider; atproto `accessJwt`s and
Quant ID JWTs must not be confused (different issuer/alg/aud); app passwords and the local password
reset path remain alternative logins; native + web redirect URI registration.

---

## 3. Rollout

### 3.1 Order and why

1. **Quant ID prerequisites** (3.5) — nothing can integrate until the IdP has passkeys, login rate
   limiting, a logout page, an `end_session_endpoint`, and a client registry.
2. **Shared RP helper in `@quant/core-sdk`** (3.3) — built once, used by every Node/web app. Land it
   before any app integration so there is one correct verifier instead of nine.
3. **QuantGit (`quantgit-src`)** — lowest risk, highest immediate payoff. OIDC client support is
   already present, RP-initiated logout is already implemented, PKCE exemption is already designed,
   and it gives the team SSO for the repo host they work in daily. First real exercise of the
   confidential-client path.
4. **quant-ai** — already delegates the password check to QuantMail, so the mental model and user
   copy are in place; converting the Worker to PKCE is a contained change and exercises the public
   client + opaque-session-migration path.
5. **quant-platform services (QuantPay/QuantRouter/QuantBackbone)** — security-critical because they
   move money/routing with no auth today, but they are the largest change (retire HS256, add per-
   audience verification, derive tenant). Do it after the helper is proven.
6. **quant-pim and quant-studio** — greenfield relying parties (no user DB, no migration). Cheap to
   add once the helper exists; both are currently fully open, so the security gain is large.
7. **quant-social** — needs the atproto↔`sub` linking decision and persistent signing keys before it
   is worth wiring.
8. **quant-wave and quant-zing** — last. Two identity systems, mobile redirects, PDS-local
   passwords, and app-store review; the design doc itself frames QuantZing as the pilot public
   client, so treat it as a deliberate, separately staffed workstream.

### 3.2 Client registration list

`client_id` is a proposal; the IdP registry (`QUANTID_CLIENTS_PATH`) is the source of truth.
"Public" = `token_endpoint_auth_method: none` + S256 PKCE required. "Confidential" =
`client_secret_basic`, pinned redirect URI, `pkceExempt` only where stated.

| client_id | Type | Redirect URIs | Scopes | Notes |
|---|---|---|---|---|
| `quantgit` | Confidential, `pkceExempt` | `https://git.quantrinity.in/user/oauth2/quantid/callback` | `openid email profile` | goth sends no PKCE; secret via `secretEnv`; `ACCOUNT_LINKING=login`; `USERNAME=nickname` |
| `quanty-ai` | Public, S256 | `https://ai.quantrinity.in/auth/callback` | `openid email profile` | Cloudflare Worker; no client secret; keep `qk_live_` as bound machine credential |
| `quant-pim` | Public, S256 | `https://contacts.quantrinity.in/auth/callback`, `https://calendar.quantrinity.in/auth/callback` | `openid email profile` | one client, two hosts, or two clients |
| `quant-studio` | Public, S256 | `https://cooks.quantrinity.in/auth/callback` | `openid email profile` | OpenCut client must stop sending `x-quant-user-id` |
| `quant-social` | Public, S256 | `https://social.quantrinity.in/auth/callback` (**unverified** host) | `openid email profile` | link `did`↔`sub`; keep atproto identity |
| `quant-wave-web` | Public, S256 | `https://wave.quantrinity.in/auth/callback` | `openid email profile` | web build |
| `quant-wave-app` | Public, S256 | `quantwave://auth/callback` (or universal link) | `openid email profile` | ASWebAuthenticationSession / Custom Tabs; app-link verification |
| `quantzing-web` | Public, S256 | `https://quantzing.com/auth/callback`, `https://quantzing.quantrinity.in/auth/callback` | `openid email profile` | design doc names the QuantZing client |
| `quantzing-app` | Public, S256 | `quantzing://auth/callback` (or universal link) | `openid email profile` | link by `sub`, never e-mail |
| `quant-pay` / `quant-router` / `quant-backbone` | Confidential (resource server / introspection) | none (no browser flow) | per-service resource scopes | verify JWT `aud`; call introspection where instant revocation matters |
| `quant-dev-engine` | Public, S256 | `https://dev.quantrinity.in/auth/callback` (**unverified** host) | `openid email profile` | engine UI only; QuantGit is `quantgit` |

Resource indicators: the design doc currently lists only `zing.post/zing.read`,
`mail.send/mail.read`, `git.repo`. New audiences are required for `pay.quantrinity.in`,
`router.quantrinity.in`, `api.quantrinity.in`, `cooks.quantrinity.in`, `contacts.quantrinity.in`,
and the social hosts. Until `getResourceServerInfo` knows them, minting a token for those resources
throws `InvalidTarget` (design doc §5).

### 3.3 Shared piece: a tiny RP helper in `@quant/core-sdk`

Today `auth.ts` is an HS256 signer/verifier and the Hydra bridge config is dead code
(`packages/core-sdk/src/auth.ts:252-257,415-429`; no importers). Add, without changing the existing
exports until callers migrate:

- `createQuantIdClient({ issuer, clientId, clientSecret?, redirectUri, scopes, resources })` that
  fetches `<issuer>/.well-known/openid-configuration`, caches JWKS, and exposes
  `authorizeUrl()` (state + nonce + S256 `code_challenge`), `exchangeCode()`, `refresh()`, and
  `endSessionUrl({ idTokenHint, postLogoutRedirectUri })`.
- `verifyQuantIdToken(token, { issuer, audience, jwks })` using ES256 (not HS256), checking `iss`,
  `aud` (per-service resource), `exp`, `nonce`, and `sub`. This is the ES256 counterpart the current
  `verifyQuantToken` deliberately rejects.
- A Node `http` middleware and a Fetch/Worker middleware that extract `Authorization: Bearer` and
  populate a `QuantPrincipal`-shaped object (`sub`, `scopes`, `email`), mapping Quant ID claims into
  the existing `QuantPrincipal` so `mcp.ts` policy enforcement starts working unchanged.
- Introspection helper for services that need instant revocation (`mail.send`, post/pay actions).

Also fix the claim mismatch: Quant ID issues `sub/email/email_verified/preferred_username/name`,
while `QuantPrincipal` requires `tenantId` and `scopes`. The helper must derive `tenantId` (or make
it optional) and map Quant ID `scope` → `scopes`.

### 3.4 Logout

- **QuantGit:** already builds RP-initiated logout and redirects to the provider's
  `end_session_endpoint` only for OIDC sessions
  (`quantgit-src/routers/web/auth/oauth.go:542-583`,
  `routers/web/auth/auth.go:458-525`). It will work as soon as Quant ID advertises that endpoint.
- **Other apps:** each RP must (a) clear its own session and (b) navigate to Quant ID's
  `end_session_endpoint` with `id_token_hint` (or `client_id`) and a registered
  `post_logout_redirect_uri`. quant-ai's Worker `logout` currently deletes only its own session row
  (`quant-ai/worker/src/worker.js:222-227`), so it must add the redirect.
- **Back-channel logout:** not implemented in the Quant ID slice (design doc §7 says there is no
  logout UI and `end_session` uses the library default page; back-channel is not in scope). Without
  it, killing a session in the account center does not evict already-issued app sessions until
  their own TTL. Apps that must react instantly should use introspection.
- **Session TTLs:** Quant ID session 14 d and refresh 30 d (design doc §5) exceed quant-ai's 30 d
  cookie and Gitea's 30 d remember-me (`app.ini.fragment` `LOGIN_REMEMBER_DAYS = 30`). Decide the
  maximum and align app cookies to it.

### 3.5 What Quant ID must ship first

Ordered, from the design doc's own gap list:

1. **Passkeys** — `@simplewebauthn/server` v14.1.0 plus the `quantid_passkeys` table and a passkey
   option on the login page (design doc §9).
2. **Account center** — `/oidc/account`: connected apps from Grants with revoke, passkeys, active
   sessions (design doc §9). This is where "manage one account" is actually delivered.
3. **Login rate limiting / lockout** — currently absent; the doc's proposed per-identifier and
   per-IP token bucket in SQLite before `verifyPassword` (design doc §7). quant-ai already does its
   own (`worker/src/worker.js:183-187`), which masks the gap for one app only.
4. **Logout UI and a real `end_session` page** — today it is the library default page (design doc
   §7).
5. **Client registry with per-client PKCE policy** — public clients S256-required, Gitea
   `pkceExempt` confidential (design doc §4), secrets via `secretEnv` (design doc §3).
6. **Resource indicators for every new audience** — pay/router/api/studio/pim/social, not just
   zing/mail/git (design doc §5).
7. **Introspection for instant revocation** — already enabled; expose it as a supported app path.
8. **Minimum password length** is 6 (design doc §7); raise it or make passkeys the default before
   calling this the central login.
9. **Back-channel logout** — needed before mobile apps can be trusted to reflect a revocation
   promptly (design only today).

### 3.6 Cross-cutting risks

- **Shared HS256 secret.** `core-sdk/auth.ts:150` mints and verifies with one shared secret under
  `iss=auth.quantrinity.in`, `aud=quant-os`. Anyone with the secret can mint any identity for every
  app. Quant ID's ES256 + per-app audience model must replace it, not sit beside it.
- **Unauthenticated identity headers.** quant-ai sidecar, quant-pim, quant-social, quant-studio,
  QuantPay, QuantRouter and QuantBackbone all accept caller-supplied `ownerId`/`userId`/`viewer`.
  Switching to Quant ID without deleting these fallbacks leaves a bypass.
- **Parallel credentials.** quant-ai `qk_live_` keys and Gitea PATs/app tokens are machine
  credentials with no Quant ID `sub`; bind them explicitly or they become an unaudited second door.
- **Two mobile identity systems.** quant-wave/quant-zing PDS passwords and app passwords survive
  independently of Quant ID; "SSO" is only true if those paths are disabled or clearly secondary.
- **Redirect URI hygiene.** Custom schemes (`quantwave://`, `quantzing://`) can be claimed by a
  malicious app. Prefer universal links / App Links with a verified association file, and register
  exact URIs (no wildcards).
- **Hostname drift.** The design doc assumes `mail.quantmail.in/oidc` and audiences
  `zing.quantmail.in` / `git.quantmail.in`; the registry and smoke tests use
  `*.quantrinity.in` (`git.quantrinity.in`, `wave.quantrinity.in`). Pick one before registering
  clients.
- **Logout propagation.** No back-channel logout means "sign out everywhere" is not real yet.

---

## 4. Open questions for the owner

1. **Issuer and hostnames:** is the issuer `https://mail.quantmail.in/oidc` (design doc) and are app
   audiences `*.quantmail.in` or `*.quantrinity.in` (registry)? This decides every redirect URI and
   audience.
2. **Tenant claim:** Quant ID's claims are `sub/email/email_verified/preferred_username/name`
   (design doc §5), but `QuantPrincipal` requires `tenantId` (`core-sdk/auth.ts:40-67`). Is tenant
   single-valued (derive from `sub`) or does Quant ID need to add a `tenant` claim?
3. **Quant-ai's `/v1` developer API:** keep `qk_live_` as a first-class machine credential bound to
   `sub`, or require OIDC client-credentials (not in the current slice)?
4. **CalDAV/CardDAV for quant-pim:** is a DAV surface planned? If so it needs app-specific
   passwords from the account center, because DAV clients cannot do OIDC.
5. **quant-social production domain:** which host is the RP (none is in `registry.ts`), and should
   `did`↔`sub` be persisted? Should the in-memory ed25519 keys be moved to durable storage first?
6. **Mobile linking:** universal links/App Links only, or allow custom schemes for
   quant-wave/quant-zing? Who registers the association files?
7. **Scope of SSO in the social apps:** is Quant ID identity-recovery/SSO only (design doc §9), or
   should post/pay actions carry Quant ID resource tokens (`zing.post`, `mail.send`)?
8. **Ory disposition:** `infra/ory/kratos.yml` and `docker-compose.spine.yml` still define
   `auth.quantrinity.in`. Is Ory removed, or kept as an internal bridge? The design doc makes
   QuantMail the identity root (ADR-024).
9. **Client secrets:** who owns rotation for the confidential QuantGit client, and where is the
   secret stored (`.secrets\quant-id\` per design doc §3)?
10. **Logout target:** confirm `post_logout_redirect_uri` allowlist per app, and whether
    back-channel logout is required before mobile rollout.

---

## Appendix: verified vs unverified

Verified from source (cited above): every current-login and session statement; the absence of auth
gates in quant-pim, quant-social, quant-studio, quant-dev, and the three platform services; the
absence of `QUANTMAIL_AUTH_SECRET` and of any QuantMail token verification in all nine repos; the
unused state of `core-sdk/auth.ts`; Gitea's OIDC client support, no-PKCE behaviour, and
RP-initiated logout; quant-ai's password delegation and token discard; the Expo OIDC-capable
dependencies in quant-wave/quant-zing; the in-memory atproto keys in quant-social.

Unverified: production hostnames for quant-social and the quant-dev engine; any DAV server in
quant-pim (none found); whether Quant ID's discovery document already advertises
`end_session_endpoint` in the deployed slice; exact Gitea `ROOT_URL`; mobile app-link association
files; Cloudflare Worker secret handling for a confidential client (public client is recommended
regardless).
