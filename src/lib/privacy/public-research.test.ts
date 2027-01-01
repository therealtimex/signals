import { describe, expect, it } from "vitest";
import { PLATFORMS } from "@/lib/db/platforms";
import {
  isResearchHandle,
  isResearchPage,
  isResearchPlatform,
  publicName,
  RESEARCH_PLATFORMS,
  withoutPrivateIdentifiers,
} from "@/lib/privacy/public-research";

describe("platforms for research on the public web (#743)", () => {
  it("are an allow list, so a new platform stays out until somebody decides about it", () => {
    const leftOut = PLATFORMS.filter((platform) => !isResearchPlatform(platform));
    expect(leftOut, "Decide whether research may use a new platform's handles: RESEARCH_PLATFORMS").toEqual(["gmail", "telegram", "whatsapp"]);
    expect([...RESEARCH_PLATFORMS].sort()).toEqual(PLATFORMS.filter(isResearchPlatform).sort());
    expect(isResearchPlatform("a-new-one")).toBe(false);
    expect(isResearchHandle("a-new-one", "robin")).toBe(false);
  });
});

describe("withoutPrivateIdentifiers", () => {
  it.each([
    "3M", "24/7 Fitness", "Studio 54", "Web3", "7-Eleven", "1-800-FLOWERS", "Fortune 500", "Acme 2024", "Forbes 30 Under 30",
    "CEO • 500 • 2019 • 2024", "Founder • 2024 • 3M", "F*** Cancer 2024", "2019-2024", "2019 – 2024", "Top 100 2024",
    "2024-01-15", "15.01.2024", "10.000.000 users", "10,000,000 users", "1 000 000 readers", "Engineer @Acme.io", "@robin.sample",
    "Robin Sample", "Nguyễn Văn Đức", "Head of R&D (EMEA)", "C++ / C# developer", "Series A, $25M", "4.9 ★ 1200 reviews",
    "Studio 54 (2019–2024)", "Microsoft 365 (2019 - 2024)", "Microsoft 365 (2019)", "Class of 2019 (2020-2021)", "2019−2024", "2024−01−15", "Robin (Bob) [he/him] :)",
    "24/7/365", "2020/2021/2022", "01/2019 - 03/2021", "01/2019-03/2021", "(01/2019 - 03/2021)", "(01/02/2024)", "+10,000,000 users", "10'000'000 users", "2019.03-2021.05",
    "2019·2020", "Founder •2019•2024•", "50+ 2019-2024", "C++ 2019-2024", "Open 09:00-17:00", "(09:00-17:00)", "Mobile 2019, 2020", "Mobile 10,000,000 downloads", "Mobile 2019-2024",
    "Founder •@acme •@beta", "CEO·@acme", "Advisor @Acme•@Beta", "Building stuff…@acme", "800/900/1800/1900 MHz", "#1 #2 2024", "Engineer @ Acme.io",
  ])("keeps %s", (text) => {
    expect(withoutPrivateIdentifiers(text)).toBe(text);
  });

  it.each([
    "+1 (555) 010-0222", "+15550100222", "15550100222", "0555 010 0222", "555-0100", "555.010.0222", "tel:+15550100222", "030/1234567",
    "٠٥٥٥٠١٠٠٢٢٢", "＋１ ５５５ ０１０ ０２２２", "+1\u200b555\u200b010\u200b0222", "+1 555 010 0222 +1 555 010 0333",
    "+1 555 ••• ••22", "+1555****222", "+1 ∙∙∙ ∙∙∙ ∙222", "robin@example.com", "mailto:robin@example.com", "r***@example.com", "r•••@example.com",
    "robin@e***.com", "15550100222@s.whatsapp.net", "<robin@example.com>", "(+1 555 010 0222)",
    "555−010−0222", "(555) 010-0222", "(030) 123456", "(11) 91234-5678", "(+84) 912 345 678", "[+1 (555) 010-0222]", "（555）0100222",
    "+49 711/123456", "+49 (0)711/123456", "(0711)/123456", "+49 89/1234-56", "+49-711/12345-0", "+49 711 / 123456", "0049 711/123456", "tel 711/123456", "tel 555 2010", "tel. 555 2010", "555/010/0222",
    "555,010,0222", "555:010:0222", "555|010|0222", "555~010~0222", "555'010'0222", "+1,555,010,0222", "+1|555|010|0222", "1/555/010/0222", "555/010-0222", "+41/44/1234567",
    "+1 555 ○○○ ○○22", "+1 ### ### ##22", "robin(at)example.com", "robin[at]example[dot]com", "robin [at] example [dot] com", "robin%40example.com", "r…n@example.com", "robin@example.com.",
    "+49 171/1234567", "+1/555/010/0222", "(mailto:robin@example.com?subject=hi)",
  ])("leaves nothing of %s, and only the rest of a longer text", (secret) => {
    expect(withoutPrivateIdentifiers(secret)).toBeNull();
    expect(withoutPrivateIdentifiers(`Robin Sample ${secret}`)).toBe("Robin Sample");
    expect(withoutPrivateIdentifiers(`${secret} Robin Sample`)).toBe("Robin Sample");
    expect(withoutPrivateIdentifiers(`Baker, ${secret}, London`)).toMatch(/^Baker,[\s,]*London$/);
  });

  it.each(["*", "•", "1", "1 ", "a", "a@", "-", "(", "0/", "#", "+", "tel ", "2019.20.", "01/", "a(at)", "00 "])("is done with a long row of %j in time", (part) => {
    const text = `Robin ${part.repeat(20_000)}`;
    expect(withoutPrivateIdentifiers(text)).toMatch(/^Robin/);
    expect(isResearchPage(`https://robin.example/${part.repeat(2_000)}`)).toBeTypeOf("boolean");
  });

  it("never leaves half a pair of brackets behind", () => {
    let seed = 743;
    const next = (count: number) => (seed = (seed * 48_271) % 2_147_483_647) % count;
    const parts = ["(", ")", "[", "]", "（", "）", " ", "-", "Robin", "54", "2019", "555", "010", "0222", "+1", "0", "/", "•", "robin@example.com", "+1 555 010 0222"];
    const unmatched = (text: string) => {
      let rest = text.replace(/[^()[\]（）]/g, "");
      for (let before = ""; before !== rest; ) [before, rest] = [rest, rest.replace(/\(\)|\[\]|（）/g, "")];
      return rest.length;
    };
    for (let round = 0; round < 20_000; round++) {
      const text = Array.from({ length: 2 + next(9) }, () => parts[next(parts.length)]).join("");
      const rest = withoutPrivateIdentifiers(text);
      if (unmatched(text) === 0) expect(unmatched(rest ?? ""), text).toBe(0);
    }
  });

  it("cuts nothing else than the number out of a text behind it", () => {
    expect(withoutPrivateIdentifiers("Robin +1 555 010 0222, 24 Baker Street")).toBe("Robin , 24 Baker Street");
    expect(withoutPrivateIdentifiers("Robin [0711] 123 456")).toBe("Robin");
  });

  it("takes the stand-in name of an X archive import for no name", () => {
    expect(["X user 568879807", "X user 1234567890123456789", "+1 555 010 0222", null].map(publicName)).toEqual([null, null, null, null]);
    expect(["X user research", "Robin Sample +1 555 010 0222"].map(publicName)).toEqual(["X user research", "Robin Sample"]);
  });

  it("gives null for nothing", () => {
    expect([null, undefined, ""].map(withoutPrivateIdentifiers)).toEqual([null, null, null]);
  });
});

