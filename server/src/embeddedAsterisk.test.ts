import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  CERT_NAME,
  DEFAULT_RTP_END,
  DEFAULT_RTP_START,
  KEY_NAME,
  LINES_FILE,
  checkSipTlsCert,
  cidrNetwork,
  createEmbeddedAsterisk,
  embeddedAsteriskEnabled,
  embeddedLocalNets,
  embeddedStaticSite,
  extensionsInLinesFile,
  isConfigSafeSecret,
  loadEmbeddedSources,
  normalizeAsteriskConf,
  parseConciseChannels,
  parseEndpointNames,
  parseUptime,
  renderEmbeddedAsteriskFiles,
  renderLinesConf,
  renderPjsipConf,
  sanitizeCallerIdName,
  type AsteriskCli,
  type EmbeddedInput,
  type EmbeddedLine,
  type EmbeddedSite,
} from "./embeddedAsterisk.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SOURCES = loadEmbeddedSources(ROOT);

function site(dir = "/etc/asterisk", over: Partial<EmbeddedSite> = {}): EmbeddedSite {
  return {
    tlsPort: 5061,
    certFile: path.join(dir, CERT_NAME),
    keyFile: path.join(dir, KEY_NAME),
    lanMediaIp: "10.0.4.27",
    publicIp: null,
    localNets: [],
    rtpStart: DEFAULT_RTP_START,
    rtpEnd: DEFAULT_RTP_END,
    ari: { user: "phonehome", password: "test-ari-pass-1234", bindAddr: "127.0.0.1", port: 8088 },
    ...over,
  };
}

const HOME: EmbeddedLine = { ext: "2001", secret: "TestSecretHome0001", displayName: "Kitchen", mode: "lan" };
const COUSIN: EmbeddedLine = { ext: "2002", secret: "TestSecretRemote02", displayName: "Sam", mode: "remote" };

/** [name, type] for every section, in order. */
function sections(text: string): { name: string; body: string[] }[] {
  const out: { name: string; body: string[] }[] = [];
  for (const line of normalizeAsteriskConf(text).split("\n")) {
    const m = /^\[([^\]]+)\]/.exec(line);
    if (m) out.push({ name: m[1]!, body: [] });
    else if (out.length) out[out.length - 1]!.body.push(line.trim());
  }
  return out;
}

function endpoint(text: string, ext: string): string[] {
  const s = sections(text).find((x) => x.name === ext && x.body.includes("type=endpoint"));
  assert.ok(s, `endpoint ${ext} present`);
  return s.body;
}

// ---------------------------------------------------------------------------
// Renderers
// ---------------------------------------------------------------------------

test("embedded mode is opt-in: only PHONEHOME_SIP_MODE=embedded turns it on", () => {
  assert.equal(embeddedAsteriskEnabled({}), false);
  assert.equal(embeddedAsteriskEnabled({ PHONEHOME_SIP_MODE: "freepbx" }), false);
  assert.equal(embeddedAsteriskEnabled({ PHONEHOME_SIP_MODE: "" }), false);
  assert.equal(embeddedAsteriskEnabled({ PHONEHOME_SIP_MODE: "Embedded " }), true);
});

test("a home adapter line becomes endpoint + aor + auth with SRTP forced and LAN media", () => {
  const { text, included, skipped } = renderLinesConf([HOME], site());
  assert.deepEqual(skipped, []);
  assert.deepEqual(included.map((l) => l.ext), ["2001"]);
  const ep = endpoint(text, "2001");
  for (const want of [
    "type=endpoint",
    "aors=2001",
    "auth=2001-auth",
    "outbound_auth=2001-auth",
    'callerid="Kitchen" <2001>',
    "context=from-internal",
    "media_encryption=sdes",
    "media_encryption_optimistic=no",
    "rewrite_contact=yes",
    "rtp_symmetric=yes",
    "force_rport=yes",
    "direct_media=no",
    "media_address=10.0.4.27",
    "bind_rtp_to_media_address=yes",
    "dtmf_mode=rfc4733",
    "trust_id_inbound=no",
  ]) {
    assert.ok(ep.includes(want), `endpoint has ${want}`);
  }
  // Pinning transport= broke TLS connection reuse through FreePBX (Contacts Unavail).
  assert.ok(!ep.some((l) => l.startsWith("transport=")));
  const aor = sections(text).find((s) => s.name === "2001" && s.body.includes("type=aor"));
  assert.ok(aor);
  for (const want of ["max_contacts=1", "remove_existing=yes", "remove_unavailable=yes", "qualify_frequency=60"]) {
    assert.ok(aor.body.includes(want), `aor has ${want}`);
  }
  const auth = sections(text).find((s) => s.name === "2001-auth");
  assert.ok(auth);
  assert.ok(auth.body.includes("username=2001"));
  assert.ok(auth.body.includes("password=TestSecretHome0001"));
});

test("a remote adapter line advertises the public address and does not bind RTP to it", () => {
  const { text, skipped } = renderLinesConf([COUSIN], site(undefined, { publicIp: "203.0.113.7" }));
  assert.deepEqual(skipped, []);
  const ep = endpoint(text, "2002");
  assert.ok(ep.includes("media_address=203.0.113.7"));
  assert.ok(!ep.includes("bind_rtp_to_media_address=yes"));
  assert.ok(ep.includes("media_encryption=sdes"));
});

