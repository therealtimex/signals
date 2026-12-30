import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  countGoalMembers,
  listGoalMembers,
  listGoalTargetContacts,
  type GoalMember,
  type GoalMemberType,
} from "@/lib/db/queries/goal-members";

/** Shown of each list; an agent can name the rest. */
const ROWS_SHOWN = 100;
/** Role and status are free text, so there can be as many counts as members. */
const COUNTS_SHOWN = 10;

function hrefOf({ type, id }: { type: GoalMemberType; id: string }): string {
  return type === "org" ? `/dashboard/organizations/${id}` : `/dashboard/contacts/${id}`;
}

function CountList({ label, groups }: { label: string; groups: { name: string | null; count: number }[] }) {
  // A goal whose members have none of these needs no row of "Not set".
  if (groups.every((group) => group.name === null)) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span className="text-muted-foreground">{label}</span>
      {groups.slice(0, COUNTS_SHOWN).map(({ name, count }) => (
        <Badge key={name ?? ""} variant="outline" className="max-w-full whitespace-normal [overflow-wrap:anywhere]">
          {name ?? "Not set"}: {count}
        </Badge>
      ))}
      {groups.length > COUNTS_SHOWN ? (
        <span className="text-muted-foreground">and {groups.length - COUNTS_SHOWN} more</span>
      ) : null}
    </div>
  );
}

type Row = Pick<GoalMember, "type" | "id" | "name" | "scope"> & Partial<Pick<GoalMember, "role" | "status">>;

function RowList({ rows }: { rows: Row[] }) {
  return (
    <>
      <ul className="divide-y rounded-md border">
        {rows.slice(0, ROWS_SHOWN).map((row) => (
          <li key={row.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
            <Link href={hrefOf(row)} className="max-w-full font-medium [overflow-wrap:anywhere] hover:underline">{row.name}</Link>
            {row.scope === "local_only" ? <Badge variant="outline">Private</Badge> : null}
            {row.role ? <span className="max-w-full text-muted-foreground [overflow-wrap:anywhere]">{row.role}</span> : null}
            {row.status ? (
              <Badge variant="secondary" className="max-w-full whitespace-normal [overflow-wrap:anywhere] sm:ml-auto">{row.status}</Badge>
            ) : null}
          </li>
        ))}
      </ul>
      {rows.length > ROWS_SHOWN ? (
        <p className="text-xs text-muted-foreground">
          Showing the first {ROWS_SHOWN} of {rows.length}. Ask your agent for the rest.
        </p>
      ) : null}
    </>
  );
}

function MemberList({ title, members }: { title: string; members: GoalMember[] }) {
  if (members.length === 0) return null;
  return (
    <section className="space-y-2">
      <h3 className="text-sm font-medium">
        {title} <span className="text-muted-foreground">({members.length})</span>
      </h3>
      <RowList rows={members} />
    </section>
  );
}

/** The companies and people of a goal (#628). The person at this screen sees private ones, too. */
export function GoalPeople({ goalId }: { goalId: string }) {
  const members = listGoalMembers(goalId, { includeLocalOnly: true });
  const counts = countGoalMembers(members);
  const about = listGoalTargetContacts(goalId);
  return (
    <>
      <Card data-goal-detail-section="members">
        <CardHeader>
          <CardTitle className="text-heading-3">Members ({counts.members})</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {counts.members === 0 ? (
            <p className="text-sm text-muted-foreground">
              No members yet. Ask your agent to add the companies and people this goal works with.
            </p>
          ) : (
            <>
              <div className="space-y-2">
                <CountList label="By status" groups={counts.byStatus.map(({ status, count }) => ({ name: status, count }))} />
                <CountList label="By role" groups={counts.byRole.map(({ role, count }) => ({ name: role, count }))} />
              </div>
              <MemberList title="Companies" members={members.filter((member) => member.type === "org")} />
              <MemberList title="People" members={members.filter((member) => member.type === "contact")} />
            </>
          )}
        </CardContent>
      </Card>
      {about.length > 0 ? (
        <Card data-goal-detail-section="about">
          <CardHeader>
            <CardTitle className="text-heading-3">People this goal is about ({about.length})</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            <RowList rows={about.map((contact) => ({ ...contact, type: "contact" }))} />
          </CardContent>
        </Card>
      ) : null}
    </>
  );
}
