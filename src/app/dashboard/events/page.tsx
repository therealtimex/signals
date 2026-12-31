import { EVENT_PHASES, listEvents, type EventPhase } from "@/lib/db/queries/events";
import { pageOrLast, parsePaginationParams } from "@/lib/pagination";
import { EventsListClient } from "./events-list-client";

const PHASES: readonly EventPhase[] = EVENT_PHASES;

type SearchParamValue = string | string[] | undefined;

/** A repeated query parameter (`?search=a&search=b`) arrives as an array; use its first value. */
function firstParam(value: SearchParamValue): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export default async function EventsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, SearchParamValue>>;
}) {
  const params = await searchParams;
  const search = firstParam(params.search);
  const { page: asked } = parsePaginationParams({ page: firstParam(params.page) });
  const pageSize = 20;
  const includeLocalOnly = firstParam(params.includeLocalOnly) === "true";
  const phaseParam = firstParam(params.phase);
  const phase = PHASES.find((value) => value === phaseParam);

  const unfiltered = listEvents({ page: 1, pageSize: 1, includeLocalOnly: true });
  const { page, data, total } = pageOrLast(asked, pageSize, (page) => listEvents({ search, phase, page, pageSize, includeLocalOnly }));

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-heading-1">Events</h1>
        <p className="text-muted-foreground mt-1">
          Conferences, hackathons and meetups, and who registered, attended, spoke, judged, sponsored or organized.
        </p>
      </div>
      <EventsListClient
        events={data}
        total={total}
        page={page}
        pageSize={pageSize}
        currentPhase={phase}
        currentSearch={search}
        includeLocalOnly={includeLocalOnly}
        hasAnyEvents={unfiltered.total > 0}
      />
    </div>
  );
}
