/** The searches of the lists: contacts, companies, launches, niches and events (#932). */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET as getContacts } from "@/app/api/contacts/route";
import { GET as getOrgs } from "@/app/api/orgs/route";
import { NextRequest } from "next/server";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db, sqlite } from "@/lib/db/client";
import { listContacts } from "@/lib/db/queries/contacts";
import { listEvents } from "@/lib/db/queries/events";
import { listLaunches } from "@/lib/db/queries/launches";
import { listNiches } from "@/lib/db/queries/niches";
import { listOrgs } from "@/lib/db/queries/orgs";
import {
  contactChannels,
  contactEmployments,
  contactIdentities,
  contacts,
  events,
  launches,
  niches,
  orgs,
} from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";

type Found = { data: { name: string }[]; total: number };
const LISTS: Record<string, { store: (name: string, id: string) => void; list: (search: string, pageSize?: number) => Found }> = {
  contacts: {
    store: (name, id) => void db.insert(contacts).values({ id, name }).run(),
    list: (search, pageSize) => listContacts({ search, pageSize }),
  },
  companies: {
    store: (name, id) => void db.insert(orgs).values({ id, name, orgType: "company", source: "test" }).run(),
    list: (search, pageSize) => listOrgs({ search, pageSize }),
  },
  launches: {
    store: (name, id) => void db.insert(launches).values({ id, name }).run(),
    list: (search, pageSize) => listLaunches({ search, pageSize }),
  },
  niches: {
    store: (name, id) => void db.insert(niches).values({ id, name, slug: id, source: "test" }).run(),
    list: (search, pageSize) => listNiches({ search, pageSize }),
  },
  events: {
    store: (name, id) => void db.insert(events).values({ id, name }).run(),
    list: (search, pageSize) => listEvents({ search, pageSize }),
  },
};

beforeEach(() => {
  resetCoreTables();
});

describe.each(Object.entries(LISTS))("the search of %s", (_list, { store, list }) => {
  const storeAll = (...names: string[]) => names.forEach((name, index) => store(name, `row-${index}`));
  const found = (search: string) => {
    const { data, total } = list(search, 100);
    expect(total, `the count for ${JSON.stringify(search)}`).toBe(data.length);
    return data.map(({ name }) => name).sort();
  };

  it("finds a name in every spelling of its case and accents, composed or not", () => {
    const spellings = ["Nguyen Demo", "Nguyễn Demo", "NGUYỄN DEMO", "Nguyễn Demo".normalize("NFD")];
    storeAll(...spellings, "Someone Else");
    for (const search of ["nguyen", "NGUYEN", "nguyễn", "Nguyễn", "NGUYỄN", "nguyễn".normalize("NFD"), "guyễn d"]) {
      expect(found(search), search).toEqual([...spellings].sort());
    }
  });

  it.each([
    ["Đinh Sample", "dinh"], ["Dinh Sample", "ĐINH"], ["Bjørn Sample", "bjorn"], ["Weiß Sample", "WEISS"],
    ["Weiss Sample", "weiß"], ["İzmir Sample", "izmir"], ["Izmir Sample", "İZMİR"], ["Işık Sample", "isik"],
    ["Łódź Sample", "lodz"], ["Hawaiʻi Sample", "HAWAII"], ["ΟΔΥΣΣΕΥΣ", "οδυσ"], ["Οδυσσεύς", "ΟΔΥΣΣΕΥΣ"],
    ["Андрей", "АНДРЕЙ"], ["Ｗｉｄｅ Sample", "wide"], ["Acme\u00a0Sample", "acme sample"],
  ])("finds %s by %s", (name, search) => {
    storeAll(name, "Unrelated");
    expect(found(search)).toEqual([name]);
  });

  // In parts, each first text would be the beginning of the second one.
  it.each([
    ["Hangul", "가", "각"], ["Japanese with a voiced mark", "き", "ぎ"], ["Thai", "กา", "ก่า"], ["Arabic", "سا", "سآ"],
  ])("keeps %s letters whole", (_script, plain, other) => {
    storeAll(plain, other.normalize("NFD"));
    for (const form of ["NFC", "NFD"] as const) {
      expect(found(plain.normalize(form)), form).toEqual([plain]);
      expect(found(other.normalize(form)), form).toEqual([other.normalize("NFD")]);
    }
  });

  it("takes %, _ and \\ as they are", () => {
    storeAll("100% Sample", "snake_case", "back\\slash", "full ％ ＿ ＼", "Plain Sample");
    expect(found("%")).toEqual(["100% Sample", "full ％ ＿ ＼"]);
    expect(found("％")).toEqual(["100% Sample", "full ％ ＿ ＼"]);
    expect(found("_")).toEqual(["full ％ ＿ ＼", "snake_case"]);
    expect(found("＿")).toEqual(["full ％ ＿ ＼", "snake_case"]);
    expect(found("\\")).toEqual(["back\\slash", "full ％ ＿ ＼"]);
    expect(found("s%e")).toEqual([]);
    expect(found("snake%")).toEqual([]);
    expect(found("\\%")).toEqual([]);
    expect(found("e_c")).toEqual(["snake_case"]);
  });

  it("drops the spaces outside, and lists everything for a search of only spaces", () => {
    storeAll("Example One", "Another");
    expect(found("  Example  ")).toEqual(["Example One"]);
    expect(found("\t example one\n")).toEqual(["Example One"]);
    for (const search of ["", " ", "   ", "\u00a0", "\n\t"]) expect(found(search), JSON.stringify(search)).toHaveLength(2);
  });

  it("finds nothing by accents alone", () => {
    storeAll("Example One", "Hawaiʻi", "Nguyễn");
    for (const search of ["\u02bb", "\u0301", " \u0301 ", "\u00b4", "\u00a8 \u02bb"]) {
      expect(found(search), JSON.stringify(search)).toEqual([]);
    }
  });

  it("counts all that it finds, not only those of the page", () => {
    storeAll("Trần A", "TRẦN B", "Tran C", "Other");
    expect(list("trần", 2)).toMatchObject({ total: 3, data: [{}, {}] });
  });

  it("takes a search that is longer than any name", () => {
    storeAll("Example One");
    expect(found("ễ".repeat(60_000))).toEqual([]);
  });
});