describe("isResearchHandle", () => {
  it.each(["robin_sample", "@robin.sample", "robin.bsky.social", "in/robin-sample", "john-smith-12345678", "JohnSmith12345678", "3m", "studio54"])(
    "allows %s", (handle) => {
      for (const platform of RESEARCH_PLATFORMS) expect(isResearchHandle(platform, handle), platform).toBe(true);
    },
  );

  it.each(["15550100222", "+1 555 010 0222", "@15550100222", "robin15550100222", "5550100", "+1555****222", "robin@example.com", "in/robin%40example.com", "", "  ", null])(
    "refuses %s", (handle) => {
      for (const platform of RESEARCH_PLATFORMS) expect(isResearchHandle(platform, handle), platform).toBe(false);
    },
  );
});

it("allows the names that TikTok and YouTube give new accounts, on these two only", () => {
  for (const platform of RESEARCH_PLATFORMS) {
    expect(isResearchHandle(platform, "user7483920174652"), platform).toBe(platform === "tiktok" || platform === "youtube");
    expect(isResearchHandle(platform, "user15550100222"), platform).toBe(false);
  }
});

describe("isResearchPage", () => {
  it.each([
    "https://x.com/robin", "https://www.linkedin.com/in/robin-sample-12345678/", "https://robin.example/about?year=2024", "https://robin.substack.com",
    "https://medium.com/@robin.example", "https://x.com/i/user/568879807", "https://www.facebook.com/profile.php?id=100012345678901",
    "https://www.facebook.com/100012345678901", "https://www.facebook.com/people/Robin-Sample/100012345678901/", "https://www.youtube.com/@robin",
    "https://www.facebook.com/profile.php?id=100012345678901&mibextid=ZbWKwL", "https://m.facebook.com/profile.php?id=100012345678901&sk=about",
    "https://www.facebook.com/people/%C4%90%E1%BB%A9c-Sample/61550123456789/", "https://www.facebook.com/61550123456789", "https://x.com/intent/user?user_id=568879807",
    "https://x.com/robin/status/1234567890123456789", "https://www.tiktok.com/@user7483920174652", "https://www.youtube.com/@user7483920174652/",
    "https://robin.example/2024/05/123456", "https://robin.example/05/123456", "https://robin.example/2024/01/15/post",
  ])("allows %s", (page) => {
    expect(isResearchPage(page)).toBe(true);
  });

  it.each([
    "https://wa.me/15550100222", "https://wa.me/message/ABC", "https://api.whatsapp.com/send?phone=15550100222", "https://t.me/robin", "https://mail.google.com/mail",
    "https://robin.example/15550100222", "https://robin.example/?phone=%2B1555%20010%200222", "https://robin.example/?to=robin%2540example.com",
    "https://www.facebook.com/15550100222", "https://www.facebook.com/people/Robin-Sample/15550100222/", "https://robin:secret@robin.example/", "https://robin:secret@intranet/", "https://robin@intranet/", "mailto:robin@example.com", "tel:+15550100222",
    "https://robin.example/%2B49%20711%2F123456", "https://robin.example/?tel=555/010/0222", "https://robin.example/0711/123456",
    "https://robin.example/profile.php?id=15550100222", "https://www.instagram.com/user7483920174652", "https://www.tiktok.com/@user15550100222", "https://www.tiktok.com/@user7483920174652?q=15550100222", "https://robin.example/?q=%2B49+711+123456", "https://robin.example/?tel=(0711)/123456",
    "https://www.facebook.com/profile.php?id=100012345678901&phone=15550100222", "https://www.facebook.com/people/15550100222/61550123456789/", "https://x.com/intent/user?user_id=568879807&q=robin%40example.com",
    "https://t.me./robin", "https://telegram.dog/robin", "https://web.telegram.org/k/#@robin", "https://wa.link/abc", "https://signal.me/#eu/abc", "https://zalo.me/abc", "https://contacts.google.com/person/c1", "javascript:alert(1)", "robin", "",
  ])("refuses %s", (page) => {
    expect(isResearchPage(page)).toBe(false);
  });
});
