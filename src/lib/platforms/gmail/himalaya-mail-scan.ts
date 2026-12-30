import { resolveSurvivingContactId } from "@/lib/contacts/dedupe/merge";
import { sqlite } from "@/lib/db/client";
import { getContactById, isContactArchived, updateContact } from "@/lib/db/queries/contacts";
import { wasAtCompany } from "@/lib/db/import-notes";
import { ensureContactEmployment } from "@/lib/db/queries/contact-employment-writes";
import { listContactEmployments, resolveCurrentEmployment } from "@/lib/db/queries/contact-employments";
import { isRejectedGuess } from "@/lib/orgs/rejected-links";
import { logInteraction } from "@/lib/db/queries/interactions";
import {
  listHimalayaMailAccounts,
  type MailAccountView,
} from "@/lib/db/queries/mail-accounts";
import { ensureOrgByDomain, getOrgByDomain } from "@/lib/db/queries/orgs";
import type { CreationProvenance } from "@/lib/db/creation-provenance-input";
import { updatePlatformAccount } from "@/lib/db/queries/platform-accounts";
import { getSyncCursor, updateSyncCursor } from "@/lib/db/queries/sync";
import { listHimalayaEnvelopes } from "@/lib/mail/himalaya";
import type { SyncResult } from "@/lib/platforms/adapter";
import {
  extractEnvelopeAddresses,
  parseEnvelopeTimestamp,
  type ParsedMailAddress,
} from "@/lib/platforms/gmail/address-extract";
import { createMergedNames, type MergedNames } from "@/lib/platforms/gmail/find-known-contact";
import { addPeopleAt, createMailMatcher } from "@/lib/platforms/gmail/mail-people";
import {
  extractEmailDomain,
  isFreemailDomain,
} from "@/lib/platforms/gmail/email-domain";

export const DEFAULT_MAX_ENVELOPES_PER_RUN = 500;
export const DEFAULT_PAGE_SIZE = 50;

export type ScanFolderKind = "received" | "sent";

export type ScanFolderConfig = {
  kind: ScanFolderKind;
  /** Try each folder name until one lists successfully (Gmail IMAP naming varies). */
  candidates: string[];
};

export const SCAN_FOLDER_CONFIGS: ScanFolderConfig[] = [
  { kind: "received", candidates: ["INBOX"] },
  { kind: "sent", candidates: ["Sent", "[Gmail]/Sent Mail", "INBOX.Sent"] },
];

export type ScanCursorPayload = {
  folderIndex: number;
  page: number;
};

/** One message, with the addresses in it that aren't the user's own. */
type ScannedMessage = {
  direction: "sent" | "received";
  occurredAt: number | null;
  addresses: ParsedMailAddress[];
};

/** The mail of one contact at one address. */
type ContactActivity = {
  contactId: string;
  email: string;
  sentCount: number;
  receivedCount: number;
  lastEmailAt: number | null;
};

function parseCursorPayload(cursor: string | null | undefined): ScanCursorPayload {
  if (!cursor) return { folderIndex: 0, page: 1 };
  try {
    const parsed = JSON.parse(cursor) as ScanCursorPayload;
    return {
      folderIndex: Number.isFinite(parsed.folderIndex) ? parsed.folderIndex : 0,
      page: Number.isFinite(parsed.page) && parsed.page > 0 ? parsed.page : 1,
    };
  } catch {
    return { folderIndex: 0, page: 1 };
  }
}

/** Advance scan cursor after a page fetch. Exported for unit tests. */
export function computeNextScanCursor(
  current: ScanCursorPayload,
  opts: {
    folderCount: number;
    scanned: number;
    maxEnvelopes: number;
    hasMore: boolean;
    folderExhausted: boolean;
  }
): ScanCursorPayload {
  if (opts.folderExhausted || !opts.hasMore) {
    const nextIndex = current.folderIndex + 1;
    return nextIndex >= opts.folderCount
      ? { folderIndex: opts.folderCount, page: 1 }
      : { folderIndex: nextIndex, page: 1 };
  }

  if (opts.hasMore && opts.scanned < opts.maxEnvelopes) {
    return { folderIndex: current.folderIndex, page: current.page + 1 };
  }

  // Cap hit mid-folder — resume this page on the next run (idempotent upserts).
  return { folderIndex: current.folderIndex, page: current.page };
}

/** Persisted cursor wraps to the start after a full folder cycle completes. */
export function normalizePersistedScanCursor(
  position: ScanCursorPayload,
  folderCount: number
): ScanCursorPayload {
  if (position.folderIndex >= folderCount) {
    return { folderIndex: 0, page: 1 };
  }
  return position;
}

