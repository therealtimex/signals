import { expect, it } from "vitest";
import { draftFromContactEmployment, draftsToSend, draftsWithCompany } from "@/lib/contact-employment-draft";
import type { ContactEmploymentDTO } from "@/lib/db/queries/contact-dto";

it("a form sends the rows with a company, by its ID or its name, and no others", () => {
  const [byId, byName] = [{ orgId: "acme", title: "Cook" }, { orgName: "Birch" }];
  expect(draftsWithCompany([{ title: "Chair" }, byId, { id: "job", orgId: " ", orgName: "" }, byName])).toEqual([byId, byName]);
});

it("a form sends the values of a stored job only when one was changed, and a title only when there is one", () => {
  const stored = [null, "Cook"].map((title, at) => ({ id: `job-${at}`, orgId: "acme", orgName: "Acme", title, startedAt: 1, endedAt: null, isCurrent: true }) as ContactEmploymentDTO);
  const known = stored.map(draftFromContactEmployment);
  const [untitled, cook] = known;
  expect(draftsToSend([untitled!, cook!], known)).toEqual([{ id: "job-0", orgId: "acme", isUnchanged: true }, { id: "job-1", orgId: "acme", isUnchanged: true }]);
  expect(draftsToSend([cook!], [])).toEqual([cook]);
  const cleared = draftsToSend([{ ...cook!, title: "" }, { orgId: "acme", title: "" }, { orgId: "acme", title: " " }], known);
  expect(cleared.map(({ title }) => title)).toEqual(["", undefined, undefined]);
  const [former, chair, added] = [{ ...untitled!, isCurrent: false }, { ...cook!, title: "Chair" }, { orgId: "acme", title: "Cook" }];
  const sent = draftsToSend([former, chair, added], known);
  expect(sent).toMatchObject([{ id: "job-0", isCurrent: false }, { id: "job-1", title: "Chair", isCurrent: true }, added]);
  expect(sent[0]!.title).toBeUndefined();
});
