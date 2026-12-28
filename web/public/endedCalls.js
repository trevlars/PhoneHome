/**
 * Calls this device has already finished: declined, hung up, ended by the hub, or
 * answered on another device.
 *
 * An offer for one of them can still arrive after the end. While a call rings, the hub
 * re-sends its offer at 0.4, 1.2, 2.5 and 5 s and again when the app's socket says hello,
 * and a Decline only reaches the hub after that. A Decline made while the app is still
 * waking from its VoIP push is sent on the hub's welcome, and the hub delivers the pending
 * offer right after the welcome. On Dec 27-28 the hub sent Trevor's phone an offer 14 ms,
 * 210 ms and 367 ms before his Decline arrived. Taken as a new call, that offer was
 * reported to CallKit again: the phone rang for a call the hub had already logged as
 * missed, so nothing would ever end it.
 */

/** Recent enough to cover every late offer; call ids are never reused. */
export const ENDED_CALLS_KEPT = 64;

function key(callId) {
  return String(callId ?? "").trim();
}

export function createEndedCalls(limit = ENDED_CALLS_KEPT) {
  const ids = new Set();
  return {
    /** Returns false for a blank id. */
    remember(callId) {
      const id = key(callId);
      if (!id) return false;
      ids.delete(id);
      ids.add(id);
      while (ids.size > limit) ids.delete(ids.values().next().value);
      return true;
    },
    has(callId) {
      const id = key(callId);
      return Boolean(id) && ids.has(id);
    },
    get size() {
      return ids.size;
    },
  };
}

/**
 * Whether the system call UI is still ringing for `callId`, a call that already ended
 * here, judged from the native getCallState(). App builds through 1.0.2 report a VoIP push
 * that lands after the Decline to CallKit again, and their endCall() ends every live system
 * call: there only an unanswered incoming ring for exactly the active native call
 * qualifies, and never while another call or a group call is up. Builds whose endCall()
 * ends just the named call say so (endsByCallId) and list their live calls: any unanswered
 * incoming ring with this id qualifies, whatever else is up.
 */
export function isStaleNativeRing(
  callId,
  nativeState,
  { currentCallId = "", inGroup = false } = {}
) {
  const id = key(callId);
  if (!id || inGroup || !nativeState) return false;
  if (nativeState.endsByCallId && Array.isArray(nativeState.liveCalls)) {
    return nativeState.liveCalls.some(
      (call) => key(call?.callId) === id && !call.answered && !call.outgoing
    );
  }
  const current = key(currentCallId);
  if (current && current !== id) return false;
  if (key(nativeState.callId) !== id) return false;
  if (nativeState.answered || nativeState.isOutgoing) return false;
  return Boolean(nativeState.ringing || nativeState.systemHasCall);
}

/**
 * Whether an end (hub hangup, native End/Decline) names a different call than the one this
 * page is on. Ending the current call for it hung up and tore down the live call when a
 * stale ring next to it ended (Dec 28). Without both ids it counts as the current call's.
 */
export function isEndForOtherCall(endCallId, currentCallId) {
  const id = key(endCallId);
  const current = key(currentCallId);
  return Boolean(id && current && id !== current);
}
