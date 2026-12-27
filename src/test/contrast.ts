import fs from "node:fs";
import path from "node:path";

/** sRGB channels from 0 to 1. */
export type Rgb = [number, number, number];
export type Mode = "light" | "dark";

const clamp = (value: number) => Math.min(1, Math.max(0, value));
const encode = (v: number) => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
const decode = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);

/** OKLCH to sRGB. A color outside sRGB is cut off per channel, as on an sRGB screen. */
export function oklchToRgb(lightness: number, chroma: number, hue: number): Rgb {
  const a = chroma * Math.cos((hue * Math.PI) / 180);
  const b = chroma * Math.sin((hue * Math.PI) / 180);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ].map((v) => encode(clamp(v))) as Rgb;
}

/** A color with an alpha value, drawn on an opaque one. */
export const over = (color: Rgb, alpha: number, below: Rgb): Rgb =>
  color.map((v, i) => v * alpha + below[i] * (1 - alpha)) as Rgb;

/** WCAG 2 contrast ratio. */
export function contrast(first: Rgb, second: Rgb): number {
  const [a, b] = [first, second].map((color) => {
    const [r, g, bl] = color.map(decode);
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl + 0.05;
  });
  return Math.max(a, b) / Math.min(a, b);
}

// Machado, Oliveira and Fernandes (2009), severity 1.0, for linear RGB.
const VISION = {
  full: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
  protanopia: [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
  deuteranopia: [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.01182, 0.04294, 0.968881]],
};
export type Vision = keyof typeof VISION;

/** Distance of two colors in OKLab, times 100, as seen with the given vision. */
export function distance(first: Rgb, second: Rgb, vision: Vision = "full"): number {
  const [a, b] = [first, second].map((color) => {
    const linear = color.map(decode);
    const [r, g, bl] = VISION[vision].map((row) => clamp(row[0] * linear[0] + row[1] * linear[1] + row[2] * linear[2]));
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * bl);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * bl);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * bl);
    return [
      0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
      1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
      0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
    ];
  });
  return 100 * Math.hypot(...a.map((v, i) => v - b[i]));
}

function declarations(css: string, selector: string): Record<string, string> {
  const start = css.indexOf(`\n${selector} {`);
  if (start < 0) throw new Error(`No ${selector} block in globals.css`);
  const block = css.slice(start, css.indexOf("\n}", start));
  return Object.fromEntries([...block.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
}

const root = process.cwd();
const globals = fs.readFileSync(path.join(root, "src/app/globals.css"), "utf8");
const palette = declarations(
  `\n${fs.readFileSync(path.join(root, "node_modules/tailwindcss/theme.css"), "utf8")}`,
  "@theme default",
);
const theme = declarations(globals, "@theme inline");
const light = declarations(globals, ":root");
const tokens = { light, dark: { ...light, ...declarations(globals, ".dark") } };

/**
 * The color of a Tailwind color name ("chart-1", "green-600", "white"), or null for any other word. A chart color that
 * doesn't exist and a color in another notation than oklch() are errors: otherwise, a test on them would check nothing.
 */
export function colorOf(name: string, mode: Mode): Rgb | null {
  if (name === "white") return [1, 1, 1];
  if (name === "black") return [0, 0, 0];
  let value: string | undefined = theme[`color-${name}`] ?? palette[`color-${name}`];
  if (!value) {
    if (name.startsWith("chart-")) throw new Error(`No color ${name}`);
    return null;
  }
  for (let hops = 0; value?.startsWith("var(--") && hops < 5; hops++) value = tokens[mode][value.slice(6, -1)];
  const match = value?.match(/^oklch\(([\d.]+)(%?) ([\d.]+) ([\d.]+)\)$/);
  if (!match) throw new Error(`Can't read the color ${name}: ${value}`);
  return oklchToRgb(Number(match[1]) / (match[2] ? 100 : 1), Number(match[3]), Number(match[4]));
}

export type Paint = { name: string; color: Rgb; alpha: number };

/** The text and background color that a class list sets in one mode. Other variants, such as hover, are left out. */
export function paintsOf(classes: string, mode: Mode): { text?: Paint; bg?: Paint } {
  const found: { text?: Paint; bg?: Paint } = {};
  for (const prefix of mode === "dark" ? ["", "dark:"] : [""]) {
    for (const word of classes.split(/\s+/)) {
      if (!word.startsWith(prefix)) continue;
      const match = word.slice(prefix.length).match(/^(text|bg)-([a-z][\w-]*)(?:\/(?:(\d+)|\[([\d.]+)\]))?$/);
      const color = match && colorOf(match[2], mode);
      if (!color) continue;
      const alpha = match[3] ? Number(match[3]) / 100 : match[4] ? Number(match[4]) : 1;
      found[match[1] as "text" | "bg"] = { name: match[2], color, alpha };
    }
  }
  return found;
}

/** Contrast of a class list's text with its own background, on the surface with the lowest result. */
export function textContrast(classes: string, mode: Mode, surfaces: string[]): number | null {
  const { text, bg } = paintsOf(classes, mode);
  if (!text) return null;
  return Math.min(
    ...surfaces.map((surface) => {
      const below = colorOf(surface, mode)!;
      const behind = bg ? over(bg.color, bg.alpha, below) : below;
      return contrast(over(text.color, text.alpha, behind), behind);
    }),
  );
}
