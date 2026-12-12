/**
 * Java 21 token kinds and green-tree flags.
 *
 * Uses `as const` objects (no `const enum`) for full `isolatedModules` /
 * `verbatimModuleSyntax` compatibility. Contextual keywords (`var`, `yield`,
 * `record`, `sealed`, `permits`, `when`) are intentionally NOT keyword tokens:
 * they are lexed as `TokenKind.Identifier` and recognized contextually in the parser.
 */

export const GreenFlags = {
  None: 0,
  HasError: 1 << 0,
  HasDirective: 1 << 1,
  IsMissing: 1 << 2,
} as const;

export type GreenFlagBits = number;

export const TokenKind = {
  // Special
  Eof: 0,
  BadChar: 1,

  // Trivia
  Whitespace: 2,
  Newline: 3,
  LineComment: 4,
  BlockComment: 5,
  JavadocComment: 6,

  // Identifiers & Literals
  Identifier: 7,
  IntLiteral: 8,
  LongLiteral: 9,
  FloatLiteral: 10,
  DoubleLiteral: 11,
  CharLiteral: 12,
  StringLiteral: 13,
  TextBlockLiteral: 14,
  TrueKeyword: 15,
  FalseKeyword: 16,
  NullKeyword: 17,

  // Reserved Keywords (JLS §3.9)
  AbstractKeyword: 18,
  AssertKeyword: 19,
  BooleanKeyword: 20,
  BreakKeyword: 21,
  ByteKeyword: 22,
  CaseKeyword: 23,
  CatchKeyword: 24,
  CharKeyword: 25,
  ClassKeyword: 26,
  ConstKeyword: 27,
  ContinueKeyword: 28,
  DefaultKeyword: 29,
  DoKeyword: 30,
  DoubleKeyword: 31,
  ElseKeyword: 32,
  EnumKeyword: 33,
  ExtendsKeyword: 34,
  FinalKeyword: 35,
  FinallyKeyword: 36,
  FloatKeyword: 37,
  ForKeyword: 38,
  GotoKeyword: 39,
  IfKeyword: 40,
  ImplementsKeyword: 41,
  ImportKeyword: 42,
  InstanceofKeyword: 43,
  IntKeyword: 44,
  InterfaceKeyword: 45,
  LongKeyword: 46,
  NativeKeyword: 47,
  NewKeyword: 48,
  PackageKeyword: 49,
  PrivateKeyword: 50,
  ProtectedKeyword: 51,
  PublicKeyword: 52,
  ReturnKeyword: 53,
  ShortKeyword: 54,
  StaticKeyword: 55,
  StrictfpKeyword: 56,
  SuperKeyword: 57,
  SwitchKeyword: 58,
  SynchronizedKeyword: 59,
  ThisKeyword: 60,
  ThrowKeyword: 61,
  ThrowsKeyword: 62,
  TransientKeyword: 63,
  TryKeyword: 64,
  VoidKeyword: 65,
  VolatileKeyword: 66,
  WhileKeyword: 67,
  UnderscoreKeyword: 68,

  // Separators
  LParen: 69,
  RParen: 70,
  LBrace: 71,
  RBrace: 72,
  LBracket: 73,
  RBracket: 74,
  Semicolon: 75,
  Comma: 76,
  Dot: 77,
  Ellipsis: 78,
  At: 79,
  DoubleColon: 80,

  // Operators
  Assign: 81,
  Gt: 82,
  Lt: 83,
  Bang: 84,
  Tilde: 85,
  Question: 86,
  Colon: 87,
  Arrow: 88,
  EqEq: 89,
  GtEq: 90,
  LtEq: 91,
  BangEq: 92,
  AmpAmp: 93,
  PipePipe: 94,
  PlusPlus: 95,
  MinusMinus: 96,
  Plus: 97,
  Minus: 98,
  Star: 99,
  Slash: 100,
  Amp: 101,
  Pipe: 102,
  Caret: 103,
  Percent: 104,
  LtLt: 105,
  GtGt: 106,
  GtGtGt: 107,
  PlusAssign: 108,
  MinusAssign: 109,
  StarAssign: 110,
  SlashAssign: 111,
  AmpAssign: 112,
  PipeAssign: 113,
  CaretAssign: 114,
  PercentAssign: 115,
  LtLtAssign: 116,
  GtGtAssign: 117,
  GtGtGtAssign: 118,
} as const;

export type TokenKind = (typeof TokenKind)[keyof typeof TokenKind];

