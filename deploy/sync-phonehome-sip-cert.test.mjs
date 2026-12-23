import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "sync-phonehome-sip-cert.sh");
const HOST = "family.example.net";

// Fakes for the PVE host and the FreePBX CT. `pct exec` runs the command
// locally, `pct push` copies, and every call is logged so tests can assert
// what the script did and did not touch.
const FAKES = {
  pct: `#!/bin/sh
echo "pct $*" >> "$FAKE_LOG"
case "$1" in
  exec) shift 2; [ "$1" = "--" ] && shift; exec "$@" ;;
  push) cp "$3" "$4" ;;
  *) exit 2 ;;
esac
`,
  asterisk: `#!/bin/sh
echo "asterisk $*" >> "$FAKE_LOG"
[ "\${FAKE_ASTERISK_DOWN:-0}" = 1 ] && { echo "Unable to connect to remote asterisk" >&2; exit 1; }
case "$2" in
  "core show channels concise")
    [ -f "$FAKE_CHANNELS" ] && cat "$FAKE_CHANNELS"
    [ "\${FAKE_CALL_ENDS:-0}" = 1 ] && rm -f "$FAKE_CHANNELS"
    exit 0 ;;
  "core show uptime seconds")
    if [ -f "$FAKE_CHANNELS.restarted" ]; then echo "System uptime: 1"; else echo "System uptime: 5000"; fi
    exit 0 ;;
  "core restart now")
    # The CLI connection dies with the old process, so this fails even when it works.
    [ "\${FAKE_RESTART_FAIL:-0}" = 1 ] || : > "$FAKE_CHANNELS.restarted"
    exit 1 ;;
esac
exit 0
`,
  chown: `#!/bin/sh
echo "chown $*" >> "$FAKE_LOG"
`,
  fwconsole: `#!/bin/sh
echo "fwconsole $*" >> "$FAKE_LOG"
`,
};

function makeCert(dir, cn) {
  execFileSync(
    "openssl",
    ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", `/CN=${cn}`,
      "-keyout", join(dir, `${HOST}.key`), "-out", join(dir, `${HOST}.crt`)],
    { stdio: "ignore" },
  );
}

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "cert-sync-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const caddy = join(root, "caddy");
  const keys = join(root, "ct", "keys");
  mkdirSync(bin);
  mkdirSync(caddy);
  for (const [name, body] of Object.entries(FAKES)) {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }
  makeCert(caddy, "first");
  const log = join(root, "calls.log");
  const channels = join(root, "channels.txt");
  const run = (env = {}) => {
    writeFileSync(log, "");
    rmSync(`${channels}.restarted`, { force: true });
    const r = spawnSync("bash", [SCRIPT], {
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        SIP_HOST: HOST,
        FREEPBX_CT: "121",
        CADDY_CERT_DIR: caddy,
        ASTERISK_KEYS_DIR: keys,
        ALLOW_NON_LE: "1",
        SIP_CERT_SYNC_IDLE_WAIT: "0",
        SIP_CERT_SYNC_POLL: "1",
        SIP_CERT_SYNC_RESTART_WAIT: "2",
        FAKE_LOG: log,
        FAKE_CHANNELS: channels,
        ...env,
      },
    });
    return { status: r.status, out: r.stdout + r.stderr, calls: readFileSync(log, "utf8") };
  };
  const live = (ext) => (existsSync(join(keys, `phonehome-sip.${ext}`)) ? readFileSync(join(keys, `phonehome-sip.${ext}`), "utf8") : null);
  const source = (ext) => readFileSync(join(caddy, `${HOST}.${ext}`), "utf8");
  const busy = () => writeFileSync(channels, "PJSIP/2002-00000001!from-internal!...!Up\n");
  return { run, live, source, busy, caddy };
}

// Count the fake asterisk's own log lines; `pct exec` logs each call once more.
const restarts = (calls) => (calls.match(/^asterisk -rx core restart now$/gm) || []).length;
const polls = (calls) => (calls.match(/^asterisk -rx core show channels concise$/gm) || []).length;
const pushes = (calls) => (calls.match(/^pct push /gm) || []).length;

