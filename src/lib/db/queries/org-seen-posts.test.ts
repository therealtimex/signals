import { beforeEach, describe, expect, it } from "vitest";
import { createContact } from "@/lib/db/queries/contacts";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { listOrgTimeline } from "@/lib/db/queries/org-activities";
import { listOrgPeople } from "@/lib/db/queries/org-people";
import { getOrgRelationshipSummary } from "@/lib/db/queries/org-relationships";
import { createOrg } from "@/lib/db/queries/orgs";
import { logSeenPost } from "@/lib/db/queries/seen-posts";
import { resetCoreTables } from "@/test/db";

// #610 review: a seen post is stored in interactions but isn't an exchange with the contact, so
// it must not show on the org timeline, as the org people's "Last activity", or as the org's
// lastInteractionAt, even when shared.
describe("a seen post on an org member", () => {
  let orgId = "";

  beforeEach(() => {
    resetCoreTables();
    orgId = createOrg({ name: "Globex", source: "test" }).id;
    const contactId = createContact({ name: "Pat Member" }).id;
    createContactEmployment({ contactId, orgId, title: "Engineer", isCurrent: true, scope: "shared", source: "test" });
    logSeenPost({ contactId, url: "https://x.com/pat/status/1", excerpt: "A post Pat wrote.", seenAt: 1_790_000_000, scope: "shared" });
  });

  it.each([{ includeLocalOnly: false }, { includeLocalOnly: true }])("is not org activity (%o)", (options) => {
    const timeline = listOrgTimeline(orgId, { pageSize: 50, ...options }).data.filter((row) => row.kind === "interaction");
    expect(timeline).toEqual([]);
    expect(listOrgPeople(orgId, options).data.map((row) => row.lastInteractionAt)).toEqual([null]);
    expect(getOrgRelationshipSummary(orgId, options).lastInteractionAt).toBeNull();
  });
});