async function listEnvelopesForFolder(
  alias: string,
  folderConfig: ScanFolderConfig,
  page: number,
  pageSize: number
): Promise<{ envelopes: Awaited<ReturnType<typeof listHimalayaEnvelopes>>["envelopes"]; hasMore: boolean; folder: string } | null> {
  let lastError: Error | null = null;

  for (const folder of folderConfig.candidates) {
    try {
      const result = await listHimalayaEnvelopes(alias, folder, { page, pageSize });
      return { envelopes: result.envelopes, hasMore: result.hasMore, folder };
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }

  if (lastError) throw lastError;
  return null;
}

function buildOwnAddressSet(account: MailAccountView, allAccounts: MailAccountView[]): Set<string> {
  const own = new Set<string>();
  for (const row of allAccounts) {
    if (row.email) own.add(row.email.toLowerCase());
    if (row.alias) own.add(row.alias.toLowerCase());
  }
  if (account.email) own.add(account.email.toLowerCase());
  return own;
}

function resolveMailAccount(mailAccountId?: string): MailAccountView {
  const accounts = listHimalayaMailAccounts();

  if (mailAccountId) {
    const account = accounts.find((row) => row.id === mailAccountId);
    if (!account) {
      throw new Error("Mail account not found");
    }
    return account;
  }

  const defaultAccount = accounts.find((row) => row.isDefault) ?? accounts[0];
  if (!defaultAccount) {
    throw new Error("No Himalaya mail accounts registered — add one in Settings");
  }
  return defaultAccount;
}

/** Changes with every write to the database, by this connection or another one. */
const writesSoFar = () =>
  `${sqlite.prepare("SELECT total_changes()").pluck().get()} ${sqlite.pragma("data_version", { simple: true })}`;

/**
 * Let the app answer requests between two addresses or messages. No transaction is open there, so another request can write;
 * then the names of merged contacts are read again. Returns whether that happened.
 */
async function letOthersWork(merged: MergedNames): Promise<boolean> {
  const before = writesSoFar();
  await new Promise<void>((resolve) => setImmediate(resolve));
  if (writesSoFar() === before) return false;
  merged.forget();
  return true;
}

/** Add everybody the messages name who isn't in Signals yet, address by address. */
async function addCorrespondents(
  messages: ScannedMessage[],
  result: SyncResult,
  countEachMessage: boolean,
  merged: MergedNames,
  workflowRunId?: string,
): Promise<void> {
  const namesByEmail = new Map<string, Set<string>>();
  let seen = 0;
  for (const { addresses } of messages) {
    for (const { email, displayName } of addresses) {
      const names = namesByEmail.get(email) ?? new Set();
      if (displayName) names.add(displayName);
      namesByEmail.set(email, names);
    }
    seen += new Set(addresses.map(({ email }) => email)).size;
  }

  let changed = 0;
  for (const [email, names] of namesByEmail) {
    try {
      const { added, named, withKnownAddress } = addPeopleAt(email, [...names], {
        tag: "sync:himalaya_correspondents",
        workflowRunId: workflowRunId ?? null,
      }, merged);
      result.added += added;
      result.updated += named;
      if (withKnownAddress > 0) result.addedWithKnownAddress = (result.addedWithKnownAddress ?? 0) + withKnownAddress;
      changed += added + named;
    } catch (err) {
      result.errors.push(`Failed to add ${email}: ${err instanceof Error ? err.message : String(err)}`);
    }
    await letOthersWork(merged);
  }
  result.skipped += Math.max(0, (countEachMessage ? seen : namesByEmail.size) - changed);
}

function applyOrgProjection(
  contactId: string,
  email: string,
  provenance?: CreationProvenance,
): void {
  const domain = extractEmailDomain(email);
  if (!domain || isFreemailDomain(domain)) return;

  // The address only suggests a company, so it is for a contact without a current job. Asked first: no company is made without people.
  if (resolveCurrentEmployment(contactId, { visibility: "shared" })) return;

  // Without a domain, as an import or an agent stores it, the company is known by the name that it would get here.
  if (isRejectedGuess(contactId, { orgId: getOrgByDomain(domain)?.id, name: domain.replace(/^www\./, "").split(".")[0] })) return;
  const org = ensureOrgByDomain(domain, "email_domain", provenance);
  // Somebody corrected this company: the job has another one now.
  if (listContactEmployments(contactId).some((job) => wasAtCompany(job, org.id))) return;
  ensureContactEmployment({
    contactId,
    orgId: org.id,
    title: null,
    isCurrent: true,
    source: "email_domain",
  });
}

/** The mail of each contact at one address. A message that isn't clearly one contact's is noted in `unclear`. */
function activitiesAt(
  email: string,
  mail: { message: ScannedMessage; names: Set<string | null> }[],
  contactFor: Map<string | null, string | undefined>,
  thirtyDaysAgo: number,
  unclear: Set<ScannedMessage>,
): ContactActivity[] {
  const activities = new Map<string, ContactActivity>();
  for (const { message, names } of mail) {
    const found = new Set([...names].map((name) => contactFor.get(name)));
    const [contactId] = found;
    if (found.size !== 1 || !contactId) {
      unclear.add(message);
      continue;
    }
    const { direction, occurredAt } = message;
    const current = activities.get(contactId) ?? { contactId, email, sentCount: 0, receivedCount: 0, lastEmailAt: null };
    if (occurredAt !== null && occurredAt >= thirtyDaysAgo) {
      if (direction === "sent") current.sentCount++;
      else current.receivedCount++;
    }
    if (occurredAt && (!current.lastEmailAt || occurredAt > current.lastEmailAt)) current.lastEmailAt = occurredAt;
    activities.set(contactId, current);
  }
  return [...activities.values()];
}

/**
 * Count every message for the contact it is from or to. Two people can share an address, so the name in
 * the message has to say who it is. When it doesn't, or names two of them, the message is counted for
 * nobody at that address, and the result says so.
 *
 * It goes address by address and lets the app work between two names. Nothing can come between counting the mail of an
 * address and writing the counts, so a contact that is merged meanwhile leaves all of its mail to the one that is left.
 */
async function countMessages(
  messages: ScannedMessage[],
  thirtyDaysAgo: number,
  result: SyncResult,
  merged: MergedNames,
  orgProvenance?: CreationProvenance,
): Promise<void> {
  const mailAt = new Map<string, Map<ScannedMessage, Set<string | null>>>();
  for (const message of messages) {
    for (const { email, displayName } of message.addresses) {
      const mail = mailAt.get(email) ?? new Map<ScannedMessage, Set<string | null>>();
      mailAt.set(email, mail.set(message, (mail.get(message) ?? new Set()).add(displayName)));
    }
  }

  const unclear = new Set<ScannedMessage>();
  for (const [email, namesOf] of mailAt) {
    const mail = [...namesOf].map(([message, names]) => ({ message, names }));
    const contactFor = new Map<string | null, string | undefined>();
    let find = createMailMatcher(merged);
    for (const name of new Set(mail.flatMap(({ names }) => [...names]))) {
      contactFor.set(name, find(email, name));
      if (await letOthersWork(merged)) find = createMailMatcher(merged);
    }
    for (const [name, id] of contactFor) contactFor.set(name, id && resolveSurvivingContactId(id));

    for (const activity of activitiesAt(email, mail, contactFor, thirtyDaysAgo, unclear)) {
      const contact = getContactById(activity.contactId);
      // Deleted or archived while the scan let others work.
      if (!contact || isContactArchived(contact.metadata)) continue;
      try {
        applyOrgProjection(activity.contactId, email, orgProvenance);
        applyMailActivity(activity, result);
      } catch (err) {
        result.errors.push(`Failed to enrich ${email}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    await letOthersWork(merged);
  }
  if (unclear.size > 0) result.uncountedMessages = unclear.size;
}

function applyMailActivity(activity: ContactActivity, result: SyncResult): void {
  const contact = getContactById(activity.contactId);
  if (!contact) return;

  const existingMetadata = contact.metadata ? JSON.parse(contact.metadata) : {};
  const updatedMetadata = {
    ...existingMetadata,
    messageFrequency: {
      sent30d: activity.sentCount,
      received30d: activity.receivedCount,
      lastMessageAt: activity.lastEmailAt,
    },
  };

  updateContact(contact.id, { metadata: JSON.stringify(updatedMetadata) });

  if (
    activity.lastEmailAt &&
    (!contact.lastInteractionAt || activity.lastEmailAt > contact.lastInteractionAt)
  ) {
    logInteraction({
      contactId: contact.id,
      interactionType: "email",
      occurredAt: activity.lastEmailAt,
      source: "sync:himalaya_mail_activity",
      metadata: {
        sent30d: activity.sentCount,
        received30d: activity.receivedCount,
      },
    });
  }

  result.updated++;
}

export type HimalayaMailScanMode = "correspondents" | "mail_activity" | "full";

export async function syncHimalayaMailScan(
  mailAccountId: string | undefined,
  opts?: {
    mode?: HimalayaMailScanMode;
    maxEnvelopes?: number;
    pageSize?: number;
    workflowRunId?: string;
  }
): Promise<SyncResult> {
  const result: SyncResult = { added: 0, updated: 0, skipped: 0, errors: [] };
  const account = resolveMailAccount(mailAccountId);
  const allAccounts = listHimalayaMailAccounts();
  const ownAddresses = buildOwnAddressSet(account, allAccounts);
  const mode = opts?.mode ?? "full";
  const maxEnvelopes = opts?.maxEnvelopes ?? DEFAULT_MAX_ENVELOPES_PER_RUN;
  const pageSize = opts?.pageSize ?? DEFAULT_PAGE_SIZE;
  const workflowRunId = opts?.workflowRunId;
  const orgProvenance = workflowRunId
    ? { tag: "sync:himalaya_correspondents" as const, workflowRunId }
    : undefined;
  const dataType = mode === "mail_activity" ? "himalaya_mail_activity" : "himalaya_correspondents";

  const cursor = getSyncCursor(account.id, dataType);
  updateSyncCursor(cursor.id, {
    syncStatus: "syncing",
    lastSyncStartedAt: Math.floor(Date.now() / 1000),
  });

  const now = Math.floor(Date.now() / 1000);
  const thirtyDaysAgo = now - 30 * 24 * 60 * 60;
  let scanned = 0;

  const messages: ScannedMessage[] = [];

  let { folderIndex, page } = parseCursorPayload(cursor.cursor);
  let cursorPosition: ScanCursorPayload = { folderIndex, page };

  try {
    while (scanned < maxEnvelopes && folderIndex < SCAN_FOLDER_CONFIGS.length) {
      const folderConfig = SCAN_FOLDER_CONFIGS[folderIndex]!;

      let listResult: Awaited<ReturnType<typeof listEnvelopesForFolder>> = null;
      try {
        listResult = await listEnvelopesForFolder(account.alias, folderConfig, page, pageSize);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        result.errors.push(
          `Skipped ${folderConfig.kind} folder (${folderConfig.candidates.join(", ")}): ${message}`
        );
        cursorPosition = computeNextScanCursor(cursorPosition, {
          folderCount: SCAN_FOLDER_CONFIGS.length,
          scanned,
          maxEnvelopes,
          hasMore: false,
          folderExhausted: true,
        });
        folderIndex = cursorPosition.folderIndex;
        page = cursorPosition.page;
        continue;
      }

      if (!listResult || listResult.envelopes.length === 0) {
        cursorPosition = computeNextScanCursor(cursorPosition, {
          folderCount: SCAN_FOLDER_CONFIGS.length,
          scanned,
          maxEnvelopes,
          hasMore: false,
          folderExhausted: true,
        });
        folderIndex = cursorPosition.folderIndex;
        page = cursorPosition.page;
        continue;
      }

      const { envelopes, hasMore } = listResult;
      const direction = folderConfig.kind === "sent" ? "sent" : "received";

      for (const envelope of envelopes) {
        if (scanned >= maxEnvelopes) break;
        scanned++;

        messages.push({
          direction,
          occurredAt: parseEnvelopeTimestamp(envelope),
          addresses: extractEnvelopeAddresses(envelope).filter((addr) => !ownAddresses.has(addr.email)),
        });
      }

      cursorPosition = computeNextScanCursor(cursorPosition, {
        folderCount: SCAN_FOLDER_CONFIGS.length,
        scanned,
        maxEnvelopes,
        hasMore,
        folderExhausted: false,
      });
      folderIndex = cursorPosition.folderIndex;
      page = cursorPosition.page;
    }

    // Only when all messages are read is it known who shares an address. The cursor moves on after that.
    const merged = createMergedNames();
    await addCorrespondents(messages, result, mode !== "mail_activity", merged, workflowRunId);

    if (mode === "mail_activity" || mode === "full") {
      await countMessages(messages, thirtyDaysAgo, result, merged, orgProvenance);
    }

    const nextCursor = normalizePersistedScanCursor(cursorPosition, SCAN_FOLDER_CONFIGS.length);

    updateSyncCursor(cursor.id, {
      syncStatus: "completed",
      cursor: JSON.stringify(nextCursor),
      totalItemsSynced: (cursor.totalItemsSynced ?? 0) + scanned,
      lastSyncCompletedAt: now,
    });

    updatePlatformAccount(account.id, { lastSyncedAt: now });
  } catch (err) {
    result.errors.push(err instanceof Error ? err.message : String(err));
    updateSyncCursor(cursor.id, {
      syncStatus: "failed",
      lastSyncCompletedAt: now,
      lastError: err instanceof Error ? err.message : String(err),
    });
  }

  return result;
}

/** Scan only correspondent contacts from Himalaya headers. */
export async function syncHimalayaCorrespondents(
  mailAccountId?: string,
  opts?: { maxEnvelopes?: number; workflowRunId?: string },
): Promise<SyncResult> {
  return syncHimalayaMailScan(mailAccountId, { mode: "correspondents", ...opts });
}

/** Enrich contact mail activity metadata from Himalaya headers. */
export async function syncHimalayaMailActivity(
  mailAccountId?: string,
  opts?: { maxEnvelopes?: number }
): Promise<SyncResult> {
  return syncHimalayaMailScan(mailAccountId, { mode: "mail_activity", ...opts });
}
