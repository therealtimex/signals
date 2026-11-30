#!/usr/bin/env node
// Release signing (sign-release-manifest.mjs) and verification against a pinned key
// (verify-release-signature.mjs), with throwaway keys. Run by `npm run test:release-signature`.
import { createHash, createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "signals-signature-test-"));
const manifestPath = path.join(tempDir, "release-manifest.json");
const signaturePath = path.join(tempDir, "release-manifest.sig.json");
const publishedKeyPath = path.join(tempDir, "release-manifest.pub.pem");
const manifestBytes = Buffer.from('{"schemaVersion":2,"artifacts":{}}\n');
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const pinnedKeyPath = path.join(tempDir, "pinned", "test-key.pub.pem");

const node = (args, env = {}) =>
  spawnSync(process.execPath, args, { cwd: root, encoding: "utf8", env: { ...process.env, ...env } });

/** Runs the verifier CLI and returns its JSON line. */
function verifyCli({ manifest = manifestPath, signature = signaturePath, key = pinnedKeyPath, keyId = "test-key" } = {}) {
  const args = ["scripts/verify-release-signature.mjs", manifest, signature];
  if (key) args.push("--public-key", key);
  if (keyId) args.push("--key-id", keyId);
  const result = node(args);
  const json = JSON.parse(result.stdout.trim().split("\n").at(-1));
  assert.equal(result.status, json.ok ? 0 : 1, `exit code matches ok for ${result.stdout}`);
  return json;
}

try {
  fs.writeFileSync(manifestPath, manifestBytes);
  const signed = node(["scripts/sign-release-manifest.mjs", manifestPath, signaturePath], {
    SIGNALS_RELEASE_SIGNING_KEY_ID: "test-key",
    SIGNALS_RELEASE_SIGNING_PRIVATE_KEY_B64: Buffer.from(
      privateKey.export({ type: "pkcs8", format: "pem" }),
    ).toString("base64"),
  });
  assert.equal(signed.status, 0, `Signing command failed: ${signed.stderr || signed.stdout}`);

  const envelope = JSON.parse(fs.readFileSync(signaturePath, "utf8"));
  assert.equal(envelope.keyId, "test-key");
  assert.ok(
    verify(null, manifestBytes, publicKey, Buffer.from(envelope.signatureBase64, "base64")),
    "Generated release signature did not verify",
  );

  // The signer publishes the public half beside the signature and logs its fingerprint.
  const fingerprint = createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex");
  const published = createPublicKey(fs.readFileSync(publishedKeyPath, "utf8"));
  assert.ok(published.equals(publicKey), "release-manifest.pub.pem is not the signing key's public key");
  assert.match(signed.stdout, new RegExp(`Release signing public key test-key: sha256 ${fingerprint} \\(SPKI DER\\)`));
  assert.ok(!fs.readFileSync(publishedKeyPath, "utf8").includes("PRIVATE"), "published key must not be private");

  fs.mkdirSync(path.dirname(pinnedKeyPath), { recursive: true });
  fs.copyFileSync(publishedKeyPath, pinnedKeyPath);

  // A good signature verifies against the pinned key.
  assert.deepEqual(verifyCli(), {
    ok: true,
    keyId: "test-key",
    manifestSha256: envelope.manifestSha256,
    publicKeySha256: fingerprint,
  });

  // A tampered manifest fails, whether or not the attacker also rewrote the digest.
  const tamperedManifest = path.join(tempDir, "tampered", "release-manifest.json");
  fs.mkdirSync(path.dirname(tamperedManifest), { recursive: true });
  const tamperedBytes = Buffer.from('{"schemaVersion":2,"artifacts":{"evil":{}}}\n');
  fs.writeFileSync(tamperedManifest, tamperedBytes);
  assert.equal(verifyCli({ manifest: tamperedManifest }).errorCode, "MANIFEST_DIGEST_MISMATCH");
  const rewrittenEnvelope = path.join(tempDir, "tampered", "release-manifest.sig.json");
  fs.writeFileSync(
    rewrittenEnvelope,
    JSON.stringify({ ...envelope, manifestSha256: createHash("sha256").update(tamperedBytes).digest("hex") }),
  );
  assert.equal(
    verifyCli({ manifest: tamperedManifest, signature: rewrittenEnvelope }).errorCode,
    "SIGNATURE_INVALID",
  );

  // A signature by another key id is refused before any crypto.
  assert.equal(verifyCli({ keyId: "signals-2026-08-01" }).errorCode, "KEY_ID_MISMATCH");

  // A different key pinned under the right id does not verify.
  const otherKeyPath = path.join(tempDir, "other.pub.pem");
  fs.writeFileSync(otherKeyPath, generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }));
  assert.equal(verifyCli({ key: otherKeyPath }).errorCode, "SIGNATURE_INVALID");

  // With nothing pinned yet, the default refuses rather than trusting the published copy.
  const defaults = verifyCli({ key: null, keyId: null });
  assert.equal(defaults.ok, false);
  if (!fs.existsSync(path.join(root, "marketplace", "release-signing", "signals-2026-08-01.pub.pem"))) {
    assert.equal(defaults.errorCode, "PUBLIC_KEY_NOT_PINNED");
  }

  console.log("release manifest signing and pinned-key verification: OK");
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}
