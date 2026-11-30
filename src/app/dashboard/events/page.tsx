import { listEvents, type EventPhase } from "@/lib/db/queries/events";
import { EventsListClient } from "./events-list-client";

const PHASES: EventPhase[] = ["upcoming", "live", "past", "unscheduled"];

export default async function EventsPage({
  searchParams,
}: {
  searchParams: Promise<{ phase?: string; search?: string; page?: string; includeLocalOnly?: string }>;
}) {
  const params = await searchParams;
  const page = Math.max(1, parseInt(params.page ?? "1", 10) || 1);
  const pageSize = 20;
  const includeLocalOnly = params.includeLocalOnly === "true";
  const phase = PHASES.find((value) => value === params.phase);

  const unfiltered = listEvents({ page: 1, pageSize: 1, includeLocalOnly: true });
  const { data, total } = listEvents({ search: params.search, phase, page, pageSize, includeLocalOnly });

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
        currentSearch={params.search}
        includeLocalOnly={includeLocalOnly}
        hasAnyEvents={unfiltered.total > 0}
      />
    </div>
  );
}
