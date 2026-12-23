/**
 * Mothership → PhoneHome control plane, for self-hosted (phinst_) Motherships.
 *
 * Contacts control only for push-relay tokens, when a push is about to be sent
 * (each token lasts about 7 days and is cached). The relay is free for every
 * Mothership. Requests carry the instance id only — nothing about families,
 * lines, or calls.
 */
import { ensureHostInstanceId } from "./instanceIdentity.js";
import { serviceUrls } from "./serviceUrls.js";

/** Token requests sit on the incoming-call path: fail fast and ring without the relay. */
const TOKEN_TIMEOUT_MS = 5_000;
const TOKEN_REFRESH_MARGIN_MS = 60 * 60 * 1000;
const ERROR_BACKOFF_MS = 10 * 60 * 1000;

let dataDirRef: string | null = null;
let pushToken: { token: string; expiresAtMs: number } | null = null;
let pushFailure: { atMs: number; status: number; reason: string } | null = null;
let pushInflight: Promise<string | null> | null = null;

export function configureControlPlane(dataDir: string): void {
  dataDirRef = dataDir;
}

async function postJson(
  base: string,
  pathname: string,
  body: Record<string, unknown>,
  timeoutMs: number
): Promise<{ status: number; json: Record<string, unknown> }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${base}${pathname}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: response.status, json };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Short-lived token the push relay accepts for this Mothership. Null when
 * hosted services are not configured or control can't be reached and no
 * cached token is still valid.
 */
export async function selfHostPushToken(nowMs = Date.now()): Promise<string | null> {
  if (pushToken && pushToken.expiresAtMs - nowMs > TOKEN_REFRESH_MARGIN_MS) return pushToken.token;
  const usable = pushToken && pushToken.expiresAtMs > nowMs ? pushToken.token : null;
  if (pushFailure && nowMs - pushFailure.atMs < ERROR_BACKOFF_MS) return usable;
  const refresh = pushInflight || startTokenRequest(usable);
  // A still-valid token rings now; the refresh finishes in the background.
  if (usable) {
    void refresh.catch(() => undefined);
    return usable;
  }
  return refresh;
}

function startTokenRequest(usable: string | null): Promise<string | null> {
  const base = serviceUrls().controlUrl;
  if (!base || !dataDirRef) return Promise.resolve(usable);
  const instanceId = ensureHostInstanceId(dataDirRef);
  pushInflight = (async () => {
    try {
      const { status, json } = await postJson(base, "/v1/push/token", { instanceId }, TOKEN_TIMEOUT_MS);
      const token = typeof json.token === "string" ? json.token : "";
      const expiresAtMs = Date.parse(String(json.expires_at || ""));
      if (status === 200 && token && Number.isFinite(expiresAtMs)) {
        pushToken = { token, expiresAtMs };
        pushFailure = null;
        return token;
      }
      pushFailure = { atMs: Date.now(), status, reason: String(json.error || `http-${status}`) };
      console.warn(`[push-relay] token unavailable (${pushFailure.reason})`);
      return usable;
    } catch (error) {
      pushFailure = {
        atMs: Date.now(),
        status: 0,
        reason: error instanceof Error ? error.message : String(error),
      };
      console.warn(`[push-relay] token request failed (${pushFailure.reason})`);
      return usable;
    } finally {
      pushInflight = null;
    }
  })();
  return pushInflight;
}

/** Forget the cached token and any backoff (the relay rejected the token). */
export function invalidateSelfHostPushToken(): void {
  pushToken = null;
  pushFailure = null;
}

/** Tests only. */
export function resetControlPlaneClientForTests(): void {
  dataDirRef = null;
  pushToken = null;
  pushFailure = null;
  pushInflight = null;
}
