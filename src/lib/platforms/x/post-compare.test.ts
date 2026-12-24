import { afterEach, describe, expect, it, vi } from "vitest";
import type { XLinkEntity, XMedia, XTweet } from "@/lib/platforms/x/client";
import { comparePost, type SentPost } from "@/lib/platforms/x/post-compare";

const ID = "1900000000000000001";
const link = (url: string, expanded_url?: string, more: Partial<XLinkEntity> = {}): XLinkEntity => ({
  url, expanded_url, ...more,
});
const photoLink = link("https://t.co/pic", `https://x.com/brand/status/${ID}/photo/1`, { media_key: "3_1" });

function compare(
  sent: string | Partial<SentPost> | null,
  text: string,
  opts: { urls?: XLinkEntity[]; media?: (XMedia | string)[]; tweet?: Partial<XTweet> } = {}
) {
  const media = opts.media ?? [];
  const tweet: XTweet = {
    id: ID, text, entities: { urls: opts.urls ?? [] },
    ...(media.length
      ? { attachments: { media_keys: media.map((m) => (typeof m === "string" ? m : m.media_key)) } }
      : {}),
    ...opts.tweet,
  };
  return comparePost(
    tweet,
    media.filter((m): m is XMedia => typeof m !== "string"),
    sent === null ? null : { text: "", mediaTypes: [], ...(typeof sent === "string" ? { text: sent } : sent) }
  );
}
const photo = (media_key = "3_1"): XMedia => ({ media_key, type: "photo" });

