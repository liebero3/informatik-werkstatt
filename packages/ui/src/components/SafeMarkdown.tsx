import type { ComponentChildren } from "preact";
import {
  parseSafeMarkdown,
  type MarkdownBlockNode,
  type MarkdownInlineNode,
} from "../markdown.js";

export interface SafeMarkdownProps {
  readonly markdown: string;
  readonly className?: string;
}

function renderInlineNodes(nodes: readonly MarkdownInlineNode[]): ComponentChildren {
  return nodes.map((node, index) => {
    switch (node.type) {
      case "text":
        return node.value;
      case "bold":
        return <strong key={index}>{renderInlineNodes(node.children)}</strong>;
      case "italic":
        return <em key={index}>{renderInlineNodes(node.children)}</em>;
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
            {renderInlineNodes(node.children)}
          </a>
        );
    }
  });
}

function renderBlockNode(block: MarkdownBlockNode, index: number): ComponentChildren {
  switch (block.type) {
    case "heading": {
      if (block.level === 1) {
        return <h1 key={index}>{renderInlineNodes(block.children)}</h1>;
      }
      if (block.level === 2) {
        return <h2 key={index}>{renderInlineNodes(block.children)}</h2>;
      }
      return <h3 key={index}>{renderInlineNodes(block.children)}</h3>;
    }
    case "paragraph":
      return <p key={index}>{renderInlineNodes(block.children)}</p>;
    case "code_block":
      return (
        <pre key={index} data-language={block.language || undefined}>
          <code>{block.code}</code>
        </pre>
      );
    case "list": {
      const items = block.items.map((item, itemIdx) => (
        <li key={itemIdx}>{renderInlineNodes(item)}</li>
      ));
      return block.ordered ? <ol key={index}>{items}</ol> : <ul key={index}>{items}</ul>;
    }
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
