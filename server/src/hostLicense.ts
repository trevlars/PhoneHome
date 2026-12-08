import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const HOST_LICENSE_TRIAL_DAYS = 30;
export const HOST_LICENSE_GRACE_DAYS = 30;
export const HOST_LICENSE_YEAR_DAYS = 365;
/** Start asking control for a renewed license this many days before expiry. */
export const HOST_LICENSE_RENEWAL_WINDOW_DAYS = 30;

/**
 * Ed25519 public key that verifies licenses signed by the PhoneHome control plane.
 * Public by design (verification only) — shipped in every package so paid
 * activation works without extra configuration. HOST_LICENSE_PUBLIC_KEY /
 * HOST_LICENSE_PUBLIC_KEY_FILE override it (lab / key rotation).
 */
export const DEFAULT_HOST_LICENSE_PUBLIC_KEY = [
  "-----BEGIN PUBLIC KEY-----",
  "MCowBQYDK2VwAyEAA5Yq99fIg46/OPu7nvn2eRSx2sDh7lgR4uioKoKFGH0=",
  "-----END PUBLIC KEY-----",
].join("\n");

export type HostLicenseKind = "trial" | "licensed";
/**
 * License state is informational. No state blocks calls, settings, invites,
 * analog phones, export, or account deletion. When a trial or license lapses,
 * the control plane stops issuing push-relay tokens, so closed iPhones stop
 * ringing in the background until the host renews; everything else keeps working.
 */
export type HostLicenseState = "trial" | "licensed" | "grace" | "expired";

export type HostLicenseStatus = {
  state: HostLicenseState;
  kind: HostLicenseKind | null;
  instanceId: string;
  expiresAt: string | null;
  daysLeft: number | null;
  graceDaysLeft: number | null;
  buyUrl: string;
  message: string;
  /** Shareable host referral code from signed license claims (`ref`), when licensed. */
  referralCode?: string | null;
};

type EntitlementFile = {
  instanceId: string;
  trialStartedAt: string;
  licenseBlob: string | null;
};

type LicensePayload = {
  v: 1;
  kind: "licensed";
  instanceId: string;
  email?: string;
  /** Shareable referral code embedded at issue time. */
  ref?: string;
  iat: number;
  exp: number;
};

function buyUrl(): string {
  return String(process.env.HOST_LICENSE_BUY_URL || "https://phonehome.pages.dev/buy.html").trim();
}

function publicKeyPem(): string {
  const fromEnv = String(process.env.HOST_LICENSE_PUBLIC_KEY || "").trim();
  if (fromEnv) return fromEnv.replace(/\\n/g, "\n");
  const file = String(process.env.HOST_LICENSE_PUBLIC_KEY_FILE || "").trim();
  if (file) {
    try {
      const fromFile = fs.readFileSync(file, "utf8").trim();
      if (fromFile) return fromFile;
    } catch {
      /* fall back to the built-in key */
    }
  }
  return DEFAULT_HOST_LICENSE_PUBLIC_KEY;
}

/**
 * When set, report "licensed" and hide license prompts. Never affects calling.
 * HOST_LICENSE_ENFORCE=0 (lab / CI), or a managed Mothership (MOTHERSHIP_INSTANCE_ID set),
 * which is billed by its hosting subscription instead of a host license.
 */
export function hostLicenseEnforcementDisabled(): boolean {
  if (String(process.env.MOTHERSHIP_INSTANCE_ID || "").trim()) return true;
  const raw = String(process.env.HOST_LICENSE_ENFORCE || "1").trim().toLowerCase();
  return raw === "0" || raw === "false" || raw === "off";
}

function entitlementPath(dataDir: string): string {
  return path.join(dataDir, "host-license.json");
}

function readEntitlement(dataDir: string): EntitlementFile | null {
  const file = entitlementPath(dataDir);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as EntitlementFile;
  } catch {
    return null;
  }
}

function writeEntitlement(dataDir: string, value: EntitlementFile): void {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(entitlementPath(dataDir), JSON.stringify(value, null, 2), "utf8");
}

export function ensureHostInstanceId(dataDir: string): string {
  const existing = readEntitlement(dataDir);
  if (existing?.instanceId) return existing.instanceId;
  const instanceId = `phinst_${crypto.randomBytes(12).toString("hex")}`;
  const now = new Date().toISOString();
  writeEntitlement(dataDir, {
    instanceId,
    trialStartedAt: now,
    licenseBlob: existing?.licenseBlob || null,
  });
  return instanceId;
}

export function ensureTrialStarted(dataDir: string): EntitlementFile {
  const existing = readEntitlement(dataDir);
  if (existing?.instanceId && existing.trialStartedAt) return existing;
  const instanceId = existing?.instanceId || `phinst_${crypto.randomBytes(12).toString("hex")}`;
  const trialStartedAt = existing?.trialStartedAt || new Date().toISOString();
  const next: EntitlementFile = {
    instanceId,
    trialStartedAt,
    licenseBlob: existing?.licenseBlob || null,
  };
  writeEntitlement(dataDir, next);
  return next;
}

