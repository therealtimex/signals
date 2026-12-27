import { beforeEach, describe, expect, it } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { createContactChannel, listContactChannels } from "@/lib/db/queries/contact-channels";
import { createContact } from "@/lib/db/queries/contacts";
import { resetCoreTables } from "@/test/db";
import {
  buildContactWebResearchBriefSection,
  buildContactWebResearchTemplateConfig,
  type ContactWebResearchBriefContact,
  type ContactWebResearchEmployer,
} from "@/lib/workflows/contact-web-research";

const contact: ContactWebResearchBriefContact = {
  id: "contact-1", name: "Jordan Lee", company: "Acme", title: "Cook", headline: null, location: null,
  website: "https://jordan.example", profileUrl: null, enrichmentScore: 20, identities: [], email: null,
};

function briefFor(employer?: ContactWebResearchEmployer | null, isMailboxCheckOn?: boolean): string {
  return buildContactWebResearchBriefSection({
    workflowRunId: "run-1",
    config: { ...buildContactWebResearchTemplateConfig(), contactId: contact.id },
    signalsBaseUrl: "http://127.0.0.1:3010",
    context: {
      contact,
      arppMissing: [],
      employer,
      isMailboxCheckOn,
      researchTarget: {
        targetId: "target-linkedin", platform: "linkedin", source: "default", sessionName: "signals-publish",
        startUrl: "https://www.linkedin.com/in/current", expectedHandle: "/in/current", verifiedHandle: "/in/current",
        leaseId: "lease-research", leaseExpiresAt: 1_800_000_000, preparedAt: 1_799_999_400,
      },
    },
  });
}

function emailSection(brief: string): string {
  const start = brief.indexOf("### Business email");
  expect(start).toBeGreaterThan(-1);
  return brief.slice(start, brief.indexOf("\n### ", start + 1));
}

describe("the business email step of the brief (#385)", () => {
  it("comes after the mining gate and the search, and only for a confirmed person", () => {
    const brief = briefFor();
    expect(brief.indexOf("### Business email")).toBeGreaterThan(brief.indexOf("### Verified LinkedIn profile mining gate"));
    expect(brief.indexOf("### Business email")).toBeGreaterThan(brief.indexOf("### Ambiguity and refined search"));
    expect(brief.indexOf("### Business email")).toBeLessThan(brief.indexOf("### Tool sequence"));
    expect(emailSection(brief)).toContain("Skip it when ambiguous=true");
  });

  it("has a budget of its own for pages, domains and time", () => {
    const section = emailSection(briefFor());
    expect(section).toContain("at most 3 page visits, 2 registrable domains and about 60 seconds, and no search");
    expect(briefFor()).toContain("The business email step has its own budget.");
  });

  it("names the employer on record with its domain, and none when there is none", () => {
    const section = emailSection(briefFor({ orgId: "org-1", name: "Acme", domain: "acme.example" }));
    expect(section).toContain('Employer on record: "Acme" (organization ID org-1, domain acme.example)');
    expect(emailSection(briefFor(null))).not.toContain("Employer on record");
    expect(emailSection(briefFor())).not.toContain("Employer on record");
  });

  it("asks for the exact visible address of this person, with the page as evidence", () => {
    const section = emailSection(briefFor());
    expect(section).toContain("enrich_contact with observedEmails");
    expect(section).toContain("evidenceUrl");
    expect(section).toContain("shared mailbox");
  });

  it("predicts for this contact only, and names the four tools in order", () => {
    const section = emailSection(briefFor());
    const at = ["get_org_email_intelligence", "generate_org_email_candidates", "list_email_candidates", "update_email_candidate"]
      .map((tool) => section.indexOf(tool));
    expect(at.every((index) => index > -1)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(section).toContain('contactIds ["contact-1"]');
    expect(section).not.toContain("infer_org_email_pattern");
    expect(section).not.toContain("includePredicted");
  });

  it("allows one mailbox check when the operator switched it on, and none otherwise", () => {
    expect(emailSection(briefFor(null, true))).toContain("action probe once in this run, for one candidate whose status is predicted");
    for (const setting of [false, undefined]) {
      expect(emailSection(briefFor(null, setting))).toContain("Don't call update_email_candidate with action probe");
    }
  });

  it("says that a run without an address is a success, and asks for the pages", () => {
    const section = emailSection(briefFor());
    expect(section).toContain("A run without an address is a success");
    expect(section).toContain("result.emailPagesVisited");
  });
});

describe("the older rules of the brief and the email step (#385)", () => {
  it("the stop rule leads into the step", () => {
    expect(briefFor()).toContain("or the hop budget is exhausted. Then do the business email step, unless it is to be skipped, and stop.");
  });

  it("a login page in the step is skipped, and every rule about such pages says so", () => {
    const brief = briefFor();
    expect(emailSection(brief)).toContain("not in visitedUrls, emailPagesVisited, blockedUrls or errors, and leave partial as it is");
    for (const line of brief.split("\n").filter((text) => /in result\.blockedUrls|set partial=true\.?$|record the block/.test(text) && text.startsWith("- "))) {
      if (/About, Contact info, or Experience|auth_state_lost/.test(line)) continue;
      expect(line).toMatch(/business email step|same exception/);
    }
  });
});

describe("a published address (#385)", () => {
  beforeEach(() => resetCoreTables());

  const observed = {
    address: "jordan@acme.example",
    evidenceUrl: "https://acme.example/team",
    evidenceText: "Jordan Lee, Cook, jordan@acme.example",
  };

  it("is stored with the page as evidence and has the label Published", async () => {
    const person = createContact({ name: "Jordan Lee" });
    await invokeAgentTool("enrich_contact", { contactId: person.id, observedEmails: [observed] });
    const [channel] = listContactChannels(person.id);
    expect(channel).toMatchObject({
      value: "jordan@acme.example", label: "Published", isPrimary: true, isVerified: false,
    });
    expect(JSON.parse(channel!.metadata ?? "{}").contactWebResearch.observations).toEqual([
      expect.objectContaining({ evidenceUrl: observed.evidenceUrl, evidenceText: observed.evidenceText }),
    ]);
  });

  it("never replaces an existing primary or verified address", async () => {
    const person = createContact({ name: "Jordan Lee" });
    createContactChannel({
      contactId: person.id, channelType: "email", value: "lee@old.example", isPrimary: true, isVerified: true, source: "test",
    });
    await invokeAgentTool("enrich_contact", { contactId: person.id, observedEmails: [observed] });
    const channels = listContactChannels(person.id);
    expect(channels).toHaveLength(2);
    expect(channels.find((channel) => channel.value === "lee@old.example")).toMatchObject({ isPrimary: true, isVerified: true });
    expect(channels.find((channel) => channel.value === observed.address)).toMatchObject({ isPrimary: false, isVerified: false });
  });
});
