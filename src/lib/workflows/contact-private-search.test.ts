/** Which stored details of a contact count as its numbers and addresses when a reported search is checked (#743). */
import { beforeEach, describe, expect, it } from "vitest";
import { createContactChannel } from "@/lib/db/queries/contact-channels";
import { createContact } from "@/lib/db/queries/contacts";
import { createIdentity } from "@/lib/db/queries/identities";
import { cutPrivateSearches, readPrivateValues } from "@/lib/privacy/reported-searches";
import { listPrivateValues } from "@/lib/workflows/contact-private-search";
import { resetCoreTables } from "@/test/db";

beforeEach(() => resetCoreTables());

const NUMBER = "15550100222";
const search = (query: string) => `https://www.google.com/search?q=${encodeURIComponent(query)}`;
const withName = (name: string) => createContact({ name }).id;
function withChannel(channelType: string, value: string): string {
  const id = withName("Robin Sample");
  createContactChannel({ contactId: id, channelType, value, source: "test" });
  return id;
}
/** What the check says about these addresses, reported as opened. */
const check = (contactId: string, ...visitedUrls: string[]) => cutPrivateSearches({ visitedUrls }, listPrivateValues(contactId));
const counts = (contactId: string, query: string) => check(contactId, search(query)).hasSearch;

const KINDS = ["telegram", "signal", "zalo", "wechat", "discord", "slack", "email", "other"];

