import { and, desc, eq, sql } from "drizzle-orm";
import { db, sqlite } from "@/lib/db/client";
import { contactEmployments, graphEdges } from "@/lib/db/schema";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import {
  isSharedEmployment,
  listContactEmployments,
  type ContactEmploymentWithOrg,
} from "@/lib/db/queries/contact-employments";
import type { ContactEmployment } from "@/lib/db/types";
import { writeUnlessArchived } from "@/lib/db/write-unless-archived";

function pickLatestStint(stints: ContactEmployment[]): ContactEmployment | undefined {
  if (stints.length === 0) return undefined;
  return [...stints].sort((a, b) => {
    const aStart = a.startedAt ?? -1;
    const bStart = b.startedAt ?? -1;
    if (bStart !== aStart) return bStart - aStart;
    return b.createdAt - a.createdAt;
  })[0];
}

function aggregateOrgEdgeProperties(stints: ContactEmployment[]) {
  const isCurrent = stints.some((stint) => stint.isCurrent);
  const currentStints = stints.filter((stint) => stint.isCurrent);
  const titleSource =
    currentStints.length > 0 ? pickLatestStint(currentStints) : pickLatestStint(stints);
  const startDates = stints
    .map((stint) => stint.startedAt)
    .filter((value): value is number => value != null);
  const startDate = startDates.length > 0 ? Math.min(...startDates) : null;

  return {
    title: titleSource?.title ?? null,
    is_current: isCurrent,
    start_date: startDate,
  };
}

function resolveEdgeScope(stints: ContactEmployment[]): "shared" | "local_only" {
  return stints.some((stint) => isSharedEmployment(stint)) ? "shared" : "local_only";
}

function stintsForEdgeScope(
  stints: ContactEmployment[],
  scope: "shared" | "local_only",
): ContactEmployment[] {
  if (scope === "shared") {
    return stints.filter((stint) => isSharedEmployment(stint));
  }
  return stints.filter((stint) => !isSharedEmployment(stint));
}

/** A reader picking "the" org for a contact orders by this first. */
export { worksAtIsCurrentSql } from "@/lib/db/works-at-current";

/**
 * Project `works_at` edges from employment rows — employments are the source of truth (ADR-092-2).
 * It writes none for an archived contact until that is restored.
 */
export function projectWorksAtFromEmployments(
  contactId: string,
  source = "projection:employments",
): void {
  writeUnlessArchived(contactId, () => writeWorksAt(contactId, source));
}

function writeWorksAt(contactId: string, source: string): void {
  const employments = listContactEmployments(contactId);
  const byOrg = new Map<string, ContactEmployment[]>();

  for (const employment of employments) {
    const list = byOrg.get(employment.orgId) ?? [];
    list.push(employment);
    byOrg.set(employment.orgId, list);
  }

  const existingEdges = db
    .select()
    .from(graphEdges)
    .where(
      and(
        eq(graphEdges.srcType, "contact"),
        eq(graphEdges.srcId, contactId),
        eq(graphEdges.edgeType, "works_at"),
      ),
    )
    .all();

  const activeOrgIds = new Set(byOrg.keys());

  for (const edge of existingEdges) {
    if (!activeOrgIds.has(edge.dstId)) {
      db.delete(graphEdges).where(eq(graphEdges.id, edge.id)).run();
    }
  }

  for (const [orgId, allStints] of byOrg) {
    const scope = resolveEdgeScope(allStints);
    const scopedStints = stintsForEdgeScope(allStints, scope);
    const properties = aggregateOrgEdgeProperties(scopedStints);
    upsertGraphEdge({
      srcType: "contact",
      srcId: contactId,
      dstType: "org",
      dstId: orgId,
      edgeType: "works_at",
      properties: JSON.stringify(properties),
      scope,
      source,
      backfill: source.startsWith("backfill:"),
    });
  }
}

/**
 * Boot reconciliation for contacts with many stints or edges; each page commits before yielding.
 * Returns how many edges it created, updated or removed.
 */
export async function projectWorksAtFromEmploymentsAtBoot(contactId: string, source: string): Promise<number> {
  const totalChanges = sqlite.prepare("SELECT total_changes() AS count");
  const changes = () => (totalChanges.get() as { count: number }).count;
  let changed = 0;
  const edgePage = sqlite.prepare(`SELECT id, dst_id AS orgId FROM graph_edges
    WHERE src_type = 'contact' AND src_id = ? AND edge_type = 'works_at' AND id > ?
    ORDER BY id LIMIT 25`);
  const hasEmployment = sqlite.prepare(`SELECT 1 FROM contact_employments
    WHERE contact_id = ? AND org_id = ? LIMIT 1`);
  const hasAnyEmployment = sqlite.prepare("SELECT 1 FROM contact_employments WHERE contact_id = ? LIMIT 1");
  let edgeCursor = "";
  for (;;) {
    // A request may have removed the last employment during a yield; its edges are then not ours to judge.
    if (!hasAnyEmployment.get(contactId)) return changed;
    const rows = edgePage.all(contactId, edgeCursor) as { id: string; orgId: string }[];
    if (!rows.length) break;
    const before = changes();
    sqlite.transaction(() => {
      for (const row of rows) {
        if (!hasEmployment.get(contactId, row.orgId)) {
          db.delete(graphEdges).where(eq(graphEdges.id, row.id)).run();
        }
        edgeCursor = row.id;
      }
    })();
    changed += changes() - before;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  const orgPage = sqlite.prepare(`SELECT DISTINCT org_id AS orgId FROM contact_employments
    WHERE contact_id = ? AND org_id > ? ORDER BY org_id LIMIT 25`);
  let orgCursor = "";
  for (;;) {
    const rows = orgPage.all(contactId, orgCursor) as { orgId: string }[];
    if (!rows.length) break;
    const before = changes();
    const isWritten = writeUnlessArchived(contactId, () => {
      for (const row of rows) {
        const allStints = db.select().from(contactEmployments)
          .where(and(eq(contactEmployments.contactId, contactId), eq(contactEmployments.orgId, row.orgId)))
          // Same order as listContactEmployments: it decides which title wins between equal stints.
          .orderBy(desc(contactEmployments.isCurrent), desc(contactEmployments.startedAt), desc(contactEmployments.createdAt))
          .all();
        if (!allStints.length) continue;
        const scope = resolveEdgeScope(allStints);
        const properties = aggregateOrgEdgeProperties(stintsForEdgeScope(allStints, scope));
        upsertGraphEdge({ srcType: "contact", srcId: contactId, dstType: "org", dstId: row.orgId,
          edgeType: "works_at", properties: JSON.stringify(properties), scope, source, backfill: true });
        orgCursor = row.orgId;
      }
      return true;
    });
    if (!isWritten) return changed;
    changed += changes() - before;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  return changed;
}

/** Convenience for DTO assembly — not used for writes. */
export type ResolvedCurrentEmployment = Pick<
  ContactEmploymentWithOrg,
  "orgId" | "orgName" | "title"
>;
