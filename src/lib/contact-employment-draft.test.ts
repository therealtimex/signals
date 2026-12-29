import { expect, it } from "vitest";
import { draftsWithCompany } from "@/lib/contact-employment-draft";

it("a form sends the rows with a company, by its ID or its name, and no others", () => {
  const [byId, byName] = [{ orgId: "acme", title: "Cook" }, { orgName: "Birch" }];
  expect(draftsWithCompany([{ title: "Chair" }, byId, { id: "job", orgId: " ", orgName: "" }, byName])).toEqual([byId, byName]);
});
