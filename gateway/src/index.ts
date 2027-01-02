import express, { type NextFunction, type Request, type Response } from "express";
import { pathToFileURL } from "node:url";
import {
  apnsConfigured,
  normalizeDeviceToken,
  selfHostedPayload,
  sendGatewayPush,
  type GatewayPushKind,
  type GatewayPushRequest,
  type GatewayPushResult,
} from "./apns.js";
import { parseInstanceSecrets, verifyInstanceToken, verifyPushToken } from "./auth.js";

type AuthedRequest = Request & { instanceId?: string; selfHosted?: boolean };
type Sender = (kind: GatewayPushKind, request: GatewayPushRequest) => Promise<GatewayPushResult>;

const RATE_WINDOW_MS = 60_000;
const RATE_MAX = Number(process.env.PUSH_RATE_PER_MINUTE || 120);
const rateByInstance = new Map<string, { window: number; count: number }>();

function takeRate(instanceId: string, now = Date.now()): boolean {
  const current = rateByInstance.get(instanceId);
  if (!current || now - current.window >= RATE_WINDOW_MS) {
    rateByInstance.set(instanceId, { window: now, count: 1 });
    return true;
  }
  if (current.count >= RATE_MAX) return false;
  current.count += 1;
  return true;
}

function instanceAuth(req: AuthedRequest, res: Response, next: NextFunction): void {
  const raw = String(req.headers.authorization || "");
  const token = raw.startsWith("Bearer ") ? raw.slice(7).trim() : "";
  if (!token) {
    res.status(401).json({ ok: false, reason: "authentication-required" });
    return;
  }
  try {
    // Managed instances: HS256 JWT (3 parts) with a per-instance secret.
    // Self-hosted instances: control-issued Ed25519 push token (2 parts).
    let instanceId: string;
    let selfHosted = false;
    if (token.split(".").length === 3) {
      const secrets = parseInstanceSecrets();
      instanceId = verifyInstanceToken(token, (id) => secrets.get(id)).sub;
    } else {
      instanceId = verifyPushToken(token).iid;
      selfHosted = true;
    }
    if (!takeRate(instanceId)) {
      res.setHeader("Retry-After", "60");
      res.status(429).json({ ok: false, reason: "rate-limit" });
      return;
    }
    req.instanceId = instanceId;
    req.selfHosted = selfHosted;
    next();
  } catch {
    res.status(401).json({ ok: false, reason: "invalid-instance-token" });
  }
}

function pushRequest(body: unknown): GatewayPushRequest {
  const input = (body || {}) as Partial<GatewayPushRequest>;
  const deviceToken = normalizeDeviceToken(String(input.deviceToken || ""));
  const payload = (input.payload || {}) as GatewayPushRequest["payload"];
  const callId = String(payload.callId || "").trim().slice(0, 160);
  if (deviceToken.length < 16) throw new Error("Invalid device token");
  if (!callId) throw new Error("callId required");
  const stored =
    input.storedApnsEnv === "production" || input.storedApnsEnv === "sandbox"
      ? input.storedApnsEnv
      : null;
  return {
    deviceToken,
    storedApnsEnv: stored,
    payload: { ...payload, callId },
    expirationSec: Math.max(0, Math.min(3600, Number(input.expirationSec) || 0)),
  };
}

export function createGatewayApp(sender: Sender = sendGatewayPush) {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "32kb" }));
  app.get("/health", (_req, res) => {
    res.json({ ok: true, service: "phonehome-push-gateway", apnsConfigured: apnsConfigured() });
  });

  const route = (kind: GatewayPushKind) => async (req: AuthedRequest, res: Response) => {
    try {
      const request = pushRequest(req.body);
      if (req.selfHosted) request.payload = selfHostedPayload(request.payload);
      const result = await sender(kind, request);
      // Data minimization: this relay serves other people's Motherships, so the log never
      // holds call ids or device tokens, and only failures name (a prefix of) the Mothership.
      if (result.ok) console.log(`[push-gateway] kind=${kind} ok`);
      else
        console.warn(
          `[push-gateway] kind=${kind} failed reason=${result.reason ?? "?"} status=${result.status ?? "-"} ` +
            `instance=${String(req.instanceId || "?").slice(0, 14)}…`
        );
      res.status(result.ok ? 200 : result.status === 429 ? 429 : 502).json(result);
    } catch (error) {
      res.status(400).json({
        ok: false,
        reason: error instanceof Error ? error.message : "invalid-request",
      });
    }
  };

  app.post("/v1/push/ios/voip", instanceAuth, route("voip"));
  app.post("/v1/push/ios/alert", instanceAuth, route("alert"));
  return app;
}

const isMain = Boolean(process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href);
if (isMain) {
  const port = Number(process.env.PORT || 8789);
  // LISTEN_HOST=127.0.0.1 when a tunnel on the same host is the only way in.
  const host = String(process.env.LISTEN_HOST || "0.0.0.0");
  createGatewayApp().listen(port, host, () => {
    console.log(`[push-gateway] listening on ${host}:${port}`);
  });
}
