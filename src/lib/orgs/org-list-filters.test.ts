import { describe, expect, it } from "vitest";
import { describeOrgListFilterChips, orgListHasFilters, parseOrgListFilters, withOrgListFilter, withoutOrgListFilters } from "@/lib/orgs/org-list-filters";

describe("filters in an address of the Companies page (#748)", () => {
  it("shows what is missing and the kind of link as chips", () => {
    const filters = parseOrgListFilters({ niche: "n1", missing: "domain", link: "employer" });
    expect(describeOrgListFilterChips(filters, "Tea fair").map(({ key, label }) => [key, label])).toEqual([
      ["niche", "Niche: Tea fair"], ["link", "Only where a member works"], ["missing", "Missing: Domain"],
    ]);
    expect(orgListHasFilters(parseOrgListFilters({ missing: "domain" }))).toBe(true);
  });

  it("doesn't count spaces around a search, nor a search of spaces alone", () => {
    expect(parseOrgListFilters({ search: " green tea " }).search).toBe("green tea");
    expect(orgListHasFilters(parseOrgListFilters({ search: "  " }))).toBe(false);
  });

  it("drops the kind of link with its niche, and keeps it for another one", () => {
    const current = "niche=n1&link=member&missing=domain&page=3";
    expect(withOrgListFilter(current, "niche", [])).toBe("/dashboard/organizations?missing=domain");
    expect(withOrgListFilter(current, "niche", ["n2"])).toBe("/dashboard/organizations?link=member&missing=domain&niche=n2");
    expect(withoutOrgListFilters(`${current}&sort=name`)).toBe("/dashboard/organizations?sort=name");
  });
});