test("lines that cannot be written safely are skipped with a reason, and their secret never appears", () => {
  const bad: EmbeddedLine[] = [
    { ext: "20x1", secret: "TestSecretValid001", mode: "lan" },
    { ext: "2003", secret: "short", mode: "lan" },
    { ext: "2004", secret: "Inject;comment0001", mode: "lan" },
    { ext: "2005", secret: "Line\nbreak000000001", mode: "lan" },
    { ext: "2006", secret: "TestSecretRemote06", mode: "remote" }, // no public IP
    HOME,
    { ...HOME, secret: "TestSecretDupe0001" },
  ];
  const { text, included, skipped } = renderLinesConf(bad, site());
  assert.deepEqual(included.map((l) => l.ext), ["2001"]);
  assert.deepEqual(
    skipped.map((s) => s.ext),
    ["2001", "2003", "2004", "2005", "2006", "20x1"].sort((a, b) => a.length - b.length || a.localeCompare(b))
  );
  assert.match(skipped.find((s) => s.ext === "2006")!.reason, /public media address/);
  assert.match(skipped.find((s) => s.ext === "2001")!.reason, /duplicate/);
  for (const secret of ["Inject;comment0001", "TestSecretDupe0001", "TestSecretRemote06", "short"]) {
    assert.ok(!text.includes(secret), `skipped secret ${secret} not written`);
  }
});

