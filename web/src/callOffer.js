/**
 * Placing a call to a house phone: send the offer as soon as it can connect.
 *
 * Waiting for ICE gathering to finish cost 4 seconds of silence on nearly every
 * call, because one STUN or TURN address is usually unreachable from wherever the
 * caller is. Over 99 real calls every useful candidate was in within about a
 * second, most within 0.2 seconds. Anything later follows as call.ice.
 */

/** Send once an outside-reachable candidate is in and no other came for this long. */
const QUIET_MS = 250;
/** Send by then regardless: the same LAN may be all there is. */
const CAP_MS = 1000;

/** Host candidates only work on the same network. STUN and TURN ones work from outside. */
function reachableFromOutside(candidate) {
  const type = candidate.type || (String(candidate.candidate || "").match(/ typ (\w+)/) || [])[1];
  return type === "srflx" || type === "relay" || type === "prflx";
}

/**
 * Call before setLocalDescription(), which starts the candidates coming.
 * Resolves with why it stopped waiting: "complete", "quiet" or "cap".
 */
export function waitForUsableCandidates(pc, { quietMs = QUIET_MS, capMs = CAP_MS } = {}) {
  return new Promise((resolve) => {
    let reachable = false;
    let quiet = null;
    const finish = (reason) => {
      clearTimeout(cap);
      clearTimeout(quiet);
      pc.removeEventListener("icecandidate", onCandidate);
      pc.removeEventListener("icegatheringstatechange", onGathering);
      resolve(reason);
    };
    const onCandidate = (ev) => {
      if (!ev.candidate) return;
      reachable = reachable || reachableFromOutside(ev.candidate);
      if (!reachable) return;
      clearTimeout(quiet);
      quiet = setTimeout(finish, quietMs, "quiet");
    };
    const onGathering = () => {
      if (pc.iceGatheringState === "complete") finish("complete");
    };
    const cap = setTimeout(finish, capMs, "cap");
    pc.addEventListener("icecandidate", onCandidate);
    pc.addEventListener("icegatheringstatechange", onGathering);
  });
}
