import { createHash } from "node:crypto";
import { and, eq, inArray, ne } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import { contactEmployments, contacts, interactions, orgActivities, orgs } from "@/lib/db/schema";
import { assertOrgActivityType, orgActivityCategory, type OrgActivityCategory } from "@/lib/db/org-activity-types";
import type { OrgActivity } from "@/lib/db/types";
import { parseContactMetadata } from "@/lib/db/queries/resolve-contact-profile";
import { isNotProposed } from "@/lib/db/queries/interaction-proposals";
import { SEEN_POST_INTERACTION_TYPE } from "@/lib/db/queries/seen-posts";

export type LogOrgActivityInput = {
  orgId: string;
  contactId?: string | null;
  activityType: string;
  title: string;
  summary?: string | null;
  whyItMatters?: string | null;
  recommendedAction?: Record<string, unknown>;
  url?: string | null;
  occurredAt?: number;
  source: string;
  workflowRunId?: string | null;
  dedupeKey?: string;
  scope?: "shared" | "local_only";
  metadata?: Record<string, unknown>;
};

function actorForSource(source: string): "user" | "agent" | "system" | "sync" {
  if (source.startsWith("manual")) return "user";
  if (source.startsWith("agent")) return "agent";
  if (source.startsWith("sync") || source.startsWith("import")) return "sync";
  return "system";
}

function defaultDedupeKey(input: LogOrgActivityInput, occurredAt: number): string {
  const category = orgActivityCategory(input.activityType);
  const subject = category === "signal"
    ? `${input.url?.trim().toLowerCase() || input.title.trim().toLowerCase()}|${Math.floor(occurredAt / 86_400)}`
    : `${input.contactId ?? input.workflowRunId ?? input.title.trim().toLowerCase()}`;
  return createHash("sha256")
    .update(`${input.orgId}|${input.activityType}|${subject}`)
    .digest("hex");
}

export function logOrgActivity(input: LogOrgActivityInput): { activity: OrgActivity; created: boolean } {
  const activityType = assertOrgActivityType(input.activityType);
  const occurredAt = input.occurredAt ?? Math.floor(Date.now() / 1000);
  const dedupeKey = input.dedupeKey ?? defaultDedupeKey(input, occurredAt);
  const existing = db.select().from(orgActivities).where(eq(orgActivities.dedupeKey, dedupeKey)).get();
  if (existing) return { activity: existing, created: false };
  const id = nanoid();
  db.insert(orgActivities).values({
    id,
    orgId: input.orgId,
    contactId: input.contactId ?? null,
    activityType,
    title: input.title,
    summary: input.summary ?? null,
    whyItMatters: input.whyItMatters ?? null,
    recommendedAction: JSON.stringify(input.recommendedAction ?? {}),
    url: input.url ?? null,
    occurredAt,
    actor: actorForSource(input.source),
    source: input.source,
    workflowRunId: input.workflowRunId ?? null,
    dedupeKey,
    scope: input.scope ?? "shared",
    metadata: JSON.stringify(input.metadata ?? {}),
  }).run();
  return { activity: db.select().from(orgActivities).where(eq(orgActivities.id, id)).get()!, created: true };
}

/** In the metadata of an entry on a removal: it names the person also when no job there is left (#747). */
export const NAMES_PERSON = "namesPerson";

function namesPerson({ activityType, metadata }: OrgActivity): boolean {
  return activityType === "contact_unlinked" && parseContactMetadata(metadata)?.[NAMES_PERSON] === true;
}

function sourceLabel(source: string): string {
  if (source.startsWith("agent:signal")) return "Agent scan";
  if (source.startsWith("agent")) return "Agent";
  if (source.startsWith("manual")) return "You";
  if (source.startsWith("sync") || source.startsWith("import")) return "Synced";
  return "System";
}

