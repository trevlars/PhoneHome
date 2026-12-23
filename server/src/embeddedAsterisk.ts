/**
 * Embedded Asterisk: PhoneHome writes and maintains the Asterisk configuration
 * for its own adapter lines, so a Mothership needs no FreePBX, no
 * freepbx-syncd, no phonehome-set-sip-secret and no bridged/freepbx overlay
 * deploy. Off unless PHONEHOME_SIP_MODE=embedded; FreePBX installs behave
 * exactly as before. Design and hazards: docs/embedded-asterisk.md.
 *
 * Two halves:
 *  - Pure renderers: adapter lines + site settings -> Asterisk config text.
 *    Only SIP TLS exists (no UDP/TCP transport), every endpoint forces SRTP
 *    (media_encryption=sdes, not optimistic), and the dialplan is the same
 *    bridged/freepbx/extensions_custom.conf the FreePBX overlay installs.
 *  - The applier: writes files that changed, then makes Asterisk load them.
 *    Endpoint/dialplan files get a narrow module reload, only while no SIP call
 *    leg is up. The TLS transport and certificate are never reloaded
 *    (allow_reload=no): reloading res_pjsip after a cert change corrupted
 *    pjproject in production (8 of the 9 crashes from Nov 10 to Dec 4 2026 came
 *    the same morning as such a reload). Those changes restart Asterisk
 *    instead, and only when no channel exists.
 *
 * Never logs file contents: the lines file and ari.conf hold secrets.
 */

import { execFile } from "node:child_process";
import { X509Certificate, createHash, createPrivateKey } from "node:crypto";
import dgram from "node:dgram";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type EmbeddedLineMode = "lan" | "remote";

/** One adapter line, as the hub's database knows it. */
export type EmbeddedLine = {
  ext: string;
  secret: string;
  displayName?: string | null;
  /** Same decision FreePBX sync makes (`ataFreepbxSyncMode`). */
  mode: EmbeddedLineMode;
};

export type EmbeddedSite = {
  /** SIP TLS port. HT801 provisioning writes host:5061 (`HT801_SIP_TLS_PORT`). */
  tlsPort: number;
  /** Paths Asterisk reads (inside the config dir's keys/). */
  certFile: string;
  keyFile: string;
  /** This host's LAN IPv4: SDP address for adapters on the Mothership's own LAN. */
  lanMediaIp: string | null;
  /** Public IPv4 for remote adapters' SDP and the transport's external addresses. */
  publicIp: string | null;
  /** Peers inside these get local addresses; only written with a public IP. */
  localNets: string[];
  rtpStart: number;
  rtpEnd: number;
  ari: { user: string; password: string; bindAddr: string; port: number };
};

/** Dialplan, Flite and NOTIFY sources shared with the FreePBX overlay. */
export type EmbeddedSources = {
  dialplan: string;
  flite: string;
  notify: string;
};

export type ApplyKind = { kind: "reload"; command: string } | { kind: "restart" };

export type RenderedFile = {
  /** Path relative to the Asterisk config dir. */
  name: string;
  text: string;
  apply: ApplyKind;
  /** Holds a password: 0640 instead of 0644. */
  secret: boolean;
};

export type SkippedLine = { ext: string; reason: string };

export const LINES_FILE = "pjsip_phonehome_lines.conf";
export const TRANSPORT_NAME = "phonehome-tls";
export const CERT_NAME = "keys/phonehome-sip.crt";
export const KEY_NAME = "keys/phonehome-sip.key";
export const DEFAULT_RTP_START = 10000;
export const DEFAULT_RTP_END = 10200;
export const DEFAULT_TLS_PORT = 5061;

/** Reload order: the endpoints go last, after everything they may use. */
const RELOAD_ORDER = [
  "logger.conf",
  "rtp.conf",
  "musiconhold.conf",
  "flite.conf",
  "pjsip_notify.conf",
  "extensions.conf",
  LINES_FILE,
];

const EXT_RE = /^\d{2,8}$/;
/** Generated secrets are letters + digits. Nothing here can end a value or start a comment. */
const SECRET_RE = /^[A-Za-z0-9._~!@%^*+=-]{8,128}$/;
const ARI_USER_RE = /^[A-Za-z0-9_-]{1,32}$/;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const CIDR_RE = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/;

export function embeddedAsteriskEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.PHONEHOME_SIP_MODE || "").trim().toLowerCase() === "embedded";
}

export function isIpv4(s: string | null | undefined): boolean {
  const m = IPV4_RE.exec(String(s || "").trim());
  return Boolean(m && m.slice(1).every((p) => Number(p) <= 255));
}

