// @vitest-environment happy-dom

/**
 * File imports on the Automation page: the page, its cards, the import dialog and the toast as
 * rendered, with the real answers of the three import routes on a scratch database. The card is
 * compared with what a reload of the same page shows. Test files are made up.
 */
import { strToU8, zipSync } from "fflate";
import { act, createElement, startTransition } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as gmailStatus } from "@/app/api/platforms/gmail/status/route";
import { POST as gmailImport } from "@/app/api/platforms/gmail/import/route";
import { POST as gmailPreview } from "@/app/api/platforms/gmail/import/preview/route";
import { POST as linkedinImport } from "@/app/api/platforms/linkedin/import/route";
import { POST as linkedinPreview } from "@/app/api/platforms/linkedin/import/preview/route";
import { POST as xImport } from "@/app/api/platforms/x/import/route";
import { POST as xPreview } from "@/app/api/platforms/x/import/preview/route";
import WorkflowsPage from "@/app/dashboard/workflows/page";
import { sqlite } from "@/lib/db/client";
import { GET as pipelineBacklog } from "@/app/api/workflows/templates/[id]/backlog/route";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { createContact } from "@/lib/db/queries/contacts";
import { getPlatformImportStats } from "@/lib/workflows/import-stats";
import { resetCoreTables } from "@/test/db";

const { router } = vi.hoisted(() => ({ router: { refresh: vi.fn(), push: vi.fn() } }));

