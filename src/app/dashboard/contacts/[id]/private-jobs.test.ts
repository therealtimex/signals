import type { ReactElement } from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { ContactProfileSection } from "@/components/contact-profile-section";
import { db } from "@/lib/db/client";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { createContact, getContactById } from "@/lib/db/queries/contacts";
import { createOrg } from "@/lib/db/queries/orgs";
import { orgs } from "@/lib/db/schema";
import ContactDetailPage from "./page";

it("the contact page marks a private job, and a job at a private company", async () => {
  const contactId = createContact({ name: "Ida" }).id;
  const add = (company: string, title: string, scope: "shared" | "local_only") => {
    const orgId = createOrg({ name: company, source: "test" }).id;
    return { orgId, id: createContactEmployment({ contactId, orgId, title, scope, source: "test" }).id };
  };
  add("Acme", "Cook", "shared");
  const own = add("Acme", "Baker", "local_only");
  const hidden = add("Birch", "Chef", "shared");
  db.update(orgs).set({ scope: "local_only" }).where(eq(orgs.id, hidden.orgId)).run();

  const page = (await ContactDetailPage({ params: Promise.resolve({ id: contactId }) })) as ReactElement<{ privateJobIds: string[] }>;
  expect([...page.props.privateJobIds].sort()).toEqual([own.id, hidden.id].sort());

  const html = renderToStaticMarkup(createElement(ContactProfileSection, { contact: getContactById(contactId)!, privateJobIds: page.props.privateJobIds, onEdit: () => {} }));
  const list = html.slice(html.indexOf("Experience"));
  const marks = list.split("<li").slice(1).map((row) => [/Cook|Baker|Chef/.exec(row)![0], row.includes(">Private<")]);
  expect(marks.sort()).toEqual([["Baker", true], ["Chef", true], ["Cook", false]]);
});
