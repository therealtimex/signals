import { beforeEach, describe, expect, it } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { listContactEmployments } from "@/lib/db/queries/contact-employments";
import { getOrgById } from "@/lib/db/queries/orgs";
import { resetCoreTables } from "@/test/db";

type Row = Record<string, unknown>;
const ACCOUNT = { platform: "x", platformUserId: "annprobe", platformHandle: "annprobe" };
const create = (input: Row) => invokeAgentTool("create_contact", { name: "Ann Probe", ...input }) as Promise<Row>;
const jobs = (id: string) => listContactEmployments(id).map((job) => [getOrgById(job.orgId)!.name, job.title, job.isCurrent]);

describe("create_contact that meets a contact it knows (#811)", () => {
  beforeEach(() => resetCoreTables());

  it.each([
    { name: "a job at another company", known: { company: "Globex" }, sent: { company: "Acme", title: "CTO" }, after: [["Globex", null, true]] },
    { name: "a job at another company, with a title", known: { company: "Globex", title: "Chair" }, sent: { company: "Acme", title: "CTO" }, after: [["Globex", "Chair", true]] },
    { name: "a job at the company", known: { company: "Acme" }, sent: { company: "ACME", title: "CTO" }, after: [["Acme", "CTO", true]] },
    { name: "a job at the company with its legal form", known: { company: "Acme Inc" }, sent: { company: "Acme", title: "CTO" }, after: [["Acme Inc", "CTO", true]] },
    { name: "a job at the company in another spelling", known: { company: "Acme Inc" }, sent: { company: "Acme Inc.", title: "CTO" }, after: [["Acme Inc", "CTO", true]] },
    { name: "a job at the company without its legal form", known: { company: "Acme" }, sent: { company: "Acme Inc.", title: "CTO" }, after: [["Acme", "CTO", true]] },
    { name: "two companies whose Latin letters are the same", known: { company: "東芝 AG" }, sent: { company: "日立 AG", title: "CTO" }, after: [["東芝 AG", null, true]] },
    { name: "two companies whose names have no Latin letter", known: { company: "東芝" }, sent: { company: "日立", title: "CTO" }, after: [["東芝", null, true]] },
    { name: "no job", known: {}, sent: { company: "Acme", title: "CTO" }, after: [["Acme", "CTO", true]] },
    { name: "no company sent", known: { company: "Globex" }, sent: { title: "CTO" }, after: [["Globex", "CTO", true]] },
    { name: "a blank company sent", known: { company: "Globex" }, sent: { company: " ", title: "CTO" }, after: [["Globex", "CTO", true]] },
    { name: "a past job at the company", known: { employments: [{ orgName: "Acme", isCurrent: false }, { orgName: "Globex", isCurrent: true }] },
      sent: { company: "Acme", title: "CTO" }, after: [["Acme", null, false], ["Globex", null, true]] },
  ])("puts a title on no job at another company: $name", async ({ known, sent, after }) => {
    const { id } = await create({ ...ACCOUNT, ...known });

    expect(await create({ ...ACCOUNT, ...sent })).toMatchObject({ id, isExisting: true });

    expect(jobs(id as string).sort()).toEqual(after);
  });
});
