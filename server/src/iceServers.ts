export type IceServer = { urls: string | string[]; username?: string; credential?: string };

const list = (value: string | undefined): string[] =>
  (value || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

/**
 * STUN/TURN servers for one device.
 *
 * TURN credentials let their holder relay traffic through this network, so they
 * go only to signed-in devices. Everyone else gets public STUN. /api/ice used to
 * hand them to anyone who asked.
 *
 * TURN_LAN_URLS avoids a router hairpin when both phones are home but host↔host
 * ICE fails (iOS local-network permission, AP quirks). It is safe to advertise
 * next to the public TURN. There is no default: a wrong LAN TURN leaves ICE stuck
 * in "checking", which is a silent call on home Wi-Fi.
 */
export function iceServers(
  env: Record<string, string | undefined>,
  { signedIn }: { signedIn: boolean }
): IceServer[] {
  const servers: IceServer[] = [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
  ];
  const urls = [...new Set([...list(env.TURN_URLS), ...list(env.TURN_LAN_URLS)])].flatMap((u) =>
    // TCP fallback when UDP TURN is blocked (cellular / strict Wi‑Fi).
    u.startsWith("turn:") && !u.includes("?transport=") ? [u, `${u}?transport=tcp`] : [u]
  );
  if (signedIn && urls.length && env.TURN_USERNAME && env.TURN_CREDENTIAL) {
    servers.push({
      urls: [...new Set(urls)],
      username: env.TURN_USERNAME,
      credential: env.TURN_CREDENTIAL,
    });
  }
  return servers;
}
