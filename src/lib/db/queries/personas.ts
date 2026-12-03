import { eq, and, desc, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db, type DbRunner } from "@/lib/db/client";
import { contactPersonas } from "@/lib/db/schema";
import { PersonaPrivateTextError } from "@/lib/db/queries/persona-errors";
import type { ContactPersona } from "@/lib/db/types";

export type SerializedContactPersona = ContactPersona;

export type UpsertPersonaInput = {
  contactId: string;
  archetype?: string | null;
  tone?: string | null;
  summary?: string | null;
  description?: string | null;
  interests?: string[];
  conversionTriggers?: string[];
  engagementFormats?: string[];
  confidence?: number | null;
  scope?: "shared" | "local_only";
  model?: string | null;
  sourceWindow?: Record<string, unknown>;
  workflowRunId?: string | null;
  /**
   * Set only by generation (`persistPersonaSynthesisRecord`), never by a tool: the text was written
   * from the current evidence, so it doesn't keep the active persona's text even where it repeats it.
   */
  generated?: true;
};

function nowUnix(): number {
  return Math.floor(Date.now() / 1000);
}

/** Get the active persona for a contact; filters local_only unless opted in. */
export function getActivePersona(
  contactId: string,
  opts?: { includeLocalOnly?: boolean },
): SerializedContactPersona | undefined {
  const persona = db
    .select()
    .from(contactPersonas)
    .where(and(eq(contactPersonas.contactId, contactId), eq(contactPersonas.status, "active")))
    .get();

  if (!persona) return undefined;
  if (!opts?.includeLocalOnly && persona.scope === "local_only") return undefined;
  return persona;
}

export function getPersonaByWorkflowRunId(
  workflowRunId: string,
): SerializedContactPersona | undefined {
  return db
    .select()
    .from(contactPersonas)
    .where(eq(contactPersonas.workflowRunId, workflowRunId))
    .orderBy(desc(contactPersonas.generatedAt), desc(sql`rowid`))
    .get();
}

/**
 * `sourceWindow` key set by generation on a persona built from a private seen post (#593). Apart from
 * `evidenceScope` (generation may replace the persona), it marks the persona's text as derived from
 * private evidence, and it stays on every version that inherits that text, whatever its scope or
 * `sourceWindow` (#610 review).
 */
export const PRIVATE_EVIDENCE_TEXT_KEY = "derivedFromPrivateEvidence";

/** The fields a persona's text consists of; an upsert that gives all of them inherits none. */
const PERSONA_TEXT_FIELDS = [
  "archetype",
  "tone",
  "summary",
  "description",
  "interests",
  "conversionTriggers",
  "engagementFormats",
] as const;

function textValues(value: unknown): string[] {
  const items = Array.isArray(value) ? value : [value];
  return items.filter((item): item is string => typeof item === "string" && item.trim() !== "");
}

/**
 * True when the new version keeps any of the active persona's text: a non-empty string field equal
 * to the active one, or a list item the active list holds. Inherited fields are equal by definition.
 */
function keepsPersonaText(active: ContactPersona, next: Record<(typeof PERSONA_TEXT_FIELDS)[number], unknown>): boolean {
  const activeValue = (field: (typeof PERSONA_TEXT_FIELDS)[number]): unknown => {
    const raw = active[field];
    if (field === "interests" || field === "conversionTriggers" || field === "engagementFormats") {
      try {
        return JSON.parse((raw as string | null) ?? "[]");
      } catch {
        return [];
      }
    }
    return raw;
  };
  return PERSONA_TEXT_FIELDS.some((field) => {
    const kept = new Set(textValues(activeValue(field)));
    return textValues(next[field]).some((item) => kept.has(item));
  });
}

