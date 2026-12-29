import { notFound } from "next/navigation";
import { getWorkflowRun } from "@/lib/db/queries/workflows";
import { countContactsByCreatedWorkflowRun } from "@/lib/db/queries/contacts";
import { countOrgsByCreatedWorkflowRun } from "@/lib/db/queries/orgs";
import {
  BookOpen,
  RefreshCw,
  Sparkles,
  Search,
  Trash2,
  Megaphone,
  Bot,
  ArrowLeft,
  Upload,
} from "lucide-react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { WorkflowRunLive } from "./workflow-run-live";
import { resolveWorkflowRunSubjectsForDetail } from "@/lib/workflows/workflow-run-subjects";
import { summarizeWorkflowRunProposals } from "@/lib/writing/workflow-run-proposals";
import { resolveWorkflowRunAgentThread } from "@/lib/workflows/workflow-run-agent-thread";
import { listSnowballCandidates } from "@/lib/workflows/snowball-candidates";
import { resolveRunNavigationDenials } from "@/lib/workflows/run-navigation-denials";
import { buildNurtureNextStepsView } from "@/lib/workflows/nurture-next-steps-view";
import { withoutStoredStop } from "@/lib/workflows/snowball-stop";
import { withoutWaitingStart } from "@/lib/rtx/waiting-run-record";
import { readContinuation } from "@/lib/workflows/continuation";
import { WorkflowRunCandidates } from "./workflow-run-candidates";
import { WorkflowRunNextSteps } from "./workflow-run-next-steps";
import type { WorkflowRunWithSteps } from "@/lib/db/types";
import { WORKFLOW_TYPE_LABELS } from "@/lib/workflows/types";

const TYPE_ICONS: Record<string, typeof RefreshCw> = {
  sync: RefreshCw,
  import: Upload,
  enrich: Sparkles,
  search: Search,
  prune: Trash2,
  sequence: Megaphone,
  agent: Bot,
  runbook: BookOpen,
};

const IMPORT_SUBTYPE_LABELS: Record<string, string> = {
  linkedin_connections: "LinkedIn Connections Import",
};

const SYNC_SUBTYPE_LABELS: Record<string, string> = {
  x_contacts: "X Contact Sync",
  x_tweets: "X Tweet Sync",
  x_mentions: "X Mention Sync",
  x_enrich: "X Profile Enrichment",
  gmail_contacts: "Gmail Contact Sync",
  gmail_metadata: "Gmail Metadata Enrichment",
  himalaya_correspondents: "Himalaya Correspondent Import",
  himalaya_mail_activity: "Himalaya Mail Activity Enrichment",
  linkedin_contacts: "LinkedIn Contact Sync",
};

function formatTimestamp(unix: number): string {
  return new Date(unix * 1000).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

async function resolveWorkflowTitle(run: WorkflowRunWithSteps): Promise<string> {
  if (run.workflowType === "runbook") return WORKFLOW_TYPE_LABELS.runbook;
  let title = run.workflowType.charAt(0).toUpperCase() + run.workflowType.slice(1) + " Workflow";
  try {
    const config = JSON.parse(run.config ?? "{}");
    if (config.importSubType && run.workflowType === "import") {
      title = IMPORT_SUBTYPE_LABELS[config.importSubType] ?? "File Import";
      if (config.fileName) title += ` — ${config.fileName}`;
    } else if (config.syncSubType && SYNC_SUBTYPE_LABELS[config.syncSubType]) {
      title = SYNC_SUBTYPE_LABELS[config.syncSubType];
    } else if (config.templateName) {
      title = config.templateName;
    }
  } catch { /* ignore */ }

  if (title.endsWith(" Workflow") && run.templateId) {
    try {
      const { getTemplate } = await import("@/lib/db/queries/workflow-templates");
      const template = getTemplate(run.templateId);
      if (template?.name) title = template.name;
    } catch { /* ignore */ }
  }
  return title;
}

export default async function WorkflowDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const run = getWorkflowRun(id);

  if (!run) notFound();

  const subjects = resolveWorkflowRunSubjectsForDetail(run, run.steps);

  const Icon = TYPE_ICONS[run.workflowType] ?? RefreshCw;

  const title = await resolveWorkflowTitle(run);
  const nextSteps = buildNurtureNextStepsView(run);
  const snowballCandidates = listSnowballCandidates({
    workflowRunId: id,
    pageSize: 100,
  }).data;

  return (
    <div className="space-y-6 overflow-hidden">
      {/* Static header — never changes */}
      <div className="flex items-center gap-4">
        <Button variant="ghost" size="icon" asChild>
          <Link href="/dashboard/workflows">
            <ArrowLeft className="h-4 w-4" />
          </Link>
        </Button>
        <div className="flex items-center gap-3 flex-1">
          <div className="rounded-md bg-muted p-2">
            <Icon className="h-5 w-5 text-muted-foreground" />
          </div>
          <div>
            <h1 className="text-heading-1">{title}</h1>
            <p className="text-xs text-muted-foreground">
              {formatTimestamp(run.createdAt)}
            </p>
          </div>
        </div>
      </div>

      {/* All dynamic content handled by client component */}
      <WorkflowRunLive
        initialRun={withoutWaitingStart(withoutStoredStop(run))}
        initialAgentThread={resolveWorkflowRunAgentThread(run)}
        subjects={subjects}
        contactsCreated={countContactsByCreatedWorkflowRun(id)}
        orgsCreated={countOrgsByCreatedWorkflowRun(id)}
        initialProposalSummary={summarizeWorkflowRunProposals(id)}
        initialContinuation={readContinuation(run)}
        initialNavigationDenials={resolveRunNavigationDenials(run)}
        nextSteps={nextSteps ? <WorkflowRunNextSteps view={nextSteps} /> : null}
        nextStepsStamp={nextSteps?.stamp ?? null}
        privateEntries={nextSteps?.privateEntries}
        sharedEntries={nextSteps?.sharedEntries}
      />
      <WorkflowRunCandidates candidates={snowballCandidates} />
    </div>
  );
}
