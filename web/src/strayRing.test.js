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

test("iOS: every CallKit call ends as itself and a stray end never tears down the live call", () => {
  assert.match(swift, /private var callInfoByUuid: \[UUID: CallInfo\] = \[:\]/);
  const snapshot = swiftFunc("private func currentEndSnapshot(");
  assert.match(snapshot, /let info = callInfoByUuid\[uuid\]/);
  assert.match(snapshot, /callId: info\?\.callId \?\? \(isActive \? activeCallId : nil\)/);
  assert.match(snapshot, /answered: \(isActive && callAnswered\) \|\| cxCall\?\.hasConnected == true/);
  assert.match(snapshot, /localHeld: isActive && localHeld/);

  const begin = swiftFunc("private func beginImmediateEnd(");
  before(begin, "if silentUuids.remove(uuid) != nil {", "kickWebViewHangup(");
  before(begin, "if let active = activeUuid, active != uuid {", "kickWebViewHangup(");
  assert.match(begin, /active != uuid \{\s*kickWebViewStrayHangup\(snapshot\)\s*finishStrayTeardown\(snapshot: snapshot, event: "strayCallEnded"\)\s*return snapshot/);

  const strayTeardown = swiftFunc("private func finishStrayTeardown(");
  assert.match(strayTeardown, /callInfoByUuid\.removeValue\(forKey: snapshot\.callUUID\)/);
  assert.doesNotMatch(
    strayTeardown,
    /callAnswered = |audioSessionActive = |endNativeMedia\(\)|deactivateAudioSession\(\)|disableProximity\(\)|stopRouteGuard\(\)|activeUuid = |activeCallId = |reportedCallIds\.removeAll\(\)/
  );
  assert.match(swiftFunc("private func kickWebViewStrayHangup("), /__phoneHomeCallKitStrayHangup/);
  assert.match(swiftFunc("private func finishImmediateTeardown("), /callInfoByUuid\.removeValue\(forKey: snapshot\.callUUID\)/);

  // endCall from the WebView ends only the named call; no id keeps the stranded-call sweep.
  const endCall = swiftFunc("public func endCall(callId: String?)");
  const named = endCall.slice(endCall.indexOf("} else {"), endCall.indexOf("guard !uuids.isEmpty"));
  assert.match(named, /for call in live where callInfoByUuid\[call\.uuid\]\?\.callId == requested \{/);
  assert.doesNotMatch(named, /live\.forEach/);
  assert.match(endCall, /if requested\.isEmpty \|\| requested == activeCallId \|\| live\.isEmpty \{\s*localHeld = false\s*endNativeMedia\(\)/);

  // A repeat report for a stale ring refreshes its own record, not the live call's slot.
  const report = swiftFunc("public func reportIncoming(");
  assert.match(report, /callInfoByUuid\[reported\] = info\s*if activeUuid == nil \|\| activeUuid == reported \{/);
  assert.match(report, /callInfoByUuid\[uuid\] = CallInfo\(/);

  // Answering the other ring of a pair keeps the live call: it moves to the answered UUID
  // and the ring left behind ends silently.
  const answer = slice(swift, "perform action: CXAnswerCallAction) {", "perform action: CXEndCallAction) {");
  assert.match(answer, /if let previous = activeUuid, previous != action\.callUUID, !callAnswered \{/);
  before(answer, "silentUuids.insert(previous)", "_ = beginImmediateEnd(uuid: previous)");
  before(answer, "activeUuid = action.callUUID", "_ = beginImmediateEnd(uuid: previous)", "the answered call must be active before the left-behind ring ends");

  // Connected reports follow the call's own record (it may live on the answered UUID).
  assert.match(swiftFunc("public func setConnected("), /callInfoByUuid\.first\(where: \{ \$0\.value\.callId == id \}\)\?\.key/);

  const state = swiftFunc("public func callState()");
  assert.match(state, /out\["endsByCallId"\] = true/);
  assert.match(state, /out\["liveCalls"\] = live\.compactMap/);
});

test("Android: a stray connection ends alone and endCall honors the call id", () => {
  const conn = slice(kotlinCalls, "class PhoneHomeConnection(", "class PhoneHomeCallReceiver");
  const reject = slice(conn, "override fun onReject()", "override fun onDisconnect()");
  before(reject, "if (PhoneHomeCalls.isStray(this)) {", "PhoneHomeCalls.decline(appContext)");
  const disconnect = slice(conn, "override fun onDisconnect()", "override fun onAbort()");
  before(disconnect, "if (PhoneHomeCalls.isStray(this)) {", "PhoneHomeCalls.onTelecomDisconnect()");
  assert.match(conn, /val callId: String/);

  const isStray = slice(kotlinCalls, "fun isStray(conn: PhoneHomeConnection): Boolean {", "fun endStray(");
  assert.match(isStray, /conn !== connection \|\| \(conn\.callId\.isNotBlank\(\) && conn\.callId != call\.callId\)/);
  const endStray = slice(kotlinCalls, "fun endStray(conn: PhoneHomeConnection, cause: Int) {", "fun ");
  assert.doesNotMatch(endStray, /live = |connection = |end\(context|releaseAudio\(|PhoneHomeNativePeer/);

  const fromJs = slice(kotlinCalls, "fun endFromJs(context: Context, callId: String? = null) {", "fun isStray(");
  before(fromJs, "call.callId != requested", "end(context, DisconnectCause.LOCAL", "a mismatched id must not end the live call");
  assert.match(kotlinPlugin, /PhoneHomeCalls\.endFromJs\(context, call\.getString\("callId"\)\)/);
  assert.match(kotlinCalls, /put\("endsByCallId", true\)/);
  assert.match(kotlinCalls, /put\("liveCalls", com\.getcapacitor\.JSArray\(\)/);
});
