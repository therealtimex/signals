import { z } from "zod";
import { namedWhenDropped } from "@/lib/agent-tools/ignored-keys";
import { privateFlag } from "@/lib/agent-tools/private-data";
import { tagFilter } from "@/lib/agent-tools/schemas";
import { ORG_GAPS } from "@/lib/db/missing-values";
import { PLATFORMS } from "@/lib/db/platforms";
import { NICHE_LINKS } from "@/lib/niches/links";
import { INTERACTION_TYPE_GROUPS, INTERACTION_TYPES } from "@/lib/db/interaction-types";
import { launchWritingPatchSchema } from "@/lib/writing/contracts";
import {
  accountStageSchema,
  companySizeSchema,
  orgTypeSchema,
  orgUpdateFieldsSchema,
} from "@/lib/orgs/schemas";
import {
  EVENT_PHASES,
  EVENT_PROVIDERS,
  EVENT_ROLES,
  EVENT_STATUSES,
} from "@/lib/db/schema";

const graphNodeType = z.enum([
  "contact",
  "org",
  "content",
  "goal",
  "niche",
  "launch",
  "variant",
  "interaction",
  "workflow_run",
  "platform_identity",
  "org_identity",
  "event",
]);

export const NODE_TYPES = graphNodeType.options;

export const queryOrgsSchema = z.object({
  search: z.string().optional(),
  page: z.number().int().positive().optional(),
  pageSize: z.number().int().positive().max(100).optional(),
  includeLocalOnly: z.boolean().optional(),
  stage: accountStageSchema.optional(),
  owner: z.string().min(1).optional(),
  followed: z.boolean().optional(),
  tag: z.string().trim().min(1).optional().describe("Companies that carry this tag. Capital letters count; outer spaces don't, neither in it nor in a stored tag. Stored tags count in any form that can be read as JSON, also loose JSON such as ['tea']: a list, a single string or the values of an object. With tags and excludeTags, all must hold."),
  tags: tagFilter("Companies that carry every listed tag. Capital letters count; outer spaces don't, neither in a listed nor in a stored tag. Stored tags count in any form that can be read as JSON, also loose JSON such as ['tea']: a list, a single string or the values of an object. Signals 0.2.47 and older ignore this field."),
  excludeTags: tagFilter("Companies that carry none of the listed tags. Capital letters count; outer spaces don't, neither in a listed nor in a stored tag. Any other difference in characters counts, also one that can't be seen. Stored tags count in any form that can be read as JSON, also loose JSON such as ['tea']: a list, a single string or the values of an object. A company with any other text there counts as without tags. Signals 0.2.47 and older ignore this field."),
  nicheId: z.string().min(1).optional().describe(
    "Companies of this niche. Each row's inNiche says how: member (a belongs_to_niche membership of its own), employer (a member of the niche has a current job there), or both. A private niche has none without includeLocalOnly.",
  ),
  nicheLink: z.enum(NICHE_LINKS).optional().describe("With nicheId: only the companies that belong to it in this way."),
  missing: z.array(z.enum(ORG_GAPS)).min(1).optional().describe("Companies that lack every listed value. domain: no primary domain; a company that has only alias domains is listed, too."),
}).refine((input) => !input.nicheLink || input.nicheId, { message: "nicheLink needs nicheId", path: ["nicheLink"] });

export const exportNicheMembersSchema = z.object({
  nicheId: z.string().min(1),
  limit: z.number().int().min(1).max(500).optional().describe("Members on a page. Default 200, at most 500."),
  cursor: z.string().regex(/^(contact|org):./).optional().describe("nextCursor of the page before, with the same other parameters."),
  includeLocalOnly: privateFlag("Include a private niche, and private memberships, companies and jobs, each with its scope. A private email address then counts as an address, too, so missing doesn't name email. Default false."),
}).strict();

export const queryNicheReportSchema = z.object({
  nicheId: z.string().min(1),
  includeLocalOnly: privateFlag("Include a private niche, and private memberships, companies, jobs and email addresses. Default false."),
}).strict();

