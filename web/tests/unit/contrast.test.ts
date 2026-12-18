// WCAG AA contrast for every text/background pair the design system uses,
// read straight from tokens.css for both the light (customer, garage) and
// the dark ops theme. A palette tweak that breaks legibility fails here.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const css = readFileSync(path.resolve(here, "../../src/shared/styles/tokens.css"), "utf8");

function block(selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`);
  const body = css.slice(start, css.indexOf("\n}", start));
  const vars: Record<string, string> = {};
  for (const m of body.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})/g)) vars[m[1]] = m[2];
  return vars;
}
const light = block(":root");
const dark = { ...light, ...block(".theme-ops") };

const lum = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
export const ratio = (a: string, b: string) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

const TONES = ["action", "review", "garage", "approved", "paid", "risk", "closed"];
// [text, background, minimum]: 4.5 for body text, 3 for large/bold UI text.
type Pair = [string, string, number];
const pairs = (t: Record<string, string>): Pair[] => ([
  ["ink-950", "paper", 4.5], ["ink-950", "card", 4.5], ["ink-950", "paper-2", 4.5],
  ["ink-600", "paper", 4.5], ["ink-600", "card", 4.5],
  ["ink-500", "paper", 4.5], ["ink-500", "card", 4.5], ["ink-500", "paper-2", 4.5],
  ["marigold-ink", "marigold-soft", 4.5],
  ["danger", "card", 4.5],
  ...TONES.map((tone): Pair => [`tone-${tone}-fg`, `tone-${tone}-bg`, 4.5]),
] satisfies Pair[]).filter(([a, b]) => t[a] && t[b]);

describe.each([["light theme", light], ["ops dark theme", dark]] as const)("%s", (_name, t) => {
  it.each(pairs(t))("%s on %s ≥ %s:1", (fg, bg, min) => {
    expect(ratio(t[fg], t[bg])).toBeGreaterThanOrEqual(min);
  });
});

describe("fixed pairs", () => {
  it("signal button text on marigold ≥ 4.5:1", () => expect(ratio("#1b1200", light.marigold)).toBeGreaterThanOrEqual(4.5));
  it("primary button (paper on ink) ≥ 4.5:1", () => expect(ratio(light.paper, light["ink-950"])).toBeGreaterThanOrEqual(4.5));
  it("garage total bar muted text on ink ≥ 4.5:1", () => expect(ratio(light["ink-300"], light["ink-950"])).toBeGreaterThanOrEqual(4.5));
});
