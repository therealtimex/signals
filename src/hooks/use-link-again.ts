"use client";

import { useState } from "react";
import { toLinkAgain, type LinkAgain } from "@/lib/contact-employment-draft";
import { isContactArchived } from "@/lib/db/contact-archive";
import type { ContactWithIdentities, Org } from "@/lib/db/types";
import { isGatewayError } from "@/lib/is-signals-there";
import type { RejectedOnPage } from "@/lib/orgs/rejected-links";
import { SIGNALS_UNREACHABLE } from "@/lib/save-error-message";

/** Of the open form: the company to link again, and the contact as it was stored when the form opened. */
type Linking = { company: LinkAgain; contact: ContactWithIdentities };

/** Why no form opened. After a merge, with the contact that was kept. */
export type NotLinkedAgain = { text: string; keptContactId?: string };

type StoredContact = ContactWithIdentities & { rejectedCompanies?: RejectedOnPage[] };
type Answer<T> = { record?: T; isGone?: boolean; isUnreachable?: boolean };

/** A record as it is stored now, or what came in its place. */
async function readStored<T>(path: string): Promise<Answer<T>> {
  const res = await fetch(path).catch(() => null);
  if (!res || isGatewayError(res.status)) return { isUnreachable: true };
  return res.ok ? { record: (await res.json().catch(() => undefined)) as T | undefined } : { isGone: res.status === 404 };
}

function readMergedInto(metadata: string | null, key: "mergedIntoContactId" | "mergedIntoOrgId"): string | undefined {
  try {
    return (JSON.parse(metadata ?? "{}") as Record<string, string | undefined>)[key];
  } catch {
    return undefined;
  }
}

const findRejected = (contact: StoredContact | undefined, orgId: string) => contact?.rejectedCompanies?.find((one) => one.orgId === orgId);

/** The page can be older than what is stored. This alone decides what no form opens for. */
function findObstacle({ orgId, orgName }: RejectedOnPage, contact: Answer<StoredContact>, company: Answer<Org>): NotLinkedAgain | null {
  if (contact.isUnreachable || company.isUnreachable) return { text: SIGNALS_UNREACHABLE };
  if (!contact.record) return { text: "The contact could not be read. Reload the page and try again." };
  if (isContactArchived(contact.record.metadata)) {
    const keptContactId = readMergedInto(contact.record.metadata, "mergedIntoContactId");
    return keptContactId
      ? { text: "This contact was merged into another one.", keptContactId }
      : { text: "This contact is archived. Reload the page." };
  }
  if (company.isGone) return { text: `${orgName} is no longer in Signals. Reload the page.` };
  if (!company.record) return { text: `${orgName} could not be read. Reload the page and try again.` };
  if (readMergedInto(company.record.metadata, "mergedIntoOrgId")) return { text: `${orgName} was merged into another company. Reload the page.` };
  if (contact.record.employments.some((job) => job.orgId === orgId)) return { text: `${orgName} is linked to this contact again. Reload the page.` };
  if (!findRejected(contact.record, orgId)) return { text: `${orgName} is no longer rejected for this contact. Reload the page.` };
  return null;
}

/** For "Link again" on the contact's page: what the form opens with, and why none opened. */
export function useLinkAgain(contactId: string) {
  const [linking, setLinking] = useState<Linking | null>(null);
  const [error, setError] = useState<NotLinkedAgain | null>(null);
  const [isReading, setIsReading] = useState(false);

  function clear() {
    setLinking(null);
    setError(null);
  }

  /** Reads the contact and the company as they are stored now. Null when no form can open, or when nobody waits for it any more. */
  async function read(rejected: RejectedOnPage, isAwaited: () => boolean): Promise<Linking | null> {
    setError(null);
    setIsReading(true);
    const [contact, company] = await Promise.all([
      readStored<StoredContact>(`/api/contacts/${contactId}?rejectedCompanies=true`),
      readStored<Org>(`/api/orgs/${rejected.orgId}`),
    ]);
    setIsReading(false);
    if (!isAwaited()) return null;
    const obstacle = findObstacle(rejected, contact, company);
    setError(obstacle);
    // Its jobs can be more than those that the page shows.
    const stored = findRejected(contact.record, rejected.orgId);
    return !obstacle && contact.record && stored ? { company: toLinkAgain(stored), contact: contact.record } : null;
  }

  return { linking, error, isReading, clear, read, show: setLinking };
}
