#!/usr/bin/env node
// Verify a Signals release manifest against its Ed25519 signature envelope and a public key that is
// pinned in this repository, never one shipped beside the release (that would prove nothing).
//
//   npm run verify:release-signature -- [release-manifest.json] [release-manifest.sig.json] [--key-id <id>]
//
// Defaults: marketplace/release-manifest.json and .sig.json, and the key id PINNED_KEY_ID. The key is
// always marketplace/release-signing/<key id>.pub.pem, as a regular file: the command line cannot name
// another key file, a key id that is not a plain identifier is refused, and a link there is refused, so
// neither the caller nor a release chooses the trust root.
// Prints one JSON line; exits 0 only when every check passes, otherwise 1 with an `errorCode`.
import { createHash, createPublicKey, verify } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The key the release workflow signs with (`vars.SIGNALS_RELEASE_SIGNING_KEY_ID`). */
export const PINNED_KEY_ID = "signals-2026-08-01";

/** A key id is a plain identifier, so it can only name a file directly inside the pinned-key directory. */
export const KEY_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,127}$/;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pinnedKeyDirectory = path.join(root, "marketplace", "release-signing");

/** The pinned public key for `keyId`. Refuses any id that could resolve outside the pinned-key directory. */
export function pinnedPublicKeyPath(keyId) {
  if (typeof keyId !== "string" || !KEY_ID_PATTERN.test(keyId)) {
    throw new VerifyError(
      "KEY_ID_INVALID",
      `Key id ${JSON.stringify(keyId)} is not a plain identifier (${KEY_ID_PATTERN.source})`,
    );
  }
  const resolved = path.resolve(pinnedKeyDirectory, `${keyId}.pub.pem`);
  if (path.dirname(resolved) !== pinnedKeyDirectory) {
    throw new VerifyError("KEY_ID_INVALID", `Key id ${JSON.stringify(keyId)} resolves outside the pinned keys`);
  }
  // Only a regular file committed in this directory is a pinned key: a link (to a release's own
  // release-manifest.pub.pem, or anywhere) would let the release choose its trust root again.
  const expectedDirectory = path.join(fs.realpathSync(root), "marketplace", "release-signing");
  if (fs.existsSync(pinnedKeyDirectory) && fs.realpathSync(pinnedKeyDirectory) !== expectedDirectory) {
    throw new VerifyError(
      "PUBLIC_KEY_NOT_PINNED",
      "marketplace/release-signing/ is a link; pinned keys must be committed files",
    );
  }
  let stat = null;
  try {
    stat = fs.lstatSync(resolved);
  } catch {
    // Missing: verifyReleaseSignature reports PUBLIC_KEY_NOT_PINNED.
  }
  if (stat && !stat.isFile()) {
    throw new VerifyError(
      "PUBLIC_KEY_NOT_PINNED",
      `${path.relative(root, resolved)} is not a regular file; a pinned key must be committed as a file, not a link`,
    );
  }
  return resolved;
}

export function publicKeyFingerprint(publicKey) {
  return createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex");
}

class VerifyError extends Error {
  constructor(errorCode, message) {
    super(message);
    this.errorCode = errorCode;
  }
}

/** Verify against the key pinned in this repository for `keyId`: what the command line runs. */
export function verifyPinnedReleaseSignature({ manifestPath, signaturePath, keyId = PINNED_KEY_ID }) {
  return verifyReleaseSignature({ manifestPath, signaturePath, keyId, publicKeyPath: pinnedPublicKeyPath(keyId) });
}

/**
 * Verify against the public key at `publicKeyPath`. Only for callers that hold a trusted key path,
 * such as tests with a throwaway key; the command line never reaches it with a caller-chosen path.
 */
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
  let keyId = PINNED_KEY_ID;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--key-id") {
      if (i + 1 >= argv.length) throw new VerifyError("KEY_ID_INVALID", "--key-id needs a value");
      keyId = argv[++i];
    } else if (arg === "--public-key" || arg.startsWith("--public-key=")) {
      throw new VerifyError(
        "PUBLIC_KEY_OVERRIDE_REFUSED",
        "--public-key is not accepted: the key is always the one pinned in marketplace/release-signing/",
      );
    } else if (arg.startsWith("-")) {
      throw new VerifyError("UNKNOWN_OPTION", `Unknown option ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length > 2) {
    throw new VerifyError("UNKNOWN_OPTION", `Expected at most 2 files, got ${positional.length}`);
  }
  return {
    manifestPath: path.resolve(positional[0] ?? path.join(root, "marketplace", "release-manifest.json")),
    signaturePath: path.resolve(positional[1] ?? path.join(root, "marketplace", "release-manifest.sig.json")),
    keyId,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = verifyPinnedReleaseSignature(parseArgs(process.argv.slice(2)));
    process.stdout.write(`${JSON.stringify({ ok: true, ...result })}\n`);
  } catch (error) {
    process.stdout.write(
      `${JSON.stringify({ ok: false, errorCode: error.errorCode ?? "VERIFY_FAILED", message: error.message })}\n`,
    );
    process.exitCode = 1;
  }
}
