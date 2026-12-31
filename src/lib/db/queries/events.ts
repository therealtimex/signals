import { and, desc, eq, inArray, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import { fillPrivateEntry } from "@/lib/db/queries/private-entries";
import {
  contactEmployments,
  contacts,
  events,
  graphEdges,
  orgs,
  EVENT_CONTACT_ROLES,
  EVENT_ORG_ROLES,
  EVENT_PHASES,
  EVENT_ROLES,
  type EVENT_PROVIDERS,
  type EVENT_STATUSES,
} from "@/lib/db/schema";
import { foldSearchNeedle, SEARCH_FOLD_SQL_FUNCTION } from "@/lib/db/search-fold";
import { pageOffset } from "@/lib/pagination";

/**
 * Events (#564): a conference, hackathon or meetup as a CRM node. Who took part is a typed edge
 * into the event, one per role, so a person can both attend and speak:
 * contact → event `registered_for | attended | spoke_at | judged`, org → event `sponsored | organized`.
 * Organizers are only ever edges; there is no organizer column to drift from them.
 */

export type EventRow = typeof events.$inferSelect;
export type EventProvider = (typeof EVENT_PROVIDERS)[number];
export type EventStatus = (typeof EVENT_STATUSES)[number];

export { EVENT_CONTACT_ROLES, EVENT_ORG_ROLES, EVENT_ROLES, EVENT_PHASES };
export type EventContactRole = (typeof EVENT_CONTACT_ROLES)[number];
export type EventOrgRole = (typeof EVENT_ORG_ROLES)[number];
export type EventRole = (typeof EVENT_ROLES)[number];

/** A member is listed under its strongest role first: organizers, then sponsors, speakers, ... */
const ROLE_STRENGTH: Record<EventRole, number> = {
  organized: 0,
  sponsored: 1,
  spoke_at: 2,
  judged: 3,
  attended: 4,
  registered_for: 5,
};

export function isEventRole(edgeType: string): edgeType is EventRole {
  return (EVENT_ROLES as readonly string[]).includes(edgeType);
}

/** The roles a node of this type may hold in an event, or none. */
export function eventRolesFor(srcType: string): readonly EventRole[] {
  if (srcType === "contact") return EVENT_CONTACT_ROLES;
  if (srcType === "org") return EVENT_ORG_ROLES;
  return [];
}

/** A rule an event input broke. Handlers turn it into a `VALIDATION_ERROR`. */
export class EventValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EventValidationError";
  }
}

// --- Phase ------------------------------------------------------------------------------------

export type EventPhase = (typeof EVENT_PHASES)[number];

/** How long an event without an end time counts as live after it starts. */
export const EVENT_DEFAULT_LIVE_SECONDS = 24 * 60 * 60;

/**
 * The phase is derived from the dates on every read, so it never goes stale:
 * - `unscheduled`: no `startsAt`;
 * - `upcoming`: before `startsAt`;
 * - `live`: from `startsAt` (inclusive) until `endsAt` (exclusive), or `startsAt + 24 h` without one;
 * - `past`: from then on.
 * `status: cancelled` is reported next to the phase, not instead of it.
 */
export function eventPhase(
  event: Pick<EventRow, "startsAt" | "endsAt">,
  now: number = Math.floor(Date.now() / 1000),
): EventPhase {
  if (event.startsAt === null || event.startsAt === undefined) return "unscheduled";
  if (now < event.startsAt) return "upcoming";
  const end = event.endsAt ?? event.startsAt + EVENT_DEFAULT_LIVE_SECONDS;
  return now < end ? "live" : "past";
}

function phaseCondition(phase: EventPhase, now: number): SQL {
  const end = sql`COALESCE(${events.endsAt}, ${events.startsAt} + ${EVENT_DEFAULT_LIVE_SECONDS})`;
  switch (phase) {
    case "unscheduled":
      return sql`${events.startsAt} IS NULL`;
    case "upcoming":
      return sql`${events.startsAt} > ${now}`;
    case "live":
      return sql`${events.startsAt} <= ${now} AND ${now} < ${end}`;
    case "past":
      return sql`${events.startsAt} IS NOT NULL AND ${now} >= ${end}`;
  }
}

