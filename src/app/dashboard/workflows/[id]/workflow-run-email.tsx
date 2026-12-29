import { Card } from "@/components/ui/card";
import type { WorkflowRun } from "@/lib/db/types";
import { CONTACT_EMAIL_OUTCOME_TEXT, readContactEmailDiscovery } from "@/lib/workflows/contact-email-outcome";
import { parseTemplateConfig } from "@/lib/workflows/template-config";

/** What came of the search for a business email, and the pages the agent reported for it (#385). */
export function WorkflowRunEmailSection({ run }: { run: Pick<WorkflowRun, "result"> }) {
  const discovery = readContactEmailDiscovery(parseTemplateConfig(run.result));
  if (!discovery) return null;
  return (
    <section className="space-y-3" data-testid="run-email">
      <h2 className="text-sm font-medium text-muted-foreground">Business email</h2>
      <Card className="space-y-2 p-4">
        <p className="text-sm" data-testid="run-email-outcome">{CONTACT_EMAIL_OUTCOME_TEXT[discovery.outcome]}</p>
        {discovery.pages.length > 0 ? (
          <>
            <p className="text-xs text-muted-foreground">Pages the agent reported for this:</p>
            <ul className="space-y-1 text-xs">
              {discovery.pages.map((page) => (
                <li key={page}>
                  <a
                    className="wrap-anywhere font-medium text-primary underline underline-offset-2"
                    href={page}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {page}
                  </a>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </Card>
    </section>
  );
}
