import { normalizeOrgName } from "@/lib/db/backfills/org-names";
import { normalizeOrgWebsiteUrl } from "@/lib/org-website";
import { normalizeOrgDomain } from "@/lib/orgs/domain";
import type { OrgDTO } from "@/lib/serializers/org";

/** The fields of the form for editing a company, with the name that the form gives them. */
export const ORG_FORM_FIELDS = {
  name: "Name",
  orgType: "Type",
  domain: "Domain",
  website: "Website",
  location: "Headquarters",
  industry: "Industry",
  companySize: "Company size",
  accountStage: "Account stage",
  ownerContactId: "Owner",
  tags: "Tags",
  avatarUrl: "Logo URL",
  description: "Description",
} as const;

export type OrgFormField = keyof typeof ORG_FORM_FIELDS;
/** What stands in each field. */
export type OrgFormTexts = Record<OrgFormField, string>;

const FIELDS = Object.keys(ORG_FORM_FIELDS) as OrgFormField[];
/** A choice needs a value for "not set". */
const NOT_SET = "none";
const CHOICES: OrgFormField[] = ["companySize", "accountStage", "ownerContactId"];

const toText = (value: OrgFormValue, field: OrgFormField) =>
  Array.isArray(value) ? value.join(", ") : (value ?? (CHOICES.includes(field) ? NOT_SET : ""));
export const toOrgFormText = (org: OrgDTO, field: OrgFormField) => toText(org[field], field);

export const toOrgFormTexts = (org: OrgDTO) =>
  Object.fromEntries(FIELDS.map((field) => [field, toOrgFormText(org, field)])) as OrgFormTexts;

const splitTags = (text: string) => text.split(",").map((tag) => tag.trim()).filter(Boolean);

/** The tags in the field. One that was stored with a comma in it is there once, whole, while its parts stand there one after the other. */
function readTags(text: string, stored: string[]): string[] {
  const typed = splitTags(text);
  const whole = stored.flatMap((tag) => (tag.includes(",") && splitTags(tag).length > 0 ? [{ tag, parts: splitTags(tag) }] : []));
  const tags: string[] = [];
  while (typed.length > 0) {
    const at = whole.findIndex(({ parts }) => parts.length <= typed.length && parts.every((part, place) => part === typed[place]));
    const found = at < 0 ? undefined : whole.splice(at, 1)[0];
    tags.push(found?.tag ?? typed[0]!);
    typed.splice(0, found?.parts.length ?? 1);
  }
  return tags;
}

/** As the server would store it, when that can be said here. */
function readField(text: string, field: OrgFormField, knownTags: string[]): OrgFormValue {
  if (field === "tags") return [...new Set(readTags(text, knownTags))];
  if (field === "name") return normalizeOrgName(text);
  if (field === "domain") {
    const result = normalizeOrgDomain(text);
    return result.ok ? result.domain : text.trim() || null;
  }
  if (field === "website") {
    try {
      return normalizeOrgWebsiteUrl(text);
    } catch {
      return text.trim();
    }
  }
  if (CHOICES.includes(field)) return text === NOT_SET ? null : text;
  return text.trim() || null;
}

export type OrgFormValue = string | string[] | null;
export type OrgFormValues = Partial<Record<OrgFormField, OrgFormValue>>;
/** For a field, each value that can be the stored one, as far as the form knows. */
export type OrgFormVersions = Partial<Record<OrgFormField, OrgFormValue[]>>;
export type OrgFormChanges = {
  patch: OrgFormValues;
  /** For the same fields. */
  openedWith: OrgFormVersions;
};

export type OrgFormState = {
  texts: OrgFormTexts;
  versions: OrgFormVersions;
  /** The fields of a save without an answer. Nobody knows whether they are stored. */
  unclear: ReadonlySet<OrgFormField>;
};

const leaveOutSame = (values: OrgFormValue[]) => [...new Map(values.map((value) => [JSON.stringify(value), value])).values()];

/** After a save without an answer, what it sent can be the stored value, too. */
export function noteUnanswered(form: OrgFormState, { patch }: OrgFormChanges): OrgFormState {
  const sent = Object.entries(patch) as [OrgFormField, OrgFormValue][];
  return {
    ...form,
    versions: { ...form.versions, ...Object.fromEntries(sent.map(([field, value]) => [field, leaveOutSame([...form.versions[field]!, value])])) },
    // A save sends the unclear fields of the one before it again.
    unclear: new Set(sent.map(([field]) => field)),
  };
}

/**
 * The form as it opens: with what the person typed for a save that got no answer. Those fields go with what that save knew, because
 * the page can show a newer value by now that the person didn't see in the form.
 */
export function openOrgForm(org: OrgDTO, unanswered: OrgFormChanges | null): OrgFormState {
  const form = { texts: toOrgFormTexts(org), versions: Object.fromEntries(FIELDS.map((field) => [field, [org[field]]])), unclear: new Set<OrgFormField>() };
  if (!unanswered) return form;
  const typed = (Object.entries(unanswered.patch) as [OrgFormField, OrgFormValue][]).map(([field, value]) => [field, toText(value, field)]);
  return noteUnanswered({ ...form, texts: { ...form.texts, ...Object.fromEntries(typed) }, versions: { ...form.versions, ...unanswered.openedWith } }, unanswered);
}

/** After a refusal: whatever a save without an answer did, this is stored now. */
export function takeStored(form: OrgFormState, stored: OrgFormValues): OrgFormState {
  return {
    ...form,
    versions: { ...form.versions, ...Object.fromEntries(Object.entries(stored).map(([field, value]) => [field, [value]])) },
    unclear: new Set([...form.unclear].filter((field) => !(field in stored))),
  };
}

/** A text field turns every line end into the same one. */
const toComparable = (value: OrgFormValue) => JSON.stringify(typeof value === "string" ? value.replace(/\r\n?/g, "\n") : value);

/** The fields that the person changed, and those of saves that got no answer. Null when there are none. */
export function readOrgFormChanges({ texts, versions, unclear }: OrgFormState, known: OrgDTO): OrgFormChanges | null {
  const knownTags = [...new Set([known.tags, ...(versions.tags as string[][])].flat())];
  const changed = FIELDS.flatMap((field) => {
    const value = readField(texts[field], field, knownTags);
    const isChanged = unclear.has(field) || (texts[field] !== toOrgFormText(known, field) && toComparable(value) !== toComparable(known[field]));
    return isChanged ? [{ field, value, versions: versions[field]! }] : [];
  });
  if (changed.length === 0) return null;
  return {
    patch: Object.fromEntries(changed.map(({ field, value }) => [field, value])),
    openedWith: Object.fromEntries(changed.map((one) => [one.field, one.versions])),
  };
}
