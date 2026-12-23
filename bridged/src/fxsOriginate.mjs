/**
 * Originate PJSIP/HT801 legs for PhoneHome bridged.
 *
 * NEVER call channel.answer() here — each call topology answers only after its
 * media mix is ready (see analogMedia.answerChannelsAfterBridgeJoin).
 */
import { randomUUID } from "node:crypto";

/**
 * @param {object} deps
 * @param {import("ari-client").Client} deps.client
 * @param {{ closed?: boolean, destChannel?: import("ari-client").Channel | null, bindChannel: (ch: import("ari-client").Channel) => void }} deps.session
 * @param {string} deps.sipExtension
 * @param {string} deps.callerId
 * @param {string} deps.ariApp
 * @param {(ext: string) => string} deps.sipEndpoint e.g. PJSIP/2001
 * @param {(channelId: string, timeoutMs: number) => Promise<import("ari-client").Channel>} deps.waitForSipLeg
 * @param {number} deps.ringTimeoutMs
 * @returns {Promise<import("ari-client").Channel>}
 */
export async function originateFxsPeerWaitPickup(deps) {
  const {
    client,
    session,
    sipExtension,
    callerId,
    ariApp,
    sipEndpoint,
    waitForSipLeg,
    ringTimeoutMs,
  } = deps;
  const endpoint = sipEndpoint(sipExtension);
  console.log(`[bridged] originate ${endpoint} callerId=${callerId || ""}`);
  const ringSec = Math.max(15, Math.round(ringTimeoutMs / 1000));
  // Choose the channel id and listen before ringing. Events and this request use
  // separate connections, so a phone that answers (or is busy) at once could be
  // reported before originate() returned. That pickup was dropped as "unmatched",
  // and the caller heard ringing until the timeout.
  // 32 hex characters: FreePBX's call-record tables (cdr, cel) cap uniqueid and
  // linkedid at 32, and a UUID's 36 made every record of these calls fail.
  const channelId = randomUUID().replaceAll("-", "");
  const pickup = waitForSipLeg(channelId, ringTimeoutMs);
  // originate() may fail first. Its error is the one to report.
  pickup.catch(() => {});
  const dest = await client.channels.originate({
    channelId,
    endpoint,
    app: ariApp,
    appArgs: "sip-leg",
    callerId: callerId || '"PhoneHome" <0000>',
    timeout: ringSec,
  });
  if (session.closed) {
    // The caller hung up while Asterisk was creating this call, so close() had no
    // channel to end and the phone would ring on.
    await dest.hangup().catch(() => {});
    throw new Error("caller hung up before the phone rang");
  }
  session.destChannel = dest;
  session.bindChannel(dest);
  return (await pickup) || dest;
}

/**
 * Adapters refuse calls for 1–2 s after a hangup, and while the handset is off the
 * hook. Ring again after a refusal, so a quick redial gets through. A phone that
 * rang and then stopped is never rung again.
 *
 * session.ringRetry is true meanwhile. It keeps the refused channel's own end from
 * closing the call, and a caller's hangup clears it to stop the retries.
 *
 * @param {{ closed?: boolean, ringRetry?: boolean, destChannel?: import("ari-client").Channel | null }} session
 * @param {() => Promise<import("ari-client").Channel>} ring
 */
export async function ringWithRetry(session, ring, { attempts = 3, refusedMs = 1000, waitMs = 1000 } = {}) {
  session.ringRetry = true;
  try {
    for (let attempt = 1; ; attempt++) {
      const startedAt = Date.now();
      try {
        if (session.closed) throw new Error("caller hung up before the phone rang");
        return await ring();
      } catch (e) {
        const msg = String(e?.message || e);
        const refused =
          Date.now() - startedAt < refusedMs &&
          /destroyed|hung up before answer|busy|unavailable|congest/i.test(msg);
        console.warn(`[bridged] originate attempt ${attempt} failed:`, msg);
        await session.destChannel?.hangup().catch(() => {});
        session.destChannel = null;
        if (!refused || attempt === attempts) throw e;
        if (session.ringRetry) await new Promise((r) => setTimeout(r, waitMs * attempt));
        if (session.closed || !session.ringRetry) throw e;
        console.log(`[bridged] originate retry ${attempt + 1}/${attempts}`);
      }
    }
  } finally {
    session.ringRetry = false;
  }
}
