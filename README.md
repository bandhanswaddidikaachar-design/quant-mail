# quant-mail

> **Wave:** W1 · **Domains:** quantmail.in

Independent Sovereign Email (Mox Mail Server + Mail-0/Zero Unified AI Inbox + Gmail/Outlook/IMAP Sync)

## Verified Permissive Open-Source Stack

| Upstream Repository | License | Integration Pattern |
| :--- | :---: | :---: |
| `mjl-/mox` | `MIT` | `soft-fork` |
| `Mail-0/Zero` | `MIT` | `hard-ui-fork` |

## Architectural Laws
- **Isolated Database(s):** `quant_mail`
- **Event Spine Prefix:** `quant.mail.*`
- **Quanty MCP Endpoint:** `/mcp`
- **License Policy:** Strictly permissive (`MIT`, `Apache-2.0`, `BSD-2/3`, isolated `MPL-2.0`). Zero AGPL/GPL.

## Mox webhook authentication

`POST /v1/webhooks/mox` and `POST /v1/webhooks/mox/outgoing` accept either of two credentials. Both values are trimmed when read, so a trailing newline is ignored and a whitespace-only value counts as unset.

| Variable | Used for | Unset / empty |
| :--- | :--- | :--- |
| `MOX_WEBHOOK_SECRET` | HMAC-SHA256 key for `x-mox-signature` + `x-mox-timestamp` (signed over `<timestamp>.<raw body>`, 300 s skew, replay-checked). Also the only key that signs `POST /v1/mail/ingest`. | Signed requests fail with `WEBHOOK_SECRET_NOT_CONFIGURED`. |
| `MOX_WEBHOOK_BEARER_TOKEN` | Static token Mox sends as `Authorization: Bearer <token>` (Mox does not sign webhooks). Never used as an HMAC key. | Bearer path disabled (`INVALID_WEBHOOK_SIGNATURE`, reason `NO_GATEWAY_AUTH_CONFIGURED`). |

Use different random values for the two variables. If neither is set, every webhook request fails closed with `401 WEBHOOK_SECRET_NOT_CONFIGURED`. A request that carries `x-mox-signature` is always held to the HMAC check, even with a valid bearer token.
