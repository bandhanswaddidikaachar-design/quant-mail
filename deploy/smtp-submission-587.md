# SMTP submission on port 587 (QuantGit outbound mail)

Status: code only. Nothing below has been applied to the VM or to OCI yet.

## What it does

`src/smtp-submission.ts` adds a second SMTP listener next to the port 25 MX. It is meant for one
internal service credential: QuantGit (Gitea at 130.210.46.18).

| Control | Behaviour |
| --- | --- |
| Host / port | `mail.quantmail.in:587`, same certificate as port 25 (`QUANTMAIL_SMTP_TLS_CERT_PATH` / `_KEY_PATH`) |
| TLS | STARTTLS required. EHLO before TLS does not offer AUTH; AUTH before TLS gets `538 5.7.11`, MAIL gets `530` |
| AUTH | PLAIN and LOGIN after TLS only. One credential, checked against a scrypt hash in env |
| Sender | Envelope MAIL FROM and the header `From:` (and `Sender:`, `Resent-From:`, `Resent-Sender:` if present) must be exactly `no-reply@quantmail.in`. Otherwise `553 5.7.1` |
| Message | A bare CR or NUL anywhere in DATA gets `550 5.6.0` (stops header smuggling past the From check) |
| Connections | At most 20 concurrent sessions on 587 |
| Rate limit | 100 recipients per rolling hour, 500 per rolling day, per credential. Over the limit: `451 4.7.1` |
| Recipients | At most 50 per message (`452 4.5.3`) |
| Lockout | 5 failed AUTH from one IP within 15 min locks that IP for 15 min (`454 4.7.0`). Checks still running count toward the 5, so parallel connections get no extra guesses |
| AUTH PLAIN | authzid must be empty or equal to the username; exactly three fields |
| Logs | IP, message id, recipient domains and result only. No bodies, subjects, usernames or passwords |
| Outbound | Primary relay only (OCI Email Delivery). No direct MX, no secondary (Cloudflare) relay, retries included |
| Local delivery | Recipients in the engine's own local domains (e.g. `@quantmail.in`) are delivered to local mailboxes by the engine, not through the relay. All other recipients go through the primary relay only |

When the OCI relay is temporarily unavailable, the message is queued for retry and the client
gets `250` (normal MSA behaviour), so QuantGit does not resend it as well.

Rate counters and lockouts are kept in memory and reset when the service restarts.

The listener fails closed. If the TLS paths are missing, the hash is malformed, or the engine is
not the sovereign SMTP engine, it logs `[quant-mail] SMTP submission not started: ...` and the
HTTP API and port 25 keep running.

## Environment (`/etc/quantmail/env`)

```
QUANTMAIL_SUBMISSION_ENABLED=true
QUANTMAIL_SUBMISSION_PORT=587
QUANTMAIL_SUBMISSION_HOST=0.0.0.0
QUANTMAIL_SUBMISSION_USER=no-reply@quantmail.in
QUANTMAIL_SUBMISSION_PASS_HASH=scrypt:<salt>:<hex64>
QUANTMAIL_SUBMISSION_RATE_HOUR=100
QUANTMAIL_SUBMISSION_RATE_DAY=500
# Optional second layer behind the firewall:
QUANTMAIL_SUBMISSION_ALLOWED_IPS=130.210.46.18
```

Binding 587 needs no unit change. The existing drop-ins already grant
`AmbientCapabilities=CAP_NET_BIND_SERVICE` to `quantmail.service`.

## 1. Credential provisioning (operator workstation)

The password is generated locally and written only to
`C:\antigravity\quant-os\.secrets\quantgit-smtp.txt`. Never echo it. Only the hash goes to the VM.

Run this from the quant-mail checkout. It writes the secrets file and prints only the hash:

```powershell
node -e "const c=require('node:crypto'),fs=require('node:fs');const pass=c.randomBytes(32).toString('base64url');const salt=c.randomBytes(16).toString('hex');const hash='scrypt:'+salt+':'+c.scryptSync(pass,salt,64).toString('hex');fs.writeFileSync('C:/antigravity/quant-os/.secrets/quantgit-smtp.txt',['host=mail.quantmail.in','port=587','security=starttls','user=no-reply@quantmail.in','pass='+pass,''].join('\n'),{mode:0o600});console.log(hash)"
```

