#!/usr/bin/env node
// End-to-end check across real processes: control plane + Mothership + browser (Playwright).
// Renewal delivery, push-relay token issuance, and the billing-portal path.
// Uses a throwaway Ed25519 key — never the production signing key.
// Usage: npm run build && [PW_CHANNEL=chrome] node scripts/verify-renewal-e2e.mjs
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { ROOT, sleep, waitForFile } from "./lib/screenshot-session.mjs";

const CONTROL_PORT = 18791;
const HUB_PORT = 18789;
const base = `http://127.0.0.1:${HUB_PORT}`;
const control = `http://127.0.0.1:${CONTROL_PORT}`;
const INSTANCE = "phinst_cccccccccccccccccccccccc";
const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
const privatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();

function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${body}.${crypto.sign(null, Buffer.from(body, "utf8"), privateKey).toString("base64url")}`;
}
const now = Math.floor(Date.now() / 1000);
const current = { v: 1, kind: "licensed", instanceId: INSTANCE, iat: now, exp: now + 10 * 86400 };
const renewed = { v: 1, kind: "licensed", instanceId: INSTANCE, iat: now, exp: current.exp + 365 * 86400 };
const currentBlob = sign(current);
const renewedBlob = sign(renewed);

const results = [];
const check = (name, ok, detail = "") => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};

// Control DB with the renewal on file (as invoice.paid would leave it).
const controlDir = fs.mkdtempSync(path.join(os.tmpdir(), "ph-e2e-control-"));
const { openControlDb, createHostLicenseCheckoutRow, activateHostLicenseRow } = await import(
  path.join(ROOT, "control/dist/db.js")
);
const cdb = openControlDb(path.join(controlDir, "control.db"));
for (const [session, blob, exp] of [
  ["cs_first", currentBlob, current.exp],
  ["renew_sub_e2e_in_1", renewedBlob, renewed.exp],
]) {
  createHostLicenseCheckoutRow(cdb, { mothershipInstanceId: INSTANCE, ownerEmail: "host@example.com", stripeCheckoutSessionId: session });
  activateHostLicenseRow(cdb, {
    checkoutSessionId: session,
    stripeCustomerId: "cus_e2e",
    stripeSubscriptionId: "sub_e2e",
    licenseBlob: blob,
    expiresAt: new Date(exp * 1000).toISOString(),
  });
}
cdb.close();

const logs = { control: "", hub: "" };
const controlProc = spawn("node", ["control/dist/index.js"], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(CONTROL_PORT), CONTROL_DATA_DIR: controlDir, HOST_LICENSE_PRIVATE_KEY: privatePem },
  stdio: ["ignore", "pipe", "pipe"],
});
controlProc.stdout.on("data", (d) => (logs.control += d));
controlProc.stderr.on("data", (d) => (logs.control += d));

const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), "ph-e2e-hub-"));
fs.writeFileSync(
  path.join(hubDir, "host-license.json"),
  JSON.stringify({ instanceId: INSTANCE, trialStartedAt: new Date(Date.now() - 400 * 86400e3).toISOString(), licenseBlob: currentBlob })
);
const hub = spawn("node", ["server/dist/index.js"], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT: String(HUB_PORT),
    DATA_DIR: hubDir,
    PUBLIC_BASE_URL: base,
    NODE_ENV: "development",
    HOST_LICENSE_PUBLIC_KEY: publicPem,
    PHONEHOME_CONTROL_URL: control,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
hub.stdout.on("data", (d) => (logs.hub += d));
hub.stderr.on("data", (d) => (logs.hub += d));

try {
  const code = await waitForFile(path.join(hubDir, "HOST_CODE.txt"));
  await sleep(800);
  const login = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, displayName: "Host" }),
  });
  const session = login.headers.get("set-cookie")?.match(/kl_session=([^;]+)/)?.[1];
  if (!session) throw new Error("host login failed");
  const { api } = await import("./lib/screenshot-session.mjs");
  const { household } = await api(base, session, "POST", "/api/households", { name: "East" });
  await api(base, session, "POST", `/api/households/${household.id}/lines`, { name: "Host", type: "softphone", mode: "parent" });

  // Push-relay token from the real control plane (trial/license window).
  const token = await fetch(`${control}/v1/push/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ instanceId: INSTANCE, license: currentBlob }),
  }).then((r) => r.json());
  check("control issues a licensed push-relay token", token.kind === "licensed" && typeof token.token === "string");

  const browser = await chromium.launch({ channel: process.env.PW_CHANNEL || undefined, headless: true });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await context.addCookies([{ name: "kl_session", value: session, domain: "127.0.0.1", path: "/" }]);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.addInitScript((sid) => {
    localStorage.setItem("kl_session", sid);
    localStorage.setItem("kl_tutorial_v9", "1");
    localStorage.setItem("kl_how_it_works_install_v1", "1");
    localStorage.setItem("kl_setup_dismissed_v1", "1");
    localStorage.setItem("kl_nav", "phone");
  }, session);
  await page.goto(base, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('.dock [data-nav="controls"]', { timeout: 30000 });
  await sleep(1500);
  await page.click('[data-nav="controls"]');
  await sleep(1000);
  await page.click("#parent-mothership-toggle");
  await sleep(1000);
  const before = await page.evaluate(() => fetch("/api/license", { credentials: "same-origin" }).then((r) => r.json()));
  check("license is active with ~10 days left before renewal", before.state === "licensed" && before.daysLeft <= 11, `${before.state} ${before.daysLeft}`);

  const hasPanelButton = await page.locator("#host-license-check-renewal").count();
  if (hasPanelButton) {
    await page.click("#host-license-check-renewal");
    await sleep(2000);
    const pageText = (await page.locator("body").innerText()).replace(/\s+/g, " ");
    check("UI 'Check for a renewed license now' installs the renewal and confirms it", /Renewed license installed/.test(pageText));
  } else {
    // Same endpoint the button calls.
    const res = await page.evaluate(() =>
      fetch("/api/license/check-renewal", { method: "POST", credentials: "same-origin" }).then((r) => r.json())
    );
    check("check-renewal endpoint installs the renewal (panel not on screen)", res.changed === true, JSON.stringify(res).slice(0, 160));
  }
  const after = await page.evaluate(() => fetch("/api/license", { credentials: "same-origin" }).then((r) => r.json()));
  check("license now runs ~375 days", after.state === "licensed" && after.daysLeft >= 370, `${after.state} ${after.daysLeft}`);
  const stored = JSON.parse(fs.readFileSync(path.join(hubDir, "host-license.json"), "utf8"));
  check("renewed blob persisted on the Mothership", stored.licenseBlob === renewedBlob);

  if (await page.locator("#host-license-billing").count()) {
    await page.click("#host-license-billing");
    await sleep(2000);
    const billingStatus = await page.locator("#host-license-action-status").innerText();
    check("UI 'Manage billing / cancel' reaches control and shows its error", /STRIPE_SECRET_KEY/.test(billingStatus), billingStatus);
  } else {
    check("UI shows 'Manage billing / cancel' for a paid license", false, "button missing");
  }
  const portal = await page.evaluate(() =>
    fetch("/api/license/billing-portal", { method: "POST", credentials: "same-origin" }).then(async (r) => ({ status: r.status, body: await r.json() }))
  );
  check(
    "billing portal request reaches control and Stripe step (no Stripe key in this test)",
    portal.status === 502 && /STRIPE_SECRET_KEY/.test(String(portal.body.error)),
    JSON.stringify(portal)
  );
  check("no JS errors", errors.length === 0, errors.join(" | ").slice(0, 200));
  await browser.close();
} catch (e) {
  console.error("e2e failed:", e);
  results.push(false);
} finally {
  hub.kill("SIGTERM");
  controlProc.kill("SIGTERM");
  fs.rmSync(hubDir, { recursive: true, force: true });
  fs.rmSync(controlDir, { recursive: true, force: true });
  const failed = results.filter((ok) => !ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
}
