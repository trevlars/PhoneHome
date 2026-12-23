# PhoneHome Mothership (HAOS add-on)

Self-hosted PhoneHome for Home Assistant OS.

## Model

- **Free.** No license key, trial, or subscription; nothing to buy to run the add-on. See [`docs/pricing.md`](../../docs/pricing.md).
- You host the family database; PhoneHome does not.

## Networking (honest)

Softphones need **HTTPS** to your mothership (DuckDNS + Caddy, Cloudflare Tunnel, or HA ingress).

**Analog HT801** needs SIP TLS + RTP ranges. This add-on starts with a published API port (`8787`). Full ATA on the same HA box often needs `host_network: true` or a separate FreePBX/Asterisk VM — see [`docs/self-host.md`](../../docs/self-host.md). Do not expect one-click ATA without opening those ports.

## Options

| Option | Purpose |
| --- | --- |
| `public_base_url` | Public HTTPS URL clients use |

Earlier versions had three license options. They do nothing now. If they are still in your saved options, remove them.

## Install

1. Add this repository (or copy `haos/phonehome` into a local add-on path).
2. Install **PhoneHome Mothership**, start it.
3. Open the UI / API, complete first-boot setup.

Downloads for other platforms: [`web/src/downloads.html`](../../web/src/downloads.html).

**Publishing the add-on image:** build the server with `PHONEHOME_CONTROL_URL` and `PUSH_GATEWAY_URL` set (`npm run build -w server`) before building the image, so `server/dist/service-urls.json` is included. Without it the add-on works, but closed iPhones ring only while the app is open.
