import { z } from "zod";
import { namedWhenDropped } from "@/lib/agent-tools/ignored-keys";

export const orgTypeSchema = z.enum(["company", "fund", "team", "community", "other"]);
export const companySizeSchema = z.enum([
  "1-10",
  "11-50",
  "51-200",
  "201-500",
  "501-1000",
  "1001-5000",
  "5001-10000",
  "10001+",
]);
export const accountStageSchema = z.enum([
  "prospect",
  "engaged",
  "qualified",
  "opportunity",
  "customer",
  "advocate",
]);

const nullableText = z.string().trim().max(10_000).nullable();
const nullableHttpUrl = z
  .string()
  .trim()
  .url()
  .refine((value) => value.startsWith("http://") || value.startsWith("https://"), {
    message: "Use an http(s) URL",
  })
  .nullable();

export const MAX_TAGS = 50;
const tagsSchema = z.array(z.string().trim().min(1).max(100));

export const orgUpdateFieldsSchema = z.object({
  name: z.string().trim().min(1).max(240).optional(),
  orgType: orgTypeSchema.optional(),
  domain: z.string().trim().max(255).nullable().optional(),
  website: z.string().trim().max(2_048).nullable().optional(),
  description: nullableText.optional(),
  location: z.string().trim().max(500).nullable().optional(),
  avatarUrl: nullableHttpUrl.optional(),
  industry: z.string().trim().max(500).nullable().optional(),
  companySize: companySizeSchema.nullable().optional(),
  tags: tagsSchema.max(MAX_TAGS).optional(),
  ownerContactId: z.string().min(1).nullable().optional(),
  accountStage: accountStageSchema.nullable().optional(),
  archived: namedWhenDropped(z.boolean().optional().catch(undefined)
    .describe("true archives a company that was created by mistake: it leaves the lists and keeps its history. false restores it. While people are linked it normally isn't archived: archived is then false in the answer, and linkedPeople names them. A new shared job or link there normally restores it.")),
  archiveReason: namedWhenDropped(z.string().trim().optional().catch(undefined).describe("Why, with archived: true. Kept in the company's activities.")),
});

const knownTexts = z.array(z.string().nullable()).min(1).optional();
/** For the fields that the form sends, each value that it knew as the stored one: more than one after a save without an answer. */
const openedWithSchema = z.object({
  name: knownTexts,
  orgType: knownTexts,
  domain: knownTexts,
  website: knownTexts,
  description: knownTexts,
  location: knownTexts,
  avatarUrl: knownTexts,
  industry: knownTexts,
  companySize: knownTexts,
  tags: z.array(z.array(z.string())).min(1).optional(),
  ownerContactId: knownTexts,
  accountStage: knownTexts,
}).refine((known) => Object.keys(known).length > 0);
export type OrgOpenedWith = z.infer<typeof openedWithSchema>;

export const orgPatchSchema = orgUpdateFieldsSchema.extend({
  updatedVia: z.literal("manual").optional(),
  /** Counts only from the form, and any other shape is ignored (#938). */
  openedWith: openedWithSchema.optional().catch(undefined),
  tags: tagsSchema.optional(),
}).superRefine(({ tags = [], updatedVia, openedWith }, ctx) => {
  // For the form, `saveOrgForm` checks whether it adds any.
  if (tags.length > MAX_TAGS && !(updatedVia && openedWith?.tags)) {
    ctx.addIssue({ code: z.ZodIssueCode.too_big, type: "array", maximum: MAX_TAGS, inclusive: true, path: ["tags"], message: `Array must contain at most ${MAX_TAGS} element(s)` });
  }
});
