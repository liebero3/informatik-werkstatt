import { Type, type Static } from "typebox";

/**
 * Allowed procedure complexity in Kl. 6 Blocks tasks (`runtime.blocks.allowProcedures`).
 */
export const BlocksProcedureModeSchema = Type.Union([
  Type.Literal("none"),
  Type.Literal("simple"),
  Type.Literal("params"),
]);
export type BlocksProcedureMode = Static<typeof BlocksProcedureModeSchema>;

/**
 * Blocks workshop toolbox & policy configuration in `oide.yaml` (`runtime.blocks`)
 * and `WorkspaceDetail.blocksPolicy`.
 * Kept in its own leaf module so Zone-1 web bundles never pull in `oide-yaml.ts`.
 */
export const BlocksRuntimeConfigSchema = Type.Object(
  {
    toolboxProfile: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    maxBlocks: Type.Optional(Type.Integer({ minimum: 1, maximum: 512 })),
    allowedBlocks: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 64 }),
    ),
    allowedOperators: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 32 }), { maxItems: 32 }),
    ),
    allowVariables: Type.Optional(Type.Boolean()),
    allowProcedures: Type.Optional(BlocksProcedureModeSchema),
    blockQuotas: Type.Optional(
      Type.Unsafe<Record<string, number>>({
        type: "object",
        patternProperties: {
          "^.{1,64}$": { type: "integer", minimum: 0, maximum: 512 },
        },
        additionalProperties: false,
      }),
    ),
    allowExtraBlocksToggle: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
export type BlocksRuntimeConfig = Static<typeof BlocksRuntimeConfigSchema>;
