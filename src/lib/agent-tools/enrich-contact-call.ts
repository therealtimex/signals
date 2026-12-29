import type { z } from "zod";
import type { enrichContactSchema } from "@/lib/agent-tools/schemas";
import { AgentToolError } from "@/lib/agent-tools/types";
import { enrichContactSync } from "@/lib/agents/tools/enrich-contact";
import type { EnrichContactResult, EnrichFieldResult } from "@/lib/agents/types";
import {
  CONTACT_ALIAS_MAX_LENGTH,
  CONTACT_ALIASES_MAX,
  mergeContactAliases,
} from "@/lib/contact-aliases";
import { db } from "@/lib/db/client";
import { findOwnerConnection } from "@/lib/db/queries/connect-goal";
import { getContactById, getOwnerContactId } from "@/lib/db/queries/contacts";
import { projectOwnerConnectedTo } from "@/lib/graph/relationship-edges";
import { createCardMatcher } from "@/lib/platforms/gmail/find-known-contact";
import { takeNameOf } from "@/lib/platforms/gmail/update-known-contact";
import { withGoalWriteRun } from "@/lib/workflows/goal-tactic-dispatch-outcome";

type EnrichContactInput = z.infer<typeof enrichContactSchema>;
type EnrichContactAnswer = EnrichContactResult & { connectionProjected?: boolean; dryRun?: true };

/** Thrown to take a dry run back. Never leaves `enrichContactCall`. */
class DryRunRollback extends Error {
  constructor(readonly answer: EnrichContactAnswer) {
    super("dry run");
  }
}

/**
 * One `enrich_contact` call, in one transaction. A dry run is the same call, rolled back at the end,
 * so the two can't disagree (#749).
 *
 * Not async on purpose: everything here has to be over, and in the database, before the rollback.
 * Work that is started for later (a job, a request, a file) would survive a dry run.
 */
export function enrichContactCall(input: EnrichContactInput): EnrichContactAnswer {
  const { contactId, linkedinConnection, runId, dryRun, strict, createEmployerOrgs, includeLocalOnly,
    requireEvidence, fieldSources, person, ...data } = input;

  const write = (): EnrichContactAnswer => {
    const named = person && takeName(contactId, person, includeLocalOnly);
    const result: EnrichContactAnswer = enrichContactSync(contactId, data, undefined, {
      createEmployerOrgs,
      showPrivate: includeLocalOnly ?? false,
      requireEvidence,
      fieldSources,
    });
    if (named) {
      result.fields?.unshift(named.field);
      if (named.field.outcome === "written") result.fieldsUpdated.unshift("name");
      result.previousScore = named.previousScore;
    }
    if (linkedinConnection) {
      const { isProjected, field } = recordConnection(contactId, includeLocalOnly);
      result.fields?.push(field);
      result.connectionProjected = isProjected;
    }
    if (strict) refuseMissingDependencies(result.fields ?? []);
    return result;
  };

  try {
    return db.transaction(() => {
      checkContactAndAliases(contactId, data.aliases);
      const answer = linkedinConnection ? withGoalWriteRun(runId, write) : write();
      if (dryRun) throw new DryRunRollback(answer);
      return answer;
    }, { behavior: "immediate" });
  } catch (error) {
    if (error instanceof DryRunRollback) return asDryRun(error.answer);
    throw error;
  }
}