const rosterText = z.string().max(500).nullish();
const rosterRowSchema = z.object({
  kind: z.string().max(500).describe("contact or org. A row with any other text answers as invalid."),
  key: rosterText.describe("Any text of yours, such as the line of the file. The answer to the row repeats it."),
  contactId: rosterText,
  orgId: rosterText,
  name: rosterText.describe("The person's or the company's name."),
  email: rosterText.describe("A person's address. It counts only together with the name, because several people can share one."),
  company: rosterText.describe("The person's current company. It counts only together with the name."),
  platform: rosterText.describe("The platform of the person's account, with platformUserId or platformHandle as create_contact takes them."),
  platformUserId: rosterText,
  platformHandle: rosterText,
  domain: rosterText.describe("The company's web domain."),
}).strict();

export const queryCohortReconciliationSchema = z.object({
  nicheId: z.string().min(1),
  rows: z.array(rosterRowSchema).min(1).max(500).describe("People and companies, at most 500 in a call. For more, send the next ones in the next call and add up the counts."),
  includeLocalOnly: privateFlag("Compare with private entries, too: a private niche, and private memberships, companies, jobs and email addresses. Default false."),
}).strict();

export const getOrgSchema = z
  .object({
    orgId: z.string().min(1).optional(),
    domain: z.string().min(1).optional(),
    includeLocalOnly: privateFlag(
      "Return a private company in full. Without it, such a company answers with its id and redacted: true. Default false.",
    ),
  })
  .refine((input) => Boolean(input.orgId || input.domain), {
    message: "orgId or domain is required",
  });

export const getOrgArooSchema = z.object({
  orgId: z.string().min(1),
  visibility: z.enum(["internal", "public"]).optional(),
  includeLocalOnly: privateFlag(
    "Return a private company in full. Without it, such a company answers with its id and redacted: true. Default false.",
  ),
});

export const createOrgSchema = z.object({
  name: z.string().trim().min(1).max(240),
  orgType: orgTypeSchema.optional(),
  domain: z.string().trim().max(255).nullable().optional(),
  website: z.string().trim().max(2_048).nullable().optional(),
  description: z.string().trim().max(10_000).nullable().optional(),
  location: z.string().trim().max(500).nullable().optional(),
  avatarUrl: z.string().url().nullable().optional(),
  industry: z.string().trim().max(500).nullable().optional(),
  companySize: companySizeSchema.nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
  ownerContactId: z.string().min(1).nullable().optional(),
  accountStage: accountStageSchema.nullable().optional(),
  workflowRunId: z.string().min(1).optional(),
  templateId: z.string().min(1).optional(),
  /** Explicit public event evidence required to bind a Luma organizer as Snowball Hop 0. */
  observedRole: z.literal("organized_by").optional(),
  includeLocalOnly: privateFlag(
    "Default false. A call without id that meets a private entry fills only its empty fields, keeps it private, and answers with its id, what the call sent and `kept`. true: the entry is written and returned like any other.",
  ),
});

export const updateOrgSchema = orgUpdateFieldsSchema.extend({
  orgId: z.string().min(1),
  workflowRunId: z.string().min(1).optional(),
  fieldSources: z
    .record(z.object({ evidenceUrl: z.string().url().optional() }))
    .optional(),
  includeLocalOnly: namedWhenDropped(privateFlag("Default false. With archived: true, people whose job or link there is private count and are named, too.")),
});

export const getOrgRelationshipsSchema = z.object({
  orgId: z.string().min(1),
  includeLocalOnly: z.boolean().optional(),
});

export const listOrgContactsSchema = z.object({
  orgId: z.string().min(1),
  q: z.string().optional(),
  employment: z.enum(["current", "former", "all"]).optional(),
  band: z.enum(["unknown", "weak", "moderate", "strong"]).optional(),
  sort: z.enum(["name", "strength", "lastInteraction", "title"]).optional(),
  dir: z.enum(["asc", "desc"]).optional(),
  page: z.number().int().positive().optional(),
  pageSize: z.number().int().positive().max(100).optional(),
  includeLocalOnly: z.boolean().optional(),
});

export const linkContactToOrgSchema = z.object({
  orgId: z.string().min(1),
  contactId: z.string().min(1),
  title: z.string().trim().max(500).nullable().optional(),
  isCurrent: z.boolean().optional(),
  startedAt: z.number().int().nullable().optional(),
});