// --- Source URL -------------------------------------------------------------------------------

/**
 * The one normalization of an event page URL, so the same event found twice is one row: scheme and
 * host lower-cased (by `URL`), default port, fragment, trailing slash and `utm_*` parameters
 * dropped; the path's case and every other parameter kept, in order. Only http(s) URLs are events.
 */
export function normalizeEventSourceUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new EventValidationError(`sourceUrl ${JSON.stringify(raw)} is not a URL.`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new EventValidationError(`sourceUrl must be an http(s) URL, not ${url.protocol}.`);
  }
  const params = [...url.searchParams].filter(([key]) => !key.toLowerCase().startsWith("utm_"));
  const search = params.length ? `?${new URLSearchParams(params).toString()}` : "";
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.protocol}//${url.host}${path}${search}`;
}

// --- Reads ------------------------------------------------------------------------------------

export function getEventById(id: string): EventRow | undefined {
  return db.select().from(events).where(eq(events.id, id)).get();
}

export function getEventBySourceUrl(sourceUrl: string): EventRow | undefined {
  return db.select().from(events).where(eq(events.sourceUrl, sourceUrl)).get();
}

export type EventRoleCounts = Record<EventRole, number>;

/**
 * Role edges, and the employments behind an `orgId` filter, are read like `list_org_contacts`
 * reads its records: only `shared` ones unless `includeLocalOnly` (lead r11).
 */
function sharedEdges(includeLocalOnly: boolean | undefined): SQL | undefined {
  return includeLocalOnly ? undefined : eq(graphEdges.scope, "shared");
}

/** A private company isn't a member that a shared read lists or counts, whatever scope its role has. */
function withoutPrivateOrgs(includeLocalOnly: boolean | undefined): SQL | undefined {
  if (includeLocalOnly) return undefined;
  const privateOrgs = db.select({ id: orgs.id }).from(orgs).where(eq(orgs.scope, "local_only"));
  return or(ne(graphEdges.srcType, "org"), notInArray(graphEdges.srcId, privateOrgs));
}

function emptyRoleCounts(): EventRoleCounts {
  return { registered_for: 0, attended: 0, spoke_at: 0, judged: 0, sponsored: 0, organized: 0 };
}

/**
 * Member counts per role for each event, and the organizer orgs (from `organized` edges), under
 * the same scope filter as the member list, so the counts match what it lists.
 */
function eventSummaries(
  eventIds: string[],
  includeLocalOnly?: boolean,
): Map<string, { roleCounts: EventRoleCounts; organizers: { id: string; name: string }[] }> {
  const summaries = new Map(
    eventIds.map((id) => [id, { roleCounts: emptyRoleCounts(), organizers: [] as { id: string; name: string }[] }]),
  );
  if (eventIds.length === 0) return summaries;

  const counts = db
    .select({ eventId: graphEdges.dstId, role: graphEdges.edgeType, total: sql<number>`COUNT(*)` })
    .from(graphEdges)
    .where(
      and(
        eq(graphEdges.dstType, "event"),
        inArray(graphEdges.dstId, eventIds),
        inArray(graphEdges.edgeType, [...EVENT_ROLES]),
        sharedEdges(includeLocalOnly),
        withoutPrivateOrgs(includeLocalOnly),
      ),
    )
    .groupBy(graphEdges.dstId, graphEdges.edgeType)
    .all();
  for (const row of counts) {
    const summary = summaries.get(row.eventId);
    if (summary && isEventRole(row.role)) summary.roleCounts[row.role] = Number(row.total);
  }

  const organizers = db
    .select({ eventId: graphEdges.dstId, id: orgs.id, name: orgs.name })
    .from(graphEdges)
    .innerJoin(orgs, eq(orgs.id, graphEdges.srcId))
    .where(
      and(
        eq(graphEdges.dstType, "event"),
        inArray(graphEdges.dstId, eventIds),
        eq(graphEdges.srcType, "org"),
        eq(graphEdges.edgeType, "organized"),
        sharedEdges(includeLocalOnly),
        withoutPrivateOrgs(includeLocalOnly),
      ),
    )
    .orderBy(orgs.name)
    .all();
  for (const row of organizers) summaries.get(row.eventId)?.organizers.push({ id: row.id, name: row.name });

  return summaries;
}

