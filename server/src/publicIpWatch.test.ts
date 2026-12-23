import assert from "node:assert/strict";
import test from "node:test";
import { createPublicIpWatch } from "./publicIpWatch.js";

function setup() {
  const s = { ip: "203.0.113.7" as string | null, up: false, ok: true, syncs: [] as string[] };
  const watch = createPublicIpWatch({
    current: async () => s.ip,
    callsUp: () => s.up,
    resync: async (reason) => {
      s.syncs.push(reason);
      return s.ok;
    },
  });
  return { s, watch };
}

test("syncs once at boot, then stays quiet while the address is the same", async () => {
  const { s, watch } = setup();
  assert.equal(await watch.check(), "synced");
  assert.equal(await watch.check(), "same");
  assert.equal(await watch.check(), "same");
  assert.deepEqual(s.syncs, ["boot reconcile"]);
});

test("a changed address is synced after it is seen twice", async () => {
  const { s, watch } = setup();
  await watch.check();
  s.ip = "203.0.113.99";
  assert.equal(await watch.check(), "confirming");
  assert.equal(await watch.check(), "synced");
  assert.equal(await watch.check(), "same");
  assert.deepEqual(s.syncs, ["boot reconcile", "public IP changed"]);
});

test("one odd DNS answer, or none, changes nothing", async () => {
  const { s, watch } = setup();
  await watch.check();
  s.ip = "198.51.100.1";
  assert.equal(await watch.check(), "confirming");
  s.ip = null;
  assert.equal(await watch.check(), "unknown");
  s.ip = "203.0.113.7";
  assert.equal(await watch.check(), "same");
  s.ip = "198.51.100.1";
  assert.equal(await watch.check(), "confirming");
  assert.deepEqual(s.syncs, ["boot reconcile"]);
});

test("waits for calls to end, because the sync reloads FreePBX", async () => {
  const { s, watch } = setup();
  await watch.check();
  s.ip = "203.0.113.99";
  await watch.check();
  s.up = true;
  assert.equal(await watch.check(), "busy");
  assert.equal(s.syncs.length, 1);
  s.up = false;
  assert.equal(await watch.check(), "synced");
});

test("the boot sync runs without a public address, so home-only lines still sync", async () => {
  const { s, watch } = setup();
  s.ip = null;
  assert.equal(await watch.check(), "synced");
  assert.equal(await watch.check(), "unknown");
  assert.deepEqual(s.syncs, ["boot reconcile"]);
});

test("the first attempt runs at once even if the call log shows an open call; retries wait", async () => {
  const { s, watch } = setup();
  s.up = true;
  s.ok = false;
  assert.equal(await watch.check(), "failed");
  assert.equal(await watch.check(), "busy");
  s.up = false;
  s.ok = true;
  assert.equal(await watch.check(), "synced");
});

test("a failed boot sync is retried until it works", async () => {
  const { s, watch } = setup();
  s.ok = false;
  assert.equal(await watch.check(), "failed");
  assert.equal(await watch.check(), "failed");
  s.ok = true;
  assert.equal(await watch.check(), "synced");
  assert.equal(await watch.check(), "same");
  assert.equal(s.syncs.length, 3);
});

test("a slow check is not run twice at once", async () => {
  let release!: (ip: string) => void;
  let syncs = 0;
  const watch = createPublicIpWatch({
    current: () => new Promise((r) => (release = r)),
    callsUp: () => false,
    resync: async () => (syncs += 1) > 0,
  });
  const first = watch.check();
  assert.equal(await watch.check(), "busy");
  release("203.0.113.7");
  assert.equal(await first, "synced");
  assert.equal(syncs, 1);
});