export const unlinkContactFromOrgSchema = z.object({
  orgId: z.string().min(1),
  contactId: z.string().min(1),
  mode: z.enum(["remove", "mark_former"]).optional().describe("Default remove: deletes the person's jobs at the company. mark_former ends them."),
  // A value of another type was ignored before #747, so it refuses no call; the answer names it.
  reason: z.string().trim().optional().catch("").describe(
    "Why the link is wrong. With remove, the company is then rejected for this person, also when no job is stored: enrich_contact, create_contact, update_contact, link_contact_to_org and works_at through upsert_edge don't store it for this person (exception: see scope) until enrich_contact sends a page that the rejection doesn't name, or a person links it in Signals. The pages stored with the removed jobs count as named; with includeLocalOnly, private ones count, too. With mark_former it is only noted. One without text is not stored and rejects nothing; a warning says so. An older Signals without this parameter removes and ignores it.",
  ),
  evidenceUrls: z.array(z.string().catch("")).optional().catch([""]).describe("With reason: web pages it is about, such as the page that led to the wrong link. Only addresses that fieldSources of enrich_contact would take are stored; a warning names the others. With mark_former only the first one is kept, and a warning names the others."),
  scope: z.enum(["shared", "local_only"]).optional().catch("local_only").describe("With reason: local_only when the reason comes from a private entry. Any other value counts as local_only. Normally shared by default; for a private company always local_only. A local_only rejection of a shared company holds for every call, but the reason and the pages are given only with includeLocalOnly. For a private company, send includeLocalOnly: true so that it is followed; link_contact_to_org and create_contact don't have it and don't follow it."),
});

export const getOrgEmailIntelligenceSchema = z.object({
  orgId: z.string().min(1),
  includeLocalOnly: privateFlag(
    "Answer for a private company, too, and show and count private addresses and predicted addresses of a person whose job at that company is private. Without it, such a company answers as in get_org. Default false.",
  ),
});
export const inferOrgEmailPatternSchema = z.object({
  orgId: z.string().min(1),
  checkMail: z.boolean().optional(),
});
export const setOrgEmailPatternSchema = z.object({
  orgId: z.string().min(1),
  pattern: z.string().optional(),
  evidenceUrl: z.string().url().optional(),
  clear: z.boolean().optional(),
}).refine((input) => input.clear || Boolean(input.pattern), {
  message: "pattern is required unless clear is true",
  path: ["pattern"],
});
export const generateOrgEmailCandidatesSchema = z.object({
  orgId: z.string().min(1),
  contactIds: z.array(z.string().min(1)).optional(),
});
const emailCandidateStatusSchema = z.enum(["predicted", "uncertain", "verified", "invalid"]);
export const listEmailCandidatesSchema = z.object({
  orgId: z.string().min(1).optional(),
  contactId: z.string().min(1).optional(),
  status: emailCandidateStatusSchema.optional(),
  includePredicted: z.boolean().optional(),
  includeLocalOnly: privateFlag("Include candidates at private companies, and those of a person whose job at that company is private. Default false."),
}).refine((input) => Boolean(input.orgId || input.contactId), {
  message: "orgId or contactId is required",
});
export const updateEmailCandidateSchema = z.object({
  candidateId: z.string().min(1),
  action: z.enum(["verify", "invalidate", "mark_uncertain", "correct", "probe"]),
  address: z.string().email().optional(),
  evidenceUrl: z.string().url().optional(),
  note: z.string().max(2_000).optional(),
});
export const addOrgDomainAliasSchema = z.object({
  orgId: z.string().min(1),
  domain: z.string().trim().min(1).max(255),
});