export function isPrivateIpv4(s: string | null | undefined): boolean {
  const m = IPV4_RE.exec(String(s || "").trim());
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (m.slice(1).some((p) => Number(p) > 255)) return false;
  return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

/** "192.168.1.42/22" -> "192.168.0.0/22". Null for anything that is not IPv4 CIDR. */
export function cidrNetwork(cidr: string): string | null {
  const m = CIDR_RE.exec(String(cidr || "").trim());
  if (!m || !isIpv4(m[1]!)) return null;
  const bits = Number(m[2]);
  if (bits < 0 || bits > 32) return null;
  const n = m[1]!.split(".").reduce((acc, p) => (acc << 8) + Number(p), 0) >>> 0;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  const net = (n & mask) >>> 0;
  return `${[24, 16, 8, 0].map((s) => (net >>> s) & 255).join(".")}/${bits}`;
}

export function isConfigSafeSecret(secret: string | null | undefined): boolean {
  return SECRET_RE.test(String(secret ?? ""));
}

/**
 * A value that cannot break out of its config line: no control characters,
 * no `;` (comment), no quotes or backslash, no surrounding space.
 */
export function isConfigSafeValue(value: string | null | undefined, minLength = 1): boolean {
  const v = String(value ?? "");
  if (v.length < minLength || v.length > 256) return false;
  if (v !== v.trim()) return false;
  return !/[\u0000-\u001f\u007f-\u009f\u2028\u2029;"'\\]/.test(v);
}

/**
 * Caller ID name for the endpoint. Parents type these, so strip anything that
 * could end the value or inject config: control characters (including
 * Unicode line separators), quotes, backslash, `;`, `<>`, `[]`, `=`.
 */
export function sanitizeCallerIdName(raw: string | null | undefined, ext: string): string {
  const cleaned = String(raw ?? "")
    .normalize("NFKC")
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ")
    .replace(/["\\;<>[\]=]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40)
    .trim();
  return cleaned || `PhoneHome ${ext}`;
}

function header(source?: string): string {
  return [
    "; Generated by PhoneHome (PHONEHOME_SIP_MODE=embedded). The hub rewrites this",
    "; file whenever its lines or settings change, so edits here are lost.",
    ...(source ? [`; Source: ${source}`] : []),
    "; See docs/embedded-asterisk.md.",
  ].join("\n");
}

function sortExt(a: string, b: string): number {
  return a.length - b.length || a.localeCompare(b);
}

/**
 * Endpoint + AOR + auth for every adapter line.
 *
 * Shape: the rig's hand-made 2001 (passes the full call suite) plus what
 * phonehome-set-sip-secret writes on FreePBX. No `transport=`: pinning it made
 * qualify/INVITE open new TLS sockets instead of reusing the adapter's own
 * connection (Contacts stuck Unavail). Caller ID is pinned to the line
 * (`trust_id_inbound=no`), so an adapter cannot claim another line's number.
 */
export function renderLinesConf(
  lines: EmbeddedLine[],
  site: Pick<EmbeddedSite, "lanMediaIp" | "publicIp">
): { text: string; included: EmbeddedLine[]; skipped: SkippedLine[] } {
  const included: EmbeddedLine[] = [];
  const skipped: SkippedLine[] = [];
  const seen = new Set<string>();
  const blocks: string[] = [];
  for (const line of [...lines].sort((a, b) => sortExt(String(a.ext), String(b.ext)))) {
    const ext = String(line.ext ?? "").trim();
    if (!EXT_RE.test(ext)) {
      skipped.push({ ext, reason: "extension must be 2-8 digits" });
      continue;
    }
    if (seen.has(ext)) {
      skipped.push({ ext, reason: "duplicate extension" });
      continue;
    }
    if (!isConfigSafeSecret(line.secret)) {
      skipped.push({
        ext,
        reason: "SIP secret is shorter than 8 characters or has characters Asterisk config cannot hold",
      });
      continue;
    }
    const lan = line.mode === "lan";
    const media = lan ? site.lanMediaIp : site.publicIp;
    if (!media || !isIpv4(media)) {
      skipped.push({
        ext,
        reason: lan ? "no LAN media address for a home adapter" : "no public media address for a remote adapter",
      });
      continue;
    }
    seen.add(ext);
    included.push({ ...line, ext });
    const name = sanitizeCallerIdName(line.displayName, ext);
    blocks.push(
      [
        lan
          ? `; PhoneHome line ${ext} (home: adapter on this Mothership's LAN)`
          : `; PhoneHome line ${ext} (remote: adapter in another house)`,
        `[${ext}]`,
        "type=endpoint",
        `aors=${ext}`,
        `auth=${ext}-auth`,
        // HT801 challenges check-sync/reboot NOTIFY with 401; this answers it.
        `outbound_auth=${ext}-auth`,
        `callerid="${name}" <${ext}>`,
        "context=from-internal",
        "disallow=all",
        "allow=ulaw,alaw",
        "dtmf_mode=rfc4733",
        // Privacy pillar: SRTP is mandatory, never negotiated down to RTP.
        "media_encryption=sdes",
        "media_encryption_optimistic=no",
        "rewrite_contact=yes",
        "force_rport=yes",
        "rtp_symmetric=yes",
        "direct_media=no",
        `media_address=${media}`,
        ...(lan ? ["bind_rtp_to_media_address=yes"] : []),
        "rtp_keepalive=15",
        "rtp_timeout=30",
        "rtp_timeout_hold=300",
        "send_pai=yes",
        "trust_id_inbound=no",
        "allow_subscribe=no",
        "allow_transfer=no",
        "timers=yes",
        "",
        `[${ext}]`,
        "type=aor",
        // One Contact: Avail+Unavail twins made Dial hit the dead one.
        "max_contacts=1",
        "remove_existing=yes",
        "remove_unavailable=yes",
        "qualify_frequency=60",
        "qualify_timeout=8.0",
        "",
        `[${ext}-auth]`,
        "type=auth",
        "auth_type=userpass",
        `username=${ext}`,
        `password=${line.secret}`,
      ].join("\n")
    );
  }
  const text = [
    header(),
    "; One endpoint, AOR and auth per PhoneHome adapter line. This file holds the",
    "; lines' SIP passwords: keep it 0640, readable by Asterisk only.",
    ...blocks.map((b) => `\n${b}`),
    "",
  ].join("\n");
  return { text, included, skipped };
}

/**
 * Global settings and the only transport: SIP over TLS. No UDP or TCP
 * transport exists, so nothing answers cleartext SIP (docs/privacy-security.md).
 */
export function renderPjsipConf(site: EmbeddedSite): string {
  const external = site.publicIp
    ? [
        // An IP, not the hostname: Asterisk resolves names once at load, and the
        // Mothership's own DNS may rewrite its public name to a LAN address.
        `external_media_address=${site.publicIp}`,
        `external_signaling_address=${site.publicIp}`,
        `external_signaling_port=${site.tlsPort}`,
        ...site.localNets.map((n) => `local_net=${n}`),
      ]
    : [];
  return [
    header(),
    "",
    "[global]",
    "type=global",
    "user_agent=PhoneHome",
    "",
    `[${TRANSPORT_NAME}]`,
    "type=transport",
    "protocol=tls",
    `bind=0.0.0.0:${site.tlsPort}`,
    `cert_file=${site.certFile}`,
    `priv_key_file=${site.keyFile}`,
    "method=tlsv1_2",
    // Never rebuild the TLS listener under connected phones: a res_pjsip reload
    // with a reloadable transport corrupted pjproject's memory pools in
    // production. Certificate or address changes restart Asterisk instead.
    "allow_reload=no",
    // Reuse the adapter's own TLS connection for qualify and INVITE.
    "symmetric_transport=yes",
    "tcp_keepalive_enable=yes",
    "tcp_keepalive_idle_time=15",
    "tcp_keepalive_interval_time=10",
    "tcp_keepalive_probe_count=3",
    ...external,
    "",
    `#include "${LINES_FILE}"`,
    "",
  ].join("\n");
}

/**
 * The FreePBX overlay's dialplan, under a [from-internal] that holds nothing
 * else. Adapter endpoints use context=from-internal, so only PhoneHome routes
 * exist: a raw SIP extension can never ring another phone directly.
 */
export function renderExtensionsConf(dialplan: string): string {
  return [
    header("bridged/freepbx/extensions_custom.conf"),
    "",
    "[general]",
    "static=yes",
    "writeprotect=yes",
    "clearglobalvars=no",
    "",
    "[globals]",
    "",
    "[from-internal]",
    "include => from-internal-custom",
    "",
    String(dialplan).replace(/\s+$/, ""),
    "",
  ].join("\n");
}

export function renderRtpConf(site: Pick<EmbeddedSite, "rtpStart" | "rtpEnd">): string {
  return [
    header(),
    "; Must match the router's UDP forward to this host. A wider range means some",
    "; calls ring and then have no audio (remote phones, Nov 9 - Dec 13 2026).",
    "[general]",
    `rtpstart=${site.rtpStart}`,
    `rtpend=${site.rtpEnd}`,
    "strictrtp=no",
    "",
  ].join("\n");
}

export function renderHttpConf(site: Pick<EmbeddedSite, "ari">): string {
  return [
    header(),
    "; ARI for the PhoneHome bridge, which runs on this host. Loopback by default.",
    "[general]",
    "enabled=yes",
    `bindaddr=${site.ari.bindAddr}`,
    `bindport=${site.ari.port}`,
    "",
  ].join("\n");
}

export function renderAriConf(site: Pick<EmbeddedSite, "ari">): string {
  return [
    header(),
    "; The bridge's ARI login (ARI_USER / ARI_PASS). Holds a password: 0640.",
    "[general]",
    "enabled=yes",
    "pretty=no",
    "websocket_write_timeout=100",
    "",
    `[${site.ari.user}]`,
    "type=user",
    "read_only=no",
    `password=${site.ari.password}`,
    "password_format=plain",
    "",
  ].join("\n");
}

export function renderModulesConf(): string {
  return [
    header(),
    "[modules]",
    "autoload=yes",
    "; Listeners and channel drivers PhoneHome never uses: adapters reach Asterisk",
    "; through chan_pjsip over TLS only.",
    "noload => chan_dahdi.so",
    "noload => chan_ooh323.so",
    "noload => chan_iax2.so",
    "noload => chan_unistim.so",
    "noload => chan_motif.so",
    "noload => chan_skinny.so",
    "noload => chan_mgcp.so",
    "noload => chan_console.so",
    "noload => res_xmpp.so",
    "noload => pbx_dundi.so",
    "; Only extensions.conf (generated) holds dialplan.",
    "noload => pbx_ael.so",
    "noload => pbx_lua.so",
    "noload => pbx_realtime.so",
    "; FreePBX-era modules: res_digium_phone crashed Asterisk mid-reload (Oct 4).",
    "noload => res_digium_phone.so",
    "noload => res_odbc.so",
    "noload => res_config_odbc.so",
    "noload => cdr_odbc.so",
    "noload => cdr_adaptive_odbc.so",
    "noload => cel_odbc.so",
    "noload => res_phoneprov.so",
    "noload => res_pjsip_phoneprov_provider.so",
    "noload => res_hep.so",
    "noload => res_hep_pjsip.so",
    "noload => res_hep_rtcp.so",
    "; Unused: the pjsip config wizard (it logs an error on every res_pjsip reload",
    "; when pjsip_wizard.conf is absent) and STIR/SHAKEN (PSTN caller ID attestation).",
    "noload => res_pjsip_config_wizard.so",
    "noload => res_pjsip_stir_shaken.so",
    "noload => res_stir_shaken.so",
    "; SIP message logging/history print SDP crypto lines (SRTP keys). Privacy",
    "; pillar: keep `pjsip set logger` impossible on this host.",
    "noload => res_pjsip_logger.so",
    "noload => res_pjsip_history.so",
    "",
  ].join("\n");
}

export function renderLoggerConf(): string {
  return [
    header(),
    "[general]",
    "dateformat=%F %T.%3q",
    "",
    "[logfiles]",
    "; Call-path evidence: verbose(3) shows bridge types and SRTP failures. It never",
    "; holds SIP passwords, SDP crypto lines or SRTP keys.",
    "full => verbose(3),notice,warning,error",
    "; Failed sign-ins, for an optional fail2ban jail.",
    "security => security",
    "console => notice,warning,error",
    "",
  ].join("\n");
}

export function renderMusicOnHoldConf(): string {
  return [header(), "[general]", "", "[default]", "mode=files", "directory=moh", ""].join("\n");
}

/** AMI off: nothing listens on 5038. */
export function renderManagerConf(): string {
  return [header(), "[general]", "enabled=no", ""].join("\n");
}

/** PhoneHome keeps its own call log; Asterisk keeps no second record of who called whom. */
export function renderCdrConf(): string {
  return [header(), "; Data minimization: no Asterisk call records.", "[general]", "enable=no", ""].join("\n");
}

export function renderCelConf(): string {
  return [header(), "; Data minimization: no Asterisk channel event records.", "[general]", "enable=no", ""].join("\n");
}

export function renderFromSource(source: string, text: string): string {
  return [header(source), normalizeAsteriskConf(text), ""].join("\n");
}

/** Drop an Asterisk `;` comment. `\;` is a literal semicolon, not a comment. */
function stripAsteriskComment(line: string): string {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\") {
      i++;
      continue;
    }
    if (line[i] === ";") return line.slice(0, i);
  }
  return line;
}

/** What Asterisk reads: no comments, no trailing space, no blank lines. */
export function normalizeAsteriskConf(text: string): string {
  return String(text)
    .split(/\r?\n/)
    .map((line) => stripAsteriskComment(line).replace(/\s+$/, ""))
    .filter((line) => line.trim() !== "")
    .join("\n");
}

/** Every file the hub owns in embedded mode, except the certificate pair. */
export function renderEmbeddedAsteriskFiles(input: {
  lines: EmbeddedLine[];
  site: EmbeddedSite;
  sources: EmbeddedSources;
}): { files: RenderedFile[]; included: EmbeddedLine[]; skipped: SkippedLine[] } {
  const { site, sources } = input;
  const lines = renderLinesConf(input.lines, site);
  const reload = (command: string): ApplyKind => ({ kind: "reload", command });
  const restart: ApplyKind = { kind: "restart" };
  const files: RenderedFile[] = [
    // The include must exist before pjsip.conf names it.
    { name: LINES_FILE, text: lines.text, apply: reload("module reload res_pjsip.so"), secret: true },
    { name: "pjsip.conf", text: renderPjsipConf(site), apply: restart, secret: false },
    { name: "extensions.conf", text: renderExtensionsConf(sources.dialplan), apply: reload("dialplan reload"), secret: false },
    { name: "rtp.conf", text: renderRtpConf(site), apply: reload("module reload res_rtp_asterisk.so"), secret: false },
    {
      name: "pjsip_notify.conf",
      text: renderFromSource("bridged/freepbx/sip_notify_custom.conf", sources.notify),
      apply: reload("module reload res_pjsip_notify.so"),
      secret: false,
    },
    {
      name: "flite.conf",
      text: renderFromSource("bridged/freepbx/flite.conf", sources.flite),
      apply: reload("module reload app_flite.so"),
      secret: false,
    },
    { name: "musiconhold.conf", text: renderMusicOnHoldConf(), apply: reload("moh reload"), secret: false },
    { name: "logger.conf", text: renderLoggerConf(), apply: reload("logger reload"), secret: false },
    { name: "ari.conf", text: renderAriConf(site), apply: restart, secret: true },
    { name: "http.conf", text: renderHttpConf(site), apply: restart, secret: false },
    { name: "modules.conf", text: renderModulesConf(), apply: restart, secret: false },
    { name: "manager.conf", text: renderManagerConf(), apply: restart, secret: false },
    { name: "cdr.conf", text: renderCdrConf(), apply: restart, secret: false },
    { name: "cel.conf", text: renderCelConf(), apply: restart, secret: false },
  ];
  return { files, included: lines.included, skipped: lines.skipped };
}

// ---------------------------------------------------------------------------
// Site settings from the environment
// ---------------------------------------------------------------------------

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** The overlay files the FreePBX deploy installs; embedded mode reads the same ones. */
export function loadEmbeddedSources(root = ROOT): EmbeddedSources {
  const dir = path.join(root, "bridged", "freepbx");
  return {
    dialplan: fs.readFileSync(path.join(dir, "extensions_custom.conf"), "utf8"),
    flite: fs.readFileSync(path.join(dir, "flite.conf"), "utf8"),
    notify: fs.readFileSync(path.join(dir, "sip_notify_custom.conf"), "utf8"),
  };
}

export function asteriskConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return String(env.PHONEHOME_ASTERISK_CONFIG_DIR || "/etc/asterisk").trim() || "/etc/asterisk";
}

/** Source address the kernel picks for the default route (no packet is sent). */
export function defaultRouteSourceIp(): Promise<string | null> {
  return new Promise((resolve) => {
    const sock = dgram.createSocket("udp4");
    const done = (ip: string | null) => {
      try {
        sock.close();
      } catch {
        /* already closed */
      }
      resolve(ip);
    };
    sock.on("error", () => done(null));
    try {
      sock.connect(53, "1.1.1.1", () => {
        try {
          done(sock.address().address);
        } catch {
          done(null);
        }
      });
    } catch {
      done(null);
    }
  });
}

/** The interface network that holds `ip`, e.g. 192.168.1.0/24. */
export function lanNetworkFor(
  ip: string,
  interfaces: ReturnType<typeof os.networkInterfaces> = os.networkInterfaces()
): string | null {
  for (const list of Object.values(interfaces)) {
    for (const a of list || []) {
      if (a.family === "IPv4" && a.address === ip && a.cidr) return cidrNetwork(a.cidr);
    }
  }
  return null;
}

export async function resolveLanMediaIp(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const forced = String(env.PHONEHOME_LAN_MEDIA_IP || "").trim();
  if (forced) return isPrivateIpv4(forced) && !forced.startsWith("127.") ? forced : null;
  const ip = await defaultRouteSourceIp();
  if (ip && isPrivateIpv4(ip) && !ip.startsWith("127.")) return ip;
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === "IPv4" && !a.internal && isPrivateIpv4(a.address)) return a.address;
    }
  }
  return null;
}