describe("what a contact is found by", () => {
  const person = (id: string) => {
    db.insert(contacts).values({ id, name: "Someone" }).run();
    return id;
  };
  const idsBy = (search: string, sharedOnly?: boolean) => {
    const { data, total } = listContacts({ search, sharedOnly });
    expect(total).toBe(data.length);
    return data.map(({ id }) => id).sort();
  };
  const channel = (contactId: string, value: string, scope: "shared" | "local_only" = "shared", channelType = "email") =>
    db.insert(contactChannels)
      .values({ id: `channel-${contactId}`, contactId, channelType, value, valueNormalized: value.toLowerCase(), scope, source: "test" })
      .run();
  const company = (id: string, name: string, scope: "shared" | "local_only" = "shared") => {
    db.insert(orgs).values({ id, name, orgType: "company", scope, source: "test" }).run();
    return id;
  };
  const job = (contactId: string, orgId: string, values: Partial<typeof contactEmployments.$inferInsert> = {}) =>
    db.insert(contactEmployments).values({ id: `job-${contactId}`, contactId, orgId, isCurrent: true, source: "test", ...values }).run();

  it("each name, the email address, the account and the job, in every spelling", () => {
    db.insert(contacts).values({ id: "first", name: "x", firstName: "Trầm" }).run();
    db.insert(contacts).values({ id: "last", name: "x", lastName: "TRẦM" }).run();
    channel(person("email"), "Trầm@example.com");
    const account = { platform: "x" as const, platformUserId: "none" };
    db.insert(contactIdentities).values([
      { ...account, id: "i1", contactId: person("handle"), platformHandle: "TRẦM_1", platformUserId: "u1" },
      { ...account, id: "i2", contactId: person("account"), platformUserId: "Trầm-2" },
      { ...account, id: "i3", contactId: person("shown"), displayName: "Trầm", platformUserId: "u3" },
      { ...account, id: "i4", contactId: person("headline"), headline: "Builds TRẦM", platformUserId: "u4" },
    ]).run();
    const plain = company("org-plain", "Plain");
    job(person("title"), plain, { title: "Head of Trầm" });
    job(person("company"), company("org-found", "TRẦM Studio"));
    person("nobody");
    const everybody = ["account", "company", "email", "first", "handle", "headline", "last", "shown", "title"];
    for (const search of ["tram", "TRẦM", "trầm"]) {
      expect(idsBy(search), search).toEqual(everybody);
      expect(idsBy(search, true), search).toEqual(everybody);
    }
  });

  it("not a phone number, nor a company where somebody worked before", () => {
    channel(person("phone"), "Trầm 555", "shared", "phone");
    job(person("former"), company("org", "Trầm Studio"), { isCurrent: false });
    expect(idsBy("trầm")).toEqual([]);
  });

  it("a former job by its title, as before", () => {
    job(person("former"), company("org", "Studio"), { isCurrent: false, title: "Trầm Lead" });
    expect(idsBy("tram")).toEqual(["former"]);
  });

  it("together with the other filters, on every page and in every order", () => {
    const add = (id: string, values: Partial<typeof contacts.$inferInsert> = {}) =>
      db.insert(contacts).values({ id, name: "Trầm", funnelStage: "engaged", enrichmentScore: 50, ...values }).run();
    add("a", { createdAt: 3 });
    add("b", { createdAt: 2 });
    add("c", { createdAt: 1 });
    add("other-stage", { funnelStage: "prospect" });
    add("other-name", { name: "Someone" });
    add("archived", { metadata: '{"archived":1}' });
    for (const opts of [{}, { sharedOnly: true }, { sharedOnly: true, minEnrichmentScore: 0 }]) {
      const page = (page: number) => listContacts({ ...opts, search: "tram", funnelStage: "engaged", page, pageSize: 2 });
      expect(page(1).data.map(({ id }) => id), JSON.stringify(opts)).toEqual(["a", "b"]);
      expect(page(2).data.map(({ id }) => id), JSON.stringify(opts)).toEqual(["c"]);
      expect([page(1).total, page(2).total, page(3).total]).toEqual([3, 3, 3]);
    }
    expect(listContacts({ search: "tram", includeArchived: true }).total).toBe(5);
    expect(listContacts({ search: "tram", ids: ["b", "other-name"] }).data.map(({ id }) => id)).toEqual(["b"]);
  });

  it("private entries only for the user", async () => {
    channel(person("private-email"), "trầm@example.com", "local_only");
    const shared = company("org-shared", "Trầm Shared");
    const hidden = company("org-private", "Trầm Private", "local_only");
    job(person("private-job"), shared, { title: "Trầm Lead", scope: "local_only" });
    job(person("private-company"), hidden, { title: "Trầm Lead" });
    const all = ["private-company", "private-email", "private-job"];
    for (const search of ["tram", "Trầm", "TRẦM"]) {
      expect(idsBy(search), search).toEqual(all);
      expect(idsBy(search, true), search).toEqual([]);
      expect(await invokeAgentTool("query_contacts", { search }), search).toMatchObject({ total: 0, contacts: [] });
      expect(await invokeAgentTool("query_contacts", { search, includeLocalOnly: true }), search).toMatchObject({ total: 3 });
      expect(await invokeAgentTool("query_orgs", { search }), search).toMatchObject({ total: 1, orgs: [{ id: shared }] });
      expect(await invokeAgentTool("query_orgs", { search, includeLocalOnly: true }), search).toMatchObject({ total: 2 });
    }
  });
});

