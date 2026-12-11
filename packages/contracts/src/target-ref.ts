import { Type, type Static } from "typebox";

/**
 * Automaton element categories addressable by `TargetRefV1`.
 */
export const AutomatonElementKindSchema = Type.Union([
  Type.Literal("state"),
  Type.Literal("transition"),
  Type.Literal("production"),
]);
export type AutomatonElementKind = Static<typeof AutomatonElementKindSchema>;

/**
 * Canonical cross-module anchor for diagnostics, feedback cards, SpeedGrader comments,
 * and time-travel reverse source mapping across all seven instructional modules.
 */
export const TargetRefV1Schema = Type.Union([
  Type.Object(
    {
      kind: Type.Literal("text_range"),
      filePath: Type.String({ minLength: 1 }),
      startLine: Type.Integer({ minimum: 1 }),
      startCol: Type.Integer({ minimum: 1 }),
      endLine: Type.Integer({ minimum: 1 }),
      endCol: Type.Integer({ minimum: 1 }),
      excerpt: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("struktogramm_node"),
      filePath: Type.String({ minLength: 1 }),
      treePath: Type.String({ minLength: 1 }),
      excerpt: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("automaton_element"),
      filePath: Type.String({ minLength: 1 }),
      elementKind: AutomatonElementKindSchema,
      elementId: Type.String({ minLength: 1 }),
      excerpt: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("blockly_block"),
      filePath: Type.String({ minLength: 1 }),
      blockId: Type.String({ minLength: 1 }),
      spriteId: Type.Optional(Type.String({ minLength: 1 })),
      excerpt: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("sql_task"),
      filePath: Type.String({ minLength: 1 }),
      statementIndex: Type.Optional(Type.Integer({ minimum: 0 })),
      excerpt: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("workspace_root"),
    },
    { additionalProperties: false },
  ),
]);
export type TargetRefV1 = Static<typeof TargetRefV1Schema>;

/**
 * Diagnostic severity levels.
 */
export const DiagnosticSeveritySchema = Type.Union([
  Type.Literal("error"),
  Type.Literal("warning"),
  Type.Literal("info"),
  Type.Literal("hint"),
]);
export type DiagnosticSeverity = Static<typeof DiagnosticSeveritySchema>;

/**
 * Optional one-click remediation suggestion attached to a diagnostic item.
 */
export const QuickFixSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    titleDe: Type.String({ minLength: 1 }),
    descriptionDe: Type.Optional(Type.String()),
    replacementText: Type.Optional(Type.String()),
    targetRef: Type.Optional(TargetRefV1Schema),
  },
  { additionalProperties: false },
);
export type QuickFix = Static<typeof QuickFixSchema>;

/**
 * Unified diagnostic item emitted by compilers, linters, runtime checks, and graders.
 */
export const DiagnosticItemSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    severity: DiagnosticSeveritySchema,
    code: Type.String({ minLength: 1 }),
    messageDe: Type.String({ minLength: 1 }),
    explanationDe: Type.Optional(Type.String()),
    hintDe: Type.Optional(Type.String()),
    targetRef: TargetRefV1Schema,
    quickFixes: Type.Optional(Type.Array(QuickFixSchema)),
    reportableEngineBug: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
export type DiagnosticItem = Static<typeof DiagnosticItemSchema>;