/** Stored signed license for this Mothership (null during trial). */
export function readHostLicenseBlob(dataDir: string): string | null {
  const blob = readEntitlement(dataDir)?.licenseBlob;
  return blob && blob.trim() ? blob.trim() : null;
}

/**
 * Stored license only while it verifies for this instance — null during the trial or for a
 * rejected blob (e.g. a pre-upgrade "*" license), so control never sees a license it would refuse.
 */
export function readVerifiedHostLicenseBlob(dataDir: string): string | null {
  const stored = readHostLicenseBlob(dataDir);
  return stored && verifyForThisInstance(dataDir, stored).ok ? stored : null;
}

/** HAOS / Docker: paste license in options → env or `host-license.blob` file. */
export function bootstrapHostLicenseFromEnv(dataDir: string): void {
  ensureTrialStarted(dataDir);
  const fromEnv = String(process.env.HOST_LICENSE_BLOB || "").trim();
  const blobPath = path.join(dataDir, "host-license.blob");
  let blob = fromEnv;
  if (!blob && fs.existsSync(blobPath)) {
    try {
      blob = fs.readFileSync(blobPath, "utf8").trim();
    } catch {
      blob = "";
    }
  }
  if (!blob) return;
  // Never downgrade: an add-on option pasted last year must not replace a renewal fetched since.
  const result = installRenewedHostLicense(dataDir, blob);
  if (!result.ok) {
    console.warn(`[host-license] bootstrap activate failed: ${result.error}`);
  }
}

function b64url(buf: Buffer): string {
  return buf.toString("base64url");
}

function fromB64url(s: string): Buffer {
  return Buffer.from(s, "base64url");
}

/** Sign a license payload (control plane). Requires HOST_LICENSE_PRIVATE_KEY PEM. */
export function signHostLicense(payload: LicensePayload, privateKeyPem: string): string {
  const body = b64url(Buffer.from(JSON.stringify(payload), "utf8"));
  const key = crypto.createPrivateKey(privateKeyPem);
  const sig = crypto.sign(null, Buffer.from(body, "utf8"), key);
  return `${body}.${b64url(sig)}`;
}

export function verifyHostLicenseBlob(
  blob: string,
  publicKeyPem: string
): { ok: true; payload: LicensePayload } | { ok: false; error: string } {
  const parts = blob.trim().split(".");
  if (parts.length !== 2) return { ok: false, error: "Invalid license format" };
  const [body, sigB64] = parts;
  if (!body || !sigB64) return { ok: false, error: "Invalid license format" };
  try {
    const key = crypto.createPublicKey(publicKeyPem);
    const good = crypto.verify(null, Buffer.from(body, "utf8"), key, fromB64url(sigB64));
    if (!good) return { ok: false, error: "License signature invalid" };
    const payload = JSON.parse(fromB64url(body).toString("utf8")) as LicensePayload;
    // kind "licensed" only — push-relay tokens share the signing key but use kind "push".
    if (payload.v !== 1 || payload.kind !== "licensed") {
      return { ok: false, error: "Unsupported license version" };
    }
    if (!payload.instanceId || !payload.exp) return { ok: false, error: "License missing fields" };
    if (String(payload.instanceId).trim() === "*") {
      return { ok: false, error: "Wildcard licenses are not accepted — use a license issued for this Mothership" };
    }
    return { ok: true, payload };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "License verify failed" };
  }
}

/** Verify a blob against this Mothership's key and instance id. */
function verifyForThisInstance(
  dataDir: string,
  blob: string
): { ok: true; payload: LicensePayload; ent: EntitlementFile } | { ok: false; error: string } {
  const verified = verifyHostLicenseBlob(blob, publicKeyPem());
  if (!verified.ok) return verified;
  const ent = ensureTrialStarted(dataDir);
  if (verified.payload.instanceId !== ent.instanceId) {
    return {
      ok: false,
      error: `License is for instance ${verified.payload.instanceId}, this mothership is ${ent.instanceId}`,
    };
  }
  return { ok: true, payload: verified.payload, ent };
}

export function activateHostLicense(
  dataDir: string,
  blob: string
): { ok: true; status: HostLicenseStatus } | { ok: false; error: string } {
  const checked = verifyForThisInstance(dataDir, blob);
  if (!checked.ok) return checked;
  writeEntitlement(dataDir, { ...checked.ent, licenseBlob: blob.trim() });
  return { ok: true, status: getHostLicenseStatus(dataDir) };
}

/** Expiry (unix seconds) of the stored license when it verifies for this instance. */
function storedLicenseExp(dataDir: string): number | null {
  const stored = readHostLicenseBlob(dataDir);
  if (!stored) return null;
  const checked = verifyForThisInstance(dataDir, stored);
  return checked.ok ? checked.payload.exp : null;
}

/**
 * Install a renewed license (from control or a bootstrap option) only when it
 * verifies for this instance and expires later than the stored one.
 */
