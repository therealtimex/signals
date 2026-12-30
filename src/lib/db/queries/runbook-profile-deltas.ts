/**
 * Applies the profile changes a runbook suggests (`profileDeltas`, #733 Phase 2) once a person has
 * confirmed them. The suggested values come from web pages: nothing here applies one unasked, and no
 * error repeats one. The only stored value in an error is the employer a refused title belongs to.
 */
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { AgentToolError, type AgentToolErrorCode } from "@/lib/agent-tools/types";
import { identityProfileHref, normalizePlatformHandle } from "@/lib/contact-identity-handle";
import { db } from "@/lib/db/client";
import type { ContactDTO } from "@/lib/db/queries/contact-dto";
import {
  getContactRunbookState,
  serializeContactRunbook,
  type ContactRunbookView,
  type RunbookFreshness,
} from "@/lib/db/queries/contact-runbooks";
import { updateContactWithProfile } from "@/lib/db/queries/contact-profile-writes";
import { isSharedEmployment, resolveCurrentEmployment } from "@/lib/db/queries/contact-employments";
import { getContactById, recalcEnrichment } from "@/lib/db/queries/contacts";
import { updateIdentity } from "@/lib/db/queries/identities";
import { findOrgByName } from "@/lib/db/queries/orgs";
import { pickPrimaryIdentity, pickProfileFieldIdentity } from "@/lib/db/queries/resolve-contact-profile";
import { assembleRunbookEvidence } from "@/lib/db/queries/runbook-evidence";
import { contactBlock } from "@/lib/db/queries/runbook-jobs";
import { contactRunbooks } from "@/lib/db/schema";
import type { ContactEmployment, ContactIdentity } from "@/lib/db/types";
import { resolveSurvivingOrgId } from "@/lib/orgs/tombstone";
import { normalizeHttpUrl, RUNBOOK_MAX_PROFILE_DELTAS } from "@/lib/runbook/contract";
import { PROFILE_DELTA_FIELD_ENUM } from "@/lib/runbook/enums";

const LIVE_VALUE_MAX = 1_000;

/**
 * A change is named by its field and both values, copied from the runbook, and not by a position or
 * an id: a request can only mean the values the person was shown.
 */
export const applyRunbookDeltasSchema = z
  .object({
    changes: z
      .array(
        z
          .object({
            field: z.enum(PROFILE_DELTA_FIELD_ENUM),
            // No cap: it is the contact's own value, and a bio can have any length.
            crmValue: z.string().nullable(),
            liveValue: z.string().min(1).max(LIVE_VALUE_MAX),
          })
          .strict(),
      )
      .min(1)
      .max(RUNBOOK_MAX_PROFILE_DELTAS)
      .refine((changes) => new Set(changes.map((change) => change.field)).size === changes.length, {
        message: "Choose one change for each field",
      }),
  })
  .strict();

type ConfirmedChange = z.output<typeof applyRunbookDeltasSchema>["changes"][number];
type DeltaField = ConfirmedChange["field"];

export type ApplyRunbookDeltasResult = {
  contactId: string;
  runbookId: string;
  /** `already_applied` when the contact had every value before this call, so nothing was written. */
  outcome: "applied" | "already_applied";
  changes: Array<{ field: DeltaField; outcome: "applied" | "already_applied" }>;
  freshness: RunbookFreshness;
};

function refuse(
  code: AgentToolErrorCode,
  reason: string,
  message: string,
  field?: DeltaField,
  more: Record<string, unknown> = {},
): never {
  throw new AgentToolError(code, message, { reason, ...(field ? { field } : {}), ...more });
}

/** Text of only spaces is no value, as the contact page reads it. */
const plain = (value: string | null | undefined) => value?.trim() || null;

/** Host and path, so `http://www.x.com/ann/` and `https://x.com/ann` name one profile. */
function profileKey(value: string | null): string | null {
  const url = value ? normalizeHttpUrl(value) : null;
  if (!url) return null;
  const { hostname, pathname } = new URL(url);
  return `${hostname.replace(/^www\./, "")}${pathname.replace(/\/+$/, "")}`.toLowerCase();
}

/** The one identity a channel's text names by platform, handle or profile link; none if it fits several. */
function identityNamed(text: string, identities: ContactIdentity[]): ContactIdentity | null {
  const name = text.trim().toLowerCase();
  const link = profileKey(text);
  const named = identities.filter((identity) => {
    const handle = normalizePlatformHandle(identity.platform, identity.platformHandle ?? "").toLowerCase();
    return (
      identity.platform === (name === "twitter" ? "x" : name) ||
      (handle !== "" && handle.replace(/^@/, "") === name.replace(/^@/, "")) ||
      (link !== null && profileKey(identityProfileHref(identity)) === link)
    );
  });
  return named.length === 1 ? named[0] : null;
}