export const logOrgActivitySchema = z.object({
  orgId: z.string().min(1),
  contactId: z.string().min(1).nullable().optional(),
  activityType: z.enum([
    "funding", "hiring", "leadership_change", "product_launch", "news", "content",
    "engagement", "note", "contact_linked", "contact_unlinked", "profile_updated",
    "profile_enriched", "email_pattern_inferred", "email_verified", "followed",
    "unfollowed", "workflow_started", "task_created",
  ]),
  title: z.string().trim().min(1).max(500),
  summary: z.string().max(20_000).nullable().optional(),
  whyItMatters: z.string().max(4_000).nullable().optional(),
  recommendedAction: z.record(z.unknown()).optional(),
  url: z.string().url().nullable().optional(),
  occurredAt: z.number().int().optional(),
  workflowRunId: z.string().min(1).nullable().optional(),
  dedupeKey: z.string().min(1).optional(),
  scope: z.enum(["shared", "local_only"]).optional(),
  metadata: z.record(z.unknown()).optional(),
  includeLocalOnly: privateFlag(
    "Default false: when the same entry is there already and is private, the answer has only its id. true returns it.",
  ),
});
export const listOrgActivitySchema = z.object({
  orgId: z.string().min(1),
  category: z.enum(["signal", "workspace", "all"]).optional(),
  types: z.array(z.string().min(1)).optional(),
  since: z.number().int().optional(),
  page: z.number().int().positive().optional(),
  pageSize: z.number().int().positive().max(100).optional(),
  includeLocalOnly: z.boolean().optional(),
});
export const followOrgSchema = z.object({ orgId: z.string().min(1), follow: z.boolean() });

export const queryGraphSchema = z.object({
  nodeType: graphNodeType,
  nodeId: z.string().min(1),
  edgeTypes: z.array(z.string()).optional(),
  direction: z.enum(["outgoing", "incoming", "both"]).optional(),
  includeLocalOnly: z.boolean().optional(),
});

export const upsertEdgeSchema = z.object({
  srcType: graphNodeType,
  srcId: z.string().min(1),
  dstType: graphNodeType,
  dstId: z.string().min(1),
  edgeType: z.string().min(1),
  weight: z.number().optional(),
  properties: z.record(z.unknown()).optional().describe(
    "Replaces the stored properties. On a private edge, and on one that query_graph leaves out with a private niche, company or launch, only with includeLocalOnly: true; otherwise they stay as they are, unless none are stored. For belongs_to_niche, evidenceUrl is the web page that shows the membership; audit_contact_evidence reads it.",
  ),
  propertiesPrivate: z.record(z.unknown()).optional(),
  scope: z.enum(["shared", "local_only"]).optional().describe(
    "For contact connected_to, explicit local_only narrows every stored orientation in place; omission preserves an existing private connection. A private edge stays private without includeLocalOnly, a private relationship always. New edges use the current type default.",
  ),
  source: z.string().optional().describe(
    "Contact connected_to and follows always store agent:upsert_edge, keeping agent evidence separate from import/sync sources. Accepted as given for other edge types.",
  ),
  includeLocalOnly: privateFlag(
    "Default false: a private edge stays private. Of a private edge, and of one that query_graph leaves out with a private niche, company or launch, only empty values are filled, and `kept` names the sent values that were left as they were; properties count as one value. true: values and scope are stored as sent. A private relationship stays private either way.",
  ),
});

// "Communication: meeting, call, …. Social: …", built from the groups so it can't drift from the enum.
const INTERACTION_TYPE_NOTES: Partial<Record<string, string>> = {
  connection_accepted: "the contact accepted a LinkedIn connection; marks a connect goal achieved",
};
const INTERACTION_TYPE_DESCRIPTION = `${Object.entries(INTERACTION_TYPE_GROUPS)
  .map(([group, types]) => {
    const listed = types.map((type) => (INTERACTION_TYPE_NOTES[type] ? `${type} (${INTERACTION_TYPE_NOTES[type]})` : type));
    return `${group.charAt(0).toUpperCase()}${group.slice(1)}: ${listed.join(", ")}.`;
  })
  .join(" ")} A post seen on the contact is not one of these: record it with log_seen_post.`;

