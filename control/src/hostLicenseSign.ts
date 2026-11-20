import crypto from "node:crypto";
import fs from "node:fs";

export const HOST_LICENSE_YEAR_DAYS = 365;

export type HostLicensePayload = {
  v: 1;
  kind: "licensed";
  instanceId: string;
  email?: string;
  /** Shareable host referral code (e.g. PHAB12CD). */
  ref?: string;
  iat: number;
  exp: number;
};

function b64url(buf: Buffer): string {
  return buf.toString("base64url");
}

/** Sign a license payload (Ed25519 / any Node crypto private key PEM). */
export function signHostLicense(payload: HostLicensePayload, privateKeyPem: string): string {
  const body = b64url(Buffer.from(JSON.stringify(payload), "utf8"));
  const key = crypto.createPrivateKey(privateKeyPem);
  const sig = crypto.sign(null, Buffer.from(body, "utf8"), key);
  return `${body}.${b64url(sig)}`;
}

export function issueAnnualLicensePayload(opts: {
  instanceId: string;
  email?: string;
  referralCode?: string;
  nowMs?: number;
  extendFromExpMs?: number | null;
}): HostLicensePayload {
  const nowMs = opts.nowMs ?? Date.now();
  const iat = Math.floor(nowMs / 1000);
  const base = opts.extendFromExpMs && opts.extendFromExpMs > nowMs ? opts.extendFromExpMs : nowMs;
  const exp = Math.floor(base / 1000) + HOST_LICENSE_YEAR_DAYS * 86400;
  const payload: HostLicensePayload = {
    v: 1,
    kind: "licensed",
    instanceId: opts.instanceId,
    email: opts.email,
    iat,
    exp,
  };
  if (opts.referralCode) payload.ref = opts.referralCode;
  return payload;
}

/** Verification key derived from the signing key (control holds only the private PEM). */
export function hostLicensePublicKeyFromPrivate(privateKeyPem: string): crypto.KeyObject {
  return crypto.createPublicKey(crypto.createPrivateKey(privateKeyPem));
}

/** Verify a signed host license; rejects wildcard instance ids and non-license tokens. */
export function verifyHostLicenseBlob(
  blob: string,
  publicKey: crypto.KeyObject | string
): { ok: true; payload: HostLicensePayload } | { ok: false; error: string } {
  const parts = String(blob || "").trim().split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { ok: false, error: "Invalid license format" };
  try {
    const key = typeof publicKey === "string" ? crypto.createPublicKey(publicKey) : publicKey;
    const good = crypto.verify(null, Buffer.from(parts[0], "utf8"), key, Buffer.from(parts[1], "base64url"));
    if (!good) return { ok: false, error: "License signature invalid" };
    const payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as HostLicensePayload;
    if (payload.v !== 1 || payload.kind !== "licensed") return { ok: false, error: "Unsupported license version" };
    if (!payload.instanceId || !payload.exp) return { ok: false, error: "License missing fields" };
    if (String(payload.instanceId).trim() === "*") return { ok: false, error: "Wildcard licenses are not accepted" };
    return { ok: true, payload };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "License verify failed" };
  }
}

/** Push-relay token claims. kind "push" so it can never verify as a license (and vice versa). */
export type PushRelayTokenPayload = {
  v: 1;
  kind: "push";
  /** Mothership instance id (phinst_…). */
  iid: string;
  /** "trial" or "licensed" — informational for logs. */
  basis: "trial" | "licensed";
  iat: number;
  exp: number;
};

/** Max push-token lifetime; Motherships refresh before expiry. */
export const PUSH_TOKEN_MAX_TTL_SEC = 7 * 86400;
export const PUSH_TRIAL_DAYS = 30;
export const PUSH_GRACE_DAYS = 30;

export function signPushRelayToken(payload: PushRelayTokenPayload, privateKeyPem: string): string {
  const body = b64url(Buffer.from(JSON.stringify(payload), "utf8"));
  const sig = crypto.sign(null, Buffer.from(body, "utf8"), crypto.createPrivateKey(privateKeyPem));
  return `${body}.${b64url(sig)}`;
}

/**
 * Instance ids exactly as self-hosted Motherships generate them on first boot
 * (`phinst_` + 24 lowercase hex). Exact match, so case variants and longer aliases of
 * one id can't mint extra relay trials.
 */
export function isMothershipInstanceId(value: string): boolean {
  return /^phinst_[0-9a-f]{24}$/.test(value);
}

export function spinoffPromoCode(): string {
  return String(process.env.HOST_LICENSE_SPINOFF_PROMO || "OWNMS5").trim().toUpperCase();
}

export function referralCreditCents(): number {
  const n = Number(process.env.HOST_LICENSE_REFERRAL_CREDIT_CENTS || 300);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 300;
}

export function hostLicensePrivateKey(): string {
  const fromEnv = String(process.env.HOST_LICENSE_PRIVATE_KEY || "").trim();
  if (fromEnv) return fromEnv.replace(/\\n/g, "\n");
  const file = String(process.env.HOST_LICENSE_PRIVATE_KEY_FILE || "").trim();
  if (file) {
    try {
      return fs.readFileSync(file, "utf8").trim();
    } catch {
      return "";
    }
  }
  return "";
}

export function hostLicenseAnnualPriceId(): string {
  return String(process.env.STRIPE_PRICE_HOST_ANNUAL || "").trim();
}

export function isHostLicensePrice(priceId: string): boolean {
  const annual = hostLicenseAnnualPriceId();
  return Boolean(priceId && annual && priceId === annual);
}
