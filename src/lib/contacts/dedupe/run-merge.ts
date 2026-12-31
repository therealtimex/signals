import {
  createWorkflowRun,
  createWorkflowStep,
  nextStepIndex,
  updateWorkflowRun,
} from "@/lib/db/queries/workflows";
import { getContactById } from "@/lib/db/queries/contacts";
import { getTemplate, updateTemplate } from "@/lib/db/queries/workflow-templates";
import {
  ensureRtxWorkspace,
  getSignalsRtxWorkspaceSlug,
} from "@/lib/rtx/cli-provisioning";
import { isRtxEmbedded, type EnvLike } from "@/lib/rtx/env";
import { appendRtxThreadMessage } from "@/lib/rtx/runtime-sessions";
import { getOrCreateTemplateThread } from "@/lib/rtx/template-thread";
import {
  formatRunLabelPrefix,
  resolveTemplateThreadName,
} from "@/lib/workflows/template-brief";
import { counted, DEDUPE_TIER_PRESETS, describeLeftOut, GROUP_CHANGED, MAX_CONTACTS_UNATTENDED, needsOwnDecision } from "@/lib/workflows/dedupe-template";
import { findAround, type Around } from "./around";
import { search, type DuplicateSearch, type FindDuplicatesOptions } from "./detect";
import { readGroupStates } from "./group-state";
import { atOnce, inSlices, type Paused } from "./in-slices";
import {
  MergeContactsError,
  mergeContacts,
  resolveSurvivingContactId,
  withSharedScore,
  type MergeContactsResult,
} from "./merge";
import { pagesOf, readLive, readVersion } from "./scan-facts";

export interface DedupeMergeGroupInput {
  primaryContactId: string;
  secondaryContactIds: string[];
  /** From the search that found the group (`readGroupStates`). Without it nobody checks that the contacts are the same people. */
  state?: string;
  /**
   * Whether the search found that it can be merged without a look, which has to be so still. With false a
   * person decided about it, and it is merged as decided. When it isn't said, a single group counts as
   * decided, and several don't, because nothing shows that a person looked at each of them.
   */
  isClear?: boolean;
}

export type DedupeMergeGroupResult =
  | { ok: true; result: MergeContactsResult }
  | { ok: false; primaryContactId: string; error: string; errorCode: string };

export interface RunDedupeMergeResult {
  /** Null for a dry run — a preview is not a run. */
  workflowRunId: string | null;
  threadPath: string | null;
  groups: DedupeMergeGroupResult[];
  merged: number;
  alreadyMerged: number;
  failed: number;
}

/** Who started the merge, as the run, its message and the archived contacts say it. */
const STARTED_BY = {
  panel: { source: "dedupe-review-panel", reason: "Dedupe review panel", label: "reviewed in-app" },
  schedule: { source: "dedupe-schedule", reason: "Scheduled dedupe", label: "scheduled cleanup" },
} as const;

/** The search that found the groups. `large` is how many it found that are too large to merge unattended. */
type SearchNumbers = Omit<DuplicateSearch, "candidates"> & { large: number };

export interface RunDedupeMergeInput {
  groups: DedupeMergeGroupInput[];
  /** The options of the search that found the groups, for comparing them once more. */
  foundWith?: Recheck;
  /** For the run's report, when nobody saw what the search found. */
  search?: SearchNumbers;
  /** Default "panel". */
  startedBy?: keyof typeof STARTED_BY;
  dryRun?: boolean;
  /** Attaches the run and its thread message to the dedupe template. */
  templateId?: string;
  env?: EnvLike;
  fetchImpl?: typeof fetch;
}

function summarize(groups: DedupeMergeGroupResult[]): {
  merged: number;
  alreadyMerged: number;
  failed: number;
} {
  let merged = 0;
  let alreadyMerged = 0;
  let failed = 0;

  for (const group of groups) {
    if (!group.ok) {
      failed += 1;
      continue;
    }
    for (const member of group.result.merged) {
      if (member.status === "merged") merged += 1;
      else if (member.status === "already_merged") alreadyMerged += 1;
    }
  }

  return { merged, alreadyMerged, failed };
}

