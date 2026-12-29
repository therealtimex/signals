import { describe, expect, it } from "vitest";
import { buildNetworkSnowballTemplateConfig } from "@/lib/workflows/network-snowball";
import { buildWritingTemplateConfig } from "@/lib/workflows/signals-writing";
import { buildSeparateThreadName, describeRunScope } from "@/lib/workflows/run-scope";

const snowball = (seedType: string, seedValue: string) => ({
  ...buildNetworkSnowballTemplateConfig(),
  seedType,
  seedValue,
});

describe("describeRunScope (#556)", () => {
  it.each([
    [snowball("source_url", "https://www.linkedin.com/posts/jane-doe-123?x=secret"), "link on linkedin.com"],
    [snowball("source_url", "https://de.linkedin.com/in/jane-doe"), "link on linkedin.com"],
    [snowball("source_url", "https://jane-doe-portfolio.com/about"), "link"],
    [snowball("source_url", "https://notlinkedin.com/jane-doe"), "link"],
    [snowball("source_url", ""), null],
    [snowball("contact_id", "contact-of-jane"), "1 contact"],
    [snowball("org_id", "org-1"), "1 company"],
    [snowball("topic_search", "Jane Doe layoffs"), "topic search"],
    [{ targetContactIds: ["a", "b", "a", " "] }, "2 contacts"],
    [{ targetContactIds: ["a"], contactIds: ["b", "c"] }, "1 contact"],
    [{ targetContactIds: [] }, null],
    [{ targetContactIds: "contact-of-jane" }, null],
    [{ targetContactIds: [7, null, { id: "a" }] }, null],
    [{ targetContactId: "a" }, "1 contact"],
    [{ targetContactId: " " }, null],
    [{ targetContactId: ["a", "b"] }, null],
    [{ targetContactId: 7 }, null],
    [{ ...snowball("source_url", ""), targetContactIds: ["a", "b"] }, "2 contacts"],
    [{ ...snowball("contact_id", ""), targetContactIds: ["a", "b"] }, "2 contacts"],
    [snowball("topic_search", ""), null],
    [buildWritingTemplateConfig({ launchId: "launch-of-jane" }), "1 launch"],
    [buildWritingTemplateConfig(), null],
    [{ contactIds: ["a", "b", "a", " "] }, "2 contacts"],
    [{ selectedContactIds: ["a", "b"] }, "2 contacts"],
    [{ contactId: "a" }, "1 contact"],
    [{ orgId: "o" }, "1 company"],
    [{ organizationId: "o" }, "1 company"],
    [{ orgId: " ", organizationId: " " }, null],
    [{ contactIds: [], contactName: "Jane Doe" }, null],
    [{}, null],
  ])("%j -> %s", (config, scope) => {
    expect(describeRunScope(config)).toBe(scope);
  });

  it("names a separate conversation without a person's name or a full link", () => {
    const name = buildSeparateThreadName(
      "Network Snowball",
      snowball("source_url", "https://www.linkedin.com/posts/jane-doe-123"),
      new Date(2026, 11, 26, 9, 5),
    );
    expect(name).toBe("Network Snowball: link on linkedin.com, 26 Dec 09:05");
  });
});
