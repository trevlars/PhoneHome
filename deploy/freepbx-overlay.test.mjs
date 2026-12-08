import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  EXAMPLE_SIP_HOST,
  OVERLAY_FILES,
  liveLocalNets,
  normalizeAsteriskConf,
  planOverlay,
  renderOverlayFile,
  resolveSite,
} from "./freepbx-overlay.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoDir = join(here, "..", "bridged", "freepbx");
const SITE = { sipHost: "family.example.net", localNet: ["10.20.30.0/24"] };

function repoFiles() {
  return new Map(OVERLAY_FILES.map((f) => [f.name, readFileSync(join(repoDir, f.name), "utf8")]));
}

/** A FreePBX that already runs this site's overlay, with its own (older) comments. */
function liveFiles() {
  const live = new Map();
  for (const [name, text] of repoFiles()) {
    const rendered = renderOverlayFile(name, text, SITE);
    const isConf = name.endsWith(".conf");
    live.set(name, isConf ? `; installed by an older deploy\n${rendered.replace(/^;.*$/gm, "; old comment")}` : rendered);
  }
  return live;
}

test("every overlay file the deploy installs is in the checkout", () => {
  const names = new Set(readdirSync(repoDir));
  for (const f of OVERLAY_FILES) assert.ok(names.has(f.name), f.name);
});

test("normalizeAsteriskConf keeps what Asterisk reads and drops comments", () => {
  const text = "; header\n[ctx]  \nexten => 1,1,Set(X=a\\;b) ; why\n\n   \nsame => n,Hangup()\n";
  assert.equal(normalizeAsteriskConf(text), "[ctx]\nexten => 1,1,Set(X=a\\;b)\nsame => n,Hangup()");
});

test("liveLocalNets ignores commented-out local_net lines", () => {
  const text = "[t]\n;local_net=10.0.0.0/8\nlocal_net=10.0.4.0/24 ; house\nlocal_net=10.0.6.0/24\n";
  assert.deepEqual(liveLocalNets(text), ["10.0.4.0/24", "10.0.6.0/24"]);
});

test("resolveSite never falls back to the checked-in example host", () => {
  assert.throws(() => resolveSite({ sipHost: "", liveTransport: "" }), /SIP_PUBLIC_HOST/);
  assert.throws(() => resolveSite({ sipHost: EXAMPLE_SIP_HOST, liveTransport: "" }), /SIP_PUBLIC_HOST/);
  assert.throws(() => resolveSite({ sipHost: "bad host;x", liveTransport: "" }), /not a hostname/);
});

test("resolveSite keeps the live local_net unless FREEPBX_LOCAL_NET is set", () => {
  const live = "[t]\nlocal_net=10.0.4.0/24\n";
  assert.deepEqual(resolveSite({ sipHost: "a.example.net", liveTransport: live }).localNet, ["10.0.4.0/24"]);
  assert.deepEqual(
    resolveSite({ sipHost: "a.example.net", localNet: "10.1.0.0/24, 10.2.0.0/24", liveTransport: live }).localNet,
    ["10.1.0.0/24", "10.2.0.0/24"]
  );
  assert.deepEqual(resolveSite({ sipHost: "a.example.net", localNet: "none", liveTransport: live }).localNet, []);
  assert.throws(() => resolveSite({ sipHost: "a.example.net" }), /FREEPBX_LOCAL_NET/);
  assert.throws(() => resolveSite({ sipHost: "a.example.net", localNet: "lan" }), /not an IPv4/);
});

test("the transport is rendered with the site's host and local_net, not the examples", () => {
  const out = renderOverlayFile("pjsip.transports_custom.conf", repoFiles().get("pjsip.transports_custom.conf"), SITE);
  const conf = normalizeAsteriskConf(out);
  assert.match(conf, /^external_media_address=family\.example\.net$/m);
  assert.match(conf, /^external_signaling_address=family\.example\.net$/m);
  assert.deepEqual(liveLocalNets(out), ["10.20.30.0/24"]);
  assert.ok(!out.includes(EXAMPLE_SIP_HOST));
  assert.ok(!/^local_net=192\.168\.1\.0\/24$/m.test(out));
});

