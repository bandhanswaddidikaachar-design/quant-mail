# Quant ID (OIDC provider)

Status: code only. Nothing below has been applied to the VM, DNS or Caddy yet.

## What it does

`src/quant-id/` runs an OpenID Connect provider (oidc-provider 9.16.1) inside the quantmail
process under `/oidc`. Users sign in with their QuantMail email or handle and password. The
first clients are QuantGit (Gitea, `git.quantrinity.in`) and Zing.

| Control | Behaviour |
| --- | --- |
| Issuer | `https://id.quantmail.in/oidc` (`QUANTID_ISSUER`). Must be https outside dev mode |
| Dev mode | Only with `QUANTID_DEV=1`. Every other `NODE_ENV`, including unset, gets production rules |
| PKCE | S256 required for public clients. Confidential clients may be exempt (`pkceExempt`, for Gitea) |
| Client secrets | Read from the env var named by `secretEnv`. Missing or shorter than 32 characters fails startup |
| Redirect URIs | https, http to loopback only, or a custom app scheme |
| Application type | Per client `applicationType: "native" \| "web"`. Omitted means derived: any app-scheme or http loopback redirect makes it `native`, otherwise `web` |
| Access tokens | ES256 JWT with one audience when a `resource` is requested, opaque otherwise. 15 min |
| Introspection | A client can only introspect its own tokens. Others get `{"active": false}` |
| Login throttle | 10 attempts per account and 50 per client IP per 15 minutes. Over the limit: `429` with `Retry-After`. Counted before the password is checked |
| Password change | `POST /v1/auth/password` deletes the account's Quant ID grants, sessions, codes and tokens |
| Behind Caddy | `QUANTID_TRUST_PROXY=true` is required with an https issuer; the client IP is the last `X-Forwarded-For` hop |

Throttle counters are kept in memory and reset when the service restarts.

## Clients (`QUANTID_CLIENTS_PATH`)

A JSON array, one object per client. Secrets are never in this file; a confidential client
names the env var that holds its secret:

```json
[
  {
    "client_id": "quantgit",
    "secretEnv": "QUANTID_GITEA_SECRET",
    "redirect_uris": ["https://git.quantrinity.in/user/oauth2/quantid/callback"],
    "token_endpoint_auth_method": "client_secret_basic",
    "applicationType": "web",
    "pkceExempt": true
  },
  {
    "client_id": "quantzing-app",
    "redirect_uris": ["quantzing://auth/quantid/callback"],
    "token_endpoint_auth_method": "none",
    "applicationType": "native",
    "scope": "openid zing.read",
    "resources": ["https://zing.quantmail.in"]
  }
]
```

- `applicationType` is `web` or `native`. Omit it to derive the value: an app scheme
  (`quantzing://…`) or an http loopback redirect (`http://127.0.0.1:<port>/…`, `localhost`,
  `[::1]`) means `native`; all-https clients are `web`.
- A client explicitly marked `web` whose redirect URIs include an app scheme or http loopback
  is rejected at startup.
- Native redirect rules follow oidc-provider 9.16.1: http only for loopback hosts (and the
  loopback port may differ from the registered one), https must not be a loopback host, and
  the usual web-scheme denials (`javascript:`, `data:`, `file:` and so on) apply.
- Other fields: `grant_types` (default `authorization_code` + `refresh_token`), `resources`
  (RFC 8707 indicators the client may request), `scope` (allowed resource scopes), `client_name`.

## Environment (`/etc/quantmail/env`)

See `deploy/quant-id.env.example` for every variable with comments.

## Storage

Grants, sessions and tokens live in the SQLite file at `QUANTID_DB_PATH` (WAL mode). Run one
quantmail process per SQLite file. Two processes on one file would each keep their own login
throttle and their own cache of the signing key.

## Rotating secrets

- Cookie keys: put the new key first in `QUANTID_COOKIE_KEYS`, keep the old key second, restart,
  and drop the old key after a day.
- A client secret: set the new value in Gitea and in the client's `secretEnv` variable, then
  restart quantmail. Logins fail between the two steps.
- `QUANTID_KEY_SECRET` encrypts the stored signing key. With a different value Quant ID fails to
  start ("QUANTID_KEY_SECRET does not match the key store"), so treat it as fixed.

## Requirements

Node 22 or later (`node:sqlite`). The service needs a DNS record and a Caddy site block for
`id.quantmail.in`; neither exists yet.

## Connect QuantMail (`quanty-mail`)

The only client whose access tokens the QuantMail API accepts. Add it to the clients file with the
sender's own callback as the exact redirect URI:

```json
{
  "client_id": "quanty-mail",
  "client_name": "Quanty",
  "redirect_uris": ["https://quanty.quantrinity.in/a/connect/callback"],
  "token_endpoint_auth_method": "none",
  "applicationType": "web",
  "grant_types": ["authorization_code", "refresh_token"],
  "resources": ["https://mail.quantmail.in"],
  "scope": "openid email offline_access mail.read mail.draft mail.send calendar.read calendar.write contacts.read"
}
```

Access tokens are opaque and last 15 minutes. Refresh tokens rotate: a reused one ends the grant.
The user revokes access under Connected apps in `/account`.
