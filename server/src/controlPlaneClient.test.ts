import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  checkForRenewedLicense,
  configureControlPlane,
  resetControlPlaneClientForTests,
  selfHostPushToken,
} from "./controlPlaneClient.js";
import {
  activateHostLicense,
  ensureTrialStarted,
  issueAnnualLicensePayload,
  readHostLicenseBlob,
  signHostLicense,
} from "./hostLicense.js";
import { sendIosVoipPush } from "./pushGatewayClient.js";

type FetchCall = { url: string; body: Record<string, unknown>; authorization: string };

function keyPair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  return {
    privatePem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

const ENV_KEYS = [
  "PHONEHOME_CONTROL_URL",
  "CONTROL_PLANE_URL",
  "PUSH_GATEWAY_URL",
  "MOTHERSHIP_INSTANCE_ID",
  "MOTHERSHIP_INSTANCE_SECRET",
  "HOST_LICENSE_PUBLIC_KEY",
  "HOST_LICENSE_ENFORCE",
  "NODE_ENV",
] as const;

async function withEnv(
  env: Partial<Record<(typeof ENV_KEYS)[number], string>>,
  respond: (call: FetchCall) => { status: number; json: unknown },
  fn: (calls: FetchCall[], dir: string) => Promise<void>
): Promise<void> {
  const previous = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const originalFetch = globalThis.fetch;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ph-control-client-"));
  const calls: FetchCall[] = [];
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, { NODE_ENV: "test", HOST_LICENSE_ENFORCE: "1" }, env);
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const call: FetchCall = {
      url: String(input),
      body: JSON.parse(String(init?.body || "{}")) as Record<string, unknown>,
      authorization: String((init?.headers as Record<string, string>)?.authorization || ""),
    };
    calls.push(call);
    const { status, json } = respond(call);
    return new Response(JSON.stringify(json), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  resetControlPlaneClientForTests();
  configureControlPlane(dir);
  try {
    await fn(calls, dir);
  } finally {
    globalThis.fetch = originalFetch;
    resetControlPlaneClientForTests();
    for (const k of ENV_KEYS) {
      if (previous[k] === undefined) delete process.env[k];
      else process.env[k] = previous[k];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("self-hosted push asks control for a relay token and sends it to the gateway", async () => {
  const future = new Date(Date.now() + 7 * 86400 * 1000).toISOString();
  await withEnv(
    { PHONEHOME_CONTROL_URL: "http://control.test", PUSH_GATEWAY_URL: "http://push.test" },
    (call) =>
      call.url.endsWith("/v1/push/token")
        ? { status: 200, json: { token: "push-token-abc", expires_at: future, kind: "trial" } }
        : { status: 200, json: { ok: true, status: 200, production: true } },
    async (calls, dir) => {
      const instanceId = ensureTrialStarted(dir).instanceId;
      const result = await sendIosVoipPush("a".repeat(64), { callId: "call_1", v: 1, kid: "k", enc: "x" });
      assert.equal(result.ok, true);
      assert.equal(calls[0]!.url, "http://control.test/v1/push/token");
      assert.equal(calls[0]!.body.instanceId, instanceId);
      assert.equal(calls[0]!.body.license, null);
      assert.equal(calls[1]!.url, "http://push.test/v1/push/ios/voip");
      assert.equal(calls[1]!.authorization, "Bearer push-token-abc");
      // Token is cached: a second push does not hit control again.
      await sendIosVoipPush("a".repeat(64), { callId: "call_2" });
      assert.equal(calls.filter((c) => c.url.endsWith("/v1/push/token")).length, 1);
    }
  );
});

test("not entitled: push is skipped and control is not re-asked during backoff", async () => {
  await withEnv(
    { PHONEHOME_CONTROL_URL: "http://control.test", PUSH_GATEWAY_URL: "http://push.test" },
    () => ({ status: 402, json: { error: "push_not_entitled" } }),
    async (calls) => {
      const first = await sendIosVoipPush("a".repeat(64), { callId: "call_1" });
      assert.equal(first.ok, false);
      assert.equal(first.status, 402);
      assert.equal(await selfHostPushToken(), null);
      assert.equal(calls.length, 1, "402 backs off; gateway never contacted");
    }
  );
});

test("renewal check installs a newer license from control, only when due", async () => {
  const keys = keyPair();
  let renewedBlob = "";
  await withEnv(
    { PHONEHOME_CONTROL_URL: "http://control.test", HOST_LICENSE_PUBLIC_KEY: keys.publicPem },
    (call) => ({ status: 200, json: { license: call.url.endsWith("/latest") ? renewedBlob : null } }),
    async (calls, dir) => {
      const instanceId = ensureTrialStarted(dir).instanceId;
      const first = issueAnnualLicensePayload({ instanceId });
      const firstBlob = signHostLicense(first, keys.privatePem);
      assert.equal(activateHostLicense(dir, firstBlob).ok, true);
      renewedBlob = signHostLicense(
        issueAnnualLicensePayload({ instanceId, extendFromExpMs: first.exp * 1000 }),
        keys.privatePem
      );

      // A year left: not due, no request.
      const skipped = await checkForRenewedLicense();
      assert.equal(skipped.checked, false);
      assert.equal(calls.length, 0);

      // Operator "check now" forces it.
      const forced = await checkForRenewedLicense({ force: true });
      assert.equal(forced.checked, true);
      assert.equal(forced.changed, true);
      assert.equal(calls[0]!.url, "http://control.test/v1/host-license/latest");
      assert.equal(calls[0]!.body.license, firstBlob);
      assert.equal(readHostLicenseBlob(dir), renewedBlob);
    }
  );
});

test("a still-valid relay token rings immediately while refresh runs in the background", async () => {
  const soon = () => new Date(Date.now() + 30 * 60 * 1000).toISOString(); // inside the refresh margin
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let tokenCalls = 0;
  await withEnv(
    { PHONEHOME_CONTROL_URL: "http://control.test", PUSH_GATEWAY_URL: "http://push.test" },
    () => ({ status: 200, json: { token: `tok-${++tokenCalls}`, expires_at: soon(), kind: "trial" } }),
    async () => {
      const first = await selfHostPushToken();
      assert.equal(first, "tok-1");
      // Second call: cached token is inside the margin, so a refresh starts but must not block.
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
        await gate;
        return originalFetch(...args);
      }) as typeof fetch;
      const started = Date.now();
      const second = await selfHostPushToken();
      assert.equal(second, "tok-1", "usable token returned without waiting for control");
      assert.ok(Date.now() - started < 200);
      release();
      globalThis.fetch = originalFetch;
    }
  );
});

test("a stored license that no longer verifies is not sent to control", async () => {
  const keys = keyPair();
  await withEnv(
    { PHONEHOME_CONTROL_URL: "http://control.test", PUSH_GATEWAY_URL: "http://push.test", HOST_LICENSE_PUBLIC_KEY: keys.publicPem },
    () => ({ status: 200, json: { token: "tok", expires_at: new Date(Date.now() + 86400e3).toISOString(), kind: "trial" } }),
    async (calls, dir) => {
      const instanceId = ensureTrialStarted(dir).instanceId;
      // Simulate a pre-upgrade wildcard license left on disk.
      const file = path.join(dir, "host-license.json");
      const ent = JSON.parse(fs.readFileSync(file, "utf8"));
      ent.licenseBlob = signHostLicense(issueAnnualLicensePayload({ instanceId: "*" }), keys.privatePem);
      fs.writeFileSync(file, JSON.stringify(ent));
      assert.equal(await selfHostPushToken(), "tok");
      assert.equal(calls[0]!.body.instanceId, instanceId);
      assert.equal(calls[0]!.body.license, null);
    }
  );
});
