import { notFound } from "next/navigation";
import { getLaunchById } from "@/lib/db/queries/launches";
import { listSimulationRuns } from "@/lib/db/queries/simulations";
import { getVariantById } from "@/lib/db/queries/variants";
import { pageOrLast, parsePaginationParams } from "@/lib/pagination";
import { findProjectionSourceRunId } from "@/lib/simulation-run-display";
import { readVariantWritingProjection } from "@/lib/writing/variant-writing-projection";
import { RepostSourceCard } from "@/components/repost-source-card";
import { VariantDetailView } from "./variant-detail-view";

const RUNS_PAGE_SIZE = 20;

export default async function VariantDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string; variantId: string }>;
  searchParams: Promise<{ page?: string }>;
}) {
  const { id, variantId } = await params;
  const { page: asked } = parsePaginationParams(await searchParams);

  const variant = getVariantById(variantId);
  if (!variant || variant.launchId !== id) {
    notFound();
  }

  const launch = getLaunchById(id);
  if (!launch) {
    notFound();
  }

  const { page, data: runs, total } = pageOrLast(asked, RUNS_PAGE_SIZE, (page) => listSimulationRuns({
    variantId: variant.id,
    page,
    pageSize: RUNS_PAGE_SIZE,
  }));

  const projectionSourceRunId = findProjectionSourceRunId(runs);

  return (
    <VariantDetailView
      launch={launch}
      variant={variant}
      runs={runs}
      runsTotal={total}
      runsPage={page}
      runsPageSize={RUNS_PAGE_SIZE}
      projectionSourceRunId={projectionSourceRunId}
      repostSource={<RepostSourceCard writing={readVariantWritingProjection(variant)} />}
    />
  );
}
