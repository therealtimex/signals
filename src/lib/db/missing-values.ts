/**
 * What a contact or a company can lack (#748). `query_niche_report` counts with these conditions, and
 * the `missing` filters of `query_contacts` and `query_orgs` list with them, so a count and its list
 * are the same rows. With `sharedOnly` a private address or job is no value that could be shown.
 */
import { and, eq, sql, type SQL } from "drizzle-orm";
import { contactChannels, contactEmployments, contactIdentities, contacts, orgs } from "@/lib/db/schema";

export const CONTACT_GAPS = ["account", "current_job", "email", "profile", "fit_score", "tags"] as const;
export const ORG_GAPS = ["domain"] as const;
export type ContactGap = (typeof CONTACT_GAPS)[number];
export type OrgGap = (typeof ORG_GAPS)[number];

/** The stored tags as a JSON array: free text can be stored there, and json_each fails on it. */
export const contactTagsSql = sql`CASE WHEN json_valid(${contacts.tags}) AND json_type(${contacts.tags}) = 'array'
          THEN ${contacts.tags} ELSE '[]' END`;

/**
 * Stored tags in any form that json_each reads: a list, a single string or the values of an object, also as JSON5
 * (the 2), such as `['tea']`. Other text counts as no tags.
 */
const readableTags = (tags: typeof orgs.tags | typeof contacts.tags) => sql`CASE WHEN json_valid(${tags}, 2) THEN ${tags} ELSE '[]' END`;
export const orgTagsSql = readableTags(orgs.tags);
/** For `excludeTags`; `tags` of contacts needs a JSON list (`contactTagsSql`). */
export const readableContactTagsSql = readableTags(contacts.tags);

/** The spaces that `trim()` takes off in JavaScript, so that a stored tag loses the same ones as a sent one. */
const OUTER_SPACES = sql.raw(
  `char(9, 10, 11, 12, 13, 32, 160, 5760, ${Array.from({ length: 11 }, (_, index) => 8192 + index).join(", ")}, 8232, 8233, 8239, 8287, 12288, 65279)`,
);

/** One entry of json_each over stored tags as it is compared, counted and offered: a text without its outer spaces. */
export const storedTag = sql`CASE json_each.type WHEN 'text' THEN trim(json_each.value, ${OUTER_SPACES}) ELSE json_each.value END`;
/** Whether that entry is a tag: other values than text aren't, and neither is a text of only spaces. */
export const isTag = sql`(json_each.type = 'text' AND ${storedTag} <> '')`;

/** Whoever asks, outer spaces of the sent tag don't count either. */
export const carriesTag = (storedTags: SQL, tag: string) =>
  sql`EXISTS (SELECT 1 FROM json_each(${storedTags}) WHERE ${storedTag} = ${tag.trim()})`;
export const carriesNoTagOf = (storedTags: SQL, tags: string[]) =>
  sql`NOT EXISTS (SELECT 1 FROM json_each(${storedTags}) WHERE ${isTag}
    AND ${storedTag} IN (SELECT value FROM json_each(${JSON.stringify(tags.map((tag) => tag.trim()))})))`;

/** Text of only spaces, tabs or line ends is no value. */
const isBlank = (value: SQL | typeof orgs.domain) =>
  sql`trim(coalesce(${value}, ''), ' ' || char(9, 10, 11, 12, 13, 160)) = ''`;
const storedText = (path: string) =>
  sql`CASE WHEN json_type(${contacts.metadata}, ${path}) = 'text' THEN json_extract(${contacts.metadata}, ${path}) END`;

export function lacksPlatform(platform: string): SQL {
  return sql`NOT EXISTS (SELECT 1 FROM ${contactIdentities}
    WHERE ${contactIdentities.contactId} = ${contacts.id} AND ${contactIdentities.platform} = ${platform})`;
}

export function contactLacks(gap: ContactGap, sharedOnly: boolean | undefined): SQL {
  switch (gap) {
    case "account":
      return sql`NOT EXISTS (SELECT 1 FROM ${contactIdentities} WHERE ${contactIdentities.contactId} = ${contacts.id})`;
    case "current_job":
      return sql`NOT EXISTS (SELECT 1 FROM ${contactEmployments} CROSS JOIN ${orgs} ON ${orgs.id} = ${contactEmployments.orgId}
        WHERE ${and(
          eq(contactEmployments.contactId, contacts.id), eq(contactEmployments.isCurrent, true),
          sharedOnly ? eq(contactEmployments.scope, "shared") : undefined,
          sharedOnly ? eq(orgs.scope, "shared") : undefined,
        )})`;
    case "email":
      return sql`NOT EXISTS (SELECT 1 FROM ${contactChannels} WHERE ${and(
        eq(contactChannels.contactId, contacts.id), eq(contactChannels.channelType, "email"),
        sharedOnly ? eq(contactChannels.scope, "shared") : undefined,
      )})`;
    // Neither a headline nor a bio, where `resolveContactProfile` looks for them.
    case "profile":
      return sql`(NOT EXISTS (SELECT 1 FROM ${contactIdentities} WHERE ${contactIdentities.contactId} = ${contacts.id}
          AND NOT (${isBlank(sql`${contactIdentities.headline}`)} AND ${isBlank(sql`${contactIdentities.bio}`)}))
        AND ${isBlank(storedText("$.contactProfile.headline"))} AND ${isBlank(storedText("$.contactProfile.bio"))})`;
    case "fit_score":
      return sql`${contacts.fitScore} IS NULL`;
    case "tags":
      return sql`NOT EXISTS (SELECT 1 FROM json_each(${contactTagsSql}) WHERE ${isTag})`;
  }
}

export function orgLacks(gap: OrgGap): SQL {
  switch (gap) {
    case "domain":
      return isBlank(orgs.domain);
  }
}
