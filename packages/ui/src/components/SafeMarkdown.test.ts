import { describe, expect, it } from "vitest";
import { SafeInlineMarkdown, SafeMarkdown } from "./SafeMarkdown.js";

/** Serializes the rendered element tree; enough for components without hooks. */
function toHtml(node: unknown): string {
  if (Array.isArray(node)) {
    return node.map(toHtml).join("");
  }
  if (node === null || typeof node !== "object") {
    return String(node ?? "");
  }
  const { type, props } = node as { type: string; props: Record<string, unknown> };
  const start = props["start"] === undefined ? "" : ` start=${String(props["start"])}`;
  return `<${type}${start}>${toHtml(props["children"])}</${type}>`;
}

describe("SafeMarkdown", () => {
  it("renders the start number of a continued list", () => {
    const markdown = "1. Eins\n```\ncode\n```\n2. Zwei\n   - a\n\n3. Drei";
    expect(toHtml(SafeMarkdown({ markdown }))).toBe(
      "<div><ol><li>Eins</li></ol><pre><code>code</code></pre>" +
        "<ol start=2><li>Zwei<ul><li>a</li></ul></li><li>Drei</li></ol></div>",
    );
  });

  it("renders quotes as blockquote", () => {
    expect(toHtml(SafeMarkdown({ markdown: "> **Freie Werkstatt:** Text" }))).toBe(
      "<div><blockquote><p><strong>Freie Werkstatt:</strong> Text</p></blockquote></div>",
    );
  });

  it("renders inline text without a surrounding paragraph", () => {
    expect(toHtml(SafeInlineMarkdown({ markdown: "Zweig bei `x >= 50`?" }))).toBe(
      "<span>Zweig bei <code>x >= 50</code>?</span>",
    );
  });
});
