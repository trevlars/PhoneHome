/**
 * Where this Mothership reaches PhoneHome's hosted services.
 *
 *   PHONEHOME_CONTROL_URL   control plane (license renewals, push-relay tokens,
 *                           billing portal). Falls back to CONTROL_PLANE_URL.
 *   PUSH_GATEWAY_URL        push relay that rings closed iPhones.
 *
 * Release builds bake defaults into dist/service-urls.json (written by
 * scripts/write-service-urls.mjs from the same env names at build time), so
 * the public source never hard-codes a host. Env always wins over the file.
 */
import fs from "node:fs";

export type ServiceUrls = {
  controlUrl: string | null;
  pushGatewayUrl: string | null;
};

let baked: Partial<ServiceUrls> | null = null;

function readBakedFile(): Partial<ServiceUrls> {
  if (baked) return baked;
  baked = {};
  try {
    const file = new URL("./service-urls.json", import.meta.url);
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<ServiceUrls>;
      baked = {
        controlUrl: typeof parsed.controlUrl === "string" ? parsed.controlUrl : null,
        pushGatewayUrl: typeof parsed.pushGatewayUrl === "string" ? parsed.pushGatewayUrl : null,
      };
    }
  } catch {
    baked = {};
  }
  return baked;
}

/** HTTPS only in production; http allowed for local development. */
export function normalizeServiceUrl(raw: unknown): string | null {
  const value = String(raw || "").trim().replace(/\/+$/, "");
  if (!value) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol === "https:") return value;
  if (parsed.protocol === "http:" && process.env.NODE_ENV !== "production") return value;
  return null;
}

/** Empty or one of these disables a hosted service even when release builds baked a host. */
const SERVICE_OFF = /^(?:|off|none|disabled?|false|0)$/i;

/**
 * Env wins whenever the variable is present: a URL uses it, empty/"off" turns the service
 * off, and an invalid value fails closed (never falls back to the baked host).
 */
function resolveServiceUrl(envKeys: string[], baked: unknown): string | null {
  const present = envKeys.filter((key) => process.env[key] !== undefined);
  if (!present.length) return normalizeServiceUrl(baked);
  for (const key of present) {
    const raw = String(process.env[key]).trim();
    if (!SERVICE_OFF.test(raw)) return normalizeServiceUrl(raw);
  }
  return null;
}

export function serviceUrls(): ServiceUrls {
  const file = readBakedFile();
  return {
    controlUrl: resolveServiceUrl(["PHONEHOME_CONTROL_URL", "CONTROL_PLANE_URL"], file.controlUrl),
    pushGatewayUrl: resolveServiceUrl(["PUSH_GATEWAY_URL"], file.pushGatewayUrl),
  };
}

/** Tests only. */
export function resetServiceUrlsCacheForTests(): void {
  baked = null;
}