it("a name that is just what was searched for comes first, so a short list shows it", () => {
  // "Lê" is part of all of them, and all the others are newer.
  const others = Array.from({ length: 30 }, (_, index) => ({ id: `other-${index}`, name: `Alexa Sample ${index}` }));
  db.insert(contacts).values([{ id: "exact", name: "Lê", createdAt: 1, enrichmentScore: 90 }, ...others.map((one) => ({ ...one, createdAt: 2 }))]).run();
  db.insert(orgs).values([{ id: "exact", name: "Lê", updatedAt: 1 }, ...others.map((one) => ({ ...one, updatedAt: 2 }))]
    .map((one) => ({ ...one, orgType: "company" as const, source: "test" }))).run();
  for (const search of ["Lê", " LE ", "lê"]) {
    expect(listOrgs({ search, pageSize: 10 }), search).toMatchObject({ total: 31, data: [{ id: "exact" }, ...Array(9).fill({})] });
    expect(listContacts({ search, pageSize: 8 }), search).toMatchObject({ total: 31, data: [{ id: "exact" }, ...Array(7).fill({})] });
    expect(listContacts({ search, sharedOnly: true, minEnrichmentScore: 0, pageSize: 8 }).data[0]?.id, search).toBe("exact");
    // An order that somebody chose stays as it is.
    expect(listOrgs({ search, sort: "name", pageSize: 40 }).data.at(-1)?.id, search).toBe("exact");
    expect(listContacts({ search, sort: "enrichmentScore", pageSize: 40 }).data.at(-1)?.id, search).toBe("exact");
  }
  expect(listOrgs({ search: "sample", pageSize: 40 }).total).toBe(30);
  expect(listOrgs({ pageSize: 10 }).data.map(({ id }) => id)).not.toContain("exact");
});

