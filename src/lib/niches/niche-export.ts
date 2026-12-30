/**
 * The members of a niche in a form that two exports can be compared in (#748): people by ID, then
 * companies by ID. The same data gives the same bytes: IDs, tags and keys are ordered by code unit,
 * values are as stored, and times of saving or syncing and numbers of followers are left out. Only
 * `provenance.observedAt` can be the time of a call: when evidence is recorded without a time.
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { readEdgeProperties, readPrivateEdgeProperties } from "@/lib/agent-tools/private-data";
import { byContact, contactGroupsOf, membershipsOf } from "@/lib/contacts/evidence-audit";
import { db } from "@/lib/db/client";
import { CONTACT_GAPS, contactLacks, contactTagsSql, ORG_GAPS, orgLacks } from "@/lib/db/missing-values";
import { pickCurrentEmployment, readEmploymentsAsStored } from "@/lib/db/queries/current-employment";
import { contactIdentities, contacts, graphEdges, niches, orgs } from "@/lib/db/schema";
import { serializeIdentityProvenance } from "@/lib/identity-provenance";
import { giveWay, idsIn, readNicheCompanies, readShownNiche, shownOrgs, type NicheScope } from "@/lib/niches/niche-report";

const DEFAULT_LIMIT = 200;

/** Keys in one order at every depth. A list keeps its order, which can mean something. */
function inOrder(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(inOrder);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, held]) => [key, inOrder(held)]));
}

function readTags(json: string): string[] {
  const tags = JSON.parse(json) as unknown[];
  return tags.filter((tag): tag is string => typeof tag === "string").sort();
}

function readMembers(kind: "contact" | "org", ids: string[], { nicheId, includeLocalOnly }: NicheScope) {
  const edges = db.select({ edge: graphEdges }).from(graphEdges).innerJoin(niches, eq(niches.id, graphEdges.dstId)).where(and(
    membershipsOf(kind, includeLocalOnly), eq(graphEdges.dstId, nicheId), inArray(graphEdges.srcId, ids),
  )).all();
  return new Map(edges.map(({ edge }) => [edge.srcId, {
    edgeId: edge.id, weight: edge.weight, source: edge.source, properties: inOrder(readEdgeProperties(edge.properties)),
    ...(includeLocalOnly ? {
      scope: edge.scope,
      ...(edge.propertiesPrivate ? { propertiesPrivate: inOrder(readPrivateEdgeProperties(edge.propertiesPrivate)) } : {}),
    } : {}),
  }]));
}

function exportContacts(ids: string[], scope: NicheScope) {
  const { includeLocalOnly } = scope;
  const members = readMembers("contact", ids, scope);
  const gaps = sql.join(CONTACT_GAPS.map((gap) => sql`${contactLacks(gap, !includeLocalOnly)} AS ${sql.identifier(`no_${gap}`)}`), sql`, `);
  const rows = db.all<{ id: string; name: string; tagList: string; fitScore: number | null; fitTier: string | null } & Record<string, unknown>>(sql`
    SELECT ${contacts.id} AS id, ${contacts.name} AS name, ${contactTagsSql} AS tagList, ${contacts.fitScore} AS fitScore,
      ${contacts.fitTier} AS fitTier, ${gaps} FROM ${contacts} WHERE ${inArray(contacts.id, ids)} ORDER BY ${contacts.id}`);
  const accounts = db.select().from(contactIdentities).where(inArray(contactIdentities.contactId, ids))
    .orderBy(asc(contactIdentities.platform), asc(contactIdentities.platformUserId)).all();
  const jobs = readEmploymentsAsStored(ids).filter((job) => job.isCurrent && (includeLocalOnly || job.scope === "shared"));
  const companies = new Map(db.select({ id: orgs.id, name: orgs.name, scope: orgs.scope }).from(orgs)
    .where(and(inArray(orgs.id, [...new Set(jobs.map(({ orgId }) => orgId))]), includeLocalOnly ? undefined : eq(orgs.scope, "shared")))
    .all().map((org) => [org.id, org]));
  const accountsOf = byContact(accounts);
  const jobsOf = byContact(jobs.filter(({ orgId }) => companies.has(orgId)));

  return rows.map((row) => {
    const job = pickCurrentEmployment(jobsOf.get(row.id) ?? []);
    const employer = job && companies.get(job.orgId)!;
    return {
      kind: "contact" as const, id: row.id, name: row.name, tags: readTags(row.tagList),
      fitScore: row.fitScore, fitTier: row.fitTier, missing: CONTACT_GAPS.filter((gap) => row[`no_${gap}`] === 1),
      accounts: (accountsOf.get(row.id) ?? []).map((account) => ({
        id: account.id, platform: account.platform, platformUserId: account.platformUserId, handle: account.platformHandle,
        profileUrl: account.platformUrl, provenance: serializeIdentityProvenance(account),
      })),
      currentJob: job && employer ? {
        id: job.id, orgId: job.orgId, orgName: employer.name, title: job.title, startedAt: job.startedAt,
        ...(includeLocalOnly ? { scope: job.scope, orgScope: employer.scope } : {}),
      } : null,
      membership: members.get(row.id) ?? null,
    };
  });
}

