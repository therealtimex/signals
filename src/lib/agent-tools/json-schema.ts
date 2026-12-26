import type { z } from "zod";
import { completeSimulationRunObjectSchema } from "@/lib/agent-tools/graph-schemas";
import { CONTACT_TAG_MAX_LENGTH, updateContactSchema, upsertGoalSchema } from "@/lib/agent-tools/schemas";

/** Minimal Zod 3 → JSON Schema for agent tool manifests. */
export function zodToParameters(schema: z.ZodTypeAny): Record<string, unknown> {
  return convert(schema);
}

/** Manifest parameters for complete_simulation_run with status-conditional required fields. */
export function completeSimulationRunParameters(): Record<string, unknown> {
  const base = convert(completeSimulationRunObjectSchema);
  return {
    ...base,
    allOf: [
      {
        if: {
          anyOf: [
            { not: { required: ["status"] } },
            {
              properties: { status: { const: "completed" } },
              required: ["status"],
            },
          ],
        },
        then: {
          required: ["predictedScore", "predictionConfidence", "predictedMetrics"],
        },
      },
      {
        if: {
          properties: { status: { const: "failed" } },
          required: ["status"],
        },
        then: {
          required: ["error"],
        },
      },
    ],
  };
}

/**
 * Manifest parameters for upsert_goal (#565). The converter drops the schema's `.refine`, so
 * this restores it as `anyOf`: `id`, or `name` and `goalType`. Creating also needs `targetValue`
 * and `unit`, but whether a call creates depends on stored goals, so that rule stays in the field
 * descriptions. (`null` for `platform`, `deadline`, `nicheId` and `eventId` comes from the
 * converter's `.nullable()` handling.)
 */
export function upsertGoalParameters(): Record<string, unknown> {
  return {
    ...convert(upsertGoalSchema),
    anyOf: [{ required: ["id"] }, { required: ["name", "goalType"] }],
  };
}

/**
 * Manifest parameters for update_contact (#583). `tags` is a union of a string array and a
 * string, which the converter can't express, so it would reach agents with no type at all.
 * Declare both: an array of non-empty strings, or the JSON-encoded string of one.
 */
export function updateContactParameters(): Record<string, unknown> {
  const base = convert(updateContactSchema) as { properties: Record<string, Record<string, unknown>> };
  return {
    ...base,
    properties: {
      ...base.properties,
      tags: {
        ...base.properties.tags,
        type: ["array", "string"],
        items: { type: "string", minLength: 1, maxLength: CONTACT_TAG_MAX_LENGTH },
      },
    },
  };
}

/** Widen a converted schema to accept null: add it to `type` and to `enum` when present. */
function allowNull(converted: Record<string, unknown>): Record<string, unknown> {
  const { type } = converted;
  if (type === undefined) return converted; // no type constraint: null already passes
  const types = Array.isArray(type) ? type : [type];
  const widened: Record<string, unknown> = {
    ...converted,
    type: types.includes("null") ? types : [...types, "null"],
  };
  if (Array.isArray(converted.enum) && !converted.enum.includes(null)) {
    widened.enum = [...converted.enum, null];
  }
  return widened;
}

function convert(schema: z.ZodTypeAny): Record<string, unknown> {
  const def = schema._def as {
    typeName?: string;
    innerType?: z.ZodTypeAny;
    type?: z.ZodTypeAny;
    schema?: z.ZodTypeAny;
    value?: unknown;
    values?: unknown[];
    shape?: () => Record<string, z.ZodTypeAny>;
    valueType?: z.ZodTypeAny;
    keyType?: z.ZodTypeAny;
    description?: string;
  };

  switch (def.typeName) {
    // `.optional().describe(...)` hangs the description on the wrapper, so unwrapping blind
    // silently drops it — and the tool schema is the only place an agent reads field guidance.
    // A `.catch()` ignores a value of another type; the inner schema says what it reads.
    case "ZodOptional":
    case "ZodDefault":
    case "ZodCatch":
      return {
        ...convert(def.innerType!),
        ...(def.description ? { description: def.description } : {}),
      };
    case "ZodNullable":
      // `.nullable()` means null is accepted (it usually clears the field), so say so.
      return {
        ...allowNull(convert(def.innerType!)),
        ...(def.description ? { description: def.description } : {}),
      };
    case "ZodObject": {
      const shape = def.shape?.() ?? {};
      const properties: Record<string, unknown> = {};
      const required: string[] = [];

      for (const [key, value] of Object.entries(shape)) {
        properties[key] = convert(value);
        if (!value.isOptional()) {
          required.push(key);
        }
      }

      return {
        type: "object",
        properties,
        ...(required.length > 0 ? { required } : {}),
        additionalProperties: false,
      };
    }
    case "ZodString":
      return { type: "string", ...(def.description ? { description: def.description } : {}) };
    case "ZodNumber":
      return { type: "number", ...(def.description ? { description: def.description } : {}) };
    case "ZodBoolean":
      return { type: "boolean", ...(def.description ? { description: def.description } : {}) };
    case "ZodArray":
      return {
        type: "array",
        items: convert(def.type!),
        ...(def.description ? { description: def.description } : {}),
      };
    case "ZodRecord":
      return {
        type: "object",
        additionalProperties: convert(def.valueType!),
        ...(def.description ? { description: def.description } : {}),
      };
    case "ZodEnum":
      return {
        type: "string",
        enum: def.values,
        ...(def.description ? { description: def.description } : {}),
      };
    case "ZodLiteral":
      return { const: def.value };
    case "ZodUnion": {
      const options = (schema as z.ZodUnion<[z.ZodTypeAny, ...z.ZodTypeAny[]]>)._def.options;
      const literals = options.filter((o) => o._def.typeName === "ZodLiteral");
      if (literals.length === options.length) {
        return {
          type: "string",
          enum: literals.map((o) => (o._def as { value: unknown }).value),
        };
      }
      return { description: "union" };
    }
    case "ZodEffects":
      return convert(def.schema!);
    default:
      return { type: "object" };
  }
}
