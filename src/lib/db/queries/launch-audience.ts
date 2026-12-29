import { inArray } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { niches } from "@/lib/db/schema";
import { getNicheById } from "@/lib/db/queries/niches";
import {
  DEFAULT_SAMPLE_SIZE,
  findNamedContacts,
  listLaunchAudienceContactIds,
  type NamedContact,
} from "@/lib/db/queries/simulations";
import { parseAudienceSpec } from "@/lib/launches-display";

/** For the user's own pages only: it names private niches too, so no API or tool may answer with it. */
export type AudienceNiche = {
  id: string;
  /** Null when there is no niche with this ID, or no longer. */
  name: string | null;
  isPrivate: boolean;
  closed: "merged" | "archived" | null;
};

/** An audience is said in words when it is one of niches or one of contacts that it names one by one. */
export type AudienceInWords = {
  /** Empty when the audience names contacts. */
  niches: AudienceNiche[];
  /** How many contacts are stored, each ID once. Null when the audience is one of niches. */
  namedCount: number | null;
  /** Null when the stored audience sets none. */
  sampleSize: number | null;
};

export type LaunchAudience = AudienceInWords & {
  /** The named contacts as they are today, and how many no longer exist. Null for niches. */
  named: { contacts: NamedContact[]; missing: number } | null;
  /** The people a simulation would choose from now. */
  peopleCount: number;
  /** The most people a simulation takes. */
  sampleLimit: number;
};

export type NewNicheAudience = { nicheId: string; name: string; peopleCount: number };
export type NewNamedAudience = { contactIds: string[]; peopleCount: number; sampleLimit: number };
export type NewLaunchAudience = NewNicheAudience | NewNamedAudience;

type StoredAudience = { kind: "nicheIds" | "contactIds"; ids: string[]; sampleSize: number | null };

/** Only an audience of niches or of contacts, and nothing else, can be said in words; null for every other one. */
function readAudience(raw: string | null | undefined): StoredAudience | null {
  const { sampleSize = null, ...others } = parseAudienceSpec(raw);
  const [[kind, ids] = [], ...more] = Object.entries(others);
  if ((kind !== "nicheIds" && kind !== "contactIds") || more.length > 0) return null;
  if (!Array.isArray(ids) || ids.length === 0) return null;
  if (!ids.every((id): id is string => typeof id === "string" && id !== "")) return null;
  if (sampleSize === null) return { kind, ids: [...new Set(ids)], sampleSize };
  if (typeof sampleSize !== "number" || !Number.isInteger(sampleSize) || sampleSize < 1) return null;
  return { kind, ids: [...new Set(ids)], sampleSize };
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

function inWords({ kind, ids, sampleSize }: StoredAudience): AudienceInWords {
  return kind === "nicheIds"
    ? { niches: describeNiches(ids), namedCount: null, sampleSize }
    : { niches: [], namedCount: ids.length, sampleSize };
}

/** The stored audience of a run, its niches with the names they have today. */
export function describeAudience(raw: string | null | undefined): AudienceInWords | null {
  const audience = readAudience(raw);
  return audience && inWords(audience);
}

/** The audience of a launch. It follows its niches and contacts, so the count is the one of this moment. */
export function describeLaunchAudience(raw: string | null | undefined): LaunchAudience | null {
  const audience = readAudience(raw);
  return (
    audience && {
      ...inWords(audience),
      named: audience.kind === "contactIds" ? findNamedContacts(audience.ids) : null,
      peopleCount: listLaunchAudienceContactIds(raw).length,
      sampleLimit: audience.sampleSize ?? DEFAULT_SAMPLE_SIZE,
    }
  );
}

/** The people that a launch for these contacts would have now, counted as its page and a simulation do. */
export function countNamedAudience(contactIds: string[]): { peopleCount: number; sampleLimit: number } {
  return {
    peopleCount: listLaunchAudienceContactIds(JSON.stringify({ contactIds })).length,
    sampleLimit: DEFAULT_SAMPLE_SIZE,
  };
}

/** A niche a new launch can be made for: the ones the Explore map shows. */
export function getNewLaunchAudience(nicheId: string): NewNicheAudience | null {
  const niche = getNicheById(nicheId);
  if (!niche || niche.scope !== "shared" || niche.status === "merged" || niche.status === "archived") return null;
  return {
    nicheId: niche.id,
    name: niche.name,
    peopleCount: listLaunchAudienceContactIds(JSON.stringify({ nicheIds: [niche.id] })).length,
  };
}
