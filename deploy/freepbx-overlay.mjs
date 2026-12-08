#!/usr/bin/env node
/**
 * Render the FreePBX overlay in bridged/freepbx for one site and decide what a
 * deploy has to push. deploy/proxmox-rsync.sh runs this before it touches FreePBX.
 *
 * The checked-in files carry example site values (`mothership.example` and an
 * example `local_net`). Copying them over a working FreePBX makes remote
 * adapters ring with no audio, and every full reload risks an Asterisk crash
 * that drops every line (Oct 4). So:
 *   - site values come from the PhoneHome CT (SIP_PUBLIC_HOST) and from the live
 *     transport file (local_net), or from FREEPBX_LOCAL_NET when it is set;
 *   - Asterisk configs are compared with the live ones after removing comments,
 *     so a comment-only change never reloads FreePBX;
 *   - the other files are compared byte for byte, and none of them needs a reload.
 *
 * CLI (tab-separated output, read by proxmox-rsync.sh):
 *   node deploy/freepbx-overlay.mjs files
 *     -> name, dest, kind, perms for every overlay file
 *   node deploy/freepbx-overlay.mjs plan --repo DIR --live DIR --out DIR --sip-host HOST
 *        [--local-net CIDR[,CIDR...]|none] [--force]
 *     -> "push" lines for files whose rendered copy (written to --out) differs
 *        from the live one, then "reload yes|no"
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const EXAMPLE_SIP_HOST = "mothership.example";
const TRANSPORT = "pjsip.transports_custom.conf";

/**
 * Every file proxmox-rsync.sh installs on the FreePBX CT.
 * kind "asterisk": a change needs `fwconsole reload`.
 * kind "file": installed as-is and never needs an Asterisk reload.
 * perms applies only when the destination does not exist yet; an existing
 * file keeps its owner and mode.
 */
export const OVERLAY_FILES = [
  { name: "extensions_custom.conf", dest: "/etc/asterisk/extensions_custom.conf", kind: "asterisk", perms: "0644" },
  { name: "flite.conf", dest: "/etc/asterisk/flite.conf", kind: "asterisk", perms: "0644" },
  { name: "sip_notify_custom.conf", dest: "/etc/asterisk/sip_notify_custom.conf", kind: "asterisk", perms: "0644" },
  { name: "rtp_custom.conf", dest: "/etc/asterisk/rtp_custom.conf", kind: "asterisk", perms: "0644" },
  { name: TRANSPORT, dest: "/etc/asterisk/pjsip.transports_custom.conf", kind: "asterisk", perms: "0644" },
  { name: "logger_logfiles_custom.conf", dest: "/etc/asterisk/logger_logfiles_custom.conf", kind: "asterisk", perms: "0644" },
  { name: "logrotate-phonehome-asterisk", dest: "/etc/logrotate.d/phonehome-asterisk", kind: "file", perms: "0644" },
  { name: "phonehome-sip-lanonly.sh", dest: "/usr/local/sbin/phonehome-sip-lanonly.sh", kind: "file", perms: "0755" },
  { name: "phonehome-sip-lanonly.service", dest: "/etc/systemd/system/phonehome-sip-lanonly.service", kind: "file", perms: "0644" },
];

/** Drop an Asterisk `;` comment. `\;` is a literal semicolon, not a comment. */
function stripAsteriskComment(line) {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\") {
      i++;
      continue;
    }
    if (line[i] === ";") return line.slice(0, i);
  }
  return line;
}

/** What Asterisk actually reads: no comments, no trailing space, no blank lines. */
export function normalizeAsteriskConf(text) {
  return String(text)
    .split(/\r?\n/)
    .map((line) => stripAsteriskComment(line).replace(/\s+$/, ""))
    .filter((line) => line.trim() !== "")
    .join("\n");
}

function localNetValue(line) {
  const m = /^\s*local_net\s*=\s*(.*?)\s*$/.exec(stripAsteriskComment(line));
  return m ? m[1] : null;
}

/** local_net values that are in effect (not commented out) in a transport file. */
export function liveLocalNets(text) {
  const nets = [];
  for (const line of String(text).split(/\r?\n/)) {
    const v = localNetValue(line);
    if (v && !nets.includes(v)) nets.push(v);
  }
  return nets;
}

const CIDR = /^\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?$/;
const HOSTNAME = /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

/**
 * Site values for the transport file. Throws instead of falling back to the
 * checked-in examples.
 */
