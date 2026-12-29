/**
 * Compares a list of people and companies with the members of a niche (#748). Only reads. Who a row is, the lookups of
 * `create_contact` and `create_org` say; here is only their order and what is read once for all rows.
 */
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { z } from "zod";
import type { queryCohortReconciliationSchema } from "@/lib/agent-tools/graph-schemas";
import { bareAccount, findPersonAt, gmailAddressesOf, hasMixedUpName, POSSIBLE_DUPLICATE_LIMIT, sharedGmailId, type SentAccount } from "@/lib/agent-tools/handlers";
import { mergedIntoContactId } from "@/lib/contacts/dedupe/merge";
import { exactPersonNameKey, orgNameKey, personNameKey } from "@/lib/contacts/dedupe/normalize";
import { membershipsOf } from "@/lib/contacts/evidence-audit";
import { orgDedupeKey } from "@/lib/db/backfills/org-names";
import { db } from "@/lib/db/client";
import { defaultContactListVisibilityConditions } from "@/lib/db/contact-list-visibility";
import { resolvePlatformClaim } from "@/lib/db/identity-claims";
import { CONTACT_GAPS, contactLacks, ORG_GAPS, orgLacks } from "@/lib/db/missing-values";
import { isPlatform } from "@/lib/db/platforms";
import { getOrgByDomain } from "@/lib/db/queries/orgs";
import { contactEmployments, contacts, graphEdges, niches, orgs } from "@/lib/db/schema";
import { giveWay, idsIn, readShownNiche, shownOrgs, type NicheScope } from "@/lib/niches/niche-report";
import { OrgValidationError } from "@/lib/orgs/errors";
import { resolveSurvivingOrgId } from "@/lib/orgs/tombstone";
import { contactsByGmailHandle, createMergedNames, type ContactsByHandle, type MergedNames } from "@/lib/platforms/gmail/find-known-contact";

type Input = z.infer<typeof queryCohortReconciliationSchema>;
type Row = Input["rows"][number];
/** One ID: this is the one, unless `isUnclear`. Several: all of them fit. */
type Found = { ids: string[]; foundBy?: Map<string, string[]>; possibleDuplicates?: string[]; problem?: string; isUnusable?: boolean; isUnclear?: boolean };
type Named = { id: string; name: string; firstName: string | null; lastName: string | null; isSelf: number; createdAt: number };

const READ_AT_ONCE = 1_000;
const MS_AT_ONCE = 20;
/** Merges in a row that are followed for a company: more than come about, and an end for a circle. */
const MERGES_IN_A_ROW = 1_000;

const text = (value: string | null | undefined) => value?.trim() || undefined;
const addTo = <T>(map: Map<string, T[]>, key: string, value: T) => {
  const list = map.get(key);
  if (list) list.push(value);
  else if (key) map.set(key, [value]);
};

/** Everybody whom `query_contacts` lists, by both forms of the name that `create_contact` compares. */
async function readPeopleByName() {
  const [asWritten, inAnyOrder] = [new Map<string, Named[]>(), new Map<string, Named[]>()];
  for (let last = ""; ;) {
    const people = db.all<Named>(sql`SELECT ${contacts.id} AS id, ${contacts.name} AS name, ${contacts.firstName} AS firstName, ${contacts.lastName} AS lastName,
      ${contacts.isSelf} AS isSelf, ${contacts.createdAt} AS createdAt FROM ${contacts}
      WHERE ${and(...defaultContactListVisibilityConditions())} AND ${contacts.id} > ${last} ORDER BY ${contacts.id} LIMIT ${READ_AT_ONCE}`);
    for (const one of people) {
      addTo(asWritten, exactPersonNameKey(one.name), one);
      addTo(inAnyOrder, personNameKey(one.name), one);
    }
    if (people.length < READ_AT_ONCE) return { asWritten, inAnyOrder };
    last = people.at(-1)!.id;
    // react-doctor-disable-next-line react-doctor/async-await-in-loop -- each read blocks, and other requests get their turn before the next one
    await giveWay();
  }
}

