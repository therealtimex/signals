import { and, asc, eq, gt } from "drizzle-orm";
import { db, sqlite } from "@/lib/db/client";
import { contactPersonas } from "@/lib/db/schema";
import {
  PERSONA_INTEREST_BACKFILL_SOURCE,
  projectPersonaInterestsToNiches,
} from "@/lib/db/queries/persona-niches";

/** Graduate persona interests JSON into niches + belongs_to_niche edges. */
export function backfillNichesFromInterests(): { nichesCreated: number; edgesUpserted: number } {
  const personas = db
    .select()
    .from(contactPersonas)
    .where(eq(contactPersonas.status, "active"))
    .all();

  let nichesCreated = 0;
  let edgesUpserted = 0;

  for (const persona of personas) {
    const result = projectPersonaInterestsToNiches(persona, PERSONA_INTEREST_BACKFILL_SOURCE);
    nichesCreated += result.nichesCreated;
    edgesUpserted += result.edgesUpserted;
  }

  return { nichesCreated, edgesUpserted };
}

export async function backfillNichesFromInterestsAtBoot(): Promise<{ nichesCreated: number; edgesUpserted: number }> {
  let nichesCreated = 0;
  let edgesUpserted = 0;
  let cursor = "";
  for (;;) {
    const personas = db.select().from(contactPersonas)
      .where(and(eq(contactPersonas.status, "active"), gt(contactPersonas.id, cursor)))
      .orderBy(asc(contactPersonas.id)).limit(25).all();
    if (!personas.length) break;
    sqlite.transaction(() => {
      for (const persona of personas) {
        const result = projectPersonaInterestsToNiches(persona, PERSONA_INTEREST_BACKFILL_SOURCE);
        nichesCreated += result.nichesCreated;
        edgesUpserted += result.edgesUpserted;
        cursor = persona.id;
      }
    })();
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  return { nichesCreated, edgesUpserted };
}