function intEnv(raw: string | undefined, fallback: number): number {
  const n = Number(String(raw ?? "").trim());
  return Number.isInteger(n) && String(raw ?? "").trim() !== "" ? n : fallback;
}

/**
 * Everything but the addresses that need lookups. Throws with a message an
 * operator can act on; nothing is written until this passes.
 */
export function embeddedStaticSite(env: NodeJS.ProcessEnv = process.env): Omit<EmbeddedSite, "lanMediaIp" | "publicIp" | "localNets"> {
  const configDir = asteriskConfigDir(env);
  const rtpStart = intEnv(env.PHONEHOME_RTP_START, DEFAULT_RTP_START);
  const rtpEnd = intEnv(env.PHONEHOME_RTP_END, DEFAULT_RTP_END);
  if (!(rtpStart >= 1024 && rtpEnd <= 65535 && rtpStart < rtpEnd)) {
    throw new Error(`PHONEHOME_RTP_START/END must be a range inside 1024-65535 (got ${rtpStart}-${rtpEnd})`);
  }
  const user = String(env.ARI_USER || "phonehome").trim();
  const password = String(env.ARI_PASS || "");
  if (!ARI_USER_RE.test(user)) throw new Error("ARI_USER must be 1-32 letters, digits, - or _");
  if (!isConfigSafeValue(password, 8)) {
    throw new Error(
      "ARI_PASS must be set (8+ characters, no spaces, quotes, backslash or ;): the hub writes it into ari.conf for the bridge"
    );
  }
  let port = 8088;
  try {
    const u = new URL(String(env.ARI_URL || "http://127.0.0.1:8088"));
    if (u.port) port = Number(u.port);
  } catch {
    /* default */
  }
  port = intEnv(env.PHONEHOME_ARI_PORT, port);
  const bindAddr = String(env.PHONEHOME_ARI_BIND || "127.0.0.1").trim();
  if (!isIpv4(bindAddr)) throw new Error("PHONEHOME_ARI_BIND must be an IPv4 address");
  return {
    tlsPort: DEFAULT_TLS_PORT,
    certFile: path.join(configDir, CERT_NAME),
    keyFile: path.join(configDir, KEY_NAME),
    rtpStart,
    rtpEnd,
    ari: { user, password, bindAddr, port },
  };
}

