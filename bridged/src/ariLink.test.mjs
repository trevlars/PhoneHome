import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import test from "node:test";
import { watchAriLink } from "./ariLink.mjs";

const quiet = { log() {}, warn() {}, error() {} };

class FakeSocket extends EventEmitter {
  readyState = 1;
  pings = 0;
  terminated = false;
  answers = true;
  ping() {
    this.pings += 1;
    if (this.answers) this.emit("pong");
  }
  terminate() {
    this.terminated = true;
    this.readyState = 3;
  }
}

function setup(t) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const client = new EventEmitter();
  let lost = 0;
  const link = watchAriLink(client, { onLost: () => (lost += 1), pingMs: 1000, log: quiet });
  t.after(() => link.stop());
  const connect = () => {
    client._ws = new FakeSocket();
    client.emit("WebSocketConnected");
    return client._ws;
  };
  return { client, link, connect, lost: () => lost, tick: (n = 1) => t.mock.timers.tick(1000 * n) };
}

test("exits when ari-client gives up, instead of staying up deaf", (t) => {
  const { client, link, connect, lost } = setup(t);
  connect();
  client.emit("WebSocketReconnecting", new Error("ECONNREFUSED"));
  assert.equal(lost(), 0, "a short Asterisk restart must not restart the bridge");
  client.emit("WebSocketMaxRetries", new Error("ECONNREFUSED"));
  assert.equal(lost(), 1);
  assert.equal(link.connected(), false);
});

test("connected follows the event websocket, not whether a client object exists", (t) => {
  const { client, link, connect } = setup(t);
  assert.equal(link.connected(), false);
  connect();
  assert.equal(link.connected(), true);
  client.emit("WebSocketReconnecting");
  assert.equal(link.connected(), false);
  connect();
  assert.equal(link.connected(), true);
});

test("keeps a healthy connection that answers every ping", (t) => {
  const { connect, link, tick } = setup(t);
  const socket = connect();
  tick(20);
  assert.equal(socket.pings, 20);
  assert.equal(socket.terminated, false);
  assert.equal(link.connected(), true);
});

test("one late answer does not drop the connection", (t) => {
  const { connect, tick } = setup(t);
  const socket = connect();
  socket.answers = false;
  tick(2);
  socket.emit("pong");
  tick(1);
  assert.equal(socket.terminated, false);
});

test("drops a connection that stops answering, then watches the new one", (t) => {
  const { connect, link, tick } = setup(t);
  const dead = connect();
  dead.answers = false;
  tick(3);
  assert.equal(dead.terminated, true);
  assert.equal(link.connected(), false);
  const fresh = connect();
  tick(5);
  assert.equal(fresh.pings, 5);
  assert.equal(link.connected(), true);
});

test("does not ping a socket that is already closing", (t) => {
  const { connect, tick } = setup(t);
  const socket = connect();
  socket.readyState = 2;
  tick(3);
  assert.equal(socket.pings, 0);
});

test("the bridge watches the link before it starts listening for calls", () => {
  const source = fs.readFileSync(new URL("./index.mjs", import.meta.url), "utf8");
  const watch = source.indexOf("ariLink = watchAriLink(client");
  const start = source.indexOf("await client.start(ARI_APP)");
  assert.ok(watch > 0 && start > watch, "start() emits the first WebSocketConnected");
  assert.match(source, /ari: Boolean\(ariLink\?\.connected\(\)\)/);
});
