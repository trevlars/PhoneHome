import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { originateFxsPeerWaitPickup, ringWithRetry } from "./fxsOriginate.mjs";

/** The bridge's pending map, and an Asterisk whose events can beat its HTTP answer. */
function setup({ beforeResponse, fail }) {
  const pending = new Map();
  const bound = [];
  const hungUp = [];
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
          return { id: req.channelId, hangup: async () => void hungUp.push(req.channelId) };
        },
      },
    },
  };
  return { deps, pending, session, bound, requests, hungUp };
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

test("a normal pickup seconds later works, and every attempt gets its own 32-character channel id", async () => {
  const s = setup({});
  for (let i = 0; i < 2; i++) {
    const call = originateFxsPeerWaitPickup(s.deps);
    await new Promise((r) => setTimeout(r, 15));
    const id = s.requests.at(-1).channelId;
    s.pending.get(id).resolve({ id });
    assert.equal((await call).id, id);
  }
  assert.notEqual(s.requests[0].channelId, s.requests[1].channelId);
  for (const { channelId } of s.requests) {
    assert.match(channelId, /^[0-9a-f]{32}$/, "FreePBX's call records hold 32 characters");
  }
});

test("a caller who hangs up while the call is being created does not leave the phone ringing", async () => {
  const s = setup({ beforeResponse: () => (s.session.closed = true) });
  await assert.rejects(originateFxsPeerWaitPickup(s.deps), /caller hung up before the phone rang/);
  assert.deepEqual(s.hungUp, [s.requests[0].channelId]);
  assert.deepEqual(s.bound, [], "a closed session takes no new channel");
});

test("a failed originate reports its own error", async () => {
  const s = setup({ fail: true });
  await assert.rejects(originateFxsPeerWaitPickup(s.deps), /Allocation failed/);
});

/** ringWithRetry on a fake clock. `script` says how each attempt goes: [ms until, error or null]. */
function redial(t, script, session = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const rangAt = [];
  const ring = () => {
    rangAt.push(Date.now());
    const [ms, err] = script[rangAt.length - 1];
    return new Promise((resolve, reject) =>
      setTimeout(() => (err ? reject(new Error(err)) : resolve({ id: `ch-${rangAt.length}` })), ms)
    );
  };
  let outcome = null;
  ringWithRetry(session, ring).then(
    (ch) => (outcome = ch.id),
    (e) => (outcome = e.message)
  );
  const run = async (ms) => {
    for (let i = 0; i < ms; i += 10) {
      t.mock.timers.tick(10);
      for (let j = 0; j < 8; j++) await Promise.resolve();
    }
    return outcome;
  };
  return { session, rangAt, run };
}

const REFUSED = "ATA hung up before answer";

test("an adapter still busy from the last call is rung again until it takes the call", async (t) => {
  const { session, rangAt, run } = redial(t, [[20, REFUSED], [20, REFUSED], [5000, null]]);
  assert.equal(await run(3100), null);
  assert.equal(session.ringRetry, true, "a refused ring must not close the call");
  assert.equal(rangAt.length, 3);
  assert.ok(rangAt[1] >= 1000 && rangAt[2] >= 3000, `rang at ${rangAt}`);
  assert.equal(await run(6000), "ch-3");
  assert.equal(session.ringRetry, false, "from pickup on, a hangup ends the call");
});

test("a phone that rang and stopped is not rung again", async (t) => {
  const { session, rangAt, run } = redial(t, [[14000, REFUSED]]);
  assert.equal(await run(20000), REFUSED);
  assert.equal(rangAt.length, 1);
  assert.equal(session.ringRetry, false);
});

test("a caller who hangs up between tries stops them", async (t) => {
  const { session, rangAt, run } = redial(t, [[20, REFUSED]]);
  await run(500);
  session.ringRetry = false; // endAtaCallFromSoftphoneHangup
  assert.equal(await run(5000), REFUSED);
  assert.equal(rangAt.length, 1);
});

test("a call that ended before the first ring never rings", async (t) => {
  const { rangAt, run } = redial(t, [], { closed: true });
  assert.match(await run(50), /caller hung up before the phone rang/);
  assert.equal(rangAt.length, 0);
});

test("a phone left off the hook is reported after three tries", async (t) => {
  const { rangAt, run } = redial(t, [[20, REFUSED], [20, REFUSED], [20, REFUSED]]);
  assert.equal(await run(4000), REFUSED);
  assert.equal(rangAt.length, 3);
});

test("index.mjs leaves a refused ring to ringWithRetry, and a caller's hangup ends the retries", () => {
  const source = fs.readFileSync(new URL("./index.mjs", import.meta.url), "utf8");
  const body = (name) => source.slice(source.indexOf(`async function ${name}(`)).split("\n}\n")[0];
  const close = body("closeSessionsForChannel");
  const guard = close.indexOf("if (direct?.ringRetry && direct.extChannel?.id !== channelId) return;");
  assert.ok(guard > 0 && close.indexOf("session.close(client)") > guard);
  const hangup = body("endAtaCallFromSoftphoneHangup");
  const clear = hangup.indexOf("session.ringRetry = false;");
  assert.ok(clear > 0 && hangup.indexOf("await") > clear, "before anything that waits");
});
