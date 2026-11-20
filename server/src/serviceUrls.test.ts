import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { resetServiceUrlsCacheForTests, serviceUrls } from "./serviceUrls.js";
import { pushDeliveryMode } from "./pushGatewayClient.js";

const BAKED = new URL("./service-urls.json", import.meta.url);
const KEYS = ["PHONEHOME_CONTROL_URL", "CONTROL_PLANE_URL", "PUSH_GATEWAY_URL", "NODE_ENV"] as const;

function withBakedFile(fn: () => void): void {
  const previous = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  process.env.NODE_ENV = "test";
  fs.writeFileSync(BAKED, JSON.stringify({ controlUrl: "https://control.baked", pushGatewayUrl: "https://push.baked" }));
  resetServiceUrlsCacheForTests();
  try {
    fn();
  } finally {
    fs.rmSync(BAKED, { force: true });
    resetServiceUrlsCacheForTests();
    for (const k of KEYS) {
      if (previous[k] === undefined) delete process.env[k];
      else process.env[k] = previous[k];
    }
  }
}

test("baked hosts apply when env is absent", () => {
  withBakedFile(() => {
    assert.deepEqual(serviceUrls(), { controlUrl: "https://control.baked", pushGatewayUrl: "https://push.baked" });
  });
});

test("empty or 'off' env turns a baked service off; a URL overrides it", () => {
  withBakedFile(() => {
    process.env.PUSH_GATEWAY_URL = "";
    process.env.PHONEHOME_CONTROL_URL = "off";
    assert.deepEqual(serviceUrls(), { controlUrl: null, pushGatewayUrl: null });
    process.env.PUSH_GATEWAY_URL = "https://push.custom";
    assert.equal(serviceUrls().pushGatewayUrl, "https://push.custom");
  });
});

test("an invalid env value fails closed instead of falling back to the baked host", () => {
  withBakedFile(() => {
    process.env.NODE_ENV = "production";
    process.env.PUSH_GATEWAY_URL = "http://plain-http.example";
    assert.equal(serviceUrls().pushGatewayUrl, null);
  });
});

test("a hub with its own APNs key pushes directly instead of through the relay", () => {
  const keys = ["APNS_KEY_ID", "APNS_TEAM_ID", "APNS_KEY_P8_BASE64", "APNS_KEY_P8", "MOTHERSHIP_INSTANCE_ID", "MOTHERSHIP_INSTANCE_SECRET"];
  const previous = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  try {
    withBakedFile(() => {
      assert.equal(pushDeliveryMode(), "selfhost-relay");
      process.env.APNS_KEY_ID = "KEYID12345";
      process.env.APNS_TEAM_ID = "TEAMID1234";
      process.env.APNS_KEY_P8_BASE64 = Buffer.from("-----BEGIN PRIVATE KEY-----\nplaceholder\n-----END PRIVATE KEY-----").toString("base64");
      assert.equal(pushDeliveryMode(), "direct-apns");
    });
  } finally {
    for (const k of keys) {
      if (previous[k] === undefined) delete process.env[k];
      else process.env[k] = previous[k];
    }
  }
});
