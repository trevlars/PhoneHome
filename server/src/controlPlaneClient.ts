/**
 * Mothership → PhoneHome control plane, for self-hosted (phinst_) Motherships.
 *
 * Contacts control only for:
 *   - push-relay tokens, when a push is about to be sent (cached ~7 days)
 *   - renewed licenses, when a paid license is within 30 days of expiry,
 *     in grace, or expired (at most once a day), or when the operator asks
 *   - billing-portal links, when the operator taps "Manage billing"
 * Requests carry the instance id and, when present, this Mothership's signed
 * license — nothing about families, lines, or calls.
 */
import {
  ensureTrialStarted,
  getHostLicenseStatus,
  hostLicenseEnforcementDisabled,
  hostLicenseRenewalDue,
  installRenewedHostLicense,
  readVerifiedHostLicenseBlob,
  type HostLicenseStatus,
} from "./hostLicense.js";
import { serviceUrls } from "./serviceUrls.js";

const REQUEST_TIMEOUT_MS = 15_000;
/** Token requests sit on the incoming-call path: fail fast and ring without the relay. */
const TOKEN_TIMEOUT_MS = 5_000;
const TOKEN_REFRESH_MARGIN_MS = 60 * 60 * 1000;
const NOT_ENTITLED_BACKOFF_MS = 6 * 60 * 60 * 1000;
const ERROR_BACKOFF_MS = 10 * 60 * 1000;
const RENEWAL_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const RENEWAL_TIMER_MS = 6 * 60 * 60 * 1000;

let dataDirRef: string | null = null;
let pushToken: { token: string; expiresAtMs: number; kind: string } | null = null;
let pushFailure: { atMs: number; status: number; reason: string } | null = null;
let pushInflight: Promise<string | null> | null = null;
/** When control says the trial or license stops covering the relay (from 200 and 402 replies). */
let relayEntitlementEndMs: number | null = null;
let lastRenewalCheckMs = 0;
let renewalTimer: NodeJS.Timeout | null = null;

export function configureControlPlane(dataDir: string): void {
  dataDirRef = dataDir;
}

function controlUrl(): string | null {
  return serviceUrls().controlUrl;
}