export function listOrgTimeline(
  orgId: string,
  options: {
    page?: number;
    pageSize?: number;
    category?: OrgActivityCategory | "all";
    types?: string[];
    since?: number;
    includeLocalOnly?: boolean;
  } = {},
) {
  const org = db.select().from(orgs).where(eq(orgs.id, orgId)).get();
  if (!org || (!options.includeLocalOnly && org.scope === "local_only")) {
    return { data: [], total: 0 };
  }
  const employmentRows = db.select({
    contactId: contactEmployments.contactId,
    isCurrent: contactEmployments.isCurrent,
    endedAt: contactEmployments.endedAt,
    updatedAt: contactEmployments.updatedAt,
  }).from(contactEmployments)
    .where(and(
      eq(contactEmployments.orgId, orgId),
      options.includeLocalOnly ? undefined : eq(contactEmployments.scope, "shared"),
    )).all();
  const memberIds = [...new Set(employmentRows.map((row) => row.contactId))];
  const memberIdSet = new Set(memberIds);
  // A former member's interactions show up to the end of their stint there. When no end is known, as for a former
  // job from a Google card, the job was over by the row's last change. A current member is unbounded.
  const memberUntil = new Map<string, number>();
  for (const row of employmentRows) {
    const until = row.isCurrent ? Number.POSITIVE_INFINITY : row.endedAt ?? row.updatedAt;
    memberUntil.set(row.contactId, Math.max(memberUntil.get(row.contactId) ?? -Infinity, until));
  }
  const entries = db.select().from(orgActivities).where(
    and(
      eq(orgActivities.orgId, orgId),
      options.includeLocalOnly ? undefined : eq(orgActivities.scope, "shared"),
    ),
  ).all();
  const namedIn = (entry: OrgActivity) =>
    entry.contactId && (memberIdSet.has(entry.contactId) || options.includeLocalOnly || namesPerson(entry)) ? entry.contactId : undefined;
  const namedIds = [...new Set([...memberIds, ...entries.flatMap((entry) => namedIn(entry) ?? [])])];
  const people = namedIds.length
    ? db.select({ id: contacts.id, name: contacts.name }).from(contacts).where(inArray(contacts.id, namedIds)).all()
    : [];
  const peopleById = new Map(people.map((person) => [person.id, person]));
  const activities = entries.map((activity) => ({
    id: activity.id,
    kind: "org_activity" as const,
    type: activity.activityType,
    category: orgActivityCategory(activity.activityType),
    title: activity.title,
    summary: activity.summary,
    whyItMatters: activity.whyItMatters,
    recommendedAction: JSON.parse(activity.recommendedAction ?? "{}"),
    contact: peopleById.get(namedIn(activity) ?? "") ?? null,
    occurredAt: activity.occurredAt,
    ingestedAt: activity.createdAt,
    isNew: activity.createdAt > (org?.feedSeenAt ?? 0),
    actor: activity.actor,
    sourceLabel: sourceLabel(activity.source),
    sourceDetail: activity.source,
    url: activity.url,
    workflowRunId: activity.workflowRunId,
    attachments: [],
  }));
  const availableInteractions = db.select().from(interactions).where(
    and(
      // A seen post isn't an exchange with the contact (#593).
      ne(interactions.interactionType, SEEN_POST_INTERACTION_TYPE),
      isNotProposed(),
      options.includeLocalOnly ? undefined : eq(interactions.scope, "shared"),
    ),
  ).all();
  const interactionRows: {
    id: string;
    kind: "interaction";
    type: string;
    category: "workspace";
    title: string;
    summary: string | null;
    whyItMatters: null;
    recommendedAction: Record<string, never>;
    contact: { id: string; name: string } | null;
    occurredAt: number;
    ingestedAt: number;
    isNew: boolean;
    actor: "user" | "agent" | "system" | "sync";
    sourceLabel: string;
    sourceDetail: string;
    url: null;
    workflowRunId: string | null;
    attachments: never[];
  }[] = [];
  for (const interaction of availableInteractions) {
    if (interaction.orgId !== orgId) {
      if (!memberIdSet.has(interaction.contactId)) continue;
      if (interaction.occurredAt > (memberUntil.get(interaction.contactId) ?? Number.POSITIVE_INFINITY)) continue;
    }
    interactionRows.push({
      id: interaction.id,
      kind: "interaction" as const,
      type: interaction.interactionType,
      category: "workspace" as const,
      title: interaction.interactionType === "note" ? "Note" : interaction.interactionType.replaceAll("_", " "),
      summary: interaction.summary,
      whyItMatters: null,
      recommendedAction: {},
      contact: (memberIdSet.has(interaction.contactId) && peopleById.get(interaction.contactId)) || null,
      occurredAt: interaction.occurredAt,
      ingestedAt: interaction.createdAt,
      isNew: interaction.createdAt > (org?.feedSeenAt ?? 0),
      actor: actorForSource(interaction.source),
      sourceLabel: sourceLabel(interaction.source),
      sourceDetail: interaction.source,
      url: null,
      workflowRunId: interaction.workflowRunId,
      attachments: [],
    });
  }
  const rows = [] as (typeof activities[number] | typeof interactionRows[number])[];
  const typeSet = options.types?.length ? new Set(options.types) : null;
  const since = options.since;
  for (const row of [...activities, ...interactionRows]) {
    if (options.category && options.category !== "all" && row.category !== options.category) continue;
    if (typeSet && !typeSet.has(row.type)) continue;
    if (since && row.occurredAt < since) continue;
    rows.push(row);
  }
  rows.sort((a, b) => b.occurredAt - a.occurredAt || b.ingestedAt - a.ingestedAt || b.id.localeCompare(a.id));
  const total = rows.length;
  const page = options.page ?? 1;
  const pageSize = options.pageSize ?? 25;
  return { data: rows.slice((page - 1) * pageSize, page * pageSize), total };
}