function formatThreadMessage(
  groups: DedupeMergeGroupResult[],
  totals: { merged: number; alreadyMerged: number; failed: number },
  label: string,
  search?: SearchNumbers
): string {
  const lines = [
    `**Deduplicate & Merge Contacts** — ${label}, ${groups.length} group${groups.length === 1 ? "" : "s"} merged.`,
    "",
  ];

  for (const group of groups) {
    if (!group.ok) {
      lines.push(`- ❌ \`${group.primaryContactId}\` — ${group.error}`);
      continue;
    }
    const names = group.result.merged.map((m) => `${m.name} (${m.status})`).join(", ");
    lines.push(`- **${group.result.primaryContactName}** ← ${names} · score ${withSharedScore(group.result).enrichmentScore}`);
    for (const { title, rejectedCompany } of group.result.leftOutJobs ?? []) {
      lines.push(`  - Not kept, because the company was rejected for this person: ${title ? `${title} at ` : ""}${rejectedCompany.orgName}`);
    }
  }

  lines.push(
    "",
    `${totals.merged} merged · ${totals.alreadyMerged} already merged · ${totals.failed} failed.`
  );
  if (search) lines.push(describeSearch(search, groups));
  return lines.join("\n");
}

/** What the search compared and left, for somebody who only sees the run. */
function describeSearch({ searched, notSearched, found, large, leftOut }: SearchNumbers, groups: DedupeMergeGroupResult[]): string {
  const merged = groups.filter(({ ok }) => ok).length;
  const compared = `${counted(searched, "contact")} compared`;
  return [
    notSearched === 0 ? `${compared}.` : `${compared}, the oldest ones at this moment. ${counted(notSearched, "newer contact")} not compared.`,
    `${counted(found, "group")} found, ${merged} merged, ${found - merged} left.`,
    large > 0 && `${counted(large, "group")} of more than ${MAX_CONTACTS_UNATTENDED} contacts left for a person to look at.`,
    describeLeftOut(leftOut),
  ].filter(Boolean).join(" ");
}

/** The options of the search that found the groups. Without tiers it was one of the panel's searches. */
type Recheck = Pick<FindDuplicatesOptions, "tiers" | "minConfidence" | "oldest">;

const contactsOf = ({ primaryContactId, secondaryContactIds }: DedupeMergeGroupInput) => [...new Set([primaryContactId, ...secondaryContactIds])];

/**
 * The contacts of the group that are there, or null when one was merged somewhere else or archived. A
 * merge would follow it to where it went, and that can be somebody the group never had. Only one that
 * went into the contact that is kept can be gone, as when the same merge is asked for again.
 */
function readThere(group: DedupeMergeGroupInput): Set<string> | null {
  const all = contactsOf(group);
  const live = new Set([...pagesOf(all)].flatMap(readLive));
  const isThere = live.has(group.primaryContactId) && all.every((id) => live.has(id) || resolveSurvivingContactId(id) === group.primaryContactId);
  return isThere ? live : null;
}

class GroupChanged extends Error {}

const refuse = ({ primaryContactId }: DedupeMergeGroupInput, error: string): DedupeMergeGroupResult => ({ ok: false, primaryContactId, error, errorCode: GROUP_CHANGED });

/** Merges the group, if every contact is there and `findChange` finds nothing right before. */
function mergeGroup(group: DedupeMergeGroupInput, dryRun: boolean, reason: string, findChange: () => string | null = () => null): DedupeMergeGroupResult {
  try {
    return {
      ok: true,
      result: mergeContacts({
        primaryContactId: group.primaryContactId,
        secondaryContactIds: group.secondaryContactIds,
        options: { dryRun, reason },
      }, () => {
        const change = readThere(group) ? findChange() : NOT_THERE;
        if (change) throw new GroupChanged(change);
      }),
    };
  } catch (error) {
    if (error instanceof GroupChanged) return refuse(group, error.message);
    if (error instanceof MergeContactsError) {
      return {
        ok: false,
        primaryContactId: group.primaryContactId,
        error: error.message,
        errorCode: error.code.toLowerCase(),
      };
    }
    throw error;
  }
}

/** How a group is compared once more: with the options of the search that found it, and with whom when that was a search of all. */
interface Comparison extends Recheck {
  around: Around | null;
}

/** Whether the search still finds exactly these contacts as a group that can be merged without a look. */
function* isStillFound(live: Set<string>, { around, oldest, tiers, minConfidence }: Comparison): Paused<boolean> {
  // The oldest are all compared again, because others belong to them after each merge.
  const contactIds = around ? yield* around([...live]) : undefined;
  if (contactIds?.length === 0) return false;
  for (const setting of tiers ? [tiers] : DEDUPE_TIER_PRESETS.map((preset) => preset.tiers)) {
    const { candidates } = yield* search({ tiers: setting, minConfidence, contactIds, oldest, limit: Infinity });
    if (candidates.some((found) => found.members.length === live.size && found.members.every(({ contactId }) => live.has(contactId)) && !needsOwnDecision(found))) return true;
  }
  return false;
}