/** All companies by name, in the order in which `create_org` looks at them. `findCompany` says which of them the caller may see. */
async function readCompaniesByName() {
  const byName = new Map<string, string[]>();
  for (let last = 0; ;) {
    const companies = db.all<{ place: number; id: string; name: string }>(sql`SELECT ${orgs}.rowid AS place, ${orgs.id} AS id, ${orgs.name} AS name FROM ${orgs}
      WHERE ${orgs}.rowid > ${last} ORDER BY ${orgs}.rowid LIMIT ${READ_AT_ONCE}`);
    for (const { id, name } of companies) addTo(byName, orgDedupeKey(name), id);
    if (companies.length < READ_AT_ONCE) return byName;
    last = companies.at(-1)!.place;
    // react-doctor-disable-next-line react-doctor/async-await-in-loop -- each read blocks, and other requests get their turn before the next one
    await giveWay();
  }
}

type Known = { people: Awaited<ReturnType<typeof readPeopleByName>>; companies: Map<string, string[]>; companiesLeft: Map<string, string[]>; merged: MergedNames; byHandle: ContactsByHandle; includeLocalOnly?: boolean };

/** People of this name with a current job at this company, as far as the caller may see the job. */
function findAtCompany(name: string, company: string, { people, includeLocalOnly }: Known): Named[] {
  const companyKey = orgNameKey(company);
  const named = people.inAnyOrder.get(personNameKey(name)) ?? [];
  if (!companyKey || named.length === 0) return [];
  const jobs = db.select({ contactId: contactEmployments.contactId, orgName: orgs.name }).from(contactEmployments)
    .innerJoin(orgs, eq(orgs.id, contactEmployments.orgId)).where(and(
      inArray(contactEmployments.contactId, named.map(({ id }) => id)), eq(contactEmployments.isCurrent, true),
      includeLocalOnly ? undefined : and(eq(contactEmployments.scope, "shared"), eq(orgs.scope, "shared")),
    )).all();
  const there = new Set(jobs.flatMap(({ contactId, orgName }) => (orgNameKey(orgName) === companyKey ? [contactId] : [])));
  return named.filter(({ id }) => there.has(id));
}

const inListOrder = (a: Named, b: Named) => b.isSelf - a.isSelf || b.createdAt - a.createdAt || (a.id < b.id ? -1 : 1);

const accountOf = (row: Row): SentAccount => {
  const platform = text(row.platform);
  return { platform: platform && isPlatform(platform) ? platform : undefined, platformUserId: text(row.platformUserId), platformHandle: text(row.platformHandle) };
};

/** The addresses at which a person is looked up by name. */
function addressesOf(row: Row): Set<string> {
  const [addresses, email] = [gmailAddressesOf(accountOf(row)), text(row.email)];
  return email?.includes("@") ? addresses.add(email) : addresses;
}

function findPerson(row: Row, known: Known): Found {
  const [name, company, sentPlatform, account] = [text(row.name), text(row.company), text(row.platform), accountOf(row)];
  const { platform } = account;
  const problem = sentPlatform && !platform ? `Unknown platform: ${sentPlatform}` : undefined;
  const accountId = platform ? bareAccount(account.platformUserId ?? account.platformHandle) : "";
  const contactId = text(row.contactId);
  if (!contactId && !name && (!accountId || sharedGmailId(account))) {
    return { ids: [], isUnusable: true, problem: problem ?? "A person needs a contactId, a platform with platformUserId or platformHandle, or a name. An address alone finds nobody." };
  }

  const [inUse, archived] = [new Map<string, string[]>(), new Map<string, string[]>()];
  const stored = contactId && db.select({ metadata: contacts.metadata }).from(contacts).where(eq(contacts.id, contactId)).get();
  if (stored) addTo(isArchived(stored.metadata) ? archived : inUse, contactId, "id");
  // An address, or a "gmail" handle, is no account of one person: the name has to fit there.
  const claim = accountId && !sharedGmailId(account) ? resolvePlatformClaim(platform!, accountId) : undefined;
  if (claim?.claimed && claim.claimant.kind === "contact") addTo(claim.claimant.archived ? archived : inUse, claim.claimant.contactId, "account");
  const there = name ? findPersonAt({ name }, addressesOf(row), !known.includeLocalOnly, known) : undefined;
  if (there?.found === "contact") addTo(inUse, there.contactIds[0]!, "address");
  const one = (found: Map<string, string[]>): Found => ({ ids: [...found.keys()], foundBy: found, problem });
  if (inUse.size > 0) return one(inUse);

  const sameName = name && company ? findAtCompany(name, company, known) : [];
  const atCompany = sameName.filter((person) => !hasMixedUpName({ name }, person)).sort(inListOrder).map(({ id }) => id);
  if (atCompany.length > 0) return { ids: atCompany, foundBy: new Map(atCompany.map((id) => [id, ["company"]])), problem };
  if (there?.found === "several") return { ids: there.contactIds, problem, isUnclear: true };
  if (archived.size > 0) return one(archived);
  const alike = [...sameName.sort(inListOrder), ...[...(known.people.asWritten.get(exactPersonNameKey(name)) ?? [])].sort(inListOrder)];
  return { ids: [], possibleDuplicates: [...new Set(alike.map(({ id }) => id))].slice(0, POSSIBLE_DUPLICATE_LIMIT), problem };
}