export type EventSummary = EventRow & {
  phase: EventPhase;
  roleCounts: EventRoleCounts;
  organizers: { id: string; name: string }[];
};

export function summarizeEvent(
  event: EventRow,
  now?: number,
  opts: { includeLocalOnly?: boolean } = {},
): EventSummary {
  const summary = eventSummaries([event.id], opts.includeLocalOnly).get(event.id)!;
  return { ...event, phase: eventPhase(event, now), ...summary };
}

/** Escape `\`, `%` and `_` so a literal can sit inside a `LIKE … ESCAPE '\'` pattern. */
function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

export type ListEventsOptions = {
  id?: string;
  search?: string;
  phase?: EventPhase;
  provider?: EventProvider;
  status?: EventStatus;
  page?: number;
  pageSize?: number;
  includeLocalOnly?: boolean;
  now?: number;
};

/** Events, newest first (by start, else by creation), each with its role counts and organizers. */
export function listEvents(opts: ListEventsOptions = {}): { data: EventSummary[]; total: number } {
  const page = opts.page ?? 1;
  const pageSize = opts.pageSize ?? 20;
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const conditions: SQL[] = [];

  if (!opts.includeLocalOnly) conditions.push(eq(events.scope, "shared"));
  if (opts.id) conditions.push(eq(events.id, opts.id));
  if (opts.provider) conditions.push(eq(events.provider, opts.provider));
  if (opts.status) conditions.push(eq(events.status, opts.status));
  if (opts.phase) conditions.push(phaseCondition(opts.phase, now));
  const search = opts.search?.trim();
  if (search) {
    // Folded on both sides like the niche search (`foldForSearch`), since SQLite's LIKE folds only
    // ASCII. A search that folds to blank (only ʻokina) matches nothing, not every event.
    const needle = foldSearchNeedle(search);
    if (needle === null) {
      conditions.push(sql`0`);
    } else {
      const pattern = `%${escapeLikePattern(needle)}%`;
      const fold = sql.raw(SEARCH_FOLD_SQL_FUNCTION);
      conditions.push(
        or(
          sql`${fold}(${events.name}) LIKE ${pattern} ESCAPE '\\'`,
          sql`${fold}(${events.venue}) LIKE ${pattern} ESCAPE '\\'`,
        )!,
      );
    }
  }

  const where = conditions.length ? and(...conditions) : undefined;
  const total = db.select({ value: sql<number>`COUNT(*)` }).from(events).where(where).get()?.value ?? 0;
  const rows = db
    .select()
    .from(events)
    .where(where)
    .orderBy(desc(sql`COALESCE(${events.startsAt}, ${events.createdAt})`), events.id)
    .limit(pageSize)
    .offset(pageOffset(page, pageSize))
    .all();

  const summaries = eventSummaries(rows.map((row) => row.id), opts.includeLocalOnly);
  return {
    data: rows.map((row) => ({ ...row, phase: eventPhase(row, now), ...summaries.get(row.id)! })),
    total: Number(total),
  };
}

// --- Writes -----------------------------------------------------------------------------------

export type UpsertEventInput = {
  id?: string;
  name?: string;
  startsAt?: number | null;
  endsAt?: number | null;
  timezone?: string | null;
  venue?: string | null;
  provider?: EventProvider | null;
  sourceUrl?: string | null;
  status?: EventStatus;
  description?: string | null;
  scope?: EventRow["scope"];
  metadata?: Record<string, unknown>;
};

/** For an error, which any caller can read: a private event goes by its id. */
function describeEvent(event: EventRow): string {
  return event.scope === "local_only" ? `${event.id} (private)` : `${event.id} ("${event.name}")`;
}

/**
 * Create or update an event. With an `id`, that event is updated (it must exist). Without one, an
 * event with the same normalized `sourceUrl` is updated instead of a duplicate being created.
 * Omitted fields keep their value and `null` clears an optional one. A `sourceUrl` that belongs to
 * another event is refused, never moved or overwritten.
 *
 * The sourceUrl lookup and the write run in one IMMEDIATE transaction, so a second writer (another
 * process) waits for this one and then finds the URL taken, instead of racing it to the insert.
 */
