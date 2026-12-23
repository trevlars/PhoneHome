import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * This Mothership's instance id (`phinst_` + 24 hex), created on first boot.
 * It identifies the Mothership to the push relay and to peered Motherships.
 *
 * Stored in `DATA_DIR/host-license.json`. The file name dates from the paid host
 * license; it is kept so every existing Mothership keeps its id. Older files
 * also hold `trialStartedAt` and `licenseBlob`; nothing reads them any more and
 * they are left as they are.
 */
export const INSTANCE_ID_FILE = "host-license.json";

const cache = new Map<string, string>();

export function ensureHostInstanceId(dataDir: string): string {
  const cached = cache.get(dataDir);
  if (cached) return cached;
  const file = path.join(dataDir, INSTANCE_ID_FILE);
  let instanceId = "";
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { instanceId?: unknown };
    instanceId = typeof parsed.instanceId === "string" ? parsed.instanceId.trim() : "";
  } catch {
    /* missing or unreadable: create a new id below */
  }
  if (!instanceId) {
    instanceId = `phinst_${crypto.randomBytes(12).toString("hex")}`;
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ instanceId }, null, 2), "utf8");
  }
  cache.set(dataDir, instanceId);
  return instanceId;
}

/** Tests only. */
export function resetInstanceIdentityCacheForTests(): void {
  cache.clear();
}
