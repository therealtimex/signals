import { createHash } from "node:crypto";
import { REPOST_SURFACE } from "@/lib/writing/surfaces";

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, entry]) => entry !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, normalize(entry)]),
    );
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalize(value));
}

export function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function sha256Canonical(value: unknown): string {
  return sha256(canonicalJson(value));
}

export function computeAuditInputHash(
  body: string | null | undefined,
  writing: Record<string, unknown>,
): string {
  const fields = [
    "platform",
    "surface",
    "targetId",
    "goal",
    "formulaId",
    "overlay",
    "core",
    "voiceProfile",
    "voicePrecedence",
    "spine",
    "units",
    "claimMap",
    "personality",
    // Rebinding an approved proposal to a different recipient, goal, or evidence set must stale the
    // audit — same body, different artifact. Absent on every non-composed variant, where `normalize`
    // drops the undefined entry and the hash is unchanged.
    "intent",
    // The same words above another post are another repost (#563).
    ...(writing.surface === REPOST_SURFACE ? ["repostOf"] : []),
  ];
  return sha256Canonical({
    body: body ?? null,
    ...Object.fromEntries(fields.map((key) => [key, writing[key]])),
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * A bound context approval lets an agent read a source; it changes no evidence and no permission to
 * publish, so it stays out of the spine hash and existing audits and approvals keep standing (#562).
 * Approvals without `boundTo` count as they always did, so no stored hash changes.
 */
function withoutBoundContextApproval(source: unknown): unknown {
  if (!isRecord(source) || !isRecord(source.sensitivity)) return source;
  const { contextApproval, ...sensitivity } = source.sensitivity;
  return isRecord(contextApproval) && contextApproval.boundTo !== undefined ? { ...source, sensitivity } : source;
}

export function computeSpineHash(spine: Record<string, unknown>): string {
  return sha256Canonical({
    sources: Array.isArray(spine.sources) ? spine.sources.map(withoutBoundContextApproval) : spine.sources,
    claims: spine.claims,
    message: spine.message,
  });
}

export function computeVoiceProfileHash(doc: Record<string, unknown>): string {
  const { version: _version, status: _status, approval: _approval, supersededBy: _supersededBy, hash: _hash, ...content } = doc;
  return sha256Canonical(content);
}