export function upsertEvent(input: UpsertEventInput, opts?: UpsertEventOptions): UpsertEventResult {
  return db.transaction(() => upsertEventLocked(input, opts), { behavior: "immediate" });
}

export type UpsertEventOptions = {
  /**
   * For a caller who isn't shown private events: one met by its `sourceUrl` only gets empty fields
   * filled, and a date sent alone is left out.
   */
  keepPrivate?: boolean;
};
/** `kept`: sent fields of a private event that have a value already. */
export type UpsertEventResult = { event: EventRow; created: boolean; kept: string[] };

function upsertEventLocked(input: UpsertEventInput, opts?: UpsertEventOptions): UpsertEventResult {
  const sourceUrl =
    input.sourceUrl === undefined || input.sourceUrl === null || input.sourceUrl.trim() === ""
      ? input.sourceUrl === undefined
        ? undefined
        : null
      : normalizeEventSourceUrl(input.sourceUrl);
  const name = input.name?.trim();
  if (input.name !== undefined && !name) throw new EventValidationError("name must not be empty.");

  const byUrl = sourceUrl ? getEventBySourceUrl(sourceUrl) : undefined;
  let existing: EventRow | undefined;
  if (input.id) {
    existing = getEventById(input.id);
    if (!existing) throw new EventNotFoundError(input.id);
    if (byUrl && byUrl.id !== existing.id) {
      throw new EventValidationError(
        `sourceUrl ${sourceUrl} already belongs to event ${describeEvent(byUrl)}; it can't also be event ${input.id}.`,
      );
    }
  } else {
    existing = byUrl;
  }

  const now = Math.floor(Date.now() / 1000);
  const sent = {
    ...(name !== undefined ? { name } : {}),
    ...(input.startsAt !== undefined ? { startsAt: input.startsAt } : {}),
    ...(input.endsAt !== undefined ? { endsAt: input.endsAt } : {}),
    ...(input.timezone !== undefined ? { timezone: input.timezone?.trim() || null } : {}),
    ...(input.venue !== undefined ? { venue: input.venue?.trim() || null } : {}),
    ...(input.provider !== undefined ? { provider: input.provider } : {}),
    ...(sourceUrl !== undefined ? { sourceUrl } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.description !== undefined ? { description: input.description?.trim() || null } : {}),
    ...(input.scope !== undefined ? { scope: input.scope } : {}),
    ...(input.metadata !== undefined ? { metadata: JSON.stringify(input.metadata) } : {}),
  };
  const { fields, kept }: { fields: Partial<EventRow>; kept: string[] } = existing?.scope === "local_only" && opts?.keepPrivate
    ? withoutLoneDate(existing, input.id ? { fields: sent, kept: [] } : fillPrivateEvent(existing, sent))
    : { fields: sent, kept: [] };

  const startsAt = fields.startsAt === undefined ? existing?.startsAt ?? null : fields.startsAt;
  const endsAt = fields.endsAt === undefined ? existing?.endsAt ?? null : fields.endsAt;
  if (startsAt !== null && endsAt !== null && endsAt < startsAt) {
    // A stored date is named only for a shared event: any caller can read the error.
    const isNamed = existing?.scope !== "local_only" || (fields.startsAt != null && fields.endsAt != null);
    throw new EventValidationError(
      isNamed ? `endsAt (${endsAt}) is before startsAt (${startsAt}).` : "endsAt is before startsAt.",
    );
  }
  if (startsAt === null && endsAt !== null) {
    throw new EventValidationError("endsAt needs a startsAt.");
  }

  try {
    if (existing) {
      db.update(events).set({ ...fields, updatedAt: now }).where(eq(events.id, existing.id)).run();
      return { event: getEventById(existing.id)!, created: false, kept };
    }

    if (!name) throw new EventValidationError("name is required to create an event.");
    const id = nanoid();
    db.insert(events).values({ ...fields, id, name, createdAt: now, updatedAt: now }).run();
    return { event: getEventById(id)!, created: true, kept: [] };
  } catch (error) {
    // The transaction keeps other writers out, so this is a backstop: if the same sourceUrl still
    // reached the UNIQUE index, report it like the lookup would have, not as a raw SQLite error.
    if (sourceUrl && isSourceUrlConflict(error)) {
      const holder = getEventBySourceUrl(sourceUrl);
      throw new EventValidationError(
        holder
          ? `sourceUrl ${sourceUrl} already belongs to event ${describeEvent(holder)}.`
          : `sourceUrl ${sourceUrl} was just taken by another event; retry to update that event.`,
      );
    }
    throw error;
  }
}

