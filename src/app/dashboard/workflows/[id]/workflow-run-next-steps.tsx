import type { ReactNode } from "react";
import Link from "next/link";
import { Info } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import type { CompletionCardStep } from "@/lib/workflows/completion-card-step";
import type { NurtureDecision } from "@/lib/workflows/nurture-decisions";
import {
  NURTURE_NO_REMINDER,
  NURTURE_STEP_LABELS,
  NURTURE_WAIT_COUNTS,
  NURTURE_WAIT_LABEL,
  describeLookAgainDate,
  describeRuledOut,
  describeUnclearAnswer,
  formatNurtureDate,
  formatNurtureDateTime,
  formatWaitDays,
  nurtureTouchLabel,
  type NurtureObservedFact,
  type NurtureRuledOutCode,
} from "@/lib/workflows/nurture-next-step";
import type { NurtureNextStepRow, NurtureNextStepsView, NurtureReport } from "@/lib/workflows/nurture-next-steps-view";

export const PRIVATE_ENTRY_FOLLOW_UP = "The agent may not know about it: Signals leaves private entries out of what it tells the agent about the next step.";

const PLATFORM_NAMES: Record<string, string> = {
  x: "X", linkedin: "LinkedIn", facebook: "Facebook", gmail: "Gmail", instagram: "Instagram", threads: "Threads",
  youtube: "YouTube", tiktok: "TikTok", whatsapp: "WhatsApp", telegram: "Telegram", bluesky: "Bluesky", substack: "Substack",
};

const OBSERVED_LABELS: Record<NurtureObservedFact, string> = {
  last_outbound_touch: "Last contact from you",
  reply_yes: "They answered",
  reply_no: "No answer in the conversation",
  connected: "You are connected",
  follows_us: "They follow you",
  conversation_public: "A public conversation",
  conversation_private: "A private conversation",
  conversation_elsewhere: "A conversation on another channel",
};

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-1 sm:grid-cols-[10rem_1fr] sm:gap-3">
      <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words text-sm">{children}</dd>
    </div>
  );
}

function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function touchText(touch: { type: string | null; platform: string | null; at: number }): string {
  const what = touch.type ? capitalized(nurtureTouchLabel(touch.type)) : "Contact";
  const where = touch.platform ? ` on ${PLATFORM_NAMES[touch.platform] ?? touch.platform}` : "";
  return `${what}${where}, ${formatNurtureDate(touch.at)}`;
}

function sourceNote(source: "record" | "agent" | null): string {
  return source === "agent" ? " (reported by the agent)" : "";
}

function answerText(facts: NurtureDecision["facts"]): string {
  if (facts.reply === "yes") return `Yes${sourceNote(facts.replySource)}`;
  if (facts.reply === "no") return `No${sourceNote(facts.replySource)}`;
  if (facts.answerUnclear) return `Not clear. ${describeUnclearAnswer(facts.answerUnclear)}`;
  return "Unknown. No later answer was recorded as shared or reported by the agent.";
}

function lookAgainText(decision: NurtureDecision): string | null {
  const from = decision.lookAgainAt === null
    ? null
    : `From ${describeLookAgainDate(decision.lookAgainAt, decision.review)}`;
  if (!decision.lookAgainWhen) return from && `${from}.`;
  return from
    ? `${from}, or when this happens: ${decision.lookAgainWhen}`
    : `When this happens: ${decision.lookAgainWhen}`;
}

function Facts({ facts }: { facts: NurtureDecision["facts"] }) {
  return (
    <>
      <Row label="Last contact from you">
        {facts.lastTouch
          ? `${touchText(facts.lastTouch)}${sourceNote(facts.lastTouch.source)}`
          : "None saved as shared or reported by the agent"}
      </Row>
      {facts.lastInbound ? <Row label="Last contact from them">{touchText(facts.lastInbound)}</Row> : null}
      {facts.lastTouch ? <Row label="Answered since">{answerText(facts)}</Row> : null}
      {facts.platform === "linkedin" ? (
        <Row label="Connected">
          {facts.connection === "connected" ? `Yes${sourceNote(facts.connectionSource)}` : "Unknown"}
        </Row>
      ) : null}
      {facts.followsUs === "yes" ? <Row label="Follows you">{`Yes${sourceNote(facts.followsUsSource)}`}</Row> : null}
      <Row label={NURTURE_WAIT_LABEL}>
        {facts.waitUntil === null
          ? formatWaitDays(facts.waitDays)
          : `${formatWaitDays(facts.waitDays)}, until ${formatNurtureDate(facts.waitUntil)}`}
      </Row>
    </>
  );
}