async function postJson(
  base: string,
  pathname: string,
  body: Record<string, unknown>,
  timeoutMs = REQUEST_TIMEOUT_MS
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

function identity(): { instanceId: string; license: string | null } | null {
  if (!dataDirRef) return null;
  const ent = ensureTrialStarted(dataDirRef);
  return { instanceId: ent.instanceId, license: readVerifiedHostLicenseBlob(dataDirRef) };
}

/**
 * Short-lived token the push relay accepts for this Mothership. Null when
 * hosted services are not configured or the trial/license no longer covers push.
 */
export async function selfHostPushToken(nowMs = Date.now()): Promise<string | null> {
  if (pushToken && pushToken.expiresAtMs - nowMs > TOKEN_REFRESH_MARGIN_MS) return pushToken.token;
  const usable = pushToken && pushToken.expiresAtMs > nowMs ? pushToken.token : null;
  if (pushFailure) {
    const backoff = pushFailure.status === 402 ? NOT_ENTITLED_BACKOFF_MS : ERROR_BACKOFF_MS;
    if (nowMs - pushFailure.atMs < backoff) return usable;
  }
  const refresh = pushInflight || startTokenRequest(usable);
  // A still-valid token rings now; the refresh finishes in the background.
  if (usable) {
    void refresh.catch(() => undefined);
    return usable;
  }
  return refresh;
}

function startTokenRequest(usable: string | null): Promise<string | null> {
  const base = controlUrl();
  const who = identity();
  if (!base || !who) return Promise.resolve(usable);
  pushInflight = (async () => {
    try {
      const { status, json } = await postJson(
        base,
        "/v1/push/token",
        { instanceId: who.instanceId, license: who.license },
        TOKEN_TIMEOUT_MS
      );
      const token = typeof json.token === "string" ? json.token : "";
      const expiresAtMs = Date.parse(String(json.expires_at || ""));
      const entitlementEndMs = Date.parse(String(json.entitlement_end || ""));
      if (Number.isFinite(entitlementEndMs)) relayEntitlementEndMs = entitlementEndMs;
      if (status === 200 && token && Number.isFinite(expiresAtMs)) {
        pushToken = { token, expiresAtMs, kind: String(json.kind || "") };
        pushFailure = null;
        return token;
      }
      pushFailure = { atMs: Date.now(), status, reason: String(json.error || `http-${status}`) };
      if (status === 402) pushToken = null;
      console.warn(`[push-relay] token unavailable (${pushFailure.reason})`);
      return status === 402 ? null : usable;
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

/**
 * Forget the cached token and any not-entitled backoff — the relay rejected the token,
 * or a license was just activated/renewed and the next push should ask control again.
 */
export function invalidateSelfHostPushToken(): void {
  pushToken = null;
  pushFailure = null;
}

export function selfHostPushRelayState(nowMs = Date.now()): {
  configured: boolean;
  tokenKind: string | null;
  tokenExpiresAt: string | null;
  entitlementEnd: string | null;
  lastError: string | null;
} {
  const live = pushToken && pushToken.expiresAtMs > nowMs ? pushToken : null;
  return {
    configured: Boolean(controlUrl() && serviceUrls().pushGatewayUrl),
    tokenKind: live?.kind || null,
    tokenExpiresAt: live ? new Date(live.expiresAtMs).toISOString() : null,
    entitlementEnd: relayEntitlementEndMs ? new Date(relayEntitlementEndMs).toISOString() : null,
    lastError: pushFailure?.reason || null,
  };
}

export type RenewalCheckResult = {
  checked: boolean;
  changed: boolean;
  status: HostLicenseStatus | null;
  error?: string;
};

/**
 * Ask control for a newer signed license. Without `force`, runs only when a
 * renewal is due and at most once a day.
 */
export async function checkForRenewedLicense(opts: { force?: boolean } = {}): Promise<RenewalCheckResult> {
  if (!dataDirRef || hostLicenseEnforcementDisabled()) {
    return { checked: false, changed: false, status: null, error: "License checks are disabled on this Mothership" };
  }
  const status = getHostLicenseStatus(dataDirRef);
  const who = identity();
  if (!who?.license) {
    return { checked: false, changed: false, status, error: "No paid license on this Mothership yet" };
  }
  const now = Date.now();
  if (!opts.force) {
    if (!hostLicenseRenewalDue(status)) return { checked: false, changed: false, status };
    if (now - lastRenewalCheckMs < RENEWAL_CHECK_INTERVAL_MS) return { checked: false, changed: false, status };
  }
  const base = controlUrl();
  if (!base) {
    return {
      checked: false,
      changed: false,
      status,
      error: "This Mothership has no control-plane URL configured, so renewals can't be fetched automatically",
    };
  }
  lastRenewalCheckMs = now;
  try {
    const { status: http, json } = await postJson(base, "/v1/host-license/latest", {
      instanceId: who.instanceId,
      license: who.license,
    });
    if (http !== 200) {
      return { checked: true, changed: false, status, error: String(json.error || `Renewal check failed (${http})`) };
    }
    const renewed = typeof json.license === "string" ? json.license : "";
    if (!renewed) return { checked: true, changed: false, status };
    const installed = installRenewedHostLicense(dataDirRef, renewed);
    if (!installed.ok) return { checked: true, changed: false, status, error: installed.error };
    if (installed.changed) {
      invalidateSelfHostPushToken();
      console.log(`[host-license] renewed license installed (expires ${installed.status.expiresAt})`);
    }
    return { checked: true, changed: installed.changed, status: installed.status };
  } catch (error) {
    return {
      checked: true,
      changed: false,
      status,
      error: error instanceof Error ? error.message : "Renewal check failed",
    };
  }
}

/** Background renewal checks (cheap no-ops unless a renewal is due). */
export function startRenewalChecks(): void {
  if (renewalTimer) return;
  const run = () => {
    void checkForRenewedLicense().catch(() => undefined);
  };
  setTimeout(run, 60_000).unref();
  renewalTimer = setInterval(run, RENEWAL_TIMER_MS);
  renewalTimer.unref();
}

/** Stripe customer-portal link (cancel, card, invoices) for this Mothership's license. */
export async function billingPortalUrl(returnUrl: string | null): Promise<{ url: string } | { error: string; status: number }> {
  const base = controlUrl();
  const who = identity();
  if (!base) return { error: "This Mothership has no control-plane URL configured", status: 503 };
  if (!who?.license) return { error: "No paid license on this Mothership", status: 404 };
  try {
    const { status, json } = await postJson(base, "/v1/host-license/portal", {
      instanceId: who.instanceId,
      license: who.license,
      returnUrl: returnUrl || undefined,
    });
    const url = typeof json.url === "string" ? json.url : "";
    if (status === 200 && /^https:\/\//i.test(url)) return { url };
    return { error: String(json.error || `Billing portal unavailable (${status})`), status: status || 502 };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Billing portal unavailable", status: 502 };
  }
}

/** Tests only. */
export function resetControlPlaneClientForTests(): void {
  dataDirRef = null;
  pushToken = null;
  pushFailure = null;
  pushInflight = null;
  relayEntitlementEndMs = null;
  lastRenewalCheckMs = 0;
}
