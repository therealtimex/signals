import { eq, inArray } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import { logOrgActivity } from "@/lib/db/queries/org-activities";
import { isLinkWithoutJob, listOrgEmployments } from "@/lib/db/queries/org-people";
import { contacts, orgs } from "@/lib/db/schema";
import type { Org } from "@/lib/db/types";
import { readOrgArchive } from "@/lib/orgs/archive-state";
import { mergedIntoOrgId } from "@/lib/orgs/tombstone";

/**
 * Archives a company that was created by mistake, and restores it (#747). It leaves the lists and the
 * duplicate search and keeps its row, activities and rejections. `metadata.archived` says so, as for a merged company.
 */

export type LinkedPerson = { contactId: string; name: string };
/** `"jobs"`: private jobs, but no private links without a job. The pages show none of those. */
type ShowPrivate = boolean | "jobs";
type By = { source: string; workflowRunId?: string };

const readOrg = (orgId: string) => db.select().from(orgs).where(eq(orgs.id, orgId)).get();

function write(org: Org, archive: { reason?: string } | null, by: By, summary?: string): void {
  const metadata = JSON.parse(org.metadata ?? "{}") as Record<string, unknown>;
  const now = Math.floor(Date.now() / 1000);
  delete metadata.archived;
  delete metadata.archivedAt;
  delete metadata.archiveReason;
  if (archive) Object.assign(metadata, { archived: 1, archivedAt: now, ...(archive.reason ? { archiveReason: archive.reason } : {}) });
  db.update(orgs).set({ metadata: JSON.stringify(metadata), updatedAt: now }).where(eq(orgs.id, org.id)).run();
  logOrgActivity({
    orgId: org.id,
    activityType: "profile_updated",
    title: archive ? "Company archived" : "Company restored",
    summary,
    ...by,
    scope: org.scope,
    dedupeKey: `${archive ? "archived" : "restored"}:${org.id}:${nanoid()}`,
  });
}

/** Everybody whom `list_org_contacts` lists there for the caller, past jobs too. */
function listLinkedPeople(org: Org, showPrivate: ShowPrivate): LinkedPerson[] {
  if (!showPrivate && org.scope !== "shared") return [];
  const rows = listOrgEmployments(org.id, { includeLocalOnly: showPrivate !== false })
    .filter((row) => showPrivate !== "jobs" || row.scope === "shared" || !isLinkWithoutJob(row));
  return db.select({ contactId: contacts.id, name: contacts.name }).from(contacts)
    .where(inArray(contacts.id, rows.map((row) => row.contactId)))
    .orderBy(contacts.name, contacts.id)
    .all();
}

/** `archived`: how the company is afterwards. It isn't archived while people are linked, and a merged one isn't restored. */
export function setOrgArchived(orgId: string, sent: { archived: boolean; reason?: string; showPrivate: ShowPrivate }, by: By):
  { archived: boolean; linkedPeople: LinkedPerson[]; mergedInto: string | null } {
  const org = readOrg(orgId)!;
  const mergedInto = mergedIntoOrgId(org.metadata);
  if (mergedInto) return { archived: true, linkedPeople: [], mergedInto };
  const before = readOrgArchive(org.metadata);
  const isNew = sent.archived ? !before || (sent.reason && sent.reason !== before.reason) : before;
  const linkedPeople = sent.archived && !before ? listLinkedPeople(org, sent.showPrivate) : [];
  if (linkedPeople.length > 0) return { archived: false, linkedPeople, mergedInto };
  if (isNew) write(org, sent.archived ? { reason: sent.reason } : null, by, sent.archived ? sent.reason : undefined);
  return { archived: sent.archived, linkedPeople, mergedInto };
}

/** An archived company is shown again when something shared is stored for it. A private one stays archived. */
export function restoreOrgInUse(orgId: string, why: string, by: By): void {
  const org = readOrg(orgId);
  if (org?.scope === "shared" && readOrgArchive(org.metadata)) write(org, null, by, why);
}
