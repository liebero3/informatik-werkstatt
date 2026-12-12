import type { Extension } from "@codemirror/state";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { java } from "@codemirror/lang-java";
import { javascript } from "@codemirror/lang-javascript";
import { python } from "@codemirror/lang-python";
import { sql, SQLite } from "@codemirror/lang-sql";
import { tags } from "@lezer/highlight";

export type EditorLanguage =
  | "java"
  | "python"
  | "sql"
  | "html"
  | "css"
  | "javascript"
  | "plain";

/**
 * Semantic CodeMirror 6 highlight style bound to `--oide-syntax-*` CSS custom properties
 * defined across all four themes (`light`, `dark`, `hc-light`, `hc-dark`).
 * Combines color with typographic differentiation (bold keywords, italic comments)
 * for colorblind-safe readability.
 */
export const oideHighlightStyle: HighlightStyle = HighlightStyle.define([
  {
    tag: [
      tags.keyword,
      tags.controlKeyword,
      tags.operatorKeyword,
      tags.definitionKeyword,
      tags.moduleKeyword,
      tags.modifier,
    ],
    color: "var(--oide-syntax-keyword)",
    fontWeight: "600",
  },
  {
    tag: [
      tags.string,
      tags.special(tags.string),
      tags.character,
      tags.attributeValue,
      tags.regexp,
    ],
    color: "var(--oide-syntax-string)",
  },
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment],
    color: "var(--oide-syntax-comment)",
    fontStyle: "italic",
  },
  {
    tag: [
      tags.number,
      tags.integer,
      tags.float,
      tags.bool,
      tags.null,
      tags.atom,
      tags.unit,
    ],
    color: "var(--oide-syntax-number)",
  },
  {
    tag: [
      tags.typeName,
      tags.className,
      tags.namespace,
      tags.standard(tags.typeName),
      tags.self,
    ],
    color: "var(--oide-syntax-type)",
  },
  {
    tag: [
      tags.function(tags.variableName),
      tags.function(tags.propertyName),
      tags.definition(tags.function(tags.variableName)),
      tags.standard(tags.function(tags.variableName)),
    ],
    color: "var(--oide-syntax-function)",
  },
  {
    tag: [tags.variableName, tags.local(tags.variableName)],
    color: "var(--oide-syntax-variable)",
  },
  {
    tag: [
      tags.operator,
      tags.arithmeticOperator,
      tags.logicOperator,
      tags.bitwiseOperator,
      tags.compareOperator,
      tags.updateOperator,
      tags.definitionOperator,
      tags.punctuation,
      tags.separator,
      tags.bracket,
    ],
    color: "var(--oide-syntax-operator)",
  },
  {
    tag: [tags.tagName, tags.angleBracket],
    color: "var(--oide-syntax-tag)",
    fontWeight: "600",
  },
  {
    tag: [tags.attributeName],
    color: "var(--oide-syntax-attribute)",
  },
  {
    tag: [tags.propertyName, tags.definition(tags.propertyName), tags.labelName],
    color: "var(--oide-syntax-property)",
  },
  {
    tag: [tags.invalid],
    color: "var(--oide-syntax-invalid)",
    textDecoration: "underline wavy",
  },
]);

export const oideSyntaxHighlighting: Extension = syntaxHighlighting(oideHighlightStyle);

/**
 * Resolves an explicit `EditorLanguage` or infers it from a workspace file path.
 */
export function resolveEditorLanguage(input: {
  readonly language?: EditorLanguage;
  readonly filePath?: string;
}): EditorLanguage {
  if (input.language !== undefined) {
    return input.language;
  }
  const path = input.filePath?.trim().toLowerCase() ?? "";
  if (path.endsWith(".java")) return "java";
  if (path.endsWith(".py")) return "python";
  if (path.endsWith(".sql")) return "sql";
  if (path.endsWith(".html") || path.endsWith(".htm") || path.endsWith(".svg")) {
    return "html";
  }
  if (path.endsWith(".css")) return "css";
  if (
    path.endsWith(".js") ||
    path.endsWith(".mjs") ||
    path.endsWith(".cjs") ||
    path.endsWith(".jsx") ||
    path.endsWith(".ts")
  ) {
    return "javascript";
  }
  return "plain";
}

/**
 * Returns the default indentation width (spaces) for the given language.
 */
export function getDefaultTabSize(language: EditorLanguage): number {
  switch (language) {
    case "java":
    case "python":
      return 4;
    case "sql":
    case "html":
    case "css":
    case "javascript":
    case "plain":
      return 2;
  }
}

/**
 * Returns the CodeMirror 6 language extension + semantic highlight style for `language`.
 */
export function getLanguageExtension(language: EditorLanguage): Extension {
  switch (language) {
    case "java":
      return [java(), oideSyntaxHighlighting];
    case "python":
      return [python(), oideSyntaxHighlighting];
    case "sql":
      return [sql({ dialect: SQLite }), oideSyntaxHighlighting];
    case "html":
      return [html(), oideSyntaxHighlighting];
    case "css":
      return [css(), oideSyntaxHighlighting];
    case "javascript":
      return [javascript(), oideSyntaxHighlighting];
    case "plain":
      return [];
  }
}
