/**
 * Canonical contracts for `@oide/java-engine`.
 *
 * Clean-room, zero-dependency, DOM-free and Node-free data transfer objects
 * shared across syntax, semantics, LSP, bytecode, and runtime layers.
 */

/** Canonical 0-based half-open UTF-16 code-unit interval `[from, to)`. 1:1 with CodeMirror 6. */
export interface TextSpan {
  readonly from: number;
  readonly to: number;
}

/** 1-based line and UTF-16 column for human/editor/oracle display. */
export interface LineColPosition {
  /** 1-based line number (`>= 1`). */
  readonly line: number;
  /** 1-based UTF-16 column number (`>= 1`). */
  readonly column: number;
}

export interface LineColSpan {
  readonly start: LineColPosition;
  readonly end: LineColPosition;
}

/** Canonical file URI, e.g. `"ws:///src/Main.java"` or `"jlib:///nrw/List.java"`. */
export type FileUri = string;

export type DocVersion = number;

export interface TextEdit {
  readonly span: TextSpan;
  readonly newText: string;
}

export interface FileTextEdit extends TextEdit {
  readonly uri: FileUri;
}

export interface TextChangeDelta {
  readonly from: number;
  readonly to: number;
  readonly insert: string;
}

export type LibraryId =
  | "core"
  | "nrw"
  | "nrw-db"
  | "nrw-net"
  | "junit5"
  | "turtle"
  | "grid"
  | "world2d";

export type JavaLanguageProfile = "ef-starter" | "sek2-standard" | "nrw-abitur-strict";
export type CompilationUnitMode = "standard" | "compact_source" | "snippet";
export type DidacticPreset = "beginner" | "standard" | "exam";

export interface JavaWorkspaceConfig {
  readonly languageProfile: JavaLanguageProfile;
  readonly compilationMode: CompilationUnitMode;
  readonly didacticPreset: DidacticPreset;
  readonly activeLibraries: readonly LibraryId[];
  /** Tie-breaker in Completion/QuickFix (e.g. `{ List: "nrw.List" }` when `nrw` is active). */
  readonly preferredFqnBySimpleName: Readonly<Record<string, string>>;
}

/** Language-independent error category shared with the OpenJDK 25 4-Axis Oracle Comparator. */
export type DiagnosticCategory =
  | "SYNTAX"
  | "UNRESOLVED_SYMBOL"
  | "TYPE_MISMATCH"
  | "OVERLOAD_AMBIGUOUS"
  | "ACCESS_CONTROL"
  | "DEFINITE_ASSIGNMENT"
  | "UNREACHABLE_CODE"
  | "MISSING_RETURN"
  | "OVERRIDE_CONTRACT"
  | "FINAL_MUTATION"
  | "GENERIC_BOUNDS"
  | "CHECKED_EXCEPTION"
  | "DUPLICATE_DECLARATION"
  | "UNSUPPORTED_FEATURE"
  | "DIDACTIC_HINT"
  | "RUNTIME_FAULT"
  | "OTHER";

export type DiagnosticSeverity = "error" | "warning" | "info" | "hint";
export type DiagnosticPhase = "lex" | "parse" | "semantic" | "didactic" | "runtime";

export type DiagnosticVisualAid =
  | {
      readonly type: "array_bounds";
      readonly variableName: string;
      readonly arrayLength: number;
      readonly attemptedIndex: number;
    }
  | {
      readonly type: "recursion_cycle";
      readonly methodName: string;
      readonly repeatedFrames: readonly {
        readonly argsPreview: string;
        readonly count: number;
      }[];
    }
  | {
      readonly type: "null_chain";
      readonly expression: string;
      readonly nullSegment: string;
    }
  | {
      readonly type: "code_comparison";
      readonly before: string;
      readonly after: string;
      readonly caption: string;
    };

export interface QuickFix {
  readonly id: string;
  readonly title: string;
  readonly kind: "quickfix" | "refactor" | "didactic_hint";
  readonly isPreferred: boolean;
  /** False for logic-solving fixes in exam preset. */
  readonly examAllowed: boolean;
  readonly edits: readonly FileTextEdit[];
  readonly cursorAfterOffset?: number;
}

export interface DiagnosticRelatedInfo {
  readonly uri: FileUri;
  readonly span: TextSpan;
  readonly message: string;
  readonly role: "declaration" | "cause" | "conflict" | "hint";
}

