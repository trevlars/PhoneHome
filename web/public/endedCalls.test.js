import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { createEndedCalls, ENDED_CALLS_KEPT, isStaleNativeRing } from "./endedCalls.js";

const appSource = fs.readFileSync(new URL("./app.js", import.meta.url), "utf8");

/** Source of one top-level function in app.js, up to the next top-level declaration. */
function fnSource(signature) {
  const start = appSource.indexOf(signature);
  assert.notEqual(start, -1, `missing ${signature}`);
  const next = appSource.slice(start + signature.length).search(/\n(?:async function |function |let |const )/);
  return appSource.slice(start, next === -1 ? undefined : start + signature.length + next);
}

/** Source of one kit.addListener("<event>") handler in bootIosCallKit. */
function listenerSource(event) {
  const start = appSource.indexOf(`kit.addListener("${event}"`);
  assert.notEqual(start, -1, `missing ${event} listener`);
  const finish = appSource.indexOf("\n    await kit.addListener(", start + 1);
  return appSource.slice(start, finish === -1 ? undefined : finish);
}

test("remembers ended calls and ignores blank ids", () => {
  const ended = createEndedCalls();
  assert.equal(ended.has("call_vxypDaWiEF"), false);
  assert.equal(ended.remember("call_vxypDaWiEF"), true);
  assert.equal(ended.has("call_vxypDaWiEF"), true);
  assert.equal(ended.has(" call_vxypDaWiEF "), true);
  assert.equal(ended.remember(""), false);
  assert.equal(ended.remember(undefined), false);
  assert.equal(ended.has(""), false);
  assert.equal(ended.size, 1);
});

test("keeps the most recent ended calls only", () => {
  const ended = createEndedCalls(3);
  for (const id of ["a", "b", "c"]) ended.remember(id);
  ended.remember("a"); // ending it again makes it the newest
  ended.remember("d");
  assert.equal(ended.has("b"), false);
  assert.deepEqual(["a", "c", "d"].map((id) => ended.has(id)), [true, true, true]);
  assert.equal(ended.size, 3);
  assert.ok(ENDED_CALLS_KEPT >= 32);
});

test("only a lone unanswered incoming ring for that exact call is stale", () => {
  const ringing = { callId: "X", ringing: true, systemHasCall: true, answered: false, isOutgoing: false };
  assert.equal(isStaleNativeRing("X", ringing), true);
  assert.equal(isStaleNativeRing("X", { ...ringing, callId: "Y" }), false);
  assert.equal(isStaleNativeRing("X", { ...ringing, answered: true }), false);
  assert.equal(isStaleNativeRing("X", { ...ringing, isOutgoing: true }), false);
  assert.equal(isStaleNativeRing("X", { ...ringing, ringing: false, systemHasCall: false }), false);
  assert.equal(isStaleNativeRing("X", null), false);
  assert.equal(isStaleNativeRing("", ringing), false);
  // endCall() would end every live system call: never while another call is up.
  assert.equal(isStaleNativeRing("X", ringing, { currentCallId: "Y" }), false);
  assert.equal(isStaleNativeRing("X", ringing, { inGroup: true }), false);
  assert.equal(isStaleNativeRing("X", ringing, { currentCallId: "X" }), true);
});

test("an offer for a call that already ended here is dropped before CallKit hears of it", () => {
  const onOffer = fnSource("async function onIncomingOffer(msg)");
  const guard = onOffer.indexOf("endedCalls.has(");
  assert.ok(guard >= 0, "onIncomingOffer must check endedCalls");
  // Before the new-call path: state.call, the CallKit report, and the in-app ringer.
  for (const later of ["status: \"incoming\"", "reportIncoming(", "startRing()"]) {
    const at = onOffer.indexOf(later);
    assert.ok(at > guard, `${later} must come after the ended-call check`);
  }
  assert.match(onOffer.slice(guard, onOffer.indexOf("reportIncoming(")), /return;/);
});

test("a VoIP push for a call that already ended here does not start ringing again", () => {
  const push = listenerSource("incomingPush");
  const guard = push.indexOf("endedCalls.has(");
  assert.ok(guard >= 0, "incomingPush must check endedCalls");
  for (const later of [
    "callKitGate.systemRinging = true",
    "applyNativeIncomingHint(ev)",
    "ensureIncomingOfferForCallKit()",
  ]) {
    const at = push.indexOf(later);
    assert.ok(at > guard, `${later} must come after the ended-call check`);
  }
  assert.match(push.slice(guard, push.indexOf("callKitGate.systemRinging = true")), /endStaleNativeRing\(/);
});

test("every way a call ends here is remembered", () => {
  assert.match(appSource, /import \{ createEndedCalls, isEndForOtherCall, isStaleNativeRing \} from "\.\/endedCalls\.js";/);
  assert.match(appSource, /const endedCalls = createEndedCalls\(\);/);
  // Decline / End on the system UI, the in-app End, and the native kick all send through here.
  assert.match(fnSource("function sendCallKitHangup("), /endedCalls\.remember\(payload\.callId\)/);
  // Any torn-down call UI, incoming or outgoing.
  const endUi = fnSource("function endCallUi(");
  assert.ok(
    endUi.indexOf("endedCalls.remember(") >= 0 &&
      endUi.indexOf("endedCalls.remember(") < endUi.indexOf("state.call = null"),
    "endCallUi must remember the call before clearing it"
  );
  assert.match(fnSource("function onAnsweredElsewhere("), /endedCalls\.remember\(callId\)/);
  assert.match(listenerSource("nativeRemoteEnded"), /endedCalls\.remember\(endedCallId\)/);
  // The hub ended it (caller hung up, ring timeout), even if no offer was seen yet.
  const hubHangup = appSource.slice(
    appSource.indexOf('else if (msg.type === "call.hangup") {'),
    appSource.indexOf('} else if (msg.type === "call.hold") {')
  );
  assert.ok(
    hubHangup.indexOf("endedCalls.remember(msg.callId)") >= 0 &&
      hubHangup.indexOf("endedCalls.remember(msg.callId)") < hubHangup.indexOf("if (!state.call)"),
    "a hub hangup must be remembered before the no-call early return"
  );
});

test("a stale native ring is ended only after the native state confirms it", () => {
  const fn = fnSource("async function endStaleNativeRing(");
  assert.match(fn, /await kit\.getCallState\(\)/);
  assert.match(fn, /isStaleNativeRing\(callId, st, \{/);
  assert.ok(
    fn.indexOf("isStaleNativeRing(") < fn.indexOf("kit.endCall("),
    "check the native state before ending anything"
  );
});
