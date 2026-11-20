import crypto from "node:crypto";

export type InstanceClaims = {
  iss: "phonehome-mothership";
  sub: string;
  aud: "phonehome-push-gateway";
  iat: number;
  exp: number;
};

function b64url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function decodePart(input: string): Buffer {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(input.length / 4) * 4, "=");
  return Buffer.from(padded, "base64");
}

export function signInstanceToken(
  instanceId: string,
  secret: string,
  now = Math.floor(Date.now() / 1000),
  ttlSec = 300
): string {
  if (!instanceId.trim() || secret.length < 24) throw new Error("Invalid instance credentials");
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const claims: InstanceClaims = {
    iss: "phonehome-mothership",
    sub: instanceId.trim(),
    aud: "phonehome-push-gateway",
    iat: now,
    exp: now + Math.max(30, Math.min(300, ttlSec)),
  };
  const payload = b64url(JSON.stringify(claims));
  const unsigned = `${header}.${payload}`;
  const signature = b64url(crypto.createHmac("sha256", secret).update(unsigned).digest());
  return `${unsigned}.${signature}`;
}

export function parseInstanceSecrets(raw = process.env.MOTHERSHIP_INSTANCE_SECRETS || ""): Map<string, string> {
  if (!raw.trim()) return new Map();
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  const out = new Map<string, string>();
  for (const [id, value] of Object.entries(parsed)) {
    const secret = String(value || "");
    if (id.trim() && secret.length >= 24) out.set(id.trim(), secret);
  }
  return out;
}

export function verifyInstanceToken(
  token: string,
  secretForInstance: (instanceId: string) => string | undefined,
  now = Math.floor(Date.now() / 1000)
): InstanceClaims {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("Invalid token");
  let header: { alg?: string };
  let claims: InstanceClaims;
  try {
    header = JSON.parse(decodePart(parts[0]).toString("utf8")) as { alg?: string };
    claims = JSON.parse(decodePart(parts[1]).toString("utf8")) as InstanceClaims;
  } catch {
    throw new Error("Invalid token");
  }
  if (
    header.alg !== "HS256" ||
    claims.iss !== "phonehome-mothership" ||
    claims.aud !== "phonehome-push-gateway" ||
    !claims.sub
  ) {
    throw new Error("Invalid token");
  }
  if (!Number.isFinite(claims.iat) || !Number.isFinite(claims.exp)) throw new Error("Invalid token");
  if (claims.iat > now + 30 || claims.exp <= now || claims.exp - claims.iat > 300) {
    throw new Error("Expired token");
  }
  const secret = secretForInstance(claims.sub);
  if (!secret) throw new Error("Unknown instance");
  const expected = crypto.createHmac("sha256", secret).update(`${parts[0]}.${parts[1]}`).digest();
  const actual = decodePart(parts[2]);
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    throw new Error("Invalid token");
  }
  return claims;
}

/**
 * Ed25519 key that verifies control-plane-issued push tokens (same key that
 * signs host licenses; tokens use kind "push"). Public by design.
 * PUSH_TOKEN_PUBLIC_KEY or HOST_LICENSE_PUBLIC_KEY override it.
 */
export const DEFAULT_PUSH_TOKEN_PUBLIC_KEY = [
  "-----BEGIN PUBLIC KEY-----",
  "MCowBQYDK2VwAyEAA5Yq99fIg46/OPu7nvn2eRSx2sDh7lgR4uioKoKFGH0=",
  "-----END PUBLIC KEY-----",
].join("\n");

export function pushTokenPublicKeyPem(): string {
  const raw = String(process.env.PUSH_TOKEN_PUBLIC_KEY || process.env.HOST_LICENSE_PUBLIC_KEY || "").trim();
  return raw ? raw.replace(/\\n/g, "\n") : DEFAULT_PUSH_TOKEN_PUBLIC_KEY;
}

export type PushTokenClaims = {
  v: 1;
  kind: "push";
  iid: string;
  basis?: string;
  iat: number;
  exp: number;
};

/**
 * Self-hosted Motherships: "<base64url body>.<base64url Ed25519 sig>" from the
 * control plane. Valid only while the instance's trial or host license covers
 * the push relay (control caps exp at 7 days and at the entitlement end).
 */
export function verifyPushToken(
  token: string,
  publicKeyPem = pushTokenPublicKeyPem(),
  now = Math.floor(Date.now() / 1000)
): PushTokenClaims {
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw new Error("Invalid token");
  let good = false;
  try {
    good = crypto.verify(
      null,
      Buffer.from(parts[0], "utf8"),
      crypto.createPublicKey(publicKeyPem),
      decodePart(parts[1])
    );
  } catch {
    throw new Error("Invalid token");
  }
  if (!good) throw new Error("Invalid token");
  let claims: PushTokenClaims;
  try {
    claims = JSON.parse(decodePart(parts[0]).toString("utf8")) as PushTokenClaims;
  } catch {
    throw new Error("Invalid token");
  }
  if (claims.v !== 1 || claims.kind !== "push" || !/^phinst_[0-9a-f]{24}$/.test(String(claims.iid || ""))) {
    throw new Error("Invalid token");
  }
  if (!Number.isFinite(claims.iat) || !Number.isFinite(claims.exp)) throw new Error("Invalid token");
  if (claims.iat > now + 300 || claims.exp <= now || claims.exp - claims.iat > 8 * 86400) {
    throw new Error("Expired token");
  }
  return claims;
}
