import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "deploy-tarball.sh");

function git(cwd, ...args) {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  });
}

function put(root, path, text = `${path}\n`) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

/** A checkout with every kind of file the deploy meets. */
function repo(t) {
  const root = mkdtempSync(join(tmpdir(), "deploy-tarball-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, "init", "-q");
  put(root, ".gitignore", "*.local.env\nmobile/scripts/asc.env\nlogs/\n");
  for (const f of [
    "package.json",
    "server/src/index.ts",
    "server/src/gone.ts",
    "server/src/controlPlane.ts",
    "control/src/index.ts",
    "docs/lab/bench.md",
    "web/src/app.js",
    "web/src/icon.svg",
    "docs/with space.md",
    "bridged/freepbx/extensions_custom.conf",
    "mobile/scripts/asc.env.example",
    // Tracked, but trees the CT never uses.
    "macos/App.swift",
    "mobile/ios/App/AppDelegate.swift",
    "mobile/app-store/metadata/name.txt",
    ".cursor/rules/x.mdc",
    "server/src/data/seed.json",
    "web/src/dev.mobileprovision",
  ]) put(root, f);
  symlinkSync("icon.svg", join(root, "web/src/icon-link.svg"));
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "init");

  // After the commit: staged, edited, deleted, ignored and untracked files.
  put(root, "bridged/src/new.mjs");
  git(root, "add", "bridged/src/new.mjs");
  put(root, "server/src/index.ts", "edited in the working tree\n");
  unlinkSync(join(root, "server/src/gone.ts"));
  put(root, "mobile/scripts/asc.env", "ASC_REVIEW_DEMO_PASSWORD=never-ship-this\n");
  put(root, "deploy/storefront.local.env", "SUPPORT_EMAIL=private@example.com\n");
  put(root, "logs/error.log", "local log\n");
  put(root, "web/src/stray.png", "not tracked\n");
  put(root, "web/public/stray.js", "not tracked\n");
  put(root, "AGENTS.md", "local agent notes\n");
  put(root, "web/src/.DS_Store", "finder\n");
  return root;
}

function stream(root, extra = []) {
  const r = spawnSync("bash", [SCRIPT, root, ...extra], { maxBuffer: 64 * 1024 * 1024 });
  assert.equal(r.status, 0, r.stderr.toString());
  assert.equal(r.stderr.toString(), "", "no tar warnings");
  return r.stdout;
}

function names(tarBytes) {
  return execFileSync("tar", ["-tf", "-"], { input: tarBytes, encoding: "utf8" })
    .split("\n")
    .filter((n) => n && !n.endsWith("/"))
    .sort();
}

test("ships exactly the tracked and staged files that exist, minus the excluded trees", (t) => {
  const root = repo(t);
  assert.deepEqual(names(stream(root)), [
    ".gitignore",
    "bridged/freepbx/extensions_custom.conf",
    "bridged/src/new.mjs",
    "control/src/index.ts",
    "docs/lab/bench.md",
    "docs/with space.md",
    "mobile/scripts/asc.env.example",
    "package.json",
    "server/src/controlPlane.ts",
    "server/src/index.ts",
    "web/src/app.js",
    "web/src/icon-link.svg",
    "web/src/icon.svg",
  ]);
});

test("never ships ignored or untracked files, whatever their names", (t) => {
  const listed = names(stream(repo(t))).join("\n");
  for (const secret of ["asc.env\n", "storefront.local.env", "logs/", "stray", "AGENTS.md", ".DS_Store", "mobileprovision", "macos/", ".cursor/"]) {
    assert.ok(!`${listed}\n`.includes(secret), `${secret.trim()} must not be in the stream`);
  }
});

test("tracked files ship with their working-tree content, and symlinks stay symlinks", (t) => {
  const root = repo(t);
  const out = mkdtempSync(join(tmpdir(), "deploy-tarball-x-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  execFileSync("tar", ["-xf", "-", "-C", out], { input: stream(root) });
  assert.equal(readFileSync(join(out, "server/src/index.ts"), "utf8"), "edited in the working tree\n");
  assert.equal(readlinkSync(join(out, "web/src/icon-link.svg")), "icon.svg");
});

test("extra --exclude options drop whole path components at any depth, and nothing else", (t) => {
  // The release bundle and the macOS app stage leave out control/, lab/ and the
  // like this way; a file whose name only starts with one of them must stay.
  const root = repo(t);
  const all = names(stream(root));
  const trimmed = names(stream(root, ["--exclude", "control", "--exclude", "lab"]));
  assert.deepEqual(
    trimmed,
    all.filter((n) => !n.startsWith("control/") && !n.startsWith("docs/lab/")),
  );
  assert.ok(trimmed.includes("server/src/controlPlane.ts"));
});

test("fails loudly outside a git checkout", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "deploy-tarball-nogit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = spawnSync("bash", [SCRIPT, dir], { env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(dir) } });
  assert.notEqual(r.status, 0);
});
