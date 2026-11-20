import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { activateHostLicenseRow, createHostLicenseCheckoutRow, openControlDb, type ControlDb } from "./db.js";
import {
  issueAnnualLicensePayload,
  signHostLicense,
  verifyHostLicenseBlob,
} from "./hostLicenseSign.js";
import { createControlApp } from "./index.js";

const INSTANCE = "phinst_0123456789abcdef01234567";

function keys() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  return {
    privatePem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKey,
  };
}

async function withControl(
  fn: (ctx: { base: string; db: ControlDb; privatePem: string; publicKey: crypto.KeyObject }) => Promise<void>
): Promise<void> {
  const k = keys();
  const previous = process.env.HOST_LICENSE_PRIVATE_KEY;
  process.env.HOST_LICENSE_PRIVATE_KEY = k.privatePem;
  const db = openControlDb(":memory:");
  const server = createControlApp(db).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    await fn({ base: `http://127.0.0.1:${port}`, db, privatePem: k.privatePem, publicKey: k.publicKey });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    if (previous === undefined) delete process.env.HOST_LICENSE_PRIVATE_KEY;
    else process.env.HOST_LICENSE_PRIVATE_KEY = previous;
  }
}

function storeLicense(db: ControlDb, blob: string, exp: number, session: string, customer = "cus_test"): void {
  createHostLicenseCheckoutRow(db, {
    mothershipInstanceId: INSTANCE,
    ownerEmail: "host@example.com",
    stripeCheckoutSessionId: session,
  });
  activateHostLicenseRow(db, {
    checkoutSessionId: session,
    stripeCustomerId: customer,
    stripeSubscriptionId: "sub_test",
    licenseBlob: blob,
    expiresAt: new Date(exp * 1000).toISOString(),
  });
}

async function post(base: string, path: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

test("renewal delivery: the newest license comes back only for its own Mothership", async () => {
  await withControl(async ({ base, db, privatePem, publicKey }) => {
    const first = issueAnnualLicensePayload({ instanceId: INSTANCE });
    const firstBlob = signHostLicense(first, privatePem);
    storeLicense(db, firstBlob, first.exp, "cs_first");

    const upToDate = await post(base, "/v1/host-license/latest", { instanceId: INSTANCE, license: firstBlob });
    assert.equal(upToDate.status, 200);
    assert.equal(upToDate.json.license, null);

    const renewed = issueAnnualLicensePayload({ instanceId: INSTANCE, extendFromExpMs: first.exp * 1000 });
    const renewedBlob = signHostLicense(renewed, privatePem);
    storeLicense(db, renewedBlob, renewed.exp, "renew_sub_test_in_1");

    const latest = await post(base, "/v1/host-license/latest", { instanceId: INSTANCE, license: firstBlob });
    assert.equal(latest.status, 200);
    assert.equal(latest.json.license, renewedBlob);
    assert.equal(verifyHostLicenseBlob(String(latest.json.license), publicKey).ok, true);

    // Someone else's license (or a forged one) gets nothing.
    const otherBlob = signHostLicense(
      issueAnnualLicensePayload({ instanceId: "phinst_ffffffffffffffffffffffff" }),
      privatePem
    );
    const wrong = await post(base, "/v1/host-license/latest", { instanceId: INSTANCE, license: otherBlob });
    assert.equal(wrong.status, 401);
    const forged = await post(base, "/v1/host-license/latest", {
      instanceId: INSTANCE,
      license: signHostLicense(first, keys().privatePem),
    });
    assert.equal(forged.status, 401);
  });
});

test("push token: trial instances get a short-lived token; it is not a license", async () => {
  await withControl(async ({ base, publicKey }) => {
    const res = await post(base, "/v1/push/token", { instanceId: INSTANCE });
    assert.equal(res.status, 200);
    assert.equal(res.json.kind, "trial");
    const token = String(res.json.token);
    const [body] = token.split(".");
    const claims = JSON.parse(Buffer.from(body!, "base64url").toString("utf8")) as {
      kind: string;
      iid: string;
      exp: number;
      iat: number;
    };
    assert.equal(claims.kind, "push");
    assert.equal(claims.iid, INSTANCE);
    assert.ok(claims.exp - claims.iat <= 7 * 86400);
    // Same signing key, but never accepted as a host license.
    assert.equal(verifyHostLicenseBlob(token, publicKey).ok, false);

    const bad = await post(base, "/v1/push/token", { instanceId: "*" });
    assert.equal(bad.status, 400);
  });
});

test("push token: lapsed trial gets 402; a valid license restores it", async () => {
  await withControl(async ({ base, db, privatePem }) => {
    db.prepare(
      `INSERT INTO push_relay_instances (mothership_instance_id, first_seen_at) VALUES (?, ?)`
    ).run(INSTANCE, new Date(Date.now() - 31 * 86400 * 1000).toISOString());
    const lapsed = await post(base, "/v1/push/token", { instanceId: INSTANCE });
    assert.equal(lapsed.status, 402);
    assert.equal(lapsed.json.error, "push_not_entitled");

    const license = signHostLicense(issueAnnualLicensePayload({ instanceId: INSTANCE }), privatePem);
    const licensed = await post(base, "/v1/push/token", { instanceId: INSTANCE, license });
    assert.equal(licensed.status, 200);
    assert.equal(licensed.json.kind, "licensed");
  });
});

test("billing portal requires this Mothership's license and a Stripe customer", async () => {
  await withControl(async ({ base, db, privatePem }) => {
    const payload = issueAnnualLicensePayload({ instanceId: INSTANCE });
    const blob = signHostLicense(payload, privatePem);
    const none = await post(base, "/v1/host-license/portal", { instanceId: INSTANCE, license: blob });
    assert.equal(none.status, 404, "admin/no-Stripe licenses have no portal");

    const forged = await post(base, "/v1/host-license/portal", {
      instanceId: INSTANCE,
      license: signHostLicense(payload, keys().privatePem),
    });
    assert.equal(forged.status, 401);
    storeLicense(db, blob, payload.exp, "cs_portal", "admin_" + INSTANCE);
    const adminOnly = await post(base, "/v1/host-license/portal", { instanceId: INSTANCE, license: blob });
    assert.equal(adminOnly.status, 404);
  });
});

test("admin issue and checkout reject wildcard instance ids", async () => {
  const previous = process.env.CONTROL_ADMIN_TOKEN;
  process.env.CONTROL_ADMIN_TOKEN = "control-admin-test-token-long-enough";
  try {
    await withControl(async ({ base }) => {
      const res = await fetch(`${base}/v1/admin/host-license/issue`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${process.env.CONTROL_ADMIN_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ instanceId: "*" }),
      });
      assert.equal(res.status, 400);
      const priorPrice = process.env.STRIPE_PRICE_HOST_ANNUAL;
      const priorSecret = process.env.STRIPE_SECRET_KEY;
      process.env.STRIPE_PRICE_HOST_ANNUAL = "price_test";
      // Client construction makes no network call; validation rejects before any Stripe API use.
      process.env.STRIPE_SECRET_KEY = "sk_test_placeholder_for_validation_only";
      try {
        const checkout = await post(base, "/v1/host-license/checkout", { email: "a@b.co", instanceId: "*" });
        assert.equal(checkout.status, 400);
        assert.match(String(checkout.json.error), /instance id/);
      } finally {
        if (priorPrice === undefined) delete process.env.STRIPE_PRICE_HOST_ANNUAL;
        else process.env.STRIPE_PRICE_HOST_ANNUAL = priorPrice;
        if (priorSecret === undefined) delete process.env.STRIPE_SECRET_KEY;
        else process.env.STRIPE_SECRET_KEY = priorSecret;
      }
    });
  } finally {
    if (previous === undefined) delete process.env.CONTROL_ADMIN_TOKEN;
    else process.env.CONTROL_ADMIN_TOKEN = previous;
  }
});

