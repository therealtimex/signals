import type { EventPhase, EventRole, EventRoleCounts, EventStatus } from "@/lib/db/queries/events";

// Display helpers for events (#564). Type-only imports keep the database out of client bundles.

export const EVENT_ROLE_LABELS: Record<EventRole, string> = {
  organized: "Organizer",
  sponsored: "Sponsor",
  spoke_at: "Speaker",
  judged: "Judge",
  attended: "Attended",
  registered_for: "Registered",
};

/** Strongest first, as query_event_members orders roles. */
export const EVENT_ROLE_ORDER: EventRole[] = ["organized", "sponsored", "spoke_at", "judged", "attended", "registered_for"];

const ROLE_COUNT_NOUNS: Record<EventRole, [string, string]> = {
  registered_for: ["registered", "registered"],
  attended: ["attended", "attended"],
  spoke_at: ["speaker", "speakers"],
  judged: ["judge", "judges"],
  sponsored: ["sponsor", "sponsors"],
  organized: ["organizer", "organizers"],
};

const COUNT_ORDER: EventRole[] = ["registered_for", "attended", "spoke_at", "judged", "sponsored", "organized"];

export function formatRoleCounts(counts: EventRoleCounts): string {
  const parts = COUNT_ORDER.filter((role) => counts[role] > 0).map((role) => {
    const [one, many] = ROLE_COUNT_NOUNS[role];
    return `${counts[role]} ${counts[role] === 1 ? one : many}`;
  });
  return parts.length ? parts.join(" · ") : "No members yet";
}

const PHASE_LABELS: Record<EventPhase, string> = {
  unscheduled: "Date not set",
  upcoming: "Upcoming",
  live: "Live",
  past: "Past",
};

/** The phase, with a cancellation reported beside it rather than instead of it. */
export function eventPhaseLabel(phase: EventPhase, status: EventStatus): string {
  return status === "cancelled" ? `${PHASE_LABELS[phase]} · Cancelled` : PHASE_LABELS[phase];
}

function validTimeZone(timezone: string | null | undefined): string {
  if (!timezone) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return timezone;
  } catch {
    return "UTC";
  }
}

// ICU puts a narrow no-break space before AM/PM; plain spaces keep the text predictable.
function format(unix: number, options: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat("en-US", options).format(new Date(unix * 1000)).replace(/[  ]/g, " ");
}

/**
 * When the event happens, in its own timezone (UTC when it has none), so the server render and
 * every viewer show the same text.
 */
export function formatEventWhen(event: {
  startsAt: number | null;
  endsAt: number | null;
  timezone: string | null;
}): string {
  if (event.startsAt == null) return "Date not set";
  const timeZone = validTimeZone(event.timezone);
  const day: Intl.DateTimeFormatOptions = { timeZone, month: "short", day: "numeric", year: "numeric" };
  const time: Intl.DateTimeFormatOptions = { timeZone, hour: "numeric", minute: "2-digit" };
  const full = (unix: number) => format(unix, { ...day, ...time, timeZoneName: "short" });
  if (event.endsAt == null) return full(event.startsAt);
  if (format(event.startsAt, day) === format(event.endsAt, day)) {
    const endTime = format(event.endsAt, { ...time, timeZoneName: "short" });
    // A same-day event can cross a daylight-saving change (PST → PDT); then name both zones.
    const zone = (unix: number) => format(unix, { timeZone, timeZoneName: "short" }).split(" ").pop();
    const start = zone(event.startsAt) === zone(event.endsAt) ? format(event.startsAt, { ...day, ...time }) : full(event.startsAt);
    return `${start} – ${endTime}`;
  }
  return `${full(event.startsAt)} – ${full(event.endsAt)}`;
}

export function getEventDetailHref(eventId: string): string {
  return `/dashboard/events/${encodeURIComponent(eventId)}`;
}
