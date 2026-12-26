import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { deleteContact } from "@/lib/db/queries/contacts";
import { graphEdges } from "@/lib/db/schema";

/** Delete a contact and leave its links, as every deletion did before #8. */
export function deleteContactLeavingLinks(id: string): void {
  const links = db.select().from(graphEdges).where(eq(graphEdges.srcId, id)).all();
  if (links.length === 0) throw new Error(`${id} has no link to leave`);
  deleteContact(id);
  db.insert(graphEdges).values(links).run();
}
