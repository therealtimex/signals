import Ajv from "ajv/dist/2020";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { AGENT_TOOLS } from "@/lib/agent-tools/registry";
import { scoreContactFitDocumentedSchema } from "@/lib/agent-tools/schemas";

/**
 * Every tool of the registry (#917): what its zod schema accepts passes the parameters that agents, the OpenAPI
 * document and the command-line tool read. Not sampled, because a tool ignores it: a key the tool doesn't have, and
 * a value that `.catch()` replaces.
 */

/** Rows are checked one by one in the handler, so the schema that names their fields is another one. */
const schemaOf = (name: string): z.ZodTypeAny =>
  name === "score_contact_fit" ? scoreContactFitDocumentedSchema : AGENT_TOOLS[name].schema;

const ANY_VALUES = ["text", 1.5, true, null, ["a", 1], { a: "b", c: [2] }];
const LONGEST_SAMPLE = 100_000;

function textSamples(checks: z.ZodStringCheck[]): string[] {
  const samples = ["a", "", "  a  ", "😀", "a@example.com", "https://example.com/ä b", "https://www.linkedin.com/in/a", "contact:a"];
  for (const check of checks) {
    if (check.kind === "regex") samples.push(`${/^\^(\w+)_/.exec(check.regex.source)?.[1]}_abc123`);
    if (check.kind === "max" && check.value <= LONGEST_SAMPLE) {
      samples.push("a".repeat(check.value), `  ${"a".repeat(check.value)}  `, "😀".repeat(check.value / 2));
    }
  }
  return samples;
}

function numberSamples(checks: z.ZodNumberCheck[]): number[] {
  const limits = checks.flatMap((check) => ("value" in check ? [check.value - 1, check.value, check.value + 1] : []));
  return [1, 0, -1, 0.5, 1_800_000_000, ...limits];
}

function objectSamples(shape: Record<string, z.ZodTypeAny>, takesMore: boolean): object[] {
  const fields = Object.entries(shape).map(([key, field]) => [key, samplesOf(field)] as const);
  const first = (entries: typeof fields) => Object.fromEntries(entries.map(([key, values]) => [key, values[0]]));
  const bases = [first(fields.filter(([key]) => !shape[key].isOptional())), first(fields)];
  const more = takesMore ? [["keyOfItsOwn", ANY_VALUES] as const] : [];
  return bases.flatMap((base) => [
    base,
    ...[...fields, ...more].flatMap(([key, values]) => values.map((value) => ({ ...base, [key]: value }))),
  ]);
}

/** Values that the schema accepts. A kind of schema that isn't here fails the test instead of going unchecked. */
function samplesOf(schema: z.ZodTypeAny): unknown[] {
  const accepted = candidatesFor(schema).filter((value) => schema.safeParse(value).success);
  if (accepted.length === 0) throw new Error(`No sample for ${schema._def.typeName} ${schema.description ?? ""}`);
  return accepted;
}

function candidatesFor(schema: z.ZodTypeAny): unknown[] {
  const { _def: def } = schema as z.ZodFirstPartySchemaTypes;
  switch (def.typeName) {
    case "ZodOptional":
    case "ZodDefault":
    case "ZodCatch":
      return samplesOf(def.innerType);
    case "ZodNullable":
      return [...samplesOf(def.innerType), null];
    case "ZodEffects":
      return candidatesFor(def.schema);
    case "ZodString":
      return textSamples(def.checks);
    case "ZodNumber":
      return numberSamples(def.checks);
    case "ZodBoolean":
      return [true, false];
    case "ZodEnum":
      return def.values;
    case "ZodLiteral":
      return [def.value];
    case "ZodUnknown":
      return ANY_VALUES;
    case "ZodUnion":
    case "ZodDiscriminatedUnion":
      return def.options.flatMap(samplesOf);
    case "ZodRecord":
      return [{}, ...samplesOf(def.valueType).map((value) => ({ likes: value }))];
    case "ZodArray": {
      const items = samplesOf(def.type);
      const longest = def.maxLength ? [Array(def.maxLength.value).fill(items[0])] : [];
      return [...items.map((item) => [item]), [], items.slice(0, 3), ...longest];
    }
    case "ZodObject":
      return objectSamples(def.shape(), def.unknownKeys === "passthrough");
    default:
      throw new Error(`Say here what ${def.typeName} accepts`);
  }
}

/** The descriptions an agent should find: of several around one value, the outermost. */
function descriptionsOf(schema: z.ZodTypeAny, isCovered = false): string[] {
  const { _def: def } = schema as z.ZodFirstPartySchemaTypes;
  const own = schema.description && !isCovered ? [schema.description] : [];
  const around = isCovered || Boolean(schema.description);
  switch (def.typeName) {
    case "ZodOptional":
    case "ZodDefault":
    case "ZodCatch":
    case "ZodNullable":
      return [...own, ...descriptionsOf(def.innerType, around)];
    case "ZodEffects":
      return [...own, ...descriptionsOf(def.schema, around)];
    case "ZodUnion":
    case "ZodDiscriminatedUnion":
      return [...own, ...def.options.flatMap((option: z.ZodTypeAny) => descriptionsOf(option))];
    case "ZodRecord":
      return [...own, ...descriptionsOf(def.valueType)];
    case "ZodArray":
      return [...own, ...descriptionsOf(def.type)];
    case "ZodObject":
      return [...own, ...Object.values<z.ZodTypeAny>(def.shape()).flatMap((field) => descriptionsOf(field))];
    default:
      return own;
  }
}

describe.each(Object.keys(AGENT_TOOLS))("the published parameters of %s", (name) => {
  const { parameters } = AGENT_TOOLS[name];

  it("accept what the tool accepts", () => {
    const samples = samplesOf(schemaOf(name)).map((sample) => JSON.parse(JSON.stringify(sample)) as object);
    const sampled = new Set(samples.flatMap((sample) => Object.keys(sample)));
    const { properties } = parameters as { properties: object };
    expect(Object.keys(properties).filter((key) => !sampled.has(key))).toEqual([]);

    const accepts = new Ajv({ allowUnionTypes: true }).compile(parameters);
    const refused = samples.flatMap((sample) =>
      accepts(sample) ? [] : accepts.errors!.map((error) => `${error.instancePath || "/"} ${error.message}`),
    );
    expect([...new Set(refused)]).toEqual([]);
  });

  it("carry every description", () => {
    const published = JSON.stringify(parameters);
    const missing = descriptionsOf(schemaOf(name)).filter((text) => !published.includes(JSON.stringify(text)));
    expect(missing).toEqual([]);
  });
});