describe("text", () => {
  it.each([
    ["plain", "Hello world", "Hello world", []],
    ["HTML entities", "R&D > talk, a < b", "R&amp;D &gt; talk, a &lt; b", []],
    ["a literal entity", "Write &amp; in HTML", "Write &amp;amp; in HTML", []],
    ["Windows line ends and spaces before them", "One  \r\n\r\nTwo\r\n", "One\n\nTwo", []],
    ["letters written in two parts", "Tie\u0302\u0301ng Vie\u0323\u0302t", "Ti\u1ebfng Vi\u1ec7t", []],
    ["a link", "See https://example.com/a now", "See https://t.co/1 now", [link("https://t.co/1", "https://example.com/a")]],
    ["a link at the end of a sentence", "See (https://example.com/a).", "See (https://t.co/1).", [link("https://t.co/1", "https://example.com/a")]],
    ["a link without its scheme", "See Example.com, please", "See https://t.co/1, please", [link("https://t.co/1", "http://Example.com")]],
    ["a link right after other text", "请看https://example.com/a 谢谢", "请看https://t.co/1 谢谢", [link("https://t.co/1", "https://example.com/a")]],
    ["a link with accents", "https://vi.wikipedia.org/wiki/Việt", "https://t.co/1", [link("https://t.co/1", "https://vi.wikipedia.org/wiki/Vi%E1%BB%87t")]],
    ["the same link twice", "https://a.io https://a.io", "https://t.co/1 https://t.co/1", [link("https://t.co/1", "https://a.io"), link("https://t.co/1", "https://a.io")]],
    ["X's other name", "https://x.com/ada/status/5", "https://t.co/1", [link("https://t.co/1", "https://twitter.com/ada/status/5")]],
  ])("is right after undoing X's changes: %s", (_name, sent, onX, urls) => {
    const result = compare(sent, onX, { urls });
    expect(result.text.state).toBe("right");
    expect(result.links.state).toBe("right");
  });

  describe("with punctuation right behind a link", () => {
    const addresses = [
      "https://example.com", "https://example.com/", "https://example.com/page", "https://example.com/blog/",
      "https://example.com/page?a=1", "https://example.com/blog/?a=1&b=2", "example.com", "example.com/page",
    ];
    const marks = ["?", "!", ".", ",", ")", "#", ":", '"', "'", "”", "’", "»", "?!", "...", '?"', ").", "?)"];
    const cases = addresses.flatMap((address) => marks.map((mark) => [address, mark] as const));

    it.each(cases)("%s followed by %s is right", (address, mark) => {
      const urls = [link("https://t.co/1", address.startsWith("http") ? address : `http://${address}`)];
      const escape = (value: string) => value.replace(/&/g, "&amp;");
      for (const [before, after] of [["", ""], ["See ", " now"], ["See ", "\n\nNow"]]) {
        const result = compare(`${before}${address}${mark}${after}`, escape(`${before}https://t.co/1${mark}${after}`), { urls });
        expect([result.text, result.links]).toEqual([
          { state: "right", detail: "The text on X is the text that was sent." },
          { state: "right", detail: "X has the links that were sent. Signals didn't open them." },
        ]);
      }
    });

    it("is right when X took the mark for a part of the link", () => {
      for (const address of ["https://example.com/page#", "https://example.com/page?"]) {
        expect(compare(`See ${address} now`, "See https://t.co/1 now", { urls: [link("https://t.co/1", address)] }).text.state)
          .toBe("right");
      }
    });

    it("is right with a second link right behind the mark", () => {
      expect(compare("https://a.io/x?https://b.io/y? Yes", "https://t.co/1?https://t.co/2? Yes", {
        urls: [link("https://t.co/1", "https://a.io/x"), link("https://t.co/2", "https://b.io/y")],
      }).text.state).toBe("right");
    });

    it("is not right when the mark is missing or another one on X", () => {
      const urls = [link("https://t.co/1", "https://example.com/page")];
      for (const onX of ["Seen https://t.co/1", "Seen https://t.co/1!", "Seen https://t.co/1??"]) {
        expect(compare("Seen https://example.com/page?", onX, { urls }).text.state).toBe("not_right");
      }
    });
  });

  it("leaves out the link X adds for a picture", () => {
    expect(compare({ text: "Look", mediaTypes: ["image/png"] }, "Look https://t.co/pic", {
      urls: [photoLink], media: [photo()],
    })).toMatchObject({ text: { state: "right" }, media: { state: "right" }, links: { state: "right" }, linkTargets: [] });
  });

  it("leaves out the link X adds for a quoted post, but not one the author wrote", () => {
    const quoted = [link("https://t.co/q", "https://twitter.com/ada/status/77")];
    expect(compare({ text: "So true", quotedPostId: "77" }, "So true https://t.co/q", { urls: quoted }))
      .toMatchObject({ text: { state: "right" }, links: { state: "right" }, linkTargets: [] });
    expect(compare({ text: "So true", quotedPostId: "78" }, "So true https://t.co/q", { urls: quoted }).text.state)
      .toBe("not_right");
  });

  describe("when the text of a quote names the quoted post itself", () => {
    const quoted = "https://x.com/ada/status/77";
    const short = (n: number) => link(`https://t.co/${n}`, "https://twitter.com/ada/status/77");
    const quote = (text: string) => ({ text, quotedPostId: "77" });

    it.each([
      ["once, and X adds nothing", `See ${quoted} now`, "See https://t.co/1 now", [short(1)], 1],
      ["once, and X adds its own", `See ${quoted} now`, "See https://t.co/1 now https://t.co/2", [short(1), short(2)], 1],
      ["once, and X adds the same short link", `See ${quoted} now`, "See https://t.co/1 now https://t.co/1", [short(1), short(1)], 1],
      ["at the end, and X adds its own", `See ${quoted}`, "See https://t.co/1 https://t.co/2", [short(1), short(2)], 1],
      ["twice, and X adds its own", `${quoted} or ${quoted}`, "https://t.co/1 or https://t.co/2 https://t.co/3", [short(1), short(2), short(3)], 2],
    ])("%s", (_name, sent, onX, urls, count) => {
      const result = compare(quote(sent), onX, { urls });
      expect(result).toMatchObject({ text: { state: "right" }, links: { state: "right" } });
      expect(result.linkTargets).toHaveLength(count);
    });

    it("still finds a missing one", () => {
      expect(compare(quote(`${quoted} or ${quoted}`), "https://t.co/1 or", { urls: [short(1)] }).text.state).toBe("not_right");
    });
  });

  it("names the first difference and shows both texts there", () => {
    const { text } = compare("We ship on Friday 🚀 and rest", "We ship on Monday 🚀 and rest");
    expect(text).toEqual({
      state: "not_right",
      detail:
        'The text differs, first at character 12. Sent: "We ship on Friday 🚀 and rest". ' +
        'On X: "We ship on Monday 🚀 and rest".',
    });
  });

  it("counts characters, not their parts, and says where a text ends early", () => {
    expect(compare("🚀🚀 done", "🚀🚀").text.detail).toBe(
      'The text differs, first at character 3. Sent: "🚀🚀 done". On X: the text ends there.'
    );
  });

  it("says when only spacing differs", () => {
    expect(compare("One\n\nTwo", "One\nTwo").text).toMatchObject({
      state: "not_right", detail: expect.stringContaining("Only spaces or line breaks differ, first at character 5"),
    });
  });

  it("reads the full text of a long post, escaped or not", () => {
    const long = `${"word ".repeat(80)}R&D https://example.com/end`;
    const urls = [link("https://t.co/9", "https://example.com/end")];
    for (const text of [long, long.replace("&", "&amp;")]) {
      expect(compare(long, `${long.slice(0, 200)}… https://t.co/self`, {
        urls: [link("https://t.co/self", `https://x.com/i/web/status/${ID}`)],
        tweet: { note_tweet: { text: text.replace("https://example.com/end", "https://t.co/9"), entities: { urls } } },
      })).toMatchObject({ text: { state: "right" }, links: { state: "right" } });
    }
  });

  it("doesn't judge a long post X cut short, or a link without a target", () => {
    const cut = compare("word ".repeat(80), "word word… https://t.co/self", {
      urls: [link("https://t.co/self", `https://twitter.com/i/web/status/${ID}`)],
    });
    expect(cut).toMatchObject({ text: { state: "not_checked" }, links: { state: "not_checked" }, linkTargets: [] });
    expect(compare("See https://example.com", "See https://t.co/1", { urls: [link("https://t.co/1")] }))
      .toMatchObject({ text: { state: "not_checked" }, links: { state: "not_checked" } });
  });
});

