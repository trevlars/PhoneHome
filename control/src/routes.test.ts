import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { openControlDb, type ControlDb } from "./db.js";
import { createControlApp } from "./index.js";

const INSTANCE = "phinst_0123456789abcdef01234567";

async function withControl(
  fn: (ctx: { base: string; db: ControlDb; publicKey: crypto.KeyObject }) => Promise<void>,
  db: ControlDb = openControlDb(":memory:")
): Promise<void> {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  const previous = process.env.PUSH_TOKEN_PRIVATE_KEY;
  process.env.PUSH_TOKEN_PRIVATE_KEY = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const server = createControlApp(db).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    await fn({ base: `http://127.0.0.1:${port}`, db, publicKey });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    if (previous === undefined) delete process.env.PUSH_TOKEN_PRIVATE_KEY;
    else process.env.PUSH_TOKEN_PRIVATE_KEY = previous;
  }
}

async function post(
  base: string,
  pathname: string,
  body: unknown,
  headers: Record<string, string> = {}
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${base}${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

function claimsOf(token: string, publicKey: crypto.KeyObject): Record<string, unknown> {
  const [body, sig] = token.split(".");
  assert.ok(crypto.verify(null, Buffer.from(body!, "utf8"), publicKey, Buffer.from(sig!, "base64url")));
  return JSON.parse(Buffer.from(body!, "base64url").toString("utf8")) as Record<string, unknown>;
}

test("any registered Mothership gets a 7-day push token; first request registers it", async () => {
  await withControl(async ({ base, db, publicKey }) => {
    const res = await post(base, "/v1/push/token", { instanceId: INSTANCE });
    assert.equal(res.status, 200);
    const claims = claimsOf(String(res.json.token), publicKey);
    assert.equal(claims.kind, "push");
    assert.equal(claims.iid, INSTANCE);
    assert.equal(Number(claims.exp) - Number(claims.iat), 7 * 86400);
    assert.equal(Date.parse(String(res.json.expires_at)), Number(claims.exp) * 1000);
    const row = db
      .prepare(`SELECT first_seen_at, last_token_at FROM push_relay_instances WHERE mothership_instance_id = ?`)
      .get(INSTANCE) as { first_seen_at: string; last_token_at: string } | undefined;
    assert.ok(row?.first_seen_at && row.last_token_at);
  });
});

test("token issuance does not depend on any license, trial, or age", async () => {
  await withControl(async ({ base, db, publicKey }) => {
    // Registered 400 days ago: long past the old 30-day trial and any grace period.
    db.prepare(`INSERT INTO push_relay_instances (mothership_instance_id, first_seen_at) VALUES (?, ?)`).run(
      INSTANCE,
      new Date(Date.now() - 400 * 86400 * 1000).toISOString()
    );
    const old = await post(base, "/v1/push/token", { instanceId: INSTANCE });
    assert.equal(old.status, 200);
    assert.equal(claimsOf(String(old.json.token), publicKey).iid, INSTANCE);
    // Motherships from before the change still send a license blob; it is ignored, valid or not.
    const withLicense = await post(base, "/v1/push/token", { instanceId: INSTANCE, license: "not.a-license" });
    assert.equal(withLicense.status, 200);
    assert.equal(old.json.entitlement_end, undefined);
  });
});

test("a control.db from before the Mothership became free still opens and issues tokens", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ph-control-legacy-"));
  const file = path.join(dir, "control.db");
  try {
    const legacy = new Database(file);
    legacy.exec(`
      CREATE TABLE organizations (id TEXT PRIMARY KEY, stripe_customer_id TEXT UNIQUE, owner_email TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE host_licenses (id TEXT PRIMARY KEY, mothership_instance_id TEXT NOT NULL, owner_email TEXT NOT NULL,
        stripe_customer_id TEXT, stripe_subscription_id TEXT, stripe_checkout_session_id TEXT UNIQUE, license_blob TEXT,
        expires_at TEXT, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE push_relay_instances (mothership_instance_id TEXT PRIMARY KEY, first_seen_at TEXT NOT NULL,
        last_token_at TEXT);
      CREATE INDEX idx_host_licenses_instance ON host_licenses(mothership_instance_id);
    `);
    const longAgo = new Date(Date.now() - 800 * 86400 * 1000).toISOString();
    legacy
      .prepare(
        `INSERT INTO host_licenses (id, mothership_instance_id, owner_email, license_blob, expires_at, status, created_at, updated_at)
         VALUES ('hlic_1', ?, 'host@example.com', 'expired.blob', ?, 'active', ?, ?)`
      )
      .run(INSTANCE, longAgo, longAgo, longAgo);
    legacy
      .prepare(`INSERT INTO push_relay_instances (mothership_instance_id, first_seen_at) VALUES (?, ?)`)
      .run(INSTANCE, longAgo);
    legacy.close();

    const db = openControlDb(file);
    try {
      await withControl(async ({ base }) => {
        const res = await post(base, "/v1/push/token", { instanceId: INSTANCE });
        assert.equal(res.status, 200, "an expired license on file changes nothing");
      }, db);
      // Old tables and rows are left alone.
      const kept = db.prepare(`SELECT COUNT(*) AS n FROM host_licenses`).get() as { n: number };
      assert.equal(kept.n, 1);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("removed billing endpoints are gone", async () => {
  await withControl(async ({ base }) => {
    for (const pathname of [
      "/v1/webhooks/stripe",
      "/v1/checkout/session",
      "/v1/host-license/checkout",
      "/v1/host-license/latest",
      "/v1/host-license/portal",
      "/v1/admin/host-license/issue",
      "/v1/admin/instances",
    ]) {
      assert.equal((await post(base, pathname, {})).status, 404, pathname);
    }
    for (const pathname of ["/v1/plans", "/v1/host-license/product", "/v1/host-license/referral?code=X"]) {
      assert.equal((await fetch(`${base}${pathname}`)).status, 404, pathname);
    }
  });
});

test("bad instance ids are refused, and without a signing key the endpoint says so", async () => {
  await withControl(async ({ base }) => {
    for (const instanceId of ["*", "phinst_0123456789ABCDEF01234567", "phinst_0123456789abcdef0123456789", ""]) {
      assert.equal((await post(base, "/v1/push/token", { instanceId })).status, 400, instanceId);
    }
  });
  const previous = { push: process.env.PUSH_TOKEN_PRIVATE_KEY, legacy: process.env.HOST_LICENSE_PRIVATE_KEY };
  delete process.env.PUSH_TOKEN_PRIVATE_KEY;
  delete process.env.HOST_LICENSE_PRIVATE_KEY;
  const server = createControlApp(openControlDb(":memory:")).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    const res = await post(`http://127.0.0.1:${port}`, "/v1/push/token", { instanceId: INSTANCE });
    assert.equal(res.status, 503);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    if (previous.push !== undefined) process.env.PUSH_TOKEN_PRIVATE_KEY = previous.push;
    if (previous.legacy !== undefined) process.env.HOST_LICENSE_PRIVATE_KEY = previous.legacy;
  }
});

test("rate limits: new Motherships per network per day, and token requests per Mothership per hour", async () => {
  await withControl(async ({ base }) => {
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const id = `phinst_${String(i).repeat(24)}`;
      statuses.push((await post(base, "/v1/push/token", { instanceId: id }, { "x-forwarded-for": "198.51.100.7" })).status);
    }
    assert.deepEqual(statuses, [200, 200, 200, 429]);
    // A known Mothership keeps getting tokens from that network.
    const again = await post(base, "/v1/push/token", { instanceId: `phinst_${"0".repeat(24)}` }, { "x-forwarded-for": "198.51.100.7" });
    assert.equal(again.status, 200);

    // One Mothership: 12 tokens an hour, wherever the requests come from.
    const perInstance: number[] = [];
    for (let i = 0; i < 13; i++) {
      perInstance.push(
        (await post(base, "/v1/push/token", { instanceId: INSTANCE }, { "x-forwarded-for": `203.0.113.${i + 1}` })).status
      );
    }
    assert.deepEqual(perInstance, [...Array(12).fill(200), 429]);
  });
});

test("behind Cloudflare (CLIENT_IP_HEADER=cf-connecting-ip), rotating X-Forwarded-For does not dodge the limits", async () => {
  const previous = process.env.CLIENT_IP_HEADER;
  process.env.CLIENT_IP_HEADER = "cf-connecting-ip";
  try {
    await withControl(async ({ base }) => {
      const statuses: number[] = [];
      for (let i = 0; i < 4; i++) {
        const id = `phinst_${String(i + 4).repeat(24)}`;
        const headers = { "cf-connecting-ip": "198.51.100.9", "x-forwarded-for": `192.0.2.${i + 1}` };
        statuses.push((await post(base, "/v1/push/token", { instanceId: id }, headers)).status);
      }
      assert.deepEqual(statuses, [200, 200, 200, 429]);
      // Another real client address has its own allowance.
      const other = await post(base, "/v1/push/token", { instanceId: `phinst_${"8".repeat(24)}` }, { "cf-connecting-ip": "203.0.113.50" });
      assert.equal(other.status, 200);
    });
  } finally {
    if (previous === undefined) delete process.env.CLIENT_IP_HEADER;
    else process.env.CLIENT_IP_HEADER = previous;
  }
});