it("found contacts with the same time or score come by ID, each on one page", () => {
  const ids = ["d", "a", "c", "e", "b"];
  db.insert(contacts).values(ids.map((id) => ({ id, name: `Tie ${id}`, createdAt: 1, enrichmentScore: 10 }))).run();
  for (const sort of ["createdAt", "enrichmentScore"] as const) {
    const pages = [1, 2, 3].flatMap((page) => listContacts({ search: "tie", sort, page, pageSize: 2 }).data.map(({ id }) => id));
    expect(pages, sort).toEqual(["a", "b", "c", "d", "e"]);
  }
  // SQLite may read them by ID anyway, so the order is also looked up in the query.
  const prepare = vi.spyOn(sqlite, "prepare");
  listContacts({ search: "tie" });
  listContacts({ search: "tie", sort: "enrichmentScore" });
  const orders = prepare.mock.calls.flatMap(([text]) => text.match(/order by .* limit \?/) ?? []);
  prepare.mockRestore();
  expect(orders).toHaveLength(2);
  for (const order of orders) expect(order).toMatch(/, "contacts"\."id" asc limit \?$/);
});

it("an exact name isn't in front of the oldest when they are asked for first", async () => {
  db.insert(contacts).values([{ id: "old", name: "Alexa Sample", createdAt: 1 }, { id: "mid", name: "Lena Sample", createdAt: 2 }, { id: "exact", name: "Lê", createdAt: 3 }]).run();
  const asked = async (order: string) => [
    ((await invokeAgentTool("query_contacts", { search: "Lê", sort: "createdAt", order })) as { contacts: { id: string }[] }).contacts,
    ((await (await getContacts(new NextRequest(`http://localhost/api/contacts?search=le&order=${order}`))).json()) as { data: { id: string }[] }).data,
  ].map((rows) => rows.map(({ id }) => id));
  expect(await asked("asc")).toEqual([["old", "mid", "exact"], ["old", "mid", "exact"]]);
  expect(await asked("desc")).toEqual([["exact", "mid", "old"], ["exact", "mid", "old"]]);
});

it("spaces around a stored name don't count for an exact one", () => {
  const names = { spaces: "  Lê ", noBreak: "\u00a0LE\u00a0", newer: "Lena Sample" };
  Object.entries(names).forEach(([id, name], index) => {
    db.insert(contacts).values({ id, name, createdAt: index }).run();
    db.insert(orgs).values({ id, name, orgType: "company", source: "test", updatedAt: index }).run();
  });
  expect(listContacts({ search: "le" }).data.map(({ id }) => id)).toEqual(["noBreak", "spaces", "newer"]);
  expect(listOrgs({ search: "le" }).data.map(({ id }) => id)).toEqual(["noBreak", "spaces", "newer"]);
});

it("the highest score first stays so with an exact name", () => {
  db.insert(contacts).values([{ id: "exact", name: "Lê", enrichmentScore: 10 }, { id: "high", name: "Alexa Sample", enrichmentScore: 90 }]).run();
  expect(listContacts({ search: "le", sort: "enrichmentScore", order: "desc" }).data.map(({ id }) => id)).toEqual(["high", "exact"]);
});

it("the own contact stays in front of an exact name", () => {
  db.insert(contacts).values([{ id: "exact", name: "Lê", createdAt: 5 }, { id: "self", name: "Alexa Sample", isSelf: true, createdAt: 1 }]).run();
  expect(listContacts({ search: "le" }).data.map(({ id }) => id)).toEqual(["self", "exact"]);
});

it("a niche is found by its slug and an event by its venue, too", () => {
  LISTS.niches.store("Someone", "trầm-2026");
  db.insert(events).values({ id: "event", name: "Someone", venue: "TRẦM Hall" }).run();
  expect(listNiches({ search: "tram-2026" }).total).toBe(1);
  expect(listEvents({ search: "trầm hall" }).total).toBe(1);
});

it("a company is found by its domain, too", () => {
  db.insert(orgs).values({ id: "org", name: "Someone", domain: "münchen-sample.example", orgType: "company", source: "test" }).run();
  expect(listOrgs({ search: " MUNCHEN-sample " }).total).toBe(1);
});

it("GET /api/contacts and GET /api/orgs search in the same way", async () => {
  LISTS.contacts.store("Nguyễn Sample", "contact");
  LISTS.contacts.store("Other", "contact-2");
  LISTS.companies.store("Nguyễn Studio", "org");
  LISTS.companies.store("Other", "org-2");
  for (const [get, path] of [[getContacts, "contacts"], [getOrgs, "orgs"]] as const) {
    const total = async (search: string) =>
      (await (await get(new NextRequest(`http://localhost/api/${path}?search=${encodeURIComponent(search)}`))).json()).total;
    expect(await total(" NGUYEN "), path).toBe(1);
    expect(await total("%"), path).toBe(0);
    expect(await total("   "), path).toBe(2);
  }
});
