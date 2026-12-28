import { PLACEHOLDER_HANDLES } from "@/lib/identity-handle-validation";

/**
 * The people a Snowball run didn't store because Signals knows only an X account of them (#756). No
 * database: the run page reads it in the browser. `snowball-x-only-record.ts` works it out.
 */
export type XOnlyPerson = {
  name: string;
  /** Without the `@`. Missing when the account of a known contact has no name that X could have given it. */
  xHandle?: string;
  /** Somebody who was a contact before the run began. */
  contactId?: string;
  /** The contact was among the contacts of the run, and not only in the agent's list. */
  matchedByRun?: true;
};

/** Key in a run's `result`. Signals writes it; a value sent by an agent is dropped. */
export const X_ONLY_PEOPLE_RESULT_KEY = "xOnlyPeople";

const X_ADDRESS = /^(?:https?:\/\/)?(?:www\.|mobile\.)?(?:x|twitter)\.com\/([^/?#]+)\/?(?:[?#].*)?$/i;
const NOT_A_PROFILE = ["compose", "explore", "hashtag", "home", "i", "intent", "login", "messages", "notifications", "search", "settings"];

/** The handle in `@ada`, `ada` or the address of a profile; null for anything else. */
export function readXHandle(account: unknown): string | null {
  if (typeof account !== "string") return null;
  const text = account.trim();
  const inAddress = X_ADDRESS.exec(text)?.[1];
  const handle = (inAddress ?? text).replace(/^@/, "");
  if (!/^[A-Za-z0-9_]{1,15}$/.test(handle)) return null;
  if (inAddress && NOT_A_PROFILE.includes(handle.toLowerCase())) return null;
  return PLACEHOLDER_HANDLES.includes(handle.toLowerCase()) ? null : handle;
}

const isId = (value: unknown): value is string => typeof value === "string" && /^[\w-]+$/.test(value);

/** Empty for a run that ended before Signals recorded this, or that named nobody. */
export function readXOnlyPeople(result: Record<string, unknown>): XOnlyPerson[] {
  const stored = result[X_ONLY_PEOPLE_RESULT_KEY];
  if (!Array.isArray(stored)) return [];
  return stored.flatMap((entry: unknown): XOnlyPerson[] => {
    if (!entry || typeof entry !== "object") return [];
    const { name, xHandle, contactId, matchedByRun } = entry as Record<string, unknown>;
    const handle = readXHandle(xHandle);
    if (typeof name !== "string" || !name || !(handle || isId(contactId))) return [];
    return [{
      name,
      ...(handle ? { xHandle: handle } : {}),
      ...(isId(contactId) ? { contactId, ...(matchedByRun === true ? { matchedByRun } : {}) } : {}),
    }];
  });
}

/** Contacts of the run that it neither counts nor passes on. */
export function readSkippedContactIds(result: Record<string, unknown>): string[] {
  return readXOnlyPeople(result).flatMap(({ contactId, matchedByRun }) => (contactId && matchedByRun ? [contactId] : []));
}
