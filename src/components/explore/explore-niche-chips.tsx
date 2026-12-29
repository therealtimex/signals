import Link from "next/link";
import type { ContactExploreNiche } from "@/lib/db/queries/contact-explore";
import { nichePageHref } from "@/lib/niches/niche-page";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

type ExploreNicheChipsProps = {
  niches: ContactExploreNiche[];
};

export function ExploreNicheChips({ niches }: ExploreNicheChipsProps) {
  if (niches.length === 0) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Niches</CardTitle>
      </CardHeader>
      <CardContent>
        <div className="flex flex-wrap gap-2">
          {niches.map((niche) => (
            <Link
              key={niche.id}
              href={nichePageHref(niche.id)}
              prefetch={false}
              className="inline-flex items-center gap-1 rounded-full border px-3 py-1 text-sm hover:bg-muted"
            >
              <span>{niche.name}</span>
              {niche.weight != null && (
                <span className="text-xs text-muted-foreground">
                  {(niche.weight * 100).toFixed(0)}%
                </span>
              )}
            </Link>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}
