#!/usr/bin/env node
// End-to-end browser check of the host-license UI (Playwright).
// Expired trial: the host sees the keep-working banner + license panel; another parent on the
// LAN address sees nothing billing-related and gets 403 from /api/license.
// Usage: npm run build && LAN_IP=<this Mac's LAN IP> [PW_CHANNEL=chrome] node scripts/verify-license-ui.mjs
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { ROOT, api, seedSession, sleep, waitForFile } from "./lib/screenshot-session.mjs";

const PORT = 18788;
const LAN = process.env.LAN_IP;
if (!LAN) throw new Error("LAN_IP required");
const base = `http://127.0.0.1:${PORT}`;
const lanBase = `http://${LAN}:${PORT}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ph-verify-ui-"));
fs.writeFileSync(
  path.join(dataDir, "host-license.json"),
  JSON.stringify({
    instanceId: "phinst_bbbbbbbbbbbbbbbbbbbbbbbb",
    trialStartedAt: new Date(Date.now() - 60 * 86400e3).toISOString(),
    licenseBlob: null,
  })
);
const server = spawn("node", ["server/dist/index.js"], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, PUBLIC_BASE_URL: lanBase, NODE_ENV: "development" },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
server.stdout.on("data", (d) => (serverLog += d));
server.stderr.on("data", (d) => (serverLog += d));

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

async function openAs(browser, origin, host, session, { cookie = true, childMode = false } = {}) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
  // cookie=false: session restored only into localStorage (like the iOS Keychain path) — header auth only.
  if (cookie) await context.addCookies([{ name: "kl_session", value: session, domain: host, path: "/" }]);
  const page = await context.newPage();
  const errors = [];
  const licenseStatuses = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("response", (r) => {
    if (r.url().includes("/api/license")) licenseStatuses.push(r.status());
  });
  await page.addInitScript(
    ([sid, child]) => {
      localStorage.setItem("kl_session", sid);
      localStorage.setItem("kl_tutorial_v9", "1");
      localStorage.setItem("kl_how_it_works_install_v1", "1");
      localStorage.setItem("kl_nav", "phone");
      localStorage.setItem("kl_setup_dismissed_v1", "1");
      localStorage.setItem("kl_ui_theme", "modern");
      if (child) localStorage.setItem("kl_child_mode", "1");
      else localStorage.removeItem("kl_child_mode");
    },
    [session, childMode]
  );
  await page.goto(origin, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForSelector('.dock [data-nav="phone"]', { timeout: 30000 });
  await sleep(2500);
  return { context, page, errors, licenseStatuses };
}

try {
  const setupCode = await waitForFile(path.join(dataDir, "HOST_CODE.txt"));
  const hostSession = await seedSession(base, setupCode);

  // Second family: a regular parent on the LAN address (not the host).
  const reg = await fetch(`${lanBase}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "cousin_parent", password: "CousinParent9a!", displayName: "Jamie" }),
  });
  const parentSession = reg.headers.get("set-cookie")?.match(/kl_session=([^;]+)/)?.[1];
  if (!parentSession) throw new Error("parent register failed");
  const { household } = await api(lanBase, parentSession, "POST", "/api/households", { name: "West" });
  await api(lanBase, parentSession, "POST", `/api/households/${household.id}/lines`, {
    name: "Jamie",
    type: "softphone",
    mode: "parent",
  });

  const browser = await chromium.launch({ channel: process.env.PW_CHANNEL || undefined, headless: true });

  // --- Host (operator) ---
  const host = await openAs(browser, base, "127.0.0.1", hostSession);
  const banner = await host.page.locator(".host-license-banner").allInnerTexts();
  check(
    "host sees expired-trial banner with keep-working copy",
    banner.some((t) => /Trial ended — calls, house phones, and settings keep working/.test(t)),
    JSON.stringify(banner).slice(0, 160)
  );
  check("host page has no 'Calling paused' text", !(await host.page.content()).includes("Calling paused"));
  await host.page.click('[data-nav="controls"]');
  await sleep(1200);
  await host.page.click("#parent-mothership-toggle");
  await sleep(1000);
  const panel = (await host.page.locator("#parent-mothership-body").innerText()).replace(/\s+/g, " ");
  check("host panel shows Host license section", /Host license/.test(panel));
  check("host panel shows background-ringing status", /Background ringing service isn’t set up/.test(panel));
  check("host panel states nothing stops working", /Nothing stops working if the license lapses/.test(panel));
  check("host /api/license returned 200", host.licenseStatuses.includes(200), JSON.stringify(host.licenseStatuses));
  check("host page had no JS errors", host.errors.length === 0, host.errors.join(" | ").slice(0, 200));

  // --- Host session without a cookie (Keychain-style restore): license calls must send the header ---
  const headerOnly = await openAs(browser, base, "127.0.0.1", hostSession, { cookie: false });
  check(
    "host with header-only session gets /api/license 200",
    headerOnly.licenseStatuses.includes(200) && !headerOnly.licenseStatuses.includes(403),
    JSON.stringify(headerOnly.licenseStatuses)
  );
  await headerOnly.page.click('[data-nav="controls"]');
  await sleep(1200);
  await headerOnly.page.click("#parent-mothership-toggle");
  await sleep(1000);
  const headerPanel = (await headerOnly.page.locator("#parent-mothership-body").innerText()).replace(/\s+/g, " ");
  check("header-only host panel shows real license status (not 'unknown')", /Status: expired/.test(headerPanel), headerPanel.slice(0, 120));
  await headerOnly.context.close();

  // --- Child mode on the host's own device: the kid's screen never shows billing ---
  const child = await openAs(browser, base, "127.0.0.1", hostSession, { childMode: true });
  check("Child mode on the host's device shows no license banner", (await child.page.locator(".host-license-banner").count()) === 0);
  check("Child mode page has no buy/trial text", !/Trial ended|Buy on the website|Subscribe/.test(await child.page.content()));
  await child.context.close();

  // --- Another parent (not the host), via LAN address ---
  const other = await openAs(browser, lanBase, LAN, parentSession);
  const html = await other.page.content();
  check("other parent sees no license banner", (await other.page.locator(".host-license-banner").count()) === 0);
  check("other parent sees no 'Calling paused' / 'Trial ended'", !/Calling paused|Trial ended/.test(html));
  check(
    "other parent /api/license was 403 (never 200)",
    other.licenseStatuses.length > 0 && !other.licenseStatuses.includes(200),
    JSON.stringify(other.licenseStatuses)
  );
  await other.page.click('[data-nav="controls"]');
  await sleep(1200);
  const otherParent = (await other.page.locator("body").innerText()).replace(/\s+/g, " ");
  check("other parent's Parent screen has no Host license section", !/Host license|Manage billing/.test(otherParent));
  check("other parent page had no JS errors", other.errors.length === 0, other.errors.join(" | ").slice(0, 200));

  await browser.close();
} catch (e) {
  console.error("verify failed:", e);
  results.push({ name: "script", ok: false, detail: String(e) });
} finally {
  server.kill("SIGTERM");
  fs.rmSync(dataDir, { recursive: true, force: true });
  if (/\b402\b|host_license_locked/.test(serverLog)) console.log("server log mentions 402/locked!");
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
}
