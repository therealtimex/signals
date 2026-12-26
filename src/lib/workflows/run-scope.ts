/**
 * What a run is about, in a few words that anyone who sees the thread may read (#556): the kind, a
 * well-known website and a count. No name and no full link: a thread's name and its first message are shown to
 * people who may not be allowed to see the contact.
 */
import {
  isNetworkSnowballTemplateConfig,
  readNetworkSnowballConfig,
} from "@/lib/workflows/network-snowball";

function count(ids: unknown): number {
  return Array.isArray(ids)
    ? new Set(ids.filter((id) => typeof id === "string" && id.trim())).size
    : 0;
}

/** Any other address can hold a person's name, as in "jane-doe-portfolio.com". */
const NAMED_WEBSITES = ["linkedin.com", "x.com", "twitter.com", "facebook.com"];

function describeLink(link: string): string {
  const host = URL.canParse(link) ? new URL(link).hostname : "";
  const website = NAMED_WEBSITES.find((name) => host === name || host.endsWith(`.${name}`));
  return website ? `link on ${website}` : "link";
}

export function describeRunScope(config: Record<string, unknown>): string | null {
  if (isNetworkSnowballTemplateConfig(config)) {
    const { seedType, seedValue } = readNetworkSnowballConfig(config);
    if (seedType === "topic_search") return "topic search";
    if (seedType === "contact_id") return "1 contact";
    if (seedType === "org_id") return "1 company";
    return seedValue ? describeLink(seedValue) : null;
  }
  const contacts =
    count(config.contactIds) ||
    count(config.selectedContactIds) ||
    (typeof config.contactId === "string" && config.contactId.trim() ? 1 : 0);
  if (contacts > 0) return contacts === 1 ? "1 contact" : `${contacts} contacts`;
  const company = [config.orgId, config.organizationId].some(
    (id) => typeof id === "string" && id.trim(),
  );
  return company ? "1 company" : null;
}

const DAY = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });
const TIME = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** "Network Snowball: link on linkedin.com, 26 Dec 14:05", for a conversation of its own. */
export function buildSeparateThreadName(
  threadName: string,
  config: Record<string, unknown>,
  now = new Date(),
): string {
  const scope = describeRunScope(config);
  return `${threadName}: ${scope ? `${scope}, ` : ""}${DAY.format(now)} ${TIME.format(now)}`;
}
