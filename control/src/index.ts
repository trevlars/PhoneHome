import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import express, { type Request } from "express";
import { openControlDb, pushRelayInstanceKnown, touchPushRelayInstance, type ControlDb } from "./db.js";
import { PUSH_TOKEN_MAX_TTL_SEC, isMothershipInstanceId, pushTokenPrivateKey, signPushRelayToken } from "./pushToken.js";

/** Fixed-window counter per key: true while `key` is within `max` requests in the window. */
function createRateLimiter(max: number, windowMs: number) {
  const hits = new Map<string, { start: number; count: number }>();
  return (key: string): boolean => {
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || now - entry.start >= windowMs) {
      hits.set(key, { start: now, count: 1 });
      if (hits.size > 10_000) hits.clear();
      return true;
    }
    entry.count += 1;
    return entry.count <= max;
  };
}

/**
 * Rate-limit key: the client's address. Behind Cloudflare the first X-Forwarded-For
 * entry is whatever the client sent (Cloudflare appends to it), so a relay reached only
 * through a Cloudflare Tunnel sets CLIENT_IP_HEADER=cf-connecting-ip, which Cloudflare
 * overwrites. With that set, X-Forwarded-For is ignored entirely.
 */
export function clientKey(req: Request): string {
  const trusted = String(process.env.CLIENT_IP_HEADER || "").trim().toLowerCase();
  if (trusted) {
    const value = String(req.headers[trusted] || "").split(",")[0]?.trim();
    return value || String(req.socket.remoteAddress || "unknown");
  }
  const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0]?.trim();
  return forwarded || String(req.ip || req.socket.remoteAddress || "unknown");
}

/**
 * PhoneHome control plane. Its only job is issuing short-lived push-relay
 * tokens so self-hosted Motherships can ring closed iPhones through the push
 * gateway. The relay is free: any Mothership that registers (its first token
 * request) gets tokens. There is no license, trial, billing, or checkout here.
 */
export function createControlApp(db: ControlDb) {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "16kb" }));
  app.get("/health", (_req, res) => {
    res.json({ ok: true, service: "phonehome-control" });
  });

  /** Token requests per client address per hour, across all instance ids. */
  const clientRate = createRateLimiter(60, 60 * 60 * 1000);
  /** Token requests per Mothership per hour. A Mothership caches its token for about 7 days. */
  const instanceRate = createRateLimiter(12, 60 * 60 * 1000);
  /** New Motherships (instance ids control has never seen) per client address per day. */
  const newInstanceRate = createRateLimiter(3, 24 * 60 * 60 * 1000);

  /**
   * Mothership → control: a token the push gateway accepts for this instance,
   * valid for 7 days. Nothing about families, lines, or calls is sent or kept.
   * Motherships from before the relay was free also send a `license`; it is ignored.
   */
  app.post("/v1/push/token", (req, res) => {
    const client = clientKey(req);
    if (!clientRate(client)) return res.status(429).json({ error: "Too many requests" });
    const pem = pushTokenPrivateKey();
    if (!pem) return res.status(503).json({ error: "Push token signing key not configured" });
    const instanceId = String(req.body?.instanceId || "").trim();
    if (!isMothershipInstanceId(instanceId)) {
      return res.status(400).json({ error: "Valid mothership instance id required (phinst_…)" });
    }
    if (!instanceRate(instanceId)) {
      return res.status(429).json({ error: "Too many requests for this Mothership" });
    }
    if (!pushRelayInstanceKnown(db, instanceId) && !newInstanceRate(client)) {
      return res.status(429).json({ error: "Too many new Motherships from this network" });
    }
    touchPushRelayInstance(db, instanceId);
    const iat = Math.floor(Date.now() / 1000);
    const exp = iat + PUSH_TOKEN_MAX_TTL_SEC;
    const token = signPushRelayToken({ v: 1, kind: "push", iid: instanceId, iat, exp }, pem);
    res.json({ token, expires_at: new Date(exp * 1000).toISOString() });
  });

  return app;
}

const isMain = Boolean(process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href);
if (isMain) {
  const dataDir = String(process.env.CONTROL_DATA_DIR || path.resolve("control-data"));
  fs.mkdirSync(dataDir, { recursive: true });
  const db = openControlDb(path.join(dataDir, "control.db"));
  const port = Number(process.env.PORT || 8791);
  // LISTEN_HOST=127.0.0.1 when a tunnel on the same host is the only way in.
  const host = String(process.env.LISTEN_HOST || "0.0.0.0");
  createControlApp(db).listen(port, host, () => {
    console.log(`[control] listening on ${host}:${port}`);
  });
}
