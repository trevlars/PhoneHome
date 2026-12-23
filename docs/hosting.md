# Hosting for parent testing

> **Self-host (anyone):** start with **[`self-host.md`](./self-host.md)** — run your **Mothership** as a background app on macOS/Windows/Linux.  
> **This page** documents the **example lab** Mothership layout (Proxmox, DuckDNS (mothership.example), specific CT IDs).

**PhoneHome** Stage 1 needs **HTTPS** so phones can use the microphone (secure context). Cousins only need the public URL + an invite — no VPN.

Repo / deploy **host paths** still use `kids-landline` (CT hostname, systemd unit, `/opt/kids-landline`) — intentional so lab boxes don’t need a migrate. The **product and GitHub repo** are **PhoneHome** (`https://github.com/trevlars/PhoneHome`).

## Lab / always-on (Proxmox LXC)

Typical layout used in the example lab:

| Piece | Value |
| --- | --- |
| CT | `kids-landline` (example id `122`) — product: **PhoneHome** |
| LAN | `http://192.168.2.106:8787` |
| Data | `/var/lib/kids-landline` (`DATA_DIR`) |
| Host code | `/var/lib/kids-landline/HOST_CODE.txt` |
| Unit | `kids-landline.service` inside the CT |

Deploy / refresh from a checkout:

```bash
./deploy/proxmox-rsync.sh root@192.168.2.31 122
```

## Public HTTPS (stable — DuckDNS `mothership.example`; each service on its own port)

| Service | URL | eero port forward |
| --- | --- | --- |
| **PhoneHome** | `https://mothership.example:8443` | **TCP 8443** → `192.168.2.31:8443` |
| **PhoneHome ASC listing URLs** | `https://mothership.example/{privacy,support}.html` · `/phonehome` | Same hostname **:443** — Caddy path-proxies to PhoneHome (ASC rejects `:8443`) |
| **Home Assistant** | `https://mothership.example:8123` | **TCP 8123** → `192.168.2.31:8123` (Caddy → HAOS `192.168.2.89:8123`) |


Also keep TURN: UDP/TCP **3478** + UDP **49160–49200** → 192.168.2.31.

### Public SIP (remote HT801 / analog adapters)

ATA configs default to SIP host **`mothership.example`** (not the LAN FreePBX IP), so other households can register over the internet.

**Encryption is a product pillar** ([`privacy-security.md`](./privacy-security.md)): SIP **TLS** on **TCP 5061** + **SRTP** (SDES) for media. Softphones stay on WebRTC (DTLS-SRTP). FreePBX custom files: `bridged/freepbx/pjsip.transports_custom.conf` + `pjsip.endpoint_custom_post.conf`.

**MITM protection (free path):** reuse Caddy’s Let’s Encrypt cert for `mothership.example` on FreePBX TLS (`deploy/sync-phonehome-sip-cert.sh` + daily timer on PVE). ATAs register to **`mothership.example:5061`** with **server cert validation on**. Do not use self-signed for parents.

**LAN hairpin / split-DNS:** eero hairpins well to **PVE** (`192.168.2.31`) but not reliably to FreePBX (`192.168.2.105`), and public `:5061` may be ISP-filtered. Lab uses:

1. `phonehome-sip-tls-proxy` on PVE (`:5061` → FreePBX)
2. AdGuard rewrite: `mothership.example` → `192.168.2.31` (LAN only)
3. eero **TCP 5061 → 192.168.2.31** for remote ATAs (and so WAN hairpin matches)

Then lab ATAs use the public FQDN with validation on. Raw `192.168.2.105` remains a lab escape hatch with validation off.

Cleartext UDP 5060 is not a supported production path.

Add eero port forwards → **PVE** `192.168.2.31` (SIP TLS via proxy) / FreePBX RTP:

