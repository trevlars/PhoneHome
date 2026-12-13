import assert from "node:assert/strict";
import test from "node:test";
import { iceServers } from "./iceServers.js";

const env = {
  TURN_URLS: "turn:family.example.net:3478",
  TURN_LAN_URLS: "turn:192.168.1.5:3478",
  TURN_USERNAME: "family",
  TURN_CREDENTIAL: "not-a-real-password",
};

test("a request without a session gets STUN only, never TURN credentials", () => {
  const out = iceServers(env, { signedIn: false });
  assert.ok(out.length > 0);
  assert.ok(out.every((s) => String(s.urls).startsWith("stun:")));
  assert.doesNotMatch(JSON.stringify(out), /credential|username|turn:|not-a-real-password/);
});

test("a signed-in device gets public and LAN TURN, each with a TCP fallback", () => {
  const turn = iceServers(env, { signedIn: true }).find((s) => s.credential);
  assert.deepEqual(turn, {
    urls: [
      "turn:family.example.net:3478",
      "turn:family.example.net:3478?transport=tcp",
      "turn:192.168.1.5:3478",
      "turn:192.168.1.5:3478?transport=tcp",
    ],
    username: "family",
    credential: "not-a-real-password",
  });
});

test("explicit transports and duplicates are left alone", () => {
  const turn = iceServers(
    { ...env, TURN_URLS: "turn:a:3478?transport=udp, turns:a:443", TURN_LAN_URLS: "turns:a:443" },
    { signedIn: true }
  ).find((s) => s.credential);
  assert.deepEqual(turn?.urls, ["turn:a:3478?transport=udp", "turns:a:443"]);
});

test("no TURN entry without a username and credential", () => {
  for (const missing of ["TURN_USERNAME", "TURN_CREDENTIAL", "TURN_URLS"]) {
    const partial = { ...env, TURN_LAN_URLS: "", [missing]: "" };
    assert.ok(!iceServers(partial, { signedIn: true }).some((s) => s.credential), missing);
  }
});
