// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContactExploreCardView } from "@/components/contact-explore-card";
import { formatClock } from "@/components/explore/explore-runbook-format";
import { db } from "@/lib/db/client";
import { getContactExploreCard } from "@/lib/db/queries/contact-explore";
import { createContact, getContactById } from "@/lib/db/queries/contacts";
import { createIdentity, updateIdentity } from "@/lib/db/queries/identities";
import {
  completeRunbookJob,
  failRunbookJob,
  getRunbookJobById,
  recordRunbookJobLaunch,
  startRunbookJob,
  timeOutRunbookJob,
} from "@/lib/db/queries/runbook-jobs";
import { runbookJobs } from "@/lib/db/schema";
import type { RelationshipGoal } from "@/lib/relationship-goals";
import { describeRunbookJob, readContactRunbook } from "@/lib/runbook/research-job";
import { resetCoreTables } from "@/test/db";
import { liveHook, runbookStep, runbookSynthesis, zeroHookSynthesis } from "@/test/runbook-fixture";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));

const GOAL: RelationshipGoal = "follow_back";
const now = () => Math.floor(Date.now() / 1000);

/** A test's own answer for a request, or undefined for the answer of the seeded database. */
type Answer = (url: string, init?: RequestInit) => Response | Promise<Response> | undefined;