describe.each(KINDS)("a channel of the kind %s", (kind) => {
  it.each([
    ["https://www.linkedin.com/in/robin-sample-12345678/", "12345678"],
    ["linkedin.com/in/robin-sample-12345678", "12345678"],
    ["https://www.facebook.com/12345678901", "12345678901"],
    ["https://www.facebook.com/profile.php?id=100012345678901", "100012345678901"],
    ["https://acme.example:8080/12345678", "12345678"],
    ["100012345678901", "100012345678901"],
    ["robin-sample-12345678", "12345678"],
    ["robin.12345678", "12345678"],
    ["user_12345678", "12345678"],
    ["robin#12345678", "12345678"],
    ["@12345678", "12345678"],
    ["#12345678901", "12345678901"],
    ["https://zalo.me/12345678-robin", "12345678"],
    ["urn:li:member:12345678", "12345678"],
    ["https://t.me/robin/12345678", "12345678"],
    ["https://scout.me/12345678", "12345678"],
    ["https://acme.example/robin@example.com/12345678", "12345678"],
    ["Robin, 2019-2024", "2019-2024"],
    ["https://acme.example/robin%2012345678", "12345678"],
    ["https://acme.example/robin%252012345678", "12345678"],
    ["linkedin.com/in/robin%2012345678", "12345678"],
    ["https://acme.example/?id=%2812345678%29", "12345678"],
    ["https://zalo.me/12345678%2Drobin", "12345678"],
    ["https://zalo.me/robin.12345678", "12345678"],
    ["https://zalo.me/@12345678", "12345678"],
    ["https://zalo.me/12345678_robin", "12345678"],
    ["https://t.me/robin%2F12345678", "12345678"],
    ["https://t.me/+12345678abcdef", "12345678"],
    ["https://t.me/robin?start=12345678", "12345678"],
    ["https://t.me/robin%202019-2024", "2019-2024"],
    ["https://t.me/robin 2019-2024", "2019-2024"],
    ["https://t.me/ 2019-2024", "2019-2024"],
    ["https://zalo.me/12345678 2019-2024", "2019-2024"],
    ["https://wa.me/p/12345678", "12345678"],
    ["https://zalo.me/?12345678", "12345678"],
    ["https://zalo.me/&12345678", "12345678"],
  ])("with %s has no phone number", (value, digits) => {
    const id = withChannel(kind, value);
    const pages = [`https://www.linkedin.com/in/robin-sample-${digits}/`, `https://www.facebook.com/profile.php?id=${digits}`, search(digits)];
    expect(check(id, ...pages)).toEqual({ report: { visitedUrls: pages }, hasSearch: false });
  });

  it.each([
    "+1 555 010 0222", "15550100222", "(555) 010-0222", "0015550100222", "tel:+15550100222", "Zalo: +1 555 010 0222", "Zalo:15550100222", "ĐT/Zalo:15550100222", "Tel.+15550100222", "@+15550100222",
    "@robin, +1 555 010 0222", "+1 555 010 0222 (Robin, 2019-2024)", "https://www.linkedin.com/in/robin-sample-12345678/ +1 555 010 0222", "robin@example.com/15550100222",
    "https://t.me/+15550100222", "t.me/15550100222", "https://telegram.me/+15550100222", "https://zalo.me/15550100222?src=qr", "https://signal.me/#p/+15550100222", "https://wa.me/15550100222", "https://wa.me/+1-555-010-0222",
    "https://zalo.me/%2B1%20555%20010%200222", "https://api.example/send?phone=%2B1%20555%20010%200222", "https://api.example/send?phone=%2B1%205550100222", "https://api.example/send?phone=%252B1%2520555%2520010%25200222", "https://signal.me/#p/%2B1%205550100222", "https://signal.me/%23p%2F%2B15550100222",
    "https://api.example/send?phone=(1)5550100222", "https://api.example/send?phone=%2B1%28555%29010%2D0222", "https://wa.me/1+555+010+0222", "https://wa.me/[155][501]00222", "https://wa.me/1%2055+50/1%2000+22/2", "https://wa.me/15550100222/12345", "https://t.me/Robin%2015550100222", "https://wa.me/155%20501%2000222-robin", "https://wa.me/1555010022 2", "https://wa.me/1%A0555%A00100222",
    "https://wa.me/1 555 010 0222", "https://wa.me/155 501 002 22", "https://api.example/send?phone=155 501 002 22&text=Hi", "https://zalo.me/155-50 100-222, 2019-2024", "https://zalo.me/15550100222 2019", "https://zalo.me/155 501 002 22 2019-2024", "(https://zalo.me/15550100222)2019",
    "https://wa.me/155%2F501 002%2022;", "https://wa.me/155 501%20002%2022?src=qr", "https://wa.me/ 15550100222#x", "https://wa.me/1555/0100222;", "https://wa.me/155501/00222%20Robin",
    "https://l.example/?u=https%3A%2F%2Fwa.me%2F15550100222", "https://l.example/?u=https%253A%252F%252Fwa.me%252F15550100222", "https://l.example/?u=https%3A%2F%2Fapi.example%2F%3Fphone%3D15550100222", "https://wa.me/c/15550100222", "https://wa.me/p/1234567890123456/15550100222", "https://wa.me:443//15550100222",
    "https://wa.me/15550100222%40c.us", "https://wa.me/15550100222%20Robin", "https://wa.me/1%20555%20010%200222-robin", "_https://wa.me/15550100222_", "https://wa.me/15550100222-", "https://t.me/15550100222/2019", "https://t.me/robin,https://t.me/15550100222",
    "https://api.example/send?phone=tel:+15550100222", "https://api.example/send?phone=15550100222x5", "https://api.example/send?phone=1/555/0100222", "https://api.example/send?phone=15550100222,https://www.linkedin.com/in/robin-12345678", "phone=15550100222", "tel:%2B15550100222", "tel:%2B1%20555%20010%200222",
    "15550100222%2015550100333", "Robin: 15550100222%20123456", "15550100222%205", "15550100222%40", "15550100222%23",
    "https://api.whatsapp.com/send?text=Hi&phone=%2B15550100222", "https://api.whatsapp.com/send?phone=15550100222",
  ])("with %s has that phone number, and no other one", (value) => {
    const id = withChannel(kind, value);
    expect(counts(id, NUMBER)).toBe(true);
    expect(counts(id, "12345678")).toBe(false);
    expect(counts(id, "2019-2024")).toBe(false);
  });

  it.each(["robin@example.com", "Robin <robin@example.com>", "https://mail.example/?to=robin@example.com"])("with %s has that email address", (value) => {
    expect(counts(withChannel(kind, value), "robin@example.com")).toBe(true);
  });
});