| Port | Purpose | Forward to |
| --- | --- | --- |
| **TCP 5061** | SIP TLS signaling (**required** — privacy pillar) | **192.168.2.31:5061** (proxy → FreePBX) |
| **UDP 10000–10200** | SRTP audio (narrowed on FreePBX for easier forwarding) | **192.168.2.105** |

Do **not** forward UDP 5060 for PhoneHome ATAs. Cleartext SIP is not a supported production path (`docs/privacy-security.md`).

Confirm FreePBX live range with `rtp show settings` — **Port end must be 10200**. Asterisk reads `rtp_additional.conf` before `rtp_custom.conf`, so custom alone never wins, and FreePBX rewrites `rtp_additional.conf` on every `fwconsole reload` from its own saved settings (default 10000–20000). `phonehome-set-sip-secret` saves 10000–10200 there, on every line sync and every deploy, so any reload keeps it. To check and repair by hand, run `phonehome-set-sip-secret --rtp-range` on FreePBX; the doctor reports a mismatch. FreePBX only reads `kvstore_Sipsettings` rows with `id='noid'`: hand-added rows with a NULL id look right and do nothing, and a hand-run reload on Nov 9, 2026 left remote phones silent for five weeks before anyone noticed. A call that SDP-offers e.g. `m=audio 14842` will ring with **no audio** when eero only forwards 10000–10200.

If the eero app says the external port is already in use when widening the range, **edit is blocked by the existing rule** — keep **UDP 10000–10200 → 192.168.2.105**. A wider forward is not needed: Asterisk stays inside this range.

TLS transport `local_net` must stay narrow (`192.168.1.0/24` for the lab ATA LAN). A wide `10.0.0.0/8` makes remote ATAs (Contact rewritten to the PVE SIP proxy) look local, so Asterisk puts private RTP in SDP — **ring, no audio**. Remote endpoints also get `media_address=<public IP>` via `phonehome-set-sip-secret`.

That public `media_address` is mandatory for cousin/remote houses. Resolve it with a public DNS server. The mothership's own DNS (AdGuard, split-horizon, hairpin) often answers the SIP hostname with the LAN address of the SIP proxy; writing that address makes every new cousin ATA ring with no audio. Home one-tap ATAs still use the FreePBX LAN address. The doctor fails a remote block whose `media_address` is private. Home/mothership ATAs use `rewrite_contact=yes` **plus** `media_address=<FreePBX LAN IP>` so SDP `c=` is reachable on-LAN (Contact is the PVE proxy outside `local_net`; omitting media advertises the public WAN and home uplink hairpins to silence). Sync used to omit media for remotes when `pct exec` dropped host env — Quinn↔Owen registered and rang with no sound. Deploy now installs syncd with `SIP_PUBLIC_HOST` + public media IP, and remote sync **errors** instead of shipping a silent endpoint. A second footgun: managing `rewrite_contact=yes` on every ATA meant an old parser re-tagged home as remote on the next cousin sync — fixed by `(home)`/`(remote)` labels in `pjsip.endpoint_custom_post.conf`. Doctor: `./deploy/phonehome-doctor.sh` → “remote ATA media_address”.

**Cert sync (PVE, once):**

```bash
# from a checkout on a machine that can ssh to PVE, or copy scripts onto PVE:
install -m 755 deploy/sync-phonehome-sip-cert.sh /usr/local/sbin/sync-phonehome-sip-cert.sh
cp deploy/phonehome-sip-cert-sync.service deploy/phonehome-sip-cert-sync.timer /etc/systemd/system/
cp deploy/phonehome-sip-tls-proxy.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now phonehome-sip-tls-proxy
systemctl enable --now phonehome-sip-cert-sync.timer
systemctl start phonehome-sip-cert-sync.service   # first sync; output in journalctl -u phonehome-sip-cert-sync
```