export const logInteractionSchema = z.object({
  contactId: z.string().min(1),
  runId: z.string().min(1).optional(),
  // The values logInteraction accepts (#593); an unknown one is a VALIDATION_ERROR naming them.
  interactionType: z
    .enum(INTERACTION_TYPES)
    .describe(INTERACTION_TYPE_DESCRIPTION),
  url: z.string().url().regex(/^https?:\/\//i, "url must be an http(s) link").optional().describe("Link to the action. Normalized with URL.href, never fetched. Repeated links append separate interactions."),
  platform: z.enum(PLATFORMS).optional(),
  occurredAt: z.number().int().optional(),
  orgId: z.string().optional(),
  direction: z.enum(["inbound", "outbound", "mutual"]).optional(),
  summary: z.string().optional(),
  isMeaningful: z.boolean().optional(),
  scope: z.enum(["shared", "local_only"]).optional(),
  contentItemId: z.string().optional(),
  attachmentIds: z.array(z.string().min(1)).optional(),
  metadata: z.record(z.unknown()).optional(),
  // A value of another type counts as not set (rule: no input accepted before is refused now).
  proposal: z.boolean().optional().catch(undefined).describe("true for a message or comment that is only proposed and hasn't been sent. The entry shows as a proposal on the timeline. It doesn't count as contact with the person."),
});

export const listInteractionsSchema = z.object({
  contactId: z.string().trim().min(1),
  interactionType: z.enum(INTERACTION_TYPES).optional(),
  page: z.number().int().positive().optional(),
  pageSize: z.number().int().positive().max(100).optional(),
  includeLocalOnly: z.boolean().optional(),
}).strict();

// A post the agent saw on a contact (#593): its own tool, so a seen post always has its URL.
export const logSeenPostSchema = z.object({
  contactId: z.string().min(1),
  url: z.string().url().regex(/^https?:\/\//i, "url must be an http(s) link").describe("The post's permalink."),
  excerpt: z
    .string()
    .regex(/\S/, "excerpt is empty")
    .describe("What the post says, as seen. At most 500 characters are kept: longer text is cut at a word boundary when there is one in its second half, otherwise mid-word, and flagged excerptTruncated."),
  seenAt: z.number().int().optional().describe("Unix seconds when the post was seen. Defaults to now."),
  scope: z.enum(["shared", "local_only"]).optional().describe("Defaults to local_only (private to this workspace)."),
  includeLocalOnly: privateFlag(
    "Default false: a repeat that meets a private post answers with its id, not with what is stored. true: the stored post is returned.",
  ),
});

// Strict (#583): an unknown filter is rejected rather than ignored, which used to return every niche.
export const queryNichesSchema = z.object({
  id: z
    .string()
    .min(1)
    .optional()
    .describe("Exact niche ID. Returns that niche or nothing, e.g. to check a niche exists before attaching members."),
  search: z
    .string()
    .optional()
    .describe("Case-insensitive substring of the niche name or slug, e.g. \"fintech\" or \"event-2026\"."),
  status: z.enum(["candidate", "active", "merged", "archived"]).optional(),
  page: z.number().int().positive().optional(),
  pageSize: z.number().int().positive().max(100).optional(),
  includeLocalOnly: z.boolean().optional(),
}).strict();

export const upsertNicheSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(1),
  description: z.string().optional(),
  nicheType: z.enum(["interest", "firmographic", "behavioral", "custom"]).optional(),
  status: z.enum(["candidate", "active", "merged", "archived"]).optional(),
  scope: z.enum(["shared", "local_only"]).optional(),
  metadata: z.record(z.unknown()).optional(),
  includeLocalOnly: privateFlag(
    "Default false. A call without id that meets a private entry fills only its empty fields, keeps it private, and answers with its id, what the call sent and `kept`. true: the entry is written and returned like any other.",
  ),
});

// --- Events (#564) ---

// The value lists live beside the table in `@/lib/db/schema`; the tool schemas derive from them.
// Display maps (`EVENT_ROLE_LABELS`, `EVENT_ROLE_ORDER`, `PROVIDER_LABELS`) and the Go CLI's
// `eventContactRoles` keep their own lists, so a new role or provider must be added there too.
const eventProvider = z.enum(EVENT_PROVIDERS, {
  errorMap: () => ({
    message: `provider must be one of ${EVENT_PROVIDERS.join(", ")}; use "other" for any other listing site.`,
  }),
});
const eventPhase = z.enum(EVENT_PHASES);
const eventStatus = z.enum(EVENT_STATUSES);
const eventRole = z.enum(EVENT_ROLES);