function Decision({ decision, drafts }: { decision: NurtureDecision; drafts: number }) {
  const lookAgain = lookAgainText(decision);
  const { facts } = decision;
  // One line per reason: the waiting time alone rules out three steps.
  const ruledOut = new Map<NurtureRuledOutCode, string>();
  for (const { step, code } of decision.ruledOut) {
    const steps = ruledOut.get(code);
    ruledOut.set(code, steps ? `${steps}, ${NURTURE_STEP_LABELS[step]}` : NURTURE_STEP_LABELS[step]);
  }
  return (
    <>
      {decision.step === "wait" && drafts > 0 ? (
        <p className="text-sm" data-testid="next-step-draft-despite-wait">
          {`The decision is to wait, and there ${drafts === 1 ? "is a draft" : `are ${drafts} drafts`} for this contact under Proposals.`}
        </p>
      ) : null}
      {decision.step !== "wait" && decision.surface === null && drafts === 0 ? (
        <p className="text-sm">Signals can&apos;t hold a draft for this step. It is yours to do, if you agree.</p>
      ) : null}
      <dl className="space-y-2">
        <Row label="Decided">
          {formatNurtureDateTime(decision.recordedAt)}{" "}
          <span className="text-muted-foreground">What stands below was known then.</span>
        </Row>
        <Row label="Reason">{decision.reason}</Row>
        {lookAgain ? (
          <Row label="Look again">
            {lookAgain}{" "}
            <span className="text-muted-foreground">
              {NURTURE_NO_REMINDER}
            </span>
          </Row>
        ) : null}
        <Facts facts={facts} />
        {decision.alternatives.length ? (
          <Row label="Also considered">
            <ul className="space-y-1">
              {decision.alternatives.map(({ step, reason }) => (
                <li key={`${step}:${reason}`}>
                  <span className="font-medium">{`${NURTURE_STEP_LABELS[step]}: `}</span>
                  {reason}
                </li>
              ))}
            </ul>
          </Row>
        ) : null}
        {ruledOut.size ? (
          <Row label="Ruled out by Signals">
            <ul className="space-y-1">
              {Array.from(ruledOut, ([code, steps]) => (
                <li key={code}>
                  <span className="font-medium">{`${steps}: `}</span>
                  {describeRuledOut(code, facts)}
                </li>
              ))}
            </ul>
          </Row>
        ) : null}
        {decision.evidence.length ? (
          <Row label="Based on">
            <ul className="space-y-1">
              {decision.evidence.map((entry) => (
                <li key={entry.kind === "url" ? `${entry.url}:${entry.note}` : entry.interactionId} className="break-words">
                  {entry.kind === "url" ? entry.url : `${entry.proposal ? "Proposed: " : ""}${touchText({ ...entry, at: entry.occurredAt })}`}
                  {entry.note ? ` — ${entry.note}` : ""}
                </li>
              ))}
            </ul>
          </Row>
        ) : null}
        {decision.observed.length ? (
          <Row label="Reported by the agent">
            <ul className="space-y-1">
              {decision.observed.map((entry) => (
                <li key={`${entry.fact}:${entry.at}:${entry.basis}`}>
                  <span className="font-medium">
                    {`${OBSERVED_LABELS[entry.fact]}${entry.at === null ? "" : `, ${formatNurtureDate(entry.at)}`}: `}
                  </span>
                  {entry.basis}
                </li>
              ))}
            </ul>
          </Row>
        ) : null}
      </dl>
    </>
  );
}

function Hint({ testId, children }: { testId: string; children: string }) {
  return (
    <p className="flex items-start gap-2 rounded-md border p-3 text-sm" data-testid={testId}>
      <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}

function NextStepCard({ row }: { row: NurtureNextStepRow }) {
  return (
    <Card className="gap-3 p-4" data-testid="next-step-card" data-contact-id={row.contactId}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        {row.href
          ? <Link href={row.href} className="min-w-0 break-words font-medium hover:underline">{row.name}</Link>
          : <p className="font-medium">{row.name}</p>}
        {row.decision ? <Badge variant="secondary">{NURTURE_STEP_LABELS[row.decision.step]}</Badge> : null}
      </div>
      {row.privateEntry ? (
        <Hint testId="next-step-private-entry">{`${row.privateEntry} ${PRIVATE_ENTRY_FOLLOW_UP}`}</Hint>
      ) : null}
      {row.sharedEntry ? <Hint testId="next-step-shared-entry">{row.sharedEntry}</Hint> : null}
      {row.decision
        ? <Decision decision={row.decision} drafts={row.drafts} />
        : <p className="text-sm text-muted-foreground">No decision was recorded for this contact.</p>}
    </Card>
  );
}

/** Whether the report of the run reached a thread (#553). */
function reportText(report: NurtureReport): string {
  if (report.sent) {
    // A report that didn't arrive says nothing that could be out of date.
    const isOutOfDate = report.isRunChangedSince && report.step.state !== "refused";
    return `${sentReportText(report.step)}${isOutOfDate ? " The state of the run has changed since then, and no other report follows." : ""}`;
  }
  switch (report.why) {
    case "not_handed_over":
      return "Signals sent no report: the run failed before it was handed to an agent.";
    case "no_thread":
      return "Signals sent no report: no thread is recorded for this run.";
    case "unknown":
      return "No report is recorded for this run.";
  }
}

function sentReportText({ kind, thread, state }: CompletionCardStep): string {
  const report = kind === "correction" ? "corrected report" : "report";
  const where = thread === "reply_thread" ? "the thread that this run was started from" : "the thread of this run";
  if (state === "posted") return `Signals put a short ${report} into ${where}.`;
  return state === "refused"
    ? `Signals couldn't put its ${report} into ${where}. It is in no other thread.`
    : `It isn't known whether the ${report} from Signals reached ${where}. Signals doesn't send it again.`;
}

/** What the run decided to do next with each contact, and why (#550). Rendered on the server. */
export function WorkflowRunNextSteps({ view }: { view: NurtureNextStepsView }) {
  return (
    <section className="space-y-3" data-testid="workflow-run-next-steps">
      <h2 className="text-sm font-medium">Next step</h2>
      {view.rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {view.finished ? "No decision about the next step was recorded for this run." : "No decision recorded yet."}
        </p>
      ) : (
        <>
          <p className="text-xs text-muted-foreground">{`${NURTURE_WAIT_LABEL}: ${NURTURE_WAIT_COUNTS}`}</p>
          {view.rows.map((row) => <NextStepCard key={row.contactId} row={row} />)}
        </>
      )}
      {view.report ? (
        <p className="text-xs text-muted-foreground" data-testid="run-report-state">{reportText(view.report)}</p>
      ) : null}
    </section>
  );
}
