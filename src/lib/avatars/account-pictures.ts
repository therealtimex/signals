import { buildLinkedInUnavatarCandidates } from "@/lib/platforms/linkedin/unavatar-url";
import type { ContactIdentity } from "@/lib/db/types";

export type Account = Pick<ContactIdentity, "platform" | "platformUserId" | "platformHandle">;

/** The picture addresses that Signals builds from an account's handle. */
export function accountPictureUrls({ platform, platformUserId, platformHandle }: Account): string[] {
  if (platform === "x" && platformHandle?.trim()) {
    const cleanHandle = platformHandle.trim().replace(/^@/, "");
    return /^[a-zA-Z0-9_]{1,15}$/.test(cleanHandle) ? [`https://unavatar.io/x/${cleanHandle}`] : [];
  }
  if (platform === "linkedin") {
    return buildLinkedInUnavatarCandidates(platformHandle?.trim() || platformUserId?.trim() || "");
  }
  return [];
}

const bare = (value: string | null | undefined) => (value ?? "").trim().replace(/^@+/, "").toLowerCase();

/** The handle and the platform's own ID, as far as the account has them. */
function namesOf({ platform, platformUserId, platformHandle }: Account): { handle?: string; ownId?: string } {
  const id = bare(platformUserId);
  let handle = bare(platformHandle);
  if (platform === "linkedin") {
    handle = handle.replace(/^(https?:\/\/)?([a-z]+\.)?linkedin\.com\//, "").replace(/^\/?in\//, "").replace(/\/$/, "");
    // The LinkedIn sync stores the person's name when it gets no handle.
    if (/\s/.test(handle)) handle = "";
  }
  // Where the ID isn't known yet, the handle stands in its place.
  const isHandle = id === handle ||
    (platform === "x" && !/^\d+$/.test(id)) || (platform === "bluesky" && !id.startsWith("did:"));
  return { handle: handle || (isHandle ? id : "") || undefined, ownId: isHandle ? undefined : id || undefined };
}

const isNameInId = (account: Account, handle: string | undefined) =>
  !bare(account.platformHandle) && handle !== undefined && bare(account.platformUserId) === handle;

/**
 * Whether a change makes this another account (#814). It stays the same one when only the letter
 * case or the `@` of the handle differs, when a missing handle is filled in, and when the platform's
 * own ID takes the place of the handle. A new handle with the same ID can be a renamed account or a
 * corrected one. That can't be told apart, so it counts as another account.
 */
export function isAnotherAccount(before: Account, after: Account): boolean {
  if (before.platform !== after.platform) return true;
  const [old, now] = [namesOf(before), namesOf(after)];
  if (old.handle && now.handle && old.handle !== now.handle) return true;
  // A LinkedIn profile name can stand in the ID alone, and nothing in its form says so.
  if (before.platform === "linkedin" && (isNameInId(before, now.handle) || isNameInId(after, old.handle))) return false;
  if (old.ownId && now.ownId) return old.ownId !== now.ownId;
  if (old.handle && now.handle) return false;
  return bare(before.platformUserId) !== bare(after.platformUserId);
}
