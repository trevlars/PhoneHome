import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isEndForOtherCall, isStaleNativeRing } from "./endedCalls.js";

// A stale ring can stay up next to the live call (its hangup never reached the sleeping
// WebView). On Dec 28 at 14:00:35 a stale ring's end on Krista's phone was reported with the
// live call's id: it hung up and tore down the call she had just answered. Every end must
// name its own call, and nothing may end the live call for another call's end.

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel) => fs.readFileSync(path.join(here, rel), "utf8");
const appSource = read("app.js");
const swift = read(
  "../../mobile/plugins/phonehome-callkit/ios/Sources/PhoneHomeCallKitPlugin/PhoneHomeCallKit.swift"
);
const kotlinDir = "../../mobile/plugins/phonehome-callkit/android/src/main/java/app/phonehome/callkit/";
const kotlinCalls = read(`${kotlinDir}PhoneHomeCalls.kt`);
const kotlinPlugin = read(`${kotlinDir}PhoneHomeCallKitPlugin.kt`);

function slice(source, start, end) {
  const a = source.indexOf(start);
  assert.notEqual(a, -1, `missing ${start}`);
  const b = end ? source.indexOf(end, a + start.length) : -1;
  assert.ok(!end || b !== -1, `missing ${end} after ${start}`);
  return source.slice(a, b === -1 ? undefined : b);
}

/** Body of one Swift func, up to the next func/MARK at the same indent. */
function swiftFunc(signature) {
  const start = swift.indexOf(signature);
  assert.notEqual(start, -1, `missing ${signature}`);
  const rest = swift.slice(start + signature.length);
  const next = rest.search(/\n    (?:(?:public |private |@objc |@discardableResult\n    )*func |\/\/ MARK: )/);
  return swift.slice(start, next === -1 ? undefined : start + signature.length + next);
}

function before(source, first, second, why) {
  const a = source.indexOf(first);
  const b = source.indexOf(second);
  assert.ok(a >= 0, `missing ${first}`);
  assert.ok(b >= 0, `missing ${second}`);
  assert.ok(a < b, why || `${first} must come before ${second}`);
}

test("an end names another call only when both ids are known and differ", () => {
  assert.equal(isEndForOtherCall("call_2r40nuB3xU", "call_ioIFHpOVYw"), true);
  assert.equal(isEndForOtherCall("call_ioIFHpOVYw", "call_ioIFHpOVYw"), false);
  assert.equal(isEndForOtherCall(" call_ioIFHpOVYw ", "call_ioIFHpOVYw"), false);
  // Unknown on either side: the current call's end, as before (outbound before the hub names it).
  assert.equal(isEndForOtherCall("", "call_ioIFHpOVYw"), false);
  assert.equal(isEndForOtherCall("call_2r40nuB3xU", ""), false);
  assert.equal(isEndForOtherCall(undefined, undefined), false);
});

test("builds that end a call by its own id may end a stale ring next to the live call", () => {
  const perCall = {
    endsByCallId: true,
    callId: "live",
    ringing: true,
    liveCalls: [
      { callId: "live", answered: true, outgoing: false },
      { callId: "stale", answered: false, outgoing: false },
    ],
  };
  assert.equal(isStaleNativeRing("stale", perCall, { currentCallId: "live" }), true);
  assert.equal(isStaleNativeRing("live", perCall, { currentCallId: "live" }), false, "answered");
  assert.equal(isStaleNativeRing("gone", perCall, { currentCallId: "live" }), false, "not up");
  assert.equal(
    isStaleNativeRing("stale", { ...perCall, liveCalls: [{ callId: "stale", answered: false, outgoing: true }] }),
    false,
    "outgoing"
  );
  assert.equal(isStaleNativeRing("stale", perCall, { inGroup: true }), false);
  // Builds through 1.0.2 end every call from endCall(): never while another call is up.
  const singleSlot = { callId: "stale", ringing: true, systemHasCall: true, answered: false };
  assert.equal(isStaleNativeRing("stale", singleSlot, { currentCallId: "live" }), false);
  assert.equal(isStaleNativeRing("stale", singleSlot), true);
});

