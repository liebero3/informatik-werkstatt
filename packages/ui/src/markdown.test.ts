import { describe, expect, it } from "vitest";
import {
  parseInlineMarkdown,
  parseSafeMarkdown,
  sanitizeLinkUrl,
} from "./markdown.js";

describe("SafeMarkdown parser & XSS protection", () => {
  it("parses headings, paragraphs, inline styles, lists, and fenced code blocks", () => {
    const md = [
      "# Titel",
      "## Untertitel",
      "### Abschnitt",
      "",
      "Ein **fetter** und *kursiver* Text mit `code()` und [Link](https://example.org/docs).",
      "",
      "- Punkt 1",
      "- Punkt 2",
      "",
      "1. Schritt eins",
      "2. Schritt zwei",
      "",
      "```java",
      "System.out.println(42);",
      "```",
    ].join("\n");

    const blocks = parseSafeMarkdown(md);
    expect(blocks[0]).toEqual({
      type: "heading",
      level: 1,
      children: [{ type: "text", value: "Titel" }],
    });
    expect(blocks[1]).toEqual({
      type: "heading",
      level: 2,
      children: [{ type: "text", value: "Untertitel" }],
    });
    expect(blocks[2]).toEqual({
      type: "heading",
      level: 3,
      children: [{ type: "text", value: "Abschnitt" }],
    });
    expect(blocks[3]?.type).toBe("paragraph");
    expect(blocks[4]).toEqual({
      type: "list",
      ordered: false,
      items: [
        [{ type: "text", value: "Punkt 1" }],
        [{ type: "text", value: "Punkt 2" }],
      ],
    });
    expect(blocks[5]).toEqual({
      type: "list",
      ordered: true,
      items: [
        [{ type: "text", value: "Schritt eins" }],
        [{ type: "text", value: "Schritt zwei" }],
      ],
    });
    expect(blocks[6]).toEqual({
      type: "code_block",
      language: "java",
      code: "System.out.println(42);",
    });
  });

  it("strictly allows only https:, http:, and mailto: URLs", () => {
    expect(sanitizeLinkUrl("https://luisen-gym.de/info")).toBe("https://luisen-gym.de/info");
    expect(sanitizeLinkUrl("http://localhost:3000")).toBe("http://localhost:3000/");
    expect(sanitizeLinkUrl("mailto:lehrkraft@example.org")).toBe("mailto:lehrkraft@example.org");

    expect(sanitizeLinkUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeLinkUrl("JAVASCRIPT:alert(1)")).toBeNull();
    expect(sanitizeLinkUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(sanitizeLinkUrl("vbscript:msgbox(1)")).toBeNull();
    expect(sanitizeLinkUrl("java\nscript:alert(1)")).toBeNull();
    expect(sanitizeLinkUrl("   ")).toBeNull();
  });

  it("neutralizes dangerous links and never passes through raw HTML tags", () => {
    const xss =
      'Test <script>alert("xss")</script> [click](javascript:alert(1)) [data](data:text/html;base64,PHNjcmlwdD4=)';
    const nodes = parseInlineMarkdown(xss);

    // No link nodes may be emitted for disallowed schemes
    expect(nodes.some((n) => n.type === "link")).toBe(false);

    // Raw HTML remains strictly a literal text node (escaped by Preact on render)
    const combinedText = nodes
      .map((n) => (n.type === "text" ? n.value : ""))
      .join("");
    expect(combinedText).toContain('<script>alert("xss")</script>');
    expect(combinedText).toContain("click");
    expect(combinedText).toContain("data");
  });
});