describe("links", () => {
  it("reports where each link goes, also after redirects", () => {
    expect(compare("https://bit.ly/x", "https://t.co/1", {
      urls: [link("https://t.co/1", "https://bit.ly/x", { unwound_url: "https://example.com/launch" })],
    }).linkTargets).toEqual([{ url: "https://bit.ly/x", endsAt: "https://example.com/launch" }]);
  });

  it("is right whichever way X writes accented letters", () => {
    const composed = "https://a.vn/tin/Vi\u1ec7t-Nam?q=\u0111\u1eb9p#\u1edf";
    const forms = [composed, composed.normalize("NFD")].flatMap((url) => [url, encodeURI(url), encodeURI(url).toLowerCase()
      .replace("vi", "Vi").replace("nam", "Nam")]);
    for (const sent of forms) {
      for (const onX of forms) {
        const result = compare(`Xem ${sent} nhé`, "Xem https://t.co/1 nhé", { urls: [link("https://t.co/1", onX)] });
        expect([sent, onX, result.text.state, result.links.state]).toEqual([sent, onX, "right", "right"]);
      }
    }
    for (const other of ["https://a.vn/tin/Viet-Nam?q=\u0111\u1eb9p#\u1edf", composed.replace("tin/", "tin%2F")]) {
      expect(compare(`Xem ${composed}`, "Xem https://t.co/1", { urls: [link("https://t.co/1", other)] }).links.state)
        .toBe("not_right");
    }
  });

  it("doesn't judge an address X shows as plain text", () => {
    const local = compare("Open (http://localhost:3000/a?b=1&c=2).", "Open (http://localhost:3000/a?b=1&amp;c=2).");
    expect(local.text.state).toBe("right");
    expect(local.links).toEqual({
      state: "not_checked",
      detail:
        "X shows http://localhost:3000/a?b=1&c=2 as plain text, not as a link. " +
        "X doesn't make a link of every address, so Signals can't say whether something is wrong.",
    });
    const urls = [link("https://t.co/1", "https://example.com/a")];
    const sent = "http://10.0.0.1/x,https://example.com/a and more";
    expect(compare(sent, "http://10.0.0.1/x,https://t.co/1 and more", { urls }).links).toMatchObject({
      state: "not_checked", detail: expect.stringMatching(/^X shows http:\/\/10\.0\.0\.1\/x as plain text/),
    });
    // The same address in a text with another fault, and next to a link that is really wrong.
    expect(compare("Now http://localhost:3000", "Then http://localhost:3000").links.state).toBe("not_checked");
    expect(compare("http://localhost:3000 https://example.com/b", "http://localhost:3000 https://t.co/1", { urls }).links)
      .toMatchObject({ state: "not_right", detail: expect.stringMatching(/^Not a link on X: https:\/\/example\.com\/b\. On X but/) });
  });

  it("is not right when a link is missing, changed or added", () => {
    for (const onX of ["See", "See https://example.com/abc."]) {
      expect(compare("See https://example.com/a.", onX).links).toEqual({
        state: "not_right", detail: "Not a link on X: https://example.com/a.",
      });
    }
    const changed = compare("See https://example.com/a", "See https://t.co/1", {
      urls: [link("https://t.co/1", "https://example.com/b")],
    });
    expect(changed.links.state).toBe("not_right");
    expect(changed.links.detail).toContain("https://example.com/a");
    expect(changed.links.detail).toContain("https://example.com/b");
    expect(changed.text.state).toBe("not_right");
  });
});

