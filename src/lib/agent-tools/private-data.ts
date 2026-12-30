import { z, ZodError, type ZodIssue } from "zod";

/**
 * `includeLocalOnly` of a tool that got the field with #8. A value that is no boolean counts as left
 * out, so that a call that worked before still works.
 */
export function privateFlag(description: string) {
  return z.boolean().optional().catch(undefined).describe(description);
}

/** In every `query_contacts` answer to a `nicheId` without `includeLocalOnly`, whatever is left out. */
export const PRIVATE_NICHE_MEMBERS_NOTE =
  "People of a private niche, and private memberships of any niche, are left out of contacts and total. Pass includeLocalOnly: true to include them.";

/** In every answer without `includeLocalOnly` that has `missing`: the caller must not take it for "has none". */
export const PRIVATE_MISSING_NOTE =
  "missing: email and current_job mean that no email address and no current job is stored that this answer may show, not that the person has none. An address that is only the ID or handle of a Gmail account, or only predicted, doesn't count. Private addresses and jobs are left out. Pass includeLocalOnly: true to count them.";

/** In every answer about the companies of a niche without `includeLocalOnly`, whatever is left out. */
export const PRIVATE_NICHE_COMPANIES_NOTE =
  "Private companies, jobs and memberships, and the companies of a private niche, are left out. Pass includeLocalOnly: true to include them.";

/** In every answer that counts or exports a niche without `includeLocalOnly`, whatever is left out. */
export const PRIVATE_NICHE_NOTE = `Private niches, memberships, companies and jobs are left out. ${PRIVATE_MISSING_NOTE}`;

/** In every `query_goal_members` answer without `includeLocalOnly`, whatever is left out. */
export const PRIVATE_GOAL_MEMBERS_NOTE =
  "Private links and private companies are left out of members, total and counts. Pass includeLocalOnly: true to include them.";

/** In every `upsert_goal` answer that removes members without `includeLocalOnly`, whatever is there. */
export const PRIVATE_GOAL_MEMBER_REMOVAL_NOTE =
  "notLinkedMembers names those without a link that this call may remove: a private link would stay. Private properties of a removed link would be deleted with it and aren't shown. A call with includeLocalOnly: true also removes private links, and shows the private properties of what it removes.";

/** In every `audit_contact_evidence` answer without `includeLocalOnly`, whatever is left out. */
export const PRIVATE_EVIDENCE_NOTE =
  "Private jobs, companies, niches and memberships are left out. Pass includeLocalOnly: true to include them.";

/** With counts of evidence: the number alone reads as if the values were wrong. */
export const NOT_RECORDED_NOTE =
  "not_recorded means that nothing is stored that counts as evidence for the value it has now, or that a filled field of a company has no page, not that the value is wrong or that nobody checked it. audit_contact_evidence with the same nicheId and includeLocalOnly lists the statements.";

/** What a private company answers without `includeLocalOnly`: that it exists, and none of its fields. */
export function redactPrivateOrg(orgId: string) {
  return {
    id: orgId,
    scope: "local_only" as const,
    redacted: true as const,
    redactionReason: "local_only" as const,
    message:
      "This company is in Signals already and is private, so its fields are left out here. Don't create it again, and don't take a missing field for an empty one. get_org returns them with includeLocalOnly: true.",
  };
}

/** Marks a content item made from a private launch, in an answer without `includeLocalOnly`. */
export const PRIVATE_LAUNCH_ITEM = {
  scope: "local_only",
  redacted: true,
  redactionReason: "local_only",
} as const;

/**
 * What a write answers when it met a private entry that the caller wasn't shown: the entry's ID and
 * scope and what the call itself sent, without the fields in `kept`.
 */
export function describePrivateEntry(id: string, sent: Record<string, unknown>, kept: string[] = []) {
  const { id: _id, scope: _scope, includeLocalOnly: _flag, ...values } = sent;
  const left = new Set(kept);
  const stored = Object.fromEntries(
    Object.entries(values).filter(([field, value]) => value !== undefined && !left.has(field)),
  );
  return {
    ...stored,
    id,
    scope: "local_only" as const,
    redacted: true as const,
    created: false as const,
    ...(kept.length > 0 ? { kept } : {}),
    message: `This entry is in Signals already and is private, so only what this call sent is shown.${
      kept.length > 0 ? ` Left as it was: ${kept.join(", ")}.` : ""
    } includeLocalOnly: true returns it, and lets a write replace its values.`,
  };
}

function parseObject(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The shared properties of an edge; `{}` when the stored text is no JSON object. */
export function readEdgeProperties(raw: string | null | undefined): Record<string, unknown> {
  return parseObject(raw) ?? {};
}

/** The private part of an edge: an object as a tool wrote it, or the note a person typed. */
export function readPrivateEdgeProperties(raw: string): Record<string, unknown> {
  return parseObject(raw) ?? { private_notes: raw };
}

/** What a field should hold. Zod's own words for these codes quote the value or the key it found. */
function expectedByIssue(issue: ZodIssue): string {
  switch (issue.code) {
    case "invalid_type":
      return `expected ${issue.expected}`;
    case "invalid_enum_value":
      return `expected ${issue.options.map((option) => `'${option}'`).join(" | ")}`;
    case "invalid_literal":
      return `expected ${JSON.stringify(issue.expected)}`;
    case "invalid_union_discriminator":
      return `expected ${issue.options.map((option) => `'${String(option)}'`).join(" | ")}`;
    case "unrecognized_keys":
      return "expected no other fields";
    case "invalid_union":
      return "expected one of its allowed forms";
    default:
      return issue.message;
  }
}

function errorCode(error: Error): { code?: string } {
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]*$/.test(code) ? { code } : {};
}

/**
 * The answer to an error that a tool didn't foresee. A parser quotes the text it stopped at, and
 * that text can be a private note, so these errors get words of our own: the tool, the field and
 * what was expected. `details` holds chosen fields only, never the error object.
 */
export function describeExecutionError(
  tool: string,
  error: unknown,
): { message: string; details: { tool: string; code?: string; fields?: { path: string; expected: string }[] } } {
  if (!(error instanceof Error)) return { message: "Tool execution failed", details: { tool } };
  if (error instanceof ZodError) {
    const fields = error.issues.map((issue) => ({
      path: issue.path.join(".") || "(value)",
      expected: expectedByIssue(issue),
    }));
    return {
      message: `${tool} met data in another form than it reads: ${fields.map((field) => `${field.path}: ${field.expected}`).join("; ")}`,
      details: { tool, fields },
    };
  }
  if (error instanceof SyntaxError) {
    return { message: `${tool} met stored text that is not valid JSON.`, details: { tool } };
  }
  const details = { tool, ...errorCode(error) };
  if (details.code === "ERR_INVALID_URL") {
    return { message: `${tool} met a value that is not a valid web address.`, details };
  }
  return { message: error.message.trim() ? error.message : "Tool execution failed", details };
}

/** Null when an email address or a phone number is part of the text: that is another person's to give. */
export function withoutAddressOrPhone(text: string | null | undefined): string | null {
  return text && !/[^\s@]@[^\s@]/.test(text) && !/\p{Nd}(?:[^\p{L}\p{Nd}]*\p{Nd}){6}/u.test(text) ? text : null;
}