Then put only the hash on the VM. `sudo tee` keeps it out of shell history on the VM:

```powershell
$hash = '<paste the printed scrypt:... value>'
"QUANTMAIL_SUBMISSION_ENABLED=true`nQUANTMAIL_SUBMISSION_PASS_HASH=$hash`nQUANTMAIL_SUBMISSION_ALLOWED_IPS=130.210.46.18" |
  ssh -o BatchMode=yes -i $env:USERPROFILE\.ssh\quantmail_gha_deploy_ed25519 ubuntu@137.23.44.221 "sudo tee -a /etc/quantmail/env >/dev/null"
ssh -o BatchMode=yes -i $env:USERPROFILE\.ssh\quantmail_gha_deploy_ed25519 ubuntu@137.23.44.221 "sudo systemctl restart quantmail && sudo journalctl -u quantmail -n 30 --no-pager | grep -E 'submission|inbound SMTP'"
```

Expected log line: `[quant-mail] SMTP submission on 0.0.0.0:587 (STARTTLS required, AUTH after TLS)`.

To rotate the credential, run both steps again and replace the old `QUANTMAIL_SUBMISSION_PASS_HASH` line instead of appending a second one.

## 2. VM firewall (iptables), planned

The current INPUT chain is: 5 ACCEPT tcp/25, 6 ACCEPT 80, 7 ACCEPT 443, 8 REJECT icmp-host-prohibited.
Insert above the REJECT:

```bash
sudo iptables -I INPUT 8 -p tcp -s 130.210.46.18/32 --dport 587 -m state --state NEW -j ACCEPT
sudo netfilter-persistent save   # writes /etc/iptables/rules.v4
sudo iptables -L INPUT -n --line-numbers | sed -n '1,12p'
```

Rollback: `sudo iptables -D INPUT -p tcp -s 130.210.46.18/32 --dport 587 -m state --state NEW -j ACCEPT && sudo netfilter-persistent save`.

## 3. OCI ingress, planned

This has not been checked yet: find which security list or NSG is attached to the QuantMail
instance's VNIC.

1. `ComputeClient.list_vnic_attachments(compartment_id, instance_id)` -> `VirtualNetworkClient.get_vnic(vnic_id)`
   gives `subnet_id` and `nsg_ids`.
2. If there are NSGs, add one rule with
   `VirtualNetworkClient.add_network_security_group_security_rules`:
   direction `INGRESS`, protocol `6`, source `130.210.46.18/32` (`CIDR_BLOCK`),
   `tcp_options.destination_port_range` 587-587, stateful.
3. Otherwise `get_subnet(subnet_id).security_list_ids` -> `get_security_list`. Then call
   `update_security_list` with **all existing ingress rules plus** the new one, because this call
   replaces the whole list.

Do not open 587 to `0.0.0.0/0`.

## 4. QuantGit (Gitea) `app.ini`

```ini
[mailer]
ENABLED   = true
PROTOCOL  = smtp+starttls
SMTP_ADDR = mail.quantmail.in
SMTP_PORT = 587
USER      = no-reply@quantmail.in
PASSWD    = <from .secrets\quantgit-smtp.txt>
FROM      = QuantGit <no-reply@quantmail.in>
```

Check from 130.210.46.18:
`openssl s_client -starttls smtp -connect mail.quantmail.in:587 -servername mail.quantmail.in`.
Then send a test mail from the Gitea admin panel (Site Administration > Configuration > Send test email).

## Notes

- `no-reply@quantmail.in` is already an approved sender in OCI Email Delivery, because the OTP mail uses it.
- `QUANTMAIL_DKIM_DOMAIN` is unset on the VM, which is pre-existing and shared with OTP mail.
  Submission mail is DKIM-signed by QuantMail only when a key exists for `quantmail.in`;
  otherwise it relies on OCI Email Delivery signing.
- Gitea retries a `451` reply itself. Rate-limited mail is therefore delayed, not lost, as long as
  Gitea's mail queue keeps it.
