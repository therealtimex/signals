import { z } from "zod";
import { namedWhenDropped } from "@/lib/agent-tools/ignored-keys";
import { privateFlag } from "@/lib/agent-tools/private-data";
import { EVIDENCE_ADDRESS_MAX_LENGTH, isEvidenceAddress } from "@/lib/contacts/web-research-page-state";
import { EVIDENCE_KINDS, EVIDENCE_STATES } from "@/lib/contacts/evidence-states";
import { CONTACT_GAPS } from "@/lib/db/missing-values";
import { PLATFORM_ENUM, PLATFORMS } from "@/lib/db/platforms";
import { CONTACT_FIT_TIER_ENUM } from "@/lib/contact-fit";
import {
  IDENTITY_PROVENANCE_KIND_ENUM,
  IDENTITY_PROVENANCE_OBSERVED_AT_MAX,
  IDENTITY_PROVENANCE_SOURCE_URL_MAX_LENGTH,
} from "@/lib/identity-provenance";
import {
  CONTACT_ALIAS_MAX_LENGTH,
  CONTACT_ALIASES_MAX,
  CONTACT_ALIASES_PER_WRITE_MAX,
} from "@/lib/contact-aliases";
import {
  RELATIONSHIP_GOAL_ENUM,
  RELATIONSHIP_GOAL_STATUS_ENUM,
} from "@/lib/relationship-goals";
import { INVALID_REPLY_THREAD, REPLY_THREAD_DESCRIPTION, replyThreadSchema } from "@/lib/rtx/reply-thread";
import { NURTURE_OBSERVED_FACTS, NURTURE_STEPS } from "@/lib/workflows/nurture-next-step";

const funnelStage = z.enum([
  "prospect",
  "engaged",
  "qualified",
  "opportunity",
  "customer",
  "advocate",
]);

const relationshipGoal = z.enum(RELATIONSHIP_GOAL_ENUM);
const relationshipGoalStatus = z.enum(RELATIONSHIP_GOAL_STATUS_ENUM);

const platform = z.enum(PLATFORMS as unknown as [string, ...string[]]);

const contactFitTier = z.enum(CONTACT_FIT_TIER_ENUM);

export const CONTACT_TAG_MAX_LENGTH = 200;

/** Where an identity came from (#571). kind is required whenever provenance is sent. */
export const identityProvenanceInputSchema = z
  .object({
    kind: z
      .enum(IDENTITY_PROVENANCE_KIND_ENUM)
      .describe(
        "self_declared: the subject linked this account on a profile they control (Luma profile, personal site, X bio). agent_verified: an agent corroborated it (name plus company or role). inferred: weaker match such as a search result. Strength: self_declared > agent_verified > inferred; a weaker kind never overwrites a stronger one already stored.",
      ),
    sourceUrl: z
      .string()
      .trim()
      .url()
      .max(IDENTITY_PROVENANCE_SOURCE_URL_MAX_LENGTH)
      .refine((value) => /^https?:\/\//i.test(value), { message: "sourceUrl must be http(s)" })
      .optional()
      .describe("Page that shows the evidence, e.g. the subject's Luma profile linking this account."),
    observedAt: z
      .number()
      .int()
      .positive()
      .max(IDENTITY_PROVENANCE_OBSERVED_AT_MAX, { message: "observedAt is unix seconds, not milliseconds" })
      .optional()
      .describe("Unix seconds when the evidence was observed; defaults to the write time."),
  })
  .describe(
    "Optional identity provenance. Omit it to leave the stored provenance unchanged; the same or a stronger kind replaces all three fields.",
  );

const requireIdentityEvidenceSchema = z.boolean().optional().describe(
  "true: a provenance of kind self_declared or agent_verified needs a sourceUrl, an http(s) address without login data; without one, or with login data in it, the call fails with MISSING_DEPENDENCY and writes nothing. An address that isn't http(s), or that Signals recognizes as a sign-in or challenge page, fails with VALIDATION_ERROR, as without this parameter. Signals checks the address only: check yourself what the page shows. inferred, and a call without provenance, go through. An older Signals without this parameter ignores it and writes.",
);

export const channelInputSchema = z.object({
  id: z.string().min(1).optional(),
  channelType: z.string().min(1),
  value: z.string().min(1),
  label: z.string().optional().nullable(),
  isPrimary: z.boolean().optional(),
  isVerified: z.boolean().optional(),
});

export const employmentInputSchema = z.object({
  id: z.string().min(1).optional(),
  orgId: z.string().min(1).optional(),
  orgName: z.string().optional(),
  title: z.string().optional().nullable(),
  startedAt: z.number().int().optional().nullable(),
  endedAt: z.number().int().optional().nullable(),
  isCurrent: z.boolean().optional(),
});

import { CREATED_SOURCES } from "@/lib/db/creation-sources";

/** Somebody who is put on a contact (#766): `byAddress` when an address and the name found it, or the user's own file says who it is, and not only an account. */
const namedPerson = z.object({ name: z.string().trim().min(1), byAddress: z.boolean().optional() });

/**
 * The person an import looks for at an address (#766). The lookups accept any other key too, so a value that can't be read
 * doesn't refuse the call: it only leaves `person` out of the answer.
 */
const personAtAddress = (what: string) =>
  namedPerson
    .extend({
      platformUserId: z.string().optional(),
      platformHandle: z.string().optional(),
      planned: z.array(z.object({ id: z.string().min(1), name: z.string().optional(), takes: z.array(namedPerson).optional() })).optional(),
    })
    .optional()
    .catch(undefined)
    .describe(what);

const PLANNED_PEOPLE =
  "planned is for a preview: people who will have the address by then, {id, name} for a new one and {id} for a contact. takes lists the persons, {name, byAddress}, whose name the contact will have been given with enrich_contact by then.";

/** The `search` of a list: contacts, companies, launches, niches and events. */
export const listSearch = (where: string) =>
  z.string().optional().describe(
    `Part of ${where}. Upper and lower case and accents normally don't count ("nguyen" finds "Nguyễn", and the other way round), nor do spaces outside. %, _ and \\ are ordinary characters. Only spaces: no filter. Compare the names before you use a row.`,
  );

/** A filter by tags in query_contacts and query_orgs. */
export const tagFilter = (description: string) =>
  z.array(z.string().trim().min(1).max(CONTACT_TAG_MAX_LENGTH)).min(1).max(20).optional().describe(description);

export const queryContactsSchema = z.object({
  search: listSearch("a name, an email address, an account (handle, user ID, displayed name or headline), a job title or the name of a current company; private addresses and jobs only with includeLocalOnly"),
  email: z.string().min(1).optional(),
  person: personAtAddress(
    `With email: who of the people with this address has a name that fits, as create_contact compares it. Whoever has it only as a private address is left out, unless includeLocalOnly is true. The response's person is {isAccount: false, found: "contact" | "several" | "none", contactIds}. With contactId instead: which name enrich_contact would give this contact for the same person. The response's person is then {takesName: {name, nameKey, emails, handles} | null}, with the addresses at which others are compared with that name. ${PLANNED_PEOPLE}`,
  ),
  name: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "Contacts whose name is the same after normalization (case, accents, punctuation, honorifics and suffixes ignored). The response's nameKey is the key compared. Import uses it to flag possible duplicates.",
    ),
  contactId: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Only this contact, archived or not; each row reports archived."),
  funnelStage: funnelStage.optional(),
  relationshipGoal: relationshipGoal.optional(),
  relationshipGoalStatus: relationshipGoalStatus.optional(),
  platform: platform.optional(),
  platformUserId: z.string().min(1).optional(),
  page: z.number().int().positive().optional(),
  pageSize: z.number().int().positive().max(100).optional(),
  sort: z
    .enum(["createdAt", "enrichmentScore", "fitScore"])
    .optional()
    .describe(
      "createdAt is the default: your own contact, then in a search those whose whole name is the search, then the newest (order defaults to desc; with asc the oldest, and no exact name in front). enrichmentScore sorts the lowest first (order defaults to asc). fitScore sorts best fit first (order defaults to desc) with unscored contacts last in either direction. Only createdAt puts your own contact on top.",
    ),
  order: z.enum(["asc", "desc"]).optional(),
  createdSource: z.enum(CREATED_SOURCES).optional(),
  createdSourceDetail: z.string().min(1).optional(),
  createdWorkflowRunId: z.string().min(1).optional(),
  createdTemplateId: z.string().min(1).optional(),
  minEnrichmentScore: z.number().int().optional().describe("Inclusive. The score counts private channels and employments only with includeLocalOnly: true."),
  maxEnrichmentScore: z.number().int().optional().describe("Inclusive. Counted as for minEnrichmentScore."),
  tags: tagFilter("Contacts that carry every listed tag. Capital letters count; outer spaces don't, neither in a listed nor in a stored tag. Stored tags count only as a strict JSON list."),
  excludeTags: tagFilter("Contacts that carry none of the listed tags. Capital letters count; outer spaces don't, neither in a listed nor in a stored tag. Any other difference in characters counts, also one that can't be seen. Stored tags count in any form that can be read as JSON, also loose JSON such as ['tea']: a list, a single string or the values of an object. A contact with any other text there counts as without tags. Signals 0.2.47 and older ignore this field."),
  nicheId: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Contacts linked to this niche by a belongs_to_niche edge. Without includeLocalOnly, a private niche matches nobody and private memberships don't count; the answer's note says so every time.",
    ),
  includeLocalOnly: privateFlag(
    "Include the people of a private niche, private memberships, each contact's private channels and employments, and predicted addresses of a person whose job at that company is private. Default false.",
  ),
  fitTier: contactFitTier.optional(),
  minFitScore: z
    .number()
    .int()
    .min(0)
    .max(100)
    .optional()
    .describe("Inclusive lower bound on fitScore; unscored contacts never match."),
  missing: z.array(z.enum(CONTACT_GAPS)).min(1).optional().describe(
    "Contacts that lack every listed value: an account, a current job, an email address (one that is only the ID or handle of a Gmail account, or only predicted, doesn't count), a headline and a bio (profile), a fitScore, tags. The rows behind missing in query_niche_report. Without includeLocalOnly a private address, a private job or a job at a private company doesn't count, so the person can have one that this answer doesn't show.",
  ),
  missingPlatform: platform.optional().describe("Contacts without an account on this platform."),
});

