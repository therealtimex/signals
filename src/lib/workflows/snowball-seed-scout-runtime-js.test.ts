import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "../../../scripts/lib/child-with-limit.mjs";

/**
 * The copy-link harvest runs `scoutExtractPostUrl` inside the browser, not the
 * Python helper next to it. Those two drifted once already — the Python side
 * accepted numeric/photo/group Facebook posts while the evaluated script still
 * only took `/posts/pfbid` — so this exercises the generated script text itself.
 */
const RESOLVE_SCRIPT = join(
  process.cwd(),
  "scripts",
  "snowball-seed-scout",
  "lib",
  "resolve.py",
);

type ScoutWindow = {
  __scoutCopiedLinks: string[];
  __scoutClipboardHooked?: boolean;
  scoutExtractPostUrl: (href: string) => string | null;
};

function generateInitScript(): string {
  const result = spawnSync("python3", [RESOLVE_SCRIPT, "copy-link-init"], {
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(`resolve.py copy-link-init failed: ${result.stderr}`);
  }
  return result.stdout;
}

function generateLinkedInOpenMenuScript(intentKeywords: string[]): string {
  const result = spawnSync(
    "python3",
    [
      RESOLVE_SCRIPT,
      "linkedin-open-menu",
      JSON.stringify({ intentKeywords }),
    ],
    { encoding: "utf8" },
  );
  if (result.status !== 0) {
    throw new Error(`resolve.py linkedin-open-menu failed: ${result.stderr}`);
  }
  return result.stdout;
}

/** Evaluate the real generated script against minimal browser stubs. */
function evaluateInitScript(script: string): ScoutWindow {
  const win = { __scoutCopiedLinks: [] as string[] } as unknown as ScoutWindow;
  const navigatorStub = {
    clipboard: { writeText: async () => undefined },
  };
  const documentStub = {
    body: { dispatchEvent: () => true },
    querySelector: () => null,
    querySelectorAll: () => [] as unknown[],
  };
  const KeyboardEventStub = class {
    constructor(
      public type: string,
      public init?: Record<string, unknown>,
    ) {}
  };

  const run = new Function(
    "window",
    "navigator",
    "document",
    "KeyboardEvent",
    `return ${script}`,
  );
  const ready = run(win, navigatorStub, documentStub, KeyboardEventStub);
  expect(ready).toBe("ready");
  return win;
}

describe("snowball seed scout runtime extractor", () => {
  let scout: ScoutWindow;

  beforeAll(() => {
    scout = evaluateInitScript(generateInitScript());
  });

  it("accepts a pfbid post", () => {
    const url =
      "https://www.facebook.com/saritasym/posts/pfbid0AVUoH55Pnb4cxmX8Gt5yjEYJmuy8cS3cvm8iWRUyLyyuxg5MzDSt5NwNpLY6xpvrl";
    expect(scout.scoutExtractPostUrl(url)).toBe(url);
  });

  it("accepts a numeric post id", () => {
    expect(
      scout.scoutExtractPostUrl("https://www.facebook.com/acme/posts/1234567890"),
    ).toBe("https://www.facebook.com/acme/posts/1234567890");
  });

  it("accepts a photo permalink", () => {
    expect(
      scout.scoutExtractPostUrl("https://www.facebook.com/photo?fbid=987654321&set=a.1"),
    ).toBe("https://www.facebook.com/photo?fbid=987654321");
  });

  it("accepts a group permalink", () => {
    expect(
      scout.scoutExtractPostUrl(
        "https://www.facebook.com/groups/buildinpublic/permalink/556677/",
      ),
    ).toBe("https://www.facebook.com/groups/buildinpublic/permalink/556677");
  });

  it("unwraps an l.facebook.com redirect", () => {
    const inner = encodeURIComponent(
      "https://www.facebook.com/acme/posts/1234567890",
    );
    expect(
      scout.scoutExtractPostUrl(`https://l.facebook.com/l.php?u=${inner}`),
    ).toBe("https://www.facebook.com/acme/posts/1234567890");
  });

  it("rejects a profile or feed URL", () => {
    expect(scout.scoutExtractPostUrl("https://www.facebook.com/acme")).toBeNull();
    expect(scout.scoutExtractPostUrl("https://www.facebook.com/")).toBeNull();
  });

  it("uses LinkedIn's accessible list item as the keyword and marker scope", () => {
    const attributes = new Map<string, string>();
    const post = {
      innerText: "Harvey raised funding led by Lightspeed Ventures",
      setAttribute: (name: string, value: string) => attributes.set(name, value),
    };
    let clicked = false;
    const button = {
      parentElement: { innerText: "Followed by Anh Nguyen" },
      closest: (selector: string) => {
        if (selector === '[role="listitem"]') return post;
        return null;
      },
      click: () => {
        clicked = true;
      },
    };
    const documentStub = {
      querySelectorAll: (selector: string) =>
        selector.includes("button[aria-label") ? [button] : [],
    };
    const script = generateLinkedInOpenMenuScript(["funding"]);
    const run = new Function("document", `return ${script}`);

    expect(run(documentStub)).toBe("opened");
    expect(clicked).toBe(true);
    expect(attributes.get("data-scout-processed")).toBe("1");
    expect(attributes.get("data-scout-active")).toBe("1");
  });
});