function parseWindow(raw: string | null | undefined): Record<string, unknown> {
  try {
    return JSON.parse(raw ?? "{}") as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** True when the persona's text was derived from a private seen post. */
export function carriesPrivateEvidenceText(persona: { sourceWindow: string | null } | null | undefined): boolean {
  if (!persona) return false;
  const window = parseWindow(persona.sourceWindow);
  return window[PRIVATE_EVIDENCE_TEXT_KEY] === true;
}

/**
 * The active persona's sourceWindow, carried into an upsert that gives none. A scope set by hand
 * drops `evidenceScope`, the marker for privacy that came from the evidence (#593): generation may
 * replace an evidence-private persona, never one someone scoped by hand. It keeps the
 * `PRIVATE_EVIDENCE_TEXT_KEY` mark, which `upsertPersonaWithRunner` handles. A scope set to `shared`
 * also drops the private (`local_only`) seen posts, so their URLs never sit on a shared row.
 */
function inheritedSourceWindow(raw: string | null | undefined, scope: string | undefined): Record<string, unknown> {
  const window = JSON.parse(raw ?? "{}") as Record<string, unknown>;
  if (scope === undefined) return window;
  const { evidenceScope: _evidenceScope, ...rest } = window;
  if (scope !== "shared" || !Array.isArray(rest.seenPosts)) return rest;
  const sharedPosts = (rest.seenPosts as Array<{ scope?: unknown }>).filter((post) => post?.scope === "shared");
  const { seenPosts: _seenPosts, ...withoutPosts } = rest;
  return sharedPosts.length > 0 ? { ...withoutPosts, seenPosts: sharedPosts } : withoutPosts;
}

function upsertPersonaWithRunner(
  runner: DbRunner,
  input: UpsertPersonaInput,
  now: number,
  id: string,
): ContactPersona {
  const active = runner
    .select()
    .from(contactPersonas)
    .where(
      and(eq(contactPersonas.contactId, input.contactId), eq(contactPersonas.status, "active")),
    )
    .get();

  const merged = {
    archetype: input.archetype !== undefined ? (input.archetype ?? null) : (active?.archetype ?? null),
    tone: input.tone !== undefined ? (input.tone ?? null) : (active?.tone ?? null),
    summary: input.summary !== undefined ? (input.summary ?? null) : (active?.summary ?? null),
    description:
      input.description !== undefined ? (input.description ?? null) : (active?.description ?? null),
    interests:
      input.interests !== undefined
        ? input.interests
        : JSON.parse(active?.interests ?? "[]") as string[],
    conversionTriggers:
      input.conversionTriggers !== undefined
        ? input.conversionTriggers
        : (JSON.parse(active?.conversionTriggers ?? "[]") as string[]),
    engagementFormats:
      input.engagementFormats !== undefined
        ? input.engagementFormats
        : (JSON.parse(active?.engagementFormats ?? "[]") as string[]),
    confidence:
      input.confidence !== undefined ? (input.confidence ?? null) : (active?.confidence ?? null),
    scope: input.scope ?? active?.scope ?? "shared",
    model: input.model !== undefined ? (input.model ?? null) : (active?.model ?? null),
    sourceWindow:
      input.sourceWindow !== undefined
        ? input.sourceWindow
        : inheritedSourceWindow(active?.sourceWindow, input.scope),
    workflowRunId:
      input.workflowRunId !== undefined
        ? (input.workflowRunId ?? null)
        : (active?.workflowRunId ?? null),
  };

  // A version that keeps any text derived from a private seen post, inherited or repeated exactly,
  // stays marked and can't be shared (#610 review). Generation writes the text anew from the
  // current evidence and sets its own mark, and a rewrite that repeats none of it drops the mark.
  const inheritsPrivateText =
    !input.generated && active != null && carriesPrivateEvidenceText(active) && keepsPersonaText(active, merged);

  if (inheritsPrivateText) {
    if (merged.scope === "shared") {
      // As generationMayReplace (persona/generation/prepare.ts) decides: generation replaces any
      // shared persona, or a local_only one that generation made private, never one scoped by hand.
      throw new PersonaPrivateTextError(input.contactId, active.id, {
        generationReplaces: active.scope !== "local_only" || parseWindow(active.sourceWindow).evidenceScope === "local_only",
      });
    }
    merged.sourceWindow = { ...merged.sourceWindow, [PRIVATE_EVIDENCE_TEXT_KEY]: true };
  } else if (input.sourceWindow === undefined) {
    const { [PRIVATE_EVIDENCE_TEXT_KEY]: _marker, ...rest } = merged.sourceWindow;
    merged.sourceWindow = rest;
  }

  if (active) {
    runner
      .update(contactPersonas)
      .set({
        status: "superseded",
        supersededAt: now,
        updatedAt: now,
      })
      .where(eq(contactPersonas.id, active.id))
      .run();
  }

  runner
    .insert(contactPersonas)
    .values({
      id,
      contactId: input.contactId,
      status: "active",
      archetype: merged.archetype,
      tone: merged.tone,
      summary: merged.summary,
      description: merged.description,
      interests: JSON.stringify(merged.interests),
      conversionTriggers: JSON.stringify(merged.conversionTriggers),
      engagementFormats: JSON.stringify(merged.engagementFormats),
      confidence: merged.confidence,
      scope: merged.scope,
      model: merged.model,
      sourceWindow: JSON.stringify(merged.sourceWindow),
      workflowRunId: merged.workflowRunId,
      generatedAt: now,
      supersededAt: null,
    })
    .run();

  return runner.select().from(contactPersonas).where(eq(contactPersonas.id, id)).get()!;
}

export function upsertPersona(
  input: UpsertPersonaInput,
  runner?: DbRunner,
): ContactPersona {
  const now = nowUnix();
  const id = nanoid();

  if (runner) {
    return upsertPersonaWithRunner(runner, input, now, id);
  }

  return db.transaction((tx) => upsertPersonaWithRunner(tx, input, now, id));
}
