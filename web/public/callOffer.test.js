import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { waitForUsableCandidates } from "./callOffer.js";

const appSource = fs.readFileSync(new URL("./app.js", import.meta.url), "utf8");

class FakePc extends EventTarget {
  iceGatheringState = "gathering";
  found(type) {
    const candidate = type && { type, candidate: `candidate:1 1 udp 1 203.0.113.5 5000 typ ${type}` };
    this.dispatchEvent(Object.assign(new Event("icecandidate"), { candidate: candidate || null }));
  }
  complete() {
    this.iceGatheringState = "complete";
    this.dispatchEvent(new Event("icegatheringstatechange"));
  }
}

/** Start waiting on a fake clock; `at(ms)` says what it had resolved to by then. */
function start(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pc = new FakePc();
  let reason = null;
  waitForUsableCandidates(pc).then((r) => (reason = r));
  let now = 0;
  const at = async (ms) => {
    t.mock.timers.tick(ms - now);
    now = ms;
    await Promise.resolve();
    return reason;
  };
  return { pc, at };
}

test("sends once an outside-reachable candidate is in and they stop coming", async (t) => {
  const { pc, at } = start(t);
  pc.found("host");
  await at(60);
  pc.found("srflx");
  await at(200);
  pc.found("relay"); // restarts the quiet spell
  assert.equal(await at(449), null);
  assert.equal(await at(450), "quiet");
});

test("does not settle for same-network candidates while others may still come", async (t) => {
  const { pc, at } = start(t);
  pc.found("host");
  assert.equal(await at(600), null);
  pc.found("srflx");
  assert.equal(await at(850), "quiet");
});

test("never holds a call longer than a second", async (t) => {
  const { pc, at } = start(t);
  for (let ms = 0; ms < 1000; ms += 100) {
    pc.found("srflx");
    assert.equal(await at(ms + 99), null);
  }
  assert.equal(await at(1000), "cap");
});

test("no STUN or TURN answer still places the call", async (t) => {
  const { pc, at } = start(t);
  pc.found("host");
  assert.equal(await at(1000), "cap");
});

test("stops waiting the moment gathering is finished", async (t) => {
  const { pc, at } = start(t);
  pc.found("host");
  pc.found(null);
  pc.complete();
  assert.equal(await at(1), "complete");
});

test("reads the type from the candidate line when the browser leaves it out", async (t) => {
  const { pc, at } = start(t);
  pc.dispatchEvent(
    Object.assign(new Event("icecandidate"), {
      candidate: { candidate: "candidate:1 1 udp 1 203.0.113.5 5000 typ relay raddr 0.0.0.0 rport 0" },
    })
  );
  assert.equal(await at(250), "quiet");
});

const body = (name) => {
  const start = appSource.indexOf(`async function ${name}(`);
  return appSource.slice(start, appSource.indexOf("\n}\n", start));
};

test("only house phones skip the full wait: app callees need candidates in the offer", () => {
  const fn = body("placeCall");
  const listen = fn.indexOf("lineRingsHousePhone(toLineId) ? waitForUsableCandidates(pc) : null");
  const gather = fn.indexOf("await pc.setLocalDescription(offer)");
  assert.ok(listen > 0 && gather > listen, "listen before candidates start coming");
  assert.match(fn, /await \(usable \|\| waitIceGatheringComplete\(pc, 4000\)\)/);
});

test("ending a call before its offer goes out means their phone never rings", () => {
  for (const [name, guard] of [
    ["placeCall", "if (!state.call || state.pc !== pc)"],
    ["placeCallViaNativeMedia", "if (!state.call) return;"],
  ]) {
    const fn = body(name);
    const at = fn.indexOf(guard);
    const send = fn.indexOf('type: "call.offer"');
    assert.ok(at > 0 && send > at, `${name} checks before sending`);
    assert.doesNotMatch(fn.slice(at, send), /\bawait\b/, `${name} sends without another pause`);
  }
});

test("ending a call the hub has not named yet hangs it up once it is named", () => {
  const start = appSource.indexOf('msg.type === "call.ringing"');
  const ringing = appSource.slice(start, appSource.indexOf("else if", start));
  assert.match(
    ringing,
    /if \(!state\.call \|\|[\s\S]*if \(state\.offerUnnamed\) \{[\s\S]*type: "call\.hangup", callId: msg\.callId[\s\S]*return;/
  );
});

test("candidates wait for the call id: the hub drops those without one", () => {
  const start = appSource.indexOf("pc.onicecandidate = (ev) => {");
  const handler = appSource.slice(start, appSource.indexOf("\n  };", start));
  assert.match(handler, /if \(state\.call\?\.callId\) sendIce\(ev\.candidate, peer\);\s*else state\.heldIce\.push/);
  assert.match(appSource, /function onCallNamed\(\) \{[\s\S]*state\.heldIce\.splice\(0\)\) sendIce\(/);
});
