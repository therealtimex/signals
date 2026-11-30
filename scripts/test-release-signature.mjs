#!/usr/bin/env node
// Release signing (sign-release-manifest.mjs) and verification against a pinned key
// (verify-release-signature.mjs), with throwaway keys. Run by `npm run test:release-signature`.
import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  KEY_ID_PATTERN,
  PINNED_KEY_ID,
  pinnedPublicKeyPath,
  verifyReleaseSignature,
} from "./verify-release-signature.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pinnedKeyDirectory = path.join(root, "marketplace", "release-signing");
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "signals-signature-test-"));
const manifestPath = path.join(tempDir, "release-manifest.json");
const signaturePath = path.join(tempDir, "release-manifest.sig.json");
const publishedKeyPath = path.join(tempDir, "release-manifest.pub.pem");
const manifestBytes = Buffer.from('{"schemaVersion":2,"artifacts":{}}\n');
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const fixtureKeyPath = path.join(tempDir, "fixture", "test-key.pub.pem");

const node = (args, env = {}) =>
  spawnSync(process.execPath, args, { cwd: root, encoding: "utf8", env: { ...process.env, ...env } });

/** Runs the verifier CLI as `npm run verify:release-signature` would, and returns its JSON line. */
function verifyCli(args) {
  const result = node(["scripts/verify-release-signature.mjs", ...args]);
  const json = JSON.parse(result.stdout.trim().split("\n").at(-1));
  assert.equal(result.status, json.ok ? 0 : 1, `exit code matches ok for ${result.stdout}`);
  return json;
}

/** Verifies in-process against a trusted fixture key; returns the error code, or "ok". */
function verifyWithFixture({ manifest = manifestPath, signature = signaturePath, key = fixtureKeyPath, keyId = "test-key" } = {}) {
  try {
    verifyReleaseSignature({ manifestPath: manifest, signaturePath: signature, publicKeyPath: key, keyId });
    return "ok";
  } catch (error) {
    assert.ok(error.errorCode, `expected a coded failure, got ${error}`);
    return error.errorCode;
  }
}