/**
 * One date alone would have to be compared with the other, stored one, and the answer would tell it.
 * So it is left out whether it fits or not, and named in `kept`.
 */
function withoutLoneDate(existing: EventRow, { fields, kept }: { fields: Partial<EventRow>; kept: string[] }) {
  const { startsAt, endsAt, ...rest } = fields;
  if (startsAt === undefined && endsAt != null) return { fields: rest, kept: [...kept, "endsAt"] };
  if (startsAt !== undefined && endsAt === undefined && existing.endsAt !== null) {
    return { fields: rest, kept: [...kept, "startsAt"] };
  }
  return { fields, kept };
}

/**
 * The two dates go together: once a start is stored, an end is kept out too, because accepting some
 * ends and not others would tell the start.
 */
function fillPrivateEvent(existing: EventRow, sent: Partial<EventRow>) {
  const { sourceUrl: _matched, endsAt, ...rest } = sent;
  const { fields, kept } = fillPrivateEntry(existing, rest);
  if (endsAt === undefined) return { fields, kept };
  return existing.startsAt === null
    ? { fields: { ...fields, endsAt }, kept }
    : { fields, kept: [...kept, "endsAt"] };
}

function isSourceUrlConflict(error: unknown): boolean {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return (
    code === "SQLITE_CONSTRAINT_UNIQUE" && typeof message === "string" && message.includes("events.source_url")
  );
}

export class EventNotFoundError extends Error {
  constructor(public readonly eventId: string) {
    super(`Event ${eventId} not found.`);
    this.name = "EventNotFoundError";
  }
}

/**
 * Delete an event and every edge touching it (member roles, goal `targets`), in one transaction.
 * The contacts, orgs and goals themselves are untouched. It can't be undone.
 */
export function deleteEvent(id: string): { deleted: boolean; edgesRemoved: number } {
  return db.transaction((tx) => {
    const event = tx.select({ id: events.id }).from(events).where(eq(events.id, id)).get();
    if (!event) return { deleted: false, edgesRemoved: 0 };
    const edges = tx
      .delete(graphEdges)
      .where(
        or(
          and(eq(graphEdges.dstType, "event"), eq(graphEdges.dstId, id)),
          and(eq(graphEdges.srcType, "event"), eq(graphEdges.srcId, id)),
        ),
      )
      .run();
    tx.delete(events).where(eq(events.id, id)).run();
    return { deleted: true, edgesRemoved: edges.changes };
  });
}

// --- Members ----------------------------------------------------------------------------------

export type EventEmploymentFilter = "current" | "past" | "any";

export type EventMember =
  | {
      type: "contact";
      id: string;
      name: string;
      roles: EventContactRole[];
      /** The contact's employment at `orgId`, when the query filtered by org. */
      employmentAtOrg?: { title: string | null; isCurrent: boolean; startedAt: number | null; endedAt: number | null } | null;
    }
  | { type: "org"; id: string; name: string; roles: EventOrgRole[]; domain: string | null };

export type ListEventMembersOptions = {
  eventId: string;
  roles?: EventRole[];
  memberType?: "contact" | "org";
  orgId?: string;
  employment?: EventEmploymentFilter;
  page?: number;
  pageSize?: number;
  includeLocalOnly?: boolean;
};

type OrgEmployment = { title: string | null; isCurrent: boolean; startedAt: number | null; endedAt: number | null };

