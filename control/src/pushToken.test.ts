import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isMothershipInstanceId, pushTokenPrivateKey, signPushRelayToken } from "./pushToken.js";

const KEY_ENV = [
  "PUSH_TOKEN_PRIVATE_KEY",
  "PUSH_TOKEN_PRIVATE_KEY_FILE",
  "HOST_LICENSE_PRIVATE_KEY",
  "HOST_LICENSE_PRIVATE_KEY_FILE",
] as const;

function privatePem(): string {
  return crypto.generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
}

function withKeyEnv(env: Partial<Record<(typeof KEY_ENV)[number], string>>, fn: () => void): void {
  const previous = Object.fromEntries(KEY_ENV.map((k) => [k, process.env[k]]));
  for (const k of KEY_ENV) delete process.env[k];
  Object.assign(process.env, env);
  try {
    fn();
  } finally {
    for (const k of KEY_ENV) {
      if (previous[k] === undefined) delete process.env[k];
      else process.env[k] = previous[k];
    }
  }
}

test("push tokens are Ed25519-signed and verify with the public key", () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const token = signPushRelayToken({ v: 1, kind: "push", iid: "phinst_0123456789abcdef01234567", iat: 1, exp: 2 }, pem);
  const [body, sig] = token.split(".");
  assert.ok(crypto.verify(null, Buffer.from(body!, "utf8"), publicKey, Buffer.from(sig!, "base64url")));
  assert.deepEqual(JSON.parse(Buffer.from(body!, "base64url").toString("utf8")), {
    v: 1,
    kind: "push",
    iid: "phinst_0123456789abcdef01234567",
    iat: 1,
    exp: 2,
  });
});

test("instance ids must be exactly phinst_ + 24 lowercase hex", () => {
  assert.equal(isMothershipInstanceId("phinst_0123456789abcdef01234567"), true);
  assert.equal(isMothershipInstanceId("phinst_0123456789ABCDEF01234567"), false);
  assert.equal(isMothershipInstanceId("phinst_0123456789abcdef0123456789"), false);
  assert.equal(isMothershipInstanceId("*"), false);
  assert.equal(isMothershipInstanceId("inst_abc"), false);
});

test("signing key: PUSH_TOKEN_* first, then the older HOST_LICENSE_* names", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ph-control-key-"));
  try {
    const fromFile = privatePem();
    const keyFile = path.join(dir, "push.pem");
    fs.writeFileSync(keyFile, `${fromFile}\n`);
    const inline = privatePem();

    withKeyEnv({}, () => assert.equal(pushTokenPrivateKey(), ""));
    withKeyEnv({ PUSH_TOKEN_PRIVATE_KEY_FILE: keyFile }, () => assert.equal(pushTokenPrivateKey(), fromFile.trim()));
    withKeyEnv({ PUSH_TOKEN_PRIVATE_KEY: inline.replace(/\n/g, "\\n") }, () =>
      assert.equal(pushTokenPrivateKey(), inline.trim())
    );
    // A control.env from before the relay was free keeps working.
    withKeyEnv({ HOST_LICENSE_PRIVATE_KEY_FILE: keyFile }, () => assert.equal(pushTokenPrivateKey(), fromFile.trim()));
    withKeyEnv({ HOST_LICENSE_PRIVATE_KEY: inline }, () => assert.equal(pushTokenPrivateKey(), inline.trim()));
    // The new name wins when both are set; an unreadable file falls through.
    withKeyEnv({ PUSH_TOKEN_PRIVATE_KEY: inline, HOST_LICENSE_PRIVATE_KEY_FILE: keyFile }, () =>
      assert.equal(pushTokenPrivateKey(), inline.trim())
    );
    withKeyEnv({ PUSH_TOKEN_PRIVATE_KEY_FILE: path.join(dir, "missing.pem"), HOST_LICENSE_PRIVATE_KEY_FILE: keyFile }, () =>
      assert.equal(pushTokenPrivateKey(), fromFile.trim())
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
