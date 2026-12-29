import { eq } from "drizzle-orm";
import { db, sqlite } from "@/lib/db/client";
import { isContactArchived } from "@/lib/db/contact-archive";
import { contacts } from "@/lib/db/schema";

/**
 * Write links of a contact, unless it is archived or merged into another one: archiving takes its
 * links away, except a private connection with the owner, and this writes none until it is restored.
 * The check and the write are one transaction, so no other process can archive the contact in between.
 */
export function writeUnlessArchived<T>(contactId: string, write: () => T): T | undefined {
  const run = () => {
    const contact = db.select({ metadata: contacts.metadata }).from(contacts).where(eq(contacts.id, contactId)).get();
    return isContactArchived(contact?.metadata) ? undefined : write();
  };
  return sqlite.inTransaction ? run() : db.transaction(run, { behavior: "immediate" });
}
