import { beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/agent-tools/invoke/route";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { createContact } from "@/lib/db/queries/contacts";
import { databaseRows, resetCoreTables } from "@/test/db";

type Row = Record<string, unknown>;

const PAGE = "https://lu.ma/user/ann";
const ACCOUNT = { platform: "x", platformUserId: "ann", platformHandle: "ann" };
const CLAIMS = ["self_declared", "agent_verified"];
const TOOLS = ["upsert_contact_identity", "create_contact"];

const call = (tool: string, input: Row) => invokeAgentTool(tool, input) as Promise<Row>;
/** The same account through either tool: on a stored contact, or with a new one. */
const inputFor = (tool: string, more: Row): Row => tool === "create_contact"
  ? { name: "Ann One", ...ACCOUNT, ...more }
  : { contactId: createContact({ name: "Ann One" }).id, ...ACCOUNT, ...more };
const storedKind = (answer: Row) => call("get_contact", { contactId: answer.contactId ?? answer.id })
  .then((contact) => (contact.identities as { provenance: Row | null }[])[0].provenance);

describe.each(TOOLS)("%s with requireIdentityEvidence (#746)", (tool) => {
  beforeEach(() => resetCoreTables());

  describe.each(CLAIMS)("%s", (kind) => {
    it.each([
      ["no page", undefined],
      ["a page with login data in its address", "https://ann:secret@example.com/team"],
    ])("isn't written with %s", async (_what, sourceUrl) => {
      const input = inputFor(tool, { provenance: { kind, sourceUrl }, requireIdentityEvidence: true });
      const before = databaseRows();

      await expect(call(tool, input)).rejects.toMatchObject({
        code: "MISSING_DEPENDENCY",
        message: expect.stringContaining(`${kind} needs a provenance.sourceUrl`),
        details: { field: "provenance.sourceUrl", missing: "evidence" },
      });

      expect(databaseRows()).toEqual(before);
    });

    it("is written with a page", async () => {
      const answer = await call(tool, inputFor(tool, { provenance: { kind, sourceUrl: PAGE }, requireIdentityEvidence: true }));
      expect(await storedKind(answer)).toMatchObject({ kind, sourceUrl: PAGE });
    });

    it.each([undefined, false])("is written without a page when the parameter is %s", async (requireIdentityEvidence) => {
      const answer = await call(tool, inputFor(tool, { provenance: { kind }, requireIdentityEvidence }));
      expect(await storedKind(answer)).toMatchObject({ kind, sourceUrl: null });
    });
  });

  it("writes an inferred account without a page, and an account without provenance", async () => {
    const inferred = await call(tool, inputFor(tool, { provenance: { kind: "inferred" }, requireIdentityEvidence: true }));
    expect(await storedKind(inferred)).toMatchObject({ kind: "inferred", sourceUrl: null });
    resetCoreTables();
    expect(await storedKind(await call(tool, inputFor(tool, { requireIdentityEvidence: true })))).toBeNull();
  });

  it.each(["https://www.linkedin.com/login", "ftp://example.com/team"])("answers VALIDATION_ERROR for %s, and writes nothing", async (sourceUrl) => {
    const input = inputFor(tool, { provenance: { kind: "agent_verified", sourceUrl }, requireIdentityEvidence: true });
    const before = databaseRows();
    await expect(call(tool, input)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(databaseRows()).toEqual(before);
  });

  it("refuses a value that is no boolean, and writes nothing", async () => {
    const input = inputFor(tool, { provenance: { kind: "agent_verified" }, requireIdentityEvidence: "yes" });
    const before = databaseRows();
    await expect(call(tool, input)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(databaseRows()).toEqual(before);
  });
});

describe("requireIdentityEvidence on a stored account", () => {
  beforeEach(() => resetCoreTables());

  it("doesn't take the page away from a verified account, and leaves other changes possible", async () => {
    const contactId = createContact({ name: "Ann One" }).id;
    const claim = { kind: "agent_verified", sourceUrl: PAGE };
    const { id } = await call("upsert_contact_identity", { contactId, ...ACCOUNT, provenance: claim });

    await expect(call("upsert_contact_identity", { contactId, id, provenance: { kind: "agent_verified" }, requireIdentityEvidence: true }))
      .rejects.toMatchObject({ code: "MISSING_DEPENDENCY" });
    expect(await storedKind({ contactId })).toMatchObject(claim);

    expect(await call("upsert_contact_identity", { contactId, id, headline: "Cook", requireIdentityEvidence: true }))
      .toMatchObject({ headline: "Cook", provenanceWrite: "not_provided", provenance: claim });
  });

  it("asks create_contact for the page also when the call names no account", async () => {
    const input = { name: "Ann One", provenance: { kind: "agent_verified" } };
    await expect(call("create_contact", { ...input, requireIdentityEvidence: true })).rejects.toMatchObject({ code: "MISSING_DEPENDENCY" });
    expect(await call("create_contact", input)).toMatchObject({ id: expect.any(String) });
  });

  it("answers over HTTP with 409", async () => {
    const response = await POST(new NextRequest("http://localhost/api/agent-tools/invoke", {
      method: "POST",
      headers: { "Content-Type": "application/json", Host: "localhost" },
      body: JSON.stringify({ tool: "create_contact", input: { name: "Ann One", ...ACCOUNT, provenance: { kind: "self_declared" }, requireIdentityEvidence: true } }),
    }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "MISSING_DEPENDENCY" });
  });
});