const activeIdentities = (contact: ContactDTO) => contact.identities.filter((identity) => identity.isActive);

/** Whether the contact already has the suggested value. */
function hasLiveValue(contact: ContactDTO, { field, liveValue }: ConfirmedChange): boolean {
  switch (field) {
    case "company": {
      if (plain(contact.company) === plain(liveValue)) return true;
      // The org keeps its own spelling, so "ACME" on a contact of "Acme" is no change.
      const orgId = contact.currentEmployment?.orgId;
      return orgId !== undefined && findOrgByName(liveValue)?.id === orgId;
    }
    case "title":
    case "bio":
      return plain(contact[field]) === plain(liveValue);
    case "primary_channel": {
      // Only a marked account counts. With none marked, screens and tools each fall back to another one.
      const named = identityNamed(liveValue, activeIdentities(contact));
      const marked = contact.identities.filter((identity) => identity.isPrimary);
      return named !== null && marked.length === 1 && marked[0].id === named.id;
    }
    case "identity":
      return false;
  }
}

/** Whether the contact still has the value the suggestion would replace. */
function hasCrmValue(contact: ContactDTO, { field, crmValue }: ConfirmedChange): boolean {
  switch (field) {
    case "company":
    case "title":
    case "bio":
      return plain(contact[field]) === plain(crmValue);
    case "primary_channel": {
      // The research reads active accounts only, so an inactive one can't make the old value ambiguous.
      const active = activeIdentities(contact);
      if (plain(crmValue) === null) return !active.some((identity) => identity.isPrimary);
      const named = identityNamed(crmValue!, active);
      return named !== null && named.id === pickPrimaryIdentity(active)?.id;
    }
    case "identity":
      return false;
  }
}

/** The employer the research was given, also after its organization was merged into another one. */
function researchedOrgId(runbook: ContactRunbookView): string | undefined {
  const { orgIds } = runbook.sourceWindow as { orgIds?: string[] };
  return orgIds?.[0] && resolveSurvivingOrgId(orgIds[0]);
}

/**
 * Whether the job that a title would be written to is the one the title is about: a shared job at the
 * employer the research was given, or at the company that the same runbook suggests. That company can
 * be a private organization: confirming it stores a shared job there.
 */
function isResearchedJob(job: ContactEmployment, runbook: ContactRunbookView): boolean {
  if (job.scope !== "shared") return false;
  if (job.orgId === researchedOrgId(runbook)) return isSharedEmployment(job);
  return runbook.profileDeltas.some(
    ({ field, liveValue }) => field === "company" && findOrgByName(liveValue)?.id === job.orgId,
  );
}

/** The name of the employer the research was given, or null when the contact has no shared job there now. */
function researchedEmployer(contact: ContactDTO, runbook: ContactRunbookView): string | null {
  const orgId = researchedOrgId(runbook);
  return contact.employments.find((job) => job.orgId === orgId && isSharedEmployment(job))?.orgName ?? null;
}

function writePrimaryChannel(contact: ContactDTO, channel: string): void {
  const target = identityNamed(channel, activeIdentities(contact));
  if (!target) {
    refuse(
      "CONFLICT",
      "channel_not_an_account",
      "The suggested primary channel does not name exactly one of the contact's active accounts.",
      "primary_channel",
    );
  }
  for (const identity of contact.identities) {
    if (identity.isPrimary && identity.id !== target.id) updateIdentity(identity.id, { isPrimary: 0 });
  }
  updateIdentity(target.id, { isPrimary: 1 });
}

/**
 * Applies the confirmed changes, all or none, in one IMMEDIATE transaction. Throws `AgentToolError`
 * with a `details.reason` when it refuses, and then nothing is written. A private runbook is refused
 * unless `includeLocalOnly` is set, before anything about its suggestions is checked, so the answer
 * can't confirm a guess.
 */
