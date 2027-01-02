# Push relay on Proxmox

The push relay is PhoneHome's central service for **other people's** Motherships.
A self-hosted Mothership has no Apple push key, so it asks control for a short-lived
token and hands each wake push to the push gateway, which holds the key
([`pricing.md`](./pricing.md#push-relay-free)). The maintainer's own Mothership has the
key and pushes to Apple directly, so it never depends on the relay.

This page runs both services in one small LXC that the internet reaches only through a
Cloudflare Tunnel: no open ports, and the home address stays private. The Docker route
in [`managed-mothership.md`](./managed-mothership.md) is the alternative for a VPS.

## What the relay keeps

- **Control:** each Mothership's random instance id and when it first and last asked
  for a token. No IP addresses: rate limits live in memory only.
- **Gateway:** nothing on disk. Its log says which kind of push succeeded; a failure line
  adds the reason and the first characters of the instance id. It never logs call ids or
  device tokens. Payloads are end-to-end encrypted, and the gateway replaces any cleartext
  caller name from a self-hosted token with generic text.

## One-time setup

1. **Container:** unprivileged Debian 12, 1 core, 512 MB, 4 GB, DHCP (the tunnel only
   dials out, so it needs no fixed address), start on boot, `nesting=1`. Install Node 22
   (NodeSource apt repository), `cloudflared` (pkg.cloudflare.com apt repository) and
   `unattended-upgrades`. SSH can stay off; manage it with `pct`.
2. **Secrets** in `/etc/phonehome-relay/`, readable only by root and group `phonehome-relay`:
   - `apns-key.p8`: the Apple push key (the same `.p8` the maintainer's hub uses).
   - `push-token-key.pem`: control's Ed25519 signing key. Its public half must match the
     key built into the gateway (`DEFAULT_PUSH_TOKEN_PUBLIC_KEY` in `gateway/src/auth.ts`),
     or every token is refused.
   - `relay.env`: from [`deploy/relay/relay.env.example`](../deploy/relay/relay.env.example).
3. **Deploy:** `./deploy/relay-lxc.sh <user@proxmox-host> <relay-ctid>` after `npm ci`. It
   installs the release under `/opt/phonehome-relay/releases/`, restarts both services and
   checks `/health` on each. Rerun it for every change to `gateway/` or `control/`.
4. **Tunnel**, inside the container:
   - `cloudflared tunnel login` (pick the PhoneHome domain), then
     `cloudflared tunnel create phonehome-relay`.
   - `cloudflared tunnel route dns phonehome-relay push.<domain>` and the same for
     `control.<domain>`.
   - Write `/etc/cloudflared/config.yml` from
     [`deploy/relay/cloudflared-config.example.yml`](../deploy/relay/cloudflared-config.example.yml),
     then `cloudflared service install`.
   - Move the credential files out of `/root/.cloudflared` into `/etc/cloudflared/`, as the
     config expects.
5. **Release builds:** set the repository variables `PHONEHOME_CONTROL_URL=https://control.<domain>`
   and `PUSH_GATEWAY_URL=https://push.<domain>`. Only releases built after that carry them
   ([`pricing.md`](./pricing.md#hosted-service-urls)).

Never point these variables at the family hub's own public address: release builds are
public, and the hub's hostname must stay private.

## Notes

- Both services listen on `127.0.0.1` (`LISTEN_HOST`), so only `cloudflared` reaches them.
- Control runs with `CLIENT_IP_HEADER=cf-connecting-ip`. Behind Cloudflare the first
  `X-Forwarded-For` entry is whatever the client sent, so it would let anyone dodge the
  per-address limits.
- Restarting the relay cannot drop a call in progress. A push being sent at that moment
  can fail, and that phone then rings only if PhoneHome is open.
- The domain, not the machine, is what release builds remember. Moving the relay to a VPS
  later is a tunnel or DNS change, not a new release.
