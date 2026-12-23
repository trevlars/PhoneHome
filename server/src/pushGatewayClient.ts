import crypto from "node:crypto";
import {
  apnsConfigured,
  sendIosAlertPush as sendLocalAlertPush,
  sendIosVoipPush as sendLocalVoipPush,
  type AlertPushPayload,
  type ApnsSendResult,
  type VoipPushPayload,
} from "./apnsVoip.js";
import { invalidateSelfHostPushToken, selfHostPushToken } from "./controlPlaneClient.js";
import { serviceUrls } from "./serviceUrls.js";

function base64url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

type GatewayConfig =
  | { url: string; mode: "managed"; instanceId: string; secret: string }
  | { url: string; mode: "selfhost" };

/**
 * A hub with MOTHERSHIP_INSTANCE_ID/SECRET (an id and secret the gateway operator
 * added to the gateway's MOTHERSHIP_INSTANCE_SECRETS) signs its own requests
 * (HS256). Self-hosted Motherships authenticate with a short-lived token from
 * the control plane, which every registered Mothership gets for free.
 */
function gatewayConfig(): GatewayConfig | null {
  const { pushGatewayUrl: url, controlUrl } = serviceUrls();
  if (!url) return null;
  const instanceId = String(process.env.MOTHERSHIP_INSTANCE_ID || "").trim();
  const secret = String(process.env.MOTHERSHIP_INSTANCE_SECRET || "");
  if (instanceId || secret) {
    if (!instanceId || secret.length < 24) {
      throw new Error("Managed push requires MOTHERSHIP_INSTANCE_ID and a strong instance secret");
    }
    return { url, mode: "managed", instanceId, secret };
  }
  // A hub holding its own Apple key (e.g. the developer lab) pushes to Apple directly.
  if (!controlUrl || apnsConfigured()) return null;
  return { url, mode: "selfhost" };
}

function instanceToken(instanceId: string, secret: string): string {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = base64url(
    JSON.stringify({
      iss: "phonehome-mothership",
      sub: instanceId,
      aud: "phonehome-push-gateway",
      iat: now,
      exp: now + 300,
    })
  );
  const unsigned = `${header}.${payload}`;
  const signature = base64url(crypto.createHmac("sha256", secret).update(unsigned).digest());
  return `${unsigned}.${signature}`;
}

async function gatewayPush(
  kind: "voip" | "alert",
  deviceToken: string,
  payload: VoipPushPayload | AlertPushPayload,
  storedEnv?: string | null
): Promise<ApnsSendResult> {
  const cfg = gatewayConfig();
  if (!cfg) {
    return kind === "voip"
      ? sendLocalVoipPush(deviceToken, payload as VoipPushPayload, storedEnv)
      : sendLocalAlertPush(deviceToken, payload as AlertPushPayload, storedEnv);
  }
  let bearer: string;
  if (cfg.mode === "managed") {
    bearer = instanceToken(cfg.instanceId, cfg.secret);
  } else {
    const token = await selfHostPushToken();
    if (!token) {
      // Control unreachable (or refused the request): the app still rings while
      // open; analog phones and voicemail are unaffected.
      return { ok: false, status: 503, reason: "push-relay-token-unavailable" };
    }
    bearer = token;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(`${cfg.url}/v1/push/ios/${kind}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        deviceToken,
        storedApnsEnv:
          storedEnv === "production" || storedEnv === "sandbox" ? storedEnv : null,
        payload,
        expirationSec:
          kind === "voip" ? 30 : (payload as AlertPushPayload).type === "voicemail" ? 3600 : 60,
      }),
      signal: controller.signal,
    });
    if (cfg.mode === "selfhost" && response.status === 401) invalidateSelfHostPushToken();
    const result = (await response.json()) as ApnsSendResult;
    return {
      ok: Boolean(result.ok),
      status: result.status ?? response.status,
      reason: result.reason,
      production: result.production,
    };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}

/** How pushes leave this Mothership (diagnostics and tests). */
export function pushDeliveryMode(): "managed-relay" | "selfhost-relay" | "direct-apns" | "none" {
  try {
    const cfg = gatewayConfig();
    if (cfg) return cfg.mode === "managed" ? "managed-relay" : "selfhost-relay";
  } catch {
    return "none";
  }
  return apnsConfigured() ? "direct-apns" : "none";
}

export function pushDeliveryConfigured(): boolean {
  try {
    return Boolean(gatewayConfig()) || apnsConfigured();
  } catch {
    return false;
  }
}

export function sendIosVoipPush(
  deviceToken: string,
  payload: VoipPushPayload,
  storedEnv?: string | null
): Promise<ApnsSendResult> {
  return gatewayPush("voip", deviceToken, payload, storedEnv);
}

export function sendIosAlertPush(
  deviceToken: string,
  payload: AlertPushPayload,
  storedEnv?: string | null
): Promise<ApnsSendResult> {
  return gatewayPush("alert", deviceToken, payload, storedEnv);
}
