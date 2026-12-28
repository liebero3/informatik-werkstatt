/**
 * `@oide/java-engine/syntax` — Clean-Room Java 21 Zero-Alloc Lexer,
 * Lossless Green/Red CST Parser, Comment Directives, German Syntax Diagnostics,
 * and CST Identifier Anonymizer.
 */

export {
  GreenFlags,
  TokenKind,
  isKeywordKind,
  isPrimitiveTypeKeyword,
  isTriviaKind,
  lookupKeyword,
  tokenKindName,
  type GreenFlagBits,
} from "./token-kind.js";

export {
  isIdentifierPart,
  isIdentifierStart,
  lexJava,
  reconstructSource,
  type GreenToken,
  type LexOptions,
  type LexResult,
  type ParsedDirectives,
  type RegionDirective,
  type TokenBuffer,
  type TriviaPiece,
} from "./lexer.js";

export {
  SyntaxKind,
  SyntaxNode,
  SyntaxToken,
  createGreenNode,
  createRedRoot,
  isGreenNode,
  isGreenToken,
  reconstructText,
  syntaxKindName,
  withoutParentheses,
  type GreenChild,
  type GreenNode,
} from "./cst.js";

export {
  MAX_NESTING,
  parseJava,
  type ParseOptions,
  type ParseResult,
} from "./parser.js";

export {
  createSyntaxDiagnostic,
  diagElseCondition,
  diagExpectedSyntax,
  diagInvalidLiteral,
  diagMaxNestingExceeded,
  diagMisplacedMember,
  diagMissingSemicolon,
  diagNotAStatement,
  diagParserStepLimit,
  diagSmartQuote,
  diagSurplusBracket,
  diagUnexpectedChar,
  diagUnmatchedDelimiter,
  diagUnterminatedChar,
  diagUnterminatedComment,
  diagUnterminatedString,
  type DelimiterInsertion,
  type SyntaxDiagnosticInput,
} from "./diagnostics.js";

export {
  findNumberProblem,
  formatJavaDouble,
  parseDoubleLiteral,
  parseIntLiteral,
  parseLongLiteral,
  readTextLiteral,
  type LiteralProblem,
  type TextLiteralKind,
} from "./literals.js";

export { anonymizeCstSource } from "./anonymize.js";