/** local_net list: PHONEHOME_SIP_LOCAL_NET, else the LAN interface's network. */
export function embeddedLocalNets(env: NodeJS.ProcessEnv, lanMediaIp: string | null): string[] {
  const raw = String(env.PHONEHOME_SIP_LOCAL_NET || "").trim();
  const nets = raw
    ? raw.split(/[\s,]+/).filter(Boolean)
    : [lanMediaIp ? lanNetworkFor(lanMediaIp) : null].filter((n): n is string => Boolean(n));
  for (const n of nets) {
    if (!cidrNetwork(n)) throw new Error(`PHONEHOME_SIP_LOCAL_NET entry is not IPv4 CIDR: ${n}`);
  }
  return [...new Set([...nets, "127.0.0.0/8"])];
}

// ---------------------------------------------------------------------------
// Certificate
// ---------------------------------------------------------------------------

/**
 * ok:false means Asterisk could not use the pair at all (the TLS transport would
 * not start, taking every adapter down). Expiry is reported, not refused: an
 * expired pair still serves adapters that skip validation, and refusing it
 * would change nothing for the ones that validate.
 */
export type CertCheck = { ok: true; expired: boolean; warnings: string[] } | { ok: false; error: string };

/** Parse, match key to cert, check dates and (warn-only) the SIP hostname. */
export function checkSipTlsCert(certPem: string, keyPem: string, opts: { host?: string | null; now?: number } = {}): CertCheck {
  let cert: X509Certificate;
  try {
    cert = new X509Certificate(certPem);
  } catch {
    return { ok: false, error: "SIP TLS certificate is not a PEM certificate" };
  }
  try {
    if (!cert.checkPrivateKey(createPrivateKey(keyPem))) {
      return { ok: false, error: "SIP TLS key does not belong to the certificate" };
    }
  } catch {
    return { ok: false, error: "SIP TLS key is not a PEM private key" };
  }
  const now = opts.now ?? Date.now();
  const warnings: string[] = [];
  const notAfter = Date.parse(cert.validTo);
  const expired = Number.isFinite(notAfter) && notAfter < now;
  if (expired) {
    warnings.push(`SIP TLS certificate expired ${cert.validTo}; adapters that validate it will not register`);
  } else if (Number.isFinite(notAfter) && notAfter - now < 14 * 86_400_000) {
    warnings.push(`SIP TLS certificate expires soon (${cert.validTo})`);
  }
  const host = String(opts.host || "").trim();
  if (host && !isIpv4(host) && !cert.checkHost(host)) {
    warnings.push(`SIP TLS certificate does not name ${host}; adapters that validate it will not register`);
  }
  if (cert.issuer === cert.subject) {
    warnings.push("SIP TLS certificate is self-signed (known debt: adapters must skip validation)");
  }
  return { ok: true, expired, warnings };
}