describe("a phone number in an address of a messenger or with phone=, in a channel of another kind", () => {
  const ADDRESSES = ["https://wa.me/", "https://t.me/", "https://telegram.me/", "https://zalo.me/", "https://signal.me/#p/", "https://api.example/send?phone=", "https://api.example/send?text=Hi&phone="];
  const SIGNS = [" ", "-", ".", "+", "(", ")", ") ", " (", " - ", "\u2013", "\u00a0", "/"];
  const encode = (text: string) => [...text].map((sign) => (/[\w\u0080-\uffff]/.test(sign) ? encodeURIComponent(sign) : `%${sign.charCodeAt(0).toString(16).toUpperCase()}`)).join("");
  const WRITTEN = { "as they are": (sign: string) => sign, "encoded once": encode, "encoded twice": (sign: string) => encode(encode(sign)) };
  const GROUPS = [["1", "555", "010", "0222"], ["1", "5550100222"], ["1", "555", "0100222"], ["155", "501", "002", "22"], ["1555", "010", "0222"]];

  it.each(ADDRESSES.flatMap((address) => Object.entries(WRITTEN).map(([name, write]) => ({ address, name, write }))))("$address: signs between the digits, $name", ({ address, write }) => {
    const missed = SIGNS.flatMap((sign) => SIGNS.flatMap((other) => GROUPS.flatMap((groups) => ["", "+"].flatMap((plus) => {
      const value = address + write(plus) + groups.reduce((all, group, at) => all + write(at % 2 ? sign : other) + group);
      return readPrivateValues([], [], [value]).numbers.includes("50100222") ? [] : [value];
    }))));
    expect(missed).toEqual([]);
  });

  it("counts a number that looks like years when nothing else is there", () => {
    for (const address of ["https://wa.me/", "https://api.example/?phone="]) expect(readPrivateValues([], [], [`${address}2019-2024`]).numbers).toEqual(["20192024"]);
  });

  it("doesn't join a whole number with the year behind it", () => {
    expect(readPrivateValues([], [], ["https://zalo.me/15550100222 2019"]).numbers).toEqual(["50100222"]);
  });

  it("finds each of two numbers", () => {
    for (const between of [",", "%2C", "%20", "+", "%2B", " "]) {
      const { numbers } = readPrivateValues([], [], [`https://wa.me/15550100222${between}15550100333`]);
      expect(numbers, between).toEqual(expect.arrayContaining(["50100222", "50100333"]));
    }
  });

  it("finds each of two numbers outside an address, also with an encoded space between them", () => {
    for (const between of ["%20", "%2520", "%2C", ", "]) {
      const { numbers } = readPrivateValues([], [], [`0901234567${between}0901234568`]);
      expect(numbers, between).toEqual(expect.arrayContaining(["01234567", "01234568"]));
    }
  });

  it("reads a long channel in time", () => {
    for (const part of ["t.me/1", "t.me/1 ", "phone=", "phone=1,", "1", "a", "1-", "%2520", "wa.me/p/1", "t.me/robin/", "https://t.me/1%20"]) {
      const before = performance.now();
      const long = part.repeat(Math.ceil(12_000 / part.length));
      readPrivateValues([], [], [long, `https://t.me/${long}`]);
      expect(performance.now() - before, part).toBeLessThan(2_000);
    }
  });
});

describe("a channel for phone numbers", () => {
  it.each(["phone", "whatsapp", "imessage"])("of the kind %s is a number, also one that looks like years", (kind) => {
    expect(counts(withChannel(kind, "2019 2024"), "20192024")).toBe(true);
  });
});

