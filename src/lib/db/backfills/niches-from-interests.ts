import { and, eq, sql } from "drizzle-orm";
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
  // Page in insertion order, as the synchronous path reads: the first persona to name a niche
  // decides that niche's name and scope, so any other order could change what is private.
  const rowid = sql<number>`contact_personas.rowid`;
  let cursor = 0;
  for (;;) {
    const personas = db.select({ rowid, persona: contactPersonas }).from(contactPersonas)
      .where(and(eq(contactPersonas.status, "active"), sql`${rowid} > ${cursor}`))
      .orderBy(rowid).limit(25).all();
    if (!personas.length) break;
    // One persona that can't be projected stops this step, as on the synchronous path. The ones
    // before it are kept: its own savepoint is undone, not the page.
    const failure = sqlite.transaction((): { error: unknown } | null => {
      for (const row of personas) {
        let result: { nichesCreated: number; edgesUpserted: number };
        try {
          result = sqlite.transaction(() =>
            projectPersonaInterestsToNiches(row.persona, PERSONA_INTEREST_BACKFILL_SOURCE))();
        } catch (error) {
          return { error };
        }
        nichesCreated += result.nichesCreated;
        edgesUpserted += result.edgesUpserted;
        cursor = row.rowid;
      }
      return null;
    })();
    if (failure) throw failure.error;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  return { nichesCreated, edgesUpserted };
}
