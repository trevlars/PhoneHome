# Embedded Asterisk: house phones without a separate FreePBX

**Status: milestone 1, opt-in, off by default.** With `PHONEHOME_SIP_MODE=embedded`
the hub writes and maintains the Asterisk configuration for its own adapter lines.
FreePBX, `freepbx-syncd`, `phonehome-set-sip-secret` and the `bridged/freepbx`
overlay deploy are then not used. Without the variable every path is the FreePBX
code as before. Proven on the isolated rig (CT 999) only; nothing here is deployed
to a live Mothership.

Code: `server/src/embeddedAsterisk.ts` (renderers + applier, unit-tested in
`embeddedAsterisk.test.ts`), wired into `server/src/index.ts`.

## Why

Every Mothership with a real house phone needs a separately installed FreePBX
(VM or LXC, MariaDB, fwconsole, the sync daemon, overlays, a SIP TLS proxy and a
cert-push timer). That is the main barrier for the product focus (landlines on
Grandstream adapters), and it blocks a single-container image for app catalogs.
The rig shows plain Asterisk is enough: CT 999 runs Asterisk 22.12 with about 135
hand-written config lines and passes the full call-path suite.

## Turning it on

Asterisk 22 (with `app_flite`) runs on the same host as the hub and bridge.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PHONEHOME_SIP_MODE` | unset (FreePBX) | `embedded` turns this on |
| `PHONEHOME_ASTERISK_CONFIG_DIR` | `/etc/asterisk` | Directory the hub writes |
| `PHONEHOME_ASTERISK_CLI` | `asterisk` | Control command, run as `<cli> -rx "<command>"`; may carry a prefix such as `sudo -n asterisk` |
| `PHONEHOME_ASTERISK_USER` | `asterisk` | Group owner of written files when the hub runs as root |
| `PHONEHOME_ASTERISK_AUTO_RESTART` | on | `0`: never restart Asterisk; report the restart as pending instead |
| `SIP_TLS_CERT_FILE`, `SIP_TLS_KEY_FILE` | unset | PEM pair for SIP TLS, e.g. Caddy's Let's Encrypt files for `SIP_PUBLIC_HOST`. Unset: use the pair already in `keys/` |
| `ARI_USER`, `ARI_PASS` | `phonehome`, required | The bridge's ARI login; the hub writes it into `ari.conf` (the hub service already loads `bridge.env`) |
| `PHONEHOME_ARI_BIND`, `PHONEHOME_ARI_PORT` | `127.0.0.1`, port of `ARI_URL` | ARI listener. Loopback: the bridge is on this host |
| `PHONEHOME_RTP_START`, `PHONEHOME_RTP_END` | `10000`, `10200` | Must equal the router's UDP forward |
| `PHONEHOME_LAN_MEDIA_IP` | default-route source address | SDP address for adapters on this LAN |
| `PHONEHOME_SIP_LOCAL_NET` | the LAN interface's network | `local_net` CIDRs (only written with a public address) |
| `SIP_PUBLIC_HOST` / `PUBLIC_BASE_URL` / `PHONEHOME_PUBLIC_MEDIA_IP` | as today | Public address for remote adapters |

The hub needs the Asterisk control socket (`asterisk -rx`): run it as root (the
all-in-one image will) or in a group allowed by `astctlpermissions`/`astctlgroup`
in `asterisk.conf`, which the hub does not touch.

## Config generation

### Files plus a narrow reload, not ARI dynamic configuration

The hub renders config text and writes the files Asterisk reads. Reasons:

- The same mechanism already works twice: the rig's static files, and the FreePBX
  `*_custom_post.conf` overlays that run every family line today.
- Asterisk boots with every line from disk even when the hub is down, so adapters
  stay registered across a hub restart or deploy.
- The state is inspectable and diffable on disk, and recovery after any restart
  needs no replay.
- ARI push configuration (`PUT /ari/asterisk/config/dynamic/res_pjsip/...`) needs a
  sorcery memory wizard, loses every object on an Asterisk restart (the hub would
  have to re-push before any adapter could register), sends passwords through the
  HTTP API, and cannot carry the TLS transport or the dialplan. Its one advantage,
  never reloading `res_pjsip`, is covered below by a transport that cannot reload
  and by reloading only while no call leg is up.

### What the hub writes

| File | Content | Applied by |
| --- | --- | --- |
| `pjsip_phonehome_lines.conf` (0640) | endpoint + aor + auth per adapter line | `module reload res_pjsip.so` |
| `pjsip.conf` | `[global]` + the only transport: TLS, `allow_reload=no`, `#include` of the lines file | restart |
| `keys/phonehome-sip.crt`, `.key` (key 0640) | copy of `SIP_TLS_CERT_FILE` / `SIP_TLS_KEY_FILE` | restart |
| `extensions.conf` | `[from-internal]` holding only `include => from-internal-custom`, then `bridged/freepbx/extensions_custom.conf` verbatim | `dialplan reload` |
| `pjsip_notify.conf`, `flite.conf` | from `bridged/freepbx/sip_notify_custom.conf`, `flite.conf` | module reload |
| `rtp.conf` | `rtpstart`/`rtpend`/`strictrtp=no` | `module reload res_rtp_asterisk.so` |
| `logger.conf`, `musiconhold.conf` | `full` log at `verbose(3)` plus a `security` log; default MOH class | `logger reload`, `moh reload` |
| `ari.conf` (0640), `http.conf` | the bridge's ARI user; HTTP on loopback | restart |
| `modules.conf` | `autoload` minus unused listeners (IAX2, Skinny, MGCP, Unistim, Motif/XMPP, DUNDi), FreePBX-era modules, the pjsip config wizard, STIR/SHAKEN, and `res_pjsip_logger`/`res_pjsip_history` | restart |
| `manager.conf`, `cdr.conf`, `cel.conf` | AMI off; no Asterisk call or channel-event records (PhoneHome keeps its own call log) | restart |

