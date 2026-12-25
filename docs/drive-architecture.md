# Drive architecture: one owner for metadata and blobs (ROADMAP A1)

Status: implemented in `quant-mail/src/drive/` (ROADMAP A1, schema v2). Standalone
`C:\antigravity\quant-os\quant-drive` is retained untouched until the user authorizes retirement.

## Decision

**Ownership: `quant-mail/src/drive/` is the single implementation of Drive metadata and
blobs.** The standalone `C:\antigravity\quant-os\quant-drive` repo is frozen as a
reference and its missing capabilities are ported into `quant-mail/src/drive/` (folders,
immutable versions, ACLs, share links, resumable multipart uploads). Its standalone server,
QuantID auth gate, and separate web UI are retired once parity is reached.

Both implementations were reviewed through their route, store, and service code. The largest
files (`drive-service.mjs`, `object-store.mjs`, `server.mjs`) were reviewed by search and
partial reads, not line by line. Test suites were run for this record: `quant-mail`
`tests/drive-routes.test.ts` (22) and `tests/drive-reaper.test.ts` (13), 35 of 35 passed;
`quant-drive` `node --test` on `drive-core.test.mjs` and `quantid-auth.test.mjs`, 14 of 14 passed on Node 24.7.0.

## Side-by-side inventory

### `quant-mail/src/drive/` (Wave 70/71, R2) — the live product

| Area | State |
|---|---|
| Files | `drive-store.ts` (17.6 KB), `drive-routes.ts` (21 KB), `drive-config.ts`, `sigv4.ts`, `index.ts` |
| Metadata store | Separate `drive.sqlite` next to mail DB (`domainDbPath`), SQLite WAL, `synchronous=FULL`. Tables: `files`, `quota`, `orphans`, `upload_claims` |
| Model | Flat file rows: `id, owner_id, name, size, mime, status ('pending'|'ready'), created_at, parent_id` (parent stored, no folder kind/tree operations yet), per-owner quota, orphan tombstones, upload claims |
| ACLs | None beyond owner scoping (`reqCtx.ownerId` on every route) |
| Share links | None |
| Versions | None; a name/id is one current blob |
| Uploads | Single presigned `PUT` to R2 (5 GiB `MAX_SINGLE_UPLOAD_BYTES`), `POST /v1/drive/uploads` → browser PUT → `POST /v1/drive/uploads/:id/complete` (HEAD verify content-length, claim lease), `DELETE /v1/drive/uploads/:id` releases reservation; abandoned pending rows and orphan objects handled by `runCleanup()` reaper |
| R2/S3 adapter | `sigv4.ts` (zero-dep SigV4 presigner, GET/PUT/HEAD/DELETE, extraQuery, headers) + `drive-config.ts` (`QUANTDRIVE_R2_*`, bucket `quantmail-drive`, key `<ownerId>/<fileId>`) |
| Routes wired | `registerDriveRoutes()` mounted in `src/server.ts` as part of `domainRoutes` under `/v1/drive/*`; auth is quant-mail's own request context |
| UI wired | `apps/web/src/components/files/DriveView.tsx` (625 lines) + `apps/web/src/lib/api-drive.ts` with `api-drive.test.ts`, `api-drive-release.test.ts`, `FilesDrive.test.ts`; upload/complete/release wired to real routes |
| Tests | 35 cases: `drive-routes.test.ts` (22) and `drive-reaper.test.ts` (13), all passing |

### `quant-drive` standalone (`services/drive-core`) — feature-rich, not wired to the product

| Area | State |
|---|---|
| Runtime | Separate Node 24 ESM server on port 4210 (`server.mjs` 20 KB), its own QuantID OIDC JWT/JWKS auth (`quantid-auth.mjs`), `/mcp` tool endpoint (`mcp.mjs`), own static web UI `apps/web/app.mjs` (separate frontend) |
| Metadata store | Separate SQLite (`store.mjs`), WAL, `foreign_keys=ON`, immutability triggers on `file_versions` and `audit_events`. Tables: `drives`, `nodes`, `file_versions`, `node_acl`, `share_links`, `upload_sessions`, `upload_parts`, `audit_events` |
| Model | Tenant-isolated drives (`personal`/`space`/`org`), nested folders + files, trash/purge, immutable append-only `file_versions` with non-destructive restore, `audit_events` |
| ACLs | `acl.mjs`: `viewer < editor < owner`, user/group/org principals, folder-to-child inheritance, expiry, tenant fail-closed 403 |
| Share links | `createShareLink`/`listShareLinks`/`revokeShareLink`/`resolveShareLink`: SHA-256 token hash, role, `allow_download`, optional scrypt password hash, expiry, revoke (`410`), public resolve |
| Versions | `uploadFile` creates immutable version; `listVersions`; `restoreVersion` appends new version referencing old blob |
| Uploads | Resumable sessions `initUpload → uploadPart → completeUpload / abortUpload`, per-part and full-object SHA-256 verification, staging prefix cleanup |
| Object storage | `object-store.mjs` (22 KB): `LocalDiskObjectStore` content-addressed `tenants/<tenant>/blobs/<sha[0:2]>/<sha>` plus `R2S3SigV4ObjectStore` with request signing and S3 multipart (init/putPart/complete/abort, HEAD, DELETE). `db/001_drive_schema.sql` is an isolated Postgres DDL reference with RLS; no Postgres driver is implemented in either repo |
| Wired to product | No. Not referenced by `quant-mail`, `apps/web`, or `apps/mobile`; separate process, separate auth, separate UI, separate bucket env (`QUANT_DRIVE_S3_*`, default bucket `quant-drive`). Local dev sample data only under `quant-drive/data/blobs/tenants/tenant-alpha/...`; no live R2 data identified |