function checkContactAndAliases(contactId: string, aliases: string[] | undefined): void {
  const contact = getContactById(contactId);
  if (!contact) {
    throw new AgentToolError("NOT_FOUND", `Contact not found: ${contactId}`);
  }
  if (!aliases) return;
  const merged = mergeContactAliases(contact.aliases, aliases, contact.name);
  // The schema caps the raw string; NFKC normalization can lengthen it (e.g. "\uFDFA" → 18 chars).
  const tooLong = merged.added.find((alias) => alias.length > CONTACT_ALIAS_MAX_LENGTH);
  if (tooLong !== undefined) {
    throw new AgentToolError(
      "VALIDATION_ERROR",
      `An alias holds at most ${CONTACT_ALIAS_MAX_LENGTH} characters after normalization; this one has ${tooLong.length}.`,
      { field: "aliases", value: tooLong },
    );
  }
  if (merged.aliases.length > CONTACT_ALIASES_MAX) {
    throw new AgentToolError(
      "VALIDATION_ERROR",
      `A contact holds at most ${CONTACT_ALIASES_MAX} aliases; this write would make ${merged.aliases.length}.`,
      { field: "aliases", existing: contact.aliases.length, adding: merged.added.length },
    );
  }
}

/** Give the contact the name of the person, by the rule of `create_contact` (#766). */
function takeName(contactId: string, { name, byAddress }: NonNullable<EnrichContactInput["person"]>, includeLocalOnly?: boolean) {
  const previousScore = getContactById(contactId, { sharedOnly: !includeLocalOnly })!.enrichmentScore;
  const contact = getContactById(contactId)!;
  const isTaken = takeNameOf(contact, { name }, createCardMatcher().otherNames, { source: "agent:enrich_contact", completes: byAddress === true });
  const stored = getContactById(contactId)!.name;
  const outcome = isTaken ? "written" : stored === name ? "already_present" : "kept_existing";
  const field: EnrichFieldResult = { field: "name", outcome, stored };
  return { field, previousScore };
}

function recordConnection(contactId: string, includeLocalOnly?: boolean): { isProjected: boolean; field: EnrichFieldResult } {
  const field = "linkedinConnection";
  const before = findOwnerConnection(contactId, { sharedOnly: !includeLocalOnly, evenIfArchived: true });
  const isProjected = Boolean(projectOwnerConnectedTo(contactId, "import:linkedin_csv", "shared", { evenIfArchived: true }));
  const ownerId = getOwnerContactId();
  if (!ownerId) return { isProjected, field: { field, outcome: "missing_dependency", missing: "owner" } };
  if (ownerId === contactId) return { isProjected, field: { field, outcome: "refused", reason: "is_owner" } };
  if (before) return { isProjected, field: { field, outcome: "already_present" } };
  if (isProjected) return { isProjected, field: { field, outcome: "written" } };
  return { isProjected, field: { field, outcome: "refused", reason: "not_stored" } };
}

/** `strict`: throwing takes the whole call back. */
function refuseMissingDependencies(fields: EnrichFieldResult[]): void {
  const names = fields.flatMap(({ outcome, field, index, missing }) =>
    outcome === "missing_dependency" ? [`${field}${index === undefined ? "" : `[${index}]`} (needs ${missing})`] : []);
  if (names.length === 0) return;
  throw new AgentToolError(
    "MISSING_DEPENDENCY",
    `Nothing was stored, because strict is on and something is missing for: ${names.join(", ")}.`,
    {
      // The other outcomes describe writes that are taken back now, so they would be wrong here.
      fields: fields.map((result) =>
        result.outcome === "missing_dependency"
          ? result
          : { field: result.field, ...(result.index === undefined ? {} : { index: result.index }), outcome: "not_applied" }),
    },
  );
}

/** Without the ids of organizations that the rollback took back. */
function asDryRun(answer: EnrichContactAnswer): EnrichContactAnswer {
  const created = new Set(
    answer.organizations?.flatMap((org) => (org.result === "created" ? [org.orgId] : [])),
  );
  const withoutCreatedId = <T extends { orgId?: string }>(value: T): T => {
    const { orgId, ...rest } = value;
    return orgId !== undefined && created.has(orgId) ? (rest as T) : value;
  };
  return {
    ...answer,
    dryRun: true,
    fields: answer.fields?.map((field) => (field.job ? { ...field, job: withoutCreatedId(field.job) } : field)),
    ...(answer.organizations ? { organizations: answer.organizations.map(withoutCreatedId) } : {}),
  };
}