export const CONTACT_FIT_BATCH_MAX = 200;

/** One row of score_contact_fit. Every call overwrites all seven fit fields. */
export const scoreContactFitItemSchema = z.object({
  contactId: z.string().min(1),
  fitScore: z.number().int().min(0).max(100).describe("ICP fit, integer 0–100."),
  fitTier: contactFitTier,
  fitProduct: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .nullable()
    .optional()
    .describe(
      "Product slug the contact fits (e.g. from the workspace PRODUCTS.md); free-form, not validated, up to 120 characters.",
    ),
  fitConfidence: z
    .number()
    .min(0)
    .max(1)
    .nullable()
    .optional()
    .describe("Scorer confidence, 0–1 (same scale as persona confidence)."),
  fitRationale: z
    .string()
    .trim()
    .min(1)
    .max(2_000)
    .nullable()
    .optional()
    .describe("Why the contact fits, up to 2,000 characters."),
  fitScoreVersion: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .nullable()
    .optional()
    .describe(
      "Scoring-rubric version, up to 64 characters; overrides the batch-level fitScoreVersion for this row. Omitted, the row inherits the batch-level version; null clears it.",
    ),
});

const scoreContactFitShape = {
  fitScoreVersion: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe("Default scoring-rubric version for every row that does not set its own."),
};

/**
 * Runtime schema: rows are validated one by one in the handler so a bad row is
 * reported in its own result instead of rejecting the whole batch.
 */
export const scoreContactFitSchema = z.object({
  items: z.array(z.unknown()).min(1).max(CONTACT_FIT_BATCH_MAX),
  ...scoreContactFitShape,
});

/** Advertised schema (manifest/OpenAPI): the row shape the handler enforces per row. */
export const scoreContactFitDocumentedSchema = z.object({
  items: z
    .array(scoreContactFitItemSchema)
    .min(1)
    .max(CONTACT_FIT_BATCH_MAX)
    .describe(
      `1–${CONTACT_FIT_BATCH_MAX} rows. Each row is validated on its own and gets its own result.`,
    ),
  ...scoreContactFitShape,
});

export const resolvePlatformClaimSchema = z.object({
  platform: platform,
  platformUserId: z.string().min(1),
  name: z.string().optional().describe(
    "The person's name. When the account is unclaimed, the response lists existing contacts with the same name (as query_contacts name compares it) in possibleDuplicates, e.g. one imported without identities (#622).",
  ),
  person: personAtAddress(
    `For gmail: the person, with the platformUserId and platformHandle that create_contact would get. The response's person is {isAccount, found: "contact" | "several" | "none", contactIds}: who of the people with this address or handle has a name that fits. Whoever has it only as a private address is left out. isAccount says that the ID is one person's account, so a claimant counts whatever the name. ${PLANNED_PEOPLE}`,
  ),
});

