import { and, eq, inArray } from "drizzle-orm";
import { accountPictureUrls } from "@/lib/avatars/account-pictures";
import { readAvatarEnrich, readMetadataObject } from "@/lib/avatars/avatar-search-notes";
import { db } from "@/lib/db/client";
import { pictureUrlsInData, type FormerAccount } from "@/lib/db/identity-profile-values";
import { createMediaAttachment } from "@/lib/db/queries/media-attachments";
import { contactIdentities, contacts, mediaAssets, mediaAttachments } from "@/lib/db/schema";
import type { ContactIdentity } from "@/lib/db/types";

const key = (url: string) => url.trim().toLowerCase();

function readMetadata(contactId: string): string | null {
  return db.select({ metadata: contacts.metadata }).from(contacts).where(eq(contacts.id, contactId)).get()?.metadata ?? null;
}

/** When no source had a picture for the contact. Until 30 days later the sweep leaves it out. */
export function setNoPictureTime(contactId: string, exhaustedAt: number | undefined): void {
  const metadata = readMetadata(contactId);
  const root = readMetadataObject(metadata);
  // Text that isn't a JSON object can't take the time, and isn't written over.
  if (Object.keys(root).length === 0 && !["", "null", "{}"].includes(metadata?.trim() ?? "")) return;
  const notes = readAvatarEnrich(metadata);
  // An open request asks anyway.
  if (exhaustedAt !== undefined && notes.autoRequested) return;
  root.avatarEnrich = { ...notes, exhaustedAt };
  db.update(contacts).set({ metadata: JSON.stringify(root) }).where(eq(contacts.id, contactId)).run();
}

/** The addresses under which Signals can have stored a picture of this account. */
export function pictureUrlsOf(identity: ContactIdentity): string[] {
  return [
    ...(identity.avatarUrl?.trim() ? [identity.avatarUrl] : []),
    ...accountPictureUrls(identity),
    ...pictureUrlsInData(identity.platformData),
  ];
}

/** The address that an earlier version kept with the contact itself, which had no account then. */
export function suppliedPictureUrl(contactId: string): string | undefined {
  const url = readMetadataObject(readMetadata(contactId)).legacyAvatarUrl;
  return typeof url === "string" ? url.trim() : undefined;
}

const isContactPicture = (contactId: string) => and(
  eq(mediaAttachments.parentType, "contact"),
  eq(mediaAttachments.parentId, contactId),
  eq(mediaAttachments.role, "avatar"),
);

/**
 * Takes the stored picture of the old account off the contact (#814), and the time at which no
 * source had one: that was said of the old account. Both are returned for its note.
 *
 * Only the link to the picture goes. The file stays in the media list: a rollback couldn't bring it
 * back, and a text can name it without a link. An upload stays, and so does a picture that another
 * account of the contact or the changed account still names.
 */
export function leaveAccount(old: ContactIdentity, changed: ContactIdentity): FormerAccount | undefined {
  const { contactId, platform, platformUserId, platformHandle } = old;
  const others = db.select().from(contactIdentities).where(eq(contactIdentities.contactId, contactId)).all()
    .filter(({ id }) => id !== old.id);
  const kept = new Set([...others.flatMap(pictureUrlsOf), changed.avatarUrl ?? ""].map(key));
  const gone = new Set(pictureUrlsOf(old).flatMap((url) => (kept.has(key(url)) ? [] : [key(url)])));
  const links = db
    .select({ id: mediaAttachments.id, mediaAssetId: mediaAttachments.mediaAssetId, url: mediaAssets.sourceUrl })
    .from(mediaAttachments)
    .innerJoin(mediaAssets, eq(mediaAssets.id, mediaAttachments.mediaAssetId))
    .where(and(isContactPicture(contactId), eq(mediaAssets.origin, "platform_cache")))
    .all()
    .flatMap(({ url, ...link }) => (url && gone.has(key(url)) ? [{ ...link, url }] : []));
  if (links.length > 0) {
    db.delete(mediaAttachments).where(inArray(mediaAttachments.id, links.map(({ id }) => id))).run();
  }
  const { exhaustedAt } = readAvatarEnrich(readMetadata(contactId));
  if (exhaustedAt !== undefined) setNoPictureTime(contactId, undefined);

  const [link] = links;
  if (!link && exhaustedAt === undefined) return undefined;
  return {
    platform, platformUserId, platformHandle,
    ...(link ? { picture: { mediaAssetId: link.mediaAssetId, url: link.url } } : {}),
    ...(exhaustedAt === undefined ? {} : { exhaustedAt }),
  };
}

/** Whether the contact has no picture now, and the noted file is still there as it was. */
export function canBringBack(contactId: string, { mediaAssetId, url }: NonNullable<FormerAccount["picture"]>): boolean {
  const link = db.select({ id: mediaAttachments.id }).from(mediaAttachments).where(isContactPicture(contactId)).get();
  return !link && !!db
    .select({ id: mediaAssets.id })
    .from(mediaAssets)
    .where(and(eq(mediaAssets.id, mediaAssetId), eq(mediaAssets.origin, "platform_cache"), eq(mediaAssets.sourceUrl, url)))
    .get();
}

export function linkPicture(contactId: string, mediaAssetId: string): void {
  createMediaAttachment({ mediaAssetId, parentType: "contact", parentId: contactId, role: "avatar" });
}
