#!/usr/bin/env node
// Verify a Signals release manifest against its Ed25519 signature envelope and a public key that is
// pinned in this repository, never one shipped beside the release (that would prove nothing).
//
//   npm run verify:release-signature -- [release-manifest.json] [release-manifest.sig.json]
//     [--public-key <spki.pem>] [--key-id <id>]
//
// Defaults: marketplace/release-manifest.json and .sig.json, the key id PINNED_KEY_ID and its key at
// marketplace/release-signing/<key id>.pub.pem. Prints one JSON line; exits 0 only when every check
// passes, otherwise 1 with an `errorCode`.
import { createHash, createPublicKey, verify } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The key the release workflow signs with (`vars.SIGNALS_RELEASE_SIGNING_KEY_ID`). */
export const PINNED_KEY_ID = "signals-2026-08-01";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const pinnedPublicKeyPath = (keyId) =>
  path.join(root, "marketplace", "release-signing", `${keyId}.pub.pem`);

export function publicKeyFingerprint(publicKey) {
  return createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex");
}

class VerifyError extends Error {
  constructor(errorCode, message) {
    super(message);
    this.errorCode = errorCode;
  }
}

export function verifyReleaseSignature({ manifestPath, signaturePath, publicKeyPath, keyId }) {
  if (!fs.existsSync(publicKeyPath)) {
    throw new VerifyError(
      "PUBLIC_KEY_NOT_PINNED",
      `No public key pinned for ${keyId} at ${path.relative(root, publicKeyPath)}. ` +
        "Pin the key holder's copy (see docs/realtimex-marketplace-plugin.md); a release's " +
        "release-manifest.pub.pem is only a cross-check, never the source.",
    );
  }
  let publicKey;
  try {
    publicKey = createPublicKey(fs.readFileSync(publicKeyPath, "utf8"));
  } catch (error) {
    throw new VerifyError("PUBLIC_KEY_INVALID", `Cannot read ${publicKeyPath}: ${error.message}`);
  }
  if (publicKey.asymmetricKeyType !== "ed25519") {
    throw new VerifyError(
      "PUBLIC_KEY_INVALID",
      `Pinned key must be Ed25519, found ${publicKey.asymmetricKeyType ?? "unknown"}`,
    );
  }

  let envelope;
  try {
    envelope = JSON.parse(fs.readFileSync(signaturePath, "utf8"));
  } catch (error) {
    throw new VerifyError("SIGNATURE_UNREADABLE", `Cannot read ${signaturePath}: ${error.message}`);
  }
  if (envelope?.schemaVersion !== 1 || envelope?.algorithm !== "Ed25519") {
    throw new VerifyError(
      "SIGNATURE_UNSUPPORTED",
      `Expected schemaVersion 1 and algorithm Ed25519, found ${envelope?.schemaVersion} and ${envelope?.algorithm}`,
    );
  }
  if (envelope.keyId !== keyId) {
    throw new VerifyError(
      "KEY_ID_MISMATCH",
      `Signed with key ${JSON.stringify(envelope.keyId)}, but the pinned key is ${JSON.stringify(keyId)}`,
    );
  }
  if (envelope.manifest !== path.basename(manifestPath)) {
    throw new VerifyError(
      "MANIFEST_NAME_MISMATCH",
      `Envelope signs ${JSON.stringify(envelope.manifest)}, not ${path.basename(manifestPath)}`,
    );
  }

  const manifestBytes = fs.readFileSync(manifestPath);
  const manifestSha256 = createHash("sha256").update(manifestBytes).digest("hex");
  if (envelope.manifestSha256 !== manifestSha256) {
    throw new VerifyError(
      "MANIFEST_DIGEST_MISMATCH",
      `Manifest sha256 is ${manifestSha256}, envelope says ${envelope.manifestSha256}`,
    );
  }
  const signature = Buffer.from(String(envelope.signatureBase64 ?? ""), "base64");
  if (!verify(null, manifestBytes, publicKey, signature)) {
    throw new VerifyError("SIGNATURE_INVALID", `Signature does not verify with the pinned key ${keyId}`);
  }
  return { keyId, manifestSha256, publicKeySha256: publicKeyFingerprint(publicKey) };
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--public-key" || argv[i] === "--key-id") flags[argv[i].slice(2)] = argv[++i];
    else positional.push(argv[i]);
  }
  const keyId = flags["key-id"] ?? PINNED_KEY_ID;
  return {
    manifestPath: path.resolve(positional[0] ?? path.join(root, "marketplace", "release-manifest.json")),
    signaturePath: path.resolve(positional[1] ?? path.join(root, "marketplace", "release-manifest.sig.json")),
    publicKeyPath: path.resolve(flags["public-key"] ?? pinnedPublicKeyPath(keyId)),
    keyId,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const options = parseArgs(process.argv.slice(2));
  try {
    const result = verifyReleaseSignature(options);
    process.stdout.write(`${JSON.stringify({ ok: true, ...result })}\n`);
  } catch (error) {
    process.stdout.write(
      `${JSON.stringify({ ok: false, errorCode: error.errorCode ?? "VERIFY_FAILED", message: error.message })}\n`,
    );
    process.exitCode = 1;
  }
}