const NOT_THERE = "One of these contacts was merged, archived or deleted since the search. Scan again to decide.";
const NOT_SAME = "The names of these contacts, or what they have in common, changed since the search. Scan again to decide.";
const NOT_FOUND = "These contacts are no longer found as a group that can be merged without a look. Scan again to decide.";

/** Why the group isn't the one any more that somebody or the schedule decided about, or null. */
function* findChange(group: DedupeMergeGroupInput, comparison: Comparison | null): Paused<string | null> {
  const live = readThere(group);
  if (!live) return NOT_THERE;
  // Only the one that is kept is left when the same merge is asked for again: nothing happens then.
  if (live.size === 1) return null;
  if (group.state !== undefined && (yield* readGroupStates([contactsOf(group)]))[0] !== group.state) return NOT_SAME;
  return comparison && !(yield* isStillFound(live, comparison)) ? NOT_FOUND : null;
}

/**
 * Merges the group if it didn't change since the search. That is checked with pauses for other work. When
 * something was written anywhere meanwhile, it is checked again in the transaction of the merge, where
 * nothing can come in between.
 */
async function checkAndMerge(group: DedupeMergeGroupInput, comparison: Comparison | null, reason: string): Promise<DedupeMergeGroupResult> {
  const version = readVersion();
  // The merge itself says what is wrong.
  if (!readThere(group)) return mergeGroup(group, false, reason);
  const change = await inSlices(findChange(group, comparison));
  if (change) return refuse(group, change);
  return mergeGroup(group, false, reason, () => (readVersion() === version ? null : atOnce(findChange(group, comparison))));
}

/** Merges one group after another. `isCompared` says which ones have to be found once more. */
async function mergeGroups(groups: DedupeMergeGroupInput[], foundWith: Recheck, isCompared: (group: DedupeMergeGroupInput) => boolean, reason: string): Promise<DedupeMergeGroupResult[]> {
  const around = foundWith.oldest === undefined && groups.some(isCompared) ? await inSlices(findAround()) : null;
  const results: DedupeMergeGroupResult[] = [];
  for (const group of groups) {
    const mine = isCompared(group) ? { ...foundWith, around } : null;
    results.push(mine || group.state !== undefined ? await checkAndMerge(group, mine, reason) : mergeGroup(group, false, reason));
  }
  return results;
}

/**
 * Merge reviewed duplicate groups in-process and report the batch the way the profile
 * pipeline does: a workflow run plus one message in the template's thread, with
 * `rtxRuntimeSessionId: null` marking that no terminal agent was involved.
 *
 * Groups merge sequentially — each one re-points rows the next may also touch. A group is left alone
 * when one of its contacts is gone or can be another person since the search. When it was to be merged
 * without a look, it is compared once more too, because somebody else can have come to its address.
 */