const KEYWORD_MAP: ReadonlyMap<string, TokenKind> = new Map<string, TokenKind>([
  ["abstract", TokenKind.AbstractKeyword],
  ["assert", TokenKind.AssertKeyword],
  ["boolean", TokenKind.BooleanKeyword],
  ["break", TokenKind.BreakKeyword],
  ["byte", TokenKind.ByteKeyword],
  ["case", TokenKind.CaseKeyword],
  ["catch", TokenKind.CatchKeyword],
  ["char", TokenKind.CharKeyword],
  ["class", TokenKind.ClassKeyword],
  ["const", TokenKind.ConstKeyword],
  ["continue", TokenKind.ContinueKeyword],
  ["default", TokenKind.DefaultKeyword],
  ["do", TokenKind.DoKeyword],
  ["double", TokenKind.DoubleKeyword],
  ["else", TokenKind.ElseKeyword],
  ["enum", TokenKind.EnumKeyword],
  ["extends", TokenKind.ExtendsKeyword],
  ["false", TokenKind.FalseKeyword],
  ["final", TokenKind.FinalKeyword],
  ["finally", TokenKind.FinallyKeyword],
  ["float", TokenKind.FloatKeyword],
  ["for", TokenKind.ForKeyword],
  ["goto", TokenKind.GotoKeyword],
  ["if", TokenKind.IfKeyword],
  ["implements", TokenKind.ImplementsKeyword],
  ["import", TokenKind.ImportKeyword],
  ["instanceof", TokenKind.InstanceofKeyword],
  ["int", TokenKind.IntKeyword],
  ["interface", TokenKind.InterfaceKeyword],
  ["long", TokenKind.LongKeyword],
  ["native", TokenKind.NativeKeyword],
  ["new", TokenKind.NewKeyword],
  ["null", TokenKind.NullKeyword],
  ["package", TokenKind.PackageKeyword],
  ["private", TokenKind.PrivateKeyword],
  ["protected", TokenKind.ProtectedKeyword],
  ["public", TokenKind.PublicKeyword],
  ["return", TokenKind.ReturnKeyword],
  ["short", TokenKind.ShortKeyword],
  ["static", TokenKind.StaticKeyword],
  ["strictfp", TokenKind.StrictfpKeyword],
  ["super", TokenKind.SuperKeyword],
  ["switch", TokenKind.SwitchKeyword],
  ["synchronized", TokenKind.SynchronizedKeyword],
  ["this", TokenKind.ThisKeyword],
  ["throw", TokenKind.ThrowKeyword],
  ["throws", TokenKind.ThrowsKeyword],
  ["transient", TokenKind.TransientKeyword],
  ["true", TokenKind.TrueKeyword],
  ["try", TokenKind.TryKeyword],
  ["void", TokenKind.VoidKeyword],
  ["volatile", TokenKind.VolatileKeyword],
  ["while", TokenKind.WhileKeyword],
  ["_", TokenKind.UnderscoreKeyword],
]);

/** Look up a reserved Java keyword. Contextual keywords return `undefined`. */
export function lookupKeyword(text: string): TokenKind | undefined {
  return KEYWORD_MAP.get(text);
}

export function isTriviaKind(kind: TokenKind): boolean {
  return (
    kind === TokenKind.Whitespace ||
    kind === TokenKind.Newline ||
    kind === TokenKind.LineComment ||
    kind === TokenKind.BlockComment ||
    kind === TokenKind.JavadocComment
  );
}

export function isKeywordKind(kind: TokenKind): boolean {
  return kind >= TokenKind.TrueKeyword && kind <= TokenKind.UnderscoreKeyword;
}

export function isPrimitiveTypeKeyword(kind: TokenKind): boolean {
  return (
    kind === TokenKind.BooleanKeyword ||
    kind === TokenKind.ByteKeyword ||
    kind === TokenKind.ShortKeyword ||
    kind === TokenKind.IntKeyword ||
    kind === TokenKind.LongKeyword ||
    kind === TokenKind.CharKeyword ||
    kind === TokenKind.FloatKeyword ||
    kind === TokenKind.DoubleKeyword
  );
}

const TOKEN_KIND_NAMES: readonly string[] = (() => {
  const names: string[] = [];
  for (const [key, value] of Object.entries(TokenKind)) {
    names[value] = key;
  }
  return names;
})();

export function tokenKindName(kind: TokenKind): string {
  return TOKEN_KIND_NAMES[kind] ?? `Token(${kind})`;
}