/**
 * Each contact's standing at `orgId`, by the rule `list_org_contacts` uses: a structured employment
 * there (current or ended), or else a legacy `works_at` edge, which counts as current.
 * `current` = a current employment; `past` = an ended one and no current one; `any` = either.
 */
function employmentsAtOrg(
  contactIds: string[],
  orgId: string,
  includeLocalOnly: boolean | undefined,
): Map<string, OrgEmployment> {
  const result = new Map<string, OrgEmployment>();
  if (contactIds.length === 0) return result;
  // The people of a private company are private with it.
  const org = db.select({ scope: orgs.scope }).from(orgs).where(eq(orgs.id, orgId)).get();
  if (!includeLocalOnly && org?.scope === "local_only") return result;
  const rows = db
    .select()
    .from(contactEmployments)
    .where(
      and(
        eq(contactEmployments.orgId, orgId),
        inArray(contactEmployments.contactId, contactIds),
        includeLocalOnly ? undefined : eq(contactEmployments.scope, "shared"),
      ),
    )
    .all();
  for (const row of rows) {
    const held = result.get(row.contactId);
    // A current employment wins over an ended one; among ended ones, the latest end wins.
    if (!held || (row.isCurrent && !held.isCurrent) || (!row.isCurrent && !held.isCurrent && (row.endedAt ?? 0) > (held.endedAt ?? 0))) {
      result.set(row.contactId, { title: row.title, isCurrent: row.isCurrent, startedAt: row.startedAt, endedAt: row.endedAt });
    }
  }
  const legacy = db
    .select({ contactId: graphEdges.srcId, properties: graphEdges.properties })
    .from(graphEdges)
    .where(
      and(
        eq(graphEdges.edgeType, "works_at"),
        eq(graphEdges.srcType, "contact"),
        inArray(graphEdges.srcId, contactIds),
        eq(graphEdges.dstType, "org"),
        eq(graphEdges.dstId, orgId),
        sharedEdges(includeLocalOnly),
      ),
    )
    .all();
  for (const edge of legacy) {
    if (result.has(edge.contactId)) continue;
    let title: string | null = null;
    try {
      title = (JSON.parse(edge.properties ?? "{}") as { title?: string | null }).title ?? null;
    } catch {
      title = null;
    }
    result.set(edge.contactId, { title, isCurrent: true, startedAt: null, endedAt: null });
  }
  return result;
}

/**
 * The event's members, one row per contact or org with every role it holds, strongest role first,
 * then by name. `orgId` keeps only contacts with the given `employment` at that org.
 */