export const getContactSchema = z.object({
  contactId: z.string().min(1),
  includeLocalOnly: z.boolean().optional().describe(
    "Include the contact's private channels and employments, predicted addresses of a person whose job at that company is private, and local_only events and event roles in events and eventsTotal. Default false, as in query_events.",
  ),
  includeEvidence: z.boolean().optional().describe(
    "Add evidence[]: the pages stored for the headline and bio the contact has now, for the company and title of each job, past ones too, and for observed jobs (field, evidenceUrl, observedAt in unix seconds; for a job also orgId and isCurrent, and for the title also title). That of a private job only with includeLocalOnly.",
  ),
  // Ignored before #550, so a value that names no nurture run still changes nothing.
  runId: z.string().optional().catch(undefined).describe(
    "The Contact Relationship Nurture run you work in. Adds nextStep: the facts for the contact's next step and which steps are open. Any other value is ignored.",
  ),
});

export const auditContactEvidenceSchema = z.object({
  nicheId: z.string().min(1).optional().describe("Only the members of this niche that query_contacts lists, so no archived ones. A private niche has none without includeLocalOnly."),
  contactIds: z.array(z.string().trim().min(1)).min(1).max(500).optional().describe(
    "Only these contacts, at most 500, archived ones too. notFound in the first answer lists the IDs that aren't there. Not together with nicheId.",
  ),
  kinds: z.array(z.enum(EVIDENCE_KINDS)).min(1).optional().describe("Only these kinds of statement. Default: all."),
  states: z.array(z.enum(EVIDENCE_STATES)).min(1).optional().describe(
    "List the statements in these states, with a page or without. Default: every statement without a page. The counts are the same either way.",
  ),
  limit: z.number().int().min(1).max(500).optional().describe(
    "Default 100, at most 500. A page ends after the contact that reaches it, so it can have a few more statements.",
  ),
  cursor: z.string().min(1).optional().describe("nextCursor of the page before, with the same other parameters."),
  includeLocalOnly: privateFlag("Include private jobs, companies, niches and memberships. Default false."),
}).strict().refine((input) => !input.nicheId || !input.contactIds, {
  message: "nicheId and contactIds can't be combined",
  path: ["contactIds"],
});

export const getContactArppSchema = getContactSchema.omit({ includeLocalOnly: true, includeEvidence: true, runId: true }).extend({
  includeLocalOnly: privateFlag(
    "Include the contact's private channels and employments in the internal document. Default false.",
  ),
  visibility: z.enum(["internal", "public"]).optional(),
});

export const createContactSchema = z.object({
  name: z.string().min(1).describe(
    "The person's name. A contact with the same email address is reused only when its name fits; otherwise a new contact is created and the result lists who has the address in emailAlreadyKnown.",
  ),
  email: z.string().email().optional().or(z.literal("")),
  phone: z.string().optional(),
  channels: z.array(channelInputSchema).optional(),
  employments: z.array(employmentInputSchema).optional(),
  company: z.string().optional(),
  title: z.string().optional(),
  headline: z.string().optional(),
  bio: z.string().optional(),
  location: z.string().optional().describe("Contact location, retained when no platform profile provides one."),
  website: z.string().optional(),
  platform: platform.optional(),
  platformUserId: z.string().min(1).optional().describe(
    "The account's ID. For gmail, an ID of its own, such as Google's c123, is one person's account: a contact in use that has it is reused, whatever the name. For an email address, or the same text as the handle, the name has to fit too, unless that text is digits, c with digits or takeout:…: these are IDs.",
  ),
  platformHandle: z.string().optional().describe(
    "The account's handle. For gmail, the email address. When the call has no ID of one person's account, or a new one, a contact with this address is reused only when the name fits. Digits, c with digits and takeout:… count as such an ID here, too, when the call has no platformUserId or the same one.",
  ),
  platformUrl: z.string().optional(),
  avatarUrl: z.string().optional().describe(
    "Pass auto to request an avatar; the tool returns without waiting for a download. Or pass a public https URL of the contact's profile photo. For LinkedIn Snowball, prefer the avatarUrl returned by attest_snowball_linkedin_identity. Navbar thumbs (shrink_100_100 / scale_100_100 / shrink_50_50) and the authenticated session viewer's photo are rejected. Derive any resolver slug only from a server-attested identity; never synthesize a profile slug. Must be http(s); file:// URLs and local paths are rejected.",
  ),
  identityEvidenceToken: z.string().min(1).optional().describe(
    "One-use token returned by attest_snowball_linkedin_identity. Required before a Network Snowball run can write a LinkedIn identity.",
  ),
  provenance: identityProvenanceInputSchema
    .optional()
    .describe(
      "Optional provenance for the platform identity created or matched from platform/platformUserId; ignored when no platform identity is given, but with requireIdentityEvidence self_declared and agent_verified need a page then too.",
    ),
  requireIdentityEvidence: requireIdentityEvidenceSchema,
  allowUnusualHandle: z.boolean().optional().describe(
    "Accept a handle that passes the platform's syntax but looks like junk: two characters or fewer, or a placeholder such as notwitter or none (#569). Set it only when the value really is the account. It never accepts a URL from another platform or invalid syntax.",
  ),
  notes: z.string().optional(),
  funnelStage: funnelStage.optional(),
  relationshipGoal: relationshipGoal.optional(),
  relationshipGoalStatus: relationshipGoalStatus.optional(),
  firstName: z.string().optional(),
  lastName: z.string().optional(),
  workflowRunId: z.string().min(1).optional(),
  templateId: z.string().min(1).optional(),
});

const contactTagArraySchema = z.array(z.string().trim().min(1).max(CONTACT_TAG_MAX_LENGTH));

export const updateContactSchema = z.object({
  contactId: z.string().min(1),
  runId: z.string().min(1).optional(),
  email: z.string().email().optional().or(z.literal("")),
  phone: z.string().optional(),
  channels: z.array(channelInputSchema).optional(),
  employments: z.array(employmentInputSchema).optional().describe(
    "Replaces the contact's jobs: a job that the list doesn't name is deleted, and [] deletes all. Send every job to keep with its id from get_contact; a job named by id keeps what you don't send, its company too. An entry without an id keeps the stored job that has the same company, title and start. An entry without a company, and without the id of one of the contact's jobs, isn't stored; the answer has a warning, and a list of only such entries deletes nothing. Without includeLocalOnly: true, private jobs are never deleted, an entry without an id never changes one, and the id of one counts as unknown in an entry without a company. Without includeLocalOnly: true, a private job named by its id together with a company gets only a title and a start that it lacks.",
  ),
  company: z.string().optional(),
  title: z.string().optional(),
  headline: z.string().optional().nullable(),
  bio: z.string().optional().nullable(),
  location: z.string().optional().nullable(),
  website: z.string().optional().nullable(),
  funnelStage: funnelStage.optional(),
  relationshipGoal: relationshipGoal.optional().nullable(),
  relationshipGoalStatus: relationshipGoalStatus.optional().nullable(),
  tags: z
    .union([
      contactTagArraySchema,
      // Any string main accepted; update_contact stores it readably (readTagsString).
      z.string(),
    ])
    .optional()
    .describe(
      'Replaces the contact\'s tags: an array of non-empty strings (["gtm","cohort-4"]), or a string. A JSON-encoded array string ("[\\"gtm\\"]") is stored as the array (entries trimmed; empty and non-string ones dropped; "[]" clears), "" clears, and any other string is read as comma-separated tags, a JSON-encoded string unwrapped first ("\\"gtm\\"" → gtm; "gtm, ops" → gtm and ops), with a warning. Send an array for a tag that contains a comma. In an array, a tag has at most 200 characters, not counting spaces around it.',
    ),
  is_self: z.boolean().optional(),
  includeLocalOnly: privateFlag(
    "Default false: private channels and employments that are missing from channels[] and employments[] are kept, and a private employment that the list names by id, with a company, gets from the list only the title and startedAt that it lacks; a warning names what the list left. An entry without an id never changes a private employment, and of the employments already stored, company and title change only shared ones; company can add one, also at a private company when the contact has no current one there. true: both lists replace everything, private rows included, and the answer shows private values.",
  ),
});