export function applyRunbookDeltas(input: {
  contactId: string;
  runbookId: string;
  changes: ConfirmedChange[];
  includeLocalOnly?: boolean;
  now?: number;
}): ApplyRunbookDeltasResult {
  const { contactId, runbookId, changes } = input;
  return db.transaction(
    (tx): ApplyRunbookDeltasResult => {
      const blocked = contactBlock(contactId, tx);
      if (blocked) {
        refuse(blocked.reason === "contact_not_found" ? "NOT_FOUND" : "CONFLICT", blocked.reason, blocked.message);
      }
      const row = tx
        .select()
        .from(contactRunbooks)
        .where(and(eq(contactRunbooks.id, runbookId), eq(contactRunbooks.contactId, contactId)))
        .get();
      if (!row) refuse("NOT_FOUND", "runbook_not_found", "This contact has no such runbook.");
      if (row.status !== "active") {
        refuse("CONFLICT", "runbook_not_active", "A newer runbook replaced this one. Review its suggestions instead.");
      }
      if (row.scope !== "shared" && !input.includeLocalOnly) {
        refuse("CONFLICT", "runbook_private", "This runbook is private. Set includeLocalOnly=true to apply its suggestions.");
      }

      const runbook = serializeContactRunbook(row);
      const suggestions = runbook.profileDeltas;
      const contact = getContactById(contactId)!;
      const toWrite = new Set<DeltaField>();
      for (const change of changes) {
        const { field } = change;
        if (field === "identity") {
          refuse(
            "VALIDATION_ERROR",
            "identity_not_supported",
            "A new account can't be attached from a suggestion. Add it to the contact yourself.",
            field,
          );
        }
        const suggested = suggestions.some(
          (delta) =>
            delta.field === field && delta.crmValue === change.crmValue && delta.liveValue === change.liveValue,
        );
        if (!suggested) {
          refuse("CONFLICT", "suggestion_mismatch", `The runbook does not suggest this change of ${field}.`, field);
        }
        if (hasLiveValue(contact, change)) continue;
        if (!hasCrmValue(contact, change)) {
          refuse(
            "CONFLICT",
            "contact_changed",
            `The contact's ${field} is not the value this suggestion was made against. Review it again.`,
            field,
          );
        }
        toWrite.add(field);
      }

      const readState = () => getContactRunbookState(contactId, row.goal, { now: input.now });
      const { freshness } = readState();
      if (toWrite.size > 0) {
        const live = (field: DeltaField) => changes.find((change) => change.field === field)?.liveValue;
        if (toWrite.has("title") && !toWrite.has("company")) {
          const job = resolveCurrentEmployment(contactId);
          if (!job) {
            refuse(
              "CONFLICT",
              "title_needs_company",
              "A title is kept with the contact's current company, and it has none. Apply a company that this runbook suggests too, or edit the contact.",
              "title",
            );
          }
          if (!isResearchedJob(job, runbook)) {
            refuse(
              "CONFLICT",
              "contact_changed",
              "The contact's current job is not the one this suggestion was made against. If the title is right, edit the contact.",
              "title",
              { employer: researchedEmployer(contact, runbook) },
            );
          }
        }
        // A bio given when the contact was created is on no account, so an edit may replace it (#561).
        const bioAccount = pickProfileFieldIdentity(contact.identities, "bio");
        if (toWrite.has("bio") && bioAccount && !bioAccount.isActive && plain(bioAccount.bio)) {
          refuse(
            "CONFLICT",
            "bio_from_inactive_account",
            "The contact's bio comes from an inactive account, so it can't be replaced from a suggestion.",
            "bio",
          );
        }
        const setsJob = toWrite.has("company") || toWrite.has("title");
        if (setsJob || toWrite.has("bio")) {
          const edit = updateContactWithProfile(
            contactId,
            {
              ...(toWrite.has("company") ? { company: live("company") } : {}),
              // A new company starts without a title, so a confirmed one goes with it even when the
              // contact already had it.
              ...(setsJob ? { title: live("title") } : {}),
              ...(toWrite.has("bio") ? { bio: live("bio") } : {}),
            },
            "manual:update_contact",
            // The person confirmed exactly this change, and it is stored or refused as a whole (#747).
            { isByHand: true },
          )!;
          // An ordinary edit saves the rest and reports this. A confirmed change is stored or refused.
          if (edit.notStored.length > 0) {
            refuse(
              "CONFLICT",
              "no_account_for_bio",
              "A bio is kept on one of the contact's accounts, and it has none.",
              "bio",
            );
          }
        }
        if (toWrite.has("primary_channel")) writePrimaryChannel(contact, live("primary_channel")!);
        recalcEnrichment(contactId);

        // One change can undo another: a new primary account brings its own bio.
        const updated = getContactById(contactId)!;
        const lost = changes.find((change) => !hasLiveValue(updated, change));
        if (lost) {
          refuse(
            "CONFLICT",
            "changes_conflict",
            `The contact would not keep the new ${lost.field} with the other changes. Apply them one at a time.`,
            lost.field,
          );
        }

        // The runbook's own suggestion must not make it stale. One that was stale stays stale.
        if (freshness === "fresh") {
          tx.update(contactRunbooks)
            .set({
              evidenceHash: assembleRunbookEvidence(contactId, row.goal)!.evidenceHash,
              updatedAt: input.now ?? Math.floor(Date.now() / 1000),
            })
            .where(eq(contactRunbooks.id, row.id))
            .run();
        }
      }

      return {
        contactId,
        runbookId,
        outcome: toWrite.size > 0 ? "applied" : "already_applied",
        changes: changes.map(({ field }) => ({ field, outcome: toWrite.has(field) ? "applied" : "already_applied" })),
        freshness: readState().freshness,
      };
    },
    { behavior: "immediate" },
  );
}
