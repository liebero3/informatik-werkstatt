import { Type, type Static } from "typebox";
import {
  ModuleKindSchema,
  OIDE_PROTOCOL_VERSION,
  Sha256HexSchema,
  ThemeIdSchema,
} from "./common.js";

/**
 * File entry exchanged over the Zone 3 `@oide/embed-protocol` v1 `postMessage` bridge.
 */
export const EmbedFileSchema = Type.Object({
  path: Type.String({ minLength: 1 }),
  content: Type.String(),
});
export type EmbedFile = Static<typeof EmbedFileSchema>;

/**
 * Messages sent from the host page (e.g. `<oide-embed>` or textbook/CMS page) to the Zone 3 iframe.
 */
export const EmbedHostToFrameMessageSchema = Type.Union([
  Type.Object({
    type: Type.Literal("oide:set-theme"),
    protocolVersion: Type.Literal(OIDE_PROTOCOL_VERSION),
    theme: ThemeIdSchema,
  }),
  Type.Object({
    type: Type.Literal("oide:set-files"),
    protocolVersion: Type.Literal(OIDE_PROTOCOL_VERSION),
    files: Type.Array(EmbedFileSchema),
  }),
  Type.Object({
    type: Type.Literal("oide:run"),
    protocolVersion: Type.Literal(OIDE_PROTOCOL_VERSION),
    stdin: Type.Optional(Type.String()),
  }),
  Type.Object({
    type: Type.Literal("oide:run-tests"),
    protocolVersion: Type.Literal(OIDE_PROTOCOL_VERSION),
  }),
  Type.Object({
    type: Type.Literal("oide:request-snapshot"),
    protocolVersion: Type.Literal(OIDE_PROTOCOL_VERSION),
  }),
]);
export type EmbedHostToFrameMessage = Static<typeof EmbedHostToFrameMessageSchema>;

/**
 * Messages sent from the Zone 3 embed iframe back to the host page with strict `targetOrigin`.
 */
export const EmbedFrameToHostMessageSchema = Type.Union([
  Type.Object({
    type: Type.Literal("oide:ready"),
    protocolVersion: Type.Literal(OIDE_PROTOCOL_VERSION),
    moduleKind: ModuleKindSchema,
  }),
  Type.Object({
    type: Type.Literal("oide:resize"),
    protocolVersion: Type.Literal(OIDE_PROTOCOL_VERSION),
    heightPx: Type.Integer({ minimum: 0 }),
  }),
  Type.Object({
    type: Type.Literal("oide:state-changed"),
    protocolVersion: Type.Literal(OIDE_PROTOCOL_VERSION),
    dirty: Type.Boolean(),
    contentSha256: Type.Optional(Sha256HexSchema),
  }),
  Type.Object({
    type: Type.Literal("oide:run-complete"),
    protocolVersion: Type.Literal(OIDE_PROTOCOL_VERSION),
    status: Type.Union([
      Type.Literal("ok"),
      Type.Literal("compile_error"),
      Type.Literal("runtime_error"),
      Type.Literal("timeout"),
      Type.Literal("unsupported"),
    ]),
    executed: Type.Optional(Type.Boolean()),
    stdout: Type.String(),
    stderr: Type.String(),
    diagnosticCount: Type.Integer({ minimum: 0 }),
  }),
  Type.Object({
    type: Type.Literal("oide:tests-complete"),
    protocolVersion: Type.Literal(OIDE_PROTOCOL_VERSION),
    passed: Type.Boolean(),
    passedCount: Type.Integer({ minimum: 0 }),
    totalCount: Type.Integer({ minimum: 0 }),
    status: Type.Optional(
      Type.Union([
        Type.Literal("ok"),
        Type.Literal("failed"),
        Type.Literal("unsupported"),
      ]),
    ),
    executed: Type.Optional(Type.Boolean()),
    message: Type.Optional(Type.String()),
  }),
  Type.Object({
    type: Type.Literal("oide:export-snapshot"),
    protocolVersion: Type.Literal(OIDE_PROTOCOL_VERSION),
    moduleKind: ModuleKindSchema,
    files: Type.Array(EmbedFileSchema),
    hashPayload: Type.Optional(Type.String({ minLength: 1 })),
  }),
]);
export type EmbedFrameToHostMessage = Static<typeof EmbedFrameToHostMessageSchema>;
