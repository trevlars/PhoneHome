/**
 * Keeps the bridge from going deaf when Asterisk is away.
 *
 * ari-client reconnects its event websocket on its own, but only 10 times, which
 * is about 43 seconds. After that it emits WebSocketMaxRetries and stops. Nothing
 * listened for that, so a FreePBX restart or update longer than 43 s left the
 * bridge running, /health saying "ari": true, and every house phone dead until
 * someone restarted it by hand. Exiting instead lets systemd or Docker start a
 * fresh bridge every few seconds until Asterisk answers.
 *
 * The client also never notices a connection that dies without a close (FreePBX
 * host power loss, network drop), because it only listens. So ping it, and drop
 * it after two unanswered pings; ari-client then reconnects. One late answer is
 * allowed, because reconnecting loses any event sent in the gap.
 */
export const ARI_PING_MS = 15_000;
const MAX_UNANSWERED = 2;
const WS_OPEN = 1;

export function watchAriLink(client, { onLost, pingMs = ARI_PING_MS, log = console } = {}) {
  let connected = false;
  let socket = null;
  let unanswered = 0;

  client.on("WebSocketConnected", () => {
    connected = true;
    socket = client._ws;
    unanswered = 0;
    socket.on("pong", () => {
      unanswered = 0;
    });
    log.log("[bridged] ARI events connected");
  });

  client.on("WebSocketReconnecting", (err) => {
    if (connected) {
      log.warn(`[bridged] ARI events lost, reconnecting: ${err?.message || "connection closed"}`);
    }
    connected = false;
  });

  client.on("WebSocketMaxRetries", (err) => {
    connected = false;
    log.error(
      `[bridged] Asterisk did not come back: ${err?.message || "connection closed"}. ` +
        "Exiting so the service manager starts a fresh bridge."
    );
    onLost();
  });

  const timer = setInterval(() => {
    if (!connected || socket.readyState !== WS_OPEN) return;
    if (unanswered >= MAX_UNANSWERED) {
      log.warn("[bridged] ARI events connection stopped answering; dropping it to reconnect");
      connected = false;
      socket.terminate();
      return;
    }
    unanswered += 1;
    socket.ping();
  }, pingMs);
  timer.unref?.();

  return {
    connected: () => connected,
    stop: () => clearInterval(timer),
  };
}
