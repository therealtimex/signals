import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { AGENT_TOOLS } from "@/lib/agent-tools/registry";
import { AgentToolError } from "@/lib/agent-tools/types";
import { createContact } from "@/lib/db/queries/contacts";
import { createOrg } from "@/lib/db/queries/orgs";
import { POST } from "@/app/api/agent-tools/invoke/route";
import { NextRequest } from "next/server";
import { unwrap } from "@/test/agent-tool-walk";
import { resetCoreTables } from "@/test/db";

type Answer = Record<string, unknown> & { ignoredKeys?: string[] };
const ask = (tool: string, input: unknown) => invokeAgentTool(tool, input) as Promise<Answer>;
const objectOf = (tool: string) => unwrap(AGENT_TOOLS[tool]!.schema) as z.ZodObject<z.ZodRawShape>;

describe("an answer names the keys that the tool ignored (#865)", () => {
  beforeEach(() => resetCoreTables());
  afterEach(() => vi.restoreAllMocks());

  it("a list with a mistyped filter has all entries and names the key first", async () => {
    createOrg({ name: "Acme" });
    createContact({ name: "Ann" });
    for (const tool of ["query_orgs", "query_contacts"]) {
      const plain = await ask(tool, {});
      const answer = await ask(tool, { excludedTags: ["contacted"], page: 1, "min-score": 3 });
      expect(Object.keys(answer)[0]).toBe("ignoredKeys");
      expect(answer).toEqual({ ...plain, ignoredKeys: ["excludedTags", "min-score"] });
      expect(plain).not.toHaveProperty("ignoredKeys");
    }
  });

  it("a write has happened, and its answer names the key", async () => {
    const answer = await ask("create_contact", { name: "Ann", nickname: "Annie" });
    expect(answer.ignoredKeys).toEqual(["nickname"]);
    expect((await ask("query_contacts", { search: "Ann" })).total).toBe(1);
  });

  it("the route returns the field in result", async () => {
    const response = await POST(new NextRequest("http://localhost:3010/api/agent-tools/invoke", {
      method: "POST", headers: { host: "localhost:3010" }, body: '{"tool":"query_orgs","input":{"__proto__":1,"constructor":2}}',
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, result: { total: 0, ignoredKeys: ["__proto__", "constructor"] } });
  });

  it("names nothing for known keys, keys without a value, and an input left out", async () => {
    for (const input of [undefined, null, {}, { nonsense: undefined }, { search: "x", includeLocalOnly: true }]) {
      expect(await ask("query_orgs", input), JSON.stringify(input)).not.toHaveProperty("ignoredKeys");
    }
    expect((await ask("query_orgs", { nonsense: null })).ignoredKeys).toEqual(["nonsense"]);
  });

  it("names only the first level, never a value", async () => {
    const channels = [{ channelType: "email", value: "ann@example.com", nested: 1 }];
    const answer = await ask("create_contact", { name: "Ann", channels, other: { inner: "hidden-value" } });
    expect(answer.ignoredKeys).toEqual(["other"]);
    expect(await ask("create_contact", { name: "Bob", channels: [{ ...channels[0], value: "bob@example.com" }] })).not.toHaveProperty("ignoredKeys");
    expect(JSON.stringify(answer)).not.toContain("hidden-value");
  });

  it("names at most 20 keys and 100 characters of each", async () => {
    const input = Object.fromEntries(Array.from({ length: 25 }, (_, index) => [`key-${index}`, index]));
    expect((await ask("query_orgs", input)).ignoredKeys).toEqual(Object.keys(input).slice(0, 20));
    const answer = await ask("query_orgs", { ["k".repeat(101)]: 1, ["🍵".repeat(150)]: 1, ["l".repeat(100)]: 1 });
    expect(answer.ignoredKeys).toEqual(["k".repeat(100), "🍵".repeat(100), "l".repeat(100)]);
  });

  it("a refusal stays as it was", async () => {
    await expect(ask("query_orgs", { nonsense: 1, page: "one" })).rejects.toMatchObject({
      code: "VALIDATION_ERROR", details: { formErrors: [], fieldErrors: { page: expect.anything() } },
    });
  });

  it("an error of the tool stays as it was, and a result with an error in it names the key", async () => {
    const error = new AgentToolError("NOT_FOUND", "No such company", { id: "x" });
    vi.spyOn(AGENT_TOOLS.query_orgs!, "execute").mockRejectedValueOnce(error);
    expect(await ask("query_orgs", { nonsense: 1 }).catch(({ code, message, details }) => ({ code, message, details })))
      .toEqual({ code: "NOT_FOUND", message: "No such company", details: { id: "x" } });
    expect(await ask("get_contact", { contactId: "no-such-id", nonsense: 1 })).toEqual({ ignoredKeys: ["nonsense"], error: "Contact not found: no-such-id" });
  });

  it("an answer that is no object stays as it is", async () => {
    const execute = vi.spyOn(AGENT_TOOLS.query_orgs!, "execute");
    for (const result of [null, undefined, "text", 5, [], [{ id: "a" }]]) {
      execute.mockResolvedValueOnce(result);
      expect(await ask("query_orgs", { nonsense: 1 })).toEqual(result);
    }
  });

  it.each(Object.keys(AGENT_TOOLS))("%s names an unknown key or refuses it", async (tool) => {
    const schema = objectOf(tool);
    expect(schema).toBeInstanceOf(z.ZodObject);
    // The tool itself isn't run: the input passes as it is, and the answer is made up.
    const definition = AGENT_TOOLS[tool]!;
    vi.spyOn(definition, "execute").mockResolvedValue({ done: true });
    const strict = schema._def.unknownKeys === "strict";
    if (!strict) {
      expect(schema._def.unknownKeys).toBe("strip");
      vi.spyOn(definition.schema, "safeParse").mockReturnValue({ success: true, data: {} });
      // These two take only true and false; another value is named, too.
      const known = Object.fromEntries(Object.keys(schema.shape).map((key) => [key, ["archived", "includeLocalOnly"].includes(key) ? true : "x"]));
      expect(await ask(tool, tool === "update_contact" ? { contactId: "x", nonsense: 1 } : { ...known, nonsense: 1 })).toEqual({ ignoredKeys: ["nonsense"], done: true });
    } else {
      await expect(ask(tool, { nonsense: 1 })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    }
  });
});