// ---------------------------------------------------------------------------
// Asterisk CLI
// ---------------------------------------------------------------------------

export type CliResult = { ok: boolean; out: string; error?: string };
export type AsteriskCli = (command: string, timeoutMs?: number) => Promise<CliResult>;

/** `asterisk -rx <command>`. PHONEHOME_ASTERISK_CLI may add a prefix, e.g. `sudo -n asterisk`. */
export function asteriskCliFromEnv(env: NodeJS.ProcessEnv = process.env): AsteriskCli {
  const parts = String(env.PHONEHOME_ASTERISK_CLI || "asterisk").trim().split(/\s+/).filter(Boolean);
  const bin = parts[0] || "asterisk";
  const prefix = parts.slice(1);
  return (command, timeoutMs = 10_000) =>
    new Promise((resolve) => {
      execFile(bin, [...prefix, "-rx", command], { timeout: timeoutMs, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
        const out = String(stdout || "");
        if (err) {
          resolve({ ok: false, out, error: String(stderr || err.message || "asterisk CLI failed").trim().slice(0, 200) });
          return;
        }
        if (/Unable to connect to remote asterisk/i.test(out)) {
          resolve({ ok: false, out, error: "Asterisk is not running (no control socket)" });
          return;
        }
        resolve({ ok: true, out });
      });
    });
}

export function parseUptime(out: string): { uptimeSec: number; lastReloadSec: number | null } | null {
  const up = /System uptime:\s*(\d+)/i.exec(out);
  if (!up) return null;
  const rl = /Last reload:\s*(\d+)/i.exec(out);
  return { uptimeSec: Number(up[1]), lastReloadSec: rl ? Number(rl[1]) : null };
}

/** Channel names from `core show channels concise`. */
export function parseConciseChannels(out: string): string[] {
  return String(out)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && l.includes("!"))
    .map((l) => l.split("!")[0]!);
}

/** Endpoint names from `pjsip show endpoints`. */
export function parseEndpointNames(out: string): string[] {
  const names: string[] = [];
  for (const m of String(out).matchAll(/^\s*Endpoint:\s+([^\s/<]+)/gm)) names.push(m[1]!);
  return names;
}

function cliLooksFailed(out: string): boolean {
  return /unable to|not found|no such|failed|error|not loaded|unknown command|no command/i.test(out);
}

// ---------------------------------------------------------------------------
// The applier
// ---------------------------------------------------------------------------

/** What the hub hands the applier on each reconcile. */
export type EmbeddedInput = {
  lines: EmbeddedLine[];
  site: EmbeddedSite;
  sources: EmbeddedSources;
  /** Source PEMs to install as the TLS pair, or null to keep what is there. */
  cert: { certPem: string; keyPem: string; host?: string | null } | null;
};

