import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { grandstreamFromPosix, grandstreamTimeZone, posixRuleForZone } from "./grandstreamTimeZone.js";

test("US Central converts to exactly the Grandstream factory default", () => {
  // The format check: Grandstream's own default zone string is US Central.
  assert.equal(grandstreamFromPosix("CST6CDT,M3.2.0,M11.1.0"), "MTZ+6MDT+5,M3.2.0,M11.1.0");
});

test("POSIX rules convert to Grandstream's self-defined zone format", () => {
  assert.equal(grandstreamFromPosix("EST5EDT,M3.2.0,M11.1.0"), "MTZ+5MDT+4,M3.2.0,M11.1.0");
  assert.equal(grandstreamFromPosix("PST8PDT,M3.2.0,M11.1.0"), "MTZ+8MDT+7,M3.2.0,M11.1.0");
  assert.equal(grandstreamFromPosix("MST7"), "MTZ+7");
  assert.equal(grandstreamFromPosix("HST10"), "MTZ+10");
  assert.equal(grandstreamFromPosix("GMT0BST,M3.5.0/1,M10.5.0"), "MTZ+0MDT-1,M3.5.0/1,M10.5.0");
  assert.equal(grandstreamFromPosix("CET-1CEST,M3.5.0,M10.5.0/3"), "MTZ-1MDT-2,M3.5.0,M10.5.0/3");
  assert.equal(grandstreamFromPosix("IST-5:30"), "MTZ-5:30");
  assert.equal(grandstreamFromPosix("<+1030>-10:30<+11>-11,M10.1.0,M4.1.0"), "MTZ-10:30MDT-11,M10.1.0,M4.1.0");
  assert.equal(grandstreamFromPosix(""), null);
  assert.equal(grandstreamFromPosix("not a zone"), null);
});

test("zones come from the tz database and refuse paths outside it", () => {
  assert.equal(posixRuleForZone("America/New_York"), "EST5EDT,M3.2.0,M11.1.0");
  assert.equal(posixRuleForZone("America/Los_Angeles"), "PST8PDT,M3.2.0,M11.1.0");
  assert.equal(posixRuleForZone("../../etc/passwd"), null);
  assert.equal(posixRuleForZone("America/../../etc/passwd"), null);
  assert.equal(posixRuleForZone("/etc/passwd"), null);
  assert.equal(posixRuleForZone("Mars/Olympus_Mons"), null);
});

test("without a tz database, common US zones still resolve", () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "no-tzdata-"));
  try {
    assert.equal(posixRuleForZone("America/New_York", empty), "EST5EDT,M3.2.0,M11.1.0");
    assert.equal(posixRuleForZone("America/Phoenix", empty), "MST7");
    assert.equal(posixRuleForZone("Europe/London", empty), null);
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }
});

test("grandstreamTimeZone maps a household zone, or nothing", () => {
  assert.equal(grandstreamTimeZone("America/New_York"), "MTZ+5MDT+4,M3.2.0,M11.1.0");
  assert.equal(grandstreamTimeZone("America/Los_Angeles"), "MTZ+8MDT+7,M3.2.0,M11.1.0");
  assert.equal(grandstreamTimeZone(null), null);
  assert.equal(grandstreamTimeZone(undefined), null);
  assert.equal(grandstreamTimeZone(""), null);
});
