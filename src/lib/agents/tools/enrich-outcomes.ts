/**
 * What `enrich_contact` answers about each field (#749). Everything here compares the rows as they
 * were before a write with the rows after it, so the answer can't say more than was stored. The
 * writer in `enrich-contact.ts` adds only why it skipped a field.
 */
import { isDeepStrictEqual } from "node:util";
import type {
  EnrichDependency,
  EnrichedJob,
  EnrichFieldResult,
  EnrichOrgResult,
} from "@/lib/agents/types";
import { mergeContactAliases, normalizeContactAlias } from "@/lib/contact-aliases";
import { orgDedupeKey } from "@/lib/db/backfills/org-names";
import { normalizeChannelValue } from "@/lib/db/channel-types";
import type { ContactDTO } from "@/lib/db/queries/contact-dto";
import { getOrgById } from "@/lib/db/queries/orgs";
import { parseContactMetadata } from "@/lib/db/queries/resolve-contact-profile";
import type { RejectedCompany } from "@/lib/orgs/rejected-links";
import type { ContactChannel, ContactEmployment, Org } from "@/lib/db/types";

/** A result with the row of the job it is about; `finish` turns the row into `job`. */
export type FieldOnJob = EnrichFieldResult & { jobId?: string };

export function isBlank(value: string | null | undefined): boolean {
  return !value?.trim();
}

function isSameText(a: string, b: string): boolean {
  return a.trim() === b.trim();
}

/** A field that holds one text and is only filled when it is empty. */
export function textOutcome(
  field: string,
  sent: string,
  before: string | null,
  after: string | null,
  /** `present`: how the sent value is stored already, when comparing the texts can't tell. */
  { missing, present, rejectedCompany }: { missing?: EnrichDependency; present?: string; rejectedCompany?: RejectedCompany } = {},
): EnrichFieldResult {
  if (isBlank(sent)) return { field, outcome: "refused", reason: "blank" };
  if (rejectedCompany) return { field, outcome: "refused", reason: "rejected_company", rejectedCompany };
  if (missing) return { field, outcome: "missing_dependency", missing };
  if (before) {
    const isPresent = present !== undefined || isSameText(sent, before);
    return { field, outcome: isPresent ? "already_present" : "kept_existing", stored: present ?? before };
  }
  if (after) return { field, outcome: "written", stored: after };
  return { field, outcome: "refused", reason: "not_stored" };
}

export function channelOutcome(
  field: "email" | "phone",
  sent: string,
  before: ContactDTO,
  after: ContactDTO,
): EnrichFieldResult {
  const primary = field === "email" ? "primaryEmail" : "primaryPhone";
  const normalized = isBlank(sent) ? "" : normalizeChannelValue(field, sent);
  // A phone without a digit has the empty text as its normalized value; such ones aren't all the same.
  const known = before.channels.find((channel) =>
    channel.channelType === field &&
    (normalized ? channel.valueNormalized === normalized : isSameText(channel.value, sent)));
  return textOutcome(field, sent, before[primary], after[primary], { present: known?.value });
}

function listOutcome(
  field: string,
  lists: { added: string[]; alreadyPresent: string[]; notStored: string[] },
): EnrichFieldResult {
  const filled = Object.fromEntries(Object.entries(lists).filter(([, items]) => items.length > 0));
  if (lists.added.length > 0) return { field, outcome: "written", ...filled };
  if (lists.alreadyPresent.length > 0) return { field, outcome: "already_present", ...filled };
  return { field, outcome: "refused", reason: lists.notStored.length > 0 ? "not_stored" : "blank", ...filled };
}

/** Tags without outer spaces, once each and without empty ones. */
export function trimTags(tags: string[]): string[] {
  return [...new Set(tags.map((tag) => tag.trim()).filter(Boolean))];
}

export function tagsOutcome(sent: string[], before: string[], after: string[]): EnrichFieldResult {
  const had = new Set(trimTags(before));
  const has = new Set(trimTags(after));
  const tags = trimTags(sent);
  return listOutcome("tags", {
    added: tags.filter((tag) => !had.has(tag) && has.has(tag)),
    alreadyPresent: tags.filter((tag) => had.has(tag) && has.has(tag)),
    notStored: tags.filter((tag) => !has.has(tag)),
  });
}

export function aliasOutcome(sent: string[], before: ContactDTO, after: ContactDTO): EnrichFieldResult {
  const added = after.aliases.filter((alias) => !before.aliases.includes(alias));
  const others = [...new Set(sent.map(normalizeContactAlias))].filter((alias) => !added.includes(alias));
  // Known in another spelling, or as the contact's own name.
  const isKnown = (alias: string) => mergeContactAliases(after.aliases, [alias], after.name).added.length === 0;
  return listOutcome("aliases", {
    added,
    alreadyPresent: others.filter((alias) => alias && isKnown(alias)),
    notStored: others.filter((alias) => alias && !isKnown(alias)),
  });
}

/**
 * Only which of the sent keys are stored now. `get_contact` doesn't show a contact's metadata, so the
 * answer must not tell whether a key was there before, or whether a guessed value was right.
 * A key that isn't in `taken` was left out by the call, so it counts as not stored without a comparison.
 */
