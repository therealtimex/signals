import { usableAvatarUrl } from "@/lib/avatars/avatar-url";
import { isGatewayError } from "@/lib/is-signals-there";
import { refusalSentence } from "@/lib/save-error-message";

export function contactDisplayInitials(input: {
  name?: string;
  firstName?: string;
  lastName?: string;
}): string {
  const first = input.firstName?.trim();
  const last = input.lastName?.trim();
  if (first && last) {
    return `${first[0]}${last[0]}`.toUpperCase();
  }

  const name = (input.name ?? [first, last].filter(Boolean).join(" ")).trim();
  if (!name) return "?";

  const parts = name.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return parts[0].slice(0, 2).toUpperCase();
}

/**
 * The picture address to store on an account. Undefined when there is none, or when it starts with
 * http(s):// in any letter case but has no usable host: callers save the rest. Anything else, such
 * as a local path, is refused.
 */
export function validateIdentityAvatarUrl(avatarUrl: string | undefined): string | undefined {
  if (avatarUrl === undefined) return undefined;

  const trimmed = avatarUrl.trim();
  if (!trimmed) return undefined;

  const usable = usableAvatarUrl(trimmed);
  if (usable) return usable;
  if (/^https?:\/\//i.test(trimmed)) return undefined;

  throw new Error(
    "avatarUrl must be an http(s) URL from a synced platform. For generated or local images, upload via upload-avatar.sh (POST /api/media + role=avatar attachment) instead of setting avatarUrl.",
  );
}

/** Throws a TypeError, as `fetch` does, when no answer came, or none with the picture's ID: the picture can be stored all the same. */
export async function uploadAndAttachContactAvatar(
  contactId: string,
  file: File,
): Promise<void> {
  const formData = new FormData();
  formData.append("file", file);
  formData.append("context", "attachment");

  const uploadRes = await fetch("/api/media", { method: "POST", body: formData });
  if (isGatewayError(uploadRes.status)) throw new TypeError("Signals didn’t answer");
  if (!uploadRes.ok) {
    throw new Error(refusalSentence(await uploadRes.json().catch(() => null), "Upload failed"));
  }
  const asset = (await uploadRes.json().catch(() => null)) as { id?: string } | null;
  if (!asset?.id) throw new TypeError("Signals didn’t answer");

  const attachRes = await fetch("/api/media/attachments", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      mediaAssetId: asset.id,
      parentType: "contact",
      parentId: contactId,
      role: "avatar",
    }),
  });
  if (isGatewayError(attachRes.status)) throw new TypeError("Signals didn’t answer");
  if (!attachRes.ok) {
    throw new Error(refusalSentence(await attachRes.json().catch(() => null), "Failed to attach avatar"));
  }
}