The unit reads `SIP_PUBLIC_HOST` and `FREEPBX_CT` from `/etc/phonehome/freepbx-syncd.env`, which `deploy/proxmox-rsync.sh` writes, so run a deploy first. By hand: `SIP_HOST=<host> FREEPBX_CT=<id> /usr/local/sbin/sync-phonehome-sip-cert.sh`.

The daily run pushes the cert and restarts Asterisk only when Caddy's cert or key differs from FreePBX's copy, and only while no call is up. Phones register again within about a minute. It restarts instead of reloading `res_pjsip` because a reload rebuilds the TLS listener under the connected phones and corrupts pjproject's memory: Asterisk then crashed with `unhandled exception PJLIB/No memory` seconds to hours later, 9 times from Nov 10 to Dec 4, 2026. A busy line or an unreachable Asterisk defers the update to the next day: exit 75, nothing changed. `SIP_CERT_SYNC_FORCE=1` re-pushes an unchanged cert, still only when idle. `deploy/proxmox-rsync.sh` keeps the installed script current.

Verify LE on FreePBX: `pct exec 121 -- openssl x509 -in /etc/asterisk/keys/phonehome-sip.crt -noout -issuer -ext subjectAltName` should show Let’s Encrypt + `DNS:mothership.example`.

**Security:** Public SIP attracts scanners. TLS + SRTP are mandatory for PhoneHome ATAs; still use strong extension passwords (PhoneHome generates them), keep FreePBX/fail2ban updated, and do not reuse weak defaults. Prefer regenerating ATA configs after changing `SIP_PUBLIC_HOST`. After switching to LE + validation, run **Analog Phone → Set up adapter** (or Download config) once more so `P8463=1` lands on the HT801. See the privacy pillar before weakening crypto for “lab convenience.”

PhoneHome CT env: `SIP_PUBLIC_HOST=mothership.example` (see `deploy/kids-landline.service`). Existing ATA rows may still have `192.168.2.105` — open **Analog Phone → Advanced**, set server to the public host, **Save**, then push/download config again. Escape hatch: `SIP_TLS_VALIDATE_CERT=0` forces validation off in generated XML.

**Analog one-tap vs download:** One-tap “Set up adapter” only works when the **Mothership** shares a LAN with that HT801. Invited cousin pods always lead with **Download config**; the host household still gets one-tap. A failed one-tap is remembered **per adapter** (it does not hide LAN setup for other houses). Set `ATA_LAN_PUSH=0` on cloud/VPS Motherships to disable one-tap for everyone. Override home-household detection with `ATA_LAN_HOUSEHOLD_IDS`.

After forwards are in:

```bash
curl -sS https://mothership.example:8443/api/health
curl -sS -o /dev/null -w "%{http_code}\n" https://mothership.example:3080/login
curl -sS -o /dev/null -w "%{http_code}\n" https://mothership.example:8123/
```

Cloudflare quick tunnel is disabled; invites use the `:8443` HTTPS URL.

### Signing back in after switching to HTTPS

Sessions don’t carry from the LAN URL to the public hostname (different site). Parents use **Sign in** with their **username and password**.

Forgot a password?

- **Child login** (optional username on a child line): any **authorized parent/guardian** can reset it in Parent → Child login.
- **Any account** (including child): on the CT (host/admin):

```bash
DATA_DIR=/var/lib/kids-landline node /opt/kids-landline/server/scripts/reset-password.mjs <username> '<newPassword>'
```

Example:

```bash
DATA_DIR=/var/lib/kids-landline node /opt/kids-landline/server/scripts/reset-password.mjs cameron 'correct-horse'
```

Tell them the new password privately. The UI also says “Forgot password? Ask whoever runs the Mothership.”

Legacy 6-digit **setup codes** still work for Mothership bootstrap and old accounts (Sign in → “Use Mothership setup code instead”). After a code login, parents should **Settings → Create username & password**. To mint fresh codes only:

```bash
DATA_DIR=/var/lib/kids-landline node /opt/kids-landline/server/scripts/reissue-codes.mjs
```