/** A page that shows the value of one field (#847). */
const fieldSourceSchema = z.object({
  evidenceUrl: z.string().trim().max(EVIDENCE_ADDRESS_MAX_LENGTH).describe(
    "The page that shows the value: an http(s) address of at most 2,048 characters, without login data, and not a login or captcha page. Signals stores the address and never opens it.",
  ).refine(isEvidenceAddress, {
    message: "evidenceUrl must be an http(s) address without login data, and not a login or captcha page",
  }),
  observedAt: z.number().int().positive().max(IDENTITY_PROVENANCE_OBSERVED_AT_MAX, {
    message: "observedAt is unix seconds, not milliseconds",
  }).optional().describe("Unix seconds when you saw it there. Default: the time of the write."),
});

export const enrichContactSchema = z.object({
  contactId: z.string().min(1),
  linkedinConnection: z.boolean().optional().describe(
    "An actual LinkedIn Connections CSV import signal. With a configured owner, creates a shared connected_to for a new connection or keeps an existing private connection private, including a reverse row, and achieves a connect goal atomically. Does not imply follows. Omit for ordinary profile enrichment.",
  ),
  runId: z.string().min(1).optional().describe(
    "Workflow run responsible for the connection import. A settled run cannot write this signal; an unknown run is NOT_FOUND. Used only with linkedinConnection: true.",
  ),
  person: namedPerson.optional().catch(undefined).describe(
    "Who this contact is. A contact without a name, or one called like its address, normally gets this name. With byAddress: true (the person was found by an email address or a gmail handle and the name fits, or the user's own file says who it is), a short name such as \"Hill\" is completed, too. A full name stays. One that can't be read is ignored.",
  ),
  company: z.string().optional(),
  title: z.string().optional(),
  headline: z.string().optional(),
  email: z.string().optional(),
  phone: z.string().optional(),
  location: z.string().optional(),
  website: z.string().optional(),
  bio: z.string().optional(),
  tags: z.array(z.string()).optional(),
  aliases: z
    .array(z.string().trim().min(1).max(CONTACT_ALIAS_MAX_LENGTH))
    .min(1)
    .max(CONTACT_ALIASES_PER_WRITE_MAX)
    .optional()
    .describe(
      "Other names the contact goes by (e.g. a nickname or the name on another platform). Appended, never replaced; deduped case-insensitively against stored aliases and the contact's name. A contact holds at most 50.",
    ),
  // A value of another type counts as not set (rule: no input accepted before is refused now).
  notes: namedWhenDropped(z.string().optional().catch(undefined).describe(
    "A note about the contact, stored where create_contact stores notes. Added below the stored one after an empty line; not added again when it is there already as whole paragraphs. The answer says written in both cases. get_contact doesn't return notes. A value of another type counts as not set, and ignoredKeys names it. notes inside metadata takes the place of the stored ones, as every key there does.",
  )),
  metadata: z.record(z.unknown()).optional(),
  observedEmails: z
    .array(
      z.object({
        address: z.string().trim().email(),
        evidenceUrl: z.string().url(),
        evidenceText: z.string().trim().min(1).max(2_000),
        sourcePlatform: platform.optional(),
      }),
    )
    .max(20)
    .optional(),
  dryRun: z.boolean().optional().describe(
    "Run the call and take it back: the same answer, with dryRun: true in it, and nothing is stored. A version of Signals whose enrich_contact has no dryRun parameter ignores it and writes, so check the parameters first.",
  ),
  strict: z.boolean().optional().describe(
    "Store nothing at all when a field can't be stored because something it needs is missing. The call then fails with MISSING_DEPENDENCY. details.fields lists every field; those with missing_dependency are the reason, the others say not_applied. A title is also refused when it would go to the contact's current job at another company than the one sent with it. A field that keeps its value, or is blank, doesn't fail the call.",
  ),
  createEmployerOrgs: z.boolean().optional().describe(
    "Default true. False: company and employmentObservations use only organizations that exist. A job at another one isn't stored, its evidence neither, and fields says missing: organization.",
  ),
  requireEvidence: z.array(z.enum(["company", "title", "headline", "bio", "employmentObservations"])).optional().describe(
    "Write these fields only with evidence. A named field that has no value yet and comes without evidence in fieldSources isn't written: fields says missing: evidence, also when something else is missing too, and strict fails the call. A named headline or bio is taken only from its own field, not from metadata. When employmentObservations, company or title is named, each item of employmentObservations needs an evidenceUrl that fieldSources would take, because an observed job can also set the company and title. A version of Signals whose enrich_contact has no requireEvidence parameter ignores it and writes, so check the parameters first.",
  ),
  fieldSources: z.object({
    company: fieldSourceSchema.optional(),
    title: fieldSourceSchema.optional(),
    headline: fieldSourceSchema.optional(),
    bio: fieldSourceSchema.optional(),
  }).strict().optional().describe(
    "The evidence for a field, stored with the value when this call writes it. The field's result says evidence: stored or not_stored. Read it with get_contact includeEvidence.",
  ),
  employmentObservations: z
    .array(
      z.object({
        orgName: z.string().trim().min(1).max(240),
        title: z.string().trim().max(500).nullable().optional(),
        startedAt: z
          .number()
          .int()
          .nullable()
          .optional()
          .describe("UTC Unix seconds; omit when the profile date is too vague to normalize"),
        endedAt: z
          .number()
          .int()
          .nullable()
          .optional()
          .describe("UTC Unix seconds; omit for current roles or vague profile dates"),
        isCurrent: z.boolean(),
        evidenceUrl: z.string().url(),
        evidenceText: z.string().trim().min(1).max(2_000).optional(),
        sourcePlatform: platform.optional(),
      }),
    )
    .max(50)
    .optional(),
  includeLocalOnly: privateFlag(
    "Return private values that the contact has already. Default false: such a field answers kept_existing without the value, and linkedinConnection answers already_present for a shared connection only.",
  ),
});

