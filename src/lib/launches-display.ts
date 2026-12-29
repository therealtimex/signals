import type {
  LaunchVariantBoardItem,
  LaunchVariantSummary,
} from "@/lib/db/queries/launches";

export function formatLaunchDate(unix: number | null | undefined): string {
  if (!unix) return "—";
  return new Date(unix * 1000).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function formatVariantCount(variants: LaunchVariantSummary[]): string {
  const n = variants.length;
  const published = variants.filter((v) => v.status === "published").length;
  const base = `${n} variant${n === 1 ? "" : "s"}`;
  return published > 0 ? `${base} · ${published} published` : base;
}

export function sortVariantsForBoard(
  variants: LaunchVariantBoardItem[],
): LaunchVariantBoardItem[] {
  return [...variants].sort((a, b) => {
    const aScore = a.predictedScore;
    const bScore = b.predictedScore;
    if (aScore == null && bScore == null) {
      return a.createdAt - b.createdAt;
    }
    if (aScore == null) return 1;
    if (bScore == null) return -1;
    if (bScore !== aScore) return bScore - aScore;
    return a.createdAt - b.createdAt;
  });
}

export function parseAudienceSpec(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** The most people a simulation takes when nothing sets a sample size. */
export const DEFAULT_SAMPLE_SIZE = 100;

export function formatPeopleCount(count: number): string {
  return `${count} ${count === 1 ? "person" : "people"}`;
}

/** The launches page opens the New Launch dialog for the niche with this ID. */
export const AUDIENCE_NICHE_PARAM = "audienceNiche";

export function getNewLaunchHref(nicheId: string): string {
  return `/dashboard/launches?${AUDIENCE_NICHE_PARAM}=${encodeURIComponent(nicheId)}`;
}