## Why `quant-mail/src/drive/` should own it

1. **It is the only Drive actually in the product.** It is mounted at `/v1/drive/*` in
   `src/server.ts`, used by `apps/web/src/components/files/DriveView.tsx` and
   `apps/web/src/lib/api-drive.ts`, has live R2 config (`QUANTDRIVE_R2_*`), and already
   deploys with the mail server. Choosing `quant-drive` would require porting the live UI,
   re-pointing the web/mobile clients, and running a second service and bucket in
   production.
2. **One auth and tenancy boundary.** `quant-mail` routes already run behind the mail
   server's authenticated request context; `quant-drive` brings a second JWT gate
   (`quantid-auth.mjs`), a second tenant model, and a second web app. Consolidating into
   `quant-mail` avoids two identities and two UIs over one user's files.
3. **Metadata and backups already live next to mail.** `drive.sqlite` is derived from the
   mail data dir (`domainDbPath`), covered by the existing data-dir backup/deploy
   scripts. `quant-drive` would add another database file and service lifecycle to back up
   and restore.
4. **The validators and roadmap already target it.** ROADMAP A1 owns `src/drive/**` in
   `quant-mail` and validates `tests/drive-routes.test.ts` and `tests/drive-reaper.test.ts`;
   the standalone tests are run only as reference.
5. **Its reaper and quota invariants are covered by tests.** Pending expiry, claim leases,
   orphan tombstones, atomic quota reserve/release/reap are covered by 35 tests and
   are the part most likely to corrupt quota if rewritten. `quant-drive` has none of these
   (search found no equivalent quota reservation or orphan retry in `quant-drive`).

The trade-off is that `quant-mail` must port `quant-drive`'s richer model (folders,
versions, ACLs, share links, multipart). That work is bounded and enumerated below; the
reverse (porting reaper, live UI, R2 deployment, and routing into `quant-drive`) would
touch more live surfaces and two repos.

## Port plan: what moves where

Target layout in `quant-mail/src/drive/` (one R2 adapter, one store, one route module):

| Source (`quant-drive/services/drive-core/src/`) | Destination (`quant-mail/src/drive/`) | Action |
|---|---|---|
| `sigv4.ts` equivalent inside `object-store.mjs` | `sigv4.ts`, `drive-config.ts` | Keep the existing `quant-mail` presigner as the single R2 adapter. Extend `drive-config.ts` with `headObject`, `deleteObject`, and S3 multipart signing (`initMultipart`, `putPart`, `completeMultipart`, `abortMultipart`) using the existing `presignSigV4` with `extraQuery`/`headers` where possible, or a small signed-request helper in `sigv4.ts` |
| `LocalDiskObjectStore` (content-addressed local disks) | `drive-blob-store.ts` (dev/test only) | Port behind the same interface as R2 for unit tests; not used in production |
| `R2S3SigV4ObjectStore` | folded into `drive-config.ts` / `sigv4.ts` | Do not add a second R2 adapter; reuse `presignR2` and env `QUANTDRIVE_R2_*` (bucket `quantmail-drive`) |
| `drive-service.mjs` domain logic (folders, rename/move, trash, versions, restore, ACL, share links, multipart sessions) | `drive-store.ts` (SQL) + new `drive-versions.ts`, `drive-acl.ts`, `drive-shares.ts`, `drive-uploads.ts` (or sections inside `drive-store.ts` if preferred) | Port behavior in TypeScript style of `drive-store.ts` (prepared statements, injected `now`, `RouteError`), keeping `quant-mail`'s quota/reaper primitives |
| `acl.mjs` | `drive-acl.ts` | Port role hierarchy, inheritance walk, expiry. Principal source: `user` = authenticated owner id; `tenant`/`org` where the request context carries it; `group` only once a groups claim exists in `quant-mail` (initially store/accept group grants, resolve only when groups are present) |
| `share_links` + `resolveShareLink` | `drive-shares.ts` + public route in `drive-routes.ts` | Port SHA-256 token hash, expiry, revoke, `allow_download`, password hash (scrypt) and public resolve/download. Needs server owner to let `/v1/drive/shares/resolve/:token` (GET/POST) bypass the bearer gate — the only `src/server.ts` change required, which ROADMAP A1 permits via the `/v1/drive` registration |
| `upload_sessions` / `upload_parts` | new tables in `drive.sqlite` + routes under `/v1/drive/uploads/:id/parts/:partNumber` | Port init/part/complete/abort with per-part and full-object SHA-256; keep existing single-PUT path for small files and `POST /v1/drive/uploads` shape for the current UI |
| `mcp.mjs` | not in this slice | Defer; `quant-mail` already has its own MCP server (`src/mcp-server.ts`). Add drive tools there only when needed |
| `quantid-auth.mjs`, `server.mjs`, `apps/web/app.mjs` | not ported | Retire with the standalone service; `quant-mail`'s auth and `DriveView.tsx` remain the single gate and UI |
| `db/001_drive_schema.sql` (Postgres/RLS) | not ported | Reference only; neither repo has a Postgres driver. If Postgres becomes a target, translate the `drive.sqlite` schema once from `quant-mail` |
| `services/drive-core/tests/drive-core.test.mjs` | port cases into `tests/drive-*.test.ts` | Port version restore, ACL inheritance/expiry, share link resolve/revoke/password, multipart part/complete/abort and SHA mismatch cases as Vitest tests |

