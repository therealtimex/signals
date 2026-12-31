// ajv comes with other development packages (ajv-formats, conf) and isn't in package.json. If this import can't be
// resolved, they no longer bring it: these tests then need another JSON Schema validator, not to be left out.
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

/** Each row gets its own result, so the tool takes any row; what a good one looks like is in another schema. */
const schemaOf = (name: string): z.ZodTypeAny =>
  name === "score_contact_fit" ? scoreContactFitDocumentedSchema : AGENT_TOOLS[name].schema;

/**
 * The handler of complete_simulation_run asks for more than its schema, and the published parameters say so. Without
 * these fields only a repeated call goes through, which changes nothing.
 */
const takesInHandler = (name: string, sample: Record<string, unknown>) =>
  name !== "complete_simulation_run" ||
  sample.status === "cancelled" ||
  (sample.status === "failed" ? "error" in sample : "predictedScore" in sample && "predictionConfidence" in sample);

/**
 * With `strict: true`, Claude's API answers 400 to a tool whose schema has one of these, or `minItems` above 1
 * (its documentation: "Structured outputs schema rules").
 */
const REFUSED_LIMITS = [
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf",
  "maxItems", "uniqueItems", "minContains", "maxContains",
];

const ANY_VALUES = ["text", 1.5, true, null, ["a", 1], { a: "b", c: [2] }];
const LONGEST_SAMPLE = 100_000;

const aroundLimit = (limit: number) => [limit - 1, limit, limit + 1].filter((value) => value >= 0);

function textSamples(checks: z.ZodStringCheck[]): string[] {
  const samples = ["a", "", "  a  ", "😀", "a@example.com", "https://example.com/ä b", "https://www.linkedin.com/in/a", "contact:a"];
  for (const check of checks) {
    if (check.kind === "regex") samples.push(`${/^\^(\w+)_/.exec(check.regex.source)?.[1]}_abc123`);
    if ((check.kind !== "min" && check.kind !== "max") || check.value > LONGEST_SAMPLE) continue;
    // At the limit and beside it, also with spaces that zod may trim, and with characters that it counts as two.
    for (const length of aroundLimit(check.value)) {
      const emoji = "😀".repeat(length / 2) + "a".repeat(length % 2);
      samples.push("a".repeat(length), `  ${"a".repeat(length)}  `, emoji, ` ${emoji} `);
    }
  }
  return samples;
}

function numberSamples(checks: z.ZodNumberCheck[]): number[] {
  const limits = checks.flatMap((check) => ("value" in check ? [check.value - 1, check.value, check.value + 1] : []));
  return [1, 0, -1, 0.5, 1_800_000_000, ...limits];
}

/** `isRefined`: a rule about several keys can refuse both the shortest and the full object, so each pair of keys, too. */
function objectSamples(shape: Record<string, z.ZodTypeAny>, takesMore: boolean, isRefined: boolean): object[] {
  const fields = Object.entries(shape).map(([key, field]) => [key, samplesOf(field)] as const);
  const first = (entries: typeof fields) => Object.fromEntries(entries.map(([key, values]) => [key, values[0]]));
  const shortest = first(fields.filter(([key]) => !shape[key].isOptional()));
  const pairs = isRefined ? fields.map(([key, values]) => ({ ...shortest, [key]: values[0] })) : [];
  const bases = [shortest, first(fields), ...pairs];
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
  const missing = keysOf(schema).filter((key) => !accepted.some((value) => Object.hasOwn(value as object, key)));
  if (missing.length > 0) throw new Error(`No accepted sample has ${missing.join(", ")}`);
  return accepted;
}

function keysOf(schema: z.ZodTypeAny): string[] {
  const { _def: def } = schema as z.ZodFirstPartySchemaTypes;
  if (def.typeName === "ZodEffects") return keysOf(def.schema);
  return def.typeName === "ZodObject" ? Object.keys(def.shape()) : [];
}

function candidatesFor(schema: z.ZodTypeAny, isRefined = false): unknown[] {
  const { _def: def } = schema as z.ZodFirstPartySchemaTypes;
  switch (def.typeName) {
    case "ZodOptional":
    case "ZodDefault":
    case "ZodCatch":
      return samplesOf(def.innerType);
    case "ZodNullable":
      return [...samplesOf(def.innerType), null];
    case "ZodEffects":
      return candidatesFor(def.schema, true);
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
      const lengths = [def.minLength, def.maxLength].flatMap((limit) => (limit ? aroundLimit(limit.value) : []));
      return [...items.map((item) => [item]), [], ...lengths.map((length) => Array(length).fill(items[0]))];
    }
    case "ZodObject":
      return objectSamples(def.shape(), def.unknownKeys === "passthrough", isRefined);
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
    const samples = (samplesOf(schemaOf(name)) as Record<string, unknown>[]).filter((sample) => takesInHandler(name, sample));
    const accepts = new Ajv({ allowUnionTypes: true }).compile(parameters);
    const refused = samples.flatMap((sample) =>
      accepts(sample) ? [] : accepts.errors!.map((error) => `${error.instancePath || "/"} ${error.message}`),
    );
    expect([...new Set(refused)]).toEqual([]);
  });

  it("have no limit of a number or a list that strict tool use refuses", () => {
    const refused: string[] = [];
    JSON.stringify(parameters, (key, value) => {
      // An object under such a key is a field with that name, not a limit.
      const isLimit = typeof value !== "object" && (REFUSED_LIMITS.includes(key) || (key === "minItems" && value > 1));
      if (isLimit) refused.push(`${key}: ${value}`);
      return value;
    });
    expect(refused).toEqual([]);
  });

  it("carry every description", () => {
    const published: string[] = [];
    JSON.stringify(parameters, (key, value) => {
      if (key === "description" && typeof value === "string") published.push(value);
      return value;
    });
    expect(published.sort()).toEqual(descriptionsOf(schemaOf(name)).sort());
  });
});
