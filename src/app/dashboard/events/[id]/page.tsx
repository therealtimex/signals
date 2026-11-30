import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, ExternalLink } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  EVENT_CONTACT_ROLES,
  EVENT_ORG_ROLES,
  getEventById,
  listEventMembers,
  summarizeEvent,
  type EventMember,
  type EventRole,
} from "@/lib/db/queries/events";
import { EVENT_ROLE_LABELS, eventPhaseLabel, formatEventWhen } from "@/lib/events-display";

/** Members shown per role on the page; the rest are a query_event_members call away. */
const MEMBERS_PER_ROLE = 100;

const CONTACT_ROLE_ORDER: EventRole[] = ["spoke_at", "judged", "attended", "registered_for"];
const ORG_ROLE_ORDER: EventRole[] = ["organized", "sponsored"];

function memberHref(member: EventMember): string {
  return member.type === "org" ? `/dashboard/organizations/${member.id}` : `/dashboard/contacts/${member.id}`;
}

function RoleGroup({ eventId, role, memberType }: { eventId: string; role: EventRole; memberType: "contact" | "org" }) {
  const { total, members } = listEventMembers({
    eventId,
    roles: [role],
    memberType,
    pageSize: MEMBERS_PER_ROLE,
    includeLocalOnly: true,
  });
  if (total === 0) return null;
  return (
    <section data-event-role-group={role} className="space-y-2">
      <h3 className="text-sm font-medium">
        {EVENT_ROLE_LABELS[role]} <span className="text-muted-foreground">({total})</span>
      </h3>
      <ul className="flex flex-wrap gap-2">
        {members.map((member) => (
          <li key={member.id}>
            <Link
              href={memberHref(member)}
              className="inline-flex items-center rounded-md border px-2.5 py-1 text-sm transition-colors hover:bg-muted/50"
            >
              {member.name}
            </Link>
          </li>
        ))}
      </ul>
      {total > members.length ? (
        <p className="text-xs text-muted-foreground">
          Showing the first {members.length} of {total}. An agent can list them all with query_event_members.
        </p>
      ) : null}
    </section>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</dt>
      <dd className="mt-1 text-sm">{children}</dd>
    </div>
  );
}

export default async function EventDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const row = getEventById(id);
  if (!row) notFound();
  // Like the launch page, the event page shows private records too; counts and lists use the same filter.
  const event = summarizeEvent(row, undefined, { includeLocalOnly: true });
  const contactCount = EVENT_CONTACT_ROLES.reduce((sum, role) => sum + event.roleCounts[role], 0);
  const orgCount = EVENT_ORG_ROLES.reduce((sum, role) => sum + event.roleCounts[role], 0);

  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <Link href="/dashboard/events" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:underline">
          <ArrowLeft className="size-4" />
          Events
        </Link>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-heading-1">{event.name}</h1>
          <Badge variant={event.status === "cancelled" ? "destructive" : event.phase === "live" ? "default" : "secondary"}>
            {eventPhaseLabel(event.phase, event.status)}
          </Badge>
          {event.scope === "local_only" ? <Badge variant="outline">Private</Badge> : null}
        </div>
      </div>

      <Card data-event-detail-section="facts">
        <CardHeader>
          <CardTitle>Details</CardTitle>
        </CardHeader>
        <CardContent>
          <dl className="grid gap-4 sm:grid-cols-2">
            <Fact label="When">{formatEventWhen(event)}</Fact>
            <Fact label="Venue">{event.venue ?? "—"}</Fact>
            <Fact label="Organizers">
              {event.organizers.length
                ? event.organizers.map((org, index) => (
                    <span key={org.id}>
                      {index > 0 ? ", " : null}
                      <Link href={`/dashboard/organizations/${org.id}`} className="hover:underline">
                        {org.name}
                      </Link>
                    </span>
                  ))
                : "—"}
            </Fact>
            <Fact label="Event page">
              {event.sourceUrl ? (
                <a
                  href={event.sourceUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 break-all hover:underline"
                >
                  {event.sourceUrl}
                  <ExternalLink className="size-3 shrink-0" />
                </a>
              ) : (
                "—"
              )}
            </Fact>
          </dl>
          {event.description ? <p className="mt-4 whitespace-pre-wrap text-sm">{event.description}</p> : null}
        </CardContent>
      </Card>

      <Card data-event-detail-section="organizations">
        <CardHeader>
          <CardTitle>Organizations</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {orgCount === 0 ? (
            <p className="text-sm text-muted-foreground">No sponsors or organizers linked yet.</p>
          ) : (
            ORG_ROLE_ORDER.map((role) => <RoleGroup key={role} eventId={event.id} role={role} memberType="org" />)
          )}
        </CardContent>
      </Card>

      <Card data-event-detail-section="people">
        <CardHeader>
          <CardTitle>People</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {contactCount === 0 ? (
            <p className="text-sm text-muted-foreground">
              No one linked yet. Import a guest list with signals-pp-cli import contacts --file guests.csv --event {event.id}.
            </p>
          ) : (
            CONTACT_ROLE_ORDER.map((role) => (
              <RoleGroup key={role} eventId={event.id} role={role} memberType="contact" />
            ))
          )}
        </CardContent>
      </Card>
    </div>
  );
}
