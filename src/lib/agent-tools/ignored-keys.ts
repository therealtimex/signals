import { z } from "zod";

const KEYS_NAMED = 20;
const KEY_LENGTH = 100;

function objectSchema(schema: z.ZodTypeAny): z.AnyZodObject | null {
  if (schema instanceof z.ZodEffects) return objectSchema(schema.innerType());
  return schema instanceof z.ZodObject ? schema : null;
}

/**
 * The first-level keys of an accepted input that the tool doesn't have (#865). The schema drops them, so they do
 * nothing. A strict schema refuses the call instead. A key without a value counts as left out.
 */
export function ignoredKeysOf(schema: z.ZodTypeAny, input: unknown): string[] {
  const object = objectSchema(schema);
  if (object?._def.unknownKeys !== "strip" || typeof input !== "object" || input === null) return [];
  const { shape } = object;
  return Object.entries(input).flatMap(([key, value]) => (value !== undefined && !Object.hasOwn(shape, key) ? [key] : []));
}

/** The answer with these keys in front, where a cut answer still shows them. One that is no object stays as it is. */
export function withIgnoredKeys(result: unknown, keys: string[]): unknown {
  if (keys.length === 0 || typeof result !== "object" || result === null || Array.isArray(result)) return result;
  // By characters, so that none is cut in half.
  const cut = (key: string) => [...key.slice(0, KEY_LENGTH * 2)].slice(0, KEY_LENGTH).join("");
  return { ignoredKeys: keys.slice(0, KEYS_NAMED).map(cut), ...result };
}
