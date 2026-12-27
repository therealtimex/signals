import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { createContact } from "@/lib/db/queries/contacts";
import { createOrg } from "@/lib/db/queries/orgs";
import { orgs } from "@/lib/db/schema";
import { readContactWebResearchEmployer } from "@/lib/workflows/contact-web-research-employer";
import { resetCoreTables } from "@/test/db";

describe("readContactWebResearchEmployer", () => {
  beforeEach(() => resetCoreTables());

  function employed(options: { domain?: string; orgScope?: "local_only"; jobScope?: "local_only"; isCurrent?: boolean } = {}) {
    const person = createContact({ name: "Jordan Lee" });
    const org = createOrg({ name: "Acme", ...(options.domain ? { domain: options.domain } : {}) });
    if (options.orgScope) db.update(orgs).set({ scope: options.orgScope }).where(eq(orgs.id, org.id)).run();
    createContactEmployment({
      contactId: person.id, orgId: org.id, source: "test", isCurrent: options.isCurrent ?? true,
      ...(options.jobScope ? { scope: options.jobScope } : {}),
    });
    return { person, org };
  }

  it("reads the current employer and its domain", () => {
    const { person, org } = employed({ domain: "acme.example" });
    expect(readContactWebResearchEmployer(person.id)).toEqual({ orgId: org.id, name: "Acme", domain: "acme.example" });
  });

  it("leaves out a private company, a private job and a former one", () => {
    for (const options of [{ orgScope: "local_only" }, { jobScope: "local_only" }, { isCurrent: false }] as const) {
      const { person } = employed({ domain: `${Object.keys(options)[0]!.toLowerCase()}.example`, ...options });
      expect(readContactWebResearchEmployer(person.id), JSON.stringify(options)).toBeNull();
    }
  });

  it("gives no domain for free mail or a company without one", () => {
    expect(readContactWebResearchEmployer(employed({ domain: "gmail.com" }).person.id)).toMatchObject({ domain: null });
    expect(readContactWebResearchEmployer(employed().person.id)).toMatchObject({ domain: null });
  });
});
