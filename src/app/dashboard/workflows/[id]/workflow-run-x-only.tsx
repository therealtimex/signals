import Link from "next/link";
import { Card } from "@/components/ui/card";
import type { WorkflowRun } from "@/lib/db/types";
import { readXOnlyPeople, type XOnlyPerson } from "@/lib/workflows/snowball-x-only";
import { parseTemplateConfig } from "@/lib/workflows/template-config";

const LINK = "font-medium text-primary underline underline-offset-2";

function People({ intro, people }: { intro: string; people: XOnlyPerson[] }) {
  if (people.length === 0) return null;
  return (
    <div className="space-y-2">
      <p className="text-sm text-muted-foreground">{intro}</p>
      <ul className="space-y-1 text-sm">
        {people.map(({ name, xHandle, contactId }) => (
          <li key={contactId ?? xHandle} className="flex flex-wrap gap-x-2 wrap-anywhere">
            {contactId ? <Link className={LINK} href={`/dashboard/contacts/${contactId}`}>{name}</Link> : <span>{name}</span>}
            {xHandle ? (
              <a className={LINK} href={`https://x.com/${xHandle}`} target="_blank" rel="noopener noreferrer">
                @{xHandle} on X
              </a>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The people a Snowball run through LinkedIn left out, because it knows only an X account of them (#756). */
export function WorkflowRunXOnlySection({ run }: { run: Pick<WorkflowRun, "result"> }) {
  const people = readXOnlyPeople(parseTemplateConfig(run.result));
  if (people.length === 0) return null;
  return (
    <section className="space-y-3" data-testid="run-x-only">
      <h2 className="text-sm font-medium text-muted-foreground">Only an X account</h2>
      <Card className="space-y-4 p-4">
        <People
          intro="The agent found no LinkedIn account for them, so this run didn't store them:"
          people={people.filter(({ contactId }) => !contactId)}
        />
        <People
          intro="Already in your contacts, without a LinkedIn account. This run doesn't count them as discovered or committed:"
          people={people.filter(({ contactId }) => contactId)}
        />
      </Card>
    </section>
  );
}
