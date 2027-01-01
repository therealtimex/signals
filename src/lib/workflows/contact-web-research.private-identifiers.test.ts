import { describe, expect, it } from "vitest";
import {
  buildContactWebResearchQuery,
  buildContactWebResearchRefinedQuery,
} from "@/lib/contacts/web-research-query";
import {
  buildContactWebResearchBriefSection,
  buildContactWebResearchTemplateConfig,
  resolveContactWebResearchKnownProfileCandidates,
  resolveContactWebResearchPrimaryIdentity,
  type ContactWebResearchBriefContact,
} from "@/lib/workflows/contact-web-research";

/** Research uses names, companies and public handles, never a phone number or an email address (#743). */

type Identity = ContactWebResearchBriefContact["identities"][number];

const PHONE = "+1 555 010 0222";
const DIGITS = "15550100222";
const EMAIL = "robin@example.com";
const NO_SEARCH =
  "No search is prepared: this contact has no name, company or public handle that may be searched for.";
const RULE = "Never put a person's phone number or their email address, whole or masked, into a web search";

function identity(overrides: Partial<Identity>): Identity {
  return {
    id: `identity-${overrides.platform}`,
    platformUserId: "opaque",
    platformHandle: null,
    platformUrl: null,
    isPrimary: 0,
    isActive: 1,
    provenanceKind: null,
    provenanceSourceUrl: null,
    ...overrides,
  } as Identity;
}

const TARGET = {
  targetId: "target-linkedin", platform: "linkedin", source: "default", sessionName: "signals-publish",
  startUrl: "https://www.linkedin.com/in/current", expectedHandle: "/in/current", verifiedHandle: "/in/current",
  leaseId: "lease", leaseExpiresAt: 1_800_000_000, preparedAt: 1_799_999_400,
} as const;

const whatsApp = identity({
  platform: "whatsapp", platformUserId: `${DIGITS}@s.whatsapp.net`, platformHandle: PHONE, platformUrl: `https://wa.me/${DIGITS}`,
});
const gmail = identity({ platform: "gmail", platformUserId: EMAIL, platformHandle: EMAIL });
const telegram = identity({ platform: "telegram", platformHandle: "robin_private" });
const x = identity({ platform: "x", platformHandle: "RobinSample" });

function contact(overrides: Partial<ContactWebResearchBriefContact> = {}): ContactWebResearchBriefContact {
  return {
    id: "contact-robin", name: "Robin Sample", company: "Acme", title: null, headline: null, location: null,
    website: null, profileUrl: null, enrichmentScore: 10, identities: [], email: null, ...overrides,
  };
}

function brief(person: ContactWebResearchBriefContact): string {
  return buildContactWebResearchBriefSection({
    workflowRunId: "run-743",
    config: { ...buildContactWebResearchTemplateConfig(), contactId: person.id },
    signalsBaseUrl: "http://127.0.0.1:3010",
    context: {
      contact: person,
      arppMissing: [],
      researchTarget: TARGET,
    },
  });
}

it("the brief asks for the address of every search in the report, and not in log_interaction", () => {
  const text = brief(contact());
  expect(text).toContain("Report the address of every search you opened in visitedUrls, too, exactly as you opened it.");
  expect(text).toContain("log_interaction with the pages you visited, without the addresses of searches");
});

