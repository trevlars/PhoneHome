#!/usr/bin/env node
// Bake hosted-service defaults into dist/service-urls.json at build time.
// Release CI sets PHONEHOME_CONTROL_URL / PUSH_GATEWAY_URL (repository
// variables), so the public source never contains the hosts. With neither
// set, any previous file is removed and the Mothership runs without hosted
// services (calls still work; closed iPhones ring only while the app is open).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, "..", "dist", "service-urls.json");

function clean(value) {
  const v = String(value || "").trim().replace(/\/+$/, "");
  if (!v) return null;
  if (!/^https:\/\//i.test(v)) {
    console.warn(`[service-urls] ignoring non-HTTPS value: ${v}`);
    return null;
  }
  return v;
}

const controlUrl = clean(process.env.PHONEHOME_CONTROL_URL);
const pushGatewayUrl = clean(process.env.PUSH_GATEWAY_URL);

if (!controlUrl && !pushGatewayUrl) {
  fs.rmSync(out, { force: true });
  console.log("[service-urls] no hosted-service URLs set at build time");
  if (process.env.GITHUB_ACTIONS === "true") {
    // Release builds without these ship with no push relay and no automatic renewals.
    console.log(
      "::warning title=Hosted-service URLs missing::Set repository variables PHONEHOME_CONTROL_URL and PUSH_GATEWAY_URL, or this build ships without the push relay and automatic renewals."
    );
  }
} else {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify({ controlUrl, pushGatewayUrl }, null, 2)}\n`);
  console.log(`[service-urls] baked control=${controlUrl ? "set" : "none"} pushGateway=${pushGatewayUrl ? "set" : "none"}`);
}
