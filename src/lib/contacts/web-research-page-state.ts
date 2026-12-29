export type ResearchPageState = "content" | "authwall" | "login" | "captcha";

function hostMatches(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

export function classifyResearchPageUrl(value: string): ResearchPageState {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "content";
  }

  const host = url.hostname.toLowerCase();
  const path = url.pathname.toLowerCase();
  const full = `${host}${path}${url.search}`.toLowerCase();

  if (hostMatches(host, "accounts.google.com")) return "login";
  if (full.includes("recaptcha")) return "captcha";
  if (hostMatches(host, "google.com") && path.startsWith("/sorry/")) return "captcha";

  if (hostMatches(host, "linkedin.com")) {
    if (path.startsWith("/authwall")) return "authwall";
    if (path.startsWith("/login") || path.startsWith("/uas/login")) return "login";
    if (path.startsWith("/checkpoint/")) return "authwall";
  }

  if (hostMatches(host, "x.com") || hostMatches(host, "twitter.com")) {
    if (path.startsWith("/i/flow/login") || path === "/login" || path.startsWith("/login/")) {
      return "login";
    }
  }

  if (hostMatches(host, "facebook.com")) {
    if (path === "/login" || path.startsWith("/login/")) return "login";
    if (path.startsWith("/checkpoint/")) return "authwall";
  }

  return "content";
}

export function isBlockedResearchUrl(url: string): boolean {
  return classifyResearchPageUrl(url) !== "content";
}

export const EVIDENCE_ADDRESS_MAX_LENGTH = 2_048;

/** A web address that can be kept as evidence: http(s), without login data, and no login or captcha page (#847). */
export function isEvidenceAddress(value: string): boolean {
  if (value.length > EVIDENCE_ADDRESS_MAX_LENGTH || !/^https?:\/\/\S+$/i.test(value) || !URL.canParse(value)) return false;
  const { username, password } = new URL(value);
  return !username && !password && !isBlockedResearchUrl(value);
}

/** Some sites name the page in the fragment: `#/team` or `#!/team`. Any other fragment is a place on the page. */
export function pageFragment(url: URL): string {
  return /^#!?\//.test(url.hash) ? url.hash : "";
}

/**
 * The same page, whatever stands in these: http or https, a leading `www.`, upper or lower case of
 * the host, a slash at the end of the path, login data, a fragment that is a place on the page, and
 * the country in a LinkedIn host such as `vn.linkedin.com`. Another path or query is another page.
 */
export function samePageKey(page: string): string {
  const url = new URL(page);
  const host = url.host.replace(/^www\./, "").replace(/^[a-z]{2}\.linkedin\.com$/, "linkedin.com");
  return `${host}${url.pathname.replace(/\/+$/, "")}${url.search}${pageFragment(url)}`;
}