export function resolveSite({ sipHost, localNet, liveTransport }) {
  const host = String(sipHost || "").trim();
  if (!host || host === EXAMPLE_SIP_HOST) {
    throw new Error(
      "The PhoneHome CT has no SIP_PUBLIC_HOST, so the FreePBX transport cannot be rendered. " +
        "Set it on the CT (deploy/phonehome-init.sh), or deploy with PHONEHOME_FREEPBX_SYNC=skip."
    );
  }
  if (!HOSTNAME.test(host)) throw new Error(`SIP_PUBLIC_HOST is not a hostname: ${host}`);

  let nets;
  const arg = String(localNet || "").trim();
  if (arg) {
    nets = arg.toLowerCase() === "none" ? [] : arg.split(/[\s,]+/).filter(Boolean);
  } else if (liveTransport !== undefined) {
    nets = liveLocalNets(liveTransport);
  } else {
    throw new Error(
      `FreePBX has no ${TRANSPORT} to keep local_net from. Set FREEPBX_LOCAL_NET to the ` +
        "subnet the house adapters are on (for example 192.168.1.0/24), or to none."
    );
  }
  for (const net of nets) {
    if (!CIDR.test(net)) throw new Error(`local_net is not an IPv4 address or CIDR: ${net}`);
  }
  return { sipHost: host, localNet: nets };
}

/** Replace each section's local_net lines with the site's list, in place of the first one. */
function replaceLocalNet(text, nets) {
  const out = [];
  let replacedInSection = false;
  for (const line of text.split("\n")) {
    if (/^\s*\[/.test(line)) replacedInSection = false;
    if (localNetValue(line) !== null) {
      if (!replacedInSection) {
        for (const net of nets) out.push(`local_net=${net}`);
        replacedInSection = true;
      }
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

export function renderOverlayFile(name, text, site) {
  if (name !== TRANSPORT) return text;
  return replaceLocalNet(text.split(EXAMPLE_SIP_HOST).join(site.sipHost), site.localNet);
}

function carriesExampleHost(file, rendered) {
  if (file.kind === "asterisk") return normalizeAsteriskConf(rendered).includes(EXAMPLE_SIP_HOST);
  return rendered
    .split(/\r?\n/)
    .some((line) => !/^\s*#/.test(line) && line.includes(EXAMPLE_SIP_HOST));
}

/**
 * repo/live: Map of file name -> text (live: undefined when the file is absent).
 * Returns the files to push and whether Asterisk must reload.
 */
export function planOverlay({ files = OVERLAY_FILES, repo, live, site, force = false }) {
  const pushes = [];
  const errors = [];
  let reload = false;
  for (const file of files) {
    const source = repo.get(file.name);
    if (source === undefined) {
      errors.push(`bridged/freepbx/${file.name} is missing from the checkout`);
      continue;
    }
    const rendered = renderOverlayFile(file.name, source, site);
    if (carriesExampleHost(file, rendered)) {
      errors.push(`${file.name} still contains ${EXAMPLE_SIP_HOST} outside comments`);
      continue;
    }
    const current = live.get(file.name);
    const same =
      current !== undefined &&
      (file.kind === "asterisk"
        ? normalizeAsteriskConf(current) === normalizeAsteriskConf(rendered)
        : current === rendered);
    if (same && !(force && file.kind === "asterisk")) continue;
    pushes.push({ ...file, rendered });
    if (file.kind === "asterisk") reload = true;
  }
  return { pushes, reload, errors };
}

function readDir(dir, files) {
  const map = new Map();
  for (const f of files) {
    const p = join(dir, f.name);
    if (existsSync(p)) map.set(f.name, readFileSync(p, "utf8"));
  }
  return map;
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--force") opts.force = true;
    else if (a.startsWith("--")) opts[a.slice(2)] = argv[++i] ?? "";
  }
  return opts;
}

function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === "files") {
    for (const f of OVERLAY_FILES) console.log([f.name, f.dest, f.kind, f.perms].join("\t"));
    return 0;
  }
  if (cmd !== "plan") {
    console.error("usage: freepbx-overlay.mjs files | plan --repo DIR --live DIR --out DIR --sip-host HOST [--local-net CIDRS|none] [--force]");
    return 64;
  }
  const opts = parseArgs(rest);
  for (const k of ["repo", "live", "out"]) {
    if (!opts[k]) {
      console.error(`freepbx-overlay: --${k} is required`);
      return 64;
    }
  }
  const repo = readDir(opts.repo, OVERLAY_FILES);
  const live = readDir(opts.live, OVERLAY_FILES);
  let site;
  try {
    site = resolveSite({ sipHost: opts["sip-host"], localNet: opts["local-net"], liveTransport: live.get(TRANSPORT) });
  } catch (e) {
    console.error(`freepbx-overlay: ${e.message}`);
    return 2;
  }
  const plan = planOverlay({ repo, live, site, force: Boolean(opts.force) });
  if (plan.errors.length) {
    for (const e of plan.errors) console.error(`freepbx-overlay: ${e}`);
    return 2;
  }
  mkdirSync(opts.out, { recursive: true });
  for (const p of plan.pushes) {
    writeFileSync(join(opts.out, p.name), p.rendered);
    console.log(["push", p.name, p.dest, p.kind, p.perms].join("\t"));
  }
  console.log(["reload", plan.reload ? "yes" : "no"].join("\t"));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
