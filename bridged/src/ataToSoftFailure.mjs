/**
 * What the house phone gets when its call to an app fails before the app answered.
 * startAtaToSoftphone's catch runs the path chosen here on the handset's own channel:
 *   "voicemail"        nobody answered: the callee's greeting and a message (runNoAnswerDeposit)
 *   "unavailable"      Quiet Time, limits, busy, app unreachable: playUnavailablePrompt
 *   "offline-ata"      the house phone side failed: "That phone is offline right now…"
 *   "cannot-complete"  anything else: sound:cannot-complete-as-dialed
 */

/** The bridge's own ring timeout for the app leg. isNoAnswerFailure() matches it. */
export const SOFTPHONE_NO_ANSWER = "No answer from softphone";

/** A failure that means nobody answered: the bridge's ring timers in either direction. */
export function isNoAnswerFailure(errText) {
  return /No answer from (ATA|softphone)/i.test(String(errText || ""));
}

const NO_ANSWER_REASONS = new Set(["no-answer", "declined"]);

/**
 * The app's call.hangup that arrives before it answered. The hub turns every callee hangup
 * while ringing into a no-answer (reason "no-answer"; with the v1 call lifecycle also
 * terminalReason "no-answer" and terminalOutcome "missed"): the person declined, or the app
 * gave up. That is an unanswered call, so it takes the voicemail path like the ring running
 * out. As a bare "remote hangup" it got the failure prompt: the handset was answered with
 * "your call cannot be completed as dialed".
 */
export function isNoAnswerHangup(msg) {
  if (msg?.type !== "call.hangup") return false;
  const said = (value) => String(value ?? "").trim().toLowerCase();
  return (
    NO_ANSWER_REASONS.has(said(msg.reason)) ||
    NO_ANSWER_REASONS.has(said(msg.terminalReason)) ||
    said(msg.terminalOutcome) === "missed"
  );
}

/** What the app leg rejects with when the app hangs up before answering. */
export function hangupBeforeAnswerError(msg) {
  return new Error(isNoAnswerHangup(msg) ? SOFTPHONE_NO_ANSWER : "remote hangup");
}

/**
 * `err` is what the app leg rejected with (a call.rejected carries `body`).
 * `hasLines`: both line ids are known, which the voicemail deposit needs.
 */
export function ataToSoftFailurePath(err, { hasLines = true } = {}) {
  const body = err?.body || { reason: err?.message };
  const errText = String(body.reason || err?.message || "");
  const offlineAta = /Allocation failed|invalid URI|not registered|unreachable|offline/i.test(
    errText
  );
  const offlineSoft =
    body.voice === "offline" ||
    /isn.?t reachable|not reachable|open PhoneHome|landline is offline|Analog phone didn/i.test(
      errText
    );
  const policy =
    body.voice ||
    /quiet|pause|timeout|Bedtime|School|talk time|not available|approved|busy|another call/i.test(
      errText
    );
  let path = "cannot-complete";
  if (isNoAnswerFailure(errText) && hasLines) path = "voicemail";
  else if (policy || offlineSoft) path = "unavailable";
  else if (offlineAta) path = "offline-ata";
  return { path, body };
}