### Schema additions to `drive.sqlite`

Existing tables stay and remain the source of truth for current files and quota:

- `files`: keep `id, owner_id, name, size, mime, status, created_at, parent_id`. Add
  `kind ('file'|'folder') DEFAULT 'file'`, `updated_at`, `trashed_at`, `purged_at`,
  `current_version_num DEFAULT 0`. Add index on `(owner_id, parent_id, created_at)`.
- New `file_versions(id, file_id, version_num, blob_sha256, object_key, size_bytes, mime,
  scan_status, restored_from_version_id, created_by, created_at, UNIQUE(file_id, version_num))`.
  Append-only; the immutable version row is the record of truth for bytes.
- New `node_acl(id, owner_id, file_id, principal_type, principal_id, role, granted_by,
  expires_at, created_at, updated_at, UNIQUE(file_id, principal_type, principal_id))`.
- New `drive_share_links(id, owner_id, file_id, token_hash UNIQUE, role, allow_download,
  password_hash, expires_at, revoked_at, revoked_by, created_by, created_at)`.
- New `drive_upload_sessions(id, owner_id, parent_id, file_id, file_name, mime,
  expected_size_bytes, expected_sha256, chunk_size_bytes, status, storage_upload_id,
  object_key, expires_at, completed_version_id, created_at, updated_at)` and
  `drive_upload_parts(session_id, part_number, size_bytes, sha256, etag, created_at)`.
- Keep `quota`, `orphans`, `upload_claims` unchanged; extend `runCleanup()` to expire
  stale multipart sessions and delete their staging parts.

Migration runs inside `DriveStore.migrate()` as idempotent additive DDL
(`CREATE TABLE IF NOT EXISTS`, `ALTER TABLE ... ADD COLUMN` guarded by
`PRAGMA table_info`), with a `schema_version` row. Existing rows are not rewritten:
each `ready` file gets a backfilled version 1 with `object_key` equal to the legacy key.

### Blob and metadata compatibility (existing formats)

Two object-key formats must both be readable:

1. **Legacy `quant-mail` (live):** R2 bucket `quantmail-drive`, key `<ownerId>/<fileId>`,
   single PUT. **Do not move, rename, or rewrite these objects.** Existing `files` rows
   stay; backfilled version 1 stores the legacy key and `blob_sha256` if/when a HEAD or
   checksum is available (nullable for legacy rows).
2. **`quant-drive` content-addressed:** `tenants/<tenant>/blobs/<sha[0:2]>/<sha>` on local
   disk or its own bucket (`quant-drive`), with `file_versions` rows. Only local dev sample
   blobs exist in this workspace; no live R2 data was found. New versions uploaded after
   the port may use content-addressed keys in the `quantmail-drive` bucket; the version row
   records `object_key`, so download resolves per version rather than assuming one layout.
   A future compaction can copy legacy objects into content-addressed keys one at a time,
   verifying SHA-256 before deleting the old key; it is not required for A1.

