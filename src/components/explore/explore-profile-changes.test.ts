// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/contacts/[id]/runbook/[runbookId]/apply-deltas/route";
import { ContactExploreCardView } from "@/components/contact-explore-card";
import { ExploreContactDrawer } from "@/components/explore/explore-contact-drawer";
import { db } from "@/lib/db/client";
import { createContactEmployment, updateContactEmployment } from "@/lib/db/queries/contact-employments";
import { getContactExploreCard } from "@/lib/db/queries/contact-explore";
import { archiveContact, createContact, getContactById, updateContact } from "@/lib/db/queries/contacts";
import { createIdentity, updateIdentity } from "@/lib/db/queries/identities";
import { createOrg } from "@/lib/db/queries/orgs";
import { assembleRunbookEvidence } from "@/lib/db/queries/runbook-evidence";
import { completeRunbookJob, startRunbookJob } from "@/lib/db/queries/runbook-jobs";
import type { RelationshipGoal } from "@/lib/relationship-goals";
import type { ProfileDelta } from "@/lib/runbook/contract";
import { readContactRunbook } from "@/lib/runbook/research-job";
import { resetCoreTables } from "@/test/db";
import { profileDelta, runbookSynthesis } from "@/test/runbook-fixture";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }));

type Change = Partial<ProfileDelta> & Pick<ProfileDelta, "field" | "liveValue">;
const COMPANY: Change = { field: "company", liveValue: "Weekly Post" };
const TITLE: Change = { field: "title", liveValue: "Editor at large" };
const BIO: Change = { field: "bio", liveValue: "Covers local-first software." };
const CHANNEL: Change = { field: "primary_channel", liveValue: "https://x.com/ann" };
const ACCOUNT: Change = { field: "identity", liveValue: "https://mastodon.example/@ann" };

