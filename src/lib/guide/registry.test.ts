import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { GuideIndexClient } from "@/app/dashboard/guide/guide-index-client";
import { GuideMarkdown } from "@/components/guide-markdown";
import { getGuideContent } from "@/lib/guide/loader";
import { filenameToSlug, getAllGuideMetas } from "@/lib/guide/registry";

const guides = getAllGuideMetas();
const slugs = guides.map((guide) => guide.slug);
const guideLinks = (html: string) => [...html.matchAll(/href="\/dashboard\/guide\/([^"]+)"/g)].map((match) => match[1]);

describe("guide registry", () => {
  it("lists AI Personas as the last chapter, with its file and its own icon", () => {
    expect(guides.at(-1)).toMatchObject({ slug: "ai-personas", order: 6, title: "AI Personas" });
    expect(getGuideContent("ai-personas")?.content).toMatch(/^# AI Personas\n/);

    const html = renderToStaticMarkup(createElement(GuideIndexClient, { guides }));
    expect(guideLinks(html)).toEqual(slugs);
    expect(html).toContain("lucide-user-round-search");
  });

  it("numbers the chapters from 1 without a gap, each with a unique slug that its links resolve to", () => {
    expect(guides.map((guide) => guide.order)).toEqual(guides.map((_, index) => index + 1));
    expect(new Set(slugs).size).toBe(slugs.length);
    for (const guide of guides) expect(filenameToSlug(guide.filename)).toBe(guide.slug);
  });

  it("names the same chapters, in the same order, in guide/index.md", () => {
    const index = readFileSync(join(process.cwd(), "guide", "index.md"), "utf8");
    const rows = [...index.matchAll(/^\| (\d+) \| \[([^\]]+)\]\(([^)]+)\) \| (.+) \|$/gm)].map(
      ([, order, title, filename, description]) => ({ order: Number(order), title, filename, description }),
    );
    expect(rows).toEqual(
      guides.map(({ order, title, filename, description }) => ({ order, title, filename, description })),
    );
  });

  it.each(slugs)("%s links only to chapters and images that exist", (slug) => {
    const { content } = getGuideContent(slug)!;
    const html = renderToStaticMarkup(createElement(GuideMarkdown, { content }));
    for (const target of guideLinks(html)) expect(slugs).toContain(target);
    for (const [, image] of html.matchAll(/src="\/api\/guide\/assets\/([^"]+)"/g)) {
      expect(existsSync(join(process.cwd(), "guide", "assets", image!)), image).toBe(true);
    }
  });
});