const isArchived = (metadata: string | null) => {
  try {
    return [1, true].includes((JSON.parse(metadata ?? "{}") as { archived?: number | boolean } | null)?.archived ?? 0);
  } catch {
    return false;
  }
};

function findCompany(row: Row, { companies, companiesLeft, includeLocalOnly }: Known): Found {
  const [orgId, domain, name] = [text(row.orgId), text(row.domain), text(row.name)];
  if (!orgId && !domain && !name) return { ids: [], isUnusable: true, problem: "A company needs an orgId, a domain or a name." };
  const read = (id: string, condition: SQL | undefined) => db.select({ id: orgs.id }).from(orgs).where(and(eq(orgs.id, id), condition)).get()?.id;
  /** The company, or what is left of it after a merge, if the caller may see both. */
  const shown = (id: string | undefined) =>
    id && read(id, includeLocalOnly ? undefined : eq(orgs.scope, "shared")) && read(resolveSurvivingOrgId(id, MERGES_IN_A_ROW), shownOrgs(includeLocalOnly));
  const found = new Map<string, string[]>();
  let problem: string | undefined;
  const add = (id: string | undefined, how: string) => id && addTo(found, id, how);
  add(shown(orgId) || undefined, "id");
  try {
    add(shown(domain && getOrgByDomain(domain)?.id) || undefined, "domain");
  } catch (error) {
    if (!(error instanceof OrgValidationError)) throw error;
    problem = `domain: ${error.message}`;
  }
  if (name) {
    const key = orgDedupeKey(name);
    const named = companiesLeft.get(key) ?? [...new Set((companies.get(key) ?? []).flatMap((id) => shown(id) || []))];
    companiesLeft.set(key, named);
    for (const id of named) add(id, "name");
  }
  return { ids: [...found.keys()], foundBy: found, problem, isUnusable: Boolean(problem) && !orgId && !name };
}

/** What the answer says about the people and companies that were found, read at the end and by the conditions of the report. */
function readFound(kind: "contact" | "org", ids: string[], { nicheId, includeLocalOnly }: NicheScope) {
  const table = kind === "contact" ? contacts : orgs;
  const gaps = kind === "contact" ? CONTACT_GAPS.map((gap) => [gap, contactLacks(gap, !includeLocalOnly)] as const) : ORG_GAPS.map((gap) => [gap, orgLacks(gap)] as const);
  const listed = kind === "contact" ? and(...defaultContactListVisibilityConditions()) : sql`1`;
  const rows = db.all<{ id: string; name: string; metadata: string | null; member: number } & Record<string, unknown>>(sql`
    SELECT ${table.id} AS id, ${table.name} AS name, ${table.metadata} AS metadata, ${sql.join(gaps.map(([gap, lacks]) => sql`${lacks} AS ${sql.identifier(`no_${gap}`)}`), sql`, `)},
      (${listed}) AND EXISTS (SELECT 1 FROM ${graphEdges} CROSS JOIN ${niches} ON ${niches.id} = ${graphEdges.dstId}
        WHERE ${membershipsOf(kind, includeLocalOnly)} AND ${graphEdges.srcId} = ${table.id} AND ${graphEdges.dstId} = ${nicheId}) AS member
    FROM ${table} WHERE ${table.id} IN ${idsIn(ids)} AND ${kind === "org" ? shownOrgs(includeLocalOnly) : sql`1`}`);
  return new Map(rows.map(({ id, name, metadata, member, ...lacks }) => {
    const into = kind === "contact" ? mergedIntoContactId(metadata) : null;
    return [id, {
      member: member === 1, name, ...(kind === "contact" && isArchived(metadata) ? { archived: true } : {}), ...(into ? { mergedIntoContactId: into } : {}),
      missing: gaps.flatMap(([gap]) => (lacks[`no_${gap}`] === 1 ? [gap as string] : [])),
    }];
  }));
}

