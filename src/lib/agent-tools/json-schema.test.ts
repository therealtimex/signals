import { describe, expect, it } from "vitest";
import { listAgentToolsManifest } from "@/lib/agent-tools/registry";
import { z } from "zod";
import { zodToParameters } from "@/lib/agent-tools/json-schema";
import { createContactSchema } from "@/lib/agent-tools/schemas";

describe("zodToParameters", () => {
  it("keeps a description declared on the optional wrapper", () => {
    const params = zodToParameters(
      z.object({ note: z.string().optional().describe("why this field matters") }),
    ) as { properties: Record<string, { description?: string }> };

    expect(params.properties.note.description).toBe("why this field matters");
  });

  it("keeps descriptions through nullable and default wrappers", () => {
    const params = zodToParameters(
      z.object({
        a: z.string().nullable().describe("nullable note"),
        b: z.number().default(1).describe("default note"),
      }),
    ) as { properties: Record<string, { description?: string }> };

    expect(params.properties.a.description).toBe("nullable note");
    expect(params.properties.b.description).toBe("default note");
  });

  it("says null is accepted where the schema is nullable (PR #594 review)", () => {
    const params = zodToParameters(
      z.object({
        when: z.number().nullable().optional(),
        kind: z.enum(["a", "b"]).nullable(),
        plain: z.string(),
        loose: z.union([z.string(), z.number()]).nullable(),
      }),
    ) as { properties: Record<string, { type?: unknown; enum?: unknown[] }> };
    expect(params.properties.when.type).toEqual(["number", "null"]);
    expect(params.properties.kind).toMatchObject({ type: ["string", "null"], enum: ["a", "b", null] });
    expect(params.properties.plain.type).toBe("string");
    expect(params.properties.loose.type).toBeUndefined();
  });

  it("lets the event tools and upsert_goal clear fields with null, with null listed once", () => {
    const tools = Object.fromEntries(listAgentToolsManifest().tools.map((tool) => [tool.name, tool.parameters])) as Record<
      string,
      { properties: Record<string, { type?: unknown; enum?: unknown[] }> }
    >;
    const event = tools.upsert_event.properties;
    for (const field of ["startsAt", "endsAt", "timezone", "venue", "provider", "sourceUrl", "description"]) {
      expect(event[field].type, field).toContain("null");
    }
    expect(event.provider.enum).toEqual(["luma", "eventbrite", "meetup", "other", null]);
    const goal = tools.upsert_goal.properties;
    for (const field of ["platform", "deadline", "nicheId", "eventId"]) {
      expect(goal[field].type, field).toContain("null");
    }
    expect(goal.platform.enum!.filter((value) => value === null)).toHaveLength(1);
  });

  it("still prefers an inner description when the wrapper has none", () => {
    const params = zodToParameters(
      z.object({ note: z.string().describe("inner note").optional() }),
    ) as { properties: Record<string, { description?: string }> };

    expect(params.properties.note.description).toBe("inner note");
  });

  it("keeps avatar guidance downstream of LinkedIn identity evidence", () => {
    const params = zodToParameters(createContactSchema) as {
      properties: Record<string, { description?: string }>;
    };

    expect(params.properties.avatarUrl.description).toContain("server-attested identity");
    expect(params.properties.avatarUrl.description).toContain("never synthesize a profile slug");
  });
});