Metadata migration of live `drive.sqlite`: back up `drive.sqlite` and list the
`quantmail-drive` bucket (per ROADMAP A1 risk note) before enabling the new schema.
Because metadata for the live product lives only in `drive.sqlite` (the standalone
service has no live production rows), there is no cross-database row copy: the migration is
purely additive columns/tables plus version-1 backfill. `quant-drive/data/blobs` sample
data stays in the standalone repo and is not imported.

## Risks

- **Blob format drift (high):** mixing legacy `<owner>/<fileId>` and content-addressed
  keys; mitigated by per-version `object_key` and never deleting legacy keys.
- **Auth/identity mapping (medium-high):** `quant-mail` scopes by `ownerId`; ACLs and
  share links in `quant-drive` use tenant/user/group claims. Map `ownerId` to the
  file/drive owner now; add tenant/group principals only when the request context supplies
  them. Public share resolve is the one route that must bypass bearer auth.
- **R2 multipart edge cases (medium):** ETags, part size minimum (5 MiB), and completion
  XML differ from single PUT; test with fake `fetch`, and keep the existing single-PUT
  path for small files.
- **Schema migration on existing `drive.sqlite` (medium):** additive DDL plus backfill;
  backup first, and keep legacy `status`/`size` columns authoritative until version rows
  are populated.
- **Reaper interactions (medium):** new multipart sessions must not be reaped while a part
  is in flight, and orphan tombstones must not delete a key referenced by any version row.
- **Two UIs during transition (low-medium):** `quant-drive/apps/web` should be archived
  when the port lands; `apps/web` DriveView then gains folders, versions, share links and
  ACL UI in follow-up work (B2).

## Acceptance plan for the code ticket

- Tests in `quant-mail/tests/`: port `quant-drive` cases into `drive-versions.test.ts`,
  `drive-acl.test.ts`, `drive-shares.test.ts`, `drive-multipart.test.ts`; keep
  `drive-routes.test.ts` and `drive-reaper.test.ts` green.
- A signed share link resolves without a bearer token and downloads through the single R2
  adapter end to end in a test.
- Existing `DriveView` single-PUT upload/download flow unchanged and covered.
- Validators: root `tsc --noEmit`, `npx.cmd vitest run tests/drive-routes.test.ts tests/drive-reaper.test.ts tests/drive-versions.test.ts tests/drive-acl.test.ts tests/drive-shares.test.ts tests/drive-multipart.test.ts`, and
  `npm test` in `quant-drive` while it still exists as reference.

## Implemented A1 surface (`src/drive/`)

- **Schema v2 (`drive-store.ts`):** additive columns `files.current_version_num` and `files.updated_at` (guarded by `PRAGMA table_info`), plus tables `file_versions` (with immutability update trigger), `drive_acl`, `drive_share_links`, `drive_upload_sessions`, and `drive_meta` (`schema_version = 2`). Idempotent version-1 backfill points ready legacy rows at `<ownerId>/<fileId>` without touching R2.
- **Versions:** `GET /v1/drive/files/:id/versions`, `GET /v1/drive/files/:id/download?version=n`, `POST /v1/drive/files/:id/versions/:n/restore`. Version 2+ writes to `<ownerId>/<fileId>/<sessionId>` so v1 is never overwritten. Restore appends a new version referencing the old `object_key` without double-counting quota. Hard `DELETE /v1/drive/files/:id` purges all distinct version keys and aborts in-flight sessions.
- **ACLs (`drive-acl.ts`):** `viewer < editor < owner`. `GET /v1/drive/shared`, `GET/POST /v1/drive/files/:id/acl`, `DELETE /v1/drive/files/:id/acl/:principalId`. Owner key prefix and quota always come from `file.ownerId`.
- **Share links (`drive-shares.ts`):** `GET/POST /v1/drive/files/:id/shares`, `DELETE /v1/drive/shares/:shareId`, and public `GET/POST /v1/drive/shares/resolve/:token` via `driveRoutes.handlePublic(ctx)` (SHA-256 token hash, required expiry, revocation, `allowDownload`, optional scrypt password, 5-minute presigned R2 GET, uniform 404 for unknown/expired/revoked).
- **Resumable multipart (`drive-multipart.ts`):** `POST /v1/drive/multipart` (new file or new version via `fileId`), `GET /v1/drive/multipart/:id` (queries R2 `ListParts` for resume), `POST /v1/drive/multipart/:id/parts` (presigned `UploadPart` PUTs), `POST /v1/drive/multipart/:id/complete`, `DELETE /v1/drive/multipart/:id`. `runCleanup()` expires stale sessions, aborts orphaned R2 multipart uploads, and skips orphan keys still referenced by any version or active session.
- **Server wiring needed in `src/server.ts` (owned by `@quanty-backend`):** call `driveRoutes.handlePublic(publicCtx)` before the bearer auth gate for `/v1/drive/shares/resolve/:token`.