export const archiveContactSchema = z.object({
  contactId: z.string().min(1),
  reason: z.string().min(1),
});

export const findDuplicateContactsSchema = z.object({
  tiers: z.array(z.union([z.literal(1), z.literal(2), z.literal(3)])).optional(),
  minConfidence: z.number().min(0).max(1).optional(),
  limit: z.number().int().positive().max(200).optional(),
  contactIds: z.array(z.string().min(1)).optional(),
  includeLocalOnly: privateFlag(
    "Count private interactions, addresses and jobs as evidence, and private channels and jobs in `enrichmentScore`, too. Default false.",
  ),
});

export const findDuplicateOrgsSchema = z.object({
  // Two tiers only: a shared domain or platform identity would be stronger evidence, but the write
  // path already refuses both, so no such duplicate can exist.
  tiers: z.array(z.union([z.literal(1), z.literal(2)])).optional(),
  minConfidence: z.number().min(0).max(1).optional(),
  limit: z.number().int().positive().max(200).optional(),
  includeLocalOnly: privateFlag(
    "Look at private companies too. Default false.",
  ),
});

export const mergeOrgsSchema = z.object({
  primaryOrgId: z.string().min(1),
  secondaryOrgIds: z.array(z.string().min(1)).min(1).max(20),
  dryRun: z.boolean().optional().describe(
    "Run the merge and roll it back. The answer is the one that a committed call gives, so without includeLocalOnly: true it has shared rows only. Call this first and show the plan before merging.",
  ),
  domain: z.string().optional().describe(
    "Which member domain becomes the survivor's primary. Must already belong to one of the merged orgs; adding a new domain is updateOrg's job.",
  ),
  force: z.boolean().optional().describe(
    "Merge a pair the duplicate detector refuses to suggest — a venture arm into its parent, a division, or a regional unit. Off by default; only set it when a human has confirmed the two records are one organization.",
  ),
  reason: z.string().optional(),
  workflowRunId: z.string().min(1).optional(),
  includeLocalOnly: privateFlag(
    "Name private companies in the answer, and count private rows in `moved`, `dropped` and `plan.employments`. Default false: these have shared rows only, and with a private company among them, the answer has only IDs and what happened to each.",
  ),
});

export const mergeContactsSchema = z.object({
  primaryContactId: z.string().min(1),
  secondaryContactIds: z.array(z.string().min(1)).min(1),
  options: z
    .object({
      autoRecalculateScore: z.boolean().optional(),
      dryRun: z.boolean().optional(),
      reason: z.string().optional(),
      workflowRunId: z.string().optional(),
    })
    .optional(),
  includeLocalOnly: privateFlag("Count private rows in `moved` and `dropped`, and private channels and jobs in `enrichmentScore`, too. Default false."),
});

export const upsertContactIdentitySchema = z
  .object({
    id: z.string().optional(),
    contactId: z.string().min(1),
    platform: platform.optional(),
    platformUserId: z.string().min(1).optional(),
    platformHandle: z.string().optional(),
    platformUrl: z.string().optional(),
    platformData: z.record(z.unknown()).optional(),
    displayName: z.string().optional(),
    headline: z.string().optional(),
    bio: z.string().optional(),
    avatarUrl: z.string().optional().describe(
      "Pass auto to request an avatar; the tool returns without waiting for a download. Or pass a public https URL of the contact's profile photo. For LinkedIn Snowball, prefer the avatarUrl returned by attest_snowball_linkedin_identity. Navbar thumbs (shrink_100_100 / scale_100_100 / shrink_50_50) and the authenticated session viewer's photo are rejected. Derive any resolver slug only from a server-attested identity; never synthesize a profile slug. Must be http(s); file:// URLs and local paths are rejected.",
    ),
    location: z.string().optional(),
    websiteUrl: z.string().optional(),
    isVerified: z.boolean().optional(),
    followersCount: z.number().int().optional(),
    followingCount: z.number().int().optional(),
    postsCount: z.number().int().optional(),
    listedCount: z.number().int().optional(),
    platformCreatedAt: z.number().int().optional(),
    isPrimary: z.boolean().optional(),
    isActive: z.boolean().optional(),
    lastSyncedAt: z.number().int().optional(),
    workflowRunId: z.string().min(1).optional(),
    templateId: z.string().min(1).optional(),
    candidateCompany: z.string().min(1).optional().describe(
      "Candidate company used during Snowball attestation. Signals also checks any existing contact company and will not let this field override a conflicting contact.",
    ),
    candidateTitle: z.string().min(1).optional().describe(
      "Candidate title used during Snowball attestation. Signals also checks any existing contact title and will not let this field override a conflicting contact.",
    ),
    identityEvidenceToken: z.string().min(1).optional().describe(
      "One-use token returned by attest_snowball_linkedin_identity. Required before a Network Snowball run can write a LinkedIn identity.",
    ),
    provenance: identityProvenanceInputSchema.optional(),
    requireIdentityEvidence: requireIdentityEvidenceSchema,
    allowUnusualHandle: z.boolean().optional().describe(
      "Accept a handle that passes the platform's syntax but looks like junk: two characters or fewer, or a placeholder such as notwitter or none (#569). Set it only when the value really is the account. It never accepts a URL from another platform or invalid syntax.",
    ),
  })
  .refine((data) => data.id || data.identityEvidenceToken || (data.platform && data.platformUserId), {
    message: "platform and platformUserId, or identityEvidenceToken, are required when creating a new identity",
  });

export const removeContactIdentitySchema = z.object({
  contactId: z.string().min(1).describe("The contact the identity belongs to."),
  identityId: z
    .string()
    .min(1)
    .describe("The identity's id, from get_contact identities[].id. It must belong to contactId."),
});

export const attestSnowballLinkedInIdentitySchema = z
  .object({
    snowballScopeToken: z.string().min(1).describe(
      "Dispatch capability copied exactly from the Network Snowball brief.",
    ),
    candidateName: z.string().min(1),
    candidateCompany: z.string().min(1).optional(),
    candidateTitle: z.string().min(1).optional(),
    profileUrl: z.string().url().describe(
      "Proposed LinkedIn /in/ URL. Signals opens it in the trusted browser session and derives the stored identity from the final URL.",
    ),
  })
  .refine((data) => data.candidateCompany || data.candidateTitle, {
    message: "candidateCompany or candidateTitle is required for browser-visible corroboration",
  });

