import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { INSTANCE_ID_FILE, ensureHostInstanceId, resetInstanceIdentityCacheForTests } from "./instanceIdentity.js";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ph-instance-"));
}

test("first boot creates a phinst_ id and later calls return the same one", () => {
  const dir = tmpDir();
  try {
    resetInstanceIdentityCacheForTests();
    const id = ensureHostInstanceId(dir);
    assert.match(id, /^phinst_[0-9a-f]{24}$/);
    resetInstanceIdentityCacheForTests();
    assert.equal(ensureHostInstanceId(dir), id, "read back from disk after a restart");
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, INSTANCE_ID_FILE), "utf8")), { instanceId: id });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a Mothership from the host-license era keeps its id and its file is not rewritten", () => {
  const dir = tmpDir();
  try {
    resetInstanceIdentityCacheForTests();
    const legacy = JSON.stringify({
      instanceId: "phinst_0123456789abcdef01234567",
      trialStartedAt: "2026-01-01T00:00:00.000Z",
      licenseBlob: "old.blob",
    });
    fs.writeFileSync(path.join(dir, INSTANCE_ID_FILE), legacy);
    assert.equal(ensureHostInstanceId(dir), "phinst_0123456789abcdef01234567");
    assert.equal(fs.readFileSync(path.join(dir, INSTANCE_ID_FILE), "utf8"), legacy);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
