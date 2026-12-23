import crypto from "node:crypto";
import fs from "node:fs";
import http2 from "node:http2";

export type GatewayPushKind = "voip" | "alert";
export type GatewayPushRequest = {
  deviceToken: string;
  storedApnsEnv?: "sandbox" | "production" | null;
  payload: Record<string, unknown> & { callId: string };
  expirationSec?: number;
};
export type GatewayPushResult = {
  ok: boolean;
  status?: number;
  reason?: string;
  production?: boolean;
};

type ApnsConfig = {
  keyId: string;
  teamId: string;
  bundleId: string;
  keyPem: string;
  production: boolean;
};

function loadConfig(): ApnsConfig | null {
  const keyId = String(process.env.APNS_KEY_ID || "").trim();
  const teamId = String(process.env.APNS_TEAM_ID || "").trim();
  const bundleId = String(process.env.APNS_BUNDLE_ID || "app.phonehome.ios").trim();
  const production = /^(1|true)$/i.test(String(process.env.APNS_PRODUCTION || ""));
  const b64 = String(process.env.APNS_KEY_P8_BASE64 || "").trim();
  const keyPath = String(process.env.APNS_KEY_P8 || "").trim();
  const keyPem = b64
    ? Buffer.from(b64, "base64").toString("utf8")
    : keyPath && fs.existsSync(keyPath)
      ? fs.readFileSync(keyPath, "utf8")
      : "";
  if (!keyId || !teamId || !keyPem.includes("PRIVATE KEY")) return null;
  return { keyId, teamId, bundleId, keyPem, production };
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function providerJwt(cfg: ApnsConfig): string {
  const header = base64url(JSON.stringify({ alg: "ES256", kid: cfg.keyId }));
  const claims = base64url(JSON.stringify({ iss: cfg.teamId, iat: Math.floor(Date.now() / 1000) }));
  const unsigned = `${header}.${claims}`;
  const key = crypto.createPrivateKey(cfg.keyPem);
  const sig = crypto.sign("sha256", Buffer.from(unsigned), { key, dsaEncoding: "ieee-p1363" });
  return `${unsigned}.${base64url(sig)}`;
}

export function apnsConfigured(): boolean {
  return Boolean(loadConfig());
}

/**
 * Custom push keys relayed to Apple. End-to-end encrypted payloads (v/kid/enc)
 * are forwarded untouched and the relay never sees names or line ids; legacy
 * cleartext fields are passed through only when present. Empty values dropped.
 */
export function pushDataFields(payload: GatewayPushRequest["payload"]): Record<string, string | number> {
  const out: Record<string, string | number> = { callId: String(payload.callId).slice(0, 160) };
  const add = (key: string, max: number) => {
    const text = String(payload[key] ?? "").trim().slice(0, max);
    if (text) out[key] = text;
  };
  if (typeof payload.enc === "string" && payload.enc) {
    out.v = Number(payload.v) || 1;
    add("kid", 32);
    add("enc", 4096);
    return out;
  }
  add("handle", 160);
  add("callerName", 64);
  add("fromLineId", 160);
  add("toLineId", 160);
  return out;
}

/**
 * Content allowed from self-hosted Motherships (control-issued push tokens). Anyone can
 * run a Mothership, so the relay never forwards their cleartext caller names or custom
 * alert text: ciphertext (v/kid/enc) passes untouched, cleartext keeps routing ids only,
 * and alert text is generic. Managed (HS256) traffic is unchanged.
 */
export function selfHostedPayload(p: GatewayPushRequest["payload"]): GatewayPushRequest["payload"] {
  const voicemail = String(p.type || "") === "voicemail";
  const out: GatewayPushRequest["payload"] = {
    callId: p.callId,
    type: voicemail ? "voicemail" : "incoming_call",
    title: "PhoneHome",
    body: voicemail ? "New voicemail" : "Incoming call",
  };
  if (typeof p.badge === "number") out.badge = p.badge;
  if (typeof p.enc === "string" && p.enc) {
    out.v = p.v;
    out.kid = p.kid;
    out.enc = p.enc;
    return out;
  }
  for (const key of ["handle", "fromLineId", "toLineId"]) {
    if (p[key] !== undefined && p[key] !== null) out[key] = p[key];
  }
  out.callerName = "PhoneHome";
  return out;
}

export function normalizeDeviceToken(raw: string): string {
  return String(raw || "").replace(/[^0-9a-f]/gi, "").toLowerCase();
}

export function isBadDeviceToken(status?: number, reason?: string): boolean {
  return status === 400 && String(reason || "").includes("BadDeviceToken");
}

export function resolveProduction(
  stored: string | null | undefined,
  configuredProduction: boolean
): boolean {
  if (stored === "production") return true;
  if (stored === "sandbox") return false;
  return configuredProduction;
}

function postApns(
  kind: GatewayPushKind,
  request: GatewayPushRequest,
  production: boolean
): Promise<GatewayPushResult> {
  const cfg = loadConfig();
  if (!cfg) return Promise.resolve({ ok: false, reason: "apns-not-configured", production });
  const token = normalizeDeviceToken(request.deviceToken);
  if (token.length < 16) return Promise.resolve({ ok: false, reason: "bad-token", production });
  const topic = kind === "voip" ? `${cfg.bundleId}.voip` : cfg.bundleId;
  const data = pushDataFields(request.payload);
  const body =
    kind === "voip"
      ? JSON.stringify({ aps: { "content-available": 1 }, ...data })
      : JSON.stringify({
          aps: {
            alert: {
              title: String(request.payload.title || "PhoneHome").slice(0, 64),
              body: String(request.payload.body || "Incoming call").slice(0, 120),
            },
            sound: "default",
            ...(typeof request.payload.badge === "number"
              ? { badge: Math.max(0, Math.min(99, Math.floor(request.payload.badge))) }
              : {}),
          },
          type: String(request.payload.type || "incoming_call"),
          ...data,
        });
  const host = production ? "api.push.apple.com" : "api.sandbox.push.apple.com";
  const expiration =
    request.expirationSec && request.expirationSec > 0
      ? String(Math.floor(Date.now() / 1000) + request.expirationSec)
      : "0";

  return new Promise((resolve) => {
    const client = http2.connect(`https://${host}`);
    let done = false;
    const finish = (result: GatewayPushResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      client.close();
      resolve(result);
    };
    const timer = setTimeout(() => {
      client.destroy();
      finish({ ok: false, reason: "timeout", production });
    }, 12_000);
    client.on("error", (error) => finish({ ok: false, reason: error.message, production }));
    let stream: http2.ClientHttp2Stream;
    try {
      stream = client.request({
        ":method": "POST",
        ":path": `/3/device/${token}`,
        authorization: `bearer ${providerJwt(cfg)}`,
        "apns-topic": topic,
        "apns-push-type": kind,
        "apns-priority": "10",
        "apns-expiration": expiration,
        "content-type": "application/json",
      });
    } catch (error) {
      finish({
        ok: false,
        reason: error instanceof Error ? error.message : String(error),
        production,
      });
      return;
    }
    let status = 0;
    let response = "";
    stream.on("error", (error) => finish({ ok: false, reason: error.message, production }));
    stream.on("response", (headers) => {
      status = Number(headers[":status"] || 0);
    });
    stream.on("data", (chunk) => {
      response += chunk;
    });
    stream.on("end", () => {
      finish(
        status >= 200 && status < 300
          ? { ok: true, status, production }
          : { ok: false, status, reason: response || `http-${status}`, production }
      );
    });
    stream.end(body);
  });
}

export async function sendGatewayPush(
  kind: GatewayPushKind,
  request: GatewayPushRequest
): Promise<GatewayPushResult> {
  const cfg = loadConfig();
  const first = resolveProduction(request.storedApnsEnv, cfg?.production ?? false);
  const result = await postApns(kind, request, first);
  if (result.ok || !cfg || !isBadDeviceToken(result.status, result.reason)) return result;
  return postApns(kind, request, !first);
}