test("first sync pushes crt, key and pem, then restarts Asterisk once and never reloads", (t) => {
  const s = setup(t);
  const r = s.run();
  assert.equal(r.status, 0, r.out);
  assert.equal(pushes(r.calls), 3);
  assert.equal(restarts(r.calls), 1);
  assert.equal(s.live("crt"), s.source("crt"));
  assert.equal(s.live("key"), s.source("key"));
  assert.equal(s.live("pem"), s.source("crt") + s.source("key"));
  assert.match(r.out, /Asterisk restarted/);
  assert.doesNotMatch(r.calls, /fwconsole|reload/);
});

test("an unchanged cert is neither pushed nor loaded, and the lines are not even polled", (t) => {
  const s = setup(t);
  assert.equal(s.run().status, 0);
  const r = s.run();
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /unchanged/);
  assert.equal(pushes(r.calls), 0);
  assert.equal(restarts(r.calls), 0);
  assert.equal(polls(r.calls), 0);
});

test("a renewed cert during a call changes nothing and defers with 75", (t) => {
  const s = setup(t);
  assert.equal(s.run().status, 0);
  const before = s.live("crt");
  makeCert(s.caddy, "renewed");
  s.busy();
  const r = s.run();
  assert.equal(r.status, 75, r.out);
  assert.match(r.out, /1 SIP call leg\(s\) still up/);
  assert.equal(pushes(r.calls), 0);
  assert.equal(restarts(r.calls), 0);
  assert.equal(s.live("crt"), before);
  // The next run, once the line is idle, installs it.
  rmSync(join(dirname(s.caddy), "channels.txt"));
  const next = s.run();
  assert.equal(next.status, 0, next.out);
  assert.equal(restarts(next.calls), 1);
  assert.equal(s.live("crt"), s.source("crt"));
});

test("it waits for a call to end within SIP_CERT_SYNC_IDLE_WAIT, then installs", (t) => {
  const s = setup(t);
  s.busy();
  const r = s.run({ SIP_CERT_SYNC_IDLE_WAIT: "5", FAKE_CALL_ENDS: "1" });
  assert.equal(r.status, 0, r.out);
  assert.equal(polls(r.calls), 2);
  assert.equal(restarts(r.calls), 1);
  assert.equal(s.live("crt"), s.source("crt"));
});

test("Asterisk not answering defers with 75 and pushes nothing", (t) => {
  const s = setup(t);
  const r = s.run({ FAKE_ASTERISK_DOWN: "1" });
  assert.equal(r.status, 75, r.out);
  assert.equal(pushes(r.calls), 0);
  assert.equal(s.live("crt"), null);
  assert.doesNotMatch(r.calls, /fwconsole/);
});

test("a restart that does not happen exits 1 and never falls back to a reload", (t) => {
  const s = setup(t);
  const r = s.run({ FAKE_RESTART_FAIL: "1" });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /did not restart within 2s/);
  assert.doesNotMatch(r.calls, /fwconsole|reload/);
});

test("SIP_HOST falls back to SIP_PUBLIC_HOST from the syncd env", (t) => {
  const s = setup(t);
  const r = s.run({ SIP_HOST: "", SIP_PUBLIC_HOST: HOST });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, new RegExp(`synced LE cert for ${HOST.replace(/\./g, "\\.")}`));
});

test("no host at all is an error before anything runs", (t) => {
  const s = setup(t);
  const r = s.run({ SIP_HOST: "", SIP_PUBLIC_HOST: "" });
  assert.equal(r.status, 1);
  assert.match(r.out, /SIP_HOST is required/);
  assert.equal(r.calls, "");
});

test("SIP_CERT_SYNC_FORCE re-pushes an unchanged cert, still only when idle", (t) => {
  const s = setup(t);
  assert.equal(s.run().status, 0);
  s.busy();
  assert.equal(s.run({ SIP_CERT_SYNC_FORCE: "1" }).status, 75);
  rmSync(join(dirname(s.caddy), "channels.txt"));
  const r = s.run({ SIP_CERT_SYNC_FORCE: "1" });
  assert.equal(r.status, 0, r.out);
  assert.equal(restarts(r.calls), 1);
});