test("web: a hub hangup for another call never ends the call that is up", () => {
  const hubHangup = slice(appSource, 'else if (msg.type === "call.hangup") {', '} else if (msg.type === "call.hold") {');
  const guard = hubHangup.indexOf("if (isEndForOtherCall(msg.callId, currentCallId())) {");
  assert.ok(guard >= 0, "hub hangup must compare call ids");
  for (const later of ["releaseNativeCallAudio(", "resetCallKitGate()", "endCallUi(", "stopRing()"]) {
    assert.ok(hubHangup.indexOf(later) > guard, `${later} must come after the call-id check`);
  }
  const otherBranch = hubHangup.slice(guard, hubHangup.indexOf("if (!state.call)"));
  assert.match(otherBranch, /endStaleNativeRing\(String\(msg\.callId\), "hub-hangup"\);\s*return;/);
  // With no call up, end exactly that call natively, not whatever is current.
  assert.match(hubHangup, /if \(!state\.call\) \{\s*releaseNativeCallAudio\(msg\.callId\);/);
  const rejected = slice(appSource, '} else if (msg.type === "call.rejected") {', '} else if (msg.type === "call.ringing") {');
  before(rejected, "isEndForOtherCall(msg.callId, state.call.callId)", "endCallUi(", "a rejection for another call must not end this one");
});

test("web: a native End/Decline for another call sends that call's own hangup and nothing else", () => {
  const kick = slice(appSource, "window.__phoneHomeCallKitHangup = (payload = {}) => {", "window.__phoneHomeCallKitStrayHangup");
  const guard = kick.indexOf("if (isEndForOtherCall(payload?.callId, currentCallId())) {");
  assert.ok(guard >= 0, "the native hangup kick must compare call ids");
  for (const later of ["sendCallKitHangup(", "endCallUi(", "resetCallKitGate()"]) {
    assert.ok(kick.indexOf(later) > guard, `${later} must come after the call-id check`);
  }
  assert.match(kick.slice(guard), /^if \(isEndForOtherCall\(payload\?\.callId, currentCallId\(\)\)\) \{\s*endOtherCall\(payload, "native-kick"\);\s*return;/);

  const stray = slice(appSource, "window.__phoneHomeCallKitStrayHangup = (payload = {}) => {", "window.__phoneHomeCallKitHeld");
  assert.match(stray, /endOtherCall\(payload, "native-stray"\)/);

  const ended = slice(appSource, 'await kit.addListener("callEnded", (ev) => {', 'await kit.addListener("strayCallEnded"');
  before(ended, "if (isEndForOtherCall(ev?.callId, currentCallId())) {", "onNativeCallEnded(ev)");
  assert.match(ended, /endOtherCall\(ev, "callEnded"\)/);
  const strayEnded = slice(appSource, 'await kit.addListener("strayCallEnded", (ev) => {', "function onNativeCallEnded(ev)");
  assert.match(strayEnded, /endOtherCall\(ev, "strayCallEnded"\)/);

  // The other call's hangup is built from its own ids only and leaves the live call alone:
  // no UI teardown, no CallKit gate, no takeover of the live call's pending End.
  const other = slice(appSource, "function endOtherCall(", "\n}\n");
  assert.match(other, /endedCalls\.remember\(callId\)/);
  assert.match(other, /callId,\s*\};/);
  assert.doesNotMatch(
    other,
    /endCallUi\(|resetCallKitGate\(|callKitGate\.|pendingCallKitEndSignal =|state\.call\?\.(?:from|to)LineId|normalizeCallKitHangup\(|releaseNativeCallAudio\(/
  );
  assert.match(slice(appSource, "function releaseNativeCallAudio(endCallId) {", "\n}\n"), /endCallId \|\| state\.call\?\.callId/);
});