export type DiagnosticCode = `J${number}`;

export interface Diagnostic {
  /** Deterministic hash (`code` + `uri` + `span`). */
  readonly id: string;
  /** Unified code space `J001`..`J999`. */
  readonly code: DiagnosticCode;
  /** 1:1 mapped for OpenJDK 4-Axis Oracle. */
  readonly category: DiagnosticCategory;
  readonly severity: DiagnosticSeverity;
  readonly phase: DiagnosticPhase;
  readonly uri: FileUri;
  readonly span: TextSpan;
  readonly lineCol: LineColSpan;
  /** Pre-order CST `SyntaxNode` ID. */
  readonly nodeId?: number;
  /** Layer 1: concise German 1-sentence summary. */
  readonly headline: string;
  /** Layer 2: actionable concrete guidance. */
  readonly message: string;
  /** Layer 4: collapsible "Warum?" explanation (hidden in exam preset). */
  readonly explanationMarkdown?: string;
  /** Optional JLS section reference. */
  readonly jlsRef?: string;
  readonly relatedInfo: readonly DiagnosticRelatedInfo[];
  readonly visualAid?: DiagnosticVisualAid;
  readonly quickFixes: readonly QuickFix[];
  readonly glossaryTermIds?: readonly string[];
  readonly examVisible: boolean;
  readonly reportable: boolean;
}

/** O(log N) line/column lookup index over a UTF-16 source string. */
export interface LineIndex {
  readonly sourceLength: number;
  readonly lineCount: number;
  /** Byte/UTF-16 start offset of each 0-based line index. */
  readonly lineStarts: Uint32Array;
  /** Convert a 0-based UTF-16 offset to a 1-based `{ line, column }` position. */
  offsetToLineCol(offset: number): LineColPosition;
  /** Convert a half-open `[from, to)` span to a 1-based `LineColSpan`. */
  spanToLineColSpan(span: TextSpan): LineColSpan;
  /** Return the 0-based UTF-16 start offset for a 1-based line number. */
  lineStartOffset(line: number): number;
}

/**
 * Build a compact `LineIndex` supporting O(log N) binary search from UTF-16 offsets
 * to 1-based `(line, column)` positions. Recognizes `\n`, `\r\n`, and standalone `\r`.
 */
export function buildLineIndex(source: string): LineIndex {
  const length = source.length;
  const starts: number[] = [0];

  for (let i = 0; i < length; i++) {
    const ch = source.charCodeAt(i);
    if (ch === 0x0a /* \n */) {
      starts.push(i + 1);
    } else if (ch === 0x0d /* \r */) {
      if (i + 1 < length && source.charCodeAt(i + 1) === 0x0a) {
        i++;
      }
      starts.push(i + 1);
    }
  }

  const lineStarts = new Uint32Array(starts);
  const lineCount = lineStarts.length;

  function offsetToLineCol(offset: number): LineColPosition {
    const clamped = offset < 0 ? 0 : offset > length ? length : offset;
    let low = 0;
    let high = lineCount - 1;

    while (low < high) {
      const mid = (low + high + 1) >>> 1;
      const lineStart = lineStarts[mid]!;
      if (lineStart <= clamped) {
        low = mid;
      } else {
        high = mid - 1;
      }
    }

    const startOfLine = lineStarts[low]!;
    return {
      line: low + 1,
      column: clamped - startOfLine + 1,
    };
  }

  function spanToLineColSpan(span: TextSpan): LineColSpan {
    const from = span.from <= span.to ? span.from : span.to;
    const to = span.to >= span.from ? span.to : span.from;
    return {
      start: offsetToLineCol(from),
      end: offsetToLineCol(to),
    };
  }

  function lineStartOffset(line: number): number {
    if (line <= 1) return 0;
    if (line > lineCount) return length;
    return lineStarts[line - 1]!;
  }

  return {
    sourceLength: length,
    lineCount,
    lineStarts,
    offsetToLineCol,
    spanToLineColSpan,
    lineStartOffset,
  };
}

/** Deterministic 32-bit FNV-1a hash for stable diagnostic IDs. */
export function computeDiagnosticId(
  code: DiagnosticCode,
  uri: FileUri,
  span: TextSpan,
): string {
  const input = `${code}|${uri}|${span.from}:${span.to}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `diag_${(hash >>> 0).toString(16).padStart(8, "0")}`;
}