`asterisk.conf` (directories, run user) is the installer's and is never touched.

The dialplan, Flite and NOTIFY definitions have one source, `bridged/freepbx/`,
shared with FreePBX installs. A unit test scans `bridged/src` for every dialplan
context the bridge enters (`continueInDialplan`, `Local/...@context`) and fails if
the generated dialplan lacks one.

### Adapter lines

Each line in the hub's `ata_devices` table becomes:

- endpoint: `context=from-internal`, `allow=ulaw,alaw`, `dtmf_mode=rfc4733`,
  `media_encryption=sdes` with `media_encryption_optimistic=no` (SRTP or no call),
  `rewrite_contact`, `force_rport`, `rtp_symmetric`, `direct_media=no`,
  `rtp_keepalive=15`, `rtp_timeout=30`, `outbound_auth` (answers the HT801's 401 on
  check-sync NOTIFY), `media_address` (below);
- aor: `max_contacts=1`, `remove_existing`, `remove_unavailable`,
  `qualify_frequency=60`, `qualify_timeout=8.0` (as on FreePBX);
- auth: `username=<ext>`, the line's generated secret.

Deliberate differences from the FreePBX endpoint:

- `trust_id_inbound=no`: Caller ID is pinned to the line's own extension, so an
  authenticated adapter cannot claim another line's number to get past Circle or
  allowlist checks. The rig's hand-made endpoint and the FreePBX rows that
  `phonehome-set-sip-secret` creates both trust them (`trust_id_inbound=yes`,
  `trustrpid=yes`).
- `allow_transfer=no`, `allow_subscribe=no`: adapters never transfer or subscribe.
- No `transport=` on the endpoint (same as FreePBX): pinning it made qualify and
  INVITE open new TLS sockets instead of reusing the adapter's connection.

Home or remote is the same decision FreePBX sync makes (`ataFreepbxSyncMode`):

| Mode | `media_address` | Extra |
| --- | --- | --- |
| home (adapter on this LAN, or one-tap setup) | host LAN IPv4 | `bind_rtp_to_media_address=yes` |
| remote (invited house) | public IPv4 | |

