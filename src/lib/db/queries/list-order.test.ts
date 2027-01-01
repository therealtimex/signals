/** The order of the lists of contacts and companies, and that their pages have each row once (#933). */
import { beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { GET as getContacts } from "@/app/api/contacts/route";
import { db } from "@/lib/db/client";
import { listContacts } from "@/lib/db/queries/contacts";
import { listOrgs } from "@/lib/db/queries/orgs";
import { contacts, graphEdges, orgs } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";

type ContactOptions = NonNullable<Parameters<typeof listContacts>[0]>;
type OrgOptions = NonNullable<Parameters<typeof listOrgs>[0]>;

/** 60 IDs, stored in an order that is neither theirs nor the reverse. */
const IDS = Array.from({ length: 60 }, (_, index) => `row-${String((index * 37) % 60).padStart(2, "0")}`);
const SORTED = [...IDS].sort();
const pagesOf = (list: (page: number) => { data: { id: string }[]; total: number }) =>
  Array.from({ length: 10 }, (_, index) => list(index + 1)).flatMap(({ data, total }) => {
    expect(total).toBe(IDS.length);
    return data.map(({ id }) => id);
  });

beforeEach(() => {
  resetCoreTables();
});

describe("equal rows come by their ID, each on one page", () => {
  it.each<[string, ContactOptions]>([
    ["the usual order", {}],
    ["the oldest first", { order: "asc" }],
    ["the lowest score first", { sort: "enrichmentScore" }],
    ["the highest score first", { sort: "enrichmentScore", order: "desc" }],
    ["fit", { sort: "fitScore" }],
    ["the name", { sort: "name" }],
    ["the name backwards", { sort: "name", order: "desc" }],
    ["the usual order for agents", { sharedOnly: true }],
    ["the score for agents", { sort: "enrichmentScore", sharedOnly: true }],
    ["the highest score for agents", { sort: "enrichmentScore", order: "desc", sharedOnly: true }],
    ["the usual order with a score for agents", { minEnrichmentScore: 0, sharedOnly: true }],
    ["a search", { search: "sam" }],
    ["a search by score", { search: "sam", sort: "enrichmentScore" }],
  ])("contacts by %s", (_order, opts) => {
    db.insert(contacts).values(IDS.map((id) => ({ id, name: "Sam", createdAt: 1, enrichmentScore: 0 }))).run();
    expect(pagesOf((page) => listContacts({ ...opts, page, pageSize: 7 }))).toEqual(SORTED);
  });

  it.each<[string, OrgOptions]>([
    ["the usual order", {}],
    ["people", { sort: "people" }],
    ["the name", { sort: "name" }],
    ["the usual order with private ones", { includeLocalOnly: true }],
    ["a search", { search: "sam" }],
  ])("companies by %s", (_order, opts) => {
    db.insert(orgs).values(IDS.map((id) => ({ id, name: "Sam", orgType: "company" as const, source: "test", updatedAt: 1 }))).run();
    expect(pagesOf((page) => listOrgs({ ...opts, page, pageSize: 7 }))).toEqual(SORTED);
  });
});

const NAMES = ["Zebra", "apple", "Émile", "Đan", "Banana", "éclair", "dune", "Zoo", "čaj"];
const BY_NAME = ["apple", "Banana", "čaj", "Đan", "dune", "éclair", "Émile", "Zebra", "Zoo"];

it("the order by name doesn't regard case and accents", () => {
  db.insert(orgs).values(NAMES.map((name, index) => ({ id: `${index}`, name, orgType: "company" as const, source: "test" }))).run();
  db.insert(contacts).values(NAMES.map((name, index) => ({ id: `${index}`, name }))).run();
  expect(listOrgs({ sort: "name" }).data.map(({ name }) => name)).toEqual(BY_NAME);
  expect(listContacts({ sort: "name" }).data.map(({ name }) => name)).toEqual(BY_NAME);
  expect(listContacts({ sort: "name", order: "desc" }).data.map(({ name }) => name)).toEqual([...BY_NAME].reverse());
});

it("companies with as many people come by the date of their last change", () => {
  db.insert(orgs).values([["a", 1], ["b", 2], ["c", 3]].map(([id, updatedAt]) => (
    { id: id as string, updatedAt: updatedAt as number, name: "Sam", orgType: "company" as const, source: "test" }))).run();
  db.insert(contacts).values({ id: "person", name: "Sam" }).run();
  db.insert(graphEdges).values({ id: "edge", srcType: "contact", srcId: "person", dstType: "org", dstId: "a", edgeType: "works_at", source: "test" }).run();
  expect(listOrgs({ sort: "people" }).data.map(({ id }) => id)).toEqual(["a", "c", "b"]);
});

it("contacts with the same fit come by their date, then by ID, and those without one at the end", () => {
  db.insert(contacts).values([["d", 80, 2], ["a", 80, 1], ["c", 80, 2], ["b", 90, 1], ["f", null, 9], ["e", null, 1]].map(([id, fitScore, createdAt]) => (
    { id: id as string, name: "Sam", fitScore: fitScore as number | null, createdAt: createdAt as number }))).run();
  const ids = (order?: "asc") => listContacts({ sort: "fitScore", order }).data.map(({ id }) => id);
  expect(ids()).toEqual(["b", "c", "d", "a", "f", "e"]);
  expect(ids("asc")).toEqual(["c", "d", "a", "b", "f", "e"]);
});

describe("the own contact", () => {
  beforeEach(() => {
    db.insert(contacts).values([
      { id: "low", name: "Ann", enrichmentScore: 1, createdAt: 3 },
      { id: "self", name: "Mia", enrichmentScore: 50, createdAt: 1, isSelf: true },
      { id: "high", name: "Zoe", enrichmentScore: 90, createdAt: 2 },
    ]).run();
  });
  const ids = (opts: ContactOptions) => listContacts(opts).data.map(({ id }) => id);

  it("is on top of an order by date only", () => {
    expect(ids({})).toEqual(["self", "low", "high"]);
    expect(ids({ sort: "createdAt", order: "asc" })).toEqual(["self", "high", "low"]);
    expect(ids({ sort: "enrichmentScore" })).toEqual(["low", "self", "high"]);
    expect(ids({ sort: "enrichmentScore", order: "desc" })).toEqual(["high", "self", "low"]);
    expect(ids({ sort: "name" })).toEqual(["low", "self", "high"]);
  });

  it("has its place by score for agents, too", () => {
    expect(ids({ sharedOnly: true })).toEqual(["self", "low", "high"]);
    expect(ids({ sharedOnly: true, sort: "enrichmentScore" })).toEqual(["low", "self", "high"]);
    expect(ids({ sharedOnly: true, sort: "enrichmentScore", order: "desc" })).toEqual(["high", "self", "low"]);
  });

  it("GET /api/contacts takes sort=name, and an unknown value gives the usual order", async () => {
    const get = async (query: string) =>
      (await (await getContacts(new NextRequest(`http://localhost/api/contacts?${query}`))).json()).data.map((one: { id: string }) => one.id);
    expect(await get("sort=name")).toEqual(["low", "self", "high"]);
    expect(await get("sort=name&order=desc")).toEqual(["high", "self", "low"]);
    expect(await get("sort=name&order=sideways")).toEqual(["low", "self", "high"]);
    expect(await get("sort=bogus")).toEqual(["self", "low", "high"]);
    expect(await get("")).toEqual(["self", "low", "high"]);
  });
});