export const listSnowballCandidatesSchema = z.object({
  workflowRunId: z.string().min(1).optional(),
  status: z.enum(["identity_unverified", "promoted", "dismissed"]).optional(),
  onePerProfile: z.boolean().optional().describe(
    "true: one entry per LinkedIn profile, whichever runs found it, with the status of the person. Use it to review people. Without it, one row per run and profile.",
  ),
  page: z.number().int().positive().optional(),
  pageSize: z.number().int().positive().max(100).optional(),
});

export const updateSnowballCandidatesSchema = z.object({
  action: z.enum(["dismiss", "reopen"]).describe(
    "dismiss takes identity_unverified candidates out of the review queue; reopen puts dismissed ones back. Both count for the whole LinkedIn profile, also for the rows of other runs.",
  ),
  candidateIds: z.array(z.string().min(1)).min(1).max(100).describe(
    "Candidate ids from list_snowball_candidates, 1 to 100 per call.",
  ),
});

const goalTypeEnum = z.enum(["audience_growth", "lead_generation", "content_engagement", "pipeline_progression"]);

const goalMemberKey = z.object({ type: z.enum(["org", "contact"]), id: z.string().min(1) });

export const upsertGoalSchema = z
  .object({
    id: z.string().min(1).optional().describe(
      "Update this goal. Unknown ids are NOT_FOUND. Without id, a goal with the same name (trimmed, case-insensitive) and goalType that is active or paused is updated instead of creating a second one.",
    ),
    name: z.string().trim().min(1).optional().describe(
      "Required without id. With id it renames the goal; on a natural-key match the stored name is kept.",
    ),
    goalType: goalTypeEnum.optional().describe("Required without id. One of the four existing goal types."),
    targetValue: z.number().int().positive().optional().describe("Required to create a goal."),
    currentValue: z.number().int().min(0).optional().describe(
      "Progress so far, the same value the dashboard's manual ± sets. It does not change status: reaching targetValue leaves an active goal active, as on the dashboard.",
    ),
    unit: z.string().trim().min(1).optional().describe('Required to create a goal, e.g. "meetings", "contacts", "followers".'),
    platform: z.enum(["x", "linkedin"]).nullable().optional().describe("Null means cross-platform."),
    deadline: z.number().int().nullable().optional().describe("Unix seconds; null clears it. A past deadline is allowed."),
    status: z.enum(["active", "achieved", "missed", "paused"]).optional().describe("Defaults to active on create."),
    nicheId: z.string().min(1).nullable().optional().describe(
      "Link the goal to this niche (a `targets` edge, goal → niche). A goal targets at most one niche: a different nicheId replaces the link, null removes it. The link does not change how progress is counted.",
    ),
    eventId: z.string().min(1).nullable().optional().describe(
      "Link the goal to this event (a `targets` edge, goal → event). A goal targets at most one event, separately from its niche: a different eventId replaces the link, null removes it. The link does not change how progress is counted.",
    ),
    launchId: z.string().min(1).optional().describe(
      "Link a launch to the goal (a `contributes_to` edge, launch → goal). Adds to any existing launch links. The link does not change how progress is counted.",
    ),
    contactIds: z.array(z.string().min(1)).max(100).optional().describe(
      "Link the goal to these contacts, the people it is about (a `targets` edge per contact, goal → contact). Adds to any existing contact links, like launchId (nicheId and eventId replace instead); duplicate ids are linked once. A contact already linked keeps its link and its scope (a private link stays private), and a new link gets the same scope as the goal's other links (shared). At most 100 per call. A missing or archived contact (merged-away included) is NOT_FOUND before any write; archiving a contact removes its goal links. Each person's outcome stays in the contact's relationshipGoal and relationshipGoalStatus. An active goal linked to exactly one contact (private links count) is marked achieved, with currentValue raised to targetValue, when that contact's connect goal is achieved (an accepted connection logged, or, with an owner configured, a connection imported, synced or sent with enrich_contact linkedinConnection); a goal linked to two or more contacts never moves.",
    ),
    removeContactIds: z.array(z.string().min(1)).max(100).optional().describe(
      "Remove the goal's links to these contacts, private ones included, archived contacts too. A contact that isn't linked is skipped. At most 100 per call; an id in both contactIds and removeContactIds is VALIDATION_ERROR before any write.",
    ),
    members: z.array(goalMemberKey.extend({
      role: z.string().trim().min(1).max(200).nullable().optional().describe("What the member does for the goal, in your own words. Null removes it."),
      status: z.string().trim().min(1).max(200).nullable().optional().describe("Where things stand with this member, in your own words. query_goal_members counts equal texts together. Null removes it."),
      scope: z.enum(["shared", "local_only"]).optional().describe("Default for a new link: shared. A new link to a private company is always local_only; with includeLocalOnly: true, one that is there becomes local_only, too."),
    }).strict()).max(100).optional().describe(
      "Add companies and people as members of the goal, for example the shortlist of firms for a tender, or change their role, status or scope; a role or status left out stays. Not the people the goal is about (contactIds): a member never moves the goal. A goal → org or goal → contact edge of any type but targets, written with upsert_edge, is a member already and is updated in place with its other properties kept. A missing, archived or merged-away one is NOT_FOUND before any write. The same one twice, or in members and removeMembers, is VALIDATION_ERROR.",
    ),
    removeMembers: z.array(goalMemberKey.strict()).max(100).optional().describe(
      "Take members off the goal. The company or person stays. removedMembers returns the links that were removed; notLinkedMembers names the others, private links included unless includeLocalOnly is true. Private properties of a removed link are deleted with it; only a call with includeLocalOnly: true returns them.",
    ),
    includeLocalOnly: privateFlag(
      "For members, removeMembers and the links in the answer. Default false: a private link is changed only when it has no properties yet (kept names what was left), it isn't removed, and private links aren't listed. true: private links are changed, removed and listed like others.",
    ),
  })
  .refine((data) => data.id || (data.name && data.goalType), {
    message: "name and goalType are required when no id is given",
  });

export const queryGoalsSchema = z.object({
  status: z.enum(["active", "achieved", "missed", "paused"]).optional(),
  goalType: z
    .enum(["audience_growth", "lead_generation", "content_engagement", "pipeline_progression"])
    .optional(),
  page: z.number().int().positive().optional(),
  pageSize: z.number().int().positive().max(100).optional(),
  includeLocalOnly: z.boolean().optional().describe(
    "Include local_only niche, event, contact and launch links in nicheIds, eventIds, contactIds and launchIds. Default false, as in query_launches.",
  ),
});

