/**
 * How complete a niche is, in counts (#748), and which companies belong to it. Reads only. The members
 * are read a group at a time, and other requests get their turn between two groups.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { auditContactEvidence, contactGroupsOf, membershipsOf } from "@/lib/contacts/evidence-audit";
import { CONTACT_FIT_TIER_ENUM } from "@/lib/contact-fit";
import { db } from "@/lib/db/client";
import { CONTACT_GAPS, contactLacks, contactTagsSql, ORG_GAPS, orgLacks } from "@/lib/db/missing-values";
import { getNicheById } from "@/lib/db/queries/niches";
import { contactEmployments, contactIdentities, contacts, graphEdges, niches, orgs } from "@/lib/db/schema";
import type { NicheLink } from "@/lib/niches/links";

export type NicheScope = { nicheId: string; includeLocalOnly?: boolean };

const TAGS_LISTED = 50;

export const giveWay = () => new Promise<void>((resolve) => setImmediate(resolve));
export const idsIn = (ids: string[]) => sql`(SELECT value FROM json_each(${JSON.stringify(ids)}))`;

/** Undefined for a private niche too, unless the caller asks for private entries. */
export function readShownNiche({ nicheId, includeLocalOnly }: NicheScope) {
  const niche = getNicheById(nicheId);
  return niche && (includeLocalOnly || niche.scope === "shared") ? niche : undefined;
}

/** Merged companies are archived. A last read has this condition too: a company can change between two groups. */
export const shownOrgs = (includeLocalOnly: boolean | undefined) => and(
  includeLocalOnly ? undefined : eq(orgs.scope, "shared"),
  sql`json_extract(${orgs.metadata}, '$.archived') IS NOT 1`,
);

/** The companies of a niche that the caller may see, each once, with how it belongs to the niche. */
export async function readNicheCompanies(scope: NicheScope): Promise<Map<string, NicheLink[]>> {
  const { nicheId, includeLocalOnly } = scope;
  const shown = shownOrgs(includeLocalOnly);
  const links = new Map<string, NicheLink[]>();
  // From the memberships of this one niche, as in `contactGroupsOf`.
  for (const { id } of db.all<{ id: string }>(sql`
    SELECT ${orgs.id} AS id FROM ${graphEdges}
    CROSS JOIN ${niches} ON ${niches.id} = ${graphEdges.dstId} CROSS JOIN ${orgs} ON ${orgs.id} = ${graphEdges.srcId}
    WHERE ${membershipsOf("org", includeLocalOnly)} AND ${graphEdges.dstId} = ${nicheId} AND ${shown}`)) {
    links.set(id, ["member"]);
  }
  for (const ids of contactGroupsOf(scope)) {
    for (const { id } of db.all<{ id: string }>(sql`
      SELECT DISTINCT ${orgs.id} AS id FROM ${contactEmployments} CROSS JOIN ${orgs} ON ${orgs.id} = ${contactEmployments.orgId}
      WHERE ${and(
        inArray(contactEmployments.contactId, ids), eq(contactEmployments.isCurrent, true),
        includeLocalOnly ? undefined : eq(contactEmployments.scope, "shared"), shown,
      )}`)) {
      const known = links.get(id);
      if (!known) links.set(id, ["employer"]);
      else if (!known.includes("employer")) known.push("employer");
    }
    await giveWay();
  }
  return links;
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const add = (counts: Map<string, number>, key: string, more: number) => counts.set(key, (counts.get(key) ?? 0) + more);
const zeros = <K extends string>(keys: readonly K[]) => Object.fromEntries(keys.map((key) => [key, 0])) as Record<K, number>;

export async function reportNiche(scope: NicheScope) {
  const { includeLocalOnly } = scope;
  const niche = readShownNiche(scope);
  const missing = zeros(CONTACT_GAPS);
  const fit = zeros(CONTACT_FIT_TIER_ENUM);
  const accounts = new Map<string, number>();
  const tags = new Map<string, number>();
  const gaps = sql.join(CONTACT_GAPS.map((gap) => sql`total(${contactLacks(gap, !includeLocalOnly)}) AS ${sql.identifier(gap)}`), sql`, `);
  let total = 0;

  for (const ids of contactGroupsOf(scope)) {
    total += ids.length;
    const ofGroup = inArray(contacts.id, ids);
    const lacking = db.get<Record<string, number>>(sql`SELECT ${gaps} FROM ${contacts} WHERE ${ofGroup}`);
    for (const gap of CONTACT_GAPS) missing[gap] += lacking[gap]!;
    for (const { tier, people } of db.all<{ tier: keyof typeof fit; people: number }>(sql`
      SELECT ${contacts.fitTier} AS tier, count(*) AS people FROM ${contacts}
      WHERE ${ofGroup} AND ${contacts.fitTier} IS NOT NULL GROUP BY 1`)) fit[tier] += people;
    for (const { platform, people } of db.all<{ platform: string; people: number }>(sql`
      SELECT ${contactIdentities.platform} AS platform, count(DISTINCT ${contactIdentities.contactId}) AS people
      FROM ${contactIdentities} WHERE ${inArray(contactIdentities.contactId, ids)} GROUP BY 1`)) add(accounts, platform, people);
    for (const { tag, people } of db.all<{ tag: string; people: number }>(sql`
      SELECT json_each.value AS tag, count(DISTINCT ${contacts.id}) AS people
      FROM ${contacts}, json_each(${contactTagsSql}) WHERE ${ofGroup} AND json_each.type = 'text' GROUP BY 1`)) add(tags, tag, people);
    await giveWay();
  }

  const linksOf = await readNicheCompanies(scope);
  const orgGaps = sql.join(ORG_GAPS.map((gap) => sql`${orgLacks(gap)} AS ${sql.identifier(gap)}`), sql`, `);
  const companies = db.all<{ id: string } & Record<(typeof ORG_GAPS)[number], number>>(sql`
    SELECT ${orgs.id} AS id, ${orgGaps} FROM ${orgs} WHERE ${orgs.id} IN ${idsIn([...linksOf.keys()])} AND ${shownOrgs(includeLocalOnly)}`);
  const links = companies.map(({ id }) => linksOf.get(id)!);
  const lackingOrgs = zeros(ORG_GAPS);
  for (const gap of ORG_GAPS) lackingOrgs[gap] = companies.filter((org) => org[gap] === 1).length;
  const { counts: evidence } = await auditContactEvidence({ ...scope, states: [] });

  return {
    niche: niche ? { id: niche.id, name: niche.name, slug: niche.slug, nicheType: niche.nicheType, status: niche.status, ...(includeLocalOnly ? { scope: niche.scope } : {}) } : null,
    contacts: { total, accounts: Object.fromEntries([...accounts].sort(([a], [b]) => byText(a, b))), fit, missing },
    companies: {
      total: companies.length,
      member: links.filter((link) => link.includes("member")).length,
      employer: links.filter((link) => link.includes("employer")).length,
      missing: lackingOrgs,
    },
    tags: [...tags].map(([tag, people]) => ({ tag, contacts: people }))
      .sort((a, b) => b.contacts - a.contacts || byText(a.tag, b.tag)).slice(0, TAGS_LISTED),
    tagCount: tags.size,
    evidence,
  };
}