describe("a long text without spaces", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("is searched for a missing link without trying every part of it", () => {
    let parsed = 0;
    vi.stubGlobal("URL", class extends URL {
      constructor(...input: ConstructorParameters<typeof URL>) {
        super(...input);
        parsed++;
      }
    });
    const long = `https://example.com/${"文".repeat(10_000)}`;
    const result = compare(long, `${long} https://t.co/1`, { urls: [link("https://t.co/1", "https://example.com/other")] });
    expect(result).toMatchObject({ text: { state: "not_right" }, links: { state: "not_right" } });
    expect(parsed).toBeLessThan(5_000);
  });

  it("still finds a link in it", () => {
    const filler = "文".repeat(5_000);
    const urls = [link("https://t.co/1", `https://example.com/${"a".repeat(500)}`)];
    expect(compare(`${filler}${urls[0].expanded_url}。${filler}`, `${filler}https://t.co/1。${filler}`, { urls }))
      .toMatchObject({ text: { state: "right" }, links: { state: "right" } });
  });
});

describe("media", () => {
  it("is not right when a file is missing or is of another kind", () => {
    expect(compare({ mediaTypes: ["image/png"] }, "").media).toEqual({
      state: "not_right", detail: "Sent with 1 file, X shows none.",
    });
    expect(compare({ mediaTypes: ["image/png", "image/png"] }, "", { media: [photo()] }).media.state).toBe("not_right");
    expect(compare({ mediaTypes: [] }, "", { media: [photo()] }).media.state).toBe("not_right");
    expect(compare({ mediaTypes: ["video/mp4"] }, "", { media: [photo()] }).media.state).toBe("not_right");
  });

  it("doesn't judge the files of a thread, but does judge a thread without files", () => {
    const thread = (count: number) => ({ mediaTypes: Array(count).fill("image/png"), isThread: true });
    for (const media of [[photo()], [photo(), photo("3_2")], []]) {
      expect(compare(thread(2), "", { media }).media.state).toBe("not_checked");
    }
    expect(compare(thread(2), "", { media: [photo()] }).media.detail).toBe(
      "The thread was sent with 2 files, and X shows 1 file on its first post. " +
      "Signals doesn't know which file belongs to which post."
    );
    expect(compare(thread(0), "").media.state).toBe("right");
    expect(compare(thread(0), "", { media: [photo()] }).media.state).toBe("not_right");
  });

  it("never says that a video plays", () => {
    expect(compare({ mediaTypes: ["video/mp4"] }, "", { media: [{ media_key: "7_1", type: "video" }] }).media).toEqual({
      state: "right", detail: "1 video attached, as sent. What it shows was not compared. Playback was not checked.",
    });
  });

  it("accepts a GIF as a GIF or a picture without letting it hide a missing picture", () => {
    const gif: XMedia = { media_key: "16_1", type: "animated_gif" };
    expect(compare({ mediaTypes: ["image/gif"] }, "", { media: [photo()] }).media.state).toBe("right");
    expect(compare({ mediaTypes: ["image/gif", "image/png"] }, "", { media: [photo(), gif] }).media.state).toBe("right");
    expect(compare({ mediaTypes: ["image/png", "image/png"] }, "", { media: [photo(), gif] }).media.state).toBe("not_right");
  });

  describe("behind a link in the sent text", () => {
    const video = "https://x.com/bob/status/55/video/1";
    const clip: XMedia = { media_key: "7_1", type: "video" };
    const linked = link("https://t.co/1", video, { media_key: "7_1" });

    it("belongs to the linked post, and the link stays", () => {
      expect(compare(`Look ${video}`, "Look https://t.co/1", { urls: [linked], media: [clip] })).toEqual({
        text: { state: "right", detail: "The text on X is the text that was sent." },
        media: { state: "right", detail: "No picture or video, as sent." },
        links: { state: "right", detail: "X has the links that were sent. Signals didn't open them." },
        linkTargets: [{ url: video }],
      });
      const both = { urls: [linked, photoLink], media: [clip, photo()] };
      expect(compare({ text: `Look ${video}`, mediaTypes: ["image/png"] }, "Look https://t.co/1 https://t.co/pic", both))
        .toMatchObject({ text: { state: "right" }, media: { state: "right" }, links: { state: "right" } });
      expect(compare({ text: `Look ${video}`, mediaTypes: ["video/mp4"] }, "Look https://t.co/1", { urls: [linked], media: [clip] }).media)
        .toMatchObject({ state: "not_right", detail: "Sent with 1 file, X shows none." });
    });

    it("is not judged when X doesn't say that it hangs on the link", () => {
      const urls = [link("https://t.co/1", video)];
      expect(compare(`Look ${video}`, "Look https://t.co/1", { urls, media: [clip] })).toMatchObject({
        text: { state: "right" }, media: { state: "not_checked" }, links: { state: "right" },
      });
      expect(compare(`Look ${video}`, "Look https://t.co/1", { urls }).media.state).toBe("right");
      expect(compare({ text: `Look ${video}`, mediaTypes: ["image/png"] }, "Look https://t.co/1", { urls }).media.state)
        .toBe("not_right");
    });

    it("can stand in for a missing file, unless X names the sent ones on its own link", () => {
      const unnamed = link("https://t.co/1", video);
      const both = "Look https://t.co/1 https://t.co/pic";
      const own = (key: string) => link("https://t.co/pic", `https://x.com/brand/status/${ID}/photo/1`, { media_key: key });
      for (const [mediaTypes, media] of [
        [["image/png"], [photo()]], [["video/mp4"], [clip]], [["image/png", "image/png"], [photo(), photo("3_2")]],
      ] as const) {
        const sent = { text: `Look ${video}`, mediaTypes: [...mediaTypes] };
        expect(compare(sent, "Look https://t.co/1", { urls: [unnamed], media: [...media] }).media).toEqual({
          state: "not_checked", detail: expect.stringContaining("so a sent file can still be missing."),
        });
        const named = [unnamed, ...media.map((item) => own(item.media_key))];
        expect(compare(sent, both, { urls: named, media: [...media] }))
          .toMatchObject({ text: { state: "right" }, media: { state: "right" }, links: { state: "right" } });
      }
      // Only one of two files is named, and a file of another kind is wrong either way.
      const two = { text: `Look ${video}`, mediaTypes: ["image/png", "image/png"] };
      expect(compare(two, both, { urls: [unnamed, own("3_1")], media: [photo(), photo("3_2")] }).media.state).toBe("not_checked");
      expect(compare({ text: `Look ${video}`, mediaTypes: ["image/png"] }, "Look https://t.co/1", { urls: [unnamed], media: [clip] }).media.state)
        .toBe("not_right");
    });

    it("is found in a long post too", () => {
      const long = `${"word ".repeat(80)}${video}`;
      expect(compare(long, "word… https://t.co/self", {
        urls: [link("https://t.co/self", `https://x.com/i/web/status/${ID}`), linked], media: [clip],
        tweet: { note_tweet: { text: long.replace(video, "https://t.co/1"), entities: { urls: [link("https://t.co/1", video)] } } },
      })).toMatchObject({ text: { state: "right" }, media: { state: "right" }, links: { state: "right" } });
    });
  });

  it("doesn't judge kinds it can't know", () => {
    expect(compare({ mediaTypes: ["image/png"] }, "", { media: ["3_1"] }).media.state).toBe("not_checked");
    expect(compare({ mediaTypes: [null] }, "", { media: [photo()] }).media.state).toBe("not_checked");
  });
});

it("compares nothing without a copy of what was sent, but still names the links", () => {
  const result = compare(null, "See https://t.co/1", { urls: [link("https://t.co/1", "https://example.com")] });
  expect([result.text.state, result.media.state, result.links.state]).toEqual(Array(3).fill("not_checked"));
  expect(result.linkTargets).toEqual([{ url: "https://example.com" }]);
});
