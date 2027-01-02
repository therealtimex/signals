import { describe, expect, it } from "vitest";
import { cutPrivateSearches, readPrivateValues } from "@/lib/privacy/reported-searches";

const values = readPrivateValues(["+1 555 010 0222", "robin@example.com", "15550100333@s.whatsapp.net", "https://wa.me/15550100444", null, ""]);
/** An address that the agent reports as opened. */
const check = (address: string) => {
  const { report, hasSearch } = cutPrivateSearches({ visitedUrls: [address] }, values);
  return { report: report.visitedUrls[0]!, hasSearch };
};
const text = (words: string) => cutPrivateSearches({ message: words }, values);
const google = (query: string) => `https://www.google.com/search?q=${encodeURIComponent(query)}`;
const VALUE = /5550?\D*010\D*0(?:222|333|444)|robin(?:@|%40|%2540)example\.com/i;

describe("cutPrivateSearches (#743)", () => {
  it.each([
    google("+1 555 010 0222"), google("15550100222"), google("0555 010 0222"), google("(555) 010-0222 baker"), google("+1555010٠٢٢٢"), google("+1 555\u200b010\u200b0222"),
    google("robin@example.com"), google('"Robin@Example.COM" linkedin'), google("15550100333"), google("+1 555 010 0444"),
    "https://www.google.com/search?q=+1+555+010+0222&hl=en", "https://www.google.com/search?q=+1 555 010 0222", 'https://www.google.com/search?q="Robin Sample" (555) 010-0222 "Acme"', "https://www.google.com/search?q=Robin Sample robin@example.com&hl=en", "https://google.co.uk/search?q=robin@example.com",
    "https://duckduckgo.com/?q=robin%40example.com", "https://www.bing.com/search?q=15550100222", "https://search.brave.com/search?q=15550100222",
    "https://www.baidu.com/s?wd=15550100222", "https://www.qwant.com/?q=15550100222", "https://search.naver.com/search.naver?query=15550100222", "https://m.search.naver.com/?query=15550100222", "https://google.com/?q=15550100222", "https://news.google.com/?q=15550100222",
    "https://acme.example/search#q=15550100222", "https://acme.example/search.php?q=15550100222", "https://acme.example/search.html?q=robin@example.com", "https://x.com/search?q=15550100222", "https://www.linkedin.com/search/results/people/?keywords=robin%40example.com",
    "https://www.youtube.com/results?search_query=15550100222", "https://wa.me/15550100222", "https://api.whatsapp.com/send?phone=15550100222", "https://t.me/+15550100222", "https://t.me/15550100222", "https://telegram.me/+15550100222",
    `https://www.google.com/sorry/index?continue=${encodeURIComponent(google("+1 555 010 0222"))}`,
    `https://consent.google.com/ml?continue=${encodeURIComponent(google("robin@example.com"))}`,
    `https://www.linkedin.com/authwall?sessionRedirect=${encodeURIComponent("https://www.linkedin.com/search/results/all/?keywords=robin%2540example.com")}`,
  ])("notices the search %s and takes the value out", (address) => {
    const { report, hasSearch } = check(address);
    expect(hasSearch).toBe(true);
    expect(URL.canParse(report)).toBe(true);
    expect(decodeURIComponent(decodeURIComponent(report))).not.toMatch(VALUE);
    expect(new URL(report).hostname).toBe(new URL(address).hostname);
  });

  it.each([
    ["https://acme.example/contact?tel=15550100222&lang=en", "https://acme.example/contact?tel=removed&lang=en"],
    ["https://acme.example/team/robin%40example.com/about", "https://acme.example/team/removed/about"],
    ["https://acme.example/robin%2540example.com", "https://acme.example/removed"],
    ["https://acme.example/call/555/010/0222", "https://acme.example/removed"],
    ["https://acme.example/?robin@example.com", "https://acme.example/?removed=removed"],
    ["https://acme.example/team#robin@example.com", "https://acme.example/team"],
    ["https://robin@example.com/", "https://example.com/"],
    ["https://mail.google.com/mail/u/0/?to=robin@example.com", "https://mail.google.com/mail/u/0/?to=removed"],
    ["https://calendar.google.com/calendar/embed?src=robin@example.com", "https://calendar.google.com/calendar/embed?src=removed"],
    ["https://docs.google.com/forms/d/abc/viewform?entry.1=robin%40example.com", "https://docs.google.com/forms/d/abc/viewform?entry.1=removed"],
    ["https://sites.google.com/view/15550100222", "https://sites.google.com/view/removed"],
    ["https://acme.example/search-results?q=15550100222", "https://acme.example/search-results?q=removed"],
    ["https://accounts.google.com/signin?Email=robin@example.com", "https://accounts.google.com/signin?Email=removed"],
    ["https://contacts.google.com/15550100222", "https://contacts.google.com/removed"],
    ["https://acme.example/?robin%40example.com=1&page=2", "https://acme.example/?removed=removed&page=2"],
    ["mailto:robin@example.com", "mailto:removed"],
    ["tel:+15550100222", "tel:removed"],
  ])("takes it out of the page %s, which is no search", (address, cut) => {
    expect(check(address)).toEqual({ report: cut, hasSearch: false });
  });

  it.each([
    google("Robin Sample Acme"), google("+1 555 010 0999"), google("arobin@example.com"), google("robin@example.com.vn"), google("Acme 2024"),
    "https://x.com/robin/status/1801234567890123456", "https://www.linkedin.com/in/robin-sample-12345678/", "https://acme.example/?a=%zz&b=1 2",
    "Robin Sample, robin@example.com, +1 555 010 0222", "no address here", "",
  ])("leaves %s exactly as it is", (reported) => {
    expect(check(reported)).toEqual({ report: reported, hasSearch: false });
    expect(text(reported)).toEqual({ report: { message: reported }, hasSearch: false });
  });

  it("counts a search only where the agent reports what it opened", () => {
    const found = { message: "The page links to https://wa.me/15550100222", serpCandidates: [{ url: "https://acme.example/search/15550100222" }], verifiedProfileUrls: ["https://t.me/+15550100222"] };
    const { report, hasSearch } = cutPrivateSearches(found, values);
    expect(hasSearch).toBe(false);
    expect(JSON.stringify(report)).not.toMatch(VALUE);
    for (const field of ["visitedUrls", "blockedUrls", "emailPagesVisited", "errors"]) {
      expect(cutPrivateSearches({ [field]: ["https://wa.me/15550100222"] }, values), field).toEqual({ report: { [field]: ["https://wa.me/removed"] }, hasSearch: true });
    }
  });

  it.each(["visitedUrls", "blockedUrls", "emailPagesVisited", "verifiedProfileUrls", "url", "evidenceUrl", "searchUrls"])("reads an entry of %s as one address, with its spaces and quotes", (field) => {
    const address = 'https://acme.example/people?name="Robin Sample" +1 555 010 0222';
    expect(cutPrivateSearches({ [field]: address }, values).report).toEqual({ [field]: "https://acme.example/people?name=removed" });
  });

  it("takes the value out of an entry that is a mail or phone link, in any field", () => {
    expect(cutPrivateSearches({ links: ["mailto:robin@example.com", "tel:+15550100222"] }, values)).toEqual({ report: { links: ["mailto:removed", "tel:removed"] }, hasSearch: false });
  });

  it.each([
    ["Google: https://www.google.com/search?q=15550100222", "Google: https://www.google.com/search?q=removed"],
    ["view-source:https://www.google.com/search?q=15550100222", "view-source:https://www.google.com/search?q=removed"],
    ['Search 2: https://www.google.com/search?q="Robin" +1 555 010 0222', "Search 2: https://www.google.com/search?q=removed"],
    ["Searched https://www.google.com/search?q=15550100222", "Searched https://www.google.com/search?q=removed"],
  ])("notices the opened search %s, with the agent's label before it", (entry, cut) => {
    expect(cutPrivateSearches({ visitedUrls: [entry] }, values)).toEqual({ report: { visitedUrls: [cut] }, hasSearch: true });
  });

  it("keeps the words of an entry that is a text, and takes the value out of an address of another kind", () => {
    const visitedUrls = ["Phone on https://acme.example/contact +1 555 010 0222", "ftp://acme.example/15550100222"];
    expect(cutPrivateSearches({ visitedUrls }, values)).toEqual({ report: { visitedUrls: [visitedUrls[0], "ftp://acme.example/removed"] }, hasSearch: false });
  });

  it("takes the whole address behind the error for a blocked page or a lost login", () => {
    const errors = ['source_blocked:https://www.google.com/search?q="Robin" +1 555 010 0222', "auth_state_lost: https://www.linkedin.com/login?session=Robin robin@example.com"];
    expect(cutPrivateSearches({ errors }, values)).toEqual({
      report: { errors: ["source_blocked:https://www.google.com/search?q=removed", "auth_state_lost: https://www.linkedin.com/login?session=removed"] }, hasSearch: true,
    });
  });

  it("goes through the names of entries, too, and loses none that become the same", () => {
    const counts = { [google("15550100222")]: 3, [google("Robin Sample")]: 4, [google("robin@example.com")]: 5, "https://www.google.com/search?q=Robin +1 555 010 0222": 6 };
    const cut = "https://www.google.com/search?q=removed";
    expect(cutPrivateSearches({ counts }, values).report.counts).toEqual({ [cut]: 3, [google("Robin Sample")]: 4, [`${cut} (2)`]: 5, [`${cut} (3)`]: 6 });

    const again = { [google("15550100222")]: 1, [google("robin@example.com")]: 2, [`${cut} (2)`]: 3 };
    const before = { [`${cut} (2)`]: 3, [google("15550100222")]: 1, [google("robin@example.com")]: 2 };
    for (const names of [again, before]) expect(Object.values(cutPrivateSearches({ names }, values).report.names).sort()).toEqual([1, 2, 3]);
  });

  it("goes through a whole report, and keeps the words around an address", () => {
    const { report, hasSearch } = cutPrivateSearches({
      visitedUrls: ["https://acme.example/team", google("robin@example.com")],
      serpCandidates: [{ url: "https://acme.example/15550100222", totalScore: 70, reason: "Seen at https://acme.example/15550100222." }],
      message: `Found robin@example.com on https://acme.example/team after ${google("+1 555 010 0222")} (one search).`,
      partial: false, count: 3, nothing: null, left: undefined,
    }, values);

    expect(hasSearch).toBe(true);
    expect(report).toEqual({
      visitedUrls: ["https://acme.example/team", "https://www.google.com/search?q=removed"],
      serpCandidates: [{ url: "https://acme.example/removed", totalScore: 70, reason: "Seen at https://acme.example/removed." }],
      message: "Found robin@example.com on https://acme.example/team after https://www.google.com/search?q=removed (one search).",
      partial: false, count: 3, nothing: null, left: undefined,
    });
  });

  it("reads a stored value with invisible characters and with the digits of another script", () => {
    for (const stored of ["+1 555\u200b010\u200b0222", "+1555010٠٢٢٢"]) {
      expect(cutPrivateSearches({ visitedUrls: [google("15550100222")] }, readPrivateValues([stored]))).toEqual({ report: { visitedUrls: ["https://www.google.com/search?q=removed"] }, hasSearch: true });
    }
  });

  it("reads two numbers in one detail", () => {
    const both = readPrivateValues(["+1 555 010 0222 / +1 555 010 0333"]);
    for (const number of ["15550100222", "15550100333"]) expect(cutPrivateSearches({ visitedUrls: [google(number)] }, both).hasSearch).toBe(true);
  });

  it("does nothing for a contact without a number or address, and ignores short numbers", () => {
    const none = readPrivateValues(["Robin", "12345", null]);
    expect(cutPrivateSearches(google("+1 555 010 0222 12345"), none)).toEqual({ report: google("+1 555 010 0222 12345"), hasSearch: false });
  });

  it("is done with long texts in time", () => {
    for (const part of ["1 ", "%25", "@", "https://a.example/?q=1 ", "a."]) {
      expect(cutPrivateSearches({ message: part.repeat(20_000), errors: [part.repeat(20_000)] }, values).hasSearch).toBe(false);
    }
  });
});