test("a display name cannot inject config: newlines, quotes, ; and brackets are stripped", () => {
  const evil: EmbeddedLine = {
    ...HOME,
    displayName: 'Kit"\n[9999]\ntype=endpoint\ncontext=default;x\u2028<b>',
  };
  const { text } = renderLinesConf([evil], site());
  const names = sections(text).map((s) => s.name);
  assert.deepEqual(names, ["2001", "2001", "2001-auth"]);
  const cid = endpoint(text, "2001").find((l) => l.startsWith("callerid="))!;
  assert.ok(!/[\n;[\]]/.test(cid));
  assert.equal((cid.match(/"/g) || []).length, 2);
  assert.equal(sanitizeCallerIdName("", "2001"), "PhoneHome 2001");
  assert.equal(sanitizeCallerIdName("  Gramma   East ", "2001"), "Gramma East");
});

test("pjsip.conf has one transport, TLS only, never reloadable, and includes the lines file", () => {
  const text = renderPjsipConf(site());
  const transports = sections(text).filter((s) => s.body.includes("type=transport"));
  assert.equal(transports.length, 1);
  const t = transports[0]!.body;
  for (const want of [
    "protocol=tls",
    "bind=0.0.0.0:5061",
    "method=tlsv1_2",
    "allow_reload=no",
    "symmetric_transport=yes",
    "cert_file=/etc/asterisk/keys/phonehome-sip.crt",
    "priv_key_file=/etc/asterisk/keys/phonehome-sip.key",
  ]) {
    assert.ok(t.includes(want), `transport has ${want}`);
  }
  assert.ok(!/protocol=(udp|tcp|ws|wss)\b/.test(text));
  // No public address configured: no external rewrite (rig / LAN-only).
  assert.ok(!/external_/.test(text));
  assert.match(text, /^#include "pjsip_phonehome_lines\.conf"$/m);
});

test("with a public IP the transport rewrites signaling and media for peers outside local_net", () => {
  const text = renderPjsipConf(site(undefined, { publicIp: "203.0.113.7", localNets: ["10.0.4.0/22", "127.0.0.0/8"] }));
  const t = sections(text).find((s) => s.body.includes("type=transport"))!.body;
  assert.ok(t.includes("external_signaling_address=203.0.113.7"));
  assert.ok(t.includes("external_media_address=203.0.113.7"));
  assert.ok(t.includes("external_signaling_port=5061"));
  assert.deepEqual(
    t.filter((l) => l.startsWith("local_net=")),
    ["local_net=10.0.4.0/22", "local_net=127.0.0.0/8"]
  );
});

test("the dialplan is the FreePBX overlay's, under a from-internal that holds nothing else", () => {
  const { files } = renderEmbeddedAsteriskFiles({ lines: [HOME], site: site(), sources: SOURCES });
  const ext = files.find((f) => f.name === "extensions.conf")!.text;
  const ctx = sections(ext);
  const fromInternal = ctx.find((s) => s.name === "from-internal")!;
  assert.deepEqual(fromInternal.body, ["include => from-internal-custom"]);
  for (const name of ["from-internal-custom", "phonehome-stasis", "phonehome-announce", "phonehome-ivr-say"]) {
    assert.ok(ctx.some((s) => s.name === name), `context ${name}`);
  }
  // Every keypad route a handset can send goes into Stasis via phonehome-stasis.
  const custom = ctx.find((s) => s.name === "from-internal-custom")!.body.join("\n");
  for (const exten of ["0", "1", "_[2-9]", "_*[0-9]", "*98", "98", "*", "911", "933", "_2XXX"]) {
    const re = new RegExp(`^exten => ${exten.replace(/[*[\]]/g, "\\$&")},1,`, "m");
    assert.match(custom, re, `route ${exten}`);
  }
  assert.ok(!/Dial\(/.test(custom), "no route dials a phone directly");
  assert.match(ext, /Stasis\(phonehome,/);
});

test("every dialplan context the bridge uses exists in the generated dialplan", () => {
  const dir = path.join(ROOT, "bridged", "src");
  const src = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".mjs") && !f.endsWith(".test.mjs"))
    .map((f) => fs.readFileSync(path.join(dir, f), "utf8"))
    .join("\n");
  const used = new Set<string>();
  for (const m of src.matchAll(/context:\s*"([A-Za-z0-9_-]+)"/g)) used.add(m[1]!);
  for (const m of src.matchAll(/Local\/[^"'`@\s]*@([A-Za-z0-9_-]+)/g)) used.add(m[1]!);
  assert.ok(used.has("phonehome-announce") && used.has("phonehome-ivr-say"), [...used].join(","));
  const ext = renderEmbeddedAsteriskFiles({ lines: [], site: site(), sources: SOURCES }).files.find(
    (f) => f.name === "extensions.conf"
  )!.text;
  const defined = new Set(sections(ext).map((s) => s.name));
  for (const c of used) assert.ok(defined.has(c), `bridge context ${c} is defined`);
  // The Stasis app name the dialplan enters is the bridge's default ARI app.
  assert.match(src, /process\.env\.ARI_APP \|\| "phonehome"/);
});

test("privacy pillar holds across every generated file", () => {
  const { files } = renderEmbeddedAsteriskFiles({
    lines: [HOME, COUSIN],
    site: site(undefined, { publicIp: "203.0.113.7", localNets: ["10.0.4.0/22"] }),
    sources: SOURCES,
  });
  const all = files.map((f) => normalizeAsteriskConf(f.text)).join("\n");
  for (const forbidden of [
    /protocol=udp/,
    /protocol=tcp/,
    /transport=udp/,
    /media_encryption=no/,
    /media_encryption_optimistic=yes/,
    /allow_unauthenticated_options=yes/,
    /type=identify/,
    /anonymous/,
  ]) {
    assert.ok(!forbidden.test(all), `no ${forbidden}`);
  }
  const lines = files.find((f) => f.name === LINES_FILE)!.text;
  assert.equal((lines.match(/^media_encryption=sdes$/gm) || []).length, 2);
  assert.equal((lines.match(/^media_encryption_optimistic=no$/gm) || []).length, 2);
  const modules = files.find((f) => f.name === "modules.conf")!.text;
  assert.match(modules, /^noload => res_pjsip_logger\.so$/m);
  assert.match(modules, /^noload => res_pjsip_history\.so$/m);
  assert.match(modules, /^noload => res_pjsip_config_wizard\.so$/m);
  assert.match(files.find((f) => f.name === "http.conf")!.text, /^bindaddr=127\.0\.0\.1$/m);
  assert.match(files.find((f) => f.name === "manager.conf")!.text, /^enabled=no$/m);
  assert.match(files.find((f) => f.name === "cdr.conf")!.text, /^enable=no$/m);
  assert.match(files.find((f) => f.name === "cel.conf")!.text, /^enable=no$/m);
  // Password files are flagged so they are written 0640.
  assert.deepEqual(files.filter((f) => f.secret).map((f) => f.name).sort(), ["ari.conf", LINES_FILE].sort());
});

test("RTP range and NOTIFY types match the FreePBX overlay", () => {
  const rtp = fs.readFileSync(path.join(ROOT, "bridged/freepbx/rtp_custom.conf"), "utf8");
  assert.match(rtp, new RegExp(`^rtpstart=${DEFAULT_RTP_START}$`, "m"));
  assert.match(rtp, new RegExp(`^rtpend=${DEFAULT_RTP_END}$`, "m"));
  const { files } = renderEmbeddedAsteriskFiles({ lines: [], site: site(), sources: SOURCES });
  const rtpConf = files.find((f) => f.name === "rtp.conf")!.text;
  assert.match(rtpConf, /^rtpstart=10000$/m);
  assert.match(rtpConf, /^rtpend=10200$/m);
  assert.match(rtpConf, /^strictrtp=no$/m);
  const notify = files.find((f) => f.name === "pjsip_notify.conf")!.text;
  assert.match(notify, /^\[phonehome-reboot\]$/m);
  assert.match(notify, /^\[phonehome-check-sync\]$/m);
  assert.match(files.find((f) => f.name === "flite.conf")!.text, /^voice=slt$/m);
});

test("transport, certificate, ARI and module changes restart; lines and dialplan only reload", () => {
  const { files } = renderEmbeddedAsteriskFiles({ lines: [HOME], site: site(), sources: SOURCES });
  const kind = Object.fromEntries(files.map((f) => [f.name, f.apply.kind === "reload" ? f.apply.command : "restart"]));
  assert.equal(kind[LINES_FILE], "module reload res_pjsip.so");
  assert.equal(kind["extensions.conf"], "dialplan reload");
  for (const f of ["pjsip.conf", "ari.conf", "http.conf", "modules.conf"]) assert.equal(kind[f], "restart");
});

test("helpers: normalize, secrets, CIDR, CLI parsers", () => {
  assert.equal(normalizeAsteriskConf("a=1 ; note\n\n; only\nb=2\\;3\n"), "a=1\nb=2\\;3");
  assert.equal(isConfigSafeSecret("AbcdEfgh2345"), true);
  assert.equal(isConfigSafeSecret("has space1"), false);
  assert.equal(isConfigSafeSecret("semi;colon1"), false);
  assert.equal(isConfigSafeSecret("quote\"d1234"), false);
  assert.equal(cidrNetwork("10.0.4.27/22"), "10.0.4.0/22");
  assert.equal(cidrNetwork("192.168.1.42/24"), "192.168.1.0/24");
  assert.equal(cidrNetwork("nonsense"), null);
  assert.deepEqual(parseUptime("System uptime: 4567\nLast reload: 12\n"), { uptimeSec: 4567, lastReloadSec: 12 });
  assert.equal(parseUptime("Unable to connect to remote asterisk"), null);
  assert.deepEqual(
    parseConciseChannels("PJSIP/2001-00000001!from-internal!0!1!Up!Stasis!phonehome!2001!!!3!9!(None)!1.2\nUnicastRTP/10.0.4.27:14000-0x1!default!!1!Up!AppDial2!(Outgoing Line)!!!!3!9!(None)!1.3\n"),
    ["PJSIP/2001-00000001", "UnicastRTP/10.0.4.27:14000-0x1"]
  );
  assert.deepEqual(
    parseEndpointNames("\n Endpoint:  <Endpoint/CID.....>  <State.....>\n Endpoint:  2001/2001   Not in use    0 of inf\n Endpoint:  2002   Unavailable   0 of inf\n"),
    ["2001", "2002"]
  );
  assert.deepEqual([...extensionsInLinesFile("[2001]\ntype=endpoint\n[2001]\ntype=aor\n[2001-auth]\n[2002]\n")], ["2001", "2002"]);
});

test("site settings: ARI_PASS is required and validated, RTP range is checked", () => {
  assert.throws(() => embeddedStaticSite({}), /ARI_PASS/);
  assert.throws(() => embeddedStaticSite({ ARI_PASS: "has;semicolon" }), /ARI_PASS/);
  assert.throws(() => embeddedStaticSite({ ARI_PASS: "goodpassword1", ARI_USER: "bad user" }), /ARI_USER/);
  assert.throws(() => embeddedStaticSite({ ARI_PASS: "goodpassword1", PHONEHOME_RTP_START: "20000", PHONEHOME_RTP_END: "10000" }), /RTP/);
  const s = embeddedStaticSite({ ARI_PASS: "goodpassword1", ARI_URL: "http://127.0.0.1:8089", PHONEHOME_ASTERISK_CONFIG_DIR: "/srv/ast" });
  assert.equal(s.ari.port, 8089);
  assert.equal(s.ari.bindAddr, "127.0.0.1");
  assert.equal(s.certFile, "/srv/ast/keys/phonehome-sip.crt");
  assert.equal(s.tlsPort, 5061);
  assert.deepEqual(embeddedLocalNets({ PHONEHOME_SIP_LOCAL_NET: "192.168.1.0/24, 10.0.4.0/22" }, null), [
    "192.168.1.0/24",
    "10.0.4.0/22",
    "127.0.0.0/8",
  ]);
  assert.throws(() => embeddedLocalNets({ PHONEHOME_SIP_LOCAL_NET: "10.0.0.0" }, null), /CIDR/);
});

// ---------------------------------------------------------------------------
// Certificate checks (throwaway pairs from openssl; nothing committed)
// ---------------------------------------------------------------------------

const HAVE_OPENSSL = spawnSync("openssl", ["version"]).status === 0;

function makeCert(cn: string, days = 30): { certPem: string; keyPem: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ph-embedded-cert-"));
  try {
    const r = spawnSync(
      "openssl",
      [
        "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
        "-keyout", path.join(dir, "k.pem"), "-out", path.join(dir, "c.pem"), "-days", String(days),
        "-subj", `/CN=${cn}`, "-addext", `subjectAltName=DNS:${cn}`,
      ],
      { stdio: "ignore" }
    );
    assert.equal(r.status, 0, "openssl req");
    return { certPem: fs.readFileSync(path.join(dir, "c.pem"), "utf8"), keyPem: fs.readFileSync(path.join(dir, "k.pem"), "utf8") };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("certificate check: key must match, host mismatch and self-signed are warnings", { skip: !HAVE_OPENSSL }, () => {
  const a = makeCert("sip.example.test");
  const b = makeCert("other.example.test");
  const ok = checkSipTlsCert(a.certPem, a.keyPem, { host: "sip.example.test" });
  assert.equal(ok.ok, true);
  assert.ok(ok.ok && ok.warnings.some((w) => /self-signed/.test(w)));
  assert.ok(ok.ok && !ok.warnings.some((w) => /does not name/.test(w)));
  const wrongHost = checkSipTlsCert(a.certPem, a.keyPem, { host: "mothership.example" });
  assert.ok(wrongHost.ok && wrongHost.warnings.some((w) => /does not name mothership\.example/.test(w)));
  const mismatch = checkSipTlsCert(a.certPem, b.keyPem);
  assert.deepEqual(mismatch, { ok: false, error: "SIP TLS key does not belong to the certificate" });
  assert.equal(checkSipTlsCert("garbage", a.keyPem).ok, false);
  // Expired is a loud warning, not a refusal (the rig's own cert expired Dec 17).
  const later = checkSipTlsCert(a.certPem, a.keyPem, { now: Date.now() + 60 * 86_400_000 });
  assert.ok(later.ok && later.expired && later.warnings.some((w) => /expired/.test(w)));
  const soon = checkSipTlsCert(a.certPem, a.keyPem, { now: Date.now() + 20 * 86_400_000 });
  assert.ok(soon.ok && !soon.expired && soon.warnings.some((w) => /expires soon/.test(w)));
});

test("a bad certificate source never replaces a working pair and never blocks line changes", { skip: !HAVE_OPENSSL }, async () => {
  const good = makeCert("rig.test", 365);
  const t = setup({ cert: { ...good, host: null } });
  try {
    await boot(t);
    const other = makeCert("rig.test");
    // Key from another pair: unusable. The installed pair stays; the new line still lands.
    t.state.cert = { certPem: good.certPem, keyPem: other.keyPem, host: null };
    t.state.lines = [HOME, { ext: "2007", secret: "TestSecretNew00007", mode: "lan" }];
    t.c.offset += 2000;
    const r = await t.emb.reconcile("adapter saved");
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.written, [LINES_FILE]);
    assert.ok(r.warnings.some((w) => /does not belong.*keeping the installed certificate/.test(w)));
    assert.equal(fs.readFileSync(path.join(t.dir, KEY_NAME), "utf8"), good.keyPem);
    assert.deepEqual(r.reloaded, ["module reload res_pjsip.so"]);
    // An expired source does not replace an installed pair that is still valid.
    const shortLived = makeCert("rig.test", 1);
    t.state.cert = { ...shortLived, host: null };
    t.c.offset += 2 * 86_400_000;
    const r2 = await t.emb.reconcile("cert renewed");
    assert.equal(r2.ok, true, r2.error);
    assert.ok(!r2.written.includes(CERT_NAME));
    assert.ok(r2.warnings.some((w) => /keeping the installed certificate, which is not/.test(w)));
  } finally {
    t.cleanup();
  }
});

test("with no usable certificate anywhere, nothing is written", { skip: !HAVE_OPENSSL }, async () => {
  const a = makeCert("rig.test");
  const b = makeCert("rig.test");
  const t = setup({ cert: { certPem: a.certPem, keyPem: b.keyPem, host: null } });
  try {
    fs.rmSync(path.join(t.dir, CERT_NAME), { force: true });
    fs.rmSync(path.join(t.dir, KEY_NAME), { force: true });
    const r = await t.emb.reconcile("boot");
    assert.equal(r.ok, false);
    assert.equal(r.configWritten, false);
    assert.match(r.error || "", /no usable SIP TLS certificate is installed/);
    assert.ok(!fs.existsSync(path.join(t.dir, "pjsip.conf")));
  } finally {
    t.cleanup();
  }
});

// ---------------------------------------------------------------------------
// The applier, against a fake Asterisk CLI and a temp config dir
// ---------------------------------------------------------------------------

/** Wall clock that tests can move forward. Real time, so file mtimes agree with it. */
function clock() {
  const c = { offset: 0, now: () => performance.timeOrigin + performance.now() + c.offset };
  return c;
}

function fakeAsterisk(dir: string, c: ReturnType<typeof clock>) {
  const st = {
    startedAt: c.now() - 3_600_000,
    channels: [] as string[],
    log: [] as string[],
    reachable: true,
    endpoints: new Set<string>(),
    hidden: new Set<string>(),
    notifyOut: (opt: string, ext: string) => `Sending NOTIFY of type '${opt}' to '${ext}'`,
  };
  const loadEndpoints = () => {
    const text = fs.existsSync(path.join(dir, LINES_FILE)) ? fs.readFileSync(path.join(dir, LINES_FILE), "utf8") : "";
    st.endpoints = new Set([...text.matchAll(/^\[(\d+)\]\ntype=endpoint$/gm)].map((m) => m[1]!));
  };
  loadEndpoints();
  const cli: AsteriskCli = async (cmd) => {
    st.log.push(cmd);
    if (!st.reachable) return { ok: false, out: "", error: "Asterisk is not running (no control socket)" };
    if (cmd === "core show uptime seconds") {
      return { ok: true, out: `System uptime: ${Math.floor((c.now() - st.startedAt) / 1000)}\nLast reload: 3\n` };
    }
    if (cmd === "core show channels concise") {
      return { ok: true, out: st.channels.map((ch) => `${ch}!from-internal!s!1!Up!Stasis!phonehome!2001!!!3!12!(None)!1.1\n`).join("") };
    }
    if (cmd === "module reload res_pjsip.so") {
      loadEndpoints();
      return { ok: true, out: "Module 'res_pjsip.so' reloaded successfully.\n" };
    }
    if (cmd.startsWith("module reload ")) return { ok: true, out: `Module '${cmd.slice(14)}' reloaded successfully.\n` };
    if (cmd === "dialplan reload") return { ok: true, out: "Dialplan reloaded.\n" };
    if (cmd === "moh reload" || cmd === "logger reload") return { ok: true, out: "" };
    if (cmd === "pjsip show endpoints") {
      const eps = [...st.endpoints].filter((e) => !st.hidden.has(e));
      return {
        ok: true,
        out: eps.length
          ? `\n Endpoint:  <Endpoint/CID.....>  <State.....>  <Channels.>\n${eps.map((e) => ` Endpoint:  ${e}/${e}   Not in use    0 of inf\n`).join("")}`
          : "No objects found.\n",
      };
    }
    if (cmd === "core restart when convenient") {
      st.startedAt = c.now() + 3000; // back 3 s later, with every file read fresh
      loadEndpoints();
      return { ok: true, out: "" };
    }
    const m = /^pjsip send notify (\S+) endpoint (\d+)$/.exec(cmd);
    if (m) return { ok: true, out: st.notifyOut(m[1]!, m[2]!) };
    return { ok: false, out: `No such command '${cmd}'` };
  };
  return { st, cli };
}

function setup(opts: { autoRestart?: boolean; cert?: EmbeddedInput["cert"] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ph-embedded-ast-"));
  const c = clock();
  const ast = fakeAsterisk(dir, c);
  const timers: { fn: () => void; ms: number }[] = [];
  const logs: string[] = [];
  const state = { lines: [HOME] as EmbeddedLine[], cert: opts.cert ?? null, loadError: null as string | null, site: site(dir) };
  if (!state.cert) {
    // Keep-what-is-there mode needs a pair on disk; content is not parsed then.
    fs.mkdirSync(path.join(dir, "keys"), { recursive: true });
    fs.writeFileSync(path.join(dir, CERT_NAME), "test cert placeholder\n");
    fs.writeFileSync(path.join(dir, KEY_NAME), "test key placeholder\n");
    const old = c.now() / 1000 - 7200;
    fs.utimesSync(path.join(dir, CERT_NAME), old, old);
    fs.utimesSync(path.join(dir, KEY_NAME), old, old);
  }
  const emb = createEmbeddedAsterisk({
    configDir: dir,
    cli: ast.cli,
    now: c.now,
    autoRestart: opts.autoRestart,
    log: { log: (m: string) => logs.push(m), warn: (m: string) => logs.push(m) },
    schedule: (fn, ms) => timers.push({ fn, ms }),
    load: async () => {
      if (state.loadError) throw new Error(state.loadError);
      return { lines: state.lines, site: state.site, sources: SOURCES, cert: state.cert };
    },
  });
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  return { dir, c, ast, timers, logs, state, emb, cleanup };
}

/** First boot: write everything, restart Asterisk once, then settle. */
async function boot(t: ReturnType<typeof setup>) {
  const first = await t.emb.reconcile("boot");
  assert.equal(first.ok, true, first.error);
  assert.equal(first.restartRequested, true);
  t.c.offset += 5000;
  // The armed retry fires, as the real timer would, then settle.
  for (const tm of t.timers.splice(0)) tm.fn();
  const settled = await t.emb.reconcile("check");
  assert.equal(settled.ok, true, settled.error);
  assert.equal(settled.pending, null);
  t.ast.st.log.length = 0;
  return first;
}

test("first boot writes every file, restarts Asterisk once when idle, and never reloads res_pjsip first", async () => {
  const t = setup();
  try {
    const first = await boot(t);
    assert.ok(first.written.includes(LINES_FILE) && first.written.includes("pjsip.conf") && first.written.includes("ari.conf"));
    assert.deepEqual(first.lines, [{ ext: "2001", mode: "lan", added: true }]);
    // Secrets 0640, the rest 0644.
    const mode = (f: string) => fs.statSync(path.join(t.dir, f)).mode & 0o777;
    assert.equal(mode(LINES_FILE), 0o640);
    assert.equal(mode("ari.conf"), 0o640);
    assert.equal(mode("pjsip.conf"), 0o644);
    // After the restart, Asterisk has every file: a quiet tick does not touch it.
    const quiet = await t.emb.reconcile("periodic");
    assert.deepEqual(quiet.written, []);
    assert.deepEqual(t.ast.st.log, []);
  } finally {
    t.cleanup();
  }
});

test("first boot sequence: restart requested only after checking channels, no module reload before it", async () => {
  const t = setup();
  try {
    await t.emb.reconcile("boot");
    const restartAt = t.ast.st.log.indexOf("core restart when convenient");
    assert.ok(restartAt > 0);
    assert.equal(t.ast.st.log[restartAt - 1], "core show channels concise");
    assert.ok(!t.ast.st.log.slice(0, restartAt).some((c) => c.startsWith("module reload") || c === "dialplan reload"));
  } finally {
    t.cleanup();
  }
});

test("a new adapter line only reloads res_pjsip, then proves the endpoint loaded", async () => {
  const t = setup();
  try {
    await boot(t);
    t.state.lines = [HOME, { ext: "2003", secret: "TestSecretNew00003", displayName: "Den", mode: "lan" }];
    t.c.offset += 2000;
    const r = await t.emb.reconcile("adapter saved");
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.written, [LINES_FILE]);
    assert.deepEqual(r.reloaded, ["module reload res_pjsip.so"]);
    assert.deepEqual(r.lines.map((l) => [l.ext, l.added]), [["2001", false], ["2003", true]]);
    assert.ok(t.ast.st.log.includes("pjsip show endpoints"));
    assert.ok(!t.ast.st.log.includes("core restart when convenient"));
  } finally {
    t.cleanup();
  }
});

test("a reload waits while a SIP call leg is up, then runs once the line is idle", async () => {
  const t = setup();
  try {
    await boot(t);
    t.ast.st.channels = ["PJSIP/2001-00000007"];
    t.state.lines = [{ ...HOME, displayName: "Kitchen phone" }];
    t.c.offset += 2000;
    const busy = await t.emb.reconcile("adapter saved");
    assert.equal(busy.ok, true);
    assert.equal(busy.configWritten, true);
    assert.deepEqual(busy.pending, { reload: [LINES_FILE], restart: false, reason: "1 SIP call leg(s) up" });
    assert.ok(!t.ast.st.log.some((c) => c.startsWith("module reload")));
    assert.equal(t.timers.at(-1)?.ms, 15_000);
    t.ast.st.channels = [];
    t.c.offset += 15_000;
    t.timers.shift()!.fn();
    const done = await t.emb.reconcile("check");
    assert.equal(done.pending, null);
    assert.ok(t.ast.st.log.includes("module reload res_pjsip.so"));
  } finally {
    t.cleanup();
  }
});

test("a certificate change restarts Asterisk (never a reload), and only with no channel up", { skip: !HAVE_OPENSSL }, async () => {
  const a = makeCert("rig.test");
  const t = setup({ cert: { ...a, host: null } });
  try {
    await boot(t);
    t.state.cert = { ...makeCert("rig.test"), host: null };
    t.state.lines = [HOME, { ext: "2004", secret: "TestSecretNew00004", mode: "lan" }];
    t.ast.st.channels = ["UnicastRTP/10.0.4.27:14000-0x55"];
    t.c.offset += 2000;
    const busy = await t.emb.reconcile("cert renewed");
    assert.equal(busy.ok, true, busy.error);
    assert.ok(busy.written.includes(CERT_NAME) && busy.written.includes(KEY_NAME) && busy.written.includes(LINES_FILE));
    assert.equal(busy.pending?.restart, true);
    assert.match(busy.pending?.reason || "", /1 channel\(s\) up/);
    // The hazard: no res_pjsip reload while a cert/transport change is waiting.
    assert.ok(!t.ast.st.log.some((c) => c.startsWith("module reload") || c === "core restart when convenient"));
    t.ast.st.channels = [];
    t.c.offset += 15_000;
    t.timers.splice(0); // fired below by hand
    const go = await t.emb.reconcile("retry");
    assert.equal(go.restartRequested, true);
    assert.ok(!t.ast.st.log.some((c) => c.startsWith("module reload")));
    assert.equal(fs.statSync(path.join(t.dir, KEY_NAME)).mode & 0o777, 0o640);
    t.c.offset += 5000;
    for (const tm of t.timers.splice(0)) tm.fn();
    const settled = await t.emb.reconcile("check");
    assert.equal(settled.pending, null);
  } finally {
    t.cleanup();
  }
});

test("with automatic restart off, a transport change is reported and nothing reloads", async () => {
  const t = setup({ autoRestart: false });
  try {
    const r = await t.emb.reconcile("boot");
    assert.equal(r.pending?.restart, true);
    assert.match(r.pending?.reason || "", /PHONEHOME_ASTERISK_AUTO_RESTART=0/);
    assert.ok(!t.ast.st.log.some((c) => c === "core restart when convenient" || c.startsWith("module reload")));
  } finally {
    t.cleanup();
  }
});

test("Asterisk not running: files are written, the work stays pending and is retried", async () => {
  const t = setup();
  try {
    t.ast.st.reachable = false;
    const r = await t.emb.reconcile("boot");
    assert.equal(r.ok, true);
    assert.equal(r.configWritten, true);
    assert.equal(r.pending?.restart, true);
    assert.match(r.pending?.reason || "", /not running/);
    assert.equal(t.timers.at(-1)?.ms, 30_000);
    // Asterisk then starts on its own and reads the files: nothing more to do.
    t.ast.st.reachable = true;
    t.ast.st.startedAt = t.c.now() + 3000;
    t.c.offset += 6000;
    t.ast.st.log.length = 0;
    const later = await t.emb.reconcile("retry");
    assert.equal(later.pending, null);
    assert.deepEqual(t.ast.st.log, ["core show uptime seconds"]);
  } finally {
    t.cleanup();
  }
});

test("a load error (DNS, env) leaves every file untouched", async () => {
  const t = setup();
  try {
    await boot(t);
    const before = fs.readFileSync(path.join(t.dir, LINES_FILE), "utf8");
    t.state.loadError = "could not resolve a public IPv4 for sip.example.test";
    t.state.lines = [];
    const r = await t.emb.reconcile("periodic");
    assert.equal(r.ok, false);
    assert.equal(r.configWritten, false);
    assert.match(r.error || "", /public IPv4/);
    assert.equal(fs.readFileSync(path.join(t.dir, LINES_FILE), "utf8"), before);
    assert.deepEqual(t.ast.st.log, []);
  } finally {
    t.cleanup();
  }
});

test("an endpoint Asterisk did not load is an error for that line, retried on the next tick", async () => {
  const t = setup();
  try {
    await boot(t);
    t.ast.st.hidden.add("2005");
    t.state.lines = [HOME, { ext: "2005", secret: "TestSecretNew00005", mode: "lan" }];
    t.c.offset += 2000;
    const r = await t.emb.reconcile("adapter saved");
    assert.equal(r.ok, false);
    assert.equal(r.configWritten, true);
    assert.deepEqual(r.missingEndpoints, ["2005"]);
    t.ast.st.hidden.clear();
    t.c.offset += 60_000;
    const again = await t.emb.reconcile("periodic");
    assert.equal(again.ok, true, again.error);
    assert.deepEqual(again.missingEndpoints, []);
  } finally {
    t.cleanup();
  }
});

test("a hub restart re-checks: files newer than Asterisk's start are applied, older ones are not", async () => {
  const t = setup();
  try {
    await boot(t);
    // A second hub process on the same config dir (memory empty).
    const fresh = createEmbeddedAsterisk({
      configDir: t.dir,
      cli: t.ast.cli,
      now: t.c.now,
      log: { log: () => {}, warn: () => {} },
      schedule: () => {},
      load: async () => ({ lines: t.state.lines, site: t.state.site, sources: SOURCES, cert: null }),
    });
    t.c.offset += 5000;
    const r = await fresh.reconcile("boot");
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.written, []);
    assert.equal(r.pending, null);
    assert.deepEqual(t.ast.st.log, ["core show uptime seconds"]);
  } finally {
    t.cleanup();
  }
});

test("a removed adapter disappears from the config", async () => {
  const t = setup();
  try {
    t.state.lines = [HOME, COUSIN];
    t.state.site = { ...t.state.site, publicIp: "203.0.113.7" };
    await boot(t);
    assert.deepEqual([...extensionsInLinesFile(fs.readFileSync(path.join(t.dir, LINES_FILE), "utf8"))], ["2001", "2002"]);
    t.state.lines = [HOME];
    t.c.offset += 2000;
    const r = await t.emb.reconcile("adapter removed");
    assert.equal(r.ok, true, r.error);
    const text = fs.readFileSync(path.join(t.dir, LINES_FILE), "utf8");
    assert.deepEqual([...extensionsInLinesFile(text)], ["2001"]);
    assert.ok(!text.includes(COUSIN.secret));
  } finally {
    t.cleanup();
  }
});

test("remote reboot sends the authenticated check-sync NOTIFY and reports failures", async () => {
  const t = setup();
  try {
    assert.deepEqual(await t.emb.notify("2001", "reboot"), {
      ok: true,
      ext: "2001",
      event: "reboot",
      detail: "Sending NOTIFY of type 'phonehome-reboot' to '2001'",
    });
    assert.equal(t.ast.st.log.at(-1), "pjsip send notify phonehome-reboot endpoint 2001");
    await t.emb.notify("2001", "check-sync");
    assert.equal(t.ast.st.log.at(-1), "pjsip send notify phonehome-check-sync endpoint 2001");
    assert.deepEqual(await t.emb.notify("x", "reboot"), { ok: false, ext: "", error: "invalid extension" });
    t.ast.st.notifyOut = () => "Unable to retrieve endpoint 2009";
    const bad = await t.emb.notify("2009", "reboot");
    assert.equal(bad.ok, false);
  } finally {
    t.cleanup();
  }
});

test("the public address is looked up at boot and on request only, and a repeated error is logged once", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ph-embedded-ast-"));
  const c = clock();
  const ast = fakeAsterisk(dir, c);
  const refreshes: boolean[] = [];
  const logs: string[] = [];
  let fail: string | null = null;
  const emb = createEmbeddedAsterisk({
    configDir: dir,
    cli: ast.cli,
    now: c.now,
    log: { log: (m: string) => logs.push(m), warn: (m: string) => logs.push(m) },
    schedule: () => {},
    load: async ({ refreshPublicIp }) => {
      refreshes.push(refreshPublicIp);
      if (fail) throw new Error(fail);
      return { lines: [], site: site(dir), sources: SOURCES, cert: null };
    },
  });
  try {
    fs.mkdirSync(path.join(dir, "keys"), { recursive: true });
    fs.writeFileSync(path.join(dir, CERT_NAME), "x\n");
    fs.writeFileSync(path.join(dir, KEY_NAME), "x\n");
    await emb.reconcile("boot");
    await emb.reconcile("periodic");
    await emb.reconcile("public IP changed", { refreshPublicIp: true });
    await emb.reconcile("adapter saved");
    assert.deepEqual(refreshes, [true, false, true, false]);
    fail = "ARI_PASS must be set";
    logs.length = 0;
    for (let i = 0; i < 3; i++) await emb.reconcile("periodic");
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /periodic: error: ARI_PASS must be set/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("logs never contain a SIP or ARI password", async () => {
  const t = setup();
  try {
    t.state.lines = [HOME, { ext: "2006", secret: "Bad;Secret00000006", mode: "lan" }];
    await t.emb.reconcile("boot");
    t.c.offset += 3000;
    await t.emb.reconcile("retry");
    const all = t.logs.join("\n");
    assert.ok(all.length > 0);
    for (const s of [HOME.secret, "Bad;Secret00000006", "test-ari-pass-1234"]) assert.ok(!all.includes(s), `log hides ${s}`);
  } finally {
    t.cleanup();
  }
});
