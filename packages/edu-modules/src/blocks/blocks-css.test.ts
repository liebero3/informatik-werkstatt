import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./blocks.css", import.meta.url), "utf8");
const tokens = readFileSync(
  new URL("../../../ui/src/styles/tokens.css", import.meta.url),
  "utf8",
);

const THEMES = [
  { id: "light", minText: 4.5 },
  { id: "dark", minText: 4.5 },
  { id: "hc-light", minText: 7 },
  { id: "hc-dark", minText: 7 },
] as const;

/** Reads the hex variables from the first rule for a theme. */
function readThemeColors(source: string, theme: string): ReadonlyMap<string, string> {
  const start = source.indexOf(`[data-theme="${theme}"] {`);
  const rule = source.slice(start, source.indexOf("}", start));
  return new Map(
    [...rule.matchAll(/(--[\w-]+):\s*(#[0-9a-f]{6})/gi)].map(([, name, hex]) => [name!, hex!]),
  );
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5]
    .map((start) => Number.parseInt(hex.slice(start, start + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}

describe("blocks.css colours", () => {
  it.each(THEMES)("$id: text on blocks and block outlines are easy to see", ({ id, minText }) => {
    const colors = readThemeColors(css, id);
    const surface = readThemeColors(tokens, id).get("--oide-surface")!;
    for (const category of ["motion", "pen_world", "control", "vars"]) {
      const ink = colors.get(`--blk-${category}-ink`)!;
      const fills = [`--blk-${category}`, `--blk-${category}-alt`].flatMap(
        (name) => colors.get(name) ?? [],
      );
      expect(fills.length).toBe(category === "control" ? 2 : 1);
      for (const fill of fills) {
        expect(contrast(ink, fill), `${category}: ${ink} on ${fill}`).toBeGreaterThanOrEqual(
          minText,
        );
      }
      expect(
        contrast(colors.get(`--blk-${category}-edge`)!, surface),
        `${category}: outline on ${surface}`,
      ).toBeGreaterThanOrEqual(3);
    }
  });
});

describe("blocks.css touch targets", () => {
  it("keeps palette buttons at 48 px on every device, not only for coarse pointers (#129)", () => {
    const targets = [...css.matchAll(/--blk-target:\s*([^;]+);/g)].map(([, value]) => value);
    expect(targets).toEqual(["48px"]);
    const start = css.indexOf("  .oide-blocks-palette-btn {");
    expect(start).toBeGreaterThan(-1);
    expect(css.slice(start, css.indexOf("}", start))).toContain("min-height: var(--blk-target);");
  });

  it("takes scrolling away from the finger only on the grips and the angle dial (iOS)", () => {
    const rules = [...css.matchAll(/([^{}]+)\{[^{}]*touch-action:\s*none/g)].map(([, name]) =>
      name!.trim().split(/\s+/).at(-1),
    );
    expect(rules.sort()).toEqual([".oide-blk-dial", ".oide-blk-grip"]);
    const grip = css.slice(css.indexOf("  .oide-blk-grip {"));
    const rule = grip.slice(0, grip.indexOf("}"));
    expect(rule).toContain("width: var(--blk-target);");
    expect(rule).toContain("min-height: var(--blk-target);");
  });

  it("keeps >= 16px font-size on coarse-pointer inputs/selects to prevent iPadOS auto-zoom (#168)", () => {
    const start = css.indexOf("@media (pointer: coarse)");
    expect(start).toBeGreaterThan(-1);
    const openBrace = css.indexOf("{", start);
    let depth = 0;
    let end = openBrace;
    for (let i = openBrace; i < css.length; i += 1) {
      if (css[i] === "{") depth += 1;
      else if (css[i] === "}") {
        depth -= 1;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    const coarseBlock = css.slice(start, end);
    expect(coarseBlock).toContain(".oide-blk-popover input");
    expect(coarseBlock).toContain(".oide-blk-popover select");
    expect(coarseBlock).toContain(".oide-blk-var-manager input");
    expect(coarseBlock).toContain(".oide-blk-var-manager select");
    expect(coarseBlock).toContain("font-size: 16px;");
  });
});
