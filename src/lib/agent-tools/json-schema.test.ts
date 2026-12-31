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
    expect(params.properties.loose).toEqual({ anyOf: [{ type: "string" }, { type: "number" }, { type: "null" }] });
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

  const field = (schema: z.ZodTypeAny) =>
    (zodToParameters(z.object({ field: schema })) as { properties: Record<string, unknown> }).properties.field;
  const kinds = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("none") }).strict(),
    z.object({ kind: z.literal("own"), id: z.string() }).passthrough(),
  ]);

  it.each<[string, z.ZodTypeAny, unknown]>([
    ["any value", z.unknown(), {}],
    ["any value, or null", z.any().nullable().describe("why"), { description: "why" }],
    ["a list of any values", z.array(z.unknown()), { type: "array", items: {} }],
    ["any keys", z.record(z.unknown()), { type: "object", additionalProperties: true }],
    ["keys with numbers", z.record(z.number()), { type: "object", additionalProperties: { type: "number" } }],
    ["a text or an object", z.union([z.string(), z.record(z.unknown())]).optional().describe("either"), {
      anyOf: [{ type: "string" }, { type: "object", additionalProperties: true }],
      description: "either",
    }],
    ["an address or nothing", z.string().email().optional().or(z.literal("")), { anyOf: [{ type: "string" }, { const: "" }] }],
    ["numbers to choose from", z.union([z.literal(1), z.literal(2)]).describe("tier"), {
      type: "number",
      enum: [1, 2],
      description: "tier",
    }],
    ["values of two types", z.union([z.literal(1), z.literal("all")]).nullable(), {
      type: ["number", "string", "null"],
      enum: [1, "all", null],
    }],
    ["one value, or null", z.nullable(z.literal("live").describe("mode")), {
      anyOf: [{ const: "live" }, { type: "null" }],
      description: "mode",
    }],
    ["objects told apart by a key", kinds, {
      anyOf: [
        { type: "object", properties: { kind: { const: "none" } }, required: ["kind"], additionalProperties: false },
        {
          type: "object",
          properties: { kind: { const: "own" }, id: { type: "string" } },
          required: ["kind", "id"],
          additionalProperties: true,
        },
      ],
    }],
    ["a description on an object, a check or a fixed value", z.array(
      z.object({ a: z.literal("x").describe("fixed"), b: z.string().refine(Boolean).describe("checked") }).describe("row"),
    ), {
      type: "array",
      items: {
        type: "object",
        properties: { a: { const: "x", description: "fixed" }, b: { type: "string", description: "checked" } },
        required: ["a", "b"],
        additionalProperties: false,
        description: "row",
      },
    }],
    ["a whole number without its limits", z.number().int().positive().max(100), { type: "integer" }],
    ["a number without its limits", z.number().min(0).lt(1).multipleOf(0.5), { type: "number" }],
    ["a text with limits", z.string().min(1).max(80), { type: "string", minLength: 1, maxLength: 80 }],
    ["no longest length for a text that is trimmed first", z.string().trim().min(1).max(80), { type: "string", minLength: 1 }],
    ["a shortest length that one emoji reaches", z.string().min(2), { type: "string", minLength: 1 }],
    ["a list that can't be empty", z.array(z.string()).min(2).max(20), { type: "array", items: { type: "string" }, minItems: 1 }],
    ["a list that can be empty", z.array(z.string()).min(0), { type: "array", items: { type: "string" } }],
  ])("publishes %s", (_, schema, expected) => {
    expect(field(schema)).toEqual(expected);
  });
});