export function metadataOutcome(
  sent: Record<string, unknown>,
  after: string | null,
  taken: Record<string, unknown>,
): EnrichFieldResult {
  const field = "metadata";
  const has = parseContactMetadata(after) ?? {};
  // react-doctor-disable-next-line react-doctor/no-json-parse-stringify-clone -- not a copy: this is the form in which the values are stored
  const entries = Object.entries(JSON.parse(JSON.stringify(sent)) as Record<string, unknown>);
  if (entries.length === 0) return { field, outcome: "refused", reason: "blank" };
  const isStored = ([key, value]: [string, unknown]) =>
    Object.hasOwn(taken, key) && Object.hasOwn(has, key) && isDeepStrictEqual(has[key], value);
  const keys = entries.filter(isStored).map(([key]) => key);
  const notStored = entries.filter((entry) => !isStored(entry)).map(([key]) => key);
  return {
    field,
    ...(keys.length > 0 ? { outcome: "written", keys } : { outcome: "refused", reason: "not_stored" }),
    ...(notStored.length > 0 ? { notStored } : {}),
  };
}

export function observedEmailOutcome(
  index: number,
  before: ContactChannel | undefined,
  after: ContactChannel | undefined,
): EnrichFieldResult {
  const at = { field: "observedEmails", index };
  if (!after) return { ...at, outcome: "refused", reason: "not_stored" };
  if (!before) return { ...at, outcome: "written", stored: after.value, changed: ["address"] };
  if (before.metadata === after.metadata) return { ...at, outcome: "already_present", stored: after.value };
  return { ...at, outcome: "written", stored: after.value, changed: ["evidence"] };
}

export function employmentOutcome(
  index: number,
  sent: { startedAt?: number | null; endedAt?: number | null; isCurrent: boolean },
  before: ContactEmployment | undefined,
  after: ContactEmployment | undefined,
): EnrichFieldResult {
  const at = { field: "employmentObservations", index };
  if (!after) return { ...at, outcome: "refused", reason: "not_stored" };
  const parts = ["startedAt", "endedAt", "isCurrent"] as const;
  const changed: string[] = before ? parts.filter((part) => before[part] !== after[part]) : ["job"];
  if (before && before.metadata !== after.metadata) changed.push("evidence");
  const kept = parts.filter((part) => sent[part] != null && sent[part] !== after[part]);
  return {
    ...at,
    outcome: changed.length > 0 ? "written" : kept.length > 0 ? "kept_existing" : "already_present",
    ...(changed.length > 0 ? { changed } : {}),
    ...(kept.length > 0 ? { kept } : {}),
  };
}

/** The result for a value that the caller isn't shown: that there is one, not whether the sent one is the same. */
function withoutStored({ stored: _stored, ...result }: EnrichFieldResult): EnrichFieldResult {
  return result.outcome === "already_present" ? { ...result, outcome: "kept_existing" } : result;
}

/** Of `email`, `phone` and `observedEmails`, when the stored address is a private channel. */
export function hidePrivateChannel(result: EnrichFieldResult, after: ContactDTO): EnrichFieldResult {
  const isPrivate = after.channels.some((channel) => channel.scope === "local_only" && channel.value === result.stored);
  return isPrivate ? withoutStored(result) : result;
}

/** Collects the organizations a call found or created, and describes the jobs at the end of it. */
export function createOrgLog({ showPrivate }: { showPrivate: boolean }) {
  const organizations: EnrichOrgResult[] = [];
  const seen = new Set<string>();

  // About a private organization the answer says that it is there, as `get_contact` does.
  function visibleOrg(orgId: string): Org | undefined {
    const org = getOrgById(orgId);
    return org && (org.scope === "shared" || showPrivate) ? org : undefined;
  }

  return {
    /** `orgId`: the organization of the stored job. `known`: the one with this name before the write. */
    add(name: string, known: Org | undefined, orgId: string | undefined): void {
      const key = orgId ?? orgDedupeKey(name);
      if (seen.has(key)) return;
      seen.add(key);
      const org = orgId === undefined ? undefined : visibleOrg(orgId);
      organizations.push({
        name,
        result: known ? "found" : orgId === undefined ? "not_created" : "created",
        ...(org ? { orgId: org.id, storedName: org.name } : {}),
      });
    },

    finish(fields: FieldOnJob[], after: ContactDTO): { results: EnrichFieldResult[]; organizations: EnrichOrgResult[] } {
      const results = fields.map(({ jobId, ...result }) => {
        const row = after.employments.find((job) => job.id === jobId);
        if (!row || result.outcome === "refused" || result.outcome === "missing_dependency") return result;
        const org = visibleOrg(row.orgId);
        if (!org || (row.scope === "local_only" && !showPrivate)) return withoutStored(result);
        const job: EnrichedJob = {
          orgId: org.id,
          orgName: org.name,
          title: row.title,
          startedAt: row.startedAt,
          endedAt: row.endedAt,
          isCurrent: row.isCurrent,
        };
        return { ...result, job };
      });
      return { results, organizations };
    },
  };
}