## Parent invite flow

1. Open the **public HTTPS** URL on your phone (not a raw LAN address — that breaks iPad mic and invite shares).
2. First parent: **Mothership setup** with the **setup code** from the Mothership (`HOST_CODE.txt`), create household → softphone, then **Settings → Create username & password**.
3. Day-to-day: **Sign in** with username/password. **Invite family** → share the 6-digit invite code (invites are still codes; accounts are not).
4. Other parents: **I was invited** (or Create account) → username/password → redeem invite → add softphone.
5. Both sides approve each other → **Call**.

Invite links use `PUBLIC_BASE_URL` (`https://mothership.example:8443` on the lab). LAN `http://192.168.2.106:8787` is fine for browsing on Wi‑Fi, but **calls and invite shares need that HTTPS URL**.

### Bridged (ATA ↔ softphone)

The ARI bridge terminates WebRTC toward softphones. It must use the **same coturn** as `/api/ice`, or off-LAN softphones will **ring with no audio** while softphone↔softphone still works. `phonehome-bridge` reads `TURN_*` from `/var/lib/kids-landline/bridge.env` (also synced by `deploy/phonehome-sync-public-url.sh`). Lab LAN TURN should be **coturn on PVE** (`turn:192.168.2.31:3478`), not the PhoneHome CT IP.

## Restarting Asterisk by hand

Only while no call is up (`asterisk -rx 'core show channels concise'` lists no `PJSIP/` leg):

- **Asterisk alone:** `asterisk -rx 'core restart now'`. It restarts in place, and phones register again in seconds.
- **All of FreePBX,** for example after a FreePBX security release: `systemctl restart freepbx`.

Do not run `fwconsole restart` or `fwconsole start` over SSH or `pct exec`. Without a terminal, `restart` kills Asterisk and then gives up without starting it. With a temporary one, `start` works, but closing it kills `safe_asterisk`, so nothing restarts Asterisk after a crash.

## Watch and alerts (Proxmox)

`phonehome-watch.timer` runs on the Proxmox host every 5 minutes. `deploy/proxmox-rsync.sh` installs it. It only reads, and it alerts when something stays broken past a grace period:

| Check | Alerts when |
| --- | --- |
| Calls | a finished call had no audio from the house phone, or from the app |
| RTP ports | Asterisk's range differs from the router's forward |
| House phones | one that was online is offline for 30 minutes |
| Hub, bridge, public address | not answering for 10 to 20 minutes |
| Public IP | remote phones or TURN still use an old address after 30 minutes |
| Asterisk | it restarted, or its crash supervisor (`safe_asterisk`) is gone |
| Cleartext SIP | the rule that keeps UDP 5060 closed to the internet is missing |
| TURN relay | coturn stops answering on UDP or TCP 3478, or its password differs from the one the server hands out |
| TURN limit | coturn turned a request away because `user-quota` relays were already open |
| Crashes | the hub or bridge crashed and restarted, which cuts off calls in progress but takes only seconds |
| Database copies | copies of the family database have sat next to it for over 14 days |
| Media cache | played audio, which can include greetings and messages, is still cached after an hour, or the cleaner is missing |
| Certificates | under 14 days left, or not valid |
| Disks and thin pools | 90% full |
| Backups | no successful `vzdump` of either container in 8 days |
| Backup space | the backup disk holds fewer than 3 nights of new archives, sized from the last ones |
| Restore test | the weekly restore test never ran, failed, or last passed over 8 days ago |

It sends one message when a problem starts, one a day while it lasts, and one when it is fixed. Messages name extensions, not people, because they pass through push services.

To receive them, put a webhook that accepts `{"title", "message"}` in `/etc/phonehome/watch.env` (mode 600). Home Assistant: an automation with a local-only webhook trigger and a `notify.send_message` action.

