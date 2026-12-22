/**
 * An email address, with an optional `mailto:`. The domain needs a dot, so "Robin@Acme" is no
 * address. Invisible characters (`Cf`) and other Unicode dots don't hide one. A fediverse handle
 * ("robin@social.example") looks the same as an address and counts as one.
 *
 * The part before the @ may be quoted, and then hold an @ or an escaped character
 * ("robin@crm"@example.com). A quote with a space, comma or semicolon after it mostly closes an
 * earlier one, so what follows it may not hold an @. The limit of 64 keeps long values fast. A
 * quoted part joined to other text (robin."crm"@example.com) isn't found.
 */
const EMAIL_ADDRESS =
  /(?:(?<![\p{L}\p{N}\p{M}.!#$%&*+/=?^_`{|}~-])(?:mailto:)?"(?:(?![\s,;])(?:\\[\s\S]|[^"\\]){0,64}\\?|[^"@]{1,64})"\p{Cf}*|(?<![\p{L}\p{N}\p{M}\p{Cf}.!#$%&'*+/=?^_`{|}~-])(?:mailto:)?[\p{L}\p{N}\p{M}\p{Cf}.!#$%&'*+/=?^_`{|}~-]+)[@＠﹫][\p{L}\p{N}\p{M}\p{Cf}_-]+(?:[.。．｡][\p{L}\p{N}\p{M}\p{Cf}_-]+)+(?:\?[^\s<>]*)?/giu;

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
    .replace(/^[\s"',;:|/<>@–—-]+|(?<![\s"',;:|/<>@–—-])[\s"',;:|/<>@–—-]+$/g, "");
  return /[\p{L}\p{N}]/u.test(rest) ? rest : null;
}
