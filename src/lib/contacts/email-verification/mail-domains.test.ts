import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { orgDomains } from "@/lib/db/schema";
import { addOrgDomainAlias, createOrg } from "@/lib/db/queries/orgs";
import { resetCoreTables } from "@/test/db";
import { eventLoopTurn } from "@/test/event-loop-turn";
import { checkOrgMailDomains } from "./mail-domains";

describe("company mail-domain checks", () => {
  beforeEach(resetCoreTables);

  it("stores MX evidence through an injected resolver", async () => {
    const org = createOrg({ name: "MX Co", domain: "mx.example" });
    const resolver = vi.fn().mockResolvedValue([{ exchange: "mail.mx.example", priority: 10 }]);
    await checkOrgMailDomains(org.id, resolver);
    expect(db.select().from(orgDomains).where(eq(orgDomains.orgId, org.id)).get()).toMatchObject({
      mxStatus: "ok",
      mailCheckedAt: expect.any(Number),
    });
  });

  /** What Node's resolver rejects with: an error with the resolver's code. */
  const refusal = (code: string) => Object.assign(new Error(`queryMx ${code} mx.example`), { code });
  const stored = (orgId: string) =>
    db.select().from(orgDomains).where(eq(orgDomains.orgId, orgId)).all()
      .map(({ domain, mxStatus, mailEvidence }) => ({ domain, mxStatus, mailEvidence }));

  it.each([
    ["an empty answer", async () => [], "none"],
    ["no mail server for the name", async () => { throw refusal("ENODATA"); }, "none"],
    ["no such name", async () => { throw refusal("ENOTFOUND"); }, "none"],
    ["a name server that fails", async () => { throw refusal("ESERVFAIL"); }, "error"],
    ["no name server in reach", async () => { throw refusal("ECONNREFUSED"); }, "error"],
    ["an answer that comes too late for the resolver", async () => { throw refusal("ETIMEOUT"); }, "error"],
    ["an error without a code", async () => { throw new Error("no code"); }, "error"],
  ])("stores what %s means", async (_case, resolver, mxStatus) => {
    const org = createOrg({ name: "MX Co", domain: "mx.example" });
    await expect(checkOrgMailDomains(org.id, resolver)).resolves.toEqual([{ domain: "mx.example", mxStatus, records: [] }]);
    expect(stored(org.id)).toEqual([{ domain: "mx.example", mxStatus, mailEvidence: '{"mx":[]}' }]);
  });

  it("stores the answer for one domain while another is still waited for", async () => {
    const org = createOrg({ name: "MX Co", domain: "mx.example" });
    addOrgDomainAlias(org.id, "late.example");
    let answerLate = (_records: { exchange: string; priority: number }[]) => {};
    const checked = checkOrgMailDomains(org.id, (domain) => domain === "late.example"
      ? new Promise((resolve) => { answerLate = resolve; })
      : Promise.resolve([{ exchange: "mail.mx.example", priority: 10 }]));
    const statuses = () => Object.fromEntries(stored(org.id).map(({ domain, mxStatus }) => [domain, mxStatus]));
    await eventLoopTurn();
    expect(statuses()).toEqual({ "mx.example": "ok", "late.example": "unknown" });
    answerLate([{ exchange: "mail.late.example", priority: 10 }]);
    await checked;
    expect(statuses()).toEqual({ "mx.example": "ok", "late.example": "ok" });
  });
});