export function listEventMembers(opts: ListEventMembersOptions): { total: number; members: EventMember[] } {
  const page = opts.page ?? 1;
  const pageSize = opts.pageSize ?? 20;
  if (opts.orgId && opts.memberType === "org") {
    throw new EventValidationError("orgId filters contacts by employment; it can't be combined with memberType \"org\".");
  }
  const memberType = opts.orgId ? "contact" : opts.memberType;
  const roles = opts.roles?.length ? opts.roles : [...EVENT_ROLES];

  const edges = db
    .select({ srcType: graphEdges.srcType, srcId: graphEdges.srcId, role: graphEdges.edgeType })
    .from(graphEdges)
    .where(
      and(
        eq(graphEdges.dstType, "event"),
        eq(graphEdges.dstId, opts.eventId),
        inArray(graphEdges.edgeType, roles),
        memberType ? eq(graphEdges.srcType, memberType) : inArray(graphEdges.srcType, ["contact", "org"]),
        sharedEdges(opts.includeLocalOnly),
        withoutPrivateOrgs(opts.includeLocalOnly),
      ),
    )
    .all();

  const contactRoles = new Map<string, EventContactRole[]>();
  const orgRoles = new Map<string, EventOrgRole[]>();
  for (const edge of edges) {
    if (edge.srcType === "contact" && (EVENT_CONTACT_ROLES as readonly string[]).includes(edge.role)) {
      contactRoles.set(edge.srcId, [...(contactRoles.get(edge.srcId) ?? []), edge.role as EventContactRole]);
    } else if (edge.srcType === "org" && (EVENT_ORG_ROLES as readonly string[]).includes(edge.role)) {
      orgRoles.set(edge.srcId, [...(orgRoles.get(edge.srcId) ?? []), edge.role as EventOrgRole]);
    }
  }

  let contactIds = [...contactRoles.keys()];
  let atOrg: Map<string, OrgEmployment> | undefined;
  if (opts.orgId) {
    atOrg = employmentsAtOrg(contactIds, opts.orgId, opts.includeLocalOnly);
    const employment = opts.employment ?? "any";
    contactIds = contactIds.filter((id) => {
      const held = atOrg!.get(id);
      if (!held) return false;
      return employment === "any" || held.isCurrent === (employment === "current");
    });
  }

  const members: EventMember[] = [];
  if (contactIds.length) {
    const rows = db
      .select({ id: contacts.id, name: contacts.name })
      .from(contacts)
      .where(inArray(contacts.id, contactIds))
      .all();
    for (const row of rows) {
      members.push({
        type: "contact",
        id: row.id,
        name: row.name,
        roles: sortRoles(contactRoles.get(row.id)!),
        ...(atOrg ? { employmentAtOrg: atOrg.get(row.id) ?? null } : {}),
      });
    }
  }
  const orgIds = [...orgRoles.keys()];
  if (orgIds.length) {
    const rows = db.select({ id: orgs.id, name: orgs.name, domain: orgs.domain }).from(orgs).where(inArray(orgs.id, orgIds)).all();
    for (const row of rows) {
      members.push({ type: "org", id: row.id, name: row.name, roles: sortRoles(orgRoles.get(row.id)!), domain: row.domain ?? null });
    }
  }

  members.sort(
    (a, b) =>
      ROLE_STRENGTH[a.roles[0]] - ROLE_STRENGTH[b.roles[0]] ||
      a.name.localeCompare(b.name) ||
      a.id.localeCompare(b.id),
  );
  return { total: members.length, members: members.slice((page - 1) * pageSize, page * pageSize) };
}

function sortRoles<R extends EventRole>(roles: R[]): R[] {
  return [...new Set(roles)].sort((a, b) => ROLE_STRENGTH[a] - ROLE_STRENGTH[b]);
}

/** At most this many events on `get_contact`, newest first, with the full count beside them. */
export const CONTACT_EVENTS_LIMIT = 50;

export type ContactEvent = {
  eventId: string;
  name: string;
  startsAt: number | null;
  endsAt: number | null;
  timezone: string | null;
  phase: EventPhase;
  status: EventStatus;
  roles: EventContactRole[];
};

/** The events a contact holds a role in, newest first (by start, else by creation). */
export function listContactEvents(
  contactId: string,
  opts: { limit?: number; now?: number; includeLocalOnly?: boolean } = {},
): { events: ContactEvent[]; total: number } {
  const limit = opts.limit ?? CONTACT_EVENTS_LIMIT;
  const rows = db
    .select({ event: events, role: graphEdges.edgeType })
    .from(graphEdges)
    .innerJoin(events, eq(events.id, graphEdges.dstId))
    .where(
      and(
        eq(graphEdges.srcType, "contact"),
        eq(graphEdges.srcId, contactId),
        eq(graphEdges.dstType, "event"),
        inArray(graphEdges.edgeType, [...EVENT_CONTACT_ROLES]),
        sharedEdges(opts.includeLocalOnly),
        opts.includeLocalOnly ? undefined : eq(events.scope, "shared"),
      ),
    )
    .orderBy(desc(sql`COALESCE(${events.startsAt}, ${events.createdAt})`), events.id)
    .all();

  const byEvent = new Map<string, ContactEvent>();
  for (const { event, role } of rows) {
    const held = byEvent.get(event.id);
    if (held) {
      held.roles = sortRoles([...held.roles, role as EventContactRole]);
      continue;
    }
    byEvent.set(event.id, {
      eventId: event.id,
      name: event.name,
      startsAt: event.startsAt,
      endsAt: event.endsAt,
      timezone: event.timezone,
      phase: eventPhase(event, opts.now),
      status: event.status,
      roles: [role as EventContactRole],
    });
  }
  const all = [...byEvent.values()];
  return { events: all.slice(0, limit), total: all.length };
}