export function installRenewedHostLicense(
  dataDir: string,
  blob: string
): { ok: true; changed: boolean; status: HostLicenseStatus } | { ok: false; error: string } {
  const checked = verifyForThisInstance(dataDir, blob);
  if (!checked.ok) return checked;
  const currentExp = storedLicenseExp(dataDir);
  if (currentExp !== null && checked.payload.exp <= currentExp) {
    return { ok: true, changed: false, status: getHostLicenseStatus(dataDir) };
  }
  writeEntitlement(dataDir, { ...checked.ent, licenseBlob: blob.trim() });
  return { ok: true, changed: true, status: getHostLicenseStatus(dataDir) };
}

/**
 * True when a paid license is within the renewal window, in grace, or expired —
 * the only times the Mothership asks control for a renewed license.
 */
export function hostLicenseRenewalDue(status: HostLicenseStatus): boolean {
  if (status.kind !== "licensed") return false;
  if (status.state === "grace" || status.state === "expired") return true;
  return status.daysLeft !== null && status.daysLeft <= HOST_LICENSE_RENEWAL_WINDOW_DAYS;
}

function daysBetween(fromMs: number, toMs: number): number {
  return Math.ceil((toMs - fromMs) / (86400 * 1000));
}

export function getHostLicenseStatus(dataDir: string, nowMs = Date.now()): HostLicenseStatus {
  if (hostLicenseEnforcementDisabled()) {
    const instanceId = ensureHostInstanceId(dataDir);
    return {
      state: "licensed",
      kind: "licensed",
      instanceId,
      expiresAt: null,
      daysLeft: null,
      graceDaysLeft: null,
      buyUrl: buyUrl(),
      message: "Host license prompts disabled (lab)",
      referralCode: null,
    };
  }

  const ent = ensureTrialStarted(dataDir);
  const pem = publicKeyPem();
  const buy = buyUrl();

  if (ent.licenseBlob && pem) {
    const verified = verifyHostLicenseBlob(ent.licenseBlob, pem);
    if (verified.ok && verified.payload.instanceId === ent.instanceId) {
      const expMs = verified.payload.exp * 1000;
      const graceEnd = expMs + HOST_LICENSE_GRACE_DAYS * 86400 * 1000;
      const referralCode = verified.payload.ref ? String(verified.payload.ref) : null;
      if (nowMs < expMs) {
        return {
          state: "licensed",
          kind: "licensed",
          instanceId: ent.instanceId,
          expiresAt: new Date(expMs).toISOString(),
          daysLeft: Math.max(0, daysBetween(nowMs, expMs)),
          graceDaysLeft: null,
          buyUrl: buy,
          message: "Host license active",
          referralCode,
        };
      }
      if (nowMs < graceEnd) {
        const graceDaysLeft = Math.max(0, daysBetween(nowMs, graceEnd));
        return {
          state: "grace",
          kind: "licensed",
          instanceId: ent.instanceId,
          expiresAt: new Date(expMs).toISOString(),
          daysLeft: 0,
          graceDaysLeft,
          buyUrl: buy,
          message: `Grace period — background ringing stays on for ${graceDaysLeft} more day(s). Calls keep working either way.`,
          referralCode,
        };
      }
      return {
        state: "expired",
        kind: "licensed",
        instanceId: ent.instanceId,
        expiresAt: new Date(expMs).toISOString(),
        daysLeft: 0,
        graceDaysLeft: 0,
        buyUrl: buy,
        message:
          "License expired — calls, house phones, and settings keep working. Background ringing on closed iPhones is off.",
        referralCode,
      };
    }
  }

  const trialStart = Date.parse(ent.trialStartedAt);
  const trialEnd = trialStart + HOST_LICENSE_TRIAL_DAYS * 86400 * 1000;
  if (Number.isFinite(trialStart) && nowMs < trialEnd) {
    return {
      state: "trial",
      kind: "trial",
      instanceId: ent.instanceId,
      expiresAt: new Date(trialEnd).toISOString(),
      daysLeft: Math.max(0, daysBetween(nowMs, trialEnd)),
      graceDaysLeft: null,
      buyUrl: buy,
      message: `Trial — ${Math.max(0, daysBetween(nowMs, trialEnd))} days left`,
      referralCode: null,
    };
  }

  return {
    state: "expired",
    kind: "trial",
    instanceId: ent.instanceId,
    expiresAt: Number.isFinite(trialEnd) ? new Date(trialEnd).toISOString() : null,
    daysLeft: 0,
    graceDaysLeft: 0,
    buyUrl: buy,
    message:
      "Trial ended — calls, house phones, and settings keep working. Background ringing on closed iPhones needs a host license.",
    referralCode: null,
  };
}

export function issueAnnualLicensePayload(opts: {
  instanceId: string;
  email?: string;
  nowMs?: number;
  extendFromExpMs?: number | null;
}): LicensePayload {
  const nowMs = opts.nowMs ?? Date.now();
  const iat = Math.floor(nowMs / 1000);
  const base = opts.extendFromExpMs && opts.extendFromExpMs > nowMs ? opts.extendFromExpMs : nowMs;
  const exp = Math.floor(base / 1000) + HOST_LICENSE_YEAR_DAYS * 86400;
  return {
    v: 1,
    kind: "licensed",
    instanceId: opts.instanceId,
    email: opts.email,
    iat,
    exp,
  };
}