describe("a number beside years in a name", () => {
  const BETWEEN = [", ", ",", "; ", " | ", "|", " · ", " • ", " ", " / ", "/", " - ", " – ", ". ", ": ", " since ", " (", " ["];

  it.each(BETWEEN.flatMap((between) => ["+1 555 010 0222", "(555) 010-0222", "555.010.0222"].flatMap((number) => [
    `Robin ${number}${between}2019-2024`, `Robin ${number}${between}2019 – 2024`, `Robin ${number}${between}2019-24`, `Robin ${number}${between}1998-2004`, `Robin ${number}${between}2024`, `Robin 2019-2024${between}${number}`, `Robin 2019${between}${number}`,
  ])))("%s: the number counts, the years don't", (name) => {
    const id = withName(name);
    expect(counts(id, NUMBER.slice(1))).toBe(true);
    const pages = [search("2019-2024"), search("20192024"), search("1998-2004"), search("Acme 2024"), "https://acme.example/2019/2024/team"];
    expect(check(id, ...pages)).toEqual({ report: { visitedUrls: pages }, hasSearch: false });
  });

  it.each(BETWEEN.flatMap((between) => [`Robin robin@example.com${between}2019-2024`, `Robin 2019-2024${between}robin@example.com`, `Robin <robin@example.com>${between}2019-2024`]))("%s: the email address counts, the years don't", (name) => {
    const id = withName(name);
    expect(counts(id, "robin@example.com")).toBe(true);
    const pages = [search("2019-2024"), search("20192024"), "https://acme.example/2019/2024/team"];
    expect(check(id, ...pages)).toEqual({ report: { visitedUrls: pages }, hasSearch: false });
  });

  it.each([
    ["Robin +852 2019 2024", "85220192024", "85220100999"],
    ["Robin +1 555 010 2024", "15550102024", "15550100999"],
    ["Robin +1 555 010 2024, 2019-2024", "15550102024", "20192024"],
    ["Robin +44 20 7946 2024", "442079462024", "442079460000"],
    ["Robin +62 8123 4567 2024", "45672024", "15550100999"],
    ["Robin +62 8123 4567 8901", "62812345678901", "62812345670000"],
  ])("%s: a number that ends like a year counts as a whole", (name, number, other) => {
    const id = withName(name);
    expect(counts(id, number)).toBe(true);
    expect(counts(id, other)).toBe(false);
  });

  it.each(["Robin user12345678", "Robin +1 555 010 0222 user12345678"])("%s: an ID that is joined to a word doesn't count", (name) => {
    expect(counts(withName(name), "12345678")).toBe(false);
  });

  it("reads a long name in time", () => {
    for (const part of ["2019-", "2019 ", "1 ", "+1 555 010 0222, "]) expect(counts(withName(part.repeat(4_000)), "robin")).toBe(false);
  });
});

describe("an email address inside a stored web address", () => {
  it.each([
    "https://mail.example/?to=robin@example.com", "https://mail.example/?to=robin%40example.com", "https://mail.example/?to=robin%2540example.com",
    "https://mail.example/compose/robin@example.com/new", "https://mail.example/?name=Robin%20Sample&to=robin%40example.com&page=1", "https://mail.example/#to=robin@example.com",
    "https://mail.example/?robin@example.com", "https://mail.example/?page=1&robin@example.com", "https://mail.example/#robin@example.com",
    "https://accounts.example/?continue=https%3A%2F%2Fmail.example%2F%3Fto%3Drobin%2540example.com", "mail.example/?to=robin@example.com", "mailto:robin@example.com?subject=Hi",
  ])("%s counts as that address", (stored) => {
    const inChannel = withChannel("other", stored);
    const inAccount = withName("Robin Sample");
    createIdentity({ contactId: inAccount, platform: "gmail", platformUserId: "robin-sample", platformUrl: stored });
    for (const id of [inChannel, inAccount]) {
      expect(check(id, search("robin@example.com"))).toEqual({ report: { visitedUrls: ["https://www.google.com/search?q=removed"] }, hasSearch: true });
      expect(counts(id, "kim@example.com")).toBe(false);
    }
  });
});
