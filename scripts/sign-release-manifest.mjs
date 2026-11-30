#!/usr/bin/env node
import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifestPath = path.resolve(
  process.argv[2] ?? path.join(root, "marketplace", "release-manifest.json"),
);
const signaturePath = path.resolve(
  process.argv[3] ?? path.join(root, "marketplace", "release-manifest.sig.json"),
);
// The public half of the signing key, published beside the signature so that a key pinned in the
// repo (marketplace/release-signing/<keyId>.pub.pem) can be checked against what the release used.
const publicKeyPath = path.resolve(
  process.argv[4] ?? path.join(path.dirname(signaturePath), "release-manifest.pub.pem"),
);
const encodedPrivateKey = process.env.SIGNALS_RELEASE_SIGNING_PRIVATE_KEY_B64;
const keyId = process.env.SIGNALS_RELEASE_SIGNING_KEY_ID;

if (!encodedPrivateKey || !keyId) {
  console.error(
    "SIGNALS_RELEASE_SIGNING_PRIVATE_KEY_B64 and SIGNALS_RELEASE_SIGNING_KEY_ID are required",
  );
  process.exit(1);
}
if (!/^[A-Za-z0-9._-]{1,128}$/.test(keyId)) {
  console.error("SIGNALS_RELEASE_SIGNING_KEY_ID must be a safe, non-empty key identifier");
  process.exit(1);
}
if (!fs.existsSync(manifestPath)) {
  console.error(`Release manifest not found: ${manifestPath}`);
  process.exit(1);
}
if (new Set([manifestPath, signaturePath, publicKeyPath]).size !== 3) {
  console.error("Release manifest, signature and public key paths must all be different");
  process.exit(1);
}

let privateKey;
try {
  privateKey = createPrivateKey(
    Buffer.from(encodedPrivateKey.replace(/\s/g, ""), "base64").toString("utf8"),
  );
} catch (error) {
  console.error(`Invalid release signing private key: ${error.message}`);
  process.exit(1);
}
if (privateKey.asymmetricKeyType !== "ed25519") {
  console.error(
    `Release signing key must be Ed25519, received ${privateKey.asymmetricKeyType ?? "unknown"}`,
  );
  process.exit(1);
}

const manifestBytes = fs.readFileSync(manifestPath);
const envelope = {
  schemaVersion: 1,
  algorithm: "Ed25519",
  keyId,
  manifest: path.basename(manifestPath),
  manifestSha256: createHash("sha256").update(manifestBytes).digest("hex"),
  signatureBase64: sign(null, manifestBytes, privateKey).toString("base64"),
};

const publicKey = createPublicKey(privateKey);
if (!verify(null, manifestBytes, publicKey, Buffer.from(envelope.signatureBase64, "base64"))) {
  console.error("The new signature does not verify with the signing key's own public key");
  process.exit(1);
}
const publicKeySha256 = createHash("sha256")
  .update(publicKey.export({ type: "spki", format: "der" }))
  .digest("hex");

fs.writeFileSync(signaturePath, `${JSON.stringify(envelope, null, 2)}\n`);
fs.writeFileSync(publicKeyPath, publicKey.export({ type: "spki", format: "pem" }));
console.log(`Signed ${path.basename(manifestPath)} with key ${keyId}`);
// A cross-check for the key pinned from its holder's copy (see docs/realtimex-marketplace-plugin.md).
// This line and the .pub.pem come from the same run and secret, so they confirm a pin, never source it.
console.log(`Release signing public key ${keyId}: sha256 ${publicKeySha256} (SPKI DER), written to ${path.basename(publicKeyPath)}`);