test("renewal delivery is bound to the payer of the presented license", async () => {
  await withControl(async ({ base, db, privatePem }) => {
    // Victim bought and renewed; an attacker separately bought a license for the same instance id.
    const victimFirst = issueAnnualLicensePayload({ instanceId: INSTANCE });
    const victimRenewal = issueAnnualLicensePayload({ instanceId: INSTANCE, extendFromExpMs: victimFirst.exp * 1000 });
    storeLicense(db, signHostLicense(victimFirst, privatePem), victimFirst.exp, "cs_victim", "cus_victim");
    const victimRenewalBlob = signHostLicense(victimRenewal, privatePem);
    storeLicense(db, victimRenewalBlob, victimRenewal.exp, "renew_victim_1", "cus_victim");
    const attacker = issueAnnualLicensePayload({ instanceId: INSTANCE, email: "attacker@example.com" });
    const attackerBlob = signHostLicense(attacker, privatePem);
    storeLicense(db, attackerBlob, attacker.exp, "cs_attacker", "cus_attacker");

    const res = await post(base, "/v1/host-license/latest", { instanceId: INSTANCE, license: attackerBlob });
    assert.equal(res.status, 200);
    assert.equal(res.json.license, null, "attacker must not receive the victim's renewal");

    const victim = await post(base, "/v1/host-license/latest", {
      instanceId: INSTANCE,
      license: signHostLicense(victimFirst, privatePem),
    });
    assert.equal(victim.json.license, victimRenewalBlob);
  });
});

test("instance ids must be canonical, and new relay trials are capped per client", async () => {
  await withControl(async ({ base }) => {
    const upper = await post(base, "/v1/push/token", { instanceId: "phinst_0123456789ABCDEF01234567" });
    assert.equal(upper.status, 400);
    const longer = await post(base, "/v1/push/token", { instanceId: "phinst_0123456789abcdef0123456789" });
    assert.equal(longer.status, 400);
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const id = `phinst_${String(i).repeat(24)}`;
      statuses.push((await post(base, "/v1/push/token", { instanceId: id })).status);
    }
    assert.deepEqual(statuses, [200, 200, 200, 429]);
    // A known instance keeps getting tokens.
    const again = await post(base, "/v1/push/token", { instanceId: `phinst_${"0".repeat(24)}` });
    assert.equal(again.status, 200);
  });
});
