import { ExternalLink } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { resolveTargetById } from "@/lib/db/queries/platform-targets";
import { readRepostOf } from "@/lib/writing/repost-source";

/** Whose post a LinkedIn repost repeats, and the profile it is for (#563). Nothing for other drafts. */
export function RepostSourceCard({ writing }: { writing: unknown }) {
  const repostOf = readRepostOf(writing);
  if (!repostOf) return null;
  const { targetId } = writing as { targetId?: unknown };
  const profile = typeof targetId === "string" ? resolveTargetById(targetId)?.name : null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Repost of</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <blockquote className="space-y-1 border-l-2 pl-3">
          <p className="break-words font-medium">{repostOf.author}</p>
          <p className="break-words text-muted-foreground">
            {repostOf.opening ? `“${repostOf.opening}”` : "This post has no text."}
          </p>
        </blockquote>
        <p className="text-muted-foreground">
          Author and first words are as the agent read them. Open the post to check that it is the right one.
        </p>
        <a
          href={repostOf.url}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 underline underline-offset-4"
        >
          <ExternalLink className="h-4 w-4" aria-hidden />
          Open the post on LinkedIn
        </a>
        {profile && <p className="break-words">Repost as {profile}</p>}
        <p className="text-muted-foreground">
          Signals doesn’t post reposts on LinkedIn yet. Once this one is approved, copy your text and repost it on LinkedIn yourself.
        </p>
      </CardContent>
    </Card>
  );
}