/** The companies after `after`. One that was made private since its ID was read is left out, but not those after it. */
async function exportCompanies(after: string, limit: number, scope: NicheScope) {
  const links = await readNicheCompanies(scope);
  const left = [...links.keys()].filter((id) => id > after).sort();
  const ids = left.slice(0, limit);
  const members = readMembers("org", ids, scope);
  const gaps = sql.join(ORG_GAPS.map((gap) => sql`${orgLacks(gap)} AS ${sql.identifier(`no_${gap}`)}`), sql`, `);
  const rows = db.all<{ id: string; name: string; domain: string | null; scope: string } & Record<string, unknown>>(sql`
    SELECT ${orgs.id} AS id, ${orgs.name} AS name, ${orgs.domain} AS domain, ${orgs.scope} AS scope, ${gaps}
    FROM ${orgs} WHERE ${orgs.id} IN ${idsIn(ids)} AND ${shownOrgs(scope.includeLocalOnly)} ORDER BY ${orgs.id}`);
  const companies = rows.map((org) => ({
    kind: "org" as const, id: org.id, name: org.name, domain: org.domain, missing: ORG_GAPS.filter((gap) => org[`no_${gap}`] === 1),
    inNiche: links.get(org.id)!, ...(scope.includeLocalOnly ? { scope: org.scope } : {}), membership: members.get(org.id) ?? null,
  }));
  return { companies, nextCursor: ids.length < left.length ? `org:${ids.at(-1)!}` : undefined };
}

export async function exportNicheMembers({ limit = DEFAULT_LIMIT, cursor, ...scope }: NicheScope & { limit?: number; cursor?: string }) {
  const [kind, after] = cursor ? [cursor.slice(0, cursor.indexOf(":")), cursor.slice(cursor.indexOf(":") + 1)] : ["contact", undefined];
  const niche = readShownNiche(scope);
  const people: ReturnType<typeof exportContacts> = [];
  const answer = { niche: niche ? { id: niche.id, name: niche.name, slug: niche.slug, status: niche.status, ...(scope.includeLocalOnly ? { scope: niche.scope } : {}) } : null };

  if (kind === "contact") {
    for (const ids of contactGroupsOf({ ...scope, cursor: after })) {
      people.push(...exportContacts(ids.slice(0, limit - people.length), scope));
      if (people.length >= limit) return { ...answer, members: people, nextCursor: `contact:${people.at(-1)!.id}` };
    }
    await giveWay();
  }
  const { companies, nextCursor } = await exportCompanies(kind === "org" ? after! : "", limit - people.length, scope);
  return { ...answer, members: [...people, ...companies], ...(nextCursor ? { nextCursor } : {}) };
}
