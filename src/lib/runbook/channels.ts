import { normalizePlatformHandle } from "@/lib/contact-identity-handle";

/** An account as a job's stored evidence lists it. */
export type EvidenceAccount = { platform: string; handle: string | null };

/** The account that counts as primary. `marked` is false when nobody chose it: then the last synced one counts. */
export type PrimaryChannel = { channel: string; marked: boolean };

const handleOf = (account: EvidenceAccount) =>
  normalizePlatformHandle(account.platform, account.handle ?? "").replace(/^@/, "");

/** The accounts a text names by platform or handle. */
function accountsNamed(name: string, accounts: readonly EvidenceAccount[]): EvidenceAccount[] {
  const wanted = name.trim().toLowerCase();
  const platform = wanted === "twitter" ? "x" : wanted;
  const handle = wanted.replace(/^@/, "");
  return accounts.filter(
    (account) => account.platform === platform || (handle !== "" && handleOf(account).toLowerCase() === handle),
  );
}

/** What to call an account: its platform, or its handle when the platform fits several. Null if neither is unique. */
export function channelName(account: EvidenceAccount, accounts: readonly EvidenceAccount[]): string | null {
  return [account.platform, handleOf(account)].find((name) => accountsNamed(name, accounts).length === 1) ?? null;
}

/** The `channelName` of the one account a text names, or null when it names none or several. */
export function resolveChannelName(text: string, accounts: readonly EvidenceAccount[]): string | null {
  const named = accountsNamed(text, accounts);
  return named.length === 1 ? channelName(named[0], accounts) : null;
}
