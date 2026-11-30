"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useState } from "react";
import { CalendarDays } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState } from "@/components/empty-state";
import { PaginationControls } from "@/components/pagination-controls";
import type { EventPhase, EventSummary } from "@/lib/db/queries/events";
import { eventPhaseLabel, formatEventWhen, formatRoleCounts, getEventDetailHref } from "@/lib/events-display";

const PHASE_FILTERS: { value: EventPhase | "all"; label: string }[] = [
  { value: "all", label: "All" },
  { value: "upcoming", label: "Upcoming" },
  { value: "live", label: "Live" },
  { value: "past", label: "Past" },
  { value: "unscheduled", label: "Date not set" },
];

const PROVIDER_LABELS: Record<string, string> = {
  luma: "Luma",
  eventbrite: "Eventbrite",
  meetup: "Meetup",
  other: "Other",
};

interface EventsListClientProps {
  events: EventSummary[];
  total: number;
  page: number;
  pageSize: number;
  currentPhase?: EventPhase;
  currentSearch?: string;
  includeLocalOnly: boolean;
  hasAnyEvents: boolean;
}

function EventSearchForm({ initialSearch, onSearch }: { initialSearch: string; onSearch: (search: string) => void }) {
  const [search, setSearch] = useState(initialSearch);
  return (
    <form
      className="flex gap-2 max-w-md w-full"
      onSubmit={(event) => {
        event.preventDefault();
        onSearch(search.trim());
      }}
    >
      <Input
        value={search}
        onChange={(event) => setSearch(event.target.value)}
        placeholder="Search by name or venue..."
        aria-label="Search events"
      />
      <Button type="submit" variant="secondary">
        Search
      </Button>
    </form>
  );
}

function EventsListInner({
  events,
  total,
  page,
  pageSize,
  currentPhase,
  currentSearch,
  includeLocalOnly,
  hasAnyEvents,
}: EventsListClientProps) {
  const router = useRouter();
  const searchParams = useSearchParams();

  const pushParams = useCallback(
    (mutate: (params: URLSearchParams) => void) => {
      const params = new URLSearchParams(searchParams.toString());
      mutate(params);
      params.delete("page");
      router.push(`/dashboard/events?${params.toString()}`);
    },
    [router, searchParams],
  );

  const createPageUrl = useCallback(
    (nextPage: number) => {
      const params = new URLSearchParams(searchParams.toString());
      if (nextPage > 1) params.set("page", String(nextPage));
      else params.delete("page");
      return `/dashboard/events?${params.toString()}`;
    },
    [searchParams],
  );

  if (!hasAnyEvents) {
    return (
      <EmptyState
        icon={CalendarDays}
        title="No events yet"
        description="Your terminal agent adds events with upsert_event and links people with their roles, or imports a guest list with signals-pp-cli import contacts --file guests.csv --event <event-id>."
      />
    );
  }

  const filtersActive = Boolean(currentPhase || currentSearch || includeLocalOnly);

  return (
    <>
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <Tabs
          value={currentPhase ?? "all"}
          onValueChange={(value) =>
            pushParams((params) => (value === "all" ? params.delete("phase") : params.set("phase", value)))
          }
        >
          <TabsList className="flex-wrap h-auto">
            {PHASE_FILTERS.map((filter) => (
              <TabsTrigger key={filter.value} value={filter.value}>
                {filter.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <div className="flex items-center gap-2">
          <Switch
            id="include-private-events"
            checked={includeLocalOnly}
            onCheckedChange={(checked) =>
              pushParams((params) =>
                checked ? params.set("includeLocalOnly", "true") : params.delete("includeLocalOnly"),
              )
            }
          />
          <Label htmlFor="include-private-events">Include private</Label>
        </div>
      </div>

      {/* Keyed by the URL's search, so back/forward and other navigation reset the box to it. */}
      <EventSearchForm
        key={currentSearch ?? ""}
        initialSearch={currentSearch ?? ""}
        onSearch={(trimmed) =>
          pushParams((params) => (trimmed ? params.set("search", trimmed) : params.delete("search")))
        }
      />

      {events.length === 0 ? (
        <p className="text-muted-foreground text-center py-8">
          {filtersActive ? "No events match the current filters." : "No shared events. Turn on Include private to see private events."}
        </p>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">
            {total} event{total === 1 ? "" : "s"}
            {filtersActive ? " (filtered)" : ""}
          </p>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>When</TableHead>
                <TableHead>Venue</TableHead>
                <TableHead>Organizers</TableHead>
                <TableHead>Members</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {events.map((event) => (
                <TableRow key={event.id} data-event-row={event.id}>
                  <TableCell>
                    <div className="flex flex-wrap items-center gap-2">
                      <Link href={getEventDetailHref(event.id)} className="font-medium hover:underline">
                        {event.name}
                      </Link>
                      {event.provider ? <Badge variant="outline">{PROVIDER_LABELS[event.provider] ?? event.provider}</Badge> : null}
                      {event.scope === "local_only" ? <Badge variant="outline">Private</Badge> : null}
                    </div>
                  </TableCell>
                  <TableCell>
                    <div className="space-y-1">
                      <Badge variant={event.status === "cancelled" ? "destructive" : event.phase === "live" ? "default" : "secondary"}>
                        {eventPhaseLabel(event.phase, event.status)}
                      </Badge>
                      <p className="text-sm text-muted-foreground">{formatEventWhen(event)}</p>
                    </div>
                  </TableCell>
                  <TableCell className="text-muted-foreground">{event.venue ?? "—"}</TableCell>
                  <TableCell>
                    {event.organizers.length
                      ? event.organizers.map((org, index) => (
                          <span key={org.id}>
                            {index > 0 ? ", " : null}
                            <Link href={`/dashboard/organizations/${org.id}`} className="hover:underline">
                              {org.name}
                            </Link>
                          </span>
                        ))
                      : <span className="text-muted-foreground">—</span>}
                  </TableCell>
                  <TableCell className="text-sm">{formatRoleCounts(event.roleCounts)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </>
      )}

      <PaginationControls page={page} pageSize={pageSize} total={total} createPageUrl={createPageUrl} />
    </>
  );
}

export function EventsListClient(props: EventsListClientProps) {
  return (
    <Suspense fallback={<div className="animate-pulse h-64 bg-muted rounded-lg" />}>
      <EventsListInner {...props} />
    </Suspense>
  );
}