export const queryGoalMembersSchema = z.object({
  goalId: z.string().min(1),
  memberType: z.enum(["org", "contact"]).optional().describe("Only companies or only people. Default: both."),
  role: z.string().trim().nullable().optional().describe("Only members with exactly this role; null: those without one."),
  status: z.string().trim().nullable().optional().describe("Only members with exactly this status; null: those without one."),
  page: z.number().int().positive().optional(),
  pageSize: z.number().int().positive().max(100).optional(),
  includeLocalOnly: privateFlag("List and count private links and private companies, too, and show the private properties of the links. Default false."),
}).strict();

export const queryAnalyticsSchema = z.object({});

// Strict (#583): an unknown filter is rejected rather than ignored, which used to return every run.
export const queryWorkflowsSchema = z.object({
  runId: z
    .string()
    .min(1)
    .optional()
    .describe("Exact workflow run ID. Returns that run or nothing; other filters still apply."),
  workflowType: z
    .enum(["sync", "import", "enrich", "search", "prune", "sequence", "agent", "simulate", "calibrate", "persona", "runbook"])
    .optional(),
  status: z
    .enum(["pending", "running", "paused", "completed", "failed", "cancelled"])
    .optional(),
  page: z.number().int().positive().optional(),
  pageSize: z.number().int().positive().max(100).optional(),
}).strict();

export const queryContentSchema = z.object({
  contactId: z.string().trim().min(1).optional(),
  contentType: z.enum(["post", "thread", "article", "newsletter", "dm", "reply"]).optional(),
  status: z
    .enum([
      "draft",
      "review",
      "approved",
      "scheduled",
      "published",
      "imported",
      "queued",
      "publishing",
      "failed",
    ])
    .optional(),
  page: z.number().int().positive().optional(),
  pageSize: z.number().int().positive().max(100).optional(),
  includeLocalOnly: privateFlag(
    "Default false: an item of a private launch comes with ID, platform, status, scope and redacted: true, without title and text. Doesn't open the texts of emails, messages and inbound content.",
  ),
});

export const createTaskSchema = z.object({
  title: z.string().min(1),
  description: z.string().optional(),
  priority: z.enum(["low", "medium", "high", "urgent"]).optional(),
  dueDate: z.number().int().optional(),
  relatedContactId: z.string().optional(),
  relatedOrgId: z.string().optional(),
});

export const updateTaskSchema = z.object({
  taskId: z.string().min(1),
  runId: z.string().min(1),
  status: z.enum(["in_progress", "done"]),
});

export const listWorkflowTemplatesSchema = z.object({
  status: z.enum(["active", "paused", "draft", "completed"]).optional(),
});

export const startWorkflowSchema = z.object({
  templateId: z.string().min(1),
  workflowType: z.enum(["search", "enrich", "prune", "agent", "nurture", "content", "sync"]).optional(),
  config: z.record(z.unknown()).optional(),
  systemPrompt: z.string().optional(),
  freshThread: z.boolean().optional().describe(
    "Leave it out: agent runs of a template normally share its thread and go one after the other, so this run normally waits while an agent still works on another one. true gives this run a new thread of its own, where an agent can work at the same time. Set it only when the person asks for a separate conversation.",
  ),
  replyThread: replyThreadSchema.optional().catch(INVALID_REPLY_THREAD).describe(REPLY_THREAD_DESCRIPTION),
  parentWorkflowId: z.string().optional(),
  targetContactIds: z.array(z.string().min(1)).optional(),
});

export const dispatchFollowOnWorkflowSchema = z.object({
  parentWorkflowRunId: z.string().min(1),
  followOnAction: z.enum(["profile_pipeline", "contact_nurture", "social_patrol", "agentic_router"]),
  contactIds: z.array(z.string().min(1)).optional(),
});

export const getPersonaSchema = z.object({
  contactId: z.string().min(1),
  includeLocalOnly: z.boolean().optional(),
});

export const getPersonaEvidenceSchema = z.object({
  contactId: z.string().min(1),
});

export const generatePersonaSchema = z.object({
  contactId: z.string().min(1),
  force: z.boolean().optional(),
});

export const getPersonaJobSchema = z.object({
  jobId: z.string().min(1),
});

export const completePersonaJobSchema = z
  .object({
    jobId: z.string().min(1),
    success: z.boolean(),
    synthesis: z.union([z.string(), z.record(z.unknown())]).optional(),
    model: z.string().max(120).optional(),
    error: z.string().max(2000).optional(),
  })
  .refine((value) => !value.success || value.synthesis !== undefined, {
    message: "synthesis is required when success is true",
    path: ["synthesis"],
  });

export const generateContactRunbookSchema = z.object({
  contactId: z.string().min(1),
  goal: z.enum(RELATIONSHIP_GOAL_ENUM).describe("Relationship goal the runbook is for."),
  mode: z.literal("live_recon").optional().describe("Research on public sources, the only mode there is."),
});

export const getRunbookJobSchema = z.object({
  jobId: z.string().min(1),
});

export const completeRunbookJobSchema = z
  .object({
    jobId: z.string().min(1),
    success: z.boolean(),
    synthesis: z
      .record(z.unknown())
      .optional()
      .describe("The runbook object described in the job's brief. Required when success is true."),
    model: z.string().max(120).optional(),
    error: z.string().max(1000).optional(),
  })
  .refine((value) => !value.success || value.synthesis !== undefined, {
    message: "synthesis is required when success is true",
    path: ["synthesis"],
  });

export const upsertPersonaSchema = z
  .object({
    contactId: z.string().min(1),
    archetype: z.string().optional(),
    tone: z.string().optional(),
    summary: z.string().optional(),
    description: z.string().optional(),
    interests: z.array(z.string()).optional(),
    conversionTriggers: z.array(z.string()).optional(),
    engagementFormats: z.array(z.string()).optional(),
    confidence: z.number().min(0).max(1).optional(),
    scope: z.enum(["shared", "local_only"]).optional(),
    model: z.string().optional(),
    sourceWindow: z.record(z.unknown()).optional(),
    workflowRunId: z.string().optional(),
    includeLocalOnly: privateFlag(
      "Default false. A private persona stays the active one and stays private: only its empty fields are filled, and `kept` names the rest, scope included. true: the call writes a new version, and scope \"shared\" shares it. Share a private persona only if the person wants that.",
    ),
  })
  .refine(
    (data) =>
      data.archetype !== undefined ||
      data.tone !== undefined ||
      data.summary !== undefined ||
      data.description !== undefined ||
      data.interests !== undefined ||
      data.conversionTriggers !== undefined ||
      data.engagementFormats !== undefined ||
      data.confidence !== undefined ||
      data.scope !== undefined ||
      data.model !== undefined ||
      data.sourceWindow !== undefined ||
      data.workflowRunId !== undefined,
    { message: "At least one persona field is required besides contactId" },
  );

