import { z } from "zod";

/**
 * The fields callers can rely on in the answers of the agent tools they use most: list, create,
 * read and change a contact, and start, look up and finish a workflow run.
 *
 * These are test schemas: the server doesn't check its answers, and the other tools have no schema.
 * A field that disappears, or comes back as another type, is a problem; a new field isn't, because
 * it breaks no caller. Fields that only some answers have (`warnings`, `possibleDuplicates`,
 * `nextStep`, ...) and the entries of `emailCandidates` aren't described. `z.unknown()` accepts a
 * missing field, so it stands only for the entries of a list. A field that may be null also passes
 * when it is always null.
 */
const text = z.string().nullable();
const number = z.number().nullable();

const createdBy = {
  createdSource: text,
  createdSourceDetail: text,
  createdWorkflowRunId: text,
  createdTemplateId: text,
};

const fit = {
  fitScore: number,
  fitTier: text,
  fitProduct: text,
  fitConfidence: number,
  fitRationale: text,
  fitScoreVersion: text,
  fitScoredAt: number,
};

const provenance = z.object({ kind: z.string(), sourceUrl: text, observedAt: number }).nullable();
const currentEmployment = z.object({ orgId: z.string(), orgName: z.string(), title: text }).nullable();

export const queryContactsAnswer = z.object({
  total: z.number(),
  contacts: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      tags: text,
      archived: z.boolean(),
      company: text,
      title: text,
      email: text,
      primaryEmail: text,
      channelCount: z.number(),
      score: z.number(),
      stage: z.string(),
      relationshipGoal: text,
      relationshipGoalStatus: text,
      platform: text,
      identityCount: z.number(),
      identities: z.array(
        z.object({
          platform: z.string(),
          platformUserId: z.string(),
          handle: text,
          isPrimary: z.boolean(),
          provenance,
        }),
      ),
      resolvedAvatarUrl: text,
      emailCandidates: z.array(z.unknown()),
      ...createdBy,
      ...fit,
    }),
  ),
});

export const getContactAnswer = z.object({
  id: z.string(),
  name: z.string(),
  firstName: text,
  lastName: text,
  email: text,
  primaryEmail: text,
  primaryPhone: text,
  channelCount: z.number(),
  channels: z.array(
    z.object({
      channelType: z.string(),
      value: z.string(),
      isPrimary: z.boolean(),
      isVerified: z.boolean(),
    }),
  ),
  employments: z.array(
    z.object({
      orgId: z.string(),
      orgName: z.string(),
      title: text,
      isCurrent: z.boolean(),
      startedAt: number,
      endedAt: number,
    }),
  ),
  currentEmployment,
  company: text,
  title: text,
  headline: text,
  bio: text,
  location: text,
  website: text,
  resolvedAvatarUrl: text,
  platform: text,
  funnelStage: z.string(),
  relationshipGoal: text,
  relationshipGoalStatus: text,
  relationshipGoalUpdatedAt: number,
  enrichmentScore: z.number(),
  tags: text,
  aliases: z.array(z.string()),
  identities: z.array(
    z.object({
      id: z.string(),
      platform: z.string(),
      platformUserId: z.string(),
      handle: text,
      profileUrl: text,
      displayName: text,
      headline: text,
      avatarUrl: text,
      bio: text,
      location: text,
      websiteUrl: text,
      isVerified: z.union([z.boolean(), z.number()]).nullable(),
      followersCount: number,
      isPrimary: z.boolean(),
      isActive: z.boolean(),
      provenance,
    }),
  ),
  emailCandidates: z.array(z.unknown()),
  events: z.array(
    z.object({
      eventId: z.string(),
      name: z.string(),
      startsAt: number,
      endsAt: number,
      timezone: text,
      phase: z.string(),
      status: z.string(),
      roles: z.array(z.string()),
    }),
  ),
  eventsTotal: z.number(),
  ...createdBy,
  ...fit,
});

const writtenContact = {
  id: z.string(),
  name: z.string(),
  email: text,
  company: text,
  currentEmployment,
  enrichmentScore: z.number(),
  message: z.string(),
};

export const createContactAnswer = z.object({
  ...writtenContact,
  relationshipGoal: text,
  relationshipGoalStatus: text,
  isExisting: z.literal(false),
  ...createdBy,
});

/** `create_contact` for a person who is already there. */
export const reusedContactAnswer = z.object({
  ...writtenContact,
  isExisting: z.literal(true),
  ...createdBy,
});

export const updateContactAnswer = z.object({
  ...writtenContact,
  title: text,
  funnelStage: z.string(),
  relationshipGoal: text,
  relationshipGoalStatus: text,
});

/** Without RealTimeX, where the run is recorded and no agent starts. */
export const startWorkflowAnswer = z.object({
  runId: z.string(),
  status: z.string(),
  workflowType: z.string(),
  message: z.string(),
});

/**
 * Inside RealTimeX, for a run that gets its thread at once. A run that waits for its turn has none
 * yet: its answer has `waiting` instead. A pipeline run names at most `threadPath`.
 */
export const startWorkflowInRealTimeXAnswer = startWorkflowAnswer.extend({
  threadSlug: z.string(),
  threadPath: z.string(),
});

export const queryWorkflowsAnswer = z.object({
  total: z.number(),
  runs: z.array(
    z.object({
      id: z.string(),
      type: z.string(),
      status: z.string(),
      trigger: z.string(),
      model: text,
      processedItems: z.number(),
      successItems: z.number(),
      errorItems: z.number(),
      costUsd: z.number(),
      startedAt: number,
      completedAt: number,
    }),
  ),
});

export const completeWorkflowRunAnswer = z.object({
  success: z.literal(true),
  runId: z.string(),
  status: z.string(),
  completedAt: z.number(),
  processedItems: z.number(),
  createdContactIds: z.array(z.string()),
  cohortSources: z.array(z.string()),
  xOnlyPeople: z.array(z.object({
    name: z.string(),
    xHandle: z.string().optional(),
    contactId: z.string().optional(),
    matchedByRun: z.literal(true).optional(),
  })).optional(),
  terminalSessionTeardown: z.object({ scheduled: z.boolean() }),
  completionThreadMessage: z.object({ posted: z.boolean() }),
  browserSessionTeardown: z.object({ stopped: z.array(z.string()), failed: z.array(z.unknown()) }),
  message: z.string(),
});

/** What is wrong with `value`, one line for each field; empty when it has the expected shape. */
export function shapeProblems(schema: z.ZodTypeAny, value: unknown): string[] {
  const parsed = schema.safeParse(value);
  return parsed.success ? [] : parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
}
