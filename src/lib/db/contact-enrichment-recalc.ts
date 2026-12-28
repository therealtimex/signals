import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { prepareOnce } from "@/lib/db/prepare-once";
import { contacts, contactChannels, contactIdentities } from "@/lib/db/schema";
import { calculateEnrichmentScore } from "@/lib/db/enrichment";
import { resolveCurrentEmployment } from "@/lib/db/queries/contact-employments";
import { loadContactAvatarUploadAssetId } from "@/lib/db/queries/contact-dto";
import {
  hasVerifiedGravatar,
  resolveContactAvatar,
} from "@/lib/db/queries/resolve-contact-avatar";
import { readContactProfile, resolveContactProfile } from "@/lib/db/queries/resolve-contact-profile";

const id = sql.placeholder("id");
const contactById = prepareOnce(() => db.select().from(contacts).where(eq(contacts.id, id)).prepare());
const identitiesOf = prepareOnce(() =>
  db.select().from(contactIdentities).where(eq(contactIdentities.contactId, id)).prepare(),
);
const channelsOf = prepareOnce(() => db.select().from(contactChannels).where(eq(contactChannels.contactId, id)).prepare());
const saveScore = prepareOnce(() =>
  db
    .update(contacts)
    .set({ enrichmentScore: sql`${sql.placeholder("score")}`, updatedAt: sql`${sql.placeholder("now")}` })
    .where(eq(contacts.id, id))
    .prepare(),
);

/** Recalculate and persist enrichment score for a contact. */
export function recalcContactEnrichment(contactId: string): void {
  const contact = contactById().get({ id: contactId });
  if (!contact) return;

  const identities = identitiesOf().all({ id: contactId });
  const channels = channelsOf().all({ id: contactId });

  const currentEmployment = resolveCurrentEmployment(contactId);
  const fallback = readContactProfile(contact.metadata);
  const profile = resolveContactProfile({ identities, legacy: fallback });
  const resolvedAvatarUrl = resolveContactAvatar({
    fallbackAvatarUrl: fallback.avatarUrl,
    avatarUploadAssetId: loadContactAvatarUploadAssetId(contactId),
    identities,
    primaryEmail:
      channels.find((channel) => channel.channelType === "email" && channel.isPrimary)?.value ??
      channels.find((channel) => channel.channelType === "email")?.value ??
      null,
    gravatarVerified: hasVerifiedGravatar(contact.metadata),
  });
  const score = calculateEnrichmentScore(
    contact,
    identities,
    channels,
    currentEmployment,
    profile,
    resolvedAvatarUrl,
  );
  saveScore().run({ id: contactId, score, now: Math.floor(Date.now() / 1000) });
}