describe("suggested profile changes", () => {
  let container: HTMLDivElement;
  let root: Root;
  let applyAnswer: (() => Response | Promise<Response>) | null;
  const confirmations: Array<{ url: string; body: unknown }> = [];

  beforeEach(() => {
    resetCoreTables();
    refresh.mockClear();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    confirmations.length = 0;
    applyAnswer = null;
    vi.stubGlobal("fetch", vi.fn(serve));
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  });

  /** A confirmation goes through the real route, so a refusal and a saved row are the server's own. */
  async function serve(url: string, init?: RequestInit): Promise<Response> {
    const { pathname, searchParams, href } = new URL(url, "http://signals.test");
    const [, , , id, , runbookId] = pathname.split("/");
    if (pathname.endsWith("/apply-deltas")) {
      confirmations.push({ url, body: JSON.parse(String(init!.body)) });
      if (applyAnswer) return applyAnswer();
      return POST(new NextRequest(href, { method: "POST", body: String(init!.body) }), {
        params: Promise.resolve({ id, runbookId }),
      });
    }
    if (pathname.endsWith("/runbook")) {
      return Response.json(readContactRunbook(id, searchParams.get("goal") as RelationshipGoal, { includeLocalOnly: true }));
    }
    if (pathname.endsWith("/explore")) return Response.json(getContactExploreCard(id));
    return Response.json(getContactById(id));
  }

  function ann(options: { employed?: boolean; accounts?: boolean } = {}) {
    const { id } = createContact({ name: "Ann", relationshipGoal: "connect" });
    const accounts = options.accounts === false ? null : {
      linkedin: createIdentity({ contactId: id, platform: "linkedin", platformUserId: "ann-l", platformHandle: "ann-l", bio: "Covers startups.", isPrimary: 1 }).id,
      x: createIdentity({ contactId: id, platform: "x", platformUserId: "1", platformHandle: "ann", platformUrl: "https://x.com/ann" }).id,
    };
    if (options.employed !== false) {
      createContactEmployment({ contactId: id, orgId: createOrg({ name: "Daily Test" }).id, title: "Reporter", isCurrent: true, source: "test" });
    }
    return { id, accounts };
  }

  function research(contactId: string, deltas: Change[], scope: "shared" | "local_only" = "shared") {
    const { evidence, orgIds } = assembleRunbookEvidence(contactId, "connect")!;
    const started = startRunbookJob({
      contactId,
      goal: "connect",
      trigger: "user",
      promptVersion: 1,
      evidence,
      provenance: { scope, orgIds },
    });
    if (!("job" in started)) throw new Error("not started");
    const done = completeRunbookJob({
      jobId: started.job.id,
      synthesis: runbookSynthesis({ profileDeltas: deltas.map((delta) => profileDelta(delta)) }),
    });
    if (done.outcome !== "completed") throw new Error(JSON.stringify(done));
    return done.runbook.id;
  }

  async function settle() {
    await act(async () => {
      for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
      await new Promise((resolve) => setImmediate(resolve));
      for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
    });
  }

  async function show(contactId: string, archived = false) {
    const explore = getContactExploreCard(contactId)!;
    // An archived contact has the playbook only with a shared persona.
    if (archived) explore.persona = { ...explore.persona, visibility: "shared", interests: ["AI"] };
    await act(async () => {
      root.render(createElement(ContactExploreCardView, { contactId, explore, archived }));
    });
    await settle();
  }

  async function click(target: HTMLElement) {
    await act(async () => {
      target.focus();
      target.click();
    });
    await settle();
  }

  const group = () =>
    [...document.body.querySelectorAll("h4")].find((node) => node.textContent === "Suggested profile changes")?.parentElement as HTMLElement;
  const text = () => group().textContent!.replace(/\s+/g, " ");
  const box = (value: string) =>
    [...group().querySelectorAll("li")].find((row) => row.textContent!.includes(value))!.querySelector<HTMLElement>('[role="checkbox"]');
  const applyButton = () => [...group().querySelectorAll("button")].find((node) => node.textContent?.startsWith("Apply"));
  const alert = () => group().querySelector('[role="alert"]')?.textContent;
  async function confirm(...values: Change[]) {
    for (const { liveValue } of values) await click(box(liveValue)!);
    await click(applyButton()!);
  }

  it("shows the old value, the whole new one and its source, and chooses nothing", async () => {
    const { id } = ann();
    const long = `Covers ${"local-first ".repeat(80)}software.`;
    research(id, [TITLE, COMPANY, { ...BIO, liveValue: long }]);
    await show(id);
    expect([...group().querySelectorAll("li p:first-child")].map((node) => node.textContent)).toEqual(["Company", "Job title", "Bio"]);
    expect(text()).toContain("At the time of the research: Daily Test");
    expect(text()).toContain("New: Weekly Post");
    expect(group().textContent).toContain(long);
    expect(group().querySelector<HTMLAnchorElement>("a")!.rel).toBe("noopener noreferrer nofollow");
    expect([...group().querySelectorAll('[role="checkbox"]')].map((node) => node.getAttribute("aria-checked"))).toEqual(["false", "false", "false"]);
    const names = box("Weekly Post")!.getAttribute("aria-labelledby")!.split(" ").map((part) => document.getElementById(part)!.textContent);
    expect(names).toEqual(["Company", "New: Weekly Post"]);
    expect(applyButton()).toBeUndefined();
    expect(confirmations).toEqual([]);
  });

  it("saves the chosen changes with one confirmation, and then shows the contact's values", async () => {
    const { id } = ann();
    const runbookId = research(id, [COMPANY, TITLE, BIO, CHANNEL]);
    await show(id);
    await click(box("Weekly Post")!);
    expect(text()).toContain("The contact gets the new company without a job title. The old job stays in its history.");
    await click(box("Editor at large")!);
    expect(text()).not.toContain("without a job title");
    expect(applyButton()!.textContent).toBe("Apply 2 changes");
    await click(applyButton()!);

    expect(confirmations).toEqual([
      {
        url: `/api/contacts/${id}/runbook/${runbookId}/apply-deltas?includeLocalOnly=true`,
        body: {
          changes: [
            { field: "company", crmValue: "Daily Test", liveValue: "Weekly Post" },
            { field: "title", crmValue: "Reporter", liveValue: "Editor at large" },
          ],
        },
      },
    ]);
    expect(getContactById(id)).toMatchObject({ company: "Weekly Post", title: "Editor at large", bio: "Covers startups." });
    expect(document.activeElement?.textContent).toBe("Saved: company and job title.");
    expect(refresh).toHaveBeenCalledOnce();
    expect(box("Weekly Post")).toBeNull();
    expect(box("Editor at large")).toBeNull();
    expect(text().match(/In the contact/g)).toHaveLength(2);
    expect(box("Covers local-first software.")!.getAttribute("aria-checked")).toBe("false");
    expect(applyButton()).toBeUndefined();
  });

  it("knows a saved value again when the page is opened later, and doesn't take the headline for the title", async () => {
    const { id, accounts } = ann();
    updateIdentity(accounts!.linkedin, { headline: "Editor at large" });
    research(id, [COMPANY, TITLE]);
    await show(id);
    expect(box("Editor at large")).not.toBeNull();
    await confirm(COMPANY, TITLE);
    act(() => root.unmount());
    root = createRoot(container);
    await show(id);
    expect(text().match(/In the contact/g)).toHaveLength(2);
  });

  it("lets one of two suggestions for a field be chosen, and a choice be taken back", async () => {
    const { id } = ann();
    const other: Change = { field: "company", liveValue: "Evening Post" };
    research(id, [COMPANY, other]);
    await show(id);
    expect(text()).toContain("only one can be chosen");
    await click(box("Weekly Post")!);
    await click(box("Evening Post")!);
    expect(box("Weekly Post")!.getAttribute("aria-checked")).toBe("false");
    expect(applyButton()!.textContent).toBe("Apply 1 change");
    await click(box("Evening Post")!);
    expect(applyButton()).toBeUndefined();
  });

  it("drops the choices when a newer runbook takes the place of this one", async () => {
    const { id } = ann();
    research(id, [COMPANY]);
    await show(id);
    await click(box("Weekly Post")!);
    research(id, [COMPANY, BIO]);
    await comeBack();
    expect(ticked()).toEqual([]);
    expect(applyButton()).toBeUndefined();
    await click(box(BIO.liveValue)!);
    await click(applyButton()!);
    expect(sentFields()).toEqual([["bio"]]);
  });

  /** The page is visible again, which reads the runbook again. */
  async function comeBack() {
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    await settle();
  }
  const ticked = () =>
    [...group().querySelectorAll('[role="checkbox"][aria-checked="true"]')].map((node) => node.closest("li")!.querySelector("p")!.textContent);
  const sentFields = () =>
    confirmations.map(({ body }) => (body as { changes: Array<{ field: string }> }).changes.map(({ field }) => field));

  it("keeps the choices when the runbook is read again, and sends what the boxes show", async () => {
    const { id } = ann();
    research(id, [COMPANY, TITLE, BIO]);
    await show(id);
    await click(box("Weekly Post")!);
    await click(box("Editor at large")!);
    await comeBack();
    expect(ticked()).toEqual(["Company", "Job title"]);
    expect(applyButton()!.textContent).toBe("Apply 2 changes");

    await click(box("Editor at large")!);
    expect(ticked()).toEqual(["Company"]);
    await comeBack();
    await click(box(BIO.liveValue)!);
    expect(ticked()).toEqual(["Company", "Bio"]);
    expect(applyButton()!.textContent).toBe("Apply 2 changes");
    await click(applyButton()!);
    expect(sentFields()).toEqual([["company", "bio"]]);
    expect(getContactById(id)!.title).toBeNull();
  });

  it.each([
    ["is gone", []],
    ["has another new value", [{ ...COMPANY, liveValue: "Evening Post" }]],
    ["has another old value", [{ ...COMPANY, crmValue: "Morning Post" }]],
    ["has another source", [{ ...COMPANY, crmValue: "Daily Test", sourceUrl: "https://example.com/other" }]],
  ] as Array<[string, Change[]]>)("drops a choice whose suggestion %s", async (_kind, now) => {
    const { id } = ann();
    const runbookId = research(id, [COMPANY, BIO]);
    await show(id);
    await click(box("Weekly Post")!);
    const bio = { ...BIO, crmValue: "Covers startups." };
    db.$client.prepare("UPDATE contact_runbooks SET profile_deltas = ? WHERE id = ?").run(
      JSON.stringify([...now, bio].map((delta) => profileDelta(delta))),
      runbookId,
    );
    await comeBack();
    expect(ticked()).toEqual([]);
    expect(applyButton()).toBeUndefined();
    await click(box(BIO.liveValue)!);
    expect(applyButton()!.textContent).toBe("Apply 1 change");
    await click(applyButton()!);
    expect(sentFields()).toEqual([["bio"]]);
  });

  it("offers no confirmation once the contact is archived", async () => {
    const { id } = ann();
    research(id, [COMPANY]);
    await show(id);
    await click(box("Weekly Post")!);
    archiveContact(id, "test");
    await show(id, true);
    expect(applyButton()).toBeUndefined();
  });

  it("sends one request for two clicks", async () => {
    const { id } = ann();
    research(id, [COMPANY]);
    await show(id);
    let release = (_: Response) => {};
    applyAnswer = () => new Promise((resolve) => (release = resolve));
    await click(box("Weekly Post")!);
    const button = applyButton()!;
    await click(button);
    await click(button);
    expect(confirmations).toHaveLength(1);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    await act(async () => release(Response.json({ changes: [{ field: "company", outcome: "already_applied" }] })));
    await settle();
    expect(document.activeElement?.textContent).toBe("The contact already had this: company.");
  });

  it("changes no choice while a save runs", async () => {
    const { id } = ann();
    const runbookId = research(id, [COMPANY, BIO]);
    await show(id);
    let release = () => {};
    applyAnswer = () =>
      new Promise((resolve) => {
        release = () =>
          resolve(
            POST(new NextRequest("http://signals.test/x", { method: "POST", body: JSON.stringify(confirmations[0].body) }), {
              params: Promise.resolve({ id, runbookId }),
            }),
          );
      });
    await confirm(COMPANY);
    for (const value of ["Weekly Post", BIO.liveValue]) {
      await click(box(value)!);
      expect(document.activeElement).toBe(box(value));
      expect(box(value)!.getAttribute("aria-disabled")).toBe("true");
      expect(ticked()).toEqual(["Company"]);
      expect(applyButton()!.textContent).toBe("Apply 1 change");
    }
    await act(async () => release());
    await settle();
    expect(sentFields()).toEqual([["company"]]);
    expect(text()).toContain("Saved: company.");
    expect(box(BIO.liveValue)!.getAttribute("aria-disabled")).toBe("false");
    await click(box(BIO.liveValue)!);
    expect(ticked()).toEqual(["Bio"]);
  });

  it("shows a suggestion that is listed twice only once", async () => {
    const { id } = ann();
    research(id, [COMPANY, COMPANY, BIO, { ...BIO, sourceUrl: "https://example.com/other" }]);
    await show(id);
    expect([...group().querySelectorAll("li p:first-child")].map((node) => node.textContent)).toEqual(["Company", "Bio", "Bio"]);
    await click(box("Weekly Post")!);
    expect(ticked()).toEqual(["Company"]);
  });

  it("shows a new account without a choice, and hostile values as text", async () => {
    const { id } = ann();
    const markup = '<img src=x onerror="alert(1)">';
    const runbookId = research(id, [ACCOUNT, { ...COMPANY, liveValue: markup }, TITLE]);
    const stored = [
      profileDelta({ ...ACCOUNT, crmValue: null, sourceUrl: "javascript:alert(1)" }),
      profileDelta({ field: "company", crmValue: "Daily Test", liveValue: markup }),
      profileDelta({ liveValue: "Editor\u202Eegral ta" }),
    ];
    db.$client.prepare("UPDATE contact_runbooks SET profile_deltas = ? WHERE id = ?").run(JSON.stringify(stored), runbookId);
    await show(id);
    expect(box("mastodon.example")).toBeNull();
    expect(text()).toContain("Signals can't add an account from here. Add it to the contact yourself.");
    expect(text()).toContain("no safe link");
    expect(group().querySelector("img")).toBeNull();
    expect(text()).toContain(`New: ${markup}`);
    expect(box("Editor")).toBeNull();
    expect(text()).toContain("This text has characters that can't be shown");
  });

  it.each([
    ["direction override", "\u202e"],
    ["direction isolate", "\u2066"],
    ["right-to-left mark", "\u200f"],
    ["zero-width space", "\u200b"],
    ["word joiner", "\u2060"],
    ["byte order mark", "\ufeff"],
    ["soft hyphen", "\u00ad"],
    ["Hangul filler", "\u3164"],
    ["combining grapheme joiner", "\u034f"],
    ["line separator", "\u2028"],
    ["extra variation selector", "\u{e0101}"],
    ["tag characters", "\u{e0069}\u{e0067}\u{e006e}"],
    ["control character", "\u0007"],
  ])("does not offer a value with a hidden character: %s", async (_kind, hidden) => {
    const { id } = ann();
    const runbookId = research(id, [BIO]);
    // Written past the schema, as a row from elsewhere could be.
    db.$client.prepare("UPDATE contact_runbooks SET profile_deltas = ? WHERE id = ?").run(
      JSON.stringify([profileDelta({ field: "bio", crmValue: "Covers startups.", liveValue: `Editor.${hidden} Writes.` })]),
      runbookId,
    );
    await show(id);
    expect(group().textContent).toContain("New: Editor. Writes.");
    expect(box("Editor.")).toBeNull();
    expect(text()).toContain("This text has characters that can't be shown");
  });

  it.each([
    ["emoji", "Editor \u{1f469}\u200d\u{1f4bb} \u2764\ufe0f"],
    ["Persian", "\u0645\u06cc\u200c\u0631\u0648\u0645"],
    ["accents and lines", "\u0110\u1ed7 Ng\u1ecdc\nEditor"],
  ])("offers and saves ordinary text whole: %s", async (_kind, liveValue) => {
    const { id } = ann();
    research(id, [{ ...BIO, liveValue }]);
    await show(id);
    expect(group().textContent).toContain(`New: ${liveValue}`);
    await confirm({ ...BIO, liveValue });
    expect(getContactById(id)!.bio).toBe(liveValue);
  });

  it("keeps a job title that was saved first when the company follows", async () => {
    const { id } = ann();
    research(id, [COMPANY, TITLE]);
    await show(id);
    await confirm(TITLE);
    await click(box("Weekly Post")!);
    expect(text()).toContain("The contact keeps its new job title.");
    expect(text()).not.toContain("without a job title");
    expect(applyButton()!.textContent).toBe("Apply 1 change");
    await click(applyButton()!);
    expect(confirmations[1].body).toEqual({
      changes: [
        { field: "company", crmValue: "Daily Test", liveValue: "Weekly Post" },
        { field: "title", crmValue: "Reporter", liveValue: "Editor at large" },
      ],
    });
    expect(getContactById(id)).toMatchObject({ company: "Weekly Post", title: "Editor at large" });
  });

  it("keeps a chosen job title that the contact got another way before the company is applied", async () => {
    const { id } = ann();
    research(id, [COMPANY, TITLE]);
    await show(id);
    await click(box("Weekly Post")!);
    await click(box("Editor at large")!);
    updateContact(id, { title: "Editor at large" });
    await show(id);

    expect(text()).toContain("The contact keeps its new job title.");
    expect(applyButton()!.textContent).toBe("Apply 1 change");
    await click(applyButton()!);
    expect(getContactById(id)).toMatchObject({ company: "Weekly Post", title: "Editor at large" });
  });

  it("offers a saved company again after the old one was put back", async () => {
    const { id } = ann();
    createOrg({ name: "WEEKLY POST" });
    research(id, [COMPANY]);
    await show(id);
    await confirm(COMPANY);
    // The organization keeps its own spelling, so only the saved confirmation tells that this is the new company.
    expect(getContactById(id)!.company).toBe("WEEKLY POST");
    expect(text()).toContain("In the contact");

    updateContact(id, { company: "Daily Test" });
    await show(id);
    expect(text()).not.toContain("In the contact");
    expect(box("Weekly Post")).not.toBeNull();
  });

  it("offers a saved main account again after the old one was put back", async () => {
    const { id, accounts } = ann();
    research(id, [CHANNEL]);
    await show(id);
    await confirm(CHANNEL);
    expect(text()).toContain("In the contact");

    updateIdentity(accounts!.x, { isPrimary: 0 });
    updateIdentity(accounts!.linkedin, { isPrimary: 1 });
    await show(id);
    expect(text()).not.toContain("In the contact");
    expect(box(CHANNEL.liveValue)).not.toBeNull();
  });

  it("says that a new company ends the other current jobs, only when there is more than one", async () => {
    const said = "This ends the contact's 2 current jobs. They stay in its history.";
    const { id } = ann();
    research(id, [COMPANY, TITLE]);
    await show(id);
    await click(box("Weekly Post")!);
    expect(text()).toContain("The old job stays in its history.");
    expect(text()).not.toContain("current jobs");

    createContactEmployment({ contactId: id, orgId: createOrg({ name: "Side Co" }).id, isCurrent: true, source: "test" });
    await show(id);
    expect(text()).toContain(said);
    expect(text()).not.toContain("The old job stays in its history.");
    await click(box("Editor at large")!);
    expect(text()).toContain(said);
  });

  it("speaks of an old job only when one ends", async () => {
    const { id } = ann({ employed: false });
    research(id, [COMPANY]);
    await show(id);
    await click(box("Weekly Post")!);
    expect(text()).toContain("The contact gets the new company without a job title.");
    expect(text()).not.toContain("old job");
  });

  it("says which job title stays when the new company is already a current job", async () => {
    const { id } = ann();
    const there = createContactEmployment({ contactId: id, orgId: createOrg({ name: "WEEKLY  Post" }).id, title: "Advisor", isCurrent: true, startedAt: null, source: "test" });
    updateContactEmployment(there.id, { startedAt: 1 });
    db.run("UPDATE contact_employments SET started_at = 2 WHERE title = 'Reporter'");
    research(id, [COMPANY]);
    await show(id);
    await click(box("Weekly Post")!);
    expect(text()).toContain("The contact keeps its job title at the new company: Advisor. The old job stays in its history.");
    expect(text()).not.toContain("without a job title");
    await click(applyButton()!);
    expect(getContactById(id)!.title).toBe("Advisor");

    updateContactEmployment(there.id, { title: null });
    updateContact(id, { company: "Daily Test" });
    createContactEmployment({ contactId: id, orgId: there.orgId, title: null, isCurrent: true, source: "test" });
    db.run("UPDATE contact_employments SET started_at = 9 WHERE org_id <> '" + there.orgId + "'");
    await show(id);
    await click(box("Weekly Post")!);
    expect(text()).toContain("The contact gets the new company without a job title.");
  });

  it("claims and offers nothing after a failed load, until the values are there again", async () => {
    const { id } = ann();
    createOrg({ name: "WEEKLY POST" });
    research(id, [COMPANY]);
    await show(id);
    const answered = vi.mocked(fetch).getMockImplementation()!;
    let down = true;
    vi.mocked(fetch).mockImplementation(async (...args) =>
      down && String(args[0]) === `/api/contacts/${id}` ? Response.json({}, { status: 500 }) : answered(...args));
    await confirm(COMPANY);
    expect(getContactById(id)!.company).toBe("WEEKLY POST");
    expect(text()).toContain("Signals could not load what the contact has now, so nothing can be applied.");
    expect(text()).not.toContain("In the contact");
    expect(box("Weekly Post")).toBeNull();

    updateContact(id, { company: "Daily Test" });
    down = false;
    await click([...container.querySelectorAll("button")].find((node) => node.textContent === "Load it again")!);
    expect(document.activeElement?.textContent).toBe("Suggested profile changes");
    expect(text()).not.toContain("Signals could not load");
    expect(text()).not.toContain("In the contact");
    expect(box("Weekly Post")).not.toBeNull();
  });

  it("leaves the keyboard's place alone when a later load works by itself", async () => {
    const { id } = ann();
    research(id, [COMPANY]);
    const answered = vi.mocked(fetch).getMockImplementation()!;
    let down = true;
    vi.mocked(fetch).mockImplementation(async (...args) =>
      down && String(args[0]) === `/api/contacts/${id}` ? Response.json({}, { status: 500 }) : answered(...args));
    await show(id);
    await click([...container.querySelectorAll("button")].find((node) => node.textContent === "Load it again")!);
    expect(text()).toContain("Signals could not load");
    (document.activeElement as HTMLElement).blur();
    down = false;
    await show(id);
    expect(text()).not.toContain("Signals could not load");
    expect(document.activeElement).toBe(document.body);
  });

  it("offers nothing to change on an archived contact", async () => {
    const { id } = ann();
    research(id, [COMPANY]);
    archiveContact(id, "test");
    await show(id, true);
    expect(text()).toContain("This contact is archived or was merged into another one, so its profile can't be changed here.");
    expect(group().querySelector('[role="checkbox"]')).toBeNull();
  });

  it("applies a private runbook's change for the person", async () => {
    const { id } = ann();
    research(id, [COMPANY], "local_only");
    await show(id);
    await confirm(COMPANY);
    expect(getContactById(id)!.company).toBe("Weekly Post");
  });

  describe("when it is refused", () => {
    it("says that the contact changed, and shows the value it has now", async () => {
      const { id } = ann();
      research(id, [COMPANY, TITLE]);
      await show(id);
      db.run("UPDATE contact_employments SET title = 'Bureau chief'");
      await confirm(COMPANY, TITLE);
      expect(alert()).toBe("The contact's job title is no longer the one the research compared with. Check the values above. Nothing was changed.");
      expect(getContactById(id)!.company).toBe("Daily Test");
      expect(text()).toContain("Now: Bureau chief");
      expect(refresh).toHaveBeenCalledOnce();
      expect(document.activeElement).toBe(applyButton());
      expect(applyButton()!.getAttribute("aria-disabled")).toBe("false");
    });

    it("says that a newer runbook replaced this one", async () => {
      const { id } = ann();
      research(id, [COMPANY]);
      await show(id);
      research(id, [COMPANY]);
      let read = false;
      const answered = vi.mocked(fetch).getMockImplementation()!;
      vi.mocked(fetch).mockImplementation(async (...args) => {
        if (String(args[0]).includes("/runbook?")) {
          read = true;
          return Response.json({}, { status: 500 });
        }
        return answered(...args);
      });
      await confirm(COMPANY);
      expect(alert()).toBe("A newer runbook replaced this one. Check its suggestions instead. Nothing was changed.");
      expect(read).toBe(true);
    });

    it("says that a title needs a company", async () => {
      const { id } = ann({ employed: false });
      research(id, [TITLE]);
      await show(id);
      expect(text()).toContain("At the time of the research: nothing");
      await confirm(TITLE);
      expect(alert()).toContain("A job title is kept with the current company, and this contact has none.");
      expect(alert()).toContain("type it in with Edit on the contact's page.");
    });

    it("says to choose the company too, only when the runbook has one to choose", async () => {
      const { id } = ann({ employed: false });
      research(id, [COMPANY, TITLE]);
      await show(id);
      await confirm(TITLE);
      expect(alert()).toContain("Choose a suggested company too.");

      const other = createContact({ name: "Bo", relationshipGoal: "connect" }).id;
      research(other, [{ ...COMPANY, liveValue: "Weekly\u200BPost" }, TITLE]);
      await show(other);
      await confirm(TITLE);
      expect(alert()).not.toContain("Choose a suggested company too.");
    });

    it("doesn't send the person to a company that would be refused", async () => {
      const { id } = ann();
      db.run("UPDATE contact_employments SET title = NULL");
      research(id, [COMPANY, TITLE]);
      await show(id);
      db.run("UPDATE contact_employments SET is_current = 0");
      await confirm(TITLE);
      expect(alert()).toContain("this contact has none. If the title is right, type it in with Edit");
      await click(box("Editor at large")!);
      await confirm(COMPANY);
      expect(alert()).toContain("The contact's company is no longer the one");
    });

    it("claims no other job when the contact's own one became private", async () => {
      const { id } = ann();
      research(id, [TITLE]);
      await show(id);
      db.run("UPDATE contact_employments SET scope = 'local_only'");
      await confirm(TITLE);
      expect(alert()).toBe(
        "The suggested job title may belong to another job than the one the contact's page shows now. If the title is right, type it in with Edit on the contact's page. Nothing was changed.",
      );
    });

    it("names the employer a refused title belongs to", async () => {
      const { id } = ann();
      research(id, [TITLE]);
      await show(id);
      db.run("UPDATE contact_employments SET title = NULL");
      updateContact(id, { company: "Other Corp", title: "Reporter" });
      await confirm(TITLE);
      expect(alert()).toBe(
        "The research was about the contact's job at Daily Test. The contact's page shows another job now. If the title is right, type it in with Edit on the contact's page. Nothing was changed.",
      );
    });

    it("says that a bio needs an account", async () => {
      const { id } = ann({ accounts: false });
      research(id, [BIO]);
      await show(id);
      await confirm(BIO);
      expect(alert()).toContain("A bio is kept on one of the contact's accounts, and this contact has none.");
    });

    it("says that the contact was archived meanwhile", async () => {
      const { id } = ann();
      research(id, [COMPANY]);
      await show(id);
      archiveContact(id, "test");
      await confirm(COMPANY);
      expect(alert()).toBe("This contact is archived or was merged into another one, so its profile can't be changed here. Nothing was changed.");
    });

    it.each([
      ["contact_not_found", undefined, "This contact no longer exists."],
      ["contact_merged", undefined, "This contact is archived or was merged into another one"],
      ["runbook_not_found", undefined, "This runbook no longer exists."],
      ["runbook_private", undefined, "This runbook has become private."],
      ["suggestion_mismatch", "company", "The runbook does not suggest this company."],
      ["identity_not_supported", "identity", "An account can't be added from a suggestion."],
      ["bio_from_inactive_account", "bio", "The current bio comes from an inactive account"],
      ["channel_not_an_account", "primary_channel", "The suggested main account does not match exactly one active account of this contact."],
      ["changes_conflict", "bio", "The contact would not keep the new bio together with the other changes. Apply them one at a time."],
      ["something_new", undefined, "Signals could not save this. Try again."],
    ])("has its own words for %s, without the server's ids", async (reason, field, said) => {
      const { id } = ann();
      research(id, [COMPANY]);
      await show(id);
      applyAnswer = () => Response.json({ error: "Contact c_123 refused", code: "CONFLICT", details: { reason, field } }, { status: 409 });
      await confirm(COMPANY);
      expect(alert()).toContain(said);
      expect(alert()).toMatch(/Nothing was changed\.$/);
      expect(alert()).not.toContain("c_123");
    });

    it("explains the plain server error of a main account that an organization also has", async () => {
      const { id } = ann();
      research(id, [CHANNEL]);
      await show(id);
      applyAnswer = () => Response.json({ error: "UNIQUE constraint failed: x.y" }, { status: 500 });
      await confirm(CHANNEL);
      expect(alert()).toBe(
        "Signals could not save this. It can happen when an organization also has the contact's old or new main account. Try the other changes without the main account. Nothing was changed.",
      );
    });

    it("doesn't claim that nothing changed when no answer came, and shows what was saved", async () => {
      const { id } = ann();
      const runbookId = research(id, [COMPANY]);
      await show(id);
      applyAnswer = async () => {
        await POST(
          new NextRequest("http://signals.test/x", { method: "POST", body: JSON.stringify(confirmations[0].body) }),
          { params: Promise.resolve({ id, runbookId }) },
        );
        throw new TypeError("Failed to fetch");
      };
      await confirm(COMPANY);
      expect(alert()).toBe("Signals did not get an answer, so the change may or may not be saved. Check the values above before you apply it again.");
      expect(text()).toContain("In the contact");
      expect(applyButton()).toBeUndefined();
    });
  });

  it("loads the drawer's card again after a change", async () => {
    const { id } = ann();
    research(id, [COMPANY]);
    await act(async () => {
      root.render(createElement(ExploreContactDrawer, { contactId: id, open: true, onOpenChange: () => {} }));
    });
    await settle();
    await confirm(COMPANY);
    const loads = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/explore"));
    expect(loads).toHaveLength(2);
    expect(document.activeElement?.textContent).toBe("Saved: company.");
  });
});
