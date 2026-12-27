import fs from "node:fs";
import path from "node:path";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { EnrichmentScoreBadge } from "@/components/enrichment-score-badge";
import { FunnelStageBadge } from "@/components/funnel-stage-badge";
import { PlatformConnectionCard, type ConnectionStatus } from "@/components/platform-connection-card";
import { PriorityBadge } from "@/components/priority-badge";
import { RelationshipGoalBadge } from "@/components/relationship-goal-badge";
import { RELATIONSHIP_GOAL_ENUM } from "@/lib/relationship-goals";
import { colorOf, contrast, distance, paintsOf, textContrast, type Mode } from "@/test/contrast";

// WCAG 2, level AA: 4.5 for text of normal size (1.4.3), 3 for graphics (1.4.11).
const TEXT = 4.5;
const GRAPHIC = 3;
const MODES: Mode[] = ["light", "dark"];
const SURFACES = ["card", "background"];

function badgeClasses(element: ReactElement): string {
  const match = renderToStaticMarkup(element).match(/data-slot="badge"[^>]*?class="([^"]*)"/);
  if (!match) throw new Error("No badge in the markup");
  return match[1];
}

const STAGES = ["prospect", "engaged", "qualified", "opportunity", "customer", "advocate"];
const badges: [string, ReactElement][] = [
  ...STAGES.map((stage): [string, ReactElement] => [`funnel ${stage}`, createElement(FunnelStageBadge, { stage })]),
  ...["low", "medium", "high", "urgent"].map((priority): [string, ReactElement] => [
    `priority ${priority}`,
    createElement(PriorityBadge, { priority }),
  ]),
  ...[90, 70, 50, 30, 10].map((score): [string, ReactElement] => [
    `score ${score}`,
    createElement(EnrichmentScoreBadge, { score }),
  ]),
  ...RELATIONSHIP_GOAL_ENUM.map((goal): [string, ReactElement] => [
    `goal ${goal}`,
    createElement(RelationshipGoalBadge, { goal }),
  ]),
  ...(["connected", "needs_reauth", "disconnected", "coming_soon"] as ConnectionStatus[]).map(
    (status): [string, ReactElement] => [
      `platform ${status}`,
      createElement(PlatformConnectionCard, { platform: "x", displayName: "X", status }),
    ],
  ),
];

describe.each(MODES)("colors in %s mode", (mode) => {
  it.each(badges)("the text of the badge %s can be read", (_name, element) => {
    const classes = badgeClasses(element);
    expect(paintsOf(classes, mode)).toMatchObject({ text: {}, bg: {} });
    expect(textContrast(classes, mode, SURFACES)).toBeGreaterThanOrEqual(TEXT);
  });

  it.each([1, 2, 3, 4, 5])("chart-ink-%i can be read on its wash, also in a selected row", (n) => {
    const classes = `bg-chart-${n}/15 text-chart-ink-${n}`;
    expect(paintsOf(classes, mode).text?.name).toBe(`chart-ink-${n}`);
    expect(textContrast(classes, mode, [...SURFACES, "muted"])).toBeGreaterThanOrEqual(TEXT);
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8])("chart-%i stands out from the card and the page", (n) => {
    for (const surface of SURFACES) {
      expect(contrast(colorOf(`chart-${n}`, mode)!, colorOf(surface, mode)!)).toBeGreaterThanOrEqual(GRAPHIC);
    }
  });

  it("neighbouring chart colors differ, also with a red-green weakness", () => {
    // In dark mode, 2-3 and 3-4 are closer.
    const [full, weak] = mode === "light" ? [15, 8] : [13, 6];
    for (let n = 1; n <= 8; n++) {
      const next = (n % 8) + 1;
      const pair = [colorOf(`chart-${n}`, mode)!, colorOf(`chart-${next}`, mode)!] as const;
      expect(distance(...pair), `${n}-${next}`).toBeGreaterThanOrEqual(full);
      expect(distance(...pair, "protanopia"), `${n}-${next} protanopia`).toBeGreaterThanOrEqual(weak);
      expect(distance(...pair, "deuteranopia"), `${n}-${next} deuteranopia`).toBeGreaterThanOrEqual(weak);
    }
  });
});

it.each(MODES)("neighbouring stages of the pipeline bar differ in %s mode, also with a red-green weakness", (mode) => {
  const bar = ["chart-1", "chart-2", "chart-5", "chart-3", "chart-4", "primary"].map((name) => colorOf(name, mode)!);
  for (let i = 1; i < bar.length; i++) {
    for (const vision of ["full", "protanopia", "deuteranopia"] as const) {
      expect(distance(bar[i - 1], bar[i], vision), `${STAGES[i - 1]}-${STAGES[i]} ${vision}`).toBeGreaterThanOrEqual(8);
    }
  }
});

// The class lists in the source. Logos keep the colors of their brands (specs/04-frontend-design.md).
const LOGOS = ["platform-mark.tsx", "platform-badge.tsx"];
const RAW = /^(red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d+$/;

type ClassList = { place: string; classes: string; onHtml: boolean };

/** Whether the string is in an attribute of an HTML element such as span, and not of a component such as an icon. */
function isOnHtml(node: ts.Node): boolean {
  for (let at = node.parent; at; at = at.parent) {
    if (ts.isJsxAttribute(at)) return /^[a-z]/.test(at.parent.parent.tagName.getText());
  }
  return false;
}

function classLists(): ClassList[] {
  const found: ClassList[] = [];
  for (const name of fs.readdirSync("src", { recursive: true, encoding: "utf8" })) {
    if (!/\.tsx?$/.test(name) || /\.test\.tsx?$/.test(name) || LOGOS.includes(path.basename(name))) continue;
    const text = fs.readFileSync(path.join("src", name), "utf8");
    if (!/\b(text|bg)-[a-z]/.test(text)) continue;
    const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const visit = (node: ts.Node) => {
      if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) {
        const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        if (/(^|\s|:)(text|bg)-[a-z]/.test(node.text)) {
          found.push({ place: `${name}:${line}`, classes: node.text, onHtml: isOnHtml(node) });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found;
}

/**
 * A class list is read by itself: text and background that come from two places are not put together. A list with
 * the size of an icon, and without a size, weight or side padding for text, counts as a graphic. So does one with
 * nothing but a color that isn't written on an HTML element, such as the color of a step type. Every other one counts
 * as text.
 */
function tooWeak({ classes, onHtml }: ClassList, mode: Mode): string | null {
  const { text, bg } = paintsOf(classes, mode);
  if (!text || !(bg || RAW.test(text.name) || text.name.startsWith("chart-"))) return null;
  const icon = /(^|\s)(h|size)-[\d.]+(\s|$)/.test(classes) && !/(^|\s)(px-|font-|text-(xs|sm|base|lg|\d?xl|\[))/.test(classes);
  const onlyColor = classes.trim().split(/\s+/).every((word) => /^(dark:)?text-/.test(word));
  const ratio = textContrast(classes, mode, SURFACES)!;
  return ratio < (icon || (onlyColor && !onHtml) ? GRAPHIC : TEXT) ? `${mode} ${ratio.toFixed(2)}` : null;
}

it("no class list sets a chart color, a raw palette color or a text on its own background too weak to see", () => {
  const lists = classLists();
  expect(lists.length).toBeGreaterThan(500);
  const weak = lists.flatMap((list) =>
    MODES.flatMap((mode) => {
      const result = tooWeak(list, mode);
      return result ? [`${list.place} ${result} ${list.classes}`] : [];
    }),
  );
  expect(weak.join("\n")).toBe("");
});
