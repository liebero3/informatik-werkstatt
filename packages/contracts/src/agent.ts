import { Type, type Static } from "typebox";
import { IsoUtcTimestampSchema, OIDE_PROTOCOL_VERSION } from "./common.js";

/**
 * All twelve canonical Agent-API 2.0 capability scopes.
 */
export const ALL_AGENT_SCOPES = [
  "submissions:read",
  "submissions:solutions",
  "hints:draft",
  "hints:publish",
  "plenum:draft",
  "templates:read",
  "templates:sync",
  "bugs:read",
  "bugs:triage",
  "bugs:verify",
  "analytics:read",
  "events:stream",
] as const;

export const AgentScopeSchema = Type.Union([
  Type.Literal("submissions:read"),
  Type.Literal("submissions:solutions"),
  Type.Literal("hints:draft"),
  Type.Literal("hints:publish"),
  Type.Literal("plenum:draft"),
  Type.Literal("templates:read"),
  Type.Literal("templates:sync"),
  Type.Literal("bugs:read"),
  Type.Literal("bugs:triage"),
  Type.Literal("bugs:verify"),
  Type.Literal("analytics:read"),
  Type.Literal("events:stream"),
]);
export type AgentScope = Static<typeof AgentScopeSchema>;

/**
 * Named TTL and rotation profiles for Agent-API 2.0 keys (`oidea2_<kid12>_<sec43>`).
 */
export const AgentKeyProfileSchema = Type.Union([
  Type.Literal("interactive-mcp"),
  Type.Literal("nightly-daemon"),
  Type.Literal("gitops-ci"),
  Type.Literal("bug-triage"),
]);
export type AgentKeyProfile = Static<typeof AgentKeyProfileSchema>;

/**
 * Response payload for `GET /api/v2/agent/me`, used by `oide mcp` to register
 * only the tools authorized by the active key's granted scopes.
 */
export const AgentMeResponseSchema = Type.Object({
  keyId: Type.String({ minLength: 1 }),
  keyPublicId: Type.Optional(Type.String({ minLength: 1 })),
  name: Type.String({ minLength: 1 }),
  profile: AgentKeyProfileSchema,
  scopes: Type.Array(AgentScopeSchema),
  schoolId: Type.String({ minLength: 1 }),
  expiresAt: IsoUtcTimestampSchema,
  rotatedGraceUntil: Type.Optional(IsoUtcTimestampSchema),
  allowedCourses: Type.Optional(
    Type.Union([Type.Array(Type.String({ minLength: 1 })), Type.Null()]),
  ),
  allowedNamespaces: Type.Optional(
    Type.Union([Type.Array(Type.String({ minLength: 1 })), Type.Null()]),
  ),
  protocolVersion: Type.Literal(OIDE_PROTOCOL_VERSION),
});
export type AgentMeResponse = Static<typeof AgentMeResponseSchema>;