```bash
PHONEHOME_ALERT_WEBHOOK=http://homeassistant.lan:8123/api/webhook/<long random id>
```

Check by hand: `set -a; . /etc/phonehome/freepbx-syncd.env; set +a; phonehome-watch --dry-run`

### Proxmox's own alerts

Proxmox sends its alerts, such as a failed backup or a disk that `smartd` reports as failing, as email to root. From a home internet connection that email usually never arrives: Gmail and others reject mail sent directly from residential addresses. Send them to the same Home Assistant instead, with a webhook target (Proxmox VE 8.3 or later) and a separate local-only webhook automation:

```bash
HOOK=<long random id of a second Home Assistant webhook automation>
b64() { printf %s "$1" | base64 | tr -d '\n'; }
pvesh create /cluster/notifications/endpoints/webhook --name phone-alerts --method post \
  --url 'http://homeassistant.lan:8123/api/webhook/{{ secrets.webhook }}' \
  --header "name=Content-Type,value=$(b64 application/json)" \
  --body "$(b64 '{"title": "{{ escape title }}", "message": "{{ escape message }}"}')" \
  --secret "name=webhook,value=$(b64 "$HOOK")"
# smartd's forwarded mail has severity "unknown".
pvesh create /cluster/notifications/matchers --name send-to-phone --target phone-alerts \
  --match-severity warning,error,unknown
```

If the email route cannot deliver, disable `default-matcher`. Otherwise each nightly backup report bounces and comes back as another alert. Backup reports can run to several kilobytes, so the automation should shorten the message before it sends a phone notification. Check the whole path with `echo test | mail -s "Test: host alerts" root`.

## Asterisk's media cache (FreePBX)

Asterisk keeps a copy of everything it plays from the bridge: prompts, personal greetings, and messages played on a house phone. `phonehome-media-cache-clean.timer` runs in the FreePBX container every 5 minutes and deletes each copy 10 to 15 minutes after it played, through Asterisk's own `media cache delete`. `deploy/proxmox-rsync.sh` installs and starts it. Without it, Asterisk keeps every file indefinitely, and deleting a message in PhoneHome does not reach the copy. Check by hand in the FreePBX container: `phonehome-media-cache-clean --dry-run`.

## Backups (Proxmox)

The family database, voicemails, line secrets and PBX config live in two containers and nowhere else, so schedule `vzdump` for both. Use a different disk, and keep the archives readable by root only: they hold everything the containers do, and `vzdump` writes them world-readable.

```bash
chmod 700 <backup-storage-path>
pvesh create /cluster/backup --id phonehome-nightly --vmid <phonehome-ct>,<freepbx-ct> \
  --storage <backup-storage> --schedule '01:30' --mode snapshot --compress zstd \
  --tmpdir /var/tmp --prune-backups 'keep-daily=3,keep-weekly=3' --repeat-missed 1
```

`--tmpdir` is required with the private folder. Unprivileged containers are read by a process that is not root, which cannot reach temp files inside it, so every backup fails with `exit code 2`. Use it for manual `vzdump` runs to that storage too.

An archive is only a backup once it restores. `phonehome-restore-test.timer` (installed by `deploy/proxmox-rsync.sh`) proves it every Sunday at 04:40:
- It restores the newest archive of each container into a throwaway container (ID 998 by default, on `local-lvm`) and removes its network. The copy is never started.
- For the PhoneHome container it copies `kids-landline.db` (with its `-wal`) and `control.db` out and runs `PRAGMA integrity_check`. For FreePBX it checks the Asterisk config and the database folders.
- It then destroys the copy and writes `/var/lib/phonehome/restore-test.json`, which `phonehome-watch` reads.
- It takes about 3 minutes for both containers.
- Run it by hand with `systemctl start phonehome-restore-test`; the result is in `journalctl -u phonehome-restore-test`.

