import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

const { onRequest } = await import(new URL("./v1/host-license/[[path]].js", import.meta.url));

const ORIGIN = "https://control.test:8443";
const realFetch = globalThis.fetch;
let calls = [];

function mockUpstream(status, body) {
  calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
}

function ctx(method, path, { body, env = { CONTROL_ORIGIN: ORIGIN } } = {}) {
  return {
    request: new Request(`https://phonehome.test/v1/host-license/${path.join("/")}`, { method, body }),
    env,
    params: { path },
  };
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

test("forwards checkout POST with its JSON body", async () => {
  mockUpstream(200, { url: "https://checkout.stripe.com/c/pay/cs_live_x" });
  const payload = JSON.stringify({ email: "a@b.co", instanceId: "phinst_0123456789abcdef" });
  const res = await onRequest(ctx("POST", ["checkout"], { body: payload }));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).url, "https://checkout.stripe.com/c/pay/cs_live_x");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${ORIGIN}/v1/host-license/checkout`);
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.body, payload);
  assert.equal(res.headers.get("cache-control"), "no-store");
});

test("forwards license lookup GET and passes upstream errors through", async () => {
  mockUpstream(404, { error: "License not ready yet" });
  const res = await onRequest(ctx("GET", ["session", "cs_live_a1B2c3D4e5"]));
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, "License not ready yet");
  assert.equal(calls[0].url, `${ORIGIN}/v1/host-license/session/cs_live_a1B2c3D4e5`);
  assert.equal(res.headers.get("cache-control"), "no-store");
});

test("refuses every other route and never calls upstream", async () => {
  mockUpstream(200, {});
  for (const path of [["referral"], ["session"], ["session", "../../admin"], ["checkout", "x"], []]) {
    const res = await onRequest(ctx("GET", path));
    assert.equal(res.status, 404, `path ${path.join("/")}`);
  }
  assert.equal(calls.length, 0);
});

test("rejects the wrong method for a known route", async () => {
  mockUpstream(200, {});
  assert.equal((await onRequest(ctx("GET", ["checkout"]))).status, 405);
  assert.equal((await onRequest(ctx("POST", ["session", "cs_live_a1B2c3D4e5"], { body: "{}" }))).status, 405);
  assert.equal(calls.length, 0);
});

test("returns 503 without a usable CONTROL_ORIGIN", async () => {
  mockUpstream(200, {});
  const envs = [{}, { CONTROL_ORIGIN: "" }, { CONTROL_ORIGIN: "http://plain.test:8443" }, { CONTROL_ORIGIN: "https://x.test/path" }];
  for (const env of envs) {
    const res = await onRequest(ctx("POST", ["checkout"], { body: "{}", env }));
    assert.equal(res.status, 503, JSON.stringify(env));
  }
  assert.equal(calls.length, 0);
});

test("rejects oversized bodies", async () => {
  mockUpstream(200, {});
  const res = await onRequest(ctx("POST", ["checkout"], { body: "x".repeat(9000) }));
  assert.equal(res.status, 413);
  assert.equal(calls.length, 0);
});

test("returns 502 when the control plane is unreachable", async () => {
  globalThis.fetch = async () => {
    throw new TypeError("fetch failed");
  };
  const res = await onRequest(ctx("POST", ["checkout"], { body: "{}" }));
  assert.equal(res.status, 502);
  assert.match((await res.json()).error, /unreachable/);
});
