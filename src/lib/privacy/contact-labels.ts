import { withoutEmailAddresses } from "@/lib/privacy/email-in-text";

/** What a model reads as the name of a contact whose stored name was only an address or a number. */
export const NAME_NOT_KNOWN = "(name not known)";

/** Digits in any script with nothing but plus signs, spaces, dots, dashes and brackets around them. */
const NUMBER_SHAPE = /^[\p{Nd}\p{Pd}\s+＋.．−()（）[\]]+$/u;
const TEL = /^\s*tel:/i;
const STARTS_WITH_PLUS = /^[\s(（[]*[+＋]/u;

/**
 * Whether the value as a whole is a phone number (7 to 15 digits), and whether a "+" or `tel:` in
 * front rules out an account id. Invisible characters don't count.
 */
function phoneNumber(value: string): { marked: boolean } | null {
  const visible = value.replace(/\p{Cf}/gu, "");
  const number = visible.replace(TEL, "");
  const digits = number.match(/\p{Nd}/gu)?.length ?? 0;
  if (digits < 7 || digits > 15 || !NUMBER_SHAPE.test(number)) return null;
  return { marked: number !== visible || STARTS_WITH_PLUS.test(number) };
}

/**
 * A contact's name as a model may read it: without email addresses, and null when it was nothing but
 * an address or a phone number. A number inside a longer name ("Studio 54") stays.
 */
export function contactNameForModel(name: string | null): string | null {
  const label = withoutEmailAddresses(name);
  return label !== null && phoneNumber(label) ? null : label;
}

/**
 * An account's handle or display name as a model may read it. On WhatsApp a number is the contact's
 * phone number; elsewhere one without a "+" or `tel:` in front can be an account id, so it stays.
 */
export function accountLabelForModel(platform: string, value: string | null): string | null {
  const label = withoutEmailAddresses(value);
  if (label === null) return null;
  const phone = phoneNumber(label);
  return phone && (platform === "whatsapp" || phone.marked) ? null : label;
}
