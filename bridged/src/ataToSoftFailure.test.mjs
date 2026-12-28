import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  SOFTPHONE_NO_ANSWER,
  ataToSoftFailurePath,
  hangupBeforeAnswerError,
  isNoAnswerFailure,
  isNoAnswerHangup,
} from "./ataToSoftFailure.mjs";

const indexSource = fs.readFileSync(new URL("./index.mjs", import.meta.url), "utf8");
const rejected = (reason, voice) => Object.assign(new Error(reason), { body: { reason, voice: voice ?? null } });

test("the app leg's ring running out takes the voicemail deposit", () => {
  assert.equal(ataToSoftFailurePath(new Error(SOFTPHONE_NO_ANSWER)).path, "voicemail");
  // The deposit needs both line ids; without them the call fails like any other.
  assert.equal(ataToSoftFailurePath(new Error(SOFTPHONE_NO_ANSWER), { hasLines: false }).path, "cannot-complete");
  assert.equal(isNoAnswerFailure("No answer from ATA"), true);
  assert.equal(isNoAnswerFailure("remote hangup"), false);
});

test("hub rejections keep their prompts", () => {
  assert.equal(ataToSoftFailurePath(rejected("Quiet Time until 7:00", "quiet")).path, "unavailable");
  assert.equal(ataToSoftFailurePath(rejected("They're on another call.", "busy")).path, "unavailable");
  assert.equal(
    ataToSoftFailurePath(rejected("Their phone isn’t reachable right now. Ask them to open PhoneHome.", "offline")).path,
    "unavailable"
  );
  assert.equal(ataToSoftFailurePath(new Error("Allocation failed")).path, "offline-ata");
  assert.equal(ataToSoftFailurePath(new Error("WS welcome timeout")).path, "unavailable");
  assert.equal(ataToSoftFailurePath(new Error("ws error")).path, "cannot-complete");
});

test("an app hangup reported as a bare remote hangup gets the failure prompt", () => {
  assert.equal(ataToSoftFailurePath(new Error("remote hangup")).path, "cannot-complete");
});

test("the house phone call's catch runs the chosen path", () => {
  const start = indexSource.indexOf("console.error(`[bridged] call failed:`");
  const end = indexSource.indexOf("await session.close(client);", start);
  assert.ok(start > 0 && end > start);
  const handler = indexSource.slice(start, end);
  assert.match(handler, /ataToSoftFailurePath\(e, \{\s*hasLines: Boolean\(session\.fromLineId && session\.toLineId\),\s*\}\)/);
  assert.match(handler, /if \(failurePath === "voicemail"\) \{[\s\S]*?vmIvr\.runNoAnswerDeposit\(channel/);
  assert.match(handler, /\} else \{\s*await channel\.answer\(\);\s*await playMediaUri\(channel, "sound:cannot-complete-as-dialed"\);/);
  assert.match(indexSource, /reject\(new Error\(SOFTPHONE_NO_ANSWER\)\);\s*\}, RING_TIMEOUT_MS\);/);
});

test("a Decline (the hub's no-answer hangup) takes the voicemail path, not the failure prompt", () => {
  // What the current hub sends the house phone's bridge when the app declines while ringing.
  const decline = {
    type: "call.hangup",
    contractVersion: 1,
    callId: "call_x",
    fromLineId: "line_house",
    toLineId: "line_app",
    terminalOutcome: "missed",
    terminalReason: "no-answer",
    reason: "no-answer",
  };
  assert.equal(isNoAnswerHangup(decline), true);
  assert.equal(hangupBeforeAnswerError(decline).message, SOFTPHONE_NO_ANSWER);
  assert.equal(ataToSoftFailurePath(hangupBeforeAnswerError(decline)).path, "voicemail");
  // A hub that sends only the legacy reason, or only the lifecycle fields.
  for (const frame of [
    { type: "call.hangup", reason: "no-answer" },
    { type: "call.hangup", reason: "Declined" },
    { type: "call.hangup", terminalReason: "declined" },
    { type: "call.hangup", terminalOutcome: "missed" },
  ]) {
    assert.equal(ataToSoftFailurePath(hangupBeforeAnswerError(frame)).path, "voicemail", JSON.stringify(frame));
  }
});

test("other hangups before an answer keep the failure prompt", () => {
  for (const frame of [
    { type: "call.hangup" },
    { type: "call.hangup", reason: "bridge-hangup" },
    { type: "call.hangup", reason: "peer-disconnected" },
    { type: "call.hangup", terminalOutcome: "failed", terminalReason: "media-failure" },
    { type: "call.hangup", terminalOutcome: "completed", terminalReason: "local-hangup" },
    { type: "call.rejected", reason: "no-answer" },
  ]) {
    assert.equal(hangupBeforeAnswerError(frame).message, "remote hangup", JSON.stringify(frame));
    assert.equal(ataToSoftFailurePath(hangupBeforeAnswerError(frame)).path, "cannot-complete", JSON.stringify(frame));
  }
});

test("the app leg rejects a hangup before the answer through hangupBeforeAnswerError", () => {
  const leg = indexSource.slice(
    indexSource.indexOf("async function startWebRtcLeg("),
    indexSource.indexOf("pc.onIceCandidate?.subscribe?.(")
  );
  assert.match(leg, /if \(msg\.type === "call\.hangup"\) \{\s*if \(!settled\) \{[\s\S]*?reject\(hangupBeforeAnswerError\(msg\)\);\s*return;/);
  assert.doesNotMatch(leg, /reject\(new Error\("remote hangup"\)\)/);
});
