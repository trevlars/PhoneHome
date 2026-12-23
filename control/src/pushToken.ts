import crypto from "node:crypto";
import fs from "node:fs";

/**
 * Push-relay token claims. The push gateway verifies these with the matching
 * Ed25519 public key; any registered Mothership gets one, free.
 */
export type PushRelayTokenPayload = {
  v: 1;
  kind: "push";
  /** Mothership instance id (phinst_…). */
  iid: string;
  iat: number;
  exp: number;
};

/** Max push-token lifetime; Motherships refresh before expiry. */
export const PUSH_TOKEN_MAX_TTL_SEC = 7 * 86400;

export function signPushRelayToken(payload: PushRelayTokenPayload, privateKeyPem: string): string {
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.sign(null, Buffer.from(body, "utf8"), crypto.createPrivateKey(privateKeyPem));
  return `${body}.${sig.toString("base64url")}`;
}

/**
 * Instance ids exactly as self-hosted Motherships generate them on first boot
 * (`phinst_` + 24 lowercase hex). Exact match, so case variants and longer
 * aliases of one id don't count as extra Motherships.
 */
export function isMothershipInstanceId(value: string): boolean {
  return /^phinst_[0-9a-f]{24}$/.test(value);
}

/**
 * Private key that signs push-relay tokens: PUSH_TOKEN_PRIVATE_KEY (PEM, `\n`
 * escapes allowed) or PUSH_TOKEN_PRIVATE_KEY_FILE. The older
 * HOST_LICENSE_PRIVATE_KEY / HOST_LICENSE_PRIVATE_KEY_FILE names are still read
 * so a control.env written before the license was removed keeps working; it is
 * the same key, so the gateway's public key does not change.
 */
export function pushTokenPrivateKey(): string {
  const names = [
    ["PUSH_TOKEN_PRIVATE_KEY", "PUSH_TOKEN_PRIVATE_KEY_FILE"],
    ["HOST_LICENSE_PRIVATE_KEY", "HOST_LICENSE_PRIVATE_KEY_FILE"],
  ] as const;
  for (const [inline, file] of names) {
    const fromEnv = String(process.env[inline] || "").trim();
    if (fromEnv) return fromEnv.replace(/\\n/g, "\n").trim();
    const keyPath = String(process.env[file] || "").trim();
    if (!keyPath) continue;
    try {
      const fromFile = fs.readFileSync(keyPath, "utf8").trim();
      if (fromFile) return fromFile;
    } catch {
      /* try the next name */
    }
  }
  return "";
}