/** A release forged end to end: an attacker's key signs the manifest and is shipped with it. */
function forgedRelease(dir, keyId) {
  fs.mkdirSync(dir, { recursive: true });
  const attacker = generateKeyPairSync("ed25519");
  const manifest = path.join(dir, "release-manifest.json");
  const bytes = Buffer.from('{"schemaVersion":2,"artifacts":{"forged":{}}}\n');
  fs.writeFileSync(manifest, bytes);
  const signature = path.join(dir, "release-manifest.sig.json");
  fs.writeFileSync(
    signature,
    JSON.stringify({
      schemaVersion: 1,
      algorithm: "Ed25519",
      keyId,
      manifest: "release-manifest.json",
      manifestSha256: createHash("sha256").update(bytes).digest("hex"),
      signatureBase64: sign(null, bytes, attacker.privateKey).toString("base64"),
    }),
  );
  const key = path.join(dir, "attacker.pub.pem");
  fs.writeFileSync(key, attacker.publicKey.export({ type: "spki", format: "pem" }));
  return { manifest, signature, key };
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

  // A trusted fixture key, injected in-process: the command line has no way to name one.
  fs.mkdirSync(path.dirname(fixtureKeyPath), { recursive: true });
  fs.writeFileSync(fixtureKeyPath, publicKey.export({ type: "spki", format: "pem" }));

  // A good signature verifies against the trusted key.
  assert.deepEqual(
    verifyReleaseSignature({ manifestPath, signaturePath, publicKeyPath: fixtureKeyPath, keyId: "test-key" }),
    { keyId: "test-key", manifestSha256: envelope.manifestSha256, publicKeySha256: fingerprint },
  );

  // A tampered manifest fails, whether or not the attacker also rewrote the digest.
  const tamperedManifest = path.join(tempDir, "tampered", "release-manifest.json");
  fs.mkdirSync(path.dirname(tamperedManifest), { recursive: true });
  const tamperedBytes = Buffer.from('{"schemaVersion":2,"artifacts":{"evil":{}}}\n');
  fs.writeFileSync(tamperedManifest, tamperedBytes);
  assert.equal(verifyWithFixture({ manifest: tamperedManifest }), "MANIFEST_DIGEST_MISMATCH");
  const rewrittenEnvelope = path.join(tempDir, "tampered", "release-manifest.sig.json");
  fs.writeFileSync(
    rewrittenEnvelope,
    JSON.stringify({ ...envelope, manifestSha256: createHash("sha256").update(tamperedBytes).digest("hex") }),
  );
  assert.equal(verifyWithFixture({ manifest: tamperedManifest, signature: rewrittenEnvelope }), "SIGNATURE_INVALID");

  // A signature by another key id is refused before any crypto.
  assert.equal(verifyWithFixture({ keyId: PINNED_KEY_ID }), "KEY_ID_MISMATCH");

  // A different key under the right id does not verify.
  const otherKeyPath = path.join(tempDir, "other.pub.pem");
  fs.writeFileSync(otherKeyPath, generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }));
  assert.equal(verifyWithFixture({ key: otherKeyPath }), "SIGNATURE_INVALID");

  // The command line cannot choose the trust root (PR #595 review).
  // (a) --public-key pointing at the key a forged release ships with is refused, in both spellings.
  const forged = forgedRelease(path.join(tempDir, "forged"), "test-key");
  for (const args of [
    ["--public-key", forged.key, "--key-id", "test-key"],
    [`--public-key=${forged.key}`, "--key-id", "test-key"],
  ]) {
    const result = verifyCli([forged.manifest, forged.signature, ...args]);
    assert.equal(result.ok, false, `forged release accepted with ${args[0]}`);
    assert.equal(result.errorCode, "PUBLIC_KEY_OVERRIDE_REFUSED");
  }
  // (b) a key id that walks out of marketplace/release-signing/ is refused, even when the forged
  // envelope names that id and the attacker's key sits at the path it resolves to.
  const outside = path.join(tempDir, "outside");
  const traversalId = path.relative(pinnedKeyDirectory, path.join(outside, "attacker"));
  const traversal = forgedRelease(outside, traversalId);
  assert.ok(traversalId.startsWith(".."), traversalId);
  for (const keyId of [traversalId, path.join(outside, "attacker"), "../../x", "a/b", "Signals-2026", ""]) {
    if (keyId === traversalId) {
      fs.copyFileSync(traversal.key, `${path.join(outside, "attacker")}.pub.pem`);
    }
    const result = verifyCli([traversal.manifest, traversal.signature, "--key-id", keyId]);
    assert.equal(result.ok, false, `forged release accepted with --key-id ${keyId}`);
    assert.equal(result.errorCode, "KEY_ID_INVALID", `--key-id ${JSON.stringify(keyId)}: ${JSON.stringify(result)}`);
  }
  assert.equal(verifyCli(["--verbose"]).errorCode, "UNKNOWN_OPTION");
  assert.equal(verifyCli([manifestPath, signaturePath, "--key-id"]).errorCode, "KEY_ID_INVALID");

  // (c) a pinned key that is a link, here to the key a forged release ships with, is refused, and so
  // is a pinned-key directory that is a link. Skipped only where symlinks need a privilege (Windows).
  const linkId = `test-link-${process.pid}`;
  const linked = forgedRelease(path.join(tempDir, "linked"), linkId);
  const linkPath = path.join(pinnedKeyDirectory, `${linkId}.pub.pem`);
  const createdDirectory = !fs.existsSync(pinnedKeyDirectory);
  try {
    fs.mkdirSync(pinnedKeyDirectory, { recursive: true });
    let canLink = true;
    try {
      fs.symlinkSync(linked.key, linkPath);
    } catch (error) {
      if (error.code !== "EPERM") throw error;
      canLink = false;
      console.log("skipped the linked pinned-key cases: symlinks need a privilege here");
    }
    if (canLink) {
      const viaLink = verifyCli([linked.manifest, linked.signature, "--key-id", linkId]);
      assert.equal(viaLink.ok, false, "forged release accepted through a linked pinned key");
      assert.equal(viaLink.errorCode, "PUBLIC_KEY_NOT_PINNED");

      // Control: the same key committed as a regular file verifies, so the refusal above is the link's.
      fs.rmSync(linkPath);
      fs.copyFileSync(linked.key, linkPath);
      assert.equal(verifyCli([linked.manifest, linked.signature, "--key-id", linkId]).ok, true);

      if (createdDirectory) {
        const elsewhere = path.join(tempDir, "linked-directory");
        fs.mkdirSync(elsewhere);
        fs.copyFileSync(linked.key, path.join(elsewhere, `${linkId}.pub.pem`));
        fs.rmSync(pinnedKeyDirectory, { recursive: true, force: true });
        fs.symlinkSync(elsewhere, pinnedKeyDirectory);
        const viaDirectory = verifyCli([linked.manifest, linked.signature, "--key-id", linkId]);
        assert.equal(viaDirectory.ok, false, "forged release accepted through a linked pinned-key directory");
        assert.equal(viaDirectory.errorCode, "PUBLIC_KEY_NOT_PINNED");
      }
    }
  } finally {
    if (createdDirectory) {
      fs.rmSync(pinnedKeyDirectory, { recursive: true, force: true });
    } else {
      fs.rmSync(linkPath, { force: true });
    }
  }

  // A valid id resolves directly inside the pinned-key directory; the pinned id itself is valid.
  assert.ok(KEY_ID_PATTERN.test(PINNED_KEY_ID));
  assert.equal(pinnedPublicKeyPath(PINNED_KEY_ID), path.join(pinnedKeyDirectory, `${PINNED_KEY_ID}.pub.pem`));

  // With nothing pinned for an id, the command refuses rather than trusting the published copy.
  if (!fs.existsSync(pinnedPublicKeyPath(PINNED_KEY_ID))) {
    assert.equal(verifyCli([manifestPath, signaturePath]).errorCode, "PUBLIC_KEY_NOT_PINNED");
  }
  assert.equal(
    verifyCli([manifestPath, signaturePath, "--key-id", "signals-2027-01-01"]).errorCode,
    "PUBLIC_KEY_NOT_PINNED",
  );

  console.log("release manifest signing and pinned-key verification: OK");
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}
