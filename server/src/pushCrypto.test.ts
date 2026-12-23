import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { buildAlertPushBody, buildVoipPushBody } from "./apnsVoip.js";
import {
  GENERIC_PUSH_CALLER,
  callPushPayload,
  openPushFields,
  parsePushKey,
  pushKeyId,
  sealPushFields,
} from "./pushCrypto.js";

const fields = {
  callId: "call_123",
  handle: "line_from",
  callerName: "Grandma",
  fromLineId: "line_from",
  toLineId: "line_to",
};

test("push key parses base64 and base64url of 32 bytes only", () => {
  const raw = crypto.randomBytes(32);
  const a = parsePushKey(raw.toString("base64"));
  const b = parsePushKey(raw.toString("base64url"));
  assert.ok(a && b);
  assert.equal(a.kid, b.kid);
  assert.equal(a.kid, pushKeyId(raw));
  assert.equal(a.kid.length, 16);
  assert.equal(parsePushKey(crypto.randomBytes(16).toString("base64")), null);
  assert.equal(parsePushKey("not base64!"), null);
  assert.equal(parsePushKey(""), null);
  assert.equal(parsePushKey(undefined), null);
});

test("sealed fields round-trip and are bound to the call id", () => {
  const key = parsePushKey(crypto.randomBytes(32).toString("base64"))!;
  const sealed = sealPushFields(key, "call_123", { callerName: "Grandma", toLineId: "line_to" });
  assert.equal(sealed.v, 1);
  assert.equal(sealed.kid, key.kid);
  assert.doesNotMatch(sealed.enc, /Grandma/);
  assert.deepEqual(openPushFields(key, "call_123", sealed.enc), {
    callerName: "Grandma",
    toLineId: "line_to",
  });
  assert.throws(() => openPushFields(key, "call_other", sealed.enc));
  const wrong = parsePushKey(crypto.randomBytes(32).toString("base64"))!;
  assert.throws(() => openPushFields(wrong, "call_123", sealed.enc));
});

test("keyed devices get only call id + ciphertext in VoIP and alert bodies", () => {
  const key = parsePushKey(crypto.randomBytes(32).toString("base64"))!;
  const payload = callPushPayload(fields, key);
  const voip = buildVoipPushBody(payload);
  const alert = buildAlertPushBody({ ...payload, title: "PhoneHome", body: "Incoming call" });
  for (const body of [voip, alert]) {
    assert.doesNotMatch(body, /Grandma|line_from|line_to/);
    const parsed = JSON.parse(body) as Record<string, unknown>;
    assert.equal(parsed.callId, "call_123");
    assert.equal(parsed.v, 1);
    assert.equal(parsed.kid, key.kid);
    assert.deepEqual(openPushFields(key, "call_123", String(parsed.enc)), {
      handle: "line_from",
      callerName: "Grandma",
      fromLineId: "line_from",
      toLineId: "line_to",
    });
  }
});

test("devices without a key keep routing ids but never see the caller's name", () => {
  const payload = callPushPayload(fields, null);
  const voip = JSON.parse(buildVoipPushBody(payload)) as Record<string, unknown>;
  assert.equal(voip.callerName, GENERIC_PUSH_CALLER);
  assert.equal(voip.toLineId, "line_to");
  assert.equal(voip.fromLineId, "line_from");
  assert.equal("enc" in voip, false);
  assert.doesNotMatch(JSON.stringify(voip), /Grandma/);
});
