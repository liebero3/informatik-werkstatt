/**
 * Pure, clean-room Markdown AST parser for `<SafeMarkdown>`.
 * Zero `innerHTML`, zero raw HTML passthrough, strict URL protocol allowlist.
 */

export type MarkdownInlineNode =
  | { readonly type: "text"; readonly value: string }
  | { readonly type: "bold"; readonly children: readonly MarkdownInlineNode[] }
  | { readonly type: "italic"; readonly children: readonly MarkdownInlineNode[] }
  | { readonly type: "code"; readonly value: string }
  | { readonly type: "link"; readonly href: string; readonly children: readonly MarkdownInlineNode[] };

export type MarkdownBlockNode =
  | { readonly type: "heading"; readonly level: 1 | 2 | 3; readonly children: readonly MarkdownInlineNode[] }
  | { readonly type: "paragraph"; readonly children: readonly MarkdownInlineNode[] }
  | { readonly type: "code_block"; readonly language: string; readonly code: string }
  | { readonly type: "list"; readonly ordered: boolean; readonly items: readonly (readonly MarkdownInlineNode[])[] };

const ALLOWED_LINK_PROTOCOLS = new Set(["https:", "http:", "mailto:"]);

/**
 * Strictly validates a link URL against the safe protocol allowlist (`https:`, `http:`, `mailto:`).
 * Rejects `javascript:`, `data:`, `vbscript:`, control characters, and malformed URLs.
 */
export function sanitizeLinkUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return null;
  }

  // Reject any ASCII control characters or whitespace embedded inside protocol/URL.
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return null;
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (!ALLOWED_LINK_PROTOCOLS.has(parsed.protocol.toLowerCase())) {
    return null;
  }

  return parsed.href;
}

/**
 * Parses inline formatting (`**bold**`, `*italic*`, `` `code` ``, `[text](url)`).
 * Unmatched delimiters and raw HTML tags remain literal text nodes.
 */
export function parseInlineMarkdown(input: string): MarkdownInlineNode[] {
  const nodes: MarkdownInlineNode[] = [];
  let textBuf = "";
  let i = 0;

  const flushText = (): void => {
    if (textBuf.length > 0) {
      nodes.push({ type: "text", value: textBuf });
      textBuf = "";
    }
  };

  while (i < input.length) {
    const ch = input[i];

    // Inline code: `code`
    if (ch === "`") {
      const end = input.indexOf("`", i + 1);
      if (end !== -1 && end > i + 1) {
        flushText();
        nodes.push({ type: "code", value: input.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }

    // Bold: **text**
    if (ch === "*" && input[i + 1] === "*") {
      const end = input.indexOf("**", i + 2);
      if (end !== -1 && end > i + 2) {
        flushText();
        nodes.push({
          type: "bold",
          children: parseInlineMarkdown(input.slice(i + 2, end)),
        });
        i = end + 2;
        continue;
      }
    }

    // Italic: *text*
    if (ch === "*" && input[i + 1] !== "*") {
      const end = input.indexOf("*", i + 1);
      if (end !== -1 && end > i + 1) {
        flushText();
        nodes.push({
          type: "italic",
          children: parseInlineMarkdown(input.slice(i + 1, end)),
        });
        i = end + 1;
        continue;
      }
    }

    // Link: [label](url)
    if (ch === "[") {
      const closeBracket = input.indexOf("]", i + 1);
      if (closeBracket !== -1 && input[closeBracket + 1] === "(") {
        const closeParen = input.indexOf(")", closeBracket + 2);
        if (closeParen !== -1) {
          const label = input.slice(i + 1, closeBracket);
          const rawHref = input.slice(closeBracket + 2, closeParen);
          const safeHref = sanitizeLinkUrl(rawHref);
          flushText();
          if (safeHref !== null) {
            nodes.push({
              type: "link",
              href: safeHref,
              children: parseInlineMarkdown(label),
            });
          } else {
            // Unsafe protocol rejected: render only the plain label text, never a clickable link.
            nodes.push({ type: "text", value: label });
          }
          i = closeParen + 1;
          continue;
        }
      }
    }

    textBuf += ch ?? "";
    i += 1;
  }

  flushText();
  return nodes;
}

const HEADING_RE = /^(#{1,3})\s+(.+)$/;
const UNORDERED_ITEM_RE = /^\s*[-*]\s+(.+)$/;
const ORDERED_ITEM_RE = /^\s*\d+\.\s+(.+)$/;
const FENCE_RE = /^```([a-zA-Z0-9_-]*)\s*$/;

/**
 * Parses a restricted, XSS-safe Markdown subset into block AST nodes.
 */
export function parseSafeMarkdown(source: string): MarkdownBlockNode[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: MarkdownBlockNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";

    // Skip blank lines
    if (line.trim().length === 0) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = FENCE_RE.exec(line.trim());
    if (fenceMatch !== null) {
      const language = fenceMatch[1] ?? "";
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith("```")) {
        codeLines.push(lines[i] ?? "");
        i += 1;
      }
      if (i < lines.length) {
        i += 1; // consume closing fence
      }
      blocks.push({
        type: "code_block",
        language,
        code: codeLines.join("\n"),
      });
      continue;
    }

    // Heading (#, ##, ###)
    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch !== null) {
      const hashes = headingMatch[1] ?? "#";
      const content = headingMatch[2] ?? "";
      const level = Math.min(3, Math.max(1, hashes.length)) as 1 | 2 | 3;
      blocks.push({
        type: "heading",
        level,
        children: parseInlineMarkdown(content.trim()),
      });
      i += 1;
      continue;
    }

    // Unordered list
    if (UNORDERED_ITEM_RE.test(line)) {
      const items: MarkdownInlineNode[][] = [];
      while (i < lines.length) {
        const match = UNORDERED_ITEM_RE.exec(lines[i] ?? "");
        if (match === null) {
          break;
        }
        items.push(parseInlineMarkdown((match[1] ?? "").trim()));
        i += 1;
      }
      blocks.push({ type: "list", ordered: false, items });
      continue;
    }

    // Ordered list
    if (ORDERED_ITEM_RE.test(line)) {
      const items: MarkdownInlineNode[][] = [];
      while (i < lines.length) {
        const match = ORDERED_ITEM_RE.exec(lines[i] ?? "");
        if (match === null) {
          break;
        }
        items.push(parseInlineMarkdown((match[1] ?? "").trim()));
        i += 1;
      }
      blocks.push({ type: "list", ordered: true, items });
      continue;
    }

    // Paragraph: collect contiguous plain lines
    const paraLines: string[] = [];
    while (i < lines.length) {
      const curr = lines[i] ?? "";
      if (
        curr.trim().length === 0 ||
        FENCE_RE.test(curr.trim()) ||
        HEADING_RE.test(curr) ||
        UNORDERED_ITEM_RE.test(curr) ||
        ORDERED_ITEM_RE.test(curr)
      ) {
        break;
      }
      paraLines.push(curr.trim());
      i += 1;
    }
    blocks.push({
      type: "paragraph",
      children: parseInlineMarkdown(paraLines.join(" ")),
    });
  }

  return blocks;
}
