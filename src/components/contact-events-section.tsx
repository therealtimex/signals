import Link from "next/link";
import { CalendarDays } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import type { ContactEvent } from "@/lib/db/queries/events";
import { EVENT_ROLE_LABELS, eventPhaseLabel, formatEventWhen, getEventDetailHref } from "@/lib/events-display";

/** The contact's events (#564), newest first, as get_contact returns them (at most 50). */
export function ContactEventsSection({ events, total }: { events: ContactEvent[]; total: number }) {
  if (total === 0) return null;
  return (
    <Card data-contact-detail-section="events">
      <CardHeader>
        <CardTitle>Events</CardTitle>
      </CardHeader>
      <CardContent className="space-y-2">
        <ul className="space-y-2">
          {events.map((event) => (
            <li key={event.eventId}>
              <Link
                href={getEventDetailHref(event.eventId)}
                className="flex items-start gap-3 rounded-md border p-3 transition-colors hover:bg-muted/50"
              >
                <CalendarDays className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="text-sm font-medium">{event.name}</p>
                  <p className="text-xs text-muted-foreground">
                    {eventPhaseLabel(event.phase, event.status)} · {formatEventWhen(event)}
                  </p>
                  <div className="flex flex-wrap gap-1">
                    {event.roles.map((role) => (
                      <Badge key={role} variant="secondary">
                        {EVENT_ROLE_LABELS[role]}
                      </Badge>
                    ))}
                  </div>
                </div>
              </Link>
            </li>
          ))}
        </ul>
        {total > events.length ? (
          <p className="text-xs text-muted-foreground">
            The {events.length} most recent of {total} events.
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}
