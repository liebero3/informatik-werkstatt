import { Type, type Static } from "typebox";
import {
  IsoUtcTimestampSchema,
  OIDE_PROTOCOL_VERSION,
  SchoolRoleSchema,
  ThemeIdSchema,
  UiProfileIdSchema,
} from "./common.js";

/**
 * Supported authentication methods across standalone, LMS, classroom QR, and exam hot-swap flows.
 */
export const AuthMethodSchema = Type.Union([
  Type.Literal("oidc"),
  Type.Literal("lti13"),
  Type.Literal("lti11"),
  Type.Literal("password"),
  Type.Literal("qr_card"),
  Type.Literal("hotswap"),
]);
export type AuthMethod = Static<typeof AuthMethodSchema>;

/**
 * Client device environment class.
 */
export const DeviceKindSchema = Type.Union([
  Type.Literal("web"),
  Type.Literal("ipad_native"),
  Type.Literal("embed"),
]);
export type DeviceKind = Static<typeof DeviceKindSchema>;

/**
 * Discriminated union describing the authorization scope of an active user session.
 */
export const SessionScopeSchema = Type.Union([
  Type.Object({
    kind: Type.Literal("full"),
  }),
  Type.Object({
    kind: Type.Literal("qr_lesson"),
    courseId: Type.String({ minLength: 1 }),
    expiresAt: IsoUtcTimestampSchema,
  }),
  Type.Object({
    kind: Type.Literal("exam_only"),
    examAttemptId: Type.String({ minLength: 1 }),
  }),
]);
export type SessionScope = Static<typeof SessionScopeSchema>;

/**
 * Authenticated principal metadata attached to user sessions and `/api/v2/auth/me`.
 */
export const PrincipalSchema = Type.Object({
  userId: Type.String({ minLength: 1 }),
  schoolId: Type.String({ minLength: 1 }),
  username: Type.String({ minLength: 1 }),
  displayName: Type.String({ minLength: 1 }),
  schoolRole: SchoolRoleSchema,
  authMethod: AuthMethodSchema,
  sharedDevice: Type.Boolean(),
  deviceKind: DeviceKindSchema,
  sessionScope: SessionScopeSchema,
  examLockAttemptId: Type.Optional(Type.String({ minLength: 1 })),
});
export type Principal = Static<typeof PrincipalSchema>;

/**
 * Bounded per-user UI and editor preferences persisted in `users.app_state_json`
 * for authenticated, non-shared-device sessions.
 */
export const UserUiPreferencesSchema = Type.Object(
  {
    theme: Type.Optional(ThemeIdSchema),
    profile: Type.Optional(UiProfileIdSchema),
    editorFontSizePx: Type.Optional(Type.Integer({ minimum: 12, maximum: 24 })),
    editorWordWrap: Type.Optional(Type.Boolean()),
    editorTabSize: Type.Optional(
      Type.Union([Type.Literal(2), Type.Literal(4)]),
    ),
  },
  { additionalProperties: false },
);
export type UserUiPreferences = Static<typeof UserUiPreferencesSchema>;

/**
 * Response payload for `PATCH /api/v2/auth/preferences`.
 */
export const AuthPreferencesResponseSchema = Type.Object({
  preferences: UserUiPreferencesSchema,
});
export type AuthPreferencesResponse = Static<
  typeof AuthPreferencesResponseSchema
>;

/**
 * Payload of `GET` and `PUT /api/v2/auth/ai-feedback`: whether learners object to having their
 * submissions read by an AI agent. Belongs to the account, not to the device.
 */
export const AiFeedbackSettingSchema = Type.Object(
  { optOut: Type.Boolean() },
  { additionalProperties: false },
);
export type AiFeedbackSetting = Static<typeof AiFeedbackSettingSchema>;

/**
 * Response payload for `GET /api/v2/auth/me`.
 */
export const AuthMeResponseSchema = Type.Object({
  principal: PrincipalSchema,
  protocolVersion: Type.Literal(OIDE_PROTOCOL_VERSION),
  serverTime: IsoUtcTimestampSchema,
  csrfToken: Type.Optional(Type.String({ minLength: 1 })),
  preferences: Type.Optional(UserUiPreferencesSchema),
});
export type AuthMeResponse = Static<typeof AuthMeResponseSchema>;

/**
 * Request payload for exchanging a one-time handoff/launch token for an in-memory Bearer token
 * (used for Safari cross-origin iframe and shared-device flows without third-party cookies).
 */
export const TokenExchangeRequestSchema = Type.Object(
  {
    exchangeToken: Type.String({ minLength: 16 }),
    deviceKind: Type.Optional(DeviceKindSchema),
  },
  { additionalProperties: false },
);
export type TokenExchangeRequest = Static<typeof TokenExchangeRequestSchema>;

/**
 * Request payload for `POST /api/v2/auth/handoff`: a page signed in with a Bearer token registers
 * a one-time code (24 random bytes, base64url) that the page it opens exchanges for the same session.
 */
export const TokenHandoffRequestSchema = Type.Object(
  { exchangeToken: Type.String({ pattern: "^[A-Za-z0-9_-]{32}$" }) },
  { additionalProperties: false },
);
export type TokenHandoffRequest = Static<typeof TokenHandoffRequestSchema>;

/**
 * Response payload for one-time token exchange returning an `oides_` Bearer session token.
 */
export const TokenExchangeResponseSchema = Type.Object({
  accessToken: Type.String({ minLength: 16 }),
  tokenType: Type.Literal("Bearer"),
  expiresAt: IsoUtcTimestampSchema,
  principal: PrincipalSchema,
});
export type TokenExchangeResponse = Static<typeof TokenExchangeResponseSchema>;

/**
 * Declarative route authentication policy modes enforced at server boot.
 */
export const RouteAuthModeSchema = Type.Union([
  Type.Literal("public"),
  Type.Literal("user"),
  Type.Literal("beamer-token"),
  Type.Literal("agent-only"),
  Type.Literal("dock-signed"),
]);
export type RouteAuthMode = Static<typeof RouteAuthModeSchema>;
