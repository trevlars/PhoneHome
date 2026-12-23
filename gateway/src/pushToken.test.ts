import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { pushDataFields } from "./apns.js";
import { verifyPushToken } from "./auth.js";
import { createGatewayApp } from "./index.js";

const IID = "phinst_0123456789abcdef01234567";

function keys() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  return {
    privateKey,
    publicPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

function sign(claims: Record<string, unknown>, privateKey: crypto.KeyObject): string {
  const body = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const sig = crypto.sign(null, Buffer.from(body, "utf8"), privateKey).toString("base64url");
  return `${body}.${sig}`;
}

test("control-issued push tokens verify; other kinds, expired, and forged tokens do not", () => {
  const k = keys();
  const now = 1_000_000;
  const good = sign({ v: 1, kind: "push", iid: IID, iat: now, exp: now + 3600 }, k.privateKey);
  assert.equal(verifyPushToken(good, k.publicPem, now + 1).iid, IID);
  assert.throws(() => verifyPushToken(good, k.publicPem, now + 3601), /Expired/);
  // Tokens issued before the relay was free carried a "basis" claim; they still verify until they expire.
  const older = sign({ v: 1, kind: "push", iid: IID, basis: "trial", iat: now, exp: now + 3600 }, k.privateKey);
  assert.equal(verifyPushToken(older, k.publicPem, now + 1).iid, IID);
  // Same key, different kind (the old signed host licenses): never a push token.
  const otherKind = sign({ v: 1, kind: "licensed", instanceId: IID, iat: now, exp: now + 3600 }, k.privateKey);
  assert.throws(() => verifyPushToken(otherKind, k.publicPem, now + 1), /Invalid/);
  const forged = sign({ v: 1, kind: "push", iid: IID, iat: now, exp: now + 3600 }, keys().privateKey);
  assert.throws(() => verifyPushToken(forged, k.publicPem, now + 1), /Invalid/);
  const tooLong = sign({ v: 1, kind: "push", iid: IID, iat: now, exp: now + 30 * 86400 }, k.privateKey);
  assert.throws(() => verifyPushToken(tooLong, k.publicPem, now + 1), /Expired/);
});

test("gateway accepts a push token and relays ciphertext without cleartext fields", async () => {
  const k = keys();
  const previous = process.env.PUSH_TOKEN_PUBLIC_KEY;
  process.env.PUSH_TOKEN_PUBLIC_KEY = k.publicPem;
  let relayed: Record<string, unknown> | null = null;
  const app = createGatewayApp(async (_kind, request) => {
    relayed = pushDataFields(request.payload);
    return { ok: true, status: 200, production: true };
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  try {
    const now = Math.floor(Date.now() / 1000);
    const token = sign({ v: 1, kind: "push", iid: IID, iat: now, exp: now + 3600 }, k.privateKey);
    const port = (server.address() as AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${port}/v1/push/ios/voip`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        deviceToken: "a".repeat(64),
        payload: { callId: "call_1", v: 1, kid: "0123456789abcdef", enc: "ciphertext-blob" },
      }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(relayed, { callId: "call_1", v: 1, kid: "0123456789abcdef", enc: "ciphertext-blob" });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    if (previous === undefined) delete process.env.PUSH_TOKEN_PUBLIC_KEY;
    else process.env.PUSH_TOKEN_PUBLIC_KEY = previous;
  }
});

test("encrypted payload fields replace cleartext even if both are sent", () => {
  const out = pushDataFields({ callId: "c", enc: "x", kid: "k", v: 1, callerName: "Grandma", toLineId: "l" });
  assert.deepEqual(out, { callId: "c", v: 1, kid: "k", enc: "x" });
});

test("self-hosted tokens cannot relay cleartext caller names or custom alert text", async () => {
  const k = keys();
  const previous = process.env.PUSH_TOKEN_PUBLIC_KEY;
  process.env.PUSH_TOKEN_PUBLIC_KEY = k.publicPem;
  let relayed: Record<string, unknown> | null = null;
  const app = createGatewayApp(async (_kind, request) => {
    relayed = request.payload;
    return { ok: true, status: 200 };
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  try {
    const now = Math.floor(Date.now() / 1000);
    const token = sign({ v: 1, kind: "push", iid: IID, iat: now, exp: now + 3600 }, k.privateKey);
    const port = (server.address() as AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${port}/v1/push/ios/alert`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        deviceToken: "b".repeat(64),
        payload: { callId: "spoof-1", callerName: "Mom", handle: "line_x", title: "Mom", body: "Pick up!", type: "incoming_call" },
      }),
    });
    assert.equal(res.status, 200);
    const p = relayed as unknown as Record<string, unknown>;
    assert.equal(p.callerName, "PhoneHome");
    assert.equal(p.title, "PhoneHome");
    assert.equal(p.body, "Incoming call");
    assert.equal(p.handle, "line_x");
    assert.doesNotMatch(JSON.stringify(p), /Mom|Pick up/);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    if (previous === undefined) delete process.env.PUSH_TOKEN_PUBLIC_KEY;
    else process.env.PUSH_TOKEN_PUBLIC_KEY = previous;
  }
});