test("a comment-only change pushes no Asterisk config and does not reload", () => {
  const plan = planOverlay({ repo: repoFiles(), live: liveFiles(), site: SITE });
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(plan.pushes.map((p) => p.name), []);
  assert.equal(plan.reload, false);
});

test("a real dialplan change is pushed and reloads", () => {
  const repo = repoFiles();
  repo.set("extensions_custom.conf", `${repo.get("extensions_custom.conf")}\n[phonehome-new]\nexten => s,1,Hangup()\n`);
  const plan = planOverlay({ repo, live: liveFiles(), site: SITE });
  assert.deepEqual(plan.pushes.map((p) => p.name), ["extensions_custom.conf"]);
  assert.equal(plan.reload, true);
});

test("a changed or missing non-Asterisk file is pushed without a reload", () => {
  const live = liveFiles();
  live.set("phonehome-sip-lanonly.sh", live.get("phonehome-sip-lanonly.sh").replace("# Idempotent", "# idempotent"));
  live.delete("logrotate-phonehome-asterisk");
  const plan = planOverlay({ repo: repoFiles(), live, site: SITE });
  assert.deepEqual(plan.pushes.map((p) => p.name).sort(), ["logrotate-phonehome-asterisk", "phonehome-sip-lanonly.sh"]);
  assert.equal(plan.reload, false);
});

test("a different SIP host or local_net on the box is a real change", () => {
  const plan = planOverlay({ repo: repoFiles(), live: liveFiles(), site: { ...SITE, localNet: ["10.9.9.0/24"] } });
  assert.deepEqual(plan.pushes.map((p) => p.name), ["pjsip.transports_custom.conf"]);
  assert.equal(plan.reload, true);
});

test("force pushes every Asterisk file and reloads", () => {
  const plan = planOverlay({ repo: repoFiles(), live: liveFiles(), site: SITE, force: true });
  assert.deepEqual(
    plan.pushes.map((p) => p.name),
    OVERLAY_FILES.filter((f) => f.kind === "asterisk").map((f) => f.name)
  );
  assert.equal(plan.reload, true);
});

test("an example host outside the transport file is refused", () => {
  const repo = repoFiles();
  repo.set("extensions_custom.conf", `${repo.get("extensions_custom.conf")}\nexten => 9,1,Dial(PJSIP/x@${EXAMPLE_SIP_HOST})\n`);
  const plan = planOverlay({ repo, live: liveFiles(), site: SITE });
  assert.match(plan.errors.join("\n"), /extensions_custom\.conf still contains mothership\.example/);
});

test("CLI plan writes only the files to push and says whether to reload", () => {
  const tmp = mkdtempSync(join(tmpdir(), "freepbx-overlay-"));
  try {
    const liveDir = join(tmp, "live");
    const outDir = join(tmp, "out");
    mkdirSync(liveDir);
    for (const [name, text] of liveFiles()) writeFileSync(join(liveDir, name), text);
    writeFileSync(join(liveDir, "rtp_custom.conf"), "[general]\nrtpstart=10000\n");
    const stdout = execFileSync(
      process.execPath,
      [join(here, "freepbx-overlay.mjs"), "plan", "--repo", repoDir, "--live", liveDir, "--out", outDir, "--sip-host", SITE.sipHost],
      { encoding: "utf8" }
    );
    const lines = stdout.trim().split("\n").map((l) => l.split("\t"));
    assert.deepEqual(lines, [
      ["push", "rtp_custom.conf", "/etc/asterisk/rtp_custom.conf", "asterisk", "0644"],
      ["reload", "yes"],
    ]);
    assert.deepEqual(readdirSync(outDir), ["rtp_custom.conf"]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("CLI plan refuses a CT without SIP_PUBLIC_HOST", () => {
  const tmp = mkdtempSync(join(tmpdir(), "freepbx-overlay-"));
  try {
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [join(here, "freepbx-overlay.mjs"), "plan", "--repo", repoDir, "--live", tmp, "--out", join(tmp, "out"), "--sip-host", ""],
          { encoding: "utf8", stdio: "pipe" }
        ),
      (e) => e.status === 2 && /SIP_PUBLIC_HOST/.test(String(e.stderr))
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
