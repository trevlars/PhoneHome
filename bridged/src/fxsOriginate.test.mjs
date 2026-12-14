import assert from "node:assert/strict";
import test from "node:test";
import { originateFxsPeerWaitPickup } from "./fxsOriginate.mjs";

/** The bridge's pending map, and an Asterisk whose events can beat its HTTP answer. */
function setup({ beforeResponse, fail }) {
  const pending = new Map();
  const bound = [];
  const session = { destChannel: null, bindChannel: (ch) => bound.push(ch.id) };
  const requests = [];
  const deps = {
    session,
    sipExtension: "2001",
    callerId: '"Dad" <1>',
    ariApp: "phonehome",
    sipEndpoint: (ext) => `PJSIP/${ext}`,
    ringTimeoutMs: 40_000,
    waitForSipLeg: (id) =>
      new Promise((resolve, reject) => pending.set(id, { resolve, reject })),
    client: {
      channels: {
        async originate(req) {
          requests.push(req);
          beforeResponse?.(pending, req.channelId);
          await new Promise((r) => setTimeout(r, 5));
          if (fail) throw new Error("Allocation failed");
          return { id: req.channelId };
        },
      },
    },
  };
  return { deps, pending, session, bound, requests };
}

test("a pickup reported before originate() returns still connects the call", async () => {
  const s = setup({
    beforeResponse: (pending, id) => pending.get(id)?.resolve({ id, name: "PJSIP/2001-00000001" }),
  });
  const peer = await originateFxsPeerWaitPickup(s.deps);
  assert.equal(peer.name, "PJSIP/2001-00000001");
  assert.equal(s.session.destChannel.id, peer.id);
  assert.deepEqual(s.bound, [peer.id]);
});

test("a busy phone reported before originate() returns fails at once, not after the ring timeout", async () => {
  const s = setup({
    beforeResponse: (pending, id) => pending.get(id)?.reject(new Error("ATA channel destroyed")),
  });
  await assert.rejects(originateFxsPeerWaitPickup(s.deps), /ATA channel destroyed/);
});

test("a normal pickup seconds later works, and every attempt gets its own channel id", async () => {
  const s = setup({});
  for (let i = 0; i < 2; i++) {
    const call = originateFxsPeerWaitPickup(s.deps);
    await new Promise((r) => setTimeout(r, 15));
    const id = s.requests.at(-1).channelId;
    s.pending.get(id).resolve({ id });
    assert.equal((await call).id, id);
  }
  assert.notEqual(s.requests[0].channelId, s.requests[1].channelId);
});

test("a failed originate reports its own error", async () => {
  const s = setup({ fail: true });
  await assert.rejects(originateFxsPeerWaitPickup(s.deps), /Allocation failed/);
});
