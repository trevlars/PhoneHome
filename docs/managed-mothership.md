# Managed Mothership (not offered)

> **PhoneHome does not offer managed hosting.** The control plane's Stripe
> subscription and provisioning flow was removed on 2026-12-22 with the rest of
> billing ([`pricing.md`](./pricing.md)). It could not work without Stripe:
> organizations were only ever created by Stripe webhooks, and instances only for
> an active subscription. Removed with it: plans and entitlements, the
> provisioning webhook, the admin instance endpoints, and
> `/v1/instances/:id/entitlements` (Motherships no longer poll it).
>
> What remains below is the single-VPS deployment in
> [`deploy/managed/`](../deploy/managed/). Anyone can use it to run their own
> Mothership on a rented server. It is free, like every Mothership.

One VPS runs one Mothership and one PhoneHome database. Pods are households
inside that family network; unrelated families never share a Mothership process,
SQLite database, TURN credentials, SIP credentials, or backup.

## Boundaries

- The free iOS/PWA client connects to the operator's HTTPS URL.
- Optional Circle billing remains between the operator and their relatives.
  PhoneHome does not process or take a cut of those payments.
- Stage 1 has no PSTN or emergency calling. PhoneHome must not be presented as a
  911-capable telephone replacement.
- Line and Pod limits come from `MOTHERSHIP_MAX_*` in `deploy/managed/.env`.
- Closed iPhones ring through the free push relay, like any self-hosted
  Mothership: set `CONTROL_PLANE_URL` and `PUSH_GATEWAY_URL` in
  `deploy/managed/.env`. No Apple key or instance secret is needed for that;
  `MOTHERSHIP_INSTANCE_ID`/`MOTHERSHIP_INSTANCE_SECRET` are only for a hub whose
  id and secret the gateway's operator added to `MOTHERSHIP_INSTANCE_SECRETS`.

PhoneHome's own central services (push gateway and control plane) run from
[`deploy/managed-services/docker-compose.yml`](../deploy/managed-services/docker-compose.yml).
The APNs key is mounted only into the push gateway.

## Tenant topology

The deployment uses one Ubuntu/Debian VPS:

| Service | Exposure |
| --- | --- |
| Caddy → PhoneHome hub | TCP/UDP 443 |
| coturn | TCP/UDP 3478, UDP 49160–49200 |
| Asterisk/FreePBX SIP TLS | TCP 5061 |
| Asterisk SRTP | UDP 10000–10200 |
| WebRTC/SIP bridge RTP | UDP 14000–14050 |

Hub and bridge run in Docker from
[`deploy/managed/docker-compose.yml`](../deploy/managed/docker-compose.yml).
FreePBX/Asterisk runs on the host so it can bind SIP TLS directly and retain
real client IPs for fail2ban. Public UDP 5060 is never opened.

## Bootstrap

```bash
sudo ./deploy/managed/bootstrap-vps.sh
```

Then:

1. Install FreePBX/Asterisk on the VPS.
2. Point DNS `family.example.com` at the VPS.
3. Set `SIP_HOST=family.example.com` and run
   `sudo ./deploy/managed/install-freepbx-overlays.sh`.
4. Edit `deploy/managed/.env`.
5. Start the tenant:

```bash
docker compose \
  -f deploy/managed/docker-compose.yml \
  --env-file deploy/managed/.env \
  up -d --build
```

6. After Caddy obtains the HTTPS certificate:

```bash
sudo SIP_HOST=family.example.com ./deploy/managed/sync-sip-cert.sh
```

Install the existing certificate-sync systemd timer or schedule that command
daily so Asterisk follows Caddy renewals.

## Analog phones

Managed cloud tenants always use `ATA_LAN_PUSH=0`. The Mothership cannot safely
log into an HT801 on a customer’s private LAN. Parents:

1. Create/save the Analog Phone in PhoneHome.
2. Download the generated configuration.
3. Upload it to the HT801 locally and reboot.

The generated profile requires SIP TLS and SRTP (`P130=2`, `P183=2`) and
validates the public certificate for the configured hostname.

## Validation

```bash
curl -fsS https://family.example.com/api/health
openssl s_client \
  -connect family.example.com:5061 \
  -servername family.example.com </dev/null
sudo asterisk -rx "pjsip show contacts"
sudo asterisk -rx "rtp show settings"
docker compose -f deploy/managed/docker-compose.yml ps
```

Cross-network acceptance must cover:

- iPhone ↔ iPhone on Wi-Fi and cellular
- HT801 ↔ iPhone in both directions
- HT801 ↔ HT801
- Hold/resume and first-party hangup from each endpoint
- Service restart, TURN relay, missed call, and voicemail

## Backups, monitoring, and upgrades

Managed backups use restic so tenant data and credentials are encrypted before
leaving the VPS.

```bash
cp deploy/managed/restic.env.example deploy/managed/restic.env
chmod 600 deploy/managed/restic.env
sudo ./deploy/managed/install-ops.sh
sudo ./deploy/managed/backup.sh
```

The backup job makes a consistent SQLite snapshot, includes the tenant runtime
configuration and Asterisk overlays, applies daily/weekly/monthly retention,
prunes old data, and verifies a repository subset. A restore stops the tenant,
preserves a local rollback copy, restores, starts the stack, and requires the
public health endpoint to pass:

```bash
sudo ./deploy/managed/restore.sh
```

Versioned upgrades require a clean checkout, take an encrypted backup, switch
to a release tag, rebuild, and run the health gate. A failed gate automatically
returns to the prior commit:

```bash
sudo ./deploy/managed/upgrade.sh vX.Y.Z
```

`monitor.sh` checks HTTPS, SIP TLS certificate expiry, containers, and disk
capacity every five minutes. Optional success/failure ping URLs integrate with
an external uptime service.

For support, generate a redacted bundle:

```bash
sudo ./deploy/managed/support-bundle.sh
```

It intentionally excludes env files, passwords, device tokens, SDP, voicemail,
call content, and full SIP contact addresses.

## Incident and deletion procedure

1. Do not interrupt an active family call solely because control or push
   services are unavailable.
2. Preserve an encrypted tenant backup and record the deployed commit.
3. Rotate the instance secret, TURN credential, bridge secret, FreePBX sync
   token, SIP credentials, and any exposed provider credentials.
4. Restore to a clean VPS and verify the complete softphone/analog matrix.
5. To retire a VPS, keep the operator’s encrypted export, remove its instance
   secret from the gateway’s `MOTHERSHIP_INSTANCE_SECRETS` if it had one, and
   delete cloud snapshots after the retention window. Never recycle its hostname
   or secrets.

## Security invariants

- Family databases and secrets stay on their tenant VPS.
- The central control plane stores push-relay instance ids and timestamps only.
- The push gateway receives minimal wake metadata, never SDP or media.
- SIP passwords, APNs credentials, SRTP material, and SDP crypto lines are
  never included in support logs or backups outside the encrypted tenant set.
- Direct SIP TLS is preferred over the lab’s source-IP-masking proxy.

See [`privacy-security.md`](./privacy-security.md),
[`threat-model.md`](./threat-model.md), and [`ht801-lab.md`](./ht801-lab.md).