export const upsertEventSchema = z.object({
  id: z.string().min(1).optional().describe("Update this event. Without it, an event with the same sourceUrl is updated, else one is created."),
  name: z.string().trim().min(1).optional().describe("Required to create an event."),
  startsAt: z.number().int().nullable().optional().describe("Unix seconds; null clears it."),
  endsAt: z.number().int().nullable().optional().describe(
    "Unix seconds; null clears it. Must not be before startsAt. Without it the event counts as live for 24 hours from startsAt.",
  ),
  timezone: z.string().nullable().optional().describe("IANA zone for display, e.g. \"America/Los_Angeles\"."),
  venue: z.string().nullable().optional().describe("Free text, e.g. \"Fort Mason, San Francisco\" or \"Online\"."),
  provider: eventProvider.nullable().optional(),
  sourceUrl: z.string().nullable().optional().describe(
    "The event page (http or https). Normalized: scheme and host lower-cased; fragment, trailing slash and utm_* parameters dropped. One event per URL: a URL another event holds is refused.",
  ),
  status: eventStatus.optional().describe("Defaults to active. Reported beside the phase, which comes from the dates."),
  description: z.string().nullable().optional(),
  scope: z.enum(["shared", "local_only"]).optional(),
  metadata: z.record(z.unknown()).optional(),
  includeLocalOnly: privateFlag(
    "Default false. A call without id that meets a private entry fills only its empty fields, keeps it private, and answers with its id, what the call sent and `kept`. With id, the values you send are written, but an end without a start, or a start that a stored end may contradict, is left out and named in `kept`: send both dates. true: the entry is written and returned like any other.",
  ),
}).strict();

export const queryEventsSchema = z.object({
  id: z.string().min(1).optional().describe("Exact event ID. Returns that event or nothing, e.g. to check an event exists."),
  search: z.string().optional().describe("Case-insensitive substring of the event name or venue."),
  phase: eventPhase.optional().describe(
    "unscheduled = no startsAt; upcoming = before startsAt; live = from startsAt until endsAt (or 24 h); past = after.",
  ),
  provider: eventProvider.optional(),
  status: eventStatus.optional(),
  page: z.number().int().positive().optional(),
  pageSize: z.number().int().positive().max(100).optional(),
  includeLocalOnly: z.boolean().optional(),
}).strict();

export const queryEventMembersSchema = z.object({
  eventId: z.string().min(1),
  roles: z.array(eventRole).min(1).optional().describe("Only members holding any of these roles. Default: every role."),
  memberType: z.enum(["contact", "org"]).optional().describe("Only contacts or only orgs. Default: both."),
  orgId: z.string().min(1).optional().describe(
    "Only contacts with the given employment at this org (\"people at the event who work or worked at org Y\"). Not combinable with memberType org.",
  ),
  employment: z.enum(["current", "past", "any"]).optional().describe(
    "With orgId. current = a current employment there or a legacy works_at edge (as list_org_contacts counts it); past = an ended employment there and no current one; any = either (default).",
  ),
  page: z.number().int().positive().optional(),
  pageSize: z.number().int().positive().max(100).optional(),
  includeLocalOnly: z.boolean().optional().describe(
    "Include local_only role edges, and with orgId local_only employments and works_at edges. Default false, as in list_org_contacts. The event's roleCounts follow the same filter. Required to read a local_only event at all.",
  ),
}).strict();

export const deleteEventSchema = z.object({
  id: z.string().min(1),
}).strict();

export const queryLaunchesSchema = z.object({
  search: z.string().optional(),
  status: z
    .enum(["draft", "generating", "simulating", "ready", "live", "completed", "archived"])
    .optional(),
  page: z.number().int().positive().optional(),
  pageSize: z.number().int().positive().max(100).optional(),
  includeLocalOnly: z.boolean().optional(),
});

export const upsertLaunchSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(1),
  brief: z.string().optional(),
  status: z
    .enum(["draft", "generating", "simulating", "ready", "live", "completed", "archived"])
    .optional(),
  primaryPlatform: z.string().optional(),
  audienceSpec: z.record(z.unknown()).optional(),
  workflowTemplateId: z.string().optional(),
  scope: z.enum(["shared", "local_only"]).optional(),
  metadata: z.object({ writing: launchWritingPatchSchema.optional() }).passthrough().optional(),
  launchedAt: z.number().int().optional(),
  completedAt: z.number().int().optional(),
  /** Dispatch-issued capability from a composed workflow brief; binds this launch to that run. */
  writingScopeToken: z.string().min(1).optional(),
  includeLocalOnly: privateFlag(
    "Return a private launch's stored status too and, in texts, its hidden texts and the sources whose approval they wait for. Default false: neither list, and normally only a status that this call sends.",
  ),
});

