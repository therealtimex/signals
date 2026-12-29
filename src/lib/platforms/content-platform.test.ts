import { describe, expect, it } from "vitest";
import { PLATFORMS } from "@/lib/db/platforms";
import {
  buildPlatformPostUrl,
  extractLinkSourceFromPlatformData,
  extractPlatformPostId,
  getEngagementMetrics,
  getPlatformLabel,
  parseEngagementSnapshot,
  platformFromPlatformUrl,
  resolveContentPlatform,
  resolveContentPostUrl,
} from "@/lib/platforms/content-platform";

describe("platformFromPlatformUrl", () => {
  it("maps known post hosts to platforms", () => {
    expect(platformFromPlatformUrl("https://x.com/i/status/1")).toBe("x");
    expect(platformFromPlatformUrl("https://twitter.com/acme/status/1")).toBe("x");
    expect(platformFromPlatformUrl("https://www.linkedin.com/feed/update/urn:li:share:1")).toBe(
      "linkedin"
    );
    expect(platformFromPlatformUrl("https://www.facebook.com/acme/posts/1")).toBe("facebook");
  });

  it("returns null for unknown or missing hosts", () => {
    expect(platformFromPlatformUrl("https://example.com/post/1")).toBeNull();
    expect(platformFromPlatformUrl(null)).toBeNull();
  });

  it.each(["https://lnkd.in/p/dProbe", "http://LNKD.in/eProbe?trk=1", "lnkd.in/p/dProbe"])(
    "counts the LinkedIn short link %j as LinkedIn (#817)",
    (url) => expect(platformFromPlatformUrl(url)).toBe("linkedin"),
  );

  it.each([
    "https://notlnkd.in/p/1", "https://lnkd.info/p/1", "https://lnkd.in.example.com/p/1", "https://go.lnkd.in/p/1",
    "https://example.com/?to=https://lnkd.in/p/1", "https://notlinkedin.com/posts/1", "example.com/linkedin.com/1",
  ])("doesn't count %j as LinkedIn (#817)", (url) => expect(platformFromPlatformUrl(url)).toBeNull());

  it.each(["", "   ", "https://", "https://lnkd in/p/1", "not an address about lnkd.in", "mailto:ada@linkedin.com"])(
    "gives no platform for %j, which is no web address (#817)",
    (url) => expect(platformFromPlatformUrl(url)).toBeNull(),
  );

  it("still reads an address that was stored without https://", () => {
    expect(platformFromPlatformUrl("www.linkedin.com/feed/update/urn:li:share:1")).toBe("linkedin");
    expect(platformFromPlatformUrl(" x.com/acme/status/1 ")).toBe("x");
    expect(platformFromPlatformUrl("linkedin.com:443/posts/1")).toBe("linkedin");
    expect(platformFromPlatformUrl("x.com:443")).toBe("x");
  });
});

describe("extractLinkSourceFromPlatformData", () => {
  it("extracts platformUrl and platformPostId from JSON string", () => {
    expect(
      extractLinkSourceFromPlatformData(
        JSON.stringify({
          platformUrl: "https://x.com/trung_rta/status/2090604150715506906",
          platformPostId: "2090604150715506906",
        })
      )
    ).toEqual({
      platformUrl: "https://x.com/trung_rta/status/2090604150715506906",
      platformPostId: "2090604150715506906",
    });
  });

  it("extracts aliases tweetUrl, url, tweetId, and postId", () => {
    expect(
      extractLinkSourceFromPlatformData(
        JSON.stringify({
          tweetUrl: "https://x.com/user/status/123",
          tweetId: "123",
        })
      )
    ).toEqual({
      platformUrl: "https://x.com/user/status/123",
      platformPostId: "123",
    });

    expect(
      extractLinkSourceFromPlatformData({
        url: "https://x.com/user/status/456",
        postId: 456,
      })
    ).toEqual({
      platformUrl: "https://x.com/user/status/456",
      platformPostId: "456",
    });
  });

  it("returns null for null, empty or non-matching platformData", () => {
    expect(extractLinkSourceFromPlatformData(null)).toBeNull();
    expect(extractLinkSourceFromPlatformData("")).toBeNull();
    expect(extractLinkSourceFromPlatformData("{}")).toBeNull();
    expect(extractLinkSourceFromPlatformData("invalid json")).toBeNull();
  });
});

