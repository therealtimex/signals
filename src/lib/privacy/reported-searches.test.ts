import { describe, expect, it } from "vitest";
import { cutPrivateSearches, readPrivateValues } from "@/lib/privacy/reported-searches";

const values = readPrivateValues(["+1 555 010 0222", "robin@example.com", "15550100333@s.whatsapp.net", "https://wa.me/15550100444", null, ""]);
const check = (address: string) => cutPrivateSearches(address, values);
const google = (query: string) => `https://www.google.com/search?q=${encodeURIComponent(query)}`;
const VALUE = /5550?\D*010\D*0(?:222|333|444)|robin(?:@|%40|%2540)example\.com/i;

describe("cutPrivateSearches (#743)", () => {
  it.each([
    google("+1 555 010 0222"), google("15550100222"), google("0555 010 0222"), google("(555) 010-0222 baker"), google("+1555010٠٢٢٢"), google("+1 555\u200b010\u200b0222"),
    google("robin@example.com"), google('"Robin@Example.COM" linkedin'), google("15550100333"), google("+1 555 010 0444"),
    "https://www.google.com/search?q=+1+555+010+0222&hl=en", "https://www.google.com/search?q=+1 555 010 0222", "https://google.co.uk/search?q=robin@example.com",
    "https://duckduckgo.com/?q=robin%40example.com", "https://www.bing.com/search?q=15550100222", "https://search.brave.com/search?q=15550100222",
    "https://x.com/search?q=15550100222", "https://www.linkedin.com/search/results/people/?keywords=robin%40example.com",
    "https://www.youtube.com/results?search_query=15550100222", "https://wa.me/15550100222", "https://api.whatsapp.com/send?phone=15550100222",
    `https://www.google.com/sorry/index?continue=${encodeURIComponent(google("+1 555 010 0222"))}`,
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
  ])("leaves %s exactly as it is", (text) => {
    expect(check(text)).toEqual({ report: text, hasSearch: false });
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
      serpCandidates: [{ url: "https://acme.example/removed", totalScore: 70, reason: "Seen at https://acme.example/removed" }],
      message: "Found robin@example.com on https://acme.example/team after https://www.google.com/search?q=removed (one search).",
      partial: false, count: 3, nothing: null, left: undefined,
    });
  });

  it("reads a stored value with invisible characters and with the digits of another script", () => {
    for (const stored of ["+1 555\u200b010\u200b0222", "+1555010٠٢٢٢"]) {
      expect(cutPrivateSearches(google("15550100222"), readPrivateValues([stored]))).toEqual({ report: "https://www.google.com/search?q=removed", hasSearch: true });
    }
  });

  it("does nothing for a contact without a number or address, and ignores short numbers", () => {
    const none = readPrivateValues(["Robin", "12345", null]);
    expect(cutPrivateSearches(google("+1 555 010 0222 12345"), none)).toEqual({ report: google("+1 555 010 0222 12345"), hasSearch: false });
  });

  it("is done with long texts in time", () => {
    for (const part of ["1 ", "%25", "@", "https://a.example/?q=1 ", "a."]) {
      expect(cutPrivateSearches(part.repeat(20_000), values).hasSearch).toBe(false);
    }
  });
});