export const upsertVariantSchema = z.object({
  id: z.string().optional(),
  launchId: z.string().min(1),
  label: z.string().optional(),
  variantType: z.string().optional(),
  body: z.string().optional(),
  contentItemId: z.string().optional(),
  status: z.enum(["draft", "simulated", "selected", "published", "rejected"]).optional(),
  predictedScore: z.number().optional(),
  predictionConfidence: z.number().optional(),
  predictedMetrics: z.record(z.unknown()).optional(),
  predictionModel: z.string().optional(),
  simulatedAt: z.number().int().optional(),
  generationModel: z.string().optional(),
  generationMetadata: z.record(z.unknown()).optional(),
  metadata: z.record(z.unknown()).optional(),
  platform: z.string().optional(),
  publishedAt: z.number().int().optional(),
});

export const semanticSearchSchema = z.object({
  query: z.string().min(1),
  nodeTypes: z.array(graphNodeType).optional(),
  kind: z.enum(["profile", "description", "body", "persona"]).optional(),
  k: z.number().int().positive().max(100).optional(),
  includeLocalOnly: z.boolean().optional(),
});

const populationSpecSchema = z.object({
  contactIds: z.array(z.string()).optional(),
  nicheIds: z.array(z.string()).optional(),
  orgIds: z.array(z.string()).optional(),
  sampleSize: z.number().int().positive().optional(),
  seed: z.number().int().optional(),
});

export const createSimulationRunSchema = z.object({
  variantId: z.string().min(1),
  populationSpec: populationSpecSchema.optional(),
  batchId: z.string().optional(),
  predictionModel: z.string().optional(),
  config: z.record(z.unknown()).optional(),
});

export const querySimulationsSchema = z.object({
  variantId: z.string().optional(),
  launchId: z.string().optional(),
  batchId: z.string().optional(),
  status: z.enum(["pending", "running", "completed", "failed", "cancelled"]).optional(),
  includeAgents: z.boolean().optional(),
  includeTranscripts: z.boolean().optional(),
  includeCalibrations: z.boolean().optional(),
  page: z.number().int().positive().optional(),
  pageSize: z.number().int().positive().max(100).optional(),
});

const simulationAgentResultSchema = z.object({
  agentId: z.string().min(1),
  engagementScore: z.number().min(0).max(100).optional(),
  outcome: z.string().optional(),
  predictedActions: z.union([z.array(z.record(z.unknown())), z.record(z.unknown())]).optional(),
  transcript: z.unknown().optional(),
});

export const recordSimulationResultsSchema = z.object({
  runId: z.string().min(1),
  results: z.array(simulationAgentResultSchema).min(1),
});

export const completeSimulationRunObjectSchema = z.object({
  runId: z.string().min(1),
  status: z.enum(["completed", "failed", "cancelled"]).optional(),
  predictedScore: z.number().min(0).max(100).optional(),
  predictionConfidence: z.number().min(0).max(1).optional(),
  predictedMetrics: z.record(z.number().nonnegative()).optional(),
  error: z.string().optional(),
});

export const completeSimulationRunSchema = completeSimulationRunObjectSchema.superRefine(
  (input, ctx) => {
    const status = input.status ?? "completed";
    if (status !== "completed") return;
    if (input.predictedMetrics === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["predictedMetrics"],
        message:
          "predictedMetrics is required when completing a simulation run (engagement_metrics keyspace)",
      });
    }
  },
);

export const calibrateSimulationRunSchema = z.object({
  runId: z.string().min(1),
  observedUntil: z.number().int().optional(),
});

export const queryOrgIdentitiesSchema = z.object({
  orgId: z.string().optional(),
  includeLocalOnly: privateFlag("Include the identities of private companies. Default false."),
  platform: z.string().optional(),
  page: z.number().int().positive().optional(),
  pageSize: z.number().int().positive().max(100).optional(),
});

export const upsertOrgIdentitySchema = z.object({
  id: z.string().optional(),
  orgId: z.string().min(1),
  platform: z.string().min(1),
  platformUserId: z.string().min(1),
  platformHandle: z.string().optional(),
  platformUrl: z.string().optional(),
  platformData: z.record(z.unknown()).optional(),
  displayName: z.string().optional(),
  bio: z.string().optional(),
  avatarUrl: z.string().optional(),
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
});
