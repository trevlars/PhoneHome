/**
 * End-to-end encryption for push payload contents.
 *
 * Each app install generates a random 32-byte key, keeps it in the device
 * Keychain, and registers it with its own Mothership over the signed-in HTTPS
 * session alongside the push token. Pushes then carry only the call id plus
 * AES-256-GCM ciphertext of caller name, handle, and line ids, so the push
 * relay, Apple, and Google never see who is calling whom.
 *
 * Wire format (v1): enc = base64url(nonce[12] || ciphertext || tag[16]),
 * AAD = UTF-8 call id (voicemail id for voicemail alerts), kid = first 16 hex
 * chars of SHA-256(key). Matches CryptoKit AES.GCM.SealedBox(combined:).
 *
 * Devices that never registered a key (older app builds) get ids for call
 * routing but a generic caller name — never cleartext names.
 */
import crypto from "node:crypto";

export const PUSH_CRYPTO_VERSION = 1 as const;
/** Shown by devices that cannot decrypt (and in alert text, which the OS displays as-is). */
export const GENERIC_PUSH_CALLER = "PhoneHome";

export type PushKey = { kid: string; key: Buffer };

export type SealedPushFields = { v: typeof PUSH_CRYPTO_VERSION; kid: string; enc: string };

export function pushKeyId(key: Buffer): string {
  return crypto.createHash("sha256").update(key).digest("hex").slice(0, 16);
}

/** Accept base64 or base64url of exactly 32 bytes. */
export function parsePushKey(raw: unknown): PushKey | null {
  const text = String(raw ?? "").trim();
  if (!text || text.length > 64) return null;
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) return null;
  const key = Buffer.from(text.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  if (key.length !== 32) return null;
  return { kid: pushKeyId(key), key };
}

export function sealPushFields(
  key: PushKey,
  aad: string,
  fields: Record<string, string | number>
): SealedPushFields {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key.key, nonce);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify(fields), "utf8")),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return {
    v: PUSH_CRYPTO_VERSION,
    kid: key.kid,
    enc: Buffer.concat([nonce, ciphertext, tag]).toString("base64url"),
  };
}

/** Inverse of sealPushFields (tests; mirrors what the iOS app does). */
export function openPushFields(key: PushKey, aad: string, enc: string): Record<string, unknown> {
  const raw = Buffer.from(enc, "base64url");
  if (raw.length < 12 + 16) throw new Error("ciphertext too short");
  const nonce = raw.subarray(0, 12);
  const tag = raw.subarray(raw.length - 16);
  const ciphertext = raw.subarray(12, raw.length - 16);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key.key, nonce);
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(plain.toString("utf8")) as Record<string, unknown>;
}

type CallFields = {
  callId: string;
  handle: string;
  callerName: string;
  fromLineId: string;
  toLineId: string;
};

/**
 * Incoming-call push payload for one device. With a key: call id + ciphertext
 * only. Without: routing ids kept (older apps need them to answer), name generic.
 */
export function callPushPayload(fields: CallFields, key: PushKey | null): {
  callId: string;
  handle?: string;
  callerName?: string;
  fromLineId?: string;
  toLineId?: string;
  v?: typeof PUSH_CRYPTO_VERSION;
  kid?: string;
  enc?: string;
} {
  if (key) {
    return {
      callId: fields.callId,
      ...sealPushFields(key, fields.callId, {
        handle: fields.handle,
        callerName: fields.callerName,
        fromLineId: fields.fromLineId,
        toLineId: fields.toLineId,
      }),
    };
  }
  return {
    callId: fields.callId,
    handle: fields.handle,
    callerName: GENERIC_PUSH_CALLER,
    fromLineId: fields.fromLineId,
    toLineId: fields.toLineId,
  };
}
