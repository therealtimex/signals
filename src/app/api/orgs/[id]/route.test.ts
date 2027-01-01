import { beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { createOrg, getOrgDTO, updateOrg } from "@/lib/db/queries/orgs";
import { PATCH } from "@/app/api/orgs/[id]/route";
import { mergeOrgs } from "@/lib/orgs/dedupe/merge";
import { resetCoreTables } from "@/test/db";

describe("PATCH /api/orgs/[id]", () => {
  beforeEach(() => resetCoreTables());

  it("updates and returns the shared company DTO", async () => {
    const org = createOrg({ name: "Acme" });
    const response = await PATCH(
      new NextRequest(`http://localhost/api/orgs/${org.id}`, {
        method: "PATCH",
        body: JSON.stringify({ domain: "https://www.Acme.com", updatedVia: "manual" }),
        headers: { "content-type": "application/json" },
      }),
      { params: Promise.resolve({ id: org.id }) },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      id: org.id,
      domain: "acme.com",
      completeness: { missing: expect.any(Array) },
      provenance: { label: "Manually added" },
    });
  });

  it("returns actionable domain validation and immutable-provenance errors", async () => {
    const org = createOrg({ name: "Acme" });
    const invalid = await PATCH(
      new NextRequest(`http://localhost/api/orgs/${org.id}`, {
        method: "PATCH",
        body: JSON.stringify({ domain: "acme" }),
      }),
      { params: Promise.resolve({ id: org.id }) },
    );
    expect(invalid.status).toBe(400);
    await expect(invalid.json()).resolves.toMatchObject({
      code: "VALIDATION_ERROR",
      details: { field: "domain", code: "NO_TLD" },
    });

    const immutable = await PATCH(
      new NextRequest(`http://localhost/api/orgs/${org.id}`, {
        method: "PATCH",
        body: JSON.stringify({ createdSource: "agent" }),
      }),
      { params: Promise.resolve({ id: org.id }) },
    );
    expect(immutable.status).toBe(400);
    await expect(immutable.json()).resolves.toMatchObject({ code: "IMMUTABLE_PROVENANCE" });
  });

  describe("with what the form was opened with (#938)", () => {
    const patch = (id: string, body: unknown) => PATCH(
      new NextRequest(`http://localhost/api/orgs/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
      { params: Promise.resolve({ id }) },
    );
    const create = () => {
      const { id } = createOrg({ name: "Acme", tags: ["one"] });
      updateOrg(id, { industry: "Tea", tags: ["one", "two"] }, { source: "agent", tag: "agent:update_org" });
      return id;
    };

    it("refuses the form's save of a field that is stored differently, and names only that field", async () => {
      const id = create();
      const response = await patch(id, { industry: "Coffee", location: "Oslo", openedWith: { industry: [null], location: [null] }, updatedVia: "manual" });
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({ error: expect.any(String), code: "CHANGED_MEANWHILE", details: { stored: { industry: "Tea" } } });
      expect(getOrgDTO(id)).toMatchObject({ industry: "Tea", location: null });
    });

    it.each([
      ["without openedWith", { updatedVia: "manual" }],
      ["without updatedVia", { openedWith: { industry: [null], tags: [["one"]] } }],
      ["with a text as openedWith", { openedWith: "x", updatedVia: "manual" }],
      ["with a list as openedWith", { openedWith: ["industry"], updatedVia: "manual" }],
      ["with null as openedWith", { openedWith: null, updatedVia: "manual" }],
      ["with an empty openedWith", { openedWith: {}, updatedVia: "manual" }],
      ["with other fields in openedWith", { openedWith: { colour: ["red"] }, updatedVia: "manual" }],
      ["with a value of another kind in openedWith", { openedWith: { industry: [5], tags: [["one"]] }, updatedVia: "manual" }],
      ["with a value that isn't in a list in openedWith", { openedWith: { industry: "Milk", tags: [["one"]] }, updatedVia: "manual" }],
      ["with no value in openedWith", { openedWith: { industry: [], tags: [["one"]] }, updatedVia: "manual" }],
      ["with tags that aren't texts in openedWith", { openedWith: { tags: [[1]] }, updatedVia: "manual" }],
    ])("replaces the values and the whole list of tags %s, as before", async (_, extra) => {
      const id = create();
      const response = await patch(id, { industry: "Coffee", tags: ["three"], ...extra });
      expect(response.status).toBe(200);
      expect(getOrgDTO(id)).toMatchObject({ industry: "Coffee", tags: ["three"] });
    });

    it("refuses more than 50 tags as before when they don't come from the form", async () => {
      const id = createOrg({ name: "Alder" }).id;
      const tags = Array.from({ length: 51 }, (_one, at) => `tag ${at}`);
      for (const more of [{}, { updatedVia: "manual" }, { openedWith: { tags: [tags] } }, { openedWith: { industry: [null] }, updatedVia: "manual" }]) {
        const response = await patch(id, { tags, ...more });
        expect([response.status, await response.json()]).toEqual([400, { error: "Validation failed", code: "VALIDATION_ERROR", details: { formErrors: [], fieldErrors: { tags: ["Array must contain at most 50 element(s)"] } } }]);
      }
    });

    it("saves into a merged company as before when openedWith is empty, and refuses the form", async () => {
      const id = create();
      mergeOrgs({ primaryOrgId: createOrg({ name: "Birch" }).id, secondaryOrgIds: [id], options: { force: true } });
      expect((await patch(id, { industry: "Milk", openedWith: {}, updatedVia: "manual" })).status).toBe(200);
      expect((await patch(id, { industry: "Coffee", openedWith: { industry: ["Milk"] }, updatedVia: "manual" })).status).toBe(409);
      expect(getOrgDTO(id)!.industry).toBe("Milk");
    });

    it.each([[""], ["  "], [null]])("takes an empty text for none (%j)", async (empty) => {
      const id = create();
      expect((await patch(id, { industry: empty })).status).toBe(200);
      expect((await patch(id, { industry: "Coffee", openedWith: { industry: [null] }, updatedVia: "manual" })).status).toBe(200);
      expect((await patch(id, { industry: empty })).status).toBe(200);
      expect((await patch(id, { industry: null, openedWith: { industry: ["Coffee"] }, updatedVia: "manual" })).status).toBe(200);
    });
  });
});
