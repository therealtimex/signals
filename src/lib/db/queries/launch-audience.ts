import { inArray } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { niches } from "@/lib/db/schema";
import { getNicheById } from "@/lib/db/queries/niches";
import { DEFAULT_SAMPLE_SIZE, listPopulationContactIds } from "@/lib/db/queries/simulations";
import { parseAudienceSpec } from "@/lib/launches-display";

/** For the user's own pages only: it names private niches too, so no API or tool may answer with it. */
export type AudienceNiche = {
  id: string;
  /** Null when there is no niche with this ID, or no longer. */
  name: string | null;
  isPrivate: boolean;
  closed: "merged" | "archived" | null;
};

export type NicheAudience = {
  niches: AudienceNiche[];
  /** Null when the stored audience sets none. */
  sampleSize: number | null;
};

export type LaunchAudience = NicheAudience & {
  /** The people a simulation would choose from now. */
  peopleCount: number;
  /** The most people a simulation takes. */
  sampleLimit: number;
};

export type NewLaunchAudience = { nicheId: string; name: string; peopleCount: number };

/** Only an audience of niches and nothing else can be said in words; null for every other one. */
function readNicheIds(raw: string | null | undefined): { nicheIds: string[]; sampleSize: number | null } | null {
  const { nicheIds, sampleSize = null, ...others } = parseAudienceSpec(raw);
  if (Object.keys(others).length > 0) return null;
  if (!Array.isArray(nicheIds) || nicheIds.length === 0) return null;
  if (!nicheIds.every((id): id is string => typeof id === "string" && id !== "")) return null;
  if (sampleSize === null) return { nicheIds: [...new Set(nicheIds)], sampleSize };
  if (typeof sampleSize !== "number" || !Number.isInteger(sampleSize) || sampleSize < 1) return null;
  return { nicheIds: [...new Set(nicheIds)], sampleSize };
}

function describeNiches(nicheIds: string[]): AudienceNiche[] {
  const rows = db.select().from(niches).where(inArray(niches.id, nicheIds)).all();
  const byId = new Map(rows.map((row) => [row.id, row]));
  return nicheIds.map((id) => {
    const niche = byId.get(id);
    return {
      id,
      name: niche?.name ?? null,
      isPrivate: niche?.scope === "local_only",
      closed: niche?.status === "merged" || niche?.status === "archived" ? niche.status : null,
    };
  });
}

/** The niches of a stored audience, with the names they have today. */
export function describeNicheAudience(raw: string | null | undefined): NicheAudience | null {
  const audience = readNicheIds(raw);
  return audience && { niches: describeNiches(audience.nicheIds), sampleSize: audience.sampleSize };
}

/** The audience of a launch. It follows its niches, so the count is the one of this moment. */
export function describeLaunchAudience(raw: string | null | undefined): LaunchAudience | null {
  const audience = readNicheIds(raw);
  return (
    audience && {
      niches: describeNiches(audience.nicheIds),
      sampleSize: audience.sampleSize,
      peopleCount: listPopulationContactIds({ nicheIds: audience.nicheIds }).length,
      sampleLimit: audience.sampleSize ?? DEFAULT_SAMPLE_SIZE,
    }
  );
}

/** A niche a new launch can be made for: the ones the Explore map shows. */
export function getNewLaunchAudience(nicheId: string): NewLaunchAudience | null {
  const niche = getNicheById(nicheId);
  if (!niche || niche.scope !== "shared" || niche.status === "merged" || niche.status === "archived") return null;
  return {
    nicheId: niche.id,
    name: niche.name,
    peopleCount: listPopulationContactIds({ nicheIds: [niche.id] }).length,
  };
}