vi.mock("next/navigation", () => ({
  useRouter: () => router,
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/app/dashboard/workflows/template-gallery", () => ({ TemplateGallery: () => null }));
vi.mock("@/components/ui/dialog", async () => {
  const { createElement: h } = await import("react");
  const passthrough =
    (tag: string) =>
    ({ children }: { children?: React.ReactNode }) =>
      h(tag, null, children);
  return {
    Dialog: passthrough("section"),
    DialogContent: passthrough("div"),
    DialogHeader: passthrough("div"),
    DialogTitle: passthrough("h2"),
    DialogDescription: passthrough("p"),
    DialogFooter: passthrough("div"),
  };
});

type Route = (req: NextRequest) => Promise<Response>;

const LINKEDIN_HEADER = "First Name,Last Name,URL,Email Address,Company,Position,Connected On";
const LINKEDIN_CSV = [
  LINKEDIN_HEADER,
  "Ada,Sample,https://www.linkedin.com/in/ada-t130,ada.t130@example.com,Sample Works,Engineer,01 Jan 2020",
  "Ben,Sample,https://www.linkedin.com/in/ben-t130,ben.t130@example.com,Sample Works,Designer,02 Jan 2020",
].join("\n");
const TAKEOUT_CSV = [
  "Name,Given Name,Family Name,E-mail 1 - Value",
  "Ada Sample,Ada,Sample,ada.t130@example.com",
  "Ben Sample,Ben,Sample,ben.t130@example.com",
].join("\n");

const X_TWEETS =
  'window.YTD.tweets.part0 = [{"tweet":{"id_str":"130001","full_text":"Sample","created_at":"Wed Oct 10 20:19:24 +0000 2018"}}]';

function xArchive(name: string): File {
  const bytes = zipSync({
    "data/follower.js": strToU8('window.YTD.follower.part0 = [{"follower":{"accountId":"130130"}}]'),
    "data/tweets.js": strToU8(X_TWEETS),
  });
  return new File([new Uint8Array(bytes)], name);
}

const PLATFORMS = [
  {
    platform: "linkedin",
    card: "Import Connections Export",
    importRoute: linkedinImport as Route,
    previewRoute: linkedinPreview as Route,
    goodFile: (name = "Connections.csv") => new File([LINKEDIN_CSV], name),
    table: "contacts",
    savedText: "2 added · 0 updated · 0 skipped",
    imported: "Your contacts are imported.",
  },
  {
    platform: "gmail",
    card: "Import Google Contacts (Takeout)",
    importRoute: gmailImport as Route,
    previewRoute: gmailPreview as Route,
    goodFile: (name = "contacts.csv") => new File([TAKEOUT_CSV], name),
    table: "contacts",
    savedText: "2 added · 0 updated · 0 skipped",
    imported: "Your contacts are imported.",
  },
  {
    platform: "x",
    card: "Import X archive",
    importRoute: xImport as Route,
    previewRoute: xPreview as Route,
    goodFile: (name = "archive.zip") => xArchive(name),
    table: "contacts",
    savedText: "1 added · 0 updated · 0 skipped",
    imported: "Your archive is imported.",
  },
] as const;

/** The upload routes read only the form. */
function formRequest(init?: RequestInit): NextRequest {
  return { formData: async () => init?.body } as unknown as NextRequest;
}

function rejectImportHistory(when = "1"): void {
  sqlite.exec(`CREATE TEMP TRIGGER t130_history BEFORE INSERT ON workflow_runs
    WHEN NEW.workflow_type = 'import' AND ${when}
    BEGIN SELECT RAISE(ABORT, 'no history'); END`);
}

function importRuns(): Array<{ status: string }> {
  return sqlite
    .prepare("SELECT status FROM workflow_runs WHERE workflow_type = 'import' ORDER BY rowid")
    .all() as Array<{ status: string }>;
}

describe("file imports on the Automation page", () => {
  let container: HTMLDivElement;
  let root: Root;
  let requests: string[];
  let pipelineTemplateId: string;
  /** Replaces an answer of the server, or runs a step just before the import route. */
  let overrides: Record<string, (init?: RequestInit) => Promise<Response>>;

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    resetCoreTables();
    pipelineTemplateId = createTemplate({
      name: "Contact profile pipeline", description: "", templateType: "enrichment", status: "active", systemPrompt: "",
      config: JSON.stringify({ pipeline: {
        version: 2, planner: "contact_profile", batchSize: 20,
        steps: [{ id: "persona", executor: "llm", handler: "generate_persona" }],
      } }),
    }).id;
    requests = [];
    overrides = {};
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      requests.push(url);
      if (overrides[url]) return overrides[url](init);
      for (const { platform, importRoute, previewRoute } of PLATFORMS) {
        if (url === `/api/platforms/${platform}/import`) return importRoute(formRequest(init));
        if (url === `/api/platforms/${platform}/import/preview`) return previewRoute(formRequest(init));
      }
      if (url === "/api/platforms/gmail/status") return gmailStatus();
      // The real status routes also ask RealTimeX for its browser sessions.
      if (url === "/api/platforms/x" || url === "/api/platforms/linkedin") {
        return Response.json({ importStats: getPlatformImportStats(url.split("/").pop()!) });
      }
      if (url.startsWith("/api/workflows/templates?")) {
        return Response.json({ data: [{ id: pipelineTemplateId, name: "Contact profile pipeline" }] });
      }
      if (url.startsWith(`/api/workflows/templates/${pipelineTemplateId}/backlog?`)) {
        return pipelineBacklog(new Request(`http://localhost${url}`), {
          params: Promise.resolve({ id: pipelineTemplateId }),
        });
      }
      return Response.json({});
    });
    router.push.mockReset();
    router.refresh.mockReset();
    // As Next does: the server renders the page again and React keeps the client state.
    router.refresh.mockImplementation(() => root.render(WorkflowsPage()));
    await load();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    sqlite.exec("DROP TRIGGER IF EXISTS temp.t130_history");
    vi.unstubAllGlobals();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  });

  async function settle() {
    for (let i = 0; i < 5; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
  }

  async function load() {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(WorkflowsPage()));
    await settle();
  }

  async function reload() {
    await act(async () => root.unmount());
    container.remove();
    await load();
  }

  function card(title: string): HTMLElement {
    const heading = [...container.querySelectorAll<HTMLElement>('[data-slot="card-title"]')].find(
      (element) => element.textContent === title
    );
    return heading!.closest<HTMLElement>('[data-slot="card"]')!;
  }

  const toast = () =>
    container.querySelector('button[aria-label="Dismiss"]')?.parentElement ?? null;

  async function click(button: Element) {
    await act(async () => {
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await settle();
  }

  async function chooseFile(title: string, file: File) {
    await click(card(title).querySelector("button")!);
    const input = container.querySelector<HTMLInputElement>('[data-testid="import-dialog-file-input"]')!;
    Object.defineProperty(input, "files", { value: [file], configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();
  }

  const runImport = () => click(container.querySelector('[data-testid="import-dialog-run"]')!);

  describe.each(PLATFORMS)("$platform", ({ platform, card: title, goodFile, imported, savedText, importRoute }) => {
    const importUrl = `/api/platforms/${platform}/import`;

    it("says that the data is imported and only the history entry is missing", async () => {
      rejectImportHistory();
      await chooseFile(title, goodFile());
      await runImport();

      expect(importRuns()).toEqual([]);
      expect(sqlite.prepare("SELECT COUNT(*) AS n FROM contacts").get()).not.toEqual({ n: 0 });
      expect(toast()?.textContent).toContain(imported);
      expect(toast()?.textContent).toContain(
        "Only the history entry is missing, so this import isn't listed in Runs."
      );
      expect(toast()?.getAttribute("role")).toBe("alert");
      expect(toast()?.textContent).not.toContain("View in Runs");
      expect(card(title).textContent).toMatch(/\d added · 0 updated · 0 skipped/);
    });

    it("doesn't leave 'Last import failed' on the card after a good retry without history", async () => {
      const badFile = () => {
        const form = new FormData();
        form.append("file", new File([`${LINKEDIN_HEADER}\n`], goodFile().name));
        return importRoute(formRequest({ body: form }));
      };
      await chooseFile(title, goodFile());
      overrides[importUrl] = badFile;
      await runImport();
      expect(card(title).textContent).toContain("Last import failed");

      delete overrides[importUrl];
      rejectImportHistory();
      await runImport();
      expect(importRuns()).toEqual([{ status: "failed" }]);
      expect(toast()?.textContent).toContain(imported);
      expect(card(title).textContent).not.toContain("Last import failed");
      expect(card(title).textContent).toMatch(/\d added · 0 updated · 0 skipped/);

      // The next recorded failure shows again.
      sqlite.exec("DROP TRIGGER temp.t130_history");
      await chooseFile(title, goodFile());
      overrides[importUrl] = badFile;
      await runImport();
      expect(card(title).textContent).toContain("Last import failed");
    });

    it("shows no warning, and the way to the run, when the run was recorded", async () => {
      await chooseFile(title, goodFile());
      await runImport();

      expect(importRuns().every((run) => run.status === "completed")).toBe(true);
      expect(toast()?.getAttribute("role")).toBe("status");
      expect(toast()?.textContent).not.toContain("history");
      const shown = card(title).textContent;
      expect(shown).toContain(savedText);
      const viewRun = [...toast()!.querySelectorAll("button")].find((b) => b.textContent === "View in Runs")!;
      await click(viewRun);
      expect(router.push).toHaveBeenCalledWith(expect.stringMatching(/^\/dashboard\/workflows\/.+/));
      await reload();
      expect(card(title).textContent).toBe(shown);
    });

    it("turns the card to 'Last import failed' as soon as the server recorded the failure", async () => {
      await chooseFile(title, goodFile());
      // The file is refused by the import itself, after a good inspection.
      overrides[importUrl] = () => {
        const form = new FormData();
        form.append("file", new File([`${LINKEDIN_HEADER}\n`], goodFile().name));
        return importRoute(formRequest({ body: form }));
      };
      await runImport();

      expect(importRuns()).toEqual([{ status: "failed" }]);
      expect(container.querySelector('[data-testid="import-dialog-error"]')?.textContent).toBeTruthy();
      expect(container.querySelector('[data-testid="import-dialog-run"]')).not.toBeNull();
      const shown = card(title).textContent;
      expect(shown).toContain("Last import failed");
      await reload();
      expect(card(title).textContent).toBe(shown);
    });

    it("leaves the card alone when the failure could not be recorded", async () => {
      await chooseFile(title, goodFile());
      rejectImportHistory();
      overrides[importUrl] = () => {
        const form = new FormData();
        form.append("file", new File([`${LINKEDIN_HEADER}\n`], goodFile().name));
        return importRoute(formRequest({ body: form }));
      };
      await runImport();

      expect(importRuns()).toEqual([]);
      expect(container.querySelector('[data-testid="import-dialog-error"]')?.textContent).toBeTruthy();
      expect(card(title).textContent).not.toContain("Last import failed");
    });

    it("leaves the card alone when the route refuses the request without recording a run", async () => {
      await chooseFile(title, goodFile());
      overrides[importUrl] = () => importRoute(formRequest({ body: new FormData() }));
      await runImport();

      expect(importRuns()).toEqual([]);
      expect(container.querySelector('[data-testid="import-dialog-error"]')?.textContent).toBe("No file provided");
      expect(card(title).textContent).not.toContain("Last import failed");
    });

    it("leaves the card alone when the inspection refuses the file", async () => {
      await chooseFile(title, new File(["not an export"], goodFile().name));

      expect(requests).not.toContain(importUrl);
      expect(importRuns()).toEqual([]);
      expect(container.querySelector('[data-testid="import-dialog-error"]')?.textContent).toBeTruthy();
      expect(card(title).textContent).not.toContain("Last import failed");
    });
  });

  it("keeps the way to the saved run when only one of an X archive's two runs is missing", async () => {
    rejectImportHistory("json_extract(NEW.config, '$.importSubType') = 'x_archive_contacts'");
    await chooseFile("Import X archive", xArchive("archive.zip"));
    await runImport();

    expect(importRuns()).toEqual([{ status: "completed" }]);
    expect(toast()?.textContent).toContain(
      "Your archive is imported. Only part of the history is missing, so Runs doesn't show all of this import."
    );
    expect(toast()?.textContent).toContain("View in Runs");
  });

  describe("when rows fail but the route answers 200", () => {
    /** The database refuses these rows, as a constraint or a full disk would. */
    function rejectRows(table: string, when = "1") {
      sqlite.exec(`CREATE TEMP TRIGGER t130_rows_${table} BEFORE INSERT ON ${table} WHEN ${when}
        BEGIN SELECT RAISE(ABORT, 'secret detail'); END`);
    }

    afterEach(() => {
      sqlite.exec("DROP TRIGGER IF EXISTS temp.t130_rows_contacts");
      sqlite.exec("DROP TRIGGER IF EXISTS temp.t130_rows_content_items");
    });

    const expectNoErrorText = () => {
      for (const text of ["secret detail", "Failed to process", "Sample", "130130"]) {
        expect(toast()?.textContent).not.toContain(text);
      }
    };
    const viewRun = () =>
      [...toast()!.querySelectorAll("button")].find((b) => b.textContent === "View in Runs");

    it.each(PLATFORMS)("$platform: says that the import failed when no row was saved", async (entry) => {
      rejectRows("contacts");
      rejectRows("content_items");
      await chooseFile(entry.card, entry.goodFile());
      await runImport();

      const name = entry.goodFile().name;
      expect(importRuns().every((run) => run.status === "failed")).toBe(true);
      expect(toast()?.textContent).toContain(
        `Import failed. ${name}: 0 added, 0 updated, 0 skipped, 2 failed`
      );
      expect(toast()?.textContent).not.toContain("Imported");
      expect(toast()?.getAttribute("role")).toBe("alert");
      expectNoErrorText();
      expect(container.textContent).not.toContain("contacts need profile work");
      const shown = card(entry.card).textContent;
      expect(shown).toContain("Last import failed");
      await click(viewRun()!);
      const runIds = sqlite.prepare("SELECT id FROM workflow_runs WHERE workflow_type = 'import'").all() as Array<{ id: string }>;
      expect(runIds.map((run) => `/dashboard/workflows/${run.id}`)).toContain(router.push.mock.calls[0][0]);
      await reload();
      expect(card(entry.card).textContent).toBe(shown);
    });

    it.each(PLATFORMS.filter((entry) => entry.platform !== "x"))(
      "$platform: names how many rows failed next to the other numbers",
      async (entry) => {
        rejectRows("contacts", "NEW.name LIKE 'Ben%'");
        await chooseFile(entry.card, entry.goodFile());
        await runImport();

        expect(importRuns()).toEqual([{ status: "completed" }]);
        expect(toast()?.textContent).toContain(
          `Imported ${entry.goodFile().name}: 1 added, 0 updated, 0 skipped, 1 failed`
        );
        expect(toast()?.getAttribute("role")).toBe("alert");
        expectNoErrorText();
        expect(card(entry.card).textContent).toContain("1 added · 0 updated · 0 skipped");
      }
    );

    it.each([
      ["contacts", "0 contacts added · 1 tweets imported · 1 failed", "1 added · 0 updated · 0 skipped"],
      ["content_items", "1 contacts added · 0 tweets imported · 1 failed", "Last import failed"],
    ])("x: judges both parts together when only %s fail", async (table, message, cardText) => {
      rejectRows(table);
      await chooseFile("Import X archive", xArchive("archive.zip"));
      await runImport();

      expect(toast()?.textContent).toContain(message);
      expect(toast()?.textContent).not.toContain("Import failed");
      expectNoErrorText();
      // The card shows the last of the two runs, the tweets.
      expect(card("Import X archive").textContent).toContain(cardText);
    });

    /** An X archive with these followers, and accounts followed or tweets when given. */
    const followers = (ids: string[], { following = [] as string[], tweets = "" } = {}) => {
      const slice = (key: string, accounts: string[]) =>
        strToU8(
          `window.YTD.${key}.part0 = ${JSON.stringify(accounts.map((accountId) => ({ [key]: { accountId } })))}`
        );
      const bytes = zipSync({
        "data/follower.js": slice("follower", ids),
        ...(following.length > 0 ? { "data/following.js": slice("following", following) } : {}),
        ...(tweets ? { "data/tweets.js": strToU8(tweets) } : {}),
      });
      return new File([new Uint8Array(bytes)], "archive.zip");
    };
    const profileHint = () => container.textContent?.match(/(\d+) X contacts? needs? profile work/)?.[1];

    it("gmail: names a card that fits more than one contact, and says why a contact was added", async () => {
      const csv = (...names: string[]) =>
        new File([["First Name,Last Name,E-mail 1 - Value", ...names.map((name) => `${name},Sample,home@example.com`)].join("\n")], "contacts.csv");
      for (let i = 0; i < 2; i++) createContact({ name: "Ann Sample", email: "home@example.com" });
      await chooseFile("Import Google Contacts (Takeout)", csv("Ann", "Ben"));
      await runImport();
      expect(toast()?.textContent).toContain(
        "Imported contacts.csv: 1 added, 0 updated, 1 skipped. Skipped because more than one contact fits: Ann Sample. " +
          "Added although another contact has the same email address: 1."
      );
    });

    it("x: asks for profile work only for contacts that were saved", async () => {
      // All contacts fail, the tweet is saved.
      rejectRows("contacts");
      await chooseFile("Import X archive", followers(["130130", "130131"], { tweets: X_TWEETS }));
      await runImport();
      expect(toast()?.textContent).toContain("0 contacts added · 1 tweets imported · 2 failed");
      expect(profileHint()).toBeUndefined();

      // One of the two contacts fails.
      sqlite.exec("DROP TRIGGER temp.t130_rows_contacts");
      rejectRows("contacts", "NEW.name LIKE '%130131'");
      await chooseFile("Import X archive", followers(["130130", "130131"], { tweets: X_TWEETS }));
      await runImport();
      expect(toast()?.textContent).toContain("1 contacts added · 0 tweets imported · 1 failed");
      expect(profileHint()).toBe("1");
    });

    it("x: shows the request for profile work once, also when the page is refreshed after it came", async () => {
      // As in the browser: the answer of the server comes in a transition, after the count is there.
      let refresh = () => {};
      router.refresh.mockImplementation(() => {
        refresh = () => startTransition(() => root.render(WorkflowsPage()));
      });
      const panels = () => container.querySelectorAll('[data-testid="archive-pipeline-follow-up"]').length;
      await chooseFile("Import X archive", followers(["130130", "130131"]));
      await runImport();
      expect(panels()).toBe(1);

      await act(async () => refresh());
      await settle();
      expect(panels()).toBe(1);
    });

    it("x: asks for profile work when contacts were saved and all tweets failed", async () => {
      rejectRows("content_items");
      await chooseFile("Import X archive", followers(["130130", "130131"], { tweets: X_TWEETS }));
      await runImport();
      expect(toast()?.textContent).toContain("2 contacts added · 0 tweets imported · 1 failed");
      expect(profileHint()).toBe("2");
    });

    it("x: doesn't ask for profile work when an import neither added nor updated a contact", async () => {
      await chooseFile("Import X archive", followers(["130130"]));
      await runImport();
      expect(profileHint()).toBe("1");

      // The contact is known and skipped, the tweet is new.
      await reload();
      await chooseFile("Import X archive", followers(["130130"], { tweets: X_TWEETS }));
      await runImport();
      expect(toast()?.textContent).toContain("0 contacts added · 1 tweets imported");
      expect(profileHint()).toBeUndefined();

      // Only the contact's handle is new, from a reply.
      await reload();
      const reply = X_TWEETS.replace(
        '"id_str":"130001"',
        '"id_str":"130002","in_reply_to_user_id_str":"130130","in_reply_to_screen_name":"sample_130"'
      );
      await chooseFile("Import X archive", followers(["130130"], { tweets: reply }));
      await runImport();
      expect(toast()?.textContent).toContain("0 contacts added, 1 handles from tweets · 1 tweets imported");
      expect(profileHint()).toBeUndefined();
    });

    it("x: counts all X contacts that need profile work, also those of an earlier import", async () => {
      await chooseFile("Import X archive", followers(["130130", "130131"]));
      await runImport();
      expect(profileHint()).toBe("2");

      // One known contact is now also followed, one is new and one is skipped.
      await reload();
      await chooseFile("Import X archive", followers(["130130", "130131", "130132"], { following: ["130130"] }));
      await runImport();
      expect(toast()?.textContent).toContain("1 contacts added");
      expect(profileHint()).toBe("3");
    });

    it("doesn't claim that only the history is missing when rows failed too", async () => {
      rejectRows("contacts", "NEW.name LIKE 'Ben%'");
      rejectImportHistory();
      await chooseFile("Import Connections Export", new File([LINKEDIN_CSV], "Connections.csv"));
      await runImport();

      expect(toast()?.textContent).toContain("1 added, 0 updated, 0 skipped, 1 failed");
      expect(toast()?.textContent).toContain("This import's history entry is missing, so it isn't listed in Runs.");
      expect(toast()?.textContent).not.toContain("Your contacts are imported");
    });

    it("x: doesn't claim that only the history is missing when all contacts failed", async () => {
      rejectRows("contacts");
      rejectImportHistory();
      await chooseFile("Import X archive", xArchive("archive.zip"));
      await runImport();

      expect(toast()?.textContent).toContain("0 contacts added · 1 tweets imported · 1 failed");
      expect(toast()?.textContent).toContain("This import's history entry is missing, so it isn't listed in Runs.");
      expect(toast()?.textContent).not.toContain("Your archive is imported");
    });

    it("x: says that part of the history is missing when contacts failed and one run was saved", async () => {
      rejectRows("contacts");
      rejectImportHistory("json_extract(NEW.config, '$.importSubType') = 'x_archive_contacts'");
      await chooseFile("Import X archive", xArchive("archive.zip"));
      await runImport();

      expect(toast()?.textContent).toContain(
        "Part of this import's history is missing, so Runs doesn't show all of it."
      );
      expect(toast()?.textContent).not.toContain("Your archive is imported");
      expect(viewRun()).toBeDefined();
    });

    it("says that the import failed, as the server records it, when the other rows were skipped", async () => {
      await chooseFile("Import X archive", followers(["130130"]));
      await runImport();
      // The first follower is known by now and is skipped; the new one fails.
      rejectRows("contacts");
      await chooseFile("Import X archive", followers(["130130", "130131"]));
      await runImport();

      expect(importRuns()).toEqual([{ status: "completed" }, { status: "failed" }]);
      expect(toast()?.textContent).toContain(
        "Import failed. archive.zip: 0 added, 0 updated, 1 skipped, 1 failed"
      );
      expect(card("Import X archive").textContent).toContain("Last import failed");
    });

    it("doesn't turn the card red when every row failed and the run could not be recorded", async () => {
      rejectRows("contacts");
      rejectImportHistory();
      await chooseFile("Import Connections Export", new File([LINKEDIN_CSV], "Connections.csv"));
      await runImport();

      expect(importRuns()).toEqual([]);
      expect(toast()?.textContent).toContain("Import failed. Connections.csv");
      expect(viewRun()).toBeUndefined();
      const shown = card("Import Connections Export").textContent;
      expect(shown).not.toContain("Last import failed");
      await reload();
      expect(card("Import Connections Export").textContent).toBe(shown);
    });
  });

  it("doesn't reload the page when no server answered", async () => {
    await chooseFile("Import Connections Export", new File([LINKEDIN_CSV], "Connections.csv"));
    overrides["/api/platforms/linkedin/import"] = () => Promise.reject(new TypeError("Failed to fetch"));
    await runImport();

    expect(container.querySelector('[data-testid="import-dialog-error"]')?.textContent).toBe("Import failed");
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("gives a second import's toast its own 10 seconds", async () => {
    await chooseFile("Import Connections Export", new File([LINKEDIN_CSV], "Connections.csv"));
    await runImport();
    const first = toast();
    expect(first).not.toBeNull();
    await chooseFile("Import Connections Export", new File([LINKEDIN_CSV], "Connections.csv"));
    await runImport();
    expect(toast()).not.toBeNull();
    expect(toast()).not.toBe(first);
  });

  it("keeps a message that names lines of the file until the user closes it, and no other", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    try {
      const wait = (ms: number) => act(async () => { vi.advanceTimersByTime(ms); });
      await chooseFile("Import Connections Export", new File([`${LINKEDIN_CSV}\n,,,,Sample Works,,03 Jan 2020`], "Connections.csv"));
      await runImport();
      await wait(600_000);
      expect(toast()?.textContent).toContain("Rows left out because they have no name: 1 (line 4).");
      await click(container.querySelector('button[aria-label="Dismiss"]')!);
      expect(toast()).toBeNull();

      await chooseFile("Import Connections Export", new File([LINKEDIN_CSV], "Connections.csv"));
      await runImport();
      expect(toast()).not.toBeNull();
      await wait(10_000);
      expect(toast()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
