/**
 * Clean-room LSP data transfer contracts for `@oide/java-engine/lsp`.
 *
 * Zero external dependencies, zero DOM types, zero `node:*` imports.
 */

import type {
  CompilationUnitMode,
  FileUri,
  TextSpan,
} from "../contracts/index.js";
import type { SourceFileInput } from "../semantics/index.js";

export type CompletionKind =
  | "method"
  | "field"
  | "class"
  | "variable"
  | "keyword"
  | "snippet";

export interface CompletionItem {
  readonly label: string;
  readonly kind: CompletionKind;
  readonly detail: string;
  readonly insertText: string;
  readonly documentationDe?: string;
  readonly score: number;
}

export interface HoverResult {
  readonly span: TextSpan;
  readonly signature: string;
  readonly typeName: string;
  readonly documentationDe?: string;
}

export type DefinitionKind =
  | "local"
  | "parameter"
  | "field"
  | "method"
  | "class"
  | "constructor";

export interface DefinitionLocation {
  readonly uri: FileUri;
  readonly span: TextSpan;
  readonly name: string;
  readonly kind: DefinitionKind;
}

export interface SignatureParameter {
  readonly label: string;
  readonly name: string;
  readonly typeName: string;
}

export interface SignatureInformation {
  readonly label: string;
  readonly parameters: readonly SignatureParameter[];
  readonly documentationDe?: string;
}

export interface SignatureHelpResult {
  readonly signatures: readonly SignatureInformation[];
  readonly activeSignature: number;
  readonly activeParameter: number;
}

export type InlayHintKind = "parameter" | "type";

export interface InlayHint {
  readonly offset: number;
  readonly label: string;
  readonly kind: InlayHintKind;
}

export interface LspDocumentOptions {
  readonly compilationMode?: CompilationUnitMode;
  readonly extraFiles?: readonly SourceFileInput[];
  /** Include all 9 NRW Abitur classes automatically (default: `true`). */
  readonly includeNrwStdlib?: boolean;
  /** Include Q2 collections & `StringBuilder` automatically (default: `true`). */
  readonly includeQ2Stdlib?: boolean;
  /** Include NRW Q2 `DatabaseConnector` & `QueryResult` automatically (default: `true`). */
  readonly includeDatabase?: boolean;
  /** Include NRW Q2 `Client` & `Server` automatically (default: `true`). */
  readonly includeNetwork?: boolean;
  /** Include `Turtle` class automatically (default: `true`). */
  readonly includeTurtle?: boolean;
  /** Include `GridWorld` & `GridRobot` classes automatically (default: `true`). */
  readonly includeGrid?: boolean;
  /** Include `PixelCanvas` class automatically (default: `true`). */
  readonly includePixel?: boolean;
  /** Include `Plot` class automatically (default: `true`). */
  readonly includePlot?: boolean;
  /** Include JUnit 5 `Assertions` class automatically (default: `true`). */
  readonly includeAssertions?: boolean;
}
