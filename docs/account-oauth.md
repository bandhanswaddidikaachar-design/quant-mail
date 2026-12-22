# Linked Gmail and Outlook inboxes

Configure the backend, not the web or mobile bundle. Set `QUANTMAIL_PUBLIC_ORIGIN` to the public HTTPS origin (for example, `https://quantmail.in`). In production this is required; neither Host nor forwarded headers select a callback. Terminate HTTPS at a trusted proxy, forward the callback paths unchanged, and exclude OAuth query strings from access logs.

| Provider | Server settings | Registered web redirect URI | Delegated scopes |
| --- | --- | --- | --- |
| Google | `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` | https://quantmail.in/v1/accounts/oauth/google/callback | `openid email profile https://mail.google.com/` (offline access) |
| Microsoft | `MICROSOFT_OAUTH_CLIENT_ID`, `MICROSOFT_OAUTH_CLIENT_SECRET`, optional `MICROSOFT_OAUTH_TENANT_ID` (defaults to `common`) | https://quantmail.in/v1/accounts/oauth/microsoft/callback | `openid email profile offline_access User.Read Mail.ReadWrite Mail.Send` |

Enable Gmail API or Microsoft Graph delegated permissions in the corresponding application. Use the exact callback on your configured origin, including for mobile. Missing client settings disable that provider (503 `OAUTH_NOT_CONFIGURED`). Keep client secrets and keys in the server secret store.

For restart continuity configure persistent SQLite (`QUANTMAIL_DB_PATH`) and a dedicated, stable `QUANT_MAIL_VAULT_KEY` (32 random bytes, hex or base64). OAuth credentials and private checkpoints use the existing owner/account-bound AES-256-GCM vault. Without the key credentials last only for this process. A missing or different key, damaged envelope or legacy fingerprint requires reconnecting the same address (`NEEDS_REAUTH`, HTTP 409). Disconnect removes the durable OAuth material, not previously imported mail. IMAP passwords are not made durable.

An authenticated start creates ten-minute, single-use state. Route the callback to the same server process. After consent the callback waits for one inbox pass (up to 50 messages), then returns to `/` or the fixed `quantmail://accounts/oauth` deep link. A failed first import returns an error, not a success redirect. Inspect account status and retry with sync/resume; `hasMore` means another bounded pass is needed. No periodic sweep runs. Imports do not send mail, run forwarding or auto-reply rules, process invitations, send notifications, or delete local messages.
