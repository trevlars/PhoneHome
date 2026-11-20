import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_HOST_LICENSE_PUBLIC_KEY,
  HOST_LICENSE_TRIAL_DAYS,
  activateHostLicense,
  ensureTrialStarted,
  getHostLicenseStatus,
  hostLicenseRenewalDue,
  installRenewedHostLicense,
  issueAnnualLicensePayload,
  readHostLicenseBlob,
  signHostLicense,
  verifyHostLicenseBlob,
} from "./hostLicense.js";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ph-license-"));
}

function keyPair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  return {
    privatePem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

function withLicenseEnv(publicPem: string | null, fn: () => void): void {
  const previous = {
    enforce: process.env.HOST_LICENSE_ENFORCE,
    pub: process.env.HOST_LICENSE_PUBLIC_KEY,
    file: process.env.HOST_LICENSE_PUBLIC_KEY_FILE,
  };
  process.env.HOST_LICENSE_ENFORCE = "1";
  delete process.env.HOST_LICENSE_PUBLIC_KEY_FILE;
  if (publicPem) process.env.HOST_LICENSE_PUBLIC_KEY = publicPem;
  else delete process.env.HOST_LICENSE_PUBLIC_KEY;
  try {
    fn();
  } finally {
    if (previous.enforce === undefined) delete process.env.HOST_LICENSE_ENFORCE;
    else process.env.HOST_LICENSE_ENFORCE = previous.enforce;
    if (previous.pub === undefined) delete process.env.HOST_LICENSE_PUBLIC_KEY;
    else process.env.HOST_LICENSE_PUBLIC_KEY = previous.pub;
    if (previous.file === undefined) delete process.env.HOST_LICENSE_PUBLIC_KEY_FILE;
    else process.env.HOST_LICENSE_PUBLIC_KEY_FILE = previous.file;
  }
}

test("trial starts on first ensure and ends as 'expired' (informational, never locked)", () => {
  const dir = tmpDir();
  try {
    withLicenseEnv(null, () => {
      const ent = ensureTrialStarted(dir);
      const status = getHostLicenseStatus(dir);
      assert.equal(status.state, "trial");
      assert.equal(status.instanceId, ent.instanceId);
      assert.ok((status.daysLeft ?? 0) <= HOST_LICENSE_TRIAL_DAYS);

      const after = getHostLicenseStatus(
        dir,
        Date.parse(ent.trialStartedAt) + (HOST_LICENSE_TRIAL_DAYS + 1) * 86400 * 1000
      );
      assert.equal(after.state, "expired");
      assert.equal(after.kind, "trial");
      assert.match(after.message, /keep working/);
      assert.doesNotMatch(after.message, /\$/, "no prices in server messages (iOS app shows them)");
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("signed annual license activates, enters grace, then expired", () => {
  const dir = tmpDir();
  const keys = keyPair();
  try {
    withLicenseEnv(keys.publicPem, () => {
      const ent = ensureTrialStarted(dir);
      const payload = issueAnnualLicensePayload({ instanceId: ent.instanceId, email: "a@b.co" });
      const blob = signHostLicense(payload, keys.privatePem);
      const verified = verifyHostLicenseBlob(blob, keys.publicPem);
      assert.equal(verified.ok, true);

      const activated = activateHostLicense(dir, blob);
      assert.equal(activated.ok, true);
      if (!activated.ok) return;
      assert.equal(activated.status.state, "licensed");
      assert.equal(hostLicenseRenewalDue(activated.status), false);

      const soon = getHostLicenseStatus(dir, payload.exp * 1000 - 10 * 86400 * 1000);
      assert.equal(soon.state, "licensed");
      assert.equal(hostLicenseRenewalDue(soon), true);

      const grace = getHostLicenseStatus(dir, payload.exp * 1000 + 2 * 86400 * 1000);
      assert.equal(grace.state, "grace");
      assert.equal(hostLicenseRenewalDue(grace), true);

      const expired = getHostLicenseStatus(dir, payload.exp * 1000 + 40 * 86400 * 1000);
      assert.equal(expired.state, "expired");
      assert.equal(hostLicenseRenewalDue(expired), true);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("wildcard '*' licenses are rejected", () => {
  const dir = tmpDir();
  const keys = keyPair();
  try {
    withLicenseEnv(keys.publicPem, () => {
      ensureTrialStarted(dir);
      const blob = signHostLicense(issueAnnualLicensePayload({ instanceId: "*" }), keys.privatePem);
      const verified = verifyHostLicenseBlob(blob, keys.publicPem);
      assert.equal(verified.ok, false);
      const activated = activateHostLicense(dir, blob);
      assert.equal(activated.ok, false);
      assert.equal(readHostLicenseBlob(dir), null);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("license for another instance is rejected", () => {
  const dir = tmpDir();
  const keys = keyPair();
  try {
    withLicenseEnv(keys.publicPem, () => {
      ensureTrialStarted(dir);
      const blob = signHostLicense(
        issueAnnualLicensePayload({ instanceId: "phinst_000000000000000000000000" }),
        keys.privatePem
      );
      const activated = activateHostLicense(dir, blob);
      assert.equal(activated.ok, false);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("renewals install only when they extend the stored license", () => {
  const dir = tmpDir();
  const keys = keyPair();
  try {
    withLicenseEnv(keys.publicPem, () => {
      const ent = ensureTrialStarted(dir);
      const first = issueAnnualLicensePayload({ instanceId: ent.instanceId });
      const firstBlob = signHostLicense(first, keys.privatePem);
      assert.equal(activateHostLicense(dir, firstBlob).ok, true);

      const renewed = issueAnnualLicensePayload({
        instanceId: ent.instanceId,
        extendFromExpMs: first.exp * 1000,
      });
      const renewedBlob = signHostLicense(renewed, keys.privatePem);
      const installed = installRenewedHostLicense(dir, renewedBlob);
      assert.equal(installed.ok, true);
      if (!installed.ok) return;
      assert.equal(installed.changed, true);
      assert.equal(readHostLicenseBlob(dir), renewedBlob);

      // Re-presenting the older blob must not downgrade.
      const again = installRenewedHostLicense(dir, firstBlob);
      assert.equal(again.ok, true);
      if (!again.ok) return;
      assert.equal(again.changed, false);
      assert.equal(readHostLicenseBlob(dir), renewedBlob);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("built-in public key is used when no env override is set", () => {
  const dir = tmpDir();
  try {
    withLicenseEnv(null, () => {
      ensureTrialStarted(dir);
      // A blob signed by some other key must fail against the built-in key,
      // proving verification runs (previously activation failed with "not configured").
      const keys = keyPair();
      const blob = signHostLicense(issueAnnualLicensePayload({ instanceId: "phinst_x" }), keys.privatePem);
      const activated = activateHostLicense(dir, blob);
      assert.equal(activated.ok, false);
      if (activated.ok) return;
      assert.equal(activated.error, "License signature invalid");
      assert.ok(crypto.createPublicKey(DEFAULT_HOST_LICENSE_PUBLIC_KEY));
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
