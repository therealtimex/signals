import { beforeEach, expect, it, vi } from "vitest";
import { db } from "@/lib/db/client";
import { createContact, getContactById } from "@/lib/db/queries/contacts";
import { getSyncCursor } from "@/lib/db/queries/sync";
import { syncCursors } from "@/lib/db/schema";
import { getGoogleContacts } from "@/lib/platforms/gmail/client";
import { syncContactsFromGmail } from "@/lib/platforms/sync-gmail-contacts";
import { namesAndCompanies, resetGoogleTables } from "@/test/google-cards";

vi.mock("@/lib/platforms/gmail/client", () => ({ getGoogleContacts: vi.fn() }));

const ACCOUNT = "google-account";
const person = (name: string) => ({
  resourceName: `people/${name}`,
  names: [{ displayName: name }],
  emailAddresses: [{ value: "home@example.com" }],
  organizations: [{ name: `${name} Ltd` }],
});
type Page = string[] | Error | "no answer";

/** Google answers with these pages; the token of a page is its number. */
function answer(...pages: Page[]): void {
  vi.mocked(getGoogleContacts).mockReset().mockImplementation(async (_account, opts) => {
    const at = Number(opts?.pageToken ?? 0);
    const page = pages[at]!;
    if (page === "no answer") return new Promise(() => {});
    if (page instanceof Error) throw page;
    return { connections: page.map(person), nextPageToken: at + 1 < pages.length ? `${at + 1}` : undefined } as never;
  });
}
const cursor = () => getSyncCursor(ACCOUNT, "google_contacts");

beforeEach(resetGoogleTables);

it("a test starts without the sync state of the one before", async () => {
  answer(["Alice Hill"], ["Bob Hill"]);
  await syncContactsFromGmail(ACCOUNT);
  resetGoogleTables();
  expect(db.select().from(syncCursors).all()).toEqual([]);
});

it("cards of two people that fit one contact are told apart when they are on two pages, in either order", async () => {
  for (const pages of [[["Jane Hill"], ["John Hill"]], [["John Hill"], ["Jane Hill"]]]) {
    resetGoogleTables();
    const { id } = createContact({ name: "J. Hill", email: "home@example.com", company: "Acme" });
    answer(...pages);
    expect(await syncContactsFromGmail(ACCOUNT)).toMatchObject({ added: 2, updated: 0, errors: [] });
    expect(getContactById(id)).toMatchObject({ name: "J. Hill", company: "Acme" });
    expect(namesAndCompanies()).toEqual(["J. Hill, Acme", "Jane Hill, Jane Hill Ltd", "John Hill, John Hill Ltd"]);
    expect(await syncContactsFromGmail(ACCOUNT)).toMatchObject({ added: 0, updated: 2, errors: [] });
    expect(cursor()).toMatchObject({ syncStatus: "completed", cursor: null });
  }
});

it("a page that fails: the pages before it are written, and the error is reported", async () => {
  answer(["Alice Hill"], ["Bob Hill"], new Error("Google is away"), ["Kim Hill"]);
  expect(await syncContactsFromGmail(ACCOUNT)).toMatchObject({ added: 2, errors: ["Sync failed: Google is away"] });
  expect(namesAndCompanies()).toEqual(["Alice Hill, Alice Hill Ltd", "Bob Hill, Bob Hill Ltd"]);
  expect(cursor()).toMatchObject({ syncStatus: "failed", lastError: "Google is away", cursor: "2" });

  answer(["Alice Hill"], ["Bob Hill"], ["Kim Hill"]);
  expect(await syncContactsFromGmail(ACCOUNT)).toMatchObject({ added: 1, updated: 2, errors: [] });
});

it("a sync that dies between reading and writing remembers no card as finished, and the next one brings them all", async () => {
  answer(["Alice Hill"], "no answer");
  void syncContactsFromGmail(ACCOUNT);
  await vi.waitFor(() => expect(getGoogleContacts).toHaveBeenCalledTimes(2));
  expect(namesAndCompanies()).toEqual([]);
  expect(cursor()).toMatchObject({ totalItemsSynced: 0, cursor: null, lastSyncCompletedAt: null });

  answer(["Alice Hill"], ["Bob Hill"]);
  expect(await syncContactsFromGmail(ACCOUNT)).toMatchObject({ added: 2, errors: [] });
  expect(getGoogleContacts).toHaveBeenNthCalledWith(1, ACCOUNT, { pageToken: undefined, pageSize: 100 });
  expect(namesAndCompanies()).toHaveLength(2);
});

it("a sync reads no page after its limit", async () => {
  answer(["Alice Hill"], ["Bob Hill"], ["Kim Hill"]);
  expect(await syncContactsFromGmail(ACCOUNT, { maxPages: 2 })).toMatchObject({ added: 2, errors: [] });
  expect(getGoogleContacts).toHaveBeenCalledTimes(2);
  expect(cursor()).toMatchObject({ syncStatus: "completed", cursor: "2" });
});
