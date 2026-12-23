import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, writeFile, rm, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  signEvidence,
  verifyEvidence,
  SigningError,
  EVIDENCE_MANIFEST_FILE,
} from "../src/lib/signing.js";

function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    priv: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    pub: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "opfor-sign-"));
  try {
    await writeFile(path.join(dir, "r-report.json"), '{"a":1}');
    await writeFile(path.join(dir, "r-report.html"), "<html></html>");
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("sign then verify succeeds", async () => {
  await withDir(async (dir) => {
    const { priv, pub } = keyPair();
    const { manifest } = await signEvidence(dir, priv, { reportManifestSha256: "ab".repeat(32) });
    assert.deepEqual(
      manifest.files.map((f) => f.path),
      ["r-report.html", "r-report.json"]
    );
    assert.equal(manifest.reportManifestSha256, "ab".repeat(32));
    const result = await verifyEvidence(dir, pub);
    assert.equal(result.ok, true);
    assert.equal(result.fileCount, 2);
  });
});

test("modified, missing and unlisted files are detected", async () => {
  await withDir(async (dir) => {
    const { priv, pub } = keyPair();
    await signEvidence(dir, priv);
    await writeFile(path.join(dir, "r-report.json"), '{"a":2}');
    await writeFile(path.join(dir, "extra.txt"), "x");
    await rm(path.join(dir, "r-report.html"));
    const result = await verifyEvidence(dir, pub);
    assert.equal(result.ok, false);
    assert.deepEqual(result.problems.map((p) => `${p.kind}:${"path" in p ? p.path : ""}`).sort(), [
      "missing:r-report.html",
      "modified:r-report.json",
      "unlisted:extra.txt",
    ]);
  });
});

test("an edited manifest fails the signature check", async () => {
  await withDir(async (dir) => {
    const { priv, pub } = keyPair();
    await signEvidence(dir, priv);
    const mp = path.join(dir, EVIDENCE_MANIFEST_FILE);
    await writeFile(
      mp,
      (await readFile(mp, "utf8")).replace(/"sha256": "[0-9a-f]/, '"sha256": "0')
    );
    const result = await verifyEvidence(dir, pub);
    assert.equal(result.ok, false);
    assert.deepEqual(result.problems, [{ kind: "bad-signature" }]);
  });
});

test("a different public key fails verification", async () => {
  await withDir(async (dir) => {
    await signEvidence(dir, keyPair().priv);
    const result = await verifyEvidence(dir, keyPair().pub);
    assert.equal(result.ok, false);
    assert.equal(result.problems[0].kind, "bad-signature");
  });
});

test("usage problems throw SigningError", async () => {
  await withDir(async (dir) => {
    const { priv, pub } = keyPair();
    await assert.rejects(signEvidence(dir, "not a key"), SigningError);
    await assert.rejects(verifyEvidence(dir, pub), SigningError); // not signed yet
    await signEvidence(dir, priv);
    await assert.rejects(verifyEvidence(dir, "nope"), SigningError);
  });
});

test("a private key with literal \\n sequences (env var style) still signs", async () => {
  await withDir(async (dir) => {
    const { priv, pub } = keyPair();
    await signEvidence(dir, priv.trim().replace(/\n/g, "\\n"));
    assert.equal((await verifyEvidence(dir, pub)).ok, true);
  });
});

test("evidence files are written owner-only", { skip: process.platform === "win32" }, async () => {
  await withDir(async (dir) => {
    await signEvidence(dir, keyPair().priv);
    const mode = (await stat(path.join(dir, EVIDENCE_MANIFEST_FILE))).mode & 0o777;
    assert.equal(mode, 0o600);
  });
});
