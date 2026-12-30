import { and, eq, or, desc, count, sql, SQL } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import { graphEdges, niches } from "@/lib/db/schema";
import { nicheSlugFromName } from "@/lib/db/niche-slug";
import { fillPrivateEntry } from "@/lib/db/queries/private-entries";
import { foldSearchNeedle, SEARCH_FOLD_SQL_FUNCTION } from "@/lib/db/search-fold";
import type { Niche, PaginatedResult } from "@/lib/db/types";

export type NicheWithMemberCount = Niche & { memberCount: number };

/** Escape `\`, `%` and `_` so a literal can sit inside a `LIKE … ESCAPE '\'` pattern. */
function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

export function listNiches(opts?: {
  id?: string;
  search?: string;
  status?: Niche["status"];
  page?: number;
  pageSize?: number;
  includeLocalOnly?: boolean;
}): PaginatedResult<NicheWithMemberCount> {
  const page = opts?.page ?? 1;
  const pageSize = opts?.pageSize ?? 20;
  const conditions: SQL[] = [];

  if (!opts?.includeLocalOnly) {
    conditions.push(eq(niches.scope, "shared"));
  }
  if (opts?.id) {
    conditions.push(eq(niches.id, opts.id));
  }
  if (opts?.status) {
    conditions.push(eq(niches.status, opts.status));
  }
  const search = opts?.search?.trim();
  if (search) {
    // The name, or the slug a caller may know the niche by (#583). `search` is a literal
    // substring: `%`, `_` and the escape character are escaped, so they match only themselves.
    // Both sides are folded (`foldForSearch`), because SQLite's LIKE folds only ASCII. A search
    // that folds to blank (only ʻokina) matches nothing, not every niche.
    const needle = foldSearchNeedle(search);
    if (needle === null) {
      conditions.push(sql`0`);
    } else {
      const pattern = `%${escapeLikePattern(needle)}%`;
      const fold = sql.raw(SEARCH_FOLD_SQL_FUNCTION);
      conditions.push(
        or(
          sql`${fold}(${niches.name}) LIKE ${pattern} ESCAPE '\\'`,
          sql`${fold}(${niches.slug}) LIKE ${pattern} ESCAPE '\\'`,
        )!,
      );
    }
  }

  const where = conditions.length ? and(...conditions) : undefined;
  const total = db.select({ value: count() }).from(niches).where(where).get()?.value ?? 0;

  const rows = db
    .select()
    .from(niches)
    .where(where)
    .orderBy(desc(niches.updatedAt))
    .limit(pageSize)
    .offset((page - 1) * pageSize)
    .all();

  const data = rows.map((niche) => ({
    ...niche,
    memberCount: countNicheMembers(niche.id, {
      includeLocalOnly: opts?.includeLocalOnly,
    }),
  }));

  return { data, total };
}

/** The active shared niches by name, to choose one. */
export function listNicheChoices(): { id: string; name: string }[] {
  return db.select({ id: niches.id, name: niches.name }).from(niches)
    .where(and(eq(niches.scope, "shared"), eq(niches.status, "active"))).all()
    .sort((a, b) => a.name.localeCompare(b.name, "en"));
}

export function getNicheById(id: string): Niche | undefined {
  return db.select().from(niches).where(eq(niches.id, id)).get();
}

export function getNicheBySlug(slug: string): Niche | undefined {
  return db.select().from(niches).where(eq(niches.slug, slug)).get();
}

/** Find or create a niche by normalized slug. */
export function ensureNicheByName(
  name: string,
  opts?: {
    source?: string;
    nicheType?: Niche["nicheType"];
    scope?: Niche["scope"];
  },
): Niche {
  const displayName = name.trim();
  const slug = nicheSlugFromName(displayName);
  if (!slug) {
    throw new Error("Niche name must contain at least one alphanumeric character");
  }

  const existing = getNicheBySlug(slug);
  if (existing) return existing;

  const id = nanoid();
  db.insert(niches)
    .values({
      id,
      name: displayName,
      slug,
      nicheType: opts?.nicheType ?? "interest",
      source: opts?.source ?? "manual",
      scope: opts?.scope ?? "shared",
    })
    .run();

  return db.select().from(niches).where(eq(niches.id, id)).get()!;
}

export type UpsertNicheInput = {
  id?: string;
  name: string;
  description?: string | null;
  nicheType?: Niche["nicheType"];
  status?: Niche["status"];
  scope?: Niche["scope"];
  source?: string;
  metadata?: Record<string, unknown>;
};

export function upsertNiche(input: UpsertNicheInput): Niche {
  const slug = nicheSlugFromName(input.name);
  if (!slug) {
    throw new Error("Niche name must contain at least one alphanumeric character");
  }

  const now = Math.floor(Date.now() / 1000);

  if (input.id) {
    const existing = getNicheById(input.id);
    if (!existing) {
      throw new Error(`Niche not found: ${input.id}`);
    }

    db.update(niches)
      .set({
        name: input.name.trim(),
        slug,
        description: input.description ?? existing.description,
        nicheType: input.nicheType ?? existing.nicheType,
        status: input.status ?? existing.status,
        scope: input.scope ?? existing.scope,
        source: input.source ?? existing.source,
        metadata: input.metadata ? JSON.stringify(input.metadata) : existing.metadata,
        updatedAt: now,
      })
      .where(eq(niches.id, input.id))
      .run();

    return getNicheById(input.id)!;
  }

  const bySlug = getNicheBySlug(slug);
  if (bySlug) {
    return upsertNiche({ ...input, id: bySlug.id });
  }

  const id = nanoid();
  db.insert(niches)
    .values({
      id,
      name: input.name.trim(),
      slug,
      description: input.description ?? null,
      nicheType: input.nicheType ?? "interest",
      status: input.status ?? "active",
      scope: input.scope ?? "shared",
      source: input.source ?? "agent",
      metadata: JSON.stringify(input.metadata ?? {}),
    })
    .run();

  return getNicheById(id)!;
}

/**
 * The same write by name, from a caller who isn't shown private niches: when the name belongs to one,
 * only its empty fields are filled. Undefined when it doesn't, and then nothing is written.
 */
export function fillPrivateNicheByName(
  input: Omit<UpsertNicheInput, "id" | "source">,
): { id: string; kept: string[] } | undefined {
  const slug = nicheSlugFromName(input.name);
  const existing = slug ? getNicheBySlug(slug) : undefined;
  if (existing?.scope !== "local_only") return undefined;
  const { fields, kept } = fillPrivateEntry(existing, {
    name: input.name.trim(),
    description: input.description,
    nicheType: input.nicheType,
    status: input.status,
    scope: input.scope,
    metadata: input.metadata && JSON.stringify(input.metadata),
  });
  if (Object.keys(fields).length > 0) {
    db.update(niches)
      .set({ ...fields, updatedAt: Math.floor(Date.now() / 1000) })
      .where(eq(niches.id, existing.id))
      .run();
  }
  return { id: existing.id, kept };
}

/** Count belongs_to_niche edges pointing at this niche (shared scope by default). */
export function countNicheMembers(
  nicheId: string,
  opts?: { includeLocalOnly?: boolean },
): number {
  const conditions: SQL[] = [
    eq(graphEdges.edgeType, "belongs_to_niche"),
    eq(graphEdges.dstType, "niche"),
    eq(graphEdges.dstId, nicheId),
  ];

  if (!opts?.includeLocalOnly) {
    conditions.push(eq(graphEdges.scope, "shared"));
  }

  return (
    db
      .select({ value: count() })
      .from(graphEdges)
      .where(and(...conditions))
      .get()?.value ?? 0
  );
}