describe("the runbook on the Target Playbook", () => {
  let container: HTMLDivElement;
  let root: Root;
  let answer: Answer;
  const requests: Array<{ method: string; url: string; body: unknown }> = [];

  beforeEach(() => {
    resetCoreTables();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    requests.length = 0;
    answer = () => undefined;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      requests.push({ method: init?.method ?? "GET", url, body: init?.body ? JSON.parse(String(init.body)) : null });
      return (await answer(url, init)) ?? serve(url, init);
    }));
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  });

  /** The reads come from the real reader, and a start from the real job store, so their shape is the server's. */
  function serve(url: string, init?: RequestInit): Response {
    const { pathname, searchParams } = new URL(url, "http://signals.test");
    const contactId = pathname.split("/")[3];
    if (pathname.endsWith("/runbook/generate")) {
      const { goal } = JSON.parse(String(init!.body)) as { goal: RelationshipGoal };
      return Response.json({ outcome: "started", job: describeRunbookJob(startJob(contactId, goal)) }, { status: 202 });
    }
    if (pathname.endsWith("/runbook")) {
      return Response.json(
        readContactRunbook(contactId, searchParams.get("goal") as RelationshipGoal, {
          includeLocalOnly: searchParams.get("includeLocalOnly") === "true",
        }),
      );
    }
    return Response.json({});
  }

  function makeContact(name: string, goal: RelationshipGoal | null = GOAL): string {
    const { id } = createContact({ name, relationshipGoal: goal });
    createIdentity({ contactId: id, platform: "x", platformUserId: `x-${id}`, platformHandle: `x_${name.toLowerCase()}`, isPrimary: 1 });
    return id;
  }

  function startJob(contactId: string, goal: RelationshipGoal = GOAL) {
    const started = startRunbookJob({ contactId, goal, trigger: "user", promptVersion: 1, maxOpenJobs: 9 });
    if (!("job" in started)) throw new Error(started.message);
    return recordRunbookJobLaunch(started.job.id, { dispatchState: "accepted" })!;
  }

  function finish(jobId: string, synthesis: unknown = runbookSynthesis(), at?: number) {
    const result = completeRunbookJob({ jobId, synthesis, now: at });
    if (result.outcome !== "completed") throw new Error(JSON.stringify(result));
    return result.runbook;
  }

  async function settle() {
    await act(async () => {
      for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
    });
  }

  async function show(contactId: string, props: { archived?: boolean } = {}) {
    await act(async () => {
      root.render(createElement(ContactExploreCardView, { contactId, explore: getContactExploreCard(contactId)!, ...props }));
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

  async function chooseGoal(label: string) {
    const trigger = container.querySelector<HTMLElement>('button[aria-haspopup="menu"]')!;
    await act(async () => {
      trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    });
    const item = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((node) => node.textContent?.includes(label))!;
    await act(async () => item.click());
    await settle();
  }

  const section = () => {
    const heading = [...container.querySelectorAll("h3")].find((node) => node.textContent === "Runbook");
    return heading?.closest("section") as HTMLElement;
  };
  const text = () => section().textContent!.replace(/\s+/g, " ");
  const spoken = () => section().querySelector('[role="status"]')!.textContent;
  const buttons = () => [...container.querySelectorAll("button")];
  const button = (label: string) => buttons().find((node) => node.textContent?.includes(label));
  const starts = () => requests.filter((request) => request.url.endsWith("/runbook/generate"));

  describe("research", () => {
    it("starts nothing when the page opens, and one job when the person asks", async () => {
      const ann = makeContact("Ann");
      await show(ann);
      expect(requests.map(({ method, url }) => [method, url])).toEqual([
        ["GET", `/api/contacts/${ann}/runbook?goal=follow_back&includeLocalOnly=true`],
      ]);
      expect(text()).toContain("No runbook for this goal yet. A RealTimeX agent can read what Ann published recently");
      expect(spoken()).toBe("");

      await click(button("Research this contact")!);
      expect(starts().map((request) => request.body)).toEqual([{ goal: GOAL }]);
      expect(text()).toContain("Researching Ann. A RealTimeX agent is reading public pages.");
      expect(spoken()).toBe("Researching Ann.");
      expect(button("Research")).toBeUndefined();
      expect(document.activeElement?.textContent).toBe("Runbook");
    });

    it("keeps the keyboard's place and ignores a second click while the start is under way", async () => {
      let release = () => {};
      const ann = makeContact("Ann");
      await show(ann);
      answer = (url, init) =>
        url.endsWith("/generate") ? new Promise((resolve) => (release = () => resolve(serve(url, init)))) : undefined;
      const start = button("Research this contact")!;
      await click(start);
      await click(start);
      expect(starts()).toHaveLength(1);
      expect(start.getAttribute("aria-disabled")).toBe("true");
      expect(document.activeElement).toBe(start);
      expect(spoken()).toBe("Starting the research.");

      await act(async () => release());
      await settle();
      expect(spoken()).toBe("Researching Ann.");
    });

    it("shows the same running job when the page is opened again", async () => {
      const ann = makeContact("Ann");
      await show(ann);
      await click(button("Research this contact")!);
      act(() => root.unmount());
      root = createRoot(container);
      await show(ann);

      expect(text()).toContain("Researching Ann.");
      expect(starts()).toHaveLength(1);
      expect(db.select().from(runbookJobs).all()).toHaveLength(1);
    });

    it("takes the end time from each answer, and says when the hand-off is not confirmed", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const ann = makeContact("Ann");
      const { id } = startJob(ann);
      await show(ann);
      expect(text()).toContain(`ends by ${formatClock(getRunbookJobById(id)!.deadlineAt)}`);
      expect(text()).not.toContain("has not confirmed");

      const later = now() + 3_600;
      db.update(runbookJobs).set({ deadlineAt: later, dispatchState: "uncertain" }).run();
      await act(async () => void (await vi.advanceTimersByTimeAsync(5_000)));
      await settle();
      expect(text()).toContain(`ends by ${formatClock(later)}`);
      expect(text()).toContain("RealTimeX has not confirmed that the agent got the request.");
    });

    it("announces the end once, after polls that say nothing", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const ann = makeContact("Ann");
      const { id } = startJob(ann);
      await show(ann);
      const poll = async () => {
        await act(async () => void (await vi.advanceTimersByTimeAsync(5_000)));
        await settle();
      };
      await poll();
      expect(spoken()).toBe("Researching Ann.");

      // One poll that fails doesn't end the polling.
      answer = () => Response.json({ error: "down" }, { status: 500 });
      await poll();
      expect(text()).toContain("Researching Ann.");
      answer = () => undefined;
      finish(id);
      await poll();
      expect(spoken()).toBe("The research is finished. The runbook is ready.");
      expect(text()).toContain("Lead with the local-first piece");

      const reads = requests.length;
      await poll();
      expect(requests).toHaveLength(reads);
    });

    it("stays on the running job when a result was refused once", async () => {
      const ann = makeContact("Ann");
      const { id } = startJob(ann);
      expect(completeRunbookJob({ jobId: id, synthesis: {} }).outcome).toBe("invalid");
      await show(ann);
      expect(text()).toContain("Researching Ann.");
      expect(text()).not.toContain("did not finish");
    });

    it("ignores a read that was sent before the research started", async () => {
      const ann = makeContact("Ann");
      await show(ann);
      const early = serve(`/api/contacts/${ann}/runbook?goal=${GOAL}`);
      let release = () => {};
      answer = (url) => (url.includes("includeLocalOnly") ? new Promise((resolve) => (release = () => resolve(early))) : undefined);
      await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
      answer = () => undefined;
      await click(button("Research this contact")!);
      await act(async () => release());
      await settle();
      expect(text()).toContain("Researching Ann.");
    });

    it("keeps polling a started job when the read after the start fails", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const ann = makeContact("Ann");
      await show(ann);
      answer = (url) => (url.includes("includeLocalOnly") ? Response.json({}, { status: 500 }) : undefined);
      await click(button("Research this contact")!);
      expect(text()).toContain("Researching Ann.");
      answer = () => undefined;
      failRunbookJob(startJob(ann).id, { error: "x", errorCode: "agent_timeout" });
      await act(async () => void (await vi.advanceTimersByTimeAsync(5_000)));
      await settle();
      expect(spoken()).toBe("The research did not finish.");
    });

    it.each([
      ["agent_timeout", "raw", "The agent ran out of time."],
      ["synthesis_invalid", "The runbook failed validation: liveHooks.0.url: must be", "The agent's result did not pass the checks, so it was not saved."],
      ["agent_failed", "<b>Blocked</b> by the site", "The agent gave up. It wrote: “<b>Blocked</b> by the site”"],
      ["contact_merged", "Contact c_1 was merged into c_2.", "The contact was merged into another one."],
      ["launch_failed", "RealTimeX could not start the research agent: ECONNREFUSED 127.0.0.1", "RealTimeX could not start the research agent. Check that RealTimeX is running, then try again."],
      ["permission_required", "Grant 'Desktop Runtime Sessions' to Signals.", "Grant 'Desktop Runtime Sessions' to Signals."],
    ])("says in plain words why it failed: %s", async (errorCode, error, said) => {
      const ann = makeContact("Ann");
      failRunbookJob(startJob(ann).id, { error, errorCode });
      await show(ann);
      expect(text()).toContain(`The research did not finish. ${said}`);
      expect(section().querySelector("b")).toBeNull();
      if (said !== error && errorCode !== "agent_failed") expect(text()).not.toContain(error);

      await click(button("Try again")!);
      expect(text()).toContain("Researching Ann.");
    });

    it("ends a job that ran out of time, by the server's clock", async () => {
      const ann = makeContact("Ann");
      const { id, deadlineAt } = startJob(ann);
      expect(timeOutRunbookJob(id, deadlineAt)).toBe(true);
      await show(ann);
      expect(text()).toContain("The agent ran out of time.");
    });

    it("stops asking and says so when the contact is gone", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const ann = makeContact("Ann");
      startJob(ann);
      await show(ann);
      answer = () => Response.json({ error: "Contact not found" }, { status: 404 });
      await act(async () => void (await vi.advanceTimersByTimeAsync(5_000)));
      await settle();
      expect(text()).toContain("This contact no longer exists.");
      expect(text()).not.toContain("Researching");
      expect(spoken()).toBe("This contact no longer exists.");
      expect(button("Research this contact")).toBeUndefined();

      const reads = requests.length;
      await act(async () => void (await vi.advanceTimersByTimeAsync(20 * 60_000)));
      expect(requests).toHaveLength(reads);
    });

    it("claims no end time that has passed when the state can't be loaded, and asks less often", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const ann = makeContact("Ann");
      const { id, deadlineAt } = startJob(ann);
      await show(ann);
      answer = () => Response.json({}, { status: 500 });
      await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
      expect(text()).toContain(`ends by ${formatClock(deadlineAt)}`);

      await act(async () => void (await vi.advanceTimersByTimeAsync(10 * 60_000)));
      await settle();
      expect(text()).toContain("The research should be over by now, but Signals could not load its state.");
      expect(text()).not.toContain("ends by");
      expect(text()).not.toContain("Researching");
      const reads = requests.length;
      await act(async () => void (await vi.advanceTimersByTimeAsync(5 * 60_000)));
      expect(requests.length - reads).toBeLessThanOrEqual(5);
      expect(requests.length).toBeGreaterThan(reads);

      answer = () => undefined;
      timeOutRunbookJob(id, deadlineAt);
      await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
      await settle();
      expect(text()).toContain("The agent ran out of time.");
    });

    it("keeps the older runbook in sight while a refresh runs and after it fails", async () => {
      const ann = makeContact("Ann");
      finish(startJob(ann).id);
      const { id } = startJob(ann);
      await show(ann);
      expect(text()).toContain("Researching Ann.");
      expect(text()).toContain("Lead with the local-first piece");
      failRunbookJob(id, { error: "x", errorCode: "agent_timeout" });
      await show(ann);
      expect(text()).toContain("The research did not finish.");
      expect(text()).toContain("Lead with the local-first piece");
    });

    const refused = (details: Record<string, unknown>, error = "Contact c_123 refused") =>
      Response.json({ error, code: "CONFLICT", details }, { status: 409 });
    it.each<[{ reason?: string; contactId?: string; goal?: string }, string]>([
      [{ reason: "runbook_research_busy", contactId: "c_other", goal: "connect" }, "Signals researches one contact at a time, and another research is running. Try again when it ends."],
      [{ reason: "contact_archived" }, "This contact is archived or was merged into another one, so it can't be researched."],
      [{ reason: "contact_merged" }, "This contact is archived or was merged into another one, so it can't be researched."],
      [{ reason: "contact_not_found" }, "This contact no longer exists."],
      [{ reason: "rtx_unavailable" }, "Signals could not start the research. Try again."],
      [{}, "Signals could not start the research. Try again."],
    ])("says why a start was refused: %o", async (details, said) => {
      const ann = makeContact("Ann");
      await show(ann);
      answer = (url) => (url.endsWith("/generate") ? refused(details) : undefined);
      await click(button("Research this contact")!);
      const alert = section().querySelector('[role="alert"]')!;
      expect(alert.textContent).toContain(said);
      expect(alert.textContent).not.toContain("c_123");
      expect(spoken()).toBe("");
      expect(alert.querySelector("a")?.getAttribute("href") ?? null).toBe(
        details.reason === "runbook_research_busy" ? "/dashboard/contacts/c_other" : null,
      );
    });

    it("names the goal, without a link, when the same contact is being researched for another one", async () => {
      const ann = makeContact("Ann");
      await show(ann);
      answer = (url) =>
        url.endsWith("/generate") ? refused({ reason: "runbook_research_busy", contactId: ann, goal: "partnership" }) : undefined;
      await click(button("Research this contact")!);
      const alert = section().querySelector('[role="alert"]')!;
      expect(alert.textContent).toContain("already researching this contact for the Partnership / Collab goal");
      expect(alert.querySelector("a")).toBeNull();
    });
  });

  describe("another goal or contact during the research", () => {
    it.each(["goal", "contact"])("never shows the last %s's job or runbook", async (changed) => {
      const ann = makeContact("Ann");
      const ben = makeContact("Ben");
      finish(startJob(ann).id);
      startJob(ann);
      let release = () => {};
      answer = (url, init) =>
        url.includes(`${ann}/runbook?goal=follow_back`)
          ? new Promise((resolve) => (release = () => resolve(serve(url, init))))
          : undefined;
      await show(ann);
      expect(text()).toContain("Checking for a runbook…");
      if (changed === "contact") await show(ben);
      else await chooseGoal("Partnership");
      await act(async () => release());
      await settle();

      expect(text()).toContain("No runbook for this goal yet.");
      expect(text()).not.toContain("Researching");
      expect(text()).not.toContain("Lead with the local-first piece");
    });

    it("drops a start's refusal that arrives for the last goal, and finds the job again on return", async () => {
      const ann = makeContact("Ann");
      await show(ann);
      let release = () => {};
      answer = (url, init) => {
        if (!url.endsWith("/generate")) return undefined;
        const started = serve(url, init);
        return new Promise((resolve) => (release = () => resolve(started)));
      };
      await click(button("Research this contact")!);
      await chooseGoal("Partnership");
      await act(async () => release());
      await settle();
      expect(text()).toContain("No runbook for this goal yet.");
      expect(spoken()).toBe("");
      expect(button("Research this contact")!.getAttribute("aria-disabled")).toBe("false");

      await chooseGoal("Follow Back");
      expect(text()).toContain("Researching Ann.");
    });

    it.each(["the first read", "the polling"])("keeps %s of the new goal when the start for the last one ends", async (kept) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const ann = makeContact("Ann");
      const job = kept === "the polling" ? startJob(ann, "partnership") : null;
      await show(ann);
      let endStart = () => {};
      let endRead = () => {};
      answer = (url, init) => {
        if (url.endsWith("/generate")) {
          return new Promise((resolve) => (endStart = () => resolve(Response.json({ error: "x" }, { status: 500 }))));
        }
        if (url.includes("goal=partnership")) return new Promise((resolve) => (endRead = () => resolve(serve(url, init))));
        return undefined;
      };
      await click(button("Research this contact")!);
      await chooseGoal("Partnership");
      if (job) {
        // The new goal's first read arrives, and its next poll is on the way when the start ends.
        await act(async () => endRead());
        await settle();
        await act(async () => void (await vi.advanceTimersByTimeAsync(5_000)));
        finish(job.id);
      }
      await act(async () => endStart());
      await settle();
      await act(async () => endRead());
      await settle();
      expect(text()).toContain(job ? "Lead with the local-first piece" : "No runbook for this goal yet.");
    });

    it("has no runbook block without a goal, and reads nothing", async () => {
      await show(makeContact("Ann", null));
      expect(section()).toBeUndefined();
      expect(requests).toEqual([]);
    });
  });

  describe("the runbook", () => {
    it("shows the plan, and each source with its site, date and a safe link", async () => {
      const ann = makeContact("Ann");
      finish(startJob(ann).id);
      await show(ann);
      expect(text()).toContain("Fresh");
      expect(text()).toContain("Researched just now");
      expect(text()).toContain("2. Reply or comment");
      expect(text()).toContain("example.com · published");
      const link = section().querySelector<HTMLAnchorElement>('ol a[href="https://example.com/local-first"]')!;
      expect(link.textContent).toContain("Why local-first tools win");
      expect(link.textContent).toContain("in a new tab");
      expect(link.target).toBe("_blank");
      expect(link.rel).toBe("noopener noreferrer nofollow");

      await click(button("Uses source 1: Why local-first tools win")!);
      expect(document.activeElement?.tagName).toBe("LI");
      expect(document.activeElement?.contains(link)).toBe(true);
      expect(button("Research again")).toBeDefined();
    });

    it("says seen instead of published when the date is unknown", async () => {
      const ann = makeContact("Ann");
      finish(startJob(ann).id, runbookSynthesis({ liveHooks: [liveHook({ publishedAt: null })] }));
      await show(ann);
      expect(text()).toContain("example.com · seen");
    });

    it("marks a private runbook and says what that means, and says nothing of it for a shared one", async () => {
      const ann = makeContact("Ann");
      finish(startJob(ann).id);
      await show(ann);
      expect(text()).not.toContain("Private");

      db.run("UPDATE contact_runbooks SET scope = 'local_only'");
      await show(ann);
      expect(text()).toContain("Private");
      expect(text()).toContain("Only shown to you here. Agent tools and tasks don't get its text.");
      expect(text()).toContain("ask you before it uses one of its sources");
      expect(text()).toContain("Lead with the local-first piece");
    });

    it("says that nothing recent was found", async () => {
      const ann = makeContact("Ann");
      finish(startJob(ann).id, zeroHookSynthesis());
      await show(ann);
      expect(text()).toContain("The research found nothing recent, so this plan is cautious: check the channel first.");
      expect(text()).toContain("1. Check the channel");
      expect(text()).not.toContain("Sources");
    });

    it("shows hostile text harmless", async () => {
      const ann = makeContact("Ann");
      const markup = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
      const { id } = finish(startJob(ann).id, runbookSynthesis({
        headline: markup,
        strategy: `${markup}\u202Egnp.exe`,
        channelHandleOrUrl: "@ann\u2066",
        liveHooks: [liveHook({ title: `${"W".repeat(299)}!`, excerpt: markup, whyItMatters: "[x](javascript:alert(1))", url: "https://bank.example@evil.example/x" })],
        steps: [runbookStep({ instruction: markup, hookRef: "h1", angleGuidance: markup })],
        profileDeltas: [],
      }));
      // Past the schema, as a row from elsewhere could be.
      const hooks = [
        liveHook({ id: "h1", title: `${"W".repeat(299)}!`, excerpt: markup, url: "https://bank.example@evil.example/x" }),
        liveHook({ id: "h2", title: "Run me", url: "javascript:alert(3)" }),
        liveHook({ id: "h3", title: "Data", url: "data:text/html,<script>alert(4)</script>" }),
      ];
      db.$client.prepare("UPDATE contact_runbooks SET live_hooks = ?, channel_handle_or_url = ? WHERE id = ?")
        .run(JSON.stringify(hooks), "javascript:alert(5)", id);
      await show(ann);

      expect(section().querySelectorAll("img, script, iframe")).toHaveLength(0);
      expect(section().textContent).toContain(markup);
      expect(section().textContent).not.toMatch(/[\u202a-\u202e\u2066-\u2069]/);
      expect([...section().querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual([
        "https://bank.example@evil.example/x",
      ]);
      expect(text()).toContain("Article · evil.example ·");
      expect(text().match(/no safe link/g)).toHaveLength(2);
      expect(section().textContent).not.toContain("W".repeat(160));
      expect(section().textContent).toContain(`${"W".repeat(159)}…`);
    });
  });

  describe("dispatch", () => {
    const stale = {
      evidence_changed: "The contact's details changed after the research.",
      expired: "It has expired.",
    };

    function sharedEvidence(contactId: string) {
      const explore = getContactExploreCard(contactId)!;
      return { ...explore, seenPosts: [{ excerpt: "Shipping a local-first CRM", seenAt: 1_800_000_000, scope: "shared" }] };
    }
    async function showReady(contactId: string, props: { archived?: boolean } = {}) {
      await act(async () => {
        root.render(createElement(ContactExploreCardView, { contactId, explore: sharedEvidence(contactId), ...props }));
      });
      await settle();
    }
    const dispatchButton = () => button("Dispatch to Nurture Agent")!;
    const forecast = () => document.getElementById(dispatchButton().getAttribute("aria-describedby")!)?.textContent;
    const answerDispatch = (body: Record<string, unknown>) => {
      answer = (url) =>
        url.endsWith("/dispatch-goal-tactic") ? Response.json({ success: true, rtxDispatched: true, ...body }, { status: 201 }) : undefined;
    };

    it("lifts thin evidence with a fresh runbook, and only with a fresh one", async () => {
      const ann = makeContact("Ann");
      await show(ann);
      expect(container.textContent).toContain("Thin evidence");
      expect(button("Dispatch")).toBeUndefined();

      finish(startJob(ann).id);
      await show(ann);
      expect(container.textContent).not.toContain("Thin evidence");
      expect(forecast()).toBe("This run will use the runbook if it is still fresh when the run starts.");

      updateIdentity(getContactById(ann)!.identities[0].id, { bio: "Changed jobs" });
      await show(ann);
      expect(container.textContent).toContain("Thin evidence");
      expect(text()).toContain("Out of date");
    });

    it.each(["evidence_changed", "expired"] as const)("offers Refresh before the dispatch of an %s runbook, and never blocks it", async (reason) => {
      const ann = makeContact("Ann");
      const runbook = finish(startJob(ann).id);
      if (reason === "expired") db.run(`UPDATE contact_runbooks SET expires_at = ${now() - 10}`);
      else updateIdentity(getContactById(ann)!.identities[0].id, { bio: "Changed jobs" });
      await showReady(ann);

      expect(text()).toContain(stale[reason]);
      expect(text()).toContain(reason === "expired" ? "Expired" : "Out of date");
      expect(button("Refresh")).toBeDefined();
      expect(forecast()).toBe("This run will not use the runbook, because it is out of date. Refresh it first, or dispatch without it.");
      expect(buttons().indexOf(button("Refresh the runbook first")!)).toBeLessThan(buttons().indexOf(dispatchButton()));

      answerDispatch({ runbook: { id: runbook.id, private: false, freshness: reason === "expired" ? "expired" : "stale", used: false, reasons: [reason] } });
      await click(dispatchButton());
      expect(requests.some((request) => request.url.endsWith("/dispatch-goal-tactic"))).toBe(true);
      expect(container.textContent).toContain(`Dispatched without the runbook. ${stale[reason]}`);
      expect(starts()).toHaveLength(0);
    });

    it("refreshes from the dispatch area", async () => {
      const ann = makeContact("Ann");
      finish(startJob(ann).id);
      db.run(`UPDATE contact_runbooks SET expires_at = ${now() - 10}`);
      await showReady(ann);
      await click(button("Refresh the runbook first")!);
      expect(starts()).toHaveLength(1);
      expect(forecast()).toBe("The research is still running. A run you start now will not use its result.");
      expect(document.activeElement?.textContent).toBe("Runbook");
    });

    it.each([
      [{ id: "rb_1", private: false, freshness: "fresh", used: true, reasons: [] }, "Dispatched. The run's brief includes the runbook."],
      [{ id: null, private: true, freshness: "fresh", used: true, reasons: [] }, "Dispatched. The run's brief includes the runbook."],
      [{ id: null, private: true, freshness: "stale", used: false, reasons: ["new_interaction"] }, "Dispatched without the runbook. There is a new interaction with the contact since the research."],
      [{ id: null, private: false, freshness: "missing", used: false, reasons: [] }, "Dispatched without the runbook: it was removed meanwhile."],
      [null, "Dispatched without a runbook: there is none for this goal."],
    ])("says after the dispatch what became of the runbook: %o", async (runbook, said) => {
      const ann = makeContact("Ann");
      await showReady(ann);
      expect(forecast()).toBe("This run starts without a runbook.");
      answerDispatch({ runbook });
      await click(dispatchButton());
      const report = [...container.querySelectorAll('[role="status"]')].map((node) => node.textContent);
      expect(report).toContain(said);
    });

    it("stops promising a runbook that expires while the page is open", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const ann = makeContact("Ann");
      const { expiresAt } = finish(startJob(ann).id);
      await showReady(ann);
      expect(forecast()).toContain("This run will use the runbook");
      await act(async () => void (await vi.advanceTimersByTimeAsync((expiresAt - now()) * 1000 + 1_000)));
      await settle();
      expect(forecast()).toContain("This run will not use the runbook");
    });

    it("still dispatches when the runbook can't be loaded, and can load it again", async () => {
      const ann = makeContact("Ann");
      answer = (url) => (url.includes("/runbook?") ? Response.json({}, { status: 500 }) : undefined);
      await showReady(ann);
      expect(text()).toContain("Signals could not load the runbook. This does not stop a dispatch.");
      expect(forecast()).toBe("Signals could not check the runbook. The run uses it if it is fresh.");
      expect(dispatchButton().disabled).toBe(false);
      answer = () => undefined;
      await click(button("Load the runbook again")!);
      expect(text()).toContain("No runbook for this goal yet.");
    });

    it("shows an archived contact's runbook with a sentence instead of the research", async () => {
      const ann = makeContact("Ann");
      finish(startJob(ann).id);
      db.run(`UPDATE contact_runbooks SET expires_at = ${now() - 10}`);
      const persona = { ...getContactExploreCard(ann)!.persona, visibility: "shared" as const, interests: ["AI"], confidence: 0.9 };
      await act(async () => {
        root.render(createElement(ContactExploreCardView, { contactId: ann, explore: { ...sharedEvidence(ann), persona }, archived: true }));
      });
      await settle();
      expect(text()).toContain("This contact is archived or was merged into another one, so it can't be researched.");
      expect(text()).toContain("Lead with the local-first piece");
      expect(button("Refresh")).toBeUndefined();
      expect(dispatchButton()).toBeDefined();
    });
  });
});
