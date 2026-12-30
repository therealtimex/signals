function read(metadata: string | null | undefined): Record<string, unknown> {
  try {
    return (JSON.parse(metadata ?? "{}") ?? {}) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** Hidden from the lists: archived by somebody, or merged into another company. */
export const isOrgHidden = (metadata: string | null | undefined): boolean => read(metadata).archived === 1;

/** The archive note of a company that somebody archived, or null. About a merged company, only its merge decides. */
export function readOrgArchive(metadata: string | null | undefined): { reason: string; at: number | null } | null {
  const { archivedAt, archiveReason, mergedIntoOrgId } = read(metadata);
  if (!isOrgHidden(metadata) || mergedIntoOrgId) return null;
  return { reason: typeof archiveReason === "string" ? archiveReason : "", at: typeof archivedAt === "number" ? archivedAt : null };
}