export type ReconcileResult = {
  ok: boolean;
  error?: string;
  /** Every file was rendered and is on disk (Asterisk may still be loading it). */
  configWritten: boolean;
  /** Included lines that Asterisk did not show after reloading res_pjsip. */
  missingEndpoints: string[];
  written: string[];
  reloaded: string[];
  restartRequested: boolean;
  pending: { reload: string[]; restart: boolean; reason?: string } | null;
  lines: { ext: string; mode: EmbeddedLineMode; added: boolean }[];
  skipped: SkippedLine[];
  warnings: string[];
};

export type EmbeddedAsteriskDeps = {
  configDir: string;
  cli: AsteriskCli;
  /** Builds lines + site from the hub's DB and env. Throws for config errors. */
  load: (opts: { refreshPublicIp: boolean }) => Promise<EmbeddedInput>;
  now?: () => number;
  /** Restart Asterisk for transport/cert/ARI changes once no channel exists. */
  autoRestart?: boolean;
  log?: Pick<Console, "log" | "warn">;
  /** Owner for written files when running as root (asterisk user's group). */
  owner?: { uid: number; gid: number } | null;
  /** Retry timer (tests pass a fake). */
  schedule?: (fn: () => void, ms: number) => void;
};

/** A file counts as loaded when Asterisk started at least this long after its mtime. */
const LOAD_MARGIN_MS = 1500;
/** An Asterisk start time that moves by more than this means a restart happened. */
const RESTART_JUMP_MS = 2000;
/** Ask for a restart again if none was seen this long after asking. */
const RESTART_WAIT_MS = 90_000;
const RETRY_BUSY_MS = 15_000;
const RETRY_RESTART_MS = 5_000;
const RETRY_UNREACHABLE_MS = 30_000;

