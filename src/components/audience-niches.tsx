import type { AudienceNiche } from "@/lib/db/queries/launch-audience";
import { Badge } from "@/components/ui/badge";

/** The niches of an audience by name, with what has become of them. */
export function AudienceNiches({ niches }: { niches: AudienceNiche[] }) {
  return (
    <ul className="space-y-1">
      {niches.map((niche) => (
        <li key={niche.id} className="flex flex-wrap items-center gap-2">
          <span className="min-w-0 font-medium break-words">{niche.name ?? "Unknown niche"}</span>
          {niche.name === null && (
            <code className="min-w-0 rounded bg-muted px-1.5 py-0.5 text-xs break-all">{niche.id}</code>
          )}
          {niche.isPrivate && <Badge variant="outline">Private</Badge>}
          {niche.closed && (
            <Badge variant="outline">{niche.closed === "merged" ? "Merged" : "Archived"}</Badge>
          )}
        </li>
      ))}
    </ul>
  );
}
