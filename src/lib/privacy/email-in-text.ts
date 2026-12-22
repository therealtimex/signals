/**
 * An email address, with an optional `mailto:`. The domain needs a dot, so "Robin@Acme" is no
 * address. Invisible characters (`Cf`) and other Unicode dots don't hide one. A fediverse handle
 * ("robin@social.example") looks the same as an address and counts as one.
 */
const EMAIL_ADDRESS =
  /(?<![\p{L}\p{N}\p{M}\p{Cf}.!#$%&'*+/=?^_`{|}~-])(?:mailto:)?(?:"[^"@]{1,64}"|[\p{L}\p{N}\p{M}\p{Cf}.!#$%&'*+/=?^_`{|}~-]+)[@＠﹫][\p{L}\p{N}\p{M}\p{Cf}_-]+(?:[.。．｡][\p{L}\p{N}\p{M}\p{Cf}_-]+)+(?:\?[^\s<>]*)?/giu;

/** What a model reads as the name of a contact whose stored name was only an email address. */
export const NAME_NOT_KNOWN = "(name not known)";

/**
 * A name or handle without the email addresses in it: "Robin <robin@example.com>" gives "Robin",
 * and a value that was nothing but an address gives null. Any other value comes back unchanged.
 */
export function withoutEmailAddresses(value: string | null): string | null {
  if (value === null) return null;
  const stripped = value.replace(EMAIL_ADDRESS, " ");
  if (stripped === value) return value;
  const rest = stripped
    .replace(/<\s*>|\(\s*\)|\[\s*\]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s"',;:|/<>@–—-]+|[\s"',;:|/<>@–—-]+$/g, "");
  return /[\p{L}\p{N}]/u.test(rest) ? rest : null;
}
