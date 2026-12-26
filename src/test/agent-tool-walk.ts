import { z } from "zod";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { AGENT_TOOLS } from "@/lib/agent-tools/registry";
import { AgentToolError } from "@/lib/agent-tools/types";

/** Builds calls for any registered agent tool from its schema, for tests that go through all of them. */
export type ToolInput = Record<string, unknown>;
export type WalkValues = {
  /** Values by field name. */
  fields: Record<string, unknown[]>;
  /** Node IDs by type, for tools that take `nodeType` and `nodeId`. */
  nodes: Record<string, string[]>;
};

const MISSING = "no-such-id";

export function unwrap(type: z.ZodTypeAny): z.ZodTypeAny {
  if (type instanceof z.ZodOptional || type instanceof z.ZodNullable) return unwrap(type.unwrap());
  if (type instanceof z.ZodDefault) return unwrap(type._def.innerType);
  if (type instanceof z.ZodEffects) return unwrap(type.innerType());
  return type;
}

function valuesFor(field: string, type: z.ZodTypeAny, { fields }: WalkValues): unknown[] {
  if (field === "includeLocalOnly") return [];
  const known = fields[field];
  if (known) return known;
  const inner = unwrap(type);
  if (inner instanceof z.ZodBoolean) return [true];
  if (inner instanceof z.ZodEnum) return inner.options;
  if (inner instanceof z.ZodString && /id$/i.test(field)) return [MISSING];
  return [];
}

/** The calls of a tool: what it requires, then each other field that has a value, one at a time. */
export function inputsFor(tool: string, values: WalkValues): ToolInput[] {
  const schema = AGENT_TOOLS[tool]!.schema;
  const object = unwrap(schema);
  if (!(object instanceof z.ZodObject)) return [];
  const shape = object.shape as Record<string, z.ZodTypeAny>;
  let bases: ToolInput[] = [{}];
  if (shape.nodeType && shape.nodeId) {
    bases = Object.entries(values.nodes).flatMap(([nodeType, ids]) => ids.map((nodeId) => ({ nodeType, nodeId })));
  }
  for (const [field, type] of Object.entries(shape)) {
    if (type.isOptional() || field in bases[0]!) continue;
    bases = bases.flatMap((base) => valuesFor(field, type, values).map((value) => ({ ...base, [field]: value })));
    if (bases.length === 0) return [];
  }
  const inputs = [...bases];
  for (const [field, type] of Object.entries(shape)) {
    if (!type.isOptional()) continue;
    for (const value of valuesFor(field, type, values)) inputs.push(...bases.map((base) => ({ ...base, [field]: value })));
  }
  const wrong = bases.map((base) =>
    Object.fromEntries(Object.entries(base).map(([key, value]) => [key, /id$/i.test(key) ? MISSING : value])));
  return [...inputs, ...wrong].filter((input) => schema.safeParse(input).success);
}

const PROGRAM_FAULT = /is not defined|is not a function|is not iterable|Cannot read|Cannot access/;

/** The answer or the error of a call, as text. */
export async function call(tool: string, input: ToolInput): Promise<{ ok: boolean; text: string }> {
  try {
    return { ok: true, text: JSON.stringify(await invokeAgentTool(tool, input)) ?? "" };
  } catch (error) {
    // A refusal is an answer. A fault in the program or in this walk is not.
    if (!(error instanceof AgentToolError) || PROGRAM_FAULT.test(error.message)) throw error;
    return { ok: false, text: JSON.stringify([error.code, error.message, error.details]) };
  }
}