describe("extractPlatformPostId", () => {
  it("prefers platformPostId on source", () => {
    expect(
      extractPlatformPostId({
        platformPostId: "111",
        platformData: JSON.stringify({ platformPostId: "222" }),
      })
    ).toBe("111");
  });

  it("falls back to platformData post id", () => {
    expect(
      extractPlatformPostId({
        platformData: JSON.stringify({ tweetId: "333" }),
      })
    ).toBe("333");
  });

  it("returns null when no post id exists", () => {
    expect(extractPlatformPostId(null)).toBeNull();
    expect(extractPlatformPostId({})).toBeNull();
  });
});

describe("resolveContentPlatform", () => {
  it("prefers the account the post was published through", () => {
    const platform = resolveContentPlatform(
      { platformTarget: "x", post: { platformUrl: "https://x.com/i/status/1" } },
      "linkedin"
    );
    expect(platform).toBe("linkedin");
  });

  it("prefers the permalink host over a multi-platform draft target", () => {
    const platform = resolveContentPlatform({
      platformTarget: "x,linkedin",
      post: { platformUrl: "https://www.linkedin.com/feed/update/urn:li:share:1" },
    });
    expect(platform).toBe("linkedin");
  });

  it("resolves platform from platformData platformUrl when post is absent", () => {
    expect(
      resolveContentPlatform({
        platformTarget: "x,linkedin",
        platformData: JSON.stringify({
          platformUrl: "https://www.linkedin.com/feed/update/urn:li:share:1",
        }),
      })
    ).toBe("linkedin");
  });

  it("reads LinkedIn from the short link of a post (#817)", () => {
    expect(resolveContentPlatform({ platformTarget: "x,linkedin", post: { platformUrl: "https://lnkd.in/p/dProbe" } }))
      .toBe("linkedin");
  });

  it("falls back to the first draft target when there is no post", () => {
    expect(resolveContentPlatform({ platformTarget: " LinkedIn , x " })).toBe("linkedin");
  });

  it("returns null when nothing identifies the platform", () => {
    expect(resolveContentPlatform({ platformTarget: null, post: null })).toBeNull();
  });

  it("passes unrecognized targets through", () => {
    expect(resolveContentPlatform({ platformTarget: "mastodon" })).toBe("mastodon");
  });
});

describe("resolveContentPostUrl", () => {
  it("returns the stored URL when present", () => {
    expect(
      resolveContentPostUrl("x", {
        platformUrl: "https://x.com/acme/status/1",
        platformPostId: "1",
      })
    ).toBe("https://x.com/acme/status/1");
  });

  it("derives canonical URLs from platformPostId when platformUrl is missing", () => {
    expect(resolveContentPostUrl("x", { platformPostId: "123" })).toBe(
      "https://x.com/i/status/123"
    );
    expect(resolveContentPostUrl("linkedin", { platformPostId: "456" })).toBe(
      "https://www.linkedin.com/feed/update/urn:li:activity:456"
    );
    expect(resolveContentPostUrl("facebook", { platformPostId: "789" })).toBe(
      "https://www.facebook.com/789"
    );
    expect(
      resolveContentPostUrl("facebook", {
        platformPostId: "https://www.facebook.com/acme/posts/789",
      })
    ).toBe("https://www.facebook.com/acme/posts/789");
  });

  it("resolves platformUrl and derives URLs from platformData", () => {
    expect(
      resolveContentPostUrl("x", {
        platformData: JSON.stringify({
          platformUrl: "https://x.com/trung_rta/status/2090604150715506906",
          platformPostId: "2090604150715506906",
        }),
      })
    ).toBe("https://x.com/trung_rta/status/2090604150715506906");

    expect(
      resolveContentPostUrl("x", {
        platformData: JSON.stringify({
          tweetId: "2090604150715506906",
        }),
      })
    ).toBe("https://x.com/i/status/2090604150715506906");
  });

  // Anything but a full http(s) address.
  const notWeb = [
    "ftp://example.com/post",
    " FTP://example.com/post",
    "tel:+15550100",
    "data:text/plain,hello",
    "file:///tmp/post.txt",
    "mailto:someone@example.com",
    "x.com/acme/status/1",
    "/dashboard/settings",
    "https:settings",
    "https://",
  ];

  it.each(notWeb)("offers no link for %j", (address) => {
    expect(resolveContentPostUrl("x", { platformUrl: address })).toBeNull();
    expect(resolveContentPostUrl("x", { platformData: JSON.stringify({ platformUrl: address }) })).toBeNull();
    expect(resolveContentPostUrl("facebook", { platformPostId: `http-app:${address}` })).toBeNull();
  });

  it.each(notWeb)("goes on without %j to the next source", (platformUrl) => {
    expect(resolveContentPostUrl("x", { platformUrl, platformPostId: "123" })).toBe("https://x.com/i/status/123");
    expect(
      resolveContentPostUrl("x", {
        platformUrl,
        platformData: JSON.stringify({ platformUrl, tweetUrl: "https://x.com/acme/status/5" }),
      })
    ).toBe("https://x.com/acme/status/5");
    expect(
      resolveContentPostUrl("x", { platformData: JSON.stringify({ platformUrl, tweetId: "123" }) })
    ).toBe("https://x.com/i/status/123");
  });

  it("keeps http and https addresses as they are stored", () => {
    for (const address of ["http://localhost:8080/post?id=1#top", "HTTPS://X.com/acme/status/1"]) {
      expect(resolveContentPostUrl("x", { platformUrl: ` ${address} ` })).toBe(address);
    }
  });

  it("returns null when nothing can be resolved", () => {
    expect(resolveContentPostUrl("x", null)).toBeNull();
    expect(resolveContentPostUrl("x", {})).toBeNull();
    expect(resolveContentPostUrl("gmail", { platformPostId: "789" })).toBeNull();
  });
});

