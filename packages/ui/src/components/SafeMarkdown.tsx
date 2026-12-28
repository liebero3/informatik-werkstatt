import type { ComponentChildren } from "preact";
import {
  parseInlineMarkdown,
  parseSafeMarkdown,
  type MarkdownBlockNode,
  type MarkdownInlineNode,
  type MarkdownListItem,
} from "../markdown.js";

export interface SafeMarkdownProps {
  readonly markdown: string;
  readonly className?: string;
}

function renderNodes(nodes: MarkdownListItem): ComponentChildren {
  return nodes.map((node, index) => {
    switch (node.type) {
      case "text":
        return node.value;
      case "bold":
        return <strong key={index}>{renderNodes(node.children)}</strong>;
      case "italic":
        return <em key={index}>{renderNodes(node.children)}</em>;
      case "code":
        return <code key={index}>{node.value}</code>;
      case "link":
        return (
          <a
            key={index}
            href={node.href}
            target="_blank"
            rel="noopener noreferrer"
          >
            {renderNodes(node.children)}
          </a>
        );
      default:
        return renderBlockNode(node, index);
    }
  });
}

function renderBlockNode(block: MarkdownBlockNode, index: number): ComponentChildren {
  switch (block.type) {
    case "heading": {
      if (block.level === 1) {
        return <h1 key={index}>{renderNodes(block.children)}</h1>;
      }
      if (block.level === 2) {
        return <h2 key={index}>{renderNodes(block.children)}</h2>;
      }
      return <h3 key={index}>{renderNodes(block.children)}</h3>;
    }
    case "paragraph":
      return <p key={index}>{renderNodes(block.children)}</p>;
    case "code_block":
      return (
        <pre key={index} data-language={block.language || undefined}>
          <code>{block.code}</code>
        </pre>
      );
    case "list": {
      const items = block.items.map((item, itemIdx) => (
        <li key={itemIdx}>{renderNodes(item)}</li>
      ));
      return block.ordered ? (
        <ol key={index} start={block.start}>
          {items}
        </ol>
      ) : (
        <ul key={index}>{items}</ul>
      );
    }
    case "rule":
      return <hr key={index} />;
    case "quote":
      return <blockquote key={index}>{block.children.map(renderBlockNode)}</blockquote>;
  }
}

/**
 * Clean-room Markdown renderer emitting Preact VNodes with zero `innerHTML`.
 */
export function SafeMarkdown({ markdown, className }: SafeMarkdownProps) {
  const blocks = parseSafeMarkdown(markdown);
  const classes = className ? `oide-markdown ${className}` : "oide-markdown";

  return (
    <div class={classes}>
      {blocks.map((block, index) => renderBlockNode(block, index))}
    </div>
  );
}

/** Renders a single line of text with inline formatting, e.g. inside a label or heading. */
export function SafeInlineMarkdown({ markdown }: { readonly markdown: string }) {
  return <span class="oide-markdown">{renderNodes(parseInlineMarkdown(markdown))}</span>;
}