const nextStepText = (max: number) => z.string().trim().min(1).max(max);

export const recordNextStepSchema = z.object({
  runId: z.string().min(1).describe("The Contact Relationship Nurture run you work in."),
  contactId: z.string().min(1),
  step: z.enum(NURTURE_STEPS).describe(
    "wait: write nothing now and look again later. continue_conversation: answer in a conversation that exists. public_comment, private_message: propose one.",
  ),
  reason: nextStepText(1_000).describe("Why this step now, for the operator. No text or links from private entries, private messages, private CRM fields, a private runbook or a private persona. At most 1000 characters."),
  alternatives: z.array(z.object({
    step: z.enum(NURTURE_STEPS),
    reason: nextStepText(500).describe("Why not now. At most 500 characters."),
  })).max(10).optional().describe("The other steps you considered. Signals adds the ones it ruled out."),
  evidence: z.array(z.object({
    interactionId: z.string().min(1).max(200).optional().describe("A shared entry of this contact, from nextStep.recentTouches or list_interactions."),
    url: z.string().url().max(2_000).regex(/^https?:\/\//i, "url must be an http(s) link").optional().describe("A page you read. Never fetched."),
    note: nextStepText(300).optional().describe("What it shows. At most 300 characters."),
  }).refine((entry) => (entry.interactionId === undefined) !== (entry.url === undefined), "Give interactionId or url, one of the two."))
    .max(10).optional().describe("What the decision rests on: up to 10 entries, each with interactionId or url."),
  observed: z.array(z.object({
    fact: z.enum(NURTURE_OBSERVED_FACTS).describe(
      "last_outbound_touch: the operator's last message to them, on any channel. reply_yes: they answered that message, whatever they said; an answer to an older message is a conversation, not reply_yes. reply_no: you read that conversation and it has no answer. connected: connected on LinkedIn. follows_us: they follow the operator. conversation_public, conversation_private, conversation_elsewhere: a conversation exists in public on this platform, in its private messages, or on another channel.",
    ),
    date: z.string().max(40).optional().describe("When it happened: 2026-01-31T15:00 when the page shows the time (any ISO 8601 time), else 2026-01-31. A day without a time is the whole day where Signals runs. Required for last_outbound_touch. reply_yes counts as an answer only with its date, and only if it isn't older than the last message."),
    basis: nextStepText(300).describe("What you saw, and where. At most 300 characters."),
  })).max(20).optional().describe(
    "Facts you saw on a page and nextStep doesn't have. Shown as your report. The last report of a fact counts.",
  ),
  lookAgainAt: z.string().max(40).optional().describe(
    "When to look again: 2026-01-31 or an ISO 8601 time, in the future. For wait it defaults to the end of the waiting time, when one runs.",
  ),
  lookAgainWhen: nextStepText(300).optional().describe("Or the event after which to look again. At most 300 characters. Signals stores and shows it; it sets no reminder."),
  platform: z.enum(PLATFORM_ENUM).optional().describe("The platform you work on for this contact. Read only when the run has no platform of its own."),
});

export const listMailAccountsSchema = z.object({});

export const completeWorkflowRunSchema = z.object({
  runId: z.string().min(1).describe("The workflow run ID to mark completed"),
  status: z.enum(["completed", "failed"]).default("completed").describe("Final status of the workflow run"),
  processedItems: z.number().int().nonnegative().optional().describe("Number of items processed"),
  successItems: z.number().int().nonnegative().optional().describe("Number of items successfully processed"),
  createdContactIds: z.array(z.string()).optional().describe("IDs of newly created/discovered contacts in this run"),
  summary: z.string().optional().describe("Summary of the run results and mapped cluster"),
  errors: z.array(z.string()).optional().describe("Any error messages encountered during the run"),
  result: z
    .object({
      writingOutcome: z.literal("refused_no_draft").optional().describe(
        "Set only when every writing intent was explicitly refused by the writing contract or Personality and no proposal or draft was produced. On a goal-tactic dispatch this settles its task and goal even when status is completed. Omit for ordinary completion, including zero drafts without a refusal.",
      ),
      fieldsUpdated: z.array(z.string()).optional(),
      unresolvedFields: z.array(z.string()).optional(),
      identityLinked: z.boolean().optional(),
      verifiedProfileUrls: z.array(z.string().url()).max(20).optional(),
      profileSectionsInspected: z
        .array(z.enum(["linkedin_about", "linkedin_contact_info", "linkedin_experience"]))
        .max(20)
        .optional(),
      emailsObserved: z.number().int().nonnegative().optional(),
      experiencesUpserted: z.number().int().nonnegative().optional(),
      visitedUrls: z.array(z.string().url()).optional(),
      emailPagesVisited: z.array(z.string().catch("")).optional().catch(undefined).describe(
        "Contact Web Research: the pages opened to look for a business email. Signals works out the outcome itself and answers with emailDiscovery. An entry that is no web address is left out.",
      ),
      peopleWithOnlyX: z.array(
        z.object({ name: z.string().catch(""), xAccount: z.string().catch("") }).catch({ name: "", xAccount: "" }),
      ).optional().catch(undefined).describe(
        "Network Snowball through LinkedIn: the people found with an X account (handle or profile address) and no LinkedIn account, whom the run doesn't store. The run page names them; the answer has xOnlyPeople. An entry without a readable X account is left out. The first 500 entries are read, and at most 50 people are kept.",
      ),
      blockedUrls: z.array(z.string().url()).max(20).optional(),
      serpCandidates: z
        .array(
          z
            .object({
              url: z.string().url(),
              totalScore: z.number(),
              reason: z.string(),
            })
            .passthrough(),
        )
        .max(20)
        .optional(),
      ambiguous: z.boolean().optional(),
      partial: z.boolean().optional(),
      identityProvenanceUsed: z
        .enum([...IDENTITY_PROVENANCE_KIND_ENUM, "unknown"])
        .optional()
        .describe(
          "Contact Web Research: which identity-provenance branch ran, read from the primary identity. unknown means none was recorded.",
        ),
      aliasesAdded: z
        .array(z.string().min(1).max(CONTACT_ALIAS_MAX_LENGTH))
        .max(CONTACT_ALIASES_MAX)
        .optional()
        .describe("Contact Web Research: names enrich_contact actually added as aliases in this run."),
      message: z.string().optional(),
    })
    .passthrough()
    .optional()
    .describe("Structured workflow-specific result fields persisted on the run"),
});

export const recordWorkflowRunContactsSchema = z.object({
  runId: z.string().trim().min(1),
  templateId: z.string().trim().min(1).optional(),
  contactIds: z.array(z.string().trim().min(1)).max(50).optional(),
});
