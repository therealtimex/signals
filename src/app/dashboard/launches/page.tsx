import Link from "next/link";
import { getNewLaunchAudience } from "@/lib/db/queries/launch-audience";
import { listLaunches } from "@/lib/db/queries/launches";
import { LAUNCH_STATUSES } from "@/lib/db/gtm-status";
import { pageOrLast, parsePaginationParams } from "@/lib/pagination";
import { LaunchesListClient } from "./launches-list-client";
import { NicheLaunchDialog } from "./niche-launch-dialog";

export default async function LaunchesPage({
  searchParams,
}: {
  searchParams: Promise<{
    status?: string;
    search?: string | string[];
    page?: string;
    includeLocalOnly?: string;
    audienceNiche?: string | string[];
  }>;
}) {
  const params = await searchParams;
  const { page: asked } = parsePaginationParams(params);
  // A repeated search arrives as a list: the first one counts, as on the Events page.
  const search = [params.search].flat()[0];
  const pageSize = 20;
  const includeLocalOnly = params.includeLocalOnly === "true";
  const status = LAUNCH_STATUSES.includes(
    (params.status ?? "") as (typeof LAUNCH_STATUSES)[number],
  )
    ? (params.status as (typeof LAUNCH_STATUSES)[number])
    : undefined;

  const unfiltered = listLaunches({ page: 1, pageSize: 1, includeLocalOnly: true });
  const { page, data, total } = pageOrLast(asked, pageSize, (page) => listLaunches({
    search,
    status,
    page,
    pageSize,
    includeLocalOnly,
  }));

  const audience =
    typeof params.audienceNiche === "string" ? getNewLaunchAudience(params.audienceNiche) : undefined;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-heading-1">Launches</h1>
        <p className="text-muted-foreground mt-1">
          Plan GTM launches and compare variants in the Wind Tunnel.
        </p>
      </div>
      {audience && <NicheLaunchDialog key={audience.nicheId} audience={audience} />}
      {audience === null && (
        <p className="text-sm">
          A launch can’t be made for this niche any more.{" "}
          <Link href="/dashboard/explore" className="underline underline-offset-4">
            Choose another one on the map
          </Link>
        </p>
      )}
      <LaunchesListClient
        launches={data}
        total={total}
        page={page}
        pageSize={pageSize}
        currentStatus={params.status}
        currentSearch={search}
        includeLocalOnly={includeLocalOnly}
        hasAnyLaunches={unfiltered.total > 0}
      />
    </div>
  );
}