/** The number in any notation, the address, and the private Telegram name. */
function expectNothingPrivate(text: string) {
  expect(decodeURIComponent(text.replace(/%(?![0-9a-f]{2})/gi, "%25")).replace(/[\s().-]/g, "")).not.toContain("5550100222");
  expect(text).not.toMatch(/robin(@|%40)example/i);
  expect(text).not.toContain("robin_private");
  expect(text).not.toMatch(/wa\.me|t\.me\//);
}

describe("queries of Contact Web Research", () => {
  it("take the handles of public profiles only", () => {
    const person = contact({ identities: [whatsApp, gmail, telegram, x] });
    expect(buildContactWebResearchQuery(person)).toBe("Robin Sample Acme @RobinSample");
    expect(buildContactWebResearchRefinedQuery(person)).toBe('"Robin Sample" "Acme" "@RobinSample" linkedin');
  });

  it.each([PHONE, DIGITS, EMAIL])("leave out a handle of the form %s on every platform", (handle) => {
    for (const platform of ["x", "linkedin", "substack", "instagram", "facebook", "threads", "tiktok", "youtube", "bluesky"] as const) {
      const person = contact({ identities: [identity({ platform, platformHandle: handle })] });
      expect(buildContactWebResearchQuery(person), platform).toBe("Robin Sample Acme");
      expect(buildContactWebResearchRefinedQuery(person), platform).toBe('"Robin Sample" "Acme" linkedin');
    }
  });

  it.each(["name", "company", "title", "headline", "location"] as const)("cut a number and an address out of the %s", (field) => {
    for (const secret of [PHONE, DIGITS, "+1 555 ••• ••22", "+1555****222", EMAIL]) {
      const query = buildContactWebResearchQuery({ name: "Robin Sample", [field]: `Kestrel ${secret}` });
      expect(query, secret).toContain("Kestrel");
      expect(query, secret).not.toMatch(/555|222|22|[•*@]/);
    }
  });

  it("are empty when nothing is left to search for", () => {
    for (const name of [PHONE, DIGITS, EMAIL, "+1 555 ••• ••22"]) {
      const person = contact({ name, company: null, location: "London", identities: [whatsApp, gmail] });
      expect(buildContactWebResearchQuery(person), name).toBe("");
      expect(buildContactWebResearchRefinedQuery(person), name).toBe("");
    }
  });
});

describe("pages that Contact Web Research opens", () => {
  const urls = (person: ContactWebResearchBriefContact) =>
    resolveContactWebResearchKnownProfileCandidates(person).map(({ url }) => url);

  it("are public profiles only", () => {
    expect(urls(contact({ identities: [whatsApp, gmail, telegram, x] }))).toEqual(["https://x.com/RobinSample"]);
  });

  it("leave out the contact's own page when it belongs to a private account", () => {
    expect(urls(contact({ profileUrl: `https://wa.me/${DIGITS}` }))).toEqual([]);
    expect(urls(contact({ profileUrl: "https://t.me/robin_private" }))).toEqual([]);
    // The address itself says nothing about the account, so its platform decides.
    const card = "https://card.example/robin";
    expect(urls(contact({ profileUrl: card, identities: [identity({ platform: "gmail", platformUrl: card })] }))).toEqual([]);
    expect(urls(contact({ identities: [identity({ platform: "telegram", platformUrl: card })] }))).toEqual([]);
    expect(urls(contact({ profileUrl: card }))).toEqual([card]);
    expect(urls(contact({ profileUrl: "https://robin.example/about" }))).toEqual(["https://robin.example/about"]);
  });

  it("leave out an address with a number or an email address in it", () => {
    for (const platformUrl of [
      `https://wa.me/${DIGITS}`,
      `https://www.facebook.com/${DIGITS}`,
      "https://www.facebook.com/search?q=%2B1%20555%20010%200222",
      "https://www.linkedin.com/in/robin%40example.com",
    ]) {
      expect(urls(contact({ identities: [identity({ platform: "facebook", platformUrl })] })), platformUrl).toEqual([]);
      expect(urls(contact({ profileUrl: platformUrl })), platformUrl).toEqual([]);
    }
  });

  it("keep pages whose number is an account ID", () => {
    for (const platformUrl of ["https://x.com/i/user/568879807", "https://www.facebook.com/profile.php?id=100012345678901"]) {
      expect(urls(contact({ identities: [identity({ platform: "x", platformUrl })] }))).toEqual([platformUrl]);
    }
  });
});

describe("the brief of Contact Web Research", () => {
  it("has no number and no address, also for a confirmed private account", () => {
    for (const secret of [whatsApp, gmail, telegram]) {
      const primary = { ...secret, isPrimary: 1, provenanceKind: "self_declared" as const, provenanceSourceUrl: `https://wa.me/${DIGITS}` };
      const person = contact({
        name: secret.platform === "gmail" ? EMAIL : PHONE,
        company: null,
        profileUrl: secret.platformUrl,
        aliases: [PHONE, EMAIL],
        identities: [primary],
      });
      expect(resolveContactWebResearchPrimaryIdentity(person)).toEqual({ identity: null, provenanceUsed: "unknown" });
      expectNothingPrivate(brief(person));
    }
  });

  it("takes the confirmed branch from a public account beside a private one", () => {
    const person = contact({ identities: [{ ...whatsApp, isPrimary: 1 }, { ...x, provenanceKind: "self_declared" }] });
    expect(resolveContactWebResearchPrimaryIdentity(person)).toMatchObject({ identity: { id: x.id }, provenanceUsed: "self_declared" });
  });

  it("cuts a number and an address out of the known aliases of a confirmed public account", () => {
    const confirmed = { ...x, isPrimary: 1, provenanceKind: "self_declared" as const };
    const text = brief(contact({ identities: [confirmed], aliases: [`Bob ${PHONE}`, PHONE, EMAIL, "Robbie"] }));
    expect(text).toContain('Known aliases (already stored, do not resend): "Bob", "Robbie".');
    expectNothingPrivate(text);
  });

  it("has nothing private from any field of a confirmed public account", () => {
    const confirmed = identity({
      platform: "x", platformUserId: DIGITS, platformHandle: "RobinSample", platformUrl: `https://x.com/search?q=${DIGITS}`, isPrimary: 1,
      provenanceKind: "self_declared", provenanceSourceUrl: "https://t.me/robin_private",
    });
    const second = identity({ platform: "facebook", platformHandle: DIGITS, platformUrl: "https://www.facebook.com/robin.sample" });
    const text = brief(contact({ name: `Robin Sample ${PHONE}`, company: `Acme ${EMAIL}`, aliases: [PHONE, EMAIL], identities: [confirmed, second] }));
    expectNothingPrivate(text);
    expect(text).toContain("platform: x; URL: https://x.com/RobinSample.");
    expect(text).toContain('A visible display name that differs from "Robin Sample"');
    expect(text).toContain("No aliases are stored yet.");
    expect(text).toContain("handle: not shown; URL (stored): https://www.facebook.com/robin.sample");
  });

  it("names the page that declared a public account only when research may open it", () => {
    const declaredOn = (provenanceSourceUrl: string) =>
      brief(contact({ identities: [{ ...x, isPrimary: 1, provenanceKind: "self_declared", provenanceSourceUrl }] }));
    expect(declaredOn("https://robin.example/about")).toContain("declared on https://robin.example/about");
    for (const page of [`https://wa.me/${DIGITS}`, "https://t.me/robin_private", `https://robin.example/${DIGITS}`]) {
      expect(declaredOn(page)).not.toContain("declared on");
      expectNothingPrivate(declaredOn(page));
    }
  });

  it("falls back to the handle's own page when the stored address of a public account is private", () => {
    const person = contact({ identities: [{ ...x, platformUrl: `https://x.com/search?q=${DIGITS}` }] });
    expect(resolveContactWebResearchKnownProfileCandidates(person).map(({ url }) => url)).toEqual(["https://x.com/RobinSample"]);
  });

  it("shows a platform user ID only when it can't be taken for a phone number, and says when it leaves one out", () => {
    const line = (overrides: Partial<Identity>) => brief(contact({ identities: [identity({ platform: "facebook", platformUrl: "https://www.facebook.com/robin.sample", ...overrides })] }));
    const NOT_SHOWN = '"not shown" means that Signals has a value and leaves it out here.';
    for (const platformUserId of [DIGITS, "+1555****222"]) {
      expect(line({ platformUserId, platformHandle: platformUserId })).toContain("platform user ID: not shown; handle: not shown; URL (stored): https://www.facebook.com/robin.sample");
    }
    const older = line({ platform: "x", platformUserId: "568879807", platformHandle: "RobinSample", platformUrl: "https://x.com/RobinSample" });
    expect(older).toContain("platform user ID: not shown; handle: RobinSample;");
    expect(older).toContain(NOT_SHOWN);
    const handleOnly = line({ platformUserId: "robin.sample", platformHandle: DIGITS });
    expect(handleOnly).toContain("platform user ID: robin.sample; handle: not shown;");
    expect(handleOnly).toContain(NOT_SHOWN);
    const shown = line({ platformUserId: "robin.sample" });
    expect(shown).toContain("platform user ID: robin.sample; handle: not recorded;");
    expect(shown).not.toContain(NOT_SHOWN);
    expect(line({ platformUserId: "568879807", platform: "x", platformUrl: "https://x.com/i/user/568879807" })).toContain("platform user ID: 568879807;");
  });

  it("has a sentence of its own for a confirmed account whose page is left out", () => {
    const confirmed = { ...x, platformHandle: null, isPrimary: 1, provenanceKind: "self_declared" as const };
    const leftOut = brief(contact({ identities: [{ ...confirmed, platformUrl: `https://x.com/search?q=${DIGITS}` }] }));
    expect(leftOut).toContain("URL: not given, because research doesn't open the recorded page.");
    expect(brief(contact({ identities: [confirmed] }))).toContain("URL: no profile URL recorded.");
    for (const text of [leftOut, brief(contact({ identities: [confirmed] }))]) {
      expect(text).toContain("There is no page of this identity to open.");
      expect(text).not.toContain("Open it and mine it directly");
    }
    expect(brief(contact({ identities: [{ ...confirmed, platformHandle: "RobinSample" }] }))).toContain("Open it and mine it directly");
  });

  it("opens the page of an imported X follower without a name, and prepares no search", () => {
    const platformUrl = "https://x.com/i/user/568879807";
    const text = brief(contact({ name: "X user 568879807", company: null, identities: [identity({ platform: "x", platformUserId: "568879807", platformUrl })] }));
    expect(text).toContain(platformUrl);
    expect(text).toContain(NO_SEARCH);
  });

  it("cuts a number out of the employer's name", () => {
    const text = buildContactWebResearchBriefSection({
      workflowRunId: "run-743", config: {}, signalsBaseUrl: "http://127.0.0.1:3010",
      context: { contact: contact(), arppMissing: [], employer: { orgId: "org-1", name: `Acme ${PHONE}`, domain: null }, researchTarget: TARGET },
    });
    expect(text).toContain('Employer on record: "Acme" (organization ID org-1');
  });

  it("says in one sentence why there is no search", () => {
    const text = brief(contact({ name: PHONE, company: null, identities: [whatsApp] }));
    expect(text).toContain(NO_SEARCH);
    expect(text).not.toContain("google.com/search");
    expect(text).not.toMatch(/uery: ``/);
    expect(text).toContain("complete with partial=true and unresolvedFields including sameAs");
    expect(brief(contact())).not.toContain(NO_SEARCH);
    expect(brief(contact())).toContain("google.com/search");
  });

  it("has the rule for what the agent searches on its own", () => {
    expect(brief(contact())).toContain(RULE);
  });

  it("has the same business email step for a contact with a private address (#385)", () => {
    const emailStep = (person: ContactWebResearchBriefContact) => {
      const text = brief(person);
      const start = text.indexOf("### Business email");
      expect(start).toBeGreaterThan(-1);
      return text.slice(start, text.indexOf("\n### ", start + 1));
    };
    expect(emailStep(contact({ identities: [gmail, whatsApp], email: EMAIL }))).toBe(emailStep(contact()));
  });
});
