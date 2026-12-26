import { useId } from "react";
import { formatRelativeGeneratedAt } from "@/components/explore/explore-format";
import {
  formatDay,
  SOURCE_KIND_LABELS,
  staleReasons,
  STEP_ACTION_LABELS,
  webLink,
  type RunbookContent,
  type RunbookRead,
} from "@/components/explore/explore-runbook-format";
import { SourceLink } from "@/components/explore/explore-source-link";
import { WebText } from "@/components/explore/explore-web-text";

/** The plan and its sources. All of its text comes from web pages, so it is only shown through `WebText`. */
export function ExploreRunbookDetails({ read, content }: { read: RunbookRead; content: RunbookContent }) {
  const id = useId();
  const sourceId = (hookId: string) => `${id}-${hookId}`;
  const channelLink = webLink(content.channelHandleOrUrl);
  return (
    <div className="space-y-4 text-xs leading-relaxed [overflow-wrap:anywhere]">
      <div className="space-y-1 text-muted-foreground">
        <p>
          Researched {formatRelativeGeneratedAt(content.generatedAt)} · {read.freshness === "expired" ? "expired" : "expires"}{" "}
          {formatDay(content.expiresAt)} · confidence {(content.confidence * 100).toFixed(0)}%
        </p>
        {read.freshness === "fresh" ? null : <p className="text-foreground">{staleReasons(read.reasons)}</p>}
        {read.private ? (
          <p>
            Only shown to you here. Agent tools and tasks don&apos;t get its text. If you dispatch with it, the agent is
            told to keep a draft that uses it private, and to ask you before it uses one of its sources.
          </p>
        ) : null}
        {content.liveHooks.length === 0 ? (
          <p className="text-foreground">
            The research found nothing recent, so this plan is cautious: check the channel first.
          </p>
        ) : null}
      </div>

      <div className="space-y-1">
        <h4 className="text-sm font-medium">
          <WebText value={content.headline} max={200} />
        </h4>
        <p className="whitespace-pre-line text-muted-foreground">
          <WebText value={content.strategy} max={2_000} />
        </p>
      </div>

      <div className="space-y-1">
        <h4 className="font-medium">Channel</h4>
        <p className="text-muted-foreground">
          <WebText value={content.recommendedChannel} max={40} />
          {content.channelHandleOrUrl ? (
            <>
              {" · "}
              {channelLink ? (
                <SourceLink link={channelLink}>{channelLink.host}</SourceLink>
              ) : (
                <WebText value={content.channelHandleOrUrl} max={80} />
              )}
            </>
          ) : null}
        </p>
        {content.channelRationale ? (
          <p className="text-muted-foreground">
            <WebText value={content.channelRationale} max={600} />
          </p>
        ) : null}
      </div>

      <div className="space-y-2">
        <h4 className="font-medium">Steps</h4>
        <ol className="space-y-2">
          {content.steps.map((step) => {
            const source = content.liveHooks.findIndex((hook) => hook.id === step.hookRef);
            return (
              <li key={step.order} className="space-y-1 rounded-md bg-muted/40 px-3 py-2">
                <p className="font-medium">
                  {step.order}. {STEP_ACTION_LABELS[step.actionType]}
                  <span className="font-normal text-muted-foreground">
                    {" · "}
                    <WebText value={step.channel} max={40} />
                  </span>
                </p>
                <p>
                  <WebText value={step.instruction} max={600} />
                </p>
                {step.angleGuidance ? (
                  <p className="text-muted-foreground">
                    Angle: <WebText value={step.angleGuidance} max={600} />
                  </p>
                ) : null}
                {source >= 0 ? (
                  <button
                    type="button"
                    className="text-left text-primary underline-offset-4 hover:underline focus-visible:underline"
                    onClick={() => document.getElementById(sourceId(content.liveHooks[source].id))?.focus()}
                  >
                    Uses source {source + 1}: <WebText value={content.liveHooks[source].title} max={80} />
                  </button>
                ) : null}
              </li>
            );
          })}
        </ol>
      </div>

      {content.liveHooks.length > 0 ? (
        <div className="space-y-2">
          <h4 className="font-medium">Sources</h4>
          <ol className="space-y-2">
            {content.liveHooks.map((hook, index) => {
              const link = webLink(hook.url);
              return (
                <li
                  key={hook.id}
                  id={sourceId(hook.id)}
                  tabIndex={-1}
                  className="space-y-1 rounded-md border px-3 py-2 outline-none focus:ring-2 focus:ring-ring/50"
                >
                  <p className="font-medium">
                    {index + 1}.{" "}
                    {link ? (
                      <SourceLink link={link}>
                        <WebText value={hook.title} max={160} />
                      </SourceLink>
                    ) : (
                      <WebText value={hook.title} max={160} />
                    )}
                  </p>
                  <p className="text-muted-foreground">
                    {SOURCE_KIND_LABELS[hook.kind]} · {link ? link.host : "no safe link"} ·{" "}
                    {hook.publishedAt ? `published ${formatDay(hook.publishedAt)}` : `seen ${formatDay(hook.observedAt)}`}
                  </p>
                  <p className="text-muted-foreground">
                    “<WebText value={hook.excerpt} max={300} />”
                  </p>
                  <p>
                    <WebText value={hook.whyItMatters} max={300} />
                  </p>
                </li>
              );
            })}
          </ol>
        </div>
      ) : null}
    </div>
  );
}
