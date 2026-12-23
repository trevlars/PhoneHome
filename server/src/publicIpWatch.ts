/**
 * Remote house phones are told one public IPv4 address for call audio. When the
 * ISP changes that address they still register and ring, but every call is silent
 * until their lines are synced again. That used to happen only at a server start.
 *
 * check() runs at start and then on a timer. The first check always syncs, public
 * address or not, and is retried until it works, for example when this server
 * came up before FreePBX after a power cut. After that only a changed address
 * syncs again. It must be seen twice in a row, so one odd DNS answer changes
 * nothing, and it waits until no call is up, because a sync can reload FreePBX.
 */
export type PublicIpWatch = {
  check: () => Promise<"unknown" | "same" | "confirming" | "busy" | "synced" | "failed">;
};

export function createPublicIpWatch(deps: {
  /** Public IPv4 remote phones should use now, or null when it cannot be looked up. */
  current: () => Promise<string | null>;
  callsUp: () => boolean;
  /** Sync every line. Resolves true only when all of them succeeded. */
  resync: (reason: string) => Promise<boolean>;
}): PublicIpWatch {
  /** Address of the last complete sync. undefined: none has completed yet. */
  let synced: string | null | undefined;
  let candidate: string | null = null;
  let attempted = false;
  let running = false;

  return {
    async check() {
      if (running) return "busy";
      running = true;
      try {
        const ip = await deps.current();
        const booting = synced === undefined;
        if (!booting) {
          if (!ip) return "unknown";
          if (ip === synced) {
            candidate = null;
            return "same";
          }
          if (candidate !== ip) {
            candidate = ip;
            return "confirming";
          }
        }
        // The first attempt does not wait: calls a crashed server left open in the
        // log would otherwise hold it up.
        if (attempted && deps.callsUp()) return "busy";
        attempted = true;
        if (!(await deps.resync(booting ? "boot reconcile" : "public IP changed"))) return "failed";
        synced = ip;
        candidate = null;
        return "synced";
      } finally {
        running = false;
      }
    },
  };
}