function sha256(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Write via a temp file + rename, so Asterisk never reads half a file. */
function writeFileAtomic(file: string, data: string, mode: number, owner?: { uid: number; gid: number } | null): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.phonehome-tmp-${process.pid}`;
  const fd = fs.openSync(tmp, "w", mode);
  try {
    fs.writeFileSync(fd, data);
    fs.fchmodSync(fd, mode);
    if (owner) {
      try {
        fs.fchownSync(fd, owner.uid, owner.gid);
      } catch {
        /* not root: keep our own ownership */
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

function readIfExists(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function mtimeMs(file: string): number | null {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

/** Extensions present in an existing lines file (to tell new lines from old). */
export function extensionsInLinesFile(text: string | null): Set<string> {
  const out = new Set<string>();
  for (const m of String(text || "").matchAll(/^\[(\d{2,8})\]\s*$/gm)) out.add(m[1]!);
  return out;
}

export function createEmbeddedAsterisk(deps: EmbeddedAsteriskDeps) {
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? console;
  const autoRestart = deps.autoRestart !== false;
  const schedule =
    deps.schedule ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      t.unref?.();
    });

  /** Last observed Asterisk start time (ms), from `core show uptime seconds`. */
  let startedAt: number | null = null;
  /** Files with an mtime at or before this are loaded into the running Asterisk. */
  let loadedUpTo = -Infinity;
  /** Reload-kind file -> when our reload of it succeeded. */
  const reloadedAt = new Map<string, number>();
  /** File -> when this process wrote it, on the same clock as everything else here. */
  const writtenAt = new Map<string, number>();
  let restartRequestedAt: number | null = null;
  let retryArmed = false;
  let chain: Promise<unknown> = Promise.resolve();
  let publicIpLoaded = false;
  let last: ReconcileResult | null = null;
  let lastLogged = "";
  /** Something was left to do last time: look at Asterisk again even if no file changed. */
  let outstanding = true;
  /** Digest of the cert pair last checked, so its warnings are logged once per change. */
  let checkedCertDigest = "";

  function armRetry(ms: number) {
    if (retryArmed) return;
    retryArmed = true;
    schedule(() => {
      retryArmed = false;
      void reconcile("retry");
    }, ms);
  }

  async function observeAsterisk(): Promise<{ ok: true } | { ok: false; error: string }> {
    const r = await deps.cli("core show uptime seconds", 8000);
    const up = r.ok ? parseUptime(r.out) : null;
    if (!up) return { ok: false, error: r.error || "Asterisk did not report its uptime" };
    const s = now() - up.uptimeSec * 1000;
    if (startedAt === null) {
      startedAt = s;
      loadedUpTo = Math.max(loadedUpTo, s - LOAD_MARGIN_MS);
    } else if (s > startedAt + RESTART_JUMP_MS) {
      // Asterisk restarted since we last looked: it read every file as it was
      // at its start, and everything written before we asked for the restart.
      loadedUpTo = Math.max(loadedUpTo, s - LOAD_MARGIN_MS, restartRequestedAt ?? -Infinity);
      startedAt = s;
      reloadedAt.clear();
      restartRequestedAt = null;
    }
    return { ok: true };
  }

  /** Last change of a file: our own write time, or its mtime if someone else wrote it later. */
  function fileTime(name: string): number | null {
    const fsTime = mtimeMs(path.join(deps.configDir, name));
    const ours = writtenAt.get(name);
    if (fsTime === null) return null;
    return ours === undefined ? fsTime : Math.max(fsTime, ours);
  }

  function loaded(name: string, kind: ApplyKind["kind"]): boolean {
    const m = fileTime(name);
    if (m === null) return true;
    if (m <= loadedUpTo) return true;
    if (kind === "reload") {
      const r = reloadedAt.get(name);
      if (r !== undefined && r >= m) return true;
    }
    return false;
  }

  async function sipLegsUp(): Promise<{ ok: true; legs: number; channels: number } | { ok: false; error: string }> {
    const r = await deps.cli("core show channels concise", 8000);
    if (!r.ok) return { ok: false, error: r.error || "could not list channels" };
    const names = parseConciseChannels(r.out);
    return { ok: true, legs: names.filter((n) => n.startsWith("PJSIP/")).length, channels: names.length };
  }

  function report(result: ReconcileResult, reason: string) {
    const parts: string[] = [];
    if (result.written.length) parts.push(`wrote ${result.written.join(", ")}`);
    if (result.reloaded.length) parts.push(`reloaded ${result.reloaded.join("; ")}`);
    if (result.restartRequested) parts.push("restart requested (no channels up)");
    if (result.pending) {
      parts.push(
        `pending ${[...result.pending.reload, ...(result.pending.restart ? ["restart"] : [])].join(", ")}` +
          (result.pending.reason ? ` (${result.pending.reason})` : "")
      );
    }
    for (const s of result.skipped) parts.push(`skipped line ${s.ext || "?"}: ${s.reason}`);
    for (const w of result.warnings) parts.push(w);
    if (result.error) parts.push(`error: ${result.error}`);
    const line = parts.join("; ");
    if (!line) return;
    // Retries and ticks repeat the same line; say it once until it changes.
    if ((reason === "retry" || reason === "periodic") && line === lastLogged) return;
    lastLogged = line;
    (result.ok ? log.log : log.warn)(`[embedded-asterisk] ${reason}: ${line}`);
  }

  async function doReconcile(reason: string, opts: { refreshPublicIp?: boolean }): Promise<ReconcileResult> {
    const result: ReconcileResult = {
      ok: true,
      configWritten: false,
      missingEndpoints: [],
      written: [],
      reloaded: [],
      restartRequested: false,
      pending: null,
      lines: [],
      skipped: [],
      warnings: [],
    };

    let input: EmbeddedInput;
    try {
      input = await deps.load({ refreshPublicIp: !publicIpLoaded || Boolean(opts.refreshPublicIp) });
      publicIpLoaded = true;
    } catch (e) {
      // Leave every file as it is: dropping a working line because DNS or an
      // env var failed would take that house phone down.
      result.ok = false;
      result.error = (e as Error).message || String(e);
      return result;
    }

    const rendered = renderEmbeddedAsteriskFiles(input);
    result.skipped = rendered.skipped;
    const previousExts = extensionsInLinesFile(readIfExists(path.join(deps.configDir, LINES_FILE)));
    result.lines = rendered.included.map((l) => ({ ext: l.ext, mode: l.mode, added: !previousExts.has(l.ext) }));

    try {
      // Certificate pair first: pjsip.conf names it. A bad source pair never
      // replaces a working one, and never blocks the line config below.
      const installedPair = (): { certPem: string; keyPem: string } | null => {
        const c = readIfExists(path.join(deps.configDir, CERT_NAME));
        const k = readIfExists(path.join(deps.configDir, KEY_NAME));
        return c !== null && k !== null ? { certPem: c, keyPem: k } : null;
      };
      if (input.cert) {
        const digest = sha256(`${input.cert.certPem}\0${input.cert.keyPem}\0${input.cert.host || ""}`);
        const fresh = digest !== checkedCertDigest;
        const check = checkSipTlsCert(input.cert.certPem, input.cert.keyPem, { host: input.cert.host, now: now() });
        let install = check.ok;
        if (!check.ok) {
          if (!installedPair()) throw new Error(`${check.error}; no usable SIP TLS certificate is installed`);
          if (fresh) result.warnings.push(`${check.error}; keeping the installed certificate`);
        } else {
          if (check.expired) {
            const have = installedPair();
            const haveCheck = have ? checkSipTlsCert(have.certPem, have.keyPem, { now: now() }) : null;
            if (haveCheck?.ok && !haveCheck.expired) {
              install = false;
              if (fresh) result.warnings.push("SIP TLS certificate source is expired; keeping the installed certificate, which is not");
            }
          }
          if (fresh) result.warnings.push(...check.warnings);
        }
        checkedCertDigest = digest;
        const pairs: [string, string, number][] = [
          [CERT_NAME, input.cert.certPem, 0o644],
          [KEY_NAME, input.cert.keyPem, 0o640],
        ];
        for (const [name, pem, mode] of install ? pairs : []) {
          const file = path.join(deps.configDir, name);
          const have = readIfExists(file);
          if (have === null || sha256(have) !== sha256(pem)) {
            writeFileAtomic(file, pem, mode, deps.owner);
            writtenAt.set(name, now());
            result.written.push(name);
          }
        }
      } else if (!installedPair()) {
        throw new Error(
          `no SIP TLS certificate: set SIP_TLS_CERT_FILE and SIP_TLS_KEY_FILE (PEM), or place ${CERT_NAME} and ${KEY_NAME} in ${deps.configDir}`
        );
      }

      for (const f of rendered.files) {
        const file = path.join(deps.configDir, f.name);
        const have = readIfExists(file);
        const mode = f.secret ? 0o640 : 0o644;
        if (have === null || normalizeAsteriskConf(have) !== normalizeAsteriskConf(f.text)) {
          writeFileAtomic(file, f.text, mode, deps.owner);
          writtenAt.set(f.name, now());
          result.written.push(f.name);
        } else if (f.secret) {
          // An older install may have left a password file world-readable.
          try {
            if ((fs.statSync(file).mode & 0o007) !== 0) fs.chmodSync(file, mode);
          } catch {
            /* best effort */
          }
        }
      }
    } catch (e) {
      result.ok = false;
      result.error = (e as Error).message || String(e);
      return result;
    }
    result.configWritten = true;

    // Which files does the running Asterisk not have yet?
    const managed: { name: string; apply: ApplyKind }[] = [
      { name: CERT_NAME, apply: { kind: "restart" } },
      { name: KEY_NAME, apply: { kind: "restart" } },
      ...rendered.files.map((f) => ({ name: f.name, apply: f.apply })),
    ];
    // Quiet periodic tick: nothing written, nothing left over. Leave Asterisk alone.
    if (startedAt !== null && !outstanding && !result.written.length) return result;
    const seen = await observeAsterisk();
    if (!seen.ok) {
      const unloaded = managed.filter((m) => !loaded(m.name, m.apply.kind));
      if (startedAt === null || unloaded.length || result.written.length) {
        result.pending = {
          reload: [...new Set(unloaded.filter((m) => m.apply.kind === "reload").map((m) => m.name))],
          restart: unloaded.some((m) => m.apply.kind === "restart"),
          reason: seen.error,
        };
        armRetry(RETRY_UNREACHABLE_MS);
      }
      return result;
    }
    const needRestart = managed.filter((m) => m.apply.kind === "restart" && !loaded(m.name, "restart"));
    const needReload = managed.filter((m) => m.apply.kind === "reload" && !loaded(m.name, "reload"));
    if (!needRestart.length && !needReload.length) return result;

    if (needRestart.length) {
      // A restart loads everything, so no reload runs while one is due. That
      // also keeps `module reload res_pjsip.so` away from a transport whose
      // loaded copy may still be reloadable (a FreePBX-era config).
      result.pending = {
        reload: needReload.map((m) => m.name),
        restart: true,
        reason: `changed: ${needRestart.map((m) => m.name).join(", ")}`,
      };
      if (!autoRestart) {
        result.pending.reason += "; automatic restart is off (PHONEHOME_ASTERISK_AUTO_RESTART=0)";
        return result;
      }
      if (restartRequestedAt !== null && now() - restartRequestedAt < RESTART_WAIT_MS) {
        result.pending.reason += "; waiting for the restart";
        armRetry(RETRY_RESTART_MS);
        return result;
      }
      const up = await sipLegsUp();
      if (!up.ok || up.channels > 0) {
        result.pending.reason += up.ok ? `; ${up.channels} channel(s) up` : `; ${up.error}`;
        armRetry(RETRY_BUSY_MS);
        return result;
      }
      // "when convenient" still waits for any channel that appears now, and
      // never refuses new calls while it waits.
      await deps.cli("core restart when convenient", 10_000);
      restartRequestedAt = now();
      result.restartRequested = true;
      armRetry(RETRY_RESTART_MS);
      return result;
    }

    const up = await sipLegsUp();
    if (!up.ok || up.legs > 0) {
      result.pending = {
        reload: needReload.map((m) => m.name),
        restart: false,
        reason: up.ok ? `${up.legs} SIP call leg(s) up` : up.error,
      };
      armRetry(RETRY_BUSY_MS);
      return result;
    }
    const order = (name: string) => {
      const i = RELOAD_ORDER.indexOf(name);
      return i < 0 ? RELOAD_ORDER.length : i;
    };
    const failed: string[] = [];
    for (const m of [...needReload].sort((a, b) => order(a.name) - order(b.name))) {
      if (m.apply.kind !== "reload") continue;
      const before = now();
      const r = await deps.cli(m.apply.command, 20_000);
      if (!r.ok || cliLooksFailed(r.out)) {
        failed.push(`${m.apply.command}: ${(r.error || r.out).trim().slice(0, 120)}`);
        continue;
      }
      reloadedAt.set(m.name, Math.max(before, fileTime(m.name) ?? before));
      result.reloaded.push(m.apply.command);
    }
    if (failed.length) {
      result.ok = false;
      result.error = failed.join("; ");
      return result;
    }
    if (result.reloaded.includes("module reload res_pjsip.so")) {
      // Proof the endpoints parsed: every included line must exist now.
      const r = await deps.cli("pjsip show endpoints", 8000);
      const names = new Set(r.ok ? parseEndpointNames(r.out) : []);
      const missing = rendered.included.map((l) => l.ext).filter((e) => !names.has(e));
      if (!r.ok || missing.length) {
        result.ok = false;
        result.missingEndpoints = r.ok ? missing : rendered.included.map((l) => l.ext);
        result.error = r.ok
          ? `Asterisk did not load endpoint(s) ${missing.join(", ")} after the reload; see /var/log/asterisk/full`
          : `could not list endpoints after the reload: ${r.error}`;
        // Not loaded as far as we can tell: the next tick reloads and checks again.
        reloadedAt.delete(LINES_FILE);
      }
    }
    return result;
  }

  /**
   * Bring the Asterisk config in line with the hub. refreshPublicIp: look the
   * public address up again (boot and a confirmed change); otherwise the last
   * address is reused, so one odd DNS answer cannot rewrite the transport.
   */
  function reconcile(reason: string, opts: { refreshPublicIp?: boolean } = {}): Promise<ReconcileResult> {
    const run = chain.then(() => doReconcile(reason, opts));
    chain = run.catch(() => undefined);
    return run.then(
      (result) => {
        last = result;
        outstanding = !result.ok || Boolean(result.pending);
        report(result, reason);
        return result;
      },
      (e) => {
        outstanding = true;
        const result: ReconcileResult = {
          ok: false,
          error: (e as Error).message || String(e),
          configWritten: false,
          missingEndpoints: [],
          written: [],
          reloaded: [],
          restartRequested: false,
          pending: null,
          lines: [],
          skipped: [],
          warnings: [],
        };
        last = result;
        report(result, reason);
        return result;
      }
    );
  }

  /** check-sync (config pull) or check-sync;reboot=true NOTIFY to one adapter. */
  async function notify(
    ext: string,
    event: "reboot" | "check-sync" = "reboot"
  ): Promise<
    { ok: true; ext: string; event: string; skipped?: boolean; detail?: string } | { ok: false; ext: string; error: string }
  > {
    const extension = String(ext || "").replace(/\D/g, "");
    if (!EXT_RE.test(extension)) return { ok: false, ext: extension, error: "invalid extension" };
    const option = event === "check-sync" ? "phonehome-check-sync" : "phonehome-reboot";
    const r = await deps.cli(`pjsip send notify ${option} endpoint ${extension}`, 15_000);
    const detail = (r.out || r.error || "").trim().slice(0, 200);
    if (!r.ok || cliLooksFailed(r.out)) {
      return { ok: false, ext: extension, error: detail || "Asterisk did not send the NOTIFY" };
    }
    return { ok: true, ext: extension, event, detail: detail || undefined };
  }

  return {
    reconcile,
    notify,
    status: () => last,
  };
}

export type EmbeddedAsterisk = ReturnType<typeof createEmbeddedAsterisk>;

/** uid/gid of the Asterisk user, from /etc/passwd, when we run as root. */
export function asteriskOwner(env: NodeJS.ProcessEnv = process.env): { uid: number; gid: number } | null {
  if (typeof process.getuid !== "function" || process.getuid() !== 0) return null;
  const user = String(env.PHONEHOME_ASTERISK_USER || "asterisk").trim();
  try {
    for (const line of fs.readFileSync("/etc/passwd", "utf8").split("\n")) {
      const f = line.split(":");
      if (f[0] === user && f.length >= 4) return { uid: 0, gid: Number(f[3]) };
    }
  } catch {
    /* no passwd file */
  }
  return null;
}
