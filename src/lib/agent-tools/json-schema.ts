import type { z } from "zod";
import { completeSimulationRunObjectSchema } from "@/lib/agent-tools/graph-schemas";
import { upsertGoalSchema } from "@/lib/agent-tools/schemas";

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

type JsonSchema = Record<string, unknown>;

/** Widen a converted schema to accept null: in `type` and `enum`, or as one more way of `anyOf`. */
function allowNull(converted: JsonSchema): JsonSchema {
  const { description, ...rest } = converted;
  if (Object.keys(rest).length === 0) return converted; // takes any value: null already passes
  if (rest.type === undefined) {
    return {
      anyOf: [...(Array.isArray(rest.anyOf) ? rest.anyOf : [rest]), { type: "null" }],
      ...(description ? { description } : {}),
    };
  }
  const types = [rest.type].flat();
  return {
    ...converted,
    type: types.includes("null") ? types : [...types, "null"],
    ...(Array.isArray(rest.enum) && !rest.enum.includes(null) ? { enum: [...rest.enum, null] } : {}),
  };
}

/**
 * A client may check a call against the published schema before it sends it (#917), so that has to accept every
 * value the tool uses. It leaves out only what a tool ignores: a key it doesn't have, and a value that `.catch()`
 * replaces.
 */
function convert(schema: z.ZodTypeAny): JsonSchema {
  const converted = convertType(schema);
  // A wrapper's own description wins: `.optional().describe(...)` hangs it there, and an agent reads field
  // guidance nowhere else.
  return schema.description ? { ...converted, description: schema.description } : converted;
}

function convertType(schema: z.ZodTypeAny): JsonSchema {
  const { _def: def } = schema as z.ZodFirstPartySchemaTypes;
  switch (def.typeName) {
    case "ZodOptional":
    case "ZodDefault":
    // A `.catch()` ignores a value of another type; the inner schema says what it reads.
    case "ZodCatch":
      return convert(def.innerType);
    case "ZodNullable":
      // `.nullable()` means null is accepted (it usually clears the field), so say so.
      return allowNull(convert(def.innerType));
    case "ZodEffects":
      return convert(def.schema);
    case "ZodObject": {
      const shape: Record<string, z.ZodTypeAny> = def.shape();
      const required = Object.keys(shape).filter((key) => !shape[key].isOptional());
      return {
        type: "object",
        properties: Object.fromEntries(Object.entries(shape).map(([key, value]) => [key, convert(value)])),
        ...(required.length > 0 ? { required } : {}),
        additionalProperties: def.unknownKeys === "passthrough",
      };
    }
    case "ZodRecord": {
      const values = convert(def.valueType);
      return { type: "object", additionalProperties: Object.keys(values).length > 0 ? values : true };
    }
    case "ZodArray":
      return { type: "array", items: convert(def.type) };
    case "ZodString":
      return { type: "string" };
    case "ZodNumber":
      return { type: "number" };
    case "ZodBoolean":
      return { type: "boolean" };
    case "ZodEnum":
      return { type: "string", enum: def.values };
    case "ZodLiteral":
      return { const: def.value };
    case "ZodDiscriminatedUnion":
      return { anyOf: def.options.map(convert) };
    case "ZodUnion": {
      const options: z.ZodTypeAny[] = def.options;
      if (!options.every((option) => option._def.typeName === "ZodLiteral")) return { anyOf: options.map(convert) };
      const values = options.map((option) => option._def.value);
      const types = [...new Set(values.map((value) => (value === null ? "null" : typeof value)))];
      return { type: types.length === 1 ? types[0] : types, enum: values };
    }
    default:
      // z.unknown() and z.any(). For any other kind, too: no rule is better than a wrong one.
      return {};
  }
}