describe("buildPlatformPostUrl", () => {
  it("builds known platform permalinks", () => {
    expect(buildPlatformPostUrl("x", "42")).toBe("https://x.com/i/status/42");
    expect(buildPlatformPostUrl("linkedin", "99")).toBe(
      "https://www.linkedin.com/feed/update/urn:li:activity:99"
    );
    expect(buildPlatformPostUrl("facebook", "slug.post")).toBe(
      "https://www.facebook.com/slug.post"
    );
    expect(buildPlatformPostUrl("facebook", "https://www.facebook.com/acme/posts/1")).toBe(
      "https://www.facebook.com/acme/posts/1"
    );
  });
});

describe("getPlatformLabel", () => {
  it("uses the short platform label", () => {
    expect(getPlatformLabel("x")).toBe("X");
    expect(getPlatformLabel("linkedin")).toBe("LinkedIn");
    expect(getPlatformLabel("facebook")).toBe("Facebook");
  });

  it("falls back to the raw value, then to a generic noun", () => {
    expect(getPlatformLabel("mastodon")).toBe("mastodon");
    expect(getPlatformLabel(null)).toBe("Platform");
  });

  it("names every registered platform instead of echoing its id", () => {
    for (const platform of PLATFORMS) {
      expect(getPlatformLabel(platform)).not.toBe(platform);
    }
  });
});

describe("parseEngagementSnapshot", () => {
  it("parses object snapshots and rejects everything else", () => {
    expect(parseEngagementSnapshot('{"likes":3}')).toEqual({ likes: 3 });
    expect(parseEngagementSnapshot("not json")).toBeNull();
    expect(parseEngagementSnapshot("42")).toBeNull();
    expect(parseEngagementSnapshot(null)).toBeNull();
  });
});

describe("getEngagementMetrics", () => {
  const snapshot = { likes: 5, replies: 2, retweets: 1, quotes: 4, comments: 7, shares: 3 };

  it("shows X counters for X content", () => {
    expect(getEngagementMetrics("x", snapshot).map((m) => m.label)).toEqual([
      "Likes",
      "Replies",
      "Retweets",
      "Quotes",
    ]);
  });

  it("shows shares instead of retweets for other social platforms", () => {
    for (const platform of ["linkedin", "facebook", "instagram", "threads"]) {
      expect(getEngagementMetrics(platform, snapshot).map((m) => m.label)).toEqual([
        "Likes",
        "Comments",
        "Shares",
      ]);
    }
  });

  it("gives null for declared counters the snapshot is missing", () => {
    expect(getEngagementMetrics("x", { likes: 5 })).toEqual([
      { key: "likes", label: "Likes", value: 5 },
      { key: "replies", label: "Replies", value: null },
      { key: "retweets", label: "Retweets", value: null },
      { key: "quotes", label: "Quotes", value: null },
    ]);
  });

  it("reports nothing for gmail or a missing snapshot", () => {
    expect(getEngagementMetrics("gmail", snapshot)).toEqual([]);
    expect(getEngagementMetrics("x", null)).toEqual([]);
  });

  it("falls back to the counters an unknown platform actually recorded", () => {
    expect(getEngagementMetrics("mastodon", { likes: 5, shares: 3 }).map((m) => m.key)).toEqual([
      "likes",
      "shares",
    ]);
    expect(getEngagementMetrics(null, { impressions: 9 })).toEqual([]);
  });
});