Before a risky manual change to the database, a copy is fine, but delete it once the change is confirmed. A copy keeps what families delete afterwards (`docs/privacy-security.md`), and the nightly archives already cover recovery. In Dec 2026, 21 such copies from August and September were found and deleted. `phonehome-watch` reports copies left next to the database for over 14 days.

## Docker alternative

```bash
cd deploy && docker compose up -d --build
```

Then put HTTPS in front (Caddy, Traefik, or Cloudflare Tunnel) the same way.

## TURN (required for many cross-home calls)

Signaling goes through your HTTPS URL. **Voice is peer-to-peer WebRTC** — Caddy/HTTPS does **not** relay RTP. When both callers are on different home/carrier NATs (especially symmetric NAT), STUN alone fails and you need **TURN**.

### Lab setup (coturn on Proxmox host)

On `root@192.168.2.31` (PVE):

| Piece | Value |
| --- | --- |
| Service | `coturn.service` |
| Config | `/etc/turnserver.conf` |
| Creds file | `/root/.kids-landline-turn-creds` |
| Listen | UDP/TCP **3478** |
| Relay ports | UDP **49160–49200** |
| Public WAN | Frontier IP (check with `curl -4 ifconfig.me` on PVE) |
| Bind / relay | `192.168.2.31` |

PhoneHome CT (`122`) must advertise the **public** TURN URL:

```bash
# in kids-landline.service on CT 122
Environment=TURN_URLS=turn:YOUR.PUBLIC.IP:3478
Environment=TURN_USERNAME=kidslandline
Environment=TURN_CREDENTIAL=...   # from /root/.kids-landline-turn-creds on PVE
```

Verify: `/api/ice` includes a `turn:` entry for a signed-in device: `curl -sS -H "X-Session-Id: $SID" http://192.168.2.106:8787/api/ice`. Without a session it returns only public STUN, because TURN credentials let their holder relay traffic through this network.

Use the hostname in `TURN_URLS` (`turn:mothership.example:3478`), not the public IP, so an ISP address change does not strand it.

**Harden `/etc/turnserver.conf` before forwarding its ports.** A TURN user can otherwise reach any address the host can, including your router and other servers. Allow only the bridge, coturn itself and the LAN phones:

```ini
no-cli
no-tcp-relay
no-multicast-peers
# One login is shared by every app, and a call uses up to about 6 relays.
# phonehome-watch reports it when this limit turns a request away.
user-quota=12
# Leave out `verbose`: it logs every client's address many times per call.
# Deny every private range, then allow the bridge (.106) and coturn itself (.31).
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.168.0.0-192.168.255.255
denied-peer-ip=169.254.0.0-169.254.255.255
allowed-peer-ip=192.168.2.106
allowed-peer-ip=192.168.2.31
# Optional: the Wi-Fi phones' range, without the router and DNS server addresses.
allowed-peer-ip=192.168.1.50-192.168.1.250
```

### eero port forwards (required for internet callers)

On the eero app → **Settings → Network → Reservations & port forwarding** (wording varies), forward to **192.168.2.31**:

1. **UDP 3478** → 192.168.2.31:3478 (TURN/STUN)
2. **TCP 3478** → 192.168.2.31:3478 (fallback when UDP is blocked)
3. **UDP 49160–49200** → 192.168.2.31 (TURN media relays)

Without those forwards, `/api/ice` can list TURN but phones **outside** Cameron’s LAN cannot allocate a relay.

### How to test

1. Confirm `/api/ice` returns TURN for a signed-in device (see above).
2. Phone A on **cellular**, phone B on a **different home Wi‑Fi** (not Cameron’s LAN).
3. Both open the HTTPS trycloudflare URL, sign in, approve each other, Call.
4. If it fails, flash may say the network may need TURN — check eero forwards + `journalctl -u coturn -n 50` on PVE.

LAN-only friends can still call without public TURN when hairpin/host candidates work; cousins on other networks need the forwards above.