export async function reconcileRoster({ rows, ...scope }: Input) {
  const known: Known = {
    people: await readPeopleByName(), companies: await readCompaniesByName(), companiesLeft: new Map(), merged: createMergedNames(), includeLocalOnly: scope.includeLocalOnly,
    byHandle: contactsByGmailHandle(rows.flatMap((row) => (row.kind === "contact" && text(row.name) ? [...addressesOf(row)] : []))),
  };
  const found: Found[] = [];
  let since = performance.now();
  for (const row of rows) {
    if (performance.now() - since > MS_AT_ONCE) {
      // react-doctor-disable-next-line react-doctor/async-await-in-loop -- the comparison blocks, and other requests get their turn in between
      await giveWay();
      since = performance.now();
    }
    found.push(row.kind === "contact" ? findPerson(row, known) : row.kind === "org" ? findCompany(row, known) : { ids: [], isUnusable: true, problem: "kind must be contact or org." });
  }
  const idsOf = (kind: string) => [...new Set(found.flatMap(({ ids }, index) => (rows[index]!.kind === kind ? ids : [])))];
  await giveWay();
  const stored = { contact: readFound("contact", idsOf("contact"), scope), org: readFound("org", idsOf("org"), scope) };
  const niche = readShownNiche(scope);

  const counts = { member: 0, not_member: 0, several: 0, not_found: 0, invalid: 0 };
  const answers = found.map(({ ids: all, foundBy, possibleDuplicates = [], problem, isUnusable, isUnclear }, index) => {
    const { kind, key } = rows[index]!;
    const of = kind === "org" ? stored.org : stored.contact;
    const shown = all.filter((id) => of.has(id));
    const waysTo = (id: string) => foundBy?.get(id) ?? [];
    // A name can belong to several companies: the ID or the domain says which one is meant, if the caller can still see it.
    // The name is looked up last, so it stands behind them.
    const isDecided = shown.some((id) => waysTo(id).length > 1 && waysTo(id).at(-1) === "name");
    const ids = isDecided ? shown.filter((id) => waysTo(id)[0] !== "name") : shown;
    const { member, ...values } = of.get(ids[0] ?? "") ?? {};
    // Somebody else who fits can be no listed contact. Then one ID is left, and it is still unclear who is meant.
    const isSeveral = ids.length > 1 || (isUnclear && ids.length === 1);
    const outcome = isUnusable ? "invalid" : isSeveral ? "several" : ids.length === 0 ? "not_found" : member ? "member" : "not_member";
    counts[outcome] += 1;
    const id = kind === "org" ? "orgId" : "contactId";
    return {
      row: index, ...(typeof key === "string" ? { key } : {}), outcome, ...(problem ? { problem } : {}),
      ...(isSeveral ? { [`${id}s`]: ids } : ids.length === 1 ? { [id]: ids[0], foundBy: foundBy?.get(ids[0]!), ...values } : {}),
      ...(possibleDuplicates.length > 0 ? { possibleDuplicates } : {}),
    };
  });
  return {
    niche: niche ? { id: niche.id, name: niche.name, slug: niche.slug, status: niche.status, ...(scope.includeLocalOnly ? { scope: niche.scope } : {}) } : null,
    counts, rows: answers,
  };
}