export async function runDedupeMerge(
  input: RunDedupeMergeInput
): Promise<RunDedupeMergeResult> {
  const env = input.env ?? process.env;
  const fetchImpl = input.fetchImpl ?? fetch;
  const dryRun = input.dryRun ?? false;
  const startedBy = input.startedBy ?? "panel";
  const { source, reason, label } = STARTED_BY[startedBy];
  const isCompared = ({ isClear }: DedupeMergeGroupInput) => startedBy === "schedule" || (isClear ?? input.groups.length > 1);

  if (dryRun) {
    const groups = input.groups.map((group) => mergeGroup(group, true, reason));
    return { workflowRunId: null, threadPath: null, groups, ...summarize(groups) };
  }

  const template = input.templateId ? getTemplate(input.templateId) : undefined;
  const startedAt = Math.floor(Date.now() / 1000);
  const asked = input.groups.map(({ primaryContactId, secondaryContactIds }) => ({ primaryContactId, secondaryContactIds }));
  const run = createWorkflowRun({
    templateId: template?.id ?? null,
    workflowType: "prune",
    status: "running",
    trigger: "template",
    startedAt,
    totalItems: input.groups.length,
    config: JSON.stringify({ source, groups: asked }),
  });

  let threadPath: string | null = null;
  if (template && isRtxEmbedded(env)) {
    try {
      const workspaceSlug = await ensureRtxWorkspace(
        getSignalsRtxWorkspaceSlug(env),
        "Signals",
        env,
        fetchImpl
      );
      const { threadSlug } = await getOrCreateTemplateThread(
        {
          template,
          workspaceSlug,
          threadName: resolveTemplateThreadName(template),
        },
        env,
        fetchImpl
      );
      threadPath = `/workspace/${workspaceSlug}/t/${threadSlug}`;
      updateWorkflowRun(run.id, {
        config: JSON.stringify({
          source,
          groups: asked,
          rtxWorkspaceSlug: workspaceSlug,
          rtxThreadSlug: threadSlug,
          // No terminal agent runs this — the merge already happened in-process.
          rtxRuntimeSessionId: null,
        }),
      });

      const runNumber = template.totalRuns + 1;
      updateTemplate(template.id, { totalRuns: runNumber, lastRunAt: startedAt });

      const groups = await mergeGroups(input.groups, input.foundWith ?? {}, isCompared, reason);
      const totals = summarize(groups);
      recordSteps(run.id, groups, input.search);

      await appendRtxThreadMessage(
        {
          workspaceSlug,
          threadSlug,
          message: `${formatRunLabelPrefix(runNumber)}${formatThreadMessage(groups, totals, label, input.search)}`,
          reason: `Dedupe review merge ${run.id}`,
        },
        env,
        fetchImpl
      );

      completeRun(run.id, groups, totals, startedAt, input.search);
      return { workflowRunId: run.id, threadPath, groups, ...totals };
    } catch (error) {
      // Thread provisioning must never cost the merge — fall through and run untethered.
      updateWorkflowRun(run.id, {
        errors: JSON.stringify([
          error instanceof Error ? error.message : "Thread provisioning failed",
        ]),
      });
    }
  }

  try {
    const groups = await mergeGroups(input.groups, input.foundWith ?? {}, isCompared, reason);
    const totals = summarize(groups);
    recordSteps(run.id, groups, input.search);
    completeRun(run.id, groups, totals, startedAt, input.search);

    return { workflowRunId: run.id, threadPath, groups, ...totals };
  } catch (error) {
    // Nothing goes on with this run, so it must not stay on "running".
    updateWorkflowRun(run.id, {
      status: "failed",
      completedAt: Math.max(startedAt, Math.floor(Date.now() / 1000)),
      errors: JSON.stringify([error instanceof Error ? error.message : "Merge failed"]),
    });
    throw error;
  }
}

function recordSteps(workflowRunId: string, groups: DedupeMergeGroupResult[], search?: SearchNumbers): void {
  if (search) {
    createWorkflowStep({
      workflowRunId,
      stepIndex: nextStepIndex(workflowRunId),
      stepType: "decision",
      status: "completed",
      tool: "find_duplicate_contacts",
      output: JSON.stringify({ message: describeSearch(search, groups) }),
    });
  }
  for (const group of groups) {
    createWorkflowStep({
      workflowRunId,
      stepIndex: nextStepIndex(workflowRunId),
      stepType: "contact_merge",
      status: group.ok ? "completed" : "failed",
      // workflow_steps.contact_id is a real FK. A group can fail precisely because the primary does
      // not exist, and a merged one can be deleted while the others are merged — carry the id in
      // `input` instead of breaking the insert.
      contactId: group.ok && getContactById(group.result.primaryContactId) ? group.result.primaryContactId : null,
      tool: "merge_contacts",
      input: JSON.stringify(
        group.ok
          ? { primaryContactId: group.result.primaryContactId }
          : { primaryContactId: group.primaryContactId }
      ),
      output: group.ok ? JSON.stringify(withSharedScore(group.result)) : "{}",
      error: group.ok ? null : group.error,
    });
  }
}

function completeRun(
  workflowRunId: string,
  groups: DedupeMergeGroupResult[],
  totals: { merged: number; alreadyMerged: number; failed: number },
  startedAt: number,
  search?: SearchNumbers
): void {
  updateWorkflowRun(workflowRunId, {
    status: totals.failed === groups.length && groups.length > 0 ? "failed" : "completed",
    completedAt: Math.max(startedAt, Math.floor(Date.now() / 1000)),
    processedItems: groups.length,
    successItems: totals.merged,
    skippedItems: totals.alreadyMerged,
    errorItems: totals.failed,
    result: JSON.stringify(search ? { ...totals, search } : totals),
  });
}