Values that parents type (display names) are stripped of control characters,
Unicode line separators, quotes, backslash, `;`, `<>`, `[]` and `=`, so they cannot
end a value or add a section. A secret that is not 8-128 config-safe characters is
skipped and reported, never written. Files are written through a temp file and a
rename. A file is rewritten only when its comment-free content differs, so a
comment change never restarts anything. Logs name files, extensions and reasons,
never contents.

## Applying changes safely

| Change | Action |
| --- | --- |
| a line added, removed, renamed or re-keyed; dialplan, RTP, Flite, NOTIFY, logger, MOH | the module's reload, only while no `PJSIP/` channel exists; otherwise retried every 15 s |
| TLS cert or key, transport (port, public address, `local_net`), ARI, HTTP, modules, AMI, CDR/CEL | `core restart when convenient`, sent only while no channel exists at all |

The known hazard: reloading `res_pjsip` while the TLS transport was reloadable
rebuilt the listener under connected phones and corrupted pjproject's memory pools
(8 of the 9 Asterisk crashes from Nov 10 to Dec 4, 2026, came the same morning as
such a reload).
So the transport is written with `allow_reload=no`, certificate and transport
changes restart instead, and no reload runs at all while a restart is due. That
last rule also covers the first switch from a FreePBX-era config, where the loaded
transport may still be reloadable.

`core restart when convenient` waits for any channel that appears after it is sent
and never refuses new calls while it waits. The bridge reconnects to ARI by itself
(it allows about 43 s; a restart takes a few seconds).

The applier keeps no state file. It compares each file's last change with
Asterisk's start time (`core show uptime seconds`) and with its own reloads, and it
detects a restart by the start time moving. After a hub restart, files newer than
Asterisk's start are applied again; files Asterisk read at its start are left alone.
A quiet one-minute tick writes nothing and does not run any Asterisk command.

Failure behavior:

- A load error (public address not resolvable, `ARI_PASS` unset or unsafe, cert
  files unreadable) changes no file, so a working line is never dropped because DNS
  failed. Save and Download then show the usual "Couldn't prepare the house-phone
  line" message.
- A certificate that Asterisk could not use (unparseable, or a key from another
  pair) is never installed; the installed pair is kept and the line config is still
  written. An expired certificate is installed with a warning, unless a pair that is
  still valid is already installed.
- Asterisk not running: files are written, the work stays pending, retried every
  30 s; an Asterisk that starts later reads the files and nothing more is done.
- After reloading `res_pjsip` the hub checks `pjsip show endpoints` for every line
  it wrote; a missing one is an error for that line (Download is refused) and is
  retried on the next tick.

Where the hub reacts: Save (`PUT .../ata`), Download and one-tap push (the line
must be in the written config), adapter removal (its login stops working at once),
boot, a confirmed public IP change (`publicIpWatch`, seen twice, no call up), and a
one-minute tick for changes without a hook (a deleted line or household).

## TLS certificate

`SIP_TLS_CERT_FILE` and `SIP_TLS_KEY_FILE` point at the PEM pair, normally the
same Let's Encrypt certificate Caddy keeps for `SIP_PUBLIC_HOST`. The hub reads
them on every tick, checks them (parses, key matches, expiry, the SIP host in the
SAN, self-signed), copies them to `keys/phonehome-sip.{crt,key}` (key 0640,
group `asterisk`) when they changed, and restarts Asterisk when no channel exists.
A renewal therefore reaches Asterisk within a minute of Caddy writing it. This
replaces `sync-phonehome-sip-cert.sh` and its timer on the Proxmox host. Adapters
validate the certificate for DNS names (`P8463`, `P2311`, `P2367` in `ht801.ts`),
so production needs a real CA certificate. A self-signed pair for a raw lab IP
stays known debt (`docs/threat-model.md`), and the hub warns about it.

## RTP port range

