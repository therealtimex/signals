import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import type { CheckFinding, CheckState } from "@/lib/platforms/x/post-compare";
import type { PostCheck, PostNumber } from "@/lib/publish/check-published-post";
import { CheckPostButton } from "./check-post-button";

const STATES: Record<CheckState, { label: string; variant: "success" | "danger" | "neutral" }> = {
  right: { label: "Right", variant: "success" },
  not_right: { label: "Not right", variant: "danger" },
  not_checked: { label: "Not checked", variant: "neutral" },
};

const FINDINGS = [
  ["live", "On X"],
  ["text", "Text"],
  ["media", "Picture or video"],
  ["links", "Links"],
] as const;

const NUMBER_LABELS: Record<PostNumber, string> = {
  likes: "Likes",
  replies: "Replies",
  reposts: "Reposts",
  quotes: "Quotes",
  bookmarks: "Bookmarks",
  views: "Views",
};

const EARLIER_CHECKS = 5;

function Finding({ label, finding }: { label: string; finding: CheckFinding }) {
  const state = STATES[finding.state];
  return (
    <div className="grid gap-1 border-b py-2 last:border-b-0 sm:grid-cols-[8rem_1fr] sm:gap-3">
      <dt className="text-sm font-medium">{label}</dt>
      <dd className="space-y-1 text-sm">
        <Badge variant={state.variant}>{state.label}</Badge>
        <p className="text-muted-foreground [overflow-wrap:anywhere]">{finding.detail}</p>
      </dd>
    </div>
  );
}

function CheckResult({ check }: { check: PostCheck }) {
  return (
    <div className="space-y-3">
      <dl>
        {FINDINGS.map(([key, label]) => (
          <Finding key={key} label={label} finding={check[key]} />
        ))}
      </dl>
      {check.linkTargets.length > 0 && (
        <div className="space-y-1 text-sm">
          <h4 className="font-medium">Where the links go</h4>
          <ul className="space-y-1 text-muted-foreground [overflow-wrap:anywhere]">
            {[...new Map(check.linkTargets.map((link) => [link.url, link])).values()].map((link) => (
              <li key={link.url}>
                {link.url}
                {link.endsAt && ` → ${link.endsAt}`}
              </li>
            ))}
          </ul>
        </div>
      )}
      {check.numbers && (
        <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-3">
          {(Object.keys(NUMBER_LABELS) as PostNumber[]).map((name) => (
            <div key={name}>
              <dt className="text-muted-foreground">{NUMBER_LABELS[name]}</dt>
              <dd className={check.numbers![name] === null ? "text-muted-foreground" : "font-medium tabular-nums"}>
                {check.numbers![name]?.toLocaleString("en-US") ?? "Not reported by X"}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {check.note && <p className="text-sm text-muted-foreground">{check.note}</p>}
    </div>
  );
}

function outcome(check: PostCheck): string {
  if (!check.read) return check.live.detail;
  const wrong = FINDINGS.filter(([key]) => check[key].state === "not_right").map(([, label]) => label);
  return wrong.length ? `Not right: ${wrong.join(", ")}` : "Nothing wrong found";
}

interface PostCheckPanelProps {
  contentItemId: string;
  platformPostId: string;
  /** The publishing profile, shown when the item has more than one post on X. */
  title: string;
  /** Newest first. */
  checks: PostCheck[];
  formatDate: (unix: number) => string;
}

/** The last check of a published X post, and the button that starts another. */
export function PostCheckPanel({
  contentItemId,
  platformPostId,
  title,
  checks,
  formatDate,
}: PostCheckPanelProps) {
  const [last, ...earlier] = checks;
  return (
    <Card>
      <CardContent className="space-y-4 pt-6">
        <div className="space-y-1">
          <h3 className="text-sm font-medium">{title}</h3>
          <p className="text-sm text-muted-foreground">
            Compares the post on X with what was sent and reads its numbers. Each check reads one post
            with the connected X account.
          </p>
        </div>
        <CheckPostButton contentItemId={contentItemId} platformPostId={platformPostId} />
        {last ? (
          <div className="space-y-2 border-t pt-4">
            <p className="text-xs text-muted-foreground">Checked {formatDate(last.checkedAt)}</p>
            <CheckResult check={last} />
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">Not checked yet.</p>
        )}
        {earlier.length > 0 && (
          <details className="border-t pt-3 text-sm">
            <summary className="cursor-pointer font-medium">Earlier checks ({earlier.length})</summary>
            <ul className="mt-2 space-y-2 text-muted-foreground">
              {earlier.slice(0, EARLIER_CHECKS).map((check, index) => (
                <li key={`${check.checkedAt}-${earlier.length - index}`} className="[overflow-wrap:anywhere]">
                  {formatDate(check.checkedAt)}: {outcome(check)}
                </li>
              ))}
              {earlier.length > EARLIER_CHECKS && <li>Only the last {EARLIER_CHECKS} are shown.</li>}
            </ul>
          </details>
        )}
      </CardContent>
    </Card>
  );
}
