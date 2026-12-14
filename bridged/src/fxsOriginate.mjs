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
 * @param {{ destChannel?: import("ari-client").Channel | null, bindChannel: (ch: import("ari-client").Channel) => void }} deps.session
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
  const channelId = randomUUID();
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
  session.destChannel = dest;
  session.bindChannel(dest);
  return (await pickup) || dest;
}