`rtp.conf` gets `PHONEHOME_RTP_START`-`PHONEHOME_RTP_END` (default 10000-10200, the
same as `bridged/freepbx/rtp_custom.conf`, checked by a test) and `strictrtp=no`.
Nothing else writes that file. On FreePBX, `rtp_additional.conf` was regenerated
from FreePBX's own default of 10000-20000 on reloads, which left remote phones
silent from Nov 9 to Dec 13, 2026.

## Remote adapters behind NAT

- Signaling: the adapter opens the TLS connection to `SIP_PUBLIC_HOST:5061`
  (re-REGISTER every minute, OPTIONS every 15 s, from `ht801.ts`); Asterisk reuses
  it for qualify and INVITE (`symmetric_transport`, `rewrite_contact`,
  `force_rport`, TCP keepalive on the transport). No inbound port is needed at the
  remote house.
- Contact and Via toward peers outside `local_net` carry the public IPv4
  (`external_signaling_address`, `external_media_address`). They are written as an
  IP, not the hostname: Asterisk resolves names once at load, and the Mothership's
  own DNS may rewrite its public name to a LAN address.
- Media: remote endpoints put the public IPv4 in SDP; `rtp_symmetric` sends audio
  back to where the adapter's packets come from, and `rtp_keepalive=15` holds the
  remote NAT open. The router forwards UDP 10000-10200 to the host.
- The public IPv4 comes from the hub's existing lookup (`resolvePublicMediaIp`: a
  private answer, the LAN rewrite of the public name, is rejected). It is re-read
  only at boot and after `publicIpWatch` confirms a change, so one odd DNS answer
  changes nothing. A change reloads the endpoints and restarts for the transport,
  both only when no call is up.
- Router: forward TCP 5061 and the UDP RTP range straight to the host. The PVE socat
  proxy is not needed. It made every adapter appear to come from the proxy, which
  is what forced the fail2ban trust file and the "Contact is the proxy" workarounds.
- Home adapters reach the same name through split-horizon DNS or hairpin NAT and get
  the LAN address in SDP, as on FreePBX.

## HT801 provisioning

Unchanged. `ht801.ts` writes `SIP_PUBLIC_HOST:5061` (or the stored LAN IP for the
host household), SIP over TLS (`P130=2`) and SRTP forced (`P183=2`). The hub
generates the secret and now also writes it into Asterisk, so Save, Download and
one-tap push wait until the line is in the written config instead of asking
FreePBX. Remote reboot sends `pjsip send notify phonehome-reboot endpoint <ext>`
through the CLI, as `freepbx-syncd` does. The TLS port stays 5061 because the
provisioning writes it.

## FreePBX pieces embedded mode does not need

| FreePBX path | Embedded mode |
| --- | --- |
| FreePBX VM/LXC, MariaDB, fwconsole | plain Asterisk 22 on the hub host |
| `phonehome-freepbx-syncd` (HTTP 8797 + token) and `phonehome-set-sip-secret` (MySQL `sip` rows, `*_custom_post.conf`, `fwconsole reload`) | the hub writes `pjsip_phonehome_lines.conf` and reloads one module |
| `bridged/freepbx` overlay deploy (`freepbx-overlay.mjs`, the FreePBX step of `proxmox-rsync.sh`) | the hub renders the same dialplan, Flite and NOTIFY files |
| RTP pinning in `rtp_additional.conf` and `kvstore_Sipsettings` | `rtp.conf` written directly |
| `phonehome-sip-lanonly` (nftables drop of UDP 5060) | no UDP transport exists; nothing listens on 5060 |
| PVE socat SIP TLS proxy, fail2ban `ignoreip` for it | forward TCP 5061 to the host |
| `sync-phonehome-sip-cert.sh` + timer (`pct push`, `core restart now`) | the hub installs the pair and restarts when no channel exists |
| `logger_logfiles_custom.conf` | generated `logger.conf` |

Still needed, or not covered yet:

- `phonehome-media-cache-clean`: Asterisk still caches the bridge's media; run the
  cleaner and its timer on the host (privacy). The all-in-one image should run it
  from the hub instead.
