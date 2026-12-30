/**
 * How complete a niche is, in counts (#748), and which companies belong to it. Reads only. The members
 * are read a group at a time, and other requests get their turn between two groups.
 */
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { auditContactEvidence, contactGroupsOf, membershipsOf } from "@/lib/contacts/evidence-audit";
import { CONTACT_FIT_TIER_ENUM } from "@/lib/contact-fit";
import { db } from "@/lib/db/client";
import { defaultContactListVisibilityWhere } from "@/lib/db/contact-list-visibility";
import { CONTACT_GAPS, contactLacks, contactTagsSql, isTag, ORG_GAPS, orgLacks, storedTag } from "@/lib/db/missing-values";
import { isListedOrg } from "@/lib/db/org-list-visibility";
import { getNicheById } from "@/lib/db/queries/niches";
import { contactEmployments, contactIdentities, contacts, graphEdges, niches, orgs } from "@/lib/db/schema";
import type { NicheLink } from "@/lib/niches/links";

export type NicheScope = { nicheId: string; includeLocalOnly?: boolean };

const TAGS_LISTED = 50;
const SOURCES_LISTED = 50;

export const giveWay = () => new Promise<void>((resolve) => setImmediate(resolve));
export const idsIn = (ids: string[]) => sql`(SELECT value FROM json_each(${JSON.stringify(ids)}))`;

/** How many people and companies are members, each as `reportNiche` counts them: `contacts.total` and `companies.member`. */
export function countNicheMembers({ nicheId, includeLocalOnly }: NicheScope): number {
  const count = (kind: "contact" | "org", member: typeof contacts | typeof orgs, shown: SQL | undefined) => db.get<{ members: number }>(sql`
    SELECT count(*) AS members FROM ${graphEdges}
    CROSS JOIN ${niches} ON ${niches.id} = ${graphEdges.dstId} CROSS JOIN ${member} ON ${member.id} = ${graphEdges.srcId}
    WHERE ${membershipsOf(kind, includeLocalOnly)} AND ${graphEdges.dstId} = ${nicheId} AND ${shown}`).members;
  return count("contact", contacts, defaultContactListVisibilityWhere()) + count("org", orgs, shownOrgs(includeLocalOnly));
}

/** Undefined for a private niche too, unless the caller asks for private entries. */
export function readShownNiche({ nicheId, includeLocalOnly }: NicheScope) {
  const niche = getNicheById(nicheId);
  return niche && (includeLocalOnly || niche.scope === "shared") ? niche : undefined;
}

/** Merged companies are archived. A last read has this condition too: a company can change between two groups. */
export const shownOrgs = (includeLocalOnly: boolean | undefined, includeArchived = false) => and(
  includeLocalOnly ? undefined : eq(orgs.scope, "shared"),
  isListedOrg(includeArchived),
);

/** The companies of a niche that the caller may see, each once, with how it belongs to the niche. */
export async function readNicheCompanies(scope: NicheScope, includeArchived = false): Promise<Map<string, NicheLink[]>> {
  const { nicheId, includeLocalOnly } = scope;
  const shown = shownOrgs(includeLocalOnly, includeArchived);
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

/** How many of these people or companies have a membership with each stored source. Null and blank text name none. */
const readSources = (kind: "contact" | "org", ids: string[], { nicheId, includeLocalOnly }: NicheScope) =>
  db.all<{ source: string | null; members: number }>(sql`
    SELECT ${graphEdges.source} AS source, count(*) AS members FROM ${graphEdges} CROSS JOIN ${niches} ON ${niches.id} = ${graphEdges.dstId}
    WHERE ${membershipsOf(kind, includeLocalOnly)} AND ${graphEdges.dstId} = ${nicheId} AND ${graphEdges.srcId} IN ${idsIn(ids)} GROUP BY 1`);

/** Where the memberships come from, as far as it is stored: `source` is a stored text, which not every later write replaces. */
function createSourceCounts(scope: NicheScope) {
  const none = { contacts: 0, companies: 0 };
  const named = new Map<string, typeof none>();
  return {
    add(kind: "contact" | "org", ids: string[]) {
      for (const { source, members } of readSources(kind, ids, scope)) {
        const count = source?.trim() ? (named.get(source) ?? { contacts: 0, companies: 0 }) : none;
        count[kind === "contact" ? "contacts" : "companies"] += members;
        if (count !== none) named.set(source!, count);
      }
    },
    read() {
      const all = [...named].map(([source, count]) => ({ source, ...count }));
      const sum = (key: keyof typeof none) => all.reduce((total, count) => total + count[key], none[key]);
      return {
        contacts: sum("contacts"), companies: sum("companies"), sourceCount: all.length, withoutSource: none,
        sources: all.sort((a, b) => b.contacts + b.companies - a.contacts - a.companies || byText(a.source, b.source)).slice(0, SOURCES_LISTED),
      };
    },
  };
}

/** With `privateValuesCount`, a private address or job isn't missing, as on the Contacts page. It changes no other count, and no agent gets it. */
export async function reportNiche({ privateValuesCount, ...scope }: NicheScope & { privateValuesCount?: boolean }) {
  const { includeLocalOnly } = scope;
  const niche = readShownNiche(scope);
  const missing = zeros(CONTACT_GAPS);
  const fit = zeros(CONTACT_FIT_TIER_ENUM);
  const accounts = new Map<string, number>();
  const tags = new Map<string, number>();
  const sources = createSourceCounts(scope);
  const gaps = sql.join(CONTACT_GAPS.map((gap) => sql`total(${contactLacks(gap, !(includeLocalOnly || privateValuesCount))}) AS ${sql.identifier(gap)}`), sql`, `);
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
      SELECT ${storedTag} AS tag, count(DISTINCT ${contacts.id}) AS people
      FROM ${contacts}, json_each(${contactTagsSql}) WHERE ${ofGroup} AND ${isTag} GROUP BY 1`)) add(tags, tag, people);
    sources.add("contact", ids);
    await giveWay();
  }

  const linksOf = await readNicheCompanies(scope);
  const orgGaps = sql.join(ORG_GAPS.map((gap) => sql`${orgLacks(gap)} AS ${sql.identifier(gap)}`), sql`, `);
  const companies = db.all<{ id: string } & Record<(typeof ORG_GAPS)[number], number>>(sql`
    SELECT ${orgs.id} AS id, ${orgGaps} FROM ${orgs} WHERE ${orgs.id} IN ${idsIn([...linksOf.keys()])} AND ${shownOrgs(includeLocalOnly)}`);
  const links = companies.map(({ id }) => linksOf.get(id)!);
  sources.add("org", companies.map(({ id }) => id));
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
    memberships: sources.read(),
    evidence,
  };
}
