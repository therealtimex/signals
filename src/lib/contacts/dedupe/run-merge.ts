import { and, inArray } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { contacts } from "@/lib/db/schema";
import {
  createWorkflowRun,
  createWorkflowStep,
  nextStepIndex,
  updateWorkflowRun,
} from "@/lib/db/queries/workflows";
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
import { GROUP_CHANGED } from "@/lib/workflows/dedupe-template";
import { readGroupStates } from "./group-state";
import { atOnce } from "./in-slices";
import {
  MergeContactsError,
  mergeContacts,
  resolveSurvivingContactId,
  type MergeContactsResult,
} from "./merge";
import { LIVE_FILTERS } from "./scan-facts";

export interface DedupeMergeGroupInput {
  primaryContactId: string;
  secondaryContactIds: string[];
  /** From the search that found the group (`readGroupStates`). Without it nobody checks that the contacts are the same people. */
  state?: string;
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

export interface RunDedupeMergeInput {
  groups: DedupeMergeGroupInput[];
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
  label: string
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
    lines.push(`- **${group.result.primaryContactName}** ← ${names} · score ${group.result.enrichmentScore}`);
  }

  lines.push(
    "",
    `${totals.merged} merged · ${totals.alreadyMerged} already merged · ${totals.failed} failed.`
  );
  return lines.join("\n");
}

/** So few contacts are read at a time that a very large group doesn't have more values than SQLite takes. */
const PAGE_SIZE = 500;

const contactsOf = ({ primaryContactId, secondaryContactIds }: DedupeMergeGroupInput) => [...new Set([primaryContactId, ...secondaryContactIds])];

/**
 * The contacts of the group that are still there, or null when one is missing. When one was merged
 * somewhere else or archived since the search, a merge would follow it to where it went, and that can
 * be somebody the group never had. Only one that went into the contact that is kept can be gone, as
 * when the same merge is asked for again.
 */
function readThere(group: DedupeMergeGroupInput): Set<string> | null {
  const { primaryContactId } = group;
  const all = contactsOf(group);
  const live = new Set<string>();
  for (let at = 0; at < all.length; at += PAGE_SIZE) {
    const page = inArray(contacts.id, all.slice(at, at + PAGE_SIZE));
    for (const { id } of db.select({ id: contacts.id }).from(contacts).where(and(page, ...LIVE_FILTERS)).all()) live.add(id);
  }
  return live.has(primaryContactId) && all.every((id) => live.has(id) || resolveSurvivingContactId(id) === primaryContactId) ? live : null;
}

class GroupChanged extends Error {}

/** Throws when the group isn't the one any more that somebody or the schedule decided about. */
function checkUnchanged(group: DedupeMergeGroupInput): void {
  const live = readThere(group);
  if (!live) throw new GroupChanged("One of these contacts was merged, archived or deleted since the search. Scan again to decide.");
  // Only the one that is kept is left when the same merge is asked for again: nothing happens then.
  if (group.state === undefined || live.size === 1) return;
  if (atOnce(readGroupStates([contactsOf(group)]))[0] !== group.state) {
    throw new GroupChanged("The names of these contacts, or what they have in common, changed since the search. Scan again to decide.");
  }
}

function mergeGroup(group: DedupeMergeGroupInput, dryRun: boolean, reason: string): DedupeMergeGroupResult {
  try {
    return {
      ok: true,
      result: mergeContacts({
        primaryContactId: group.primaryContactId,
        secondaryContactIds: group.secondaryContactIds,
        options: { dryRun, reason },
      }, () => checkUnchanged(group)),
    };
  } catch (error) {
    if (error instanceof GroupChanged) {
      return {
        ok: false,
        primaryContactId: group.primaryContactId,
        error: error.message,
        errorCode: GROUP_CHANGED,
      };
    }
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

/**
 * Merge reviewed duplicate groups in-process and report the batch the way the profile
 * pipeline does: a workflow run plus one message in the template's thread, with
 * `rtxRuntimeSessionId: null` marking that no terminal agent was involved.
 *
 * Groups merge sequentially — each one re-points rows the next may also touch. A group is left alone
 * when one of its contacts was merged somewhere else or archived since the search, or can be another
 * person by now.
 */
export async function runDedupeMerge(
  input: RunDedupeMergeInput
): Promise<RunDedupeMergeResult> {
  const env = input.env ?? process.env;
  const fetchImpl = input.fetchImpl ?? fetch;
  const dryRun = input.dryRun ?? false;
  const { source, reason, label } = STARTED_BY[input.startedBy ?? "panel"];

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

      const groups = input.groups.map((group) => mergeGroup(group, false, reason));
      const totals = summarize(groups);
      recordSteps(run.id, groups);

      await appendRtxThreadMessage(
        {
          workspaceSlug,
          threadSlug,
          message: `${formatRunLabelPrefix(runNumber)}${formatThreadMessage(groups, totals, label)}`,
          reason: `Dedupe review merge ${run.id}`,
        },
        env,
        fetchImpl
      );

      completeRun(run.id, groups, totals, startedAt);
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

  const groups = input.groups.map((group) => mergeGroup(group, false, reason));
  const totals = summarize(groups);
  recordSteps(run.id, groups);
  completeRun(run.id, groups, totals, startedAt);

  return { workflowRunId: run.id, threadPath, groups, ...totals };
}

function recordSteps(workflowRunId: string, groups: DedupeMergeGroupResult[]): void {
  for (const group of groups) {
    createWorkflowStep({
      workflowRunId,
      stepIndex: nextStepIndex(workflowRunId),
      stepType: "contact_merge",
      status: group.ok ? "completed" : "failed",
      // workflow_steps.contact_id is a real FK, and a group can fail precisely because the
      // primary does not exist — carry the id in `input` instead of breaking the insert.
      contactId: group.ok ? group.result.primaryContactId : null,
      tool: "merge_contacts",
      input: JSON.stringify(
        group.ok
          ? { primaryContactId: group.result.primaryContactId }
          : { primaryContactId: group.primaryContactId }
      ),
      output: group.ok ? JSON.stringify(group.result) : "{}",
      error: group.ok ? null : group.error,
    });
  }
}

function completeRun(
  workflowRunId: string,
  groups: DedupeMergeGroupResult[],
  totals: { merged: number; alreadyMerged: number; failed: number },
  startedAt: number
): void {
  updateWorkflowRun(workflowRunId, {
    status: totals.failed === groups.length && groups.length > 0 ? "failed" : "completed",
    completedAt: Math.max(startedAt, Math.floor(Date.now() / 1000)),
    processedItems: groups.length,
    successItems: totals.merged,
    skippedItems: totals.alreadyMerged,
    errorItems: totals.failed,
    result: JSON.stringify(totals),
  });
}
