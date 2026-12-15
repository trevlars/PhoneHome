import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createVmIvr } from "./vm-ivr.mjs";

/** A no-answer voicemail against a fake Asterisk, ARI and hub. */
async function leaveMessage(t, { hangsUp = false, saveFails = false, bytes = 4000 } = {}) {
  const deleted = [];
  const saved = [];
  const spoken = [];
  const errors = [];
  let gone = false;
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", (...args) => errors.push(args.join(" ")));
  t.mock.method(globalThis, "fetch", async (url, opts = {}) => {
    const u = String(url);
    if (u.includes("/greeting")) return new Response("", { status: 404 });
    if (u.endsWith("/file")) return new Response(new Uint8Array(bytes), { status: 200 });
    if (opts.method === "DELETE") {
      deleted.push(decodeURIComponent(u.split("/").pop()));
      return new Response(null, { status: 204 });
    }
    throw new Error(`unexpected fetch ${u}`);
  });
  const ivr = createVmIvr({
    phFetch: async (apiPath) => {
      if (saveFails) throw new Error("hub unreachable");
      saved.push(apiPath);
      return {};
    },
    phUrl: "http://hub.test",
    bridgeSecret: "test",
    ariUrl: "http://ari.test",
    ariUser: "test",
    ariPass: "test",
    mediaBaseUrl: "http://bridge.test",
    mediaTokens: new Map(),
    // Like the bridge's: a prompt to a gone channel fails, the spoken fallback throws.
    playPrompt: async (_channel, key) => {
      if (gone) return false;
      spoken.push(key);
      return true;
    },
    sayText: async (_channel, text) => {
      if (gone) throw new Error("Channel not found");
      spoken.push(text);
    },
    countPromptKey: () => "",
  });
  let recName = "";
  const channel = {
    answer: async () => {},
    get: async () => {
      if (gone) throw new Error("Channel not found");
      return {};
    },
    record: async (opts) => {
      recName = opts.name;
      const rec = new EventEmitter();
      setImmediate(() => {
        gone = hangsUp;
        rec.emit("RecordingFinished");
      });
      return rec;
    },
  };
  await ivr.runNoAnswerDeposit(channel, { fromLineId: "line_kids", toLineId: "line_dad", toLabel: "Dad" });
  return { recName, deleted, saved, spoken, errors };
}

test("hanging up to end a message saves it and deletes the phone server's copy", async (t) => {
  const r = await leaveMessage(t, { hangsUp: true });
  assert.deepEqual(r.saved, ["/api/bridge/voicemails"]);
  assert.deepEqual(r.deleted, [r.recName], "the copy must not outlive the message in PhoneHome");
  assert.deepEqual(r.spoken, ["no-answer-default"], "nothing said to an empty line");
  assert.deepEqual(r.errors, [], "a saved message is not logged as a failed save");
});

test("a caller still on the line hears the message was saved", async (t) => {
  const r = await leaveMessage(t);
  assert.deepEqual(r.deleted, [r.recName]);
  assert.deepEqual(r.spoken, ["no-answer-default", "message-saved"]);
});

test("a failed save keeps the phone server's copy, the only one, and says so", async (t) => {
  const r = await leaveMessage(t, { saveFails: true });
  assert.deepEqual(r.deleted, []);
  assert.equal(r.spoken.at(-1), "sorry-save");
  assert.match(r.errors.join("\n"), /save failed: hub unreachable/);
  assert.match(r.errors.join("\n"), new RegExp(`${r.recName} was not saved.*recovery`));
});

test("an empty recording is deleted and the caller is told", async (t) => {
  const r = await leaveMessage(t, { bytes: 10 });
  assert.deepEqual(r.saved, []);
  assert.deepEqual(r.deleted, [r.recName]);
  assert.equal(r.spoken.at(-1), "sorry-short");
});