- `phonehome-watch` checks assume FreePBX container ids; an embedded variant is
  needed.
- `/sip-status` contact evidence: AMI is off, so the bridge uses ARI endpoint state
  with qualify on the AOR (as on FreePBX today). A loopback-only AMI user for the
  bridge is a later option.
- Installing and supervising Asterisk, and rotating `/var/log/asterisk/full` and
  `security`, are the host's job (the distro or Sangoma packages ship a logrotate
  file).
- The admin panel still labels the field "FreePBX sync"; the API also reports
  `sip_mode`.
- IPv4 only: the transport binds `0.0.0.0:5061`.
- Moving an existing FreePBX Mothership to embedded mode (the secrets stay in the
  hub's DB; port forwards and the certificate move) has not been done or tested.

## Findings while building this

1. `bridged/freepbx/sip_notify_custom.conf` has `Event=>check-sync;reboot=true`. An
   unescaped `;` starts a comment in Asterisk config, so Asterisk reads
   `Event=>check-sync`: the live "Reboot adapter" button sends a plain check-sync,
   and the HT801 restarts only because check-sync re-provisions it. Embedded mode
   reproduces exactly what FreePBX sends. Sending `reboot=true` would need `\;` and a
   test on a real HT801.
2. The rig's self-signed SIP certificate (CN 10.0.4.27) expired on 2026-12-17. The
   rig still works because baresip does not validate it. The first version of this
   code refused expired certificates and blocked every line update with them; it now
   installs them with a warning.
3. Asterisk on the rig logs "No music on hold classes configured": the rig's
   `/var/lib/asterisk/moh` is empty. The hub left the hand-made `musiconhold.conf`
   in place (same content), so this is not new; the all-in-one image should ship
   hold audio or drop the class.
4. The first switch from another config restarts Asterisk once. A bridge that is
   starting at that moment fails its first ARI connect and exits, as it does
   whenever Asterisk is down at its start; systemd and Docker restart it, the rig's
   `start.sh` does not. Later starts read the generated config and do not restart.

## Rig proof (CT 999, isolated)

Run 2026-12-23 on CT 999 (Asterisk 22.12, Node 22.24, fake TLS/SRTP house phone
in baresip), with `/etc/asterisk` written entirely by the hub. The hand-made config
was backed up to `/root/rig/asterisk-handmade-20261223/` and restored afterwards
(byte-identical). Runtime code is the same as the baseline's apart from this change
(no server, bridge or web difference between `e5df9e6` and this branch's base).

Harness change: the hub now generates each line's SIP password and writes it into
Asterisk, so the fake phone can no longer use a fixed password. After creating the
line, `ring.mjs` and `call.mjs` take the password from the adapter config the hub
hands out (`P34`), as a real HT801 does, and restart baresip with it. `call.mjs`'s
final error-count `grep` was also made to tolerate zero matches (it exited 1 once
the wizard errors were gone and crashed the script after its calls had passed).
Copies: `/root/rig/mac-scripts-embedded/` on CT 999.

Full suite, code `7cf6095`:

| Scenario | Baseline (`e5df9e6`, hand-made config) | Embedded (generated config) |
| --- | --- | --- |
| ring | pass | 6/6 audio both ways; tap to ringing median 408 ms (393-988) |
| late candidates | pass | 3/3; median 52 ms |
| instant pickup | 1 audio failure in 9 (known flake) | 3/3 |
| handset hangs up | pass | 3/3; app told in 2-67 ms; no legs left |
| no answer | pass | 1/1; rung once; "They didn't pick up" after 40.7 s; no legs left |
| cancel at 150 ms / at offer / 1000 ms / 3000 ms | pass | 2/2, 3/3, 2/2, 2/2; handset stopped 5-16 ms after End |
| app to app | pass | audio both ways 4/4; "other app still shows the call" once (see below) |
| both ways (`call.mjs`) | pass | 6/6 calls passed, sustained both ways; rerun with the fixed summary: all passed, bridge exceptions 0, channels left 0, SIP/RTP/SRTP errors 0 |
| redial 300 ms after End | pass | 3/3 audio both ways; phone rang 1.4-3.4 s later through the originate retry |
| phone off the hook | pass | 2/2; app told after 3.5-3.9 s; no exceptions |

App to app is softphone to softphone through hub signaling and never touches
Asterisk. Its check that the second app has cleared its call screen 800 ms after End
failed in 3 of 12 rounds on the embedded config (1, 2 and 0 in three runs; audio
passed in all 12) and in 1 of 12 on the restored baseline: an existing flake, not
caused by this change.

After the suite, on the final code (`753df91`):

- ring: 3/3, median 403 ms.
- API checks (`api-checks.mjs`), 8/8: Save and GET report embedded mode; the
  adapter config forces TLS and SRTP; Asterisk holds exactly the secret the adapter
  received, in a 0640 root:asterisk file; the phone registers; adapter status online;
  remote reboot sent through Asterisk; removing the adapter removes its endpoint and
  secret.
- Certificate renewal: the source pair was replaced in place, as Caddy does. Within
  the one-minute tick the hub installed it and asked for a restart with no channel
  up; Asterisk came back serving the new certificate, nothing reloaded `res_pjsip`,
  and the bridge reconnected by itself. Calls through that bridge, without
  restarting the rig: 4/4 passed both ways, no errors.

Restored baseline afterwards: ring 3/3 (median 408 ms), app to app 11/12 (the same
screen check once).

## Milestone 2: an all-in-one image

What it needs:

- An image with Asterisk 22 and `app_flite` (the `asterisk22` and
  `asterisk22-flite` packages from the FreePBX/Sangoma Debian 12 repository that the
  rig uses, or a source build), Node 22, the hub, the bridge and Piper.
- One supervisor that runs Asterisk (`asterisk -f -U asterisk -G asterisk`), the hub
  and the bridge and restarts any that exits (`deploy/phonehome-supervisor.mjs` can
  grow this).
- A `render` step at container start that writes the config before Asterisk's
  first start, using the same module, so first boot never restarts Asterisk.
- Host networking: TCP 5061, UDP 10000-10200, the bridge's ExternalMedia ports and
  TURN. Publishing 200 UDP ports through Docker's port mapping is heavy (one proxy
  process per port by default); host networking is the usual choice for VoIP
  containers on Unraid, TrueNAS and Home Assistant.
- The certificate from Caddy in the image or a mounted Let's Encrypt pair
  (`SIP_TLS_CERT_FILE`).
- The media cache cleaner and Asterisk log rotation run by the hub or supervisor
  (no systemd timers in a container).
- Watch checks for embedded mode: TLS listener up, one endpoint per line, RTP range,
  cache cleaner.
- A FreePBX-to-embedded migration path for existing Motherships.
- Licensing (needs the legal review in `docs/commercial-legal-review.md`):
  Asterisk is GPLv2. Shipping it beside proprietary PhoneHome in one image is
  generally treated as aggregation of separate programs that talk over ARI, HTTP
  and the CLI, but the image must offer Asterisk's source. The Mac App Store's terms
  are widely held to conflict with GPLv2 (VLC was pulled over this in 2011), so a
  Mac App Store build of the desktop Mothership should not contain Asterisk.

What it unlocks: every catalog that installs one container or one compose app can
then offer house phones, not only softphones. The repo already has entries that
today ship hub + bridge with FreePBX external: the Unraid Community Applications
template (`deploy/unraid/phonehome-mothership.xml`), the Home Assistant add-on
(`haos/phonehome`), the Proxmox VE community script
(`deploy/community-scripts/phonehome.sh`) and `ghcr.io/trevlars/phonehome-mothership`.
Further catalogs that install one container or compose app: TrueNAS SCALE apps,
CasaOS/ZimaOS, Umbrel, Synology Container Manager, Runtipi and Cosmos.
