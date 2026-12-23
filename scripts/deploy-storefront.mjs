#!/usr/bin/env node
// Deploy web/storefront-pages to Cloudflare Pages (static pages only; nothing is
// sold on the site, so there are no Pages Functions).
//
// The repo keeps placeholders so a clone never inherits the operator's details:
// the pages say support@example.com. This script:
//   1. copies web/storefront-pages into a temp dir and replaces support@example.com
//      with SUPPORT_EMAIL (from the environment or deploy/storefront.local.env,
//      which is gitignored);
//   2. refuses to upload if any placeholder is left.
//
//   node scripts/deploy-storefront.mjs                    # production (Pages branch "main")
//   node scripts/deploy-storefront.mjs --branch preview-x # preview deployment only
//   node scripts/deploy-storefront.mjs --dry-run          # build and check, no upload

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PAGES_DIR = path.join(ROOT, "web/storefront-pages");
const LOCAL_ENV = path.join(ROOT, "deploy/storefront.local.env");
const PLACEHOLDER_EMAIL = "support@example.com";
const FORBIDDEN = [PLACEHOLDER_EMAIL, "mothership.example"];
const TEXT_EXT = new Set([".html", ".txt", ".xml", ".json", ".js", ".css", ".webmanifest", ".svg"]);

function fail(message) {
  console.error(`[storefront] ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const out = { branch: "main", project: process.env.PAGES_PROJECT || "phonehome", dryRun: false, keep: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") out.dryRun = true;
    else if (a === "--keep") out.keep = true;
    else if (a === "--branch") out.branch = argv[++i];
    else if (a === "--project") out.project = argv[++i];
    else fail(`Unknown argument: ${a}`);
  }
  if (!out.branch || !out.project) fail("--branch and --project need a value");
  return out;
}

function loadLocalEnv() {
  if (!fs.existsSync(LOCAL_ENV)) return;
  for (const line of fs.readFileSync(LOCAL_ENV, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !line.trimStart().startsWith("#") && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : [p];
  });
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  if (r.error && r.error.code === "ENOENT" && cmd === "wrangler") {
    return spawnSync("npx", ["--yes", "wrangler", ...args], { encoding: "utf8", ...opts });
  }
  return r;
}

function git(...args) {
  return run("git", args, { cwd: ROOT }).stdout?.trim() || "";
}

const opts = parseArgs(process.argv.slice(2));
loadLocalEnv();

const supportEmail = String(process.env.SUPPORT_EMAIL || "").trim();
if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(supportEmail) || /@example\.(com|org|net)$/i.test(supportEmail)) {
  fail(`Set SUPPORT_EMAIL to the real support address (environment or ${path.relative(ROOT, LOCAL_ENV)}).`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "phonehome-storefront-"));
const outPublic = path.join(tmp, "public");
fs.cpSync(PAGES_DIR, outPublic, { recursive: true });

let replaced = 0;
for (const file of walk(outPublic)) {
  if (!TEXT_EXT.has(path.extname(file).toLowerCase())) continue;
  const text = fs.readFileSync(file, "utf8");
  if (!text.includes(PLACEHOLDER_EMAIL)) continue;
  replaced += text.split(PLACEHOLDER_EMAIL).length - 1;
  fs.writeFileSync(file, text.split(PLACEHOLDER_EMAIL).join(supportEmail));
}

const leftovers = walk(outPublic).filter((file) => {
  if (!TEXT_EXT.has(path.extname(file).toLowerCase())) return false;
  const text = fs.readFileSync(file, "utf8");
  return FORBIDDEN.some((s) => text.includes(s));
});
if (leftovers.length) {
  fail(`Placeholders left in: ${leftovers.map((f) => path.relative(outPublic, f)).join(", ")}`);
}
console.log(`[storefront] support address filled in ${replaced} places; no placeholders left.`);

if (opts.dryRun) {
  console.log(`[storefront] Dry run. Built site: ${tmp}`);
  process.exit(0);
}

const sha = git("rev-parse", "HEAD");
const dirty = git("status", "--porcelain", "--", "web/storefront-pages") !== "";
const subject = git("log", "-1", "--format=%s").slice(0, 300) || "storefront deploy";
const deploy = run(
  "wrangler",
  [
    "pages", "deploy", "public",
    "--project-name", opts.project,
    "--branch", opts.branch,
    "--commit-hash", sha,
    "--commit-message", subject,
    `--commit-dirty=${dirty}`,
  ],
  { cwd: tmp, stdio: "inherit" }
);
if (!opts.keep) fs.rmSync(tmp, { recursive: true, force: true });
if (deploy.status !== 0) fail("wrangler pages deploy failed.");
console.log(`[storefront] Deployed ${sha.slice(0, 7)}${dirty ? " (uncommitted changes)" : ""} to ${opts.project} branch ${opts.branch}.`);
