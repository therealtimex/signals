/**
 * What an approval of a source or claim covers, and whether it still holds (#562).
 *
 * `approve_launch_evidence` stores a hash of the approved entry inside the approval (`boundTo`). The
 * approval counts only while the entry still has that hash. For a source that includes the title and
 * text it points to; a claim stands for its own words, whatever happens to its source. An approval
 * without `boundTo` came through `upsert_launch` and counts as it always did.
 */
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { getContentItem } from "@/lib/db/queries/content";
import { launches } from "@/lib/db/schema";
import { approvalBindingSchema, userApprovalSchema } from "@/lib/writing/contracts";
import { canonicalJson, sha256, sha256Canonical } from "@/lib/writing/hash";

type Entry = Record<string, unknown>;

/**
 * Server-owned key on `launches.metadata.writing`. No caller sets it, and the agent tools and launch
 * routes don't return it. The dashboard's launch page gets the whole row, with the hidden texts too.
 */
export const EVIDENCE_KEY = "evidenceKey";

function object(value: unknown): Entry {
  if (typeof value === "string") {
    try { return object(JSON.parse(value)); } catch { return {}; }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Entry : {};
}

function entries(value: unknown): Entry[] {
  return Array.isArray(value) ? value.map(object) : [];
}

function omit(entry: Entry, keys: string[]): Entry {
  const omitted = new Set(keys);
  return Object.fromEntries(Object.entries(entry).filter(([key]) => !omitted.has(key)));
}

/** What a source points to outside its own entry; `null` when that can't be read any more. */
function linkedContent(source: Entry): string | null {
  if (source.kind === "content_item") {
    const item = typeof source.contentItemId === "string" ? getContentItem(source.contentItemId) : undefined;
    return item ? canonicalJson({ title: item.title, body: item.body }) : null;
  }
  if (source.kind === "brief") {
    if (typeof source.launchId !== "string") return null;
    const launch = db.select({ brief: launches.brief }).from(launches).where(eq(launches.id, source.launchId)).get();
    return launch ? canonicalJson({ brief: launch.brief }) : null;
  }
  return "";
}

/** The current hash of the content a source copied its `sha256` from; `null` when it can't be read. */
export function currentContentHash(source: Entry): string | null {
  if (source.kind === "content_item") {
    const item = typeof source.contentItemId === "string" ? getContentItem(source.contentItemId) : undefined;
    return item ? sha256(item.body ?? "") : null;
  }
  try {
    return typeof source.path === "string" && existsSync(source.path) ? sha256(readFileSync(source.path)) : null;
  } catch {
    return null;
  }
}

// Fetch and entry times say nothing about the text; `sha256`, `contentType` and `direction` are
// derived by the server and refreshed on any write.
const SOURCE_FIELDS_NOT_APPROVED = ["sensitivity", "retrievedAt", "enteredAt", "sha256", "contentType", "direction"];
// An entry stored before #562 can hold the body that the view shows; the item's own body counts.
const CONTENT_ITEM_FIELDS_NOT_APPROVED = [...SOURCE_FIELDS_NOT_APPROVED, "body"];
const CLAIM_FIELDS_NOT_APPROVED = ["outputApproval", "includeInOutput"];

/** Hash of everything a context approval covers; `null` when the source can't be read. */
export function sourceBindingHash(source: Entry): string | null {
  const content = source.kind === "file" ? currentContentHash(source) : linkedContent(source);
  const notApproved = source.kind === "content_item" ? CONTENT_ITEM_FIELDS_NOT_APPROVED : SOURCE_FIELDS_NOT_APPROVED;
  return content === null ? null : sha256Canonical({ entry: omit(source, notApproved), content });
}

/** Hash of everything an output approval covers. */
export function claimBindingHash(claim: Entry): string {
  return sha256Canonical({ entry: omit(claim, CLAIM_FIELDS_NOT_APPROVED) });
}

function holds(approval: unknown, currentHash: () => string | null): boolean {
  const parsed = userApprovalSchema.safeParse(approval);
  if (!parsed.success) return false;
  if (parsed.data.boundTo === undefined) return true;
  const binding = approvalBindingSchema.safeParse(parsed.data.boundTo);
  return binding.success && binding.data.sha256 === currentHash();
}

export function isBoundApproval(approval: unknown): boolean {
  return object(approval).boundTo !== undefined;
}

export function contextApprovalHolds(source: Entry): boolean {
  return holds(object(source.sensitivity).contextApproval, () => sourceBindingHash(source));
}

export function outputApprovalHolds(claim: Entry): boolean {
  return holds(claim.outputApproval, () => claimBindingHash(claim));
}

/**
 * How a view shows that an approval was given by ID, in place of its binding. A caller can send the
 * approval back with it; the mark itself is never stored.
 */
export const GIVEN_BY_ID = "givenById";

/**
 * The approval an `upsert_launch` entry ends up with. One given by ID belongs to the server: a
 * candidate with the mark or a `boundTo` stands for the stored approval or for nothing. It never
 * becomes an approval without a binding, so a withdrawn one can't come back with what was read before.
 */
export function incomingApproval(candidate: unknown, stored: unknown): Entry | null {
  const parsed = userApprovalSchema.safeParse(candidate);
  if (!parsed.success) return null;
  const { boundTo, [GIVEN_BY_ID]: mark, ...approval } = parsed.data as Entry;
  const prior = object(stored);
  if (isBoundApproval(prior)) {
    const known = omit(prior, ["boundTo"]);
    // While a claim is hidden, its view leaves the note out.
    const withoutNote = { ...known, evidence: omit(object(known.evidence), ["note"]) };
    if (canonicalJson(approval) === canonicalJson(known)) return prior;
    if (mark !== undefined && canonicalJson(approval) === canonicalJson(withoutNote)) return prior;
  }
  return boundTo === undefined && mark === undefined ? approval : null;
}

/** Whether an entry's approval was given by ID, as stored or as a view shows it. */
export function claimsApprovalById(approval: unknown): boolean {
  return isBoundApproval(approval) || object(approval)[GIVEN_BY_ID] !== undefined;
}

/** Metadata without the key, for answers of the launch routes and for a write that ends the key. */
export function withoutEvidenceKey(metadata: Entry): Entry {
  const { writing } = metadata;
  if (typeof writing !== "object" || writing === null || !(EVIDENCE_KEY in writing)) return metadata;
  return { ...metadata, writing: omit(writing as Entry, [EVIDENCE_KEY]) };
}

function readEvidenceKey(writing: Entry): string | null {
  const key = writing[EVIDENCE_KEY];
  return typeof key === "string" && key.length >= 32 ? key : null;
}

/**
 * The launch's key for `evidenceRevision`, made on first use. It is random and stays in the database,
 * so every server process computes the same revision and nobody else can test a guess against it.
 * `upsert_launch` ends it when it sends sources, a spine or a brief, and the next read makes a new one.
 */
export function ensureEvidenceKey(launchId: string): string | null {
  const read = () => {
    const row = db.select({ metadata: launches.metadata }).from(launches).where(eq(launches.id, launchId)).get();
    const metadata = object(row?.metadata);
    return { metadata, writing: object(metadata.writing) };
  };
  const { writing } = read();
  const spine = object(writing.spine);
  if (![writing.sources, spine.sources, spine.claims].some((list) => entries(list).length > 0)) return null;
  const existing = readEvidenceKey(writing);
  if (existing) return existing;
  return db.transaction((tx) => {
    const current = read();
    const made = readEvidenceKey(current.writing);
    if (made) return made;
    const key = randomBytes(32).toString("base64url");
    tx.update(launches).set({
      metadata: JSON.stringify({ ...current.metadata, writing: { ...current.writing, [EVIDENCE_KEY]: key } }),
    }).where(eq(launches.id, launchId)).run();
    return key;
  }, { behavior: "immediate" });
}

/**
 * When the launch of a brief source was last written. Writing another launch's brief doesn't end this
 * launch's key, so with the text alone an unchanged revision would confirm a guess.
 */
function briefWrittenAt(source: Entry): number | null {
  if (source.kind !== "brief" || typeof source.launchId !== "string") return null;
  return db.select({ updatedAt: launches.updatedAt }).from(launches).where(eq(launches.id, source.launchId)).get()?.updatedAt ?? null;
}

/**
 * Changes whenever a source or claim of the launch changes, and not when an approval does. It is
 * keyed, because a plain hash would let a caller test guesses about a hidden text.
 */
export function evidenceRevision(launchId: string, writing: Entry, key: string): string {
  const source = (entry: Entry) => ({
    entry: omit(entry, ["sensitivity"]),
    content: linkedContent(entry),
    ...(entry.launchId !== launchId ? { writtenAt: briefWrittenAt(entry) } : {}),
  });
  const spine = object(writing.spine);
  return createHmac("sha256", key).update(canonicalJson({
    sources: entries(writing.sources).map(source),
    spineSources: entries(spine.sources).map(source),
    claims: entries(spine.claims).map((claim) => omit(claim, CLAIM_FIELDS_NOT_APPROVED)),
  })).digest("hex");
}

/** `null` when the launch has no key yet, so nobody can have read a revision. */
export function currentEvidenceRevision(launchId: string, writing: Entry): string | null {
  const key = readEvidenceKey(writing);
  return key ? evidenceRevision(launchId, writing, key) : null;
}
