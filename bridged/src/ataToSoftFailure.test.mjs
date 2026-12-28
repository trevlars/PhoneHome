import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { SOFTPHONE_NO_ANSWER, ataToSoftFailurePath, isNoAnswerFailure } from "./ataToSoftFailure.mjs";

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
