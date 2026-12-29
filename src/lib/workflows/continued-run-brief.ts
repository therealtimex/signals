/**
 * What the agent of a run is told about the runs that it continues (#850): numbers, ids and words of
 * Signals' own. Names and texts stay out, because a brief is a file.
 */
import { and, count, eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { listEarlierRuns } from "@/lib/db/queries/workflows";
import { ORG_ACTIVITY_TYPE_GROUPS } from "@/lib/db/org-activity-types";
import { orgActivities, orgs } from "@/lib/db/schema";
import { CONTACT_WEB_RESEARCH_TEMPLATE_NAME } from "@/lib/db/seed-templates";
import type { WorkflowRun } from "@/lib/db/types";
import { parseWorkflowRunConfig } from "@/lib/rtx/workflow-terminal-lifecycle";
import { CONTINUABLE_WORKFLOWS, describeRunEnd, listCreatedContactIds, readMost } from "@/lib/workflows/continuation";
import { REPORTED_ITEMS_RESULT_KEY } from "@/lib/workflows/run-cohort";

const MAX_IDS = 100;
const MAX_RUNS = 10;

function listIds(what: string, ids: string[]): string {
  if (ids.length === 0) return `- ${what}: none.`;
  const more = ids.length > MAX_IDS ? `, and ${ids.length - MAX_IDS} more` : "";
  return `- ${what}: ${ids.length}. Ids: ${ids.slice(0, MAX_IDS).join(", ")}${more}.`;
}

function readReportedItems(run: WorkflowRun): number | null {
  const reported = parseWorkflowRunConfig(run.result)[REPORTED_ITEMS_RESULT_KEY];
  return typeof reported === "number" ? reported : null;
}

function describeLimit(
  templateName: string,
  config: Record<string, unknown>,
  earlier: WorkflowRun[],
  created: number,
): string | null {
  if (templateName === CONTACT_WEB_RESEARCH_TEMPLATE_NAME) {
    return "- Limit: the caps in this brief (searches, page visits, the mailbox check) hold for this run and the earlier ones together.";
  }
  const limit = CONTINUABLE_WORKFLOWS.get(templateName);
  const most = readMost(limit, config);
  if (!limit || most === null) return null;
  const isCreated = limit.counts === "created";
  const together = `- Limit: this run and the earlier ones together may ${isCreated ? "create" : "work through"} at most ${most} ${limit.of}.`;
  const takeOff = "Take off those that the records, or this conversation, show as done.";
  const numbers = earlier.map(readReportedItems).filter((number) => number !== null);
  const reported = numbers.reduce((sum, number) => sum + number, 0);
  const some = numbers.length < earlier.length ? ", and not all of them gave a number" : "";
  if (!isCreated && numbers.length === 0) return `${together} How many the earlier ones did is not known. ${takeOff}`;
  if (limit.counts === "groups") {
    return `${together} The earlier ones reported ${reported} items, which need not be groups${some}. ${takeOff}`;
  }
  const left = Math.max(0, most - (isCreated ? created : reported));
  return [
    together,
    isCreated ? `The earlier ones created ${created}, so ${left} are left.` : `The earlier ones reported ${reported}${some}, so at most ${left} are left.`,
    left === 0 ? "Nothing is left: do no more, and complete the run." : isCreated ? null : takeOff,
    "This number replaces the one in the runtime config.",
  ].filter((part) => part !== null).join(" ");
}

/** Null for a run that continues none. */
export function buildContinuedRunSection(templateName: string, config: string | null | undefined): string | null {
  const earlier = listEarlierRuns(config);
  if (earlier.length === 0) return null;
  const runIds = earlier.map(({ id }) => id);
  const contactIds = listCreatedContactIds(earlier);
  const orgIds = db.select({ id: orgs.id }).from(orgs)
    .where(and(inArray(orgs.createdWorkflowRunId, runIds), eq(orgs.scope, "shared"))).all().map(({ id }) => id);
  const signals = db.select({ value: count() }).from(orgActivities).where(and(
    inArray(orgActivities.workflowRunId, runIds),
    inArray(orgActivities.activityType, [...ORG_ACTIVITY_TYPE_GROUPS.signal]),
    eq(orgActivities.scope, "shared"),
    eq(orgActivities.actor, "agent"),
  )).get()?.value ?? 0;
  return [
    "## This run continues an earlier one",
    "A person asked for this on the page of the earlier run. Go on from where it stopped. This is what Signals knows of it:",
    ...earlier.slice(0, MAX_RUNS).map((run) => `- Earlier run ${run.id}, which ${describeRunEnd(run)}.`),
    earlier.length > MAX_RUNS ? `- And ${earlier.length - MAX_RUNS} more earlier runs.` : null,
    listIds("Contacts created", contactIds),
    listIds("Companies created", orgIds),
    `- Company signals logged with the ID of an earlier run: ${signals}. There can be more.`,
    describeLimit(templateName, parseWorkflowRunConfig(config), earlier, contactIds.length),
    "",
    "- Don't create these contacts and companies again, and don't report them as created by this run.",
    "- Signals has no list of the contacts that an earlier run changed, merged or archived. Read a record before you change it, and leave what is done.",
    "- This conversation shows the earlier work only if it holds the earlier run.",
    "- An approval that a person gave to an earlier run doesn't count for this one.",
    "",
  ].filter((line) => line !== null).join("\n");
}
