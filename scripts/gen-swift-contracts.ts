import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  ApiErrorSchema,
  AppAttestEventKindSchema,
  AuthMeResponseSchema,
  AuthMethodSchema,
  BEARER_SESSION_PREFIX,
  DeviceKindSchema,
  ExamLifecycleStateSchema,
  FileSaveOutcomeSchema,
  FileSaveRequestSchema,
  FileSaveResponseSchema,
  ModuleKindSchema,
  NativeDeviceModeSchema,
  NativeDiagnosticsSchema,
  NativeEnvironmentSchema,
  NativeLockMechanismSchema,
  NativeMemoryPressureSchema,
  OIDE_API_PREFIX,
  OIDE_PROTOCOL_VERSION,
  PrincipalSchema,
  SESSION_COOKIE_NAME,
  SchoolRoleSchema,
  SessionScopeSchema,
  StreamEvictionReasonSchema,
  ThemeIdSchema,
  TokenExchangeRequestSchema,
  TokenExchangeResponseSchema,
  UiProfileIdSchema,
  UserUiPreferencesSchema,
} from "../packages/contracts/dist/index.js";

/**
 * Minimal JSON Schema node shape emitted by TypeBox 1.x at runtime.
 */
export interface JsonSchemaNode {
  readonly type?: string;
  readonly const?: string | number | boolean;
  readonly anyOf?: readonly JsonSchemaNode[];
  readonly properties?: Readonly<Record<string, JsonSchemaNode>>;
  readonly required?: readonly string[];
  readonly items?: JsonSchemaNode;
  readonly additionalProperties?: boolean;
  readonly pattern?: string;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly minimum?: number;
  readonly maximum?: number;
}

export interface NamedSchemaEntry {
  readonly name: string;
  readonly doc: string;
  readonly schema: JsonSchemaNode;
  readonly discriminator?: string;
}

export interface SwiftGenerationResult {
  readonly content: string;
  readonly schemaSha256: string;
  readonly typeCount: number;
}

export interface SwiftDriftCheckResult {
  readonly inSync: boolean;
  readonly targetPath: string;
  readonly schemaSha256: string;
  readonly reason?: string;
}

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(SCRIPT_DIR, "..");
export const DEFAULT_OUTPUT_PATH = resolve(
  REPO_ROOT,
  "apps/ipad/Sources/Generated/OideContracts.swift",
);

/**
 * Produces a deterministic canonical JSON string with recursively sorted object keys
 * so schema structural matching and SHA-256 checksums are 100% reproducible.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const entries = keys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
  return `{${entries.join(",")}}`;
}

/**
 * Converts a wire literal (e.g. `exam.lock_entered`, `shared_cart`, `getEnvironment`,
 * `nativeSaveAck`) into an idiomatic lowerCamelCase Swift enum case identifier while
 * preserving existing camelCase boundaries.
 */
export function toSwiftCaseName(raw: string): string {
  const parts = raw
    .split(/[^A-Za-z0-9]+/)
    .filter((segment) => segment.length > 0);
  if (parts.length === 0) {
    return "unknown";
  }
  const combined = parts
    .map((segment, index) => {
      const isAllUpper = segment === segment.toUpperCase() && /[A-Z]/.test(segment);
      const normalized = isAllUpper ? segment.toLowerCase() : segment;
      if (index === 0) {
        return normalized.charAt(0).toLowerCase() + normalized.slice(1);
      }
      return normalized.charAt(0).toUpperCase() + normalized.slice(1);
    })
    .join("");
  const escaped = SWIFT_KEYWORDS.has(combined) ? `\`${combined}\`` : combined;
  return /^[0-9]/.test(escaped) ? `_${escaped}` : escaped;
}

const SWIFT_KEYWORDS: ReadonlySet<string> = new Set([
  "associatedtype",
  "class",
  "deinit",
  "enum",
  "extension",
  "fileprivate",
  "func",
  "import",
  "init",
  "inout",
  "internal",
  "let",
  "open",
  "operator",
  "private",
  "protocol",
  "public",
  "rethrows",
  "static",
  "struct",
  "subscript",
  "typealias",
  "var",
  "break",
  "case",
  "continue",
  "default",
  "defer",
  "do",
  "else",
  "fallthrough",
  "for",
  "guard",
  "if",
  "in",
  "repeat",
  "return",
  "switch",
  "where",
  "while",
  "as",
  "false",
  "is",
  "nil",
  "self",
  "Self",
  "super",
  "throw",
  "throws",
  "true",
  "try",
]);

function escapeSwiftIdentifier(name: string): string {
  return SWIFT_KEYWORDS.has(name) ? `\`${name}\`` : name;
}

/**
 * Wire schemas for the TypeScript interfaces in `packages/contracts/src/native-bridge.ts`
 * and iPadOS thin-app exam/bridge payloads.
 */
const ExamPartSchema: JsonSchemaNode = {
  anyOf: [
    { type: "string", const: "a" },
    { type: "string", const: "b" },
  ],
};

const NativeCommandEventSchema: JsonSchemaNode = {
  type: "object",
  required: ["command", "timestamp"],
  properties: {
    command: { type: "string", minLength: 1 },
    timestamp: { type: "string", minLength: 1 },
  },
  additionalProperties: false,
};

const NativeDirtyFileSnapshotSchema: JsonSchemaNode = {
  type: "object",
  required: [
    "workspaceId",
    "fileId",
    "content",
    "expectedVersion",
    "clientSessionId",
    "clientSeq",
  ],
  properties: {
    workspaceId: { type: "string", minLength: 1 },
    fileId: { type: "string", minLength: 1 },
    content: { type: "string" },
    expectedVersion: { type: "integer", minimum: 0 },
    clientSessionId: { type: "string", minLength: 1 },
    clientSeq: { type: "integer", minimum: 0 },
  },
  additionalProperties: false,
};

const NativeSaveAckEventSchema: JsonSchemaNode = {
  type: "object",
  required: ["workspaceId", "fileId", "outcome", "version", "savedAt"],
  properties: {
    workspaceId: { type: "string", minLength: 1 },
    fileId: { type: "string", minLength: 1 },
    outcome: FileSaveOutcomeSchema as JsonSchemaNode,
    version: { type: "integer", minimum: 0 },
    savedAt: { type: "string", minLength: 1 },
    clientSessionId: { type: "string", minLength: 1 },
    clientSeq: { type: "integer", minimum: 0 },
    contentSha256: { type: "string" },
    showcaseOptOut: { type: "boolean" },
    serverContent: { type: "string" },
    serverVersion: { type: "integer", minimum: 0 },
    conflictBackupArtifactId: { type: "string", minLength: 1 },
  },
  additionalProperties: false,
};

const NativeExamEventSchema: JsonSchemaNode = {
  type: "object",
  required: ["kind", "examAttemptId", "occurredAt"],
  properties: {
    kind: AppAttestEventKindSchema as JsonSchemaNode,
    examAttemptId: { type: "string", minLength: 1 },
    part: ExamPartSchema,
    detail: { type: "string" },
    occurredAt: { type: "string", minLength: 1 },
  },
  additionalProperties: false,
};

const NativeEditorContextSchema: JsonSchemaNode = {
  type: "object",
  required: ["moduleKind", "readOnly", "inExam"],
  properties: {
    moduleKind: ModuleKindSchema as JsonSchemaNode,
    readOnly: { type: "boolean" },
    inExam: { type: "boolean" },
    filePath: { type: "string", minLength: 1 },
    canRunTests: { type: "boolean" },
    tabSize: { type: "integer", minimum: 1, maximum: 8 },
  },
  additionalProperties: false,
};

const NativeFlushOfflineResultSchema: JsonSchemaNode = {
  type: "object",
  required: ["flushedCount", "remainingCount"],
  properties: {
    flushedCount: { type: "integer", minimum: 0 },
    remainingCount: { type: "integer", minimum: 0 },
  },
  additionalProperties: false,
};

const NativeExamSubmitReceiptSchema: JsonSchemaNode = {
  type: "object",
  required: ["receipt", "submittedAt"],
  properties: {
    receipt: { type: "string", minLength: 1 },
    submittedAt: { type: "string", minLength: 1 },
  },
  additionalProperties: false,
};

const ExamAllowanceSchema: JsonSchemaNode = {
  type: "object",
  required: [
    "extraTimeMinutes",
    "allowsAccessibilitySpeech",
    "allowsDictation",
    "allowsSpellCheck",
  ],
  properties: {
    extraTimeMinutes: { type: "integer", minimum: 0 },
    allowsAccessibilitySpeech: { type: "boolean" },
    allowsDictation: { type: "boolean" },
    allowsSpellCheck: { type: "boolean" },
  },
  additionalProperties: false,
};

const OfflinePinChallengeSchema: JsonSchemaNode = {
  type: "object",
  required: ["examAttemptId", "deviceChallenge", "timeBucketMinutes", "issuedAt"],
  properties: {
    examAttemptId: { type: "string", minLength: 1 },
    deviceChallenge: { type: "string", minLength: 4, maxLength: 4 },
    timeBucketMinutes: { type: "integer", minimum: 0 },
    issuedAt: { type: "string", minLength: 1 },
  },
  additionalProperties: false,
};

const NativeExamTicketSchema: JsonSchemaNode = {
  type: "object",
  required: [
    "examId",
    "examAttemptId",
    "title",
    "idePartBUrl",
    "allowedUrlPrefixes",
    "deadlineAt",
    "serverTime",
    "allowance",
  ],
  properties: {
    examId: { type: "string", minLength: 1 },
    examAttemptId: { type: "string", minLength: 1 },
    title: { type: "string", minLength: 1 },
    moodlePartAUrl: { type: "string", minLength: 1 },
    idePartBUrl: { type: "string", minLength: 1 },
    allowedUrlPrefixes: { type: "array", items: { type: "string", minLength: 1 } },
    deadlineAt: { type: "string", minLength: 1 },
    serverTime: { type: "string", minLength: 1 },
    allowance: ExamAllowanceSchema,
    offlineSeedB64: { type: "string", minLength: 1 },
  },
  additionalProperties: false,
};

const NativeExamStatusSchema: JsonSchemaNode = {
  type: "object",
  required: [
    "examId",
    "examAttemptId",
    "lifecycleState",
    "lockMechanism",
    "activePart",
    "serverOffsetMs",
    "allowance",
    "screenCaptured",
  ],
  properties: {
    examId: { type: "string", minLength: 1 },
    examAttemptId: { type: "string", minLength: 1 },
    lifecycleState: ExamLifecycleStateSchema as JsonSchemaNode,
    lockMechanism: NativeLockMechanismSchema as JsonSchemaNode,
    activePart: ExamPartSchema,
    serverOffsetMs: { type: "integer" },
    deadlineAt: { type: "string", minLength: 1 },
    allowance: ExamAllowanceSchema,
    screenCaptured: { type: "boolean" },
  },
  additionalProperties: false,
};

const NativeBridgeWebToHostMessageSchema: JsonSchemaNode = {
  anyOf: [
    {
      type: "object",
      required: ["type", "requestId"],
      properties: {
        type: { type: "string", const: "getEnvironment" },
        requestId: { type: "string", minLength: 1 },
      },
    },
    {
      type: "object",
      required: ["type", "requestId"],
      properties: {
        type: { type: "string", const: "getDiagnostics" },
        requestId: { type: "string", minLength: 1 },
      },
    },
    {
      type: "object",
      required: ["type", "requestId"],
      properties: {
        type: { type: "string", const: "loginKeycloak" },
        requestId: { type: "string", minLength: 1 },
      },
    },
    {
      type: "object",
      required: ["type", "requestId"],
      properties: {
        type: { type: "string", const: "scanQrLogin" },
        requestId: { type: "string", minLength: 1 },
      },
    },
    {
      type: "object",
      required: ["type", "requestId"],
      properties: {
        type: { type: "string", const: "wipeSharedDevice" },
        requestId: { type: "string", minLength: 1 },
      },
    },
    {
      type: "object",
      required: ["type", "context"],
      properties: {
        type: { type: "string", const: "setEditorContext" },
        context: NativeEditorContextSchema,
      },
    },
    {
      type: "object",
      required: ["type"],
      properties: {
        type: { type: "string", const: "setAuthToken" },
        token: { type: "string" },
      },
    },
    {
      type: "object",
      required: ["type", "requestId", "snapshots"],
      properties: {
        type: { type: "string", const: "dirtySnapshotResponse" },
        requestId: { type: "string", minLength: 1 },
        snapshots: { type: "array", items: NativeDirtyFileSnapshotSchema },
      },
    },
    {
      type: "object",
      required: ["type", "requestId"],
      properties: {
        type: { type: "string", const: "flushPendingOfflineSaves" },
        requestId: { type: "string", minLength: 1 },
      },
    },
    {
      type: "object",
      required: ["type", "requestId", "ticket"],
      properties: {
        type: { type: "string", const: "startExamFromTicket" },
        requestId: { type: "string", minLength: 1 },
        ticket: { type: "string", minLength: 1 },
      },
    },
    {
      type: "object",
      required: ["type", "requestId", "part"],
      properties: {
        type: { type: "string", const: "switchExamPart" },
        requestId: { type: "string", minLength: 1 },
        part: ExamPartSchema,
      },
    },
    {
      type: "object",
      required: ["type", "requestId"],
      properties: {
        type: { type: "string", const: "submitExamAndUnlock" },
        requestId: { type: "string", minLength: 1 },
      },
    },
    {
      type: "object",
      required: ["type", "requestId"],
      properties: {
        type: { type: "string", const: "claimHotSwapViaQr" },
        requestId: { type: "string", minLength: 1 },
      },
    },
  ],
};

const NativeBridgeHostToWebEventSchema: JsonSchemaNode = {
  anyOf: [
    {
      type: "object",
      required: ["type", "event"],
      properties: {
        type: { type: "string", const: "command" },
        event: NativeCommandEventSchema,
      },
    },
    {
      type: "object",
      required: ["type", "text"],
      properties: {
        type: { type: "string", const: "insertText" },
        text: { type: "string" },
      },
    },
    {
      type: "object",
      required: ["type", "ack"],
      properties: {
        type: { type: "string", const: "nativeSaveAck" },
        ack: NativeSaveAckEventSchema,
      },
    },
    {
      type: "object",
      required: ["type", "event"],
      properties: {
        type: { type: "string", const: "examEvent" },
        event: NativeExamEventSchema,
      },
    },
    {
      type: "object",
      required: ["type", "requestId"],
      properties: {
        type: { type: "string", const: "requestDirtySnapshots" },
        requestId: { type: "string", minLength: 1 },
      },
    },
  ],
};

/**
 * Ordered registry of all TypeBox & bridge contracts emitted into `OideContracts.swift`.
 * Order is deterministic and topologically sorted (enums/leaf types before composites).
 */
export const CONTRACT_REGISTRY: readonly NamedSchemaEntry[] = [
  // Common & Auth enums
  {
    name: "ModuleKind",
    doc: "Instructional workbench module identifier (`packages/contracts/src/common.ts`).",
    schema: ModuleKindSchema as JsonSchemaNode,
  },
  {
    name: "SchoolRole",
    doc: "School-wide identity role (`packages/contracts/src/common.ts`).",
    schema: SchoolRoleSchema as JsonSchemaNode,
  },
  {
    name: "AuthMethod",
    doc: "Supported authentication method (`packages/contracts/src/auth.ts`).",
    schema: AuthMethodSchema as JsonSchemaNode,
  },
  {
    name: "DeviceKind",
    doc: "Client device environment class (`packages/contracts/src/auth.ts`).",
    schema: DeviceKindSchema as JsonSchemaNode,
  },
  {
    name: "SessionScope",
    doc: "Authorization scope of an active user session (`packages/contracts/src/auth.ts`).",
    schema: SessionScopeSchema as JsonSchemaNode,
    discriminator: "kind",
  },
  // Native bridge enums
  {
    name: "AppAttestEventKind",
    doc: "Four hardware-attested Apple App Attest exam lifecycle event kinds (`packages/contracts/src/native-bridge.ts`).",
    schema: AppAttestEventKindSchema as JsonSchemaNode,
  },
  {
    name: "NativeLockMechanism",
    doc: "Native iPadOS exam lock mechanism in use (`packages/contracts/src/native-bridge.ts`).",
    schema: NativeLockMechanismSchema as JsonSchemaNode,
  },
  {
    name: "NativeMemoryPressure",
    doc: "Native device memory pressure indicator (`packages/contracts/src/native-bridge.ts`).",
    schema: NativeMemoryPressureSchema as JsonSchemaNode,
  },
  {
    name: "NativeDeviceMode",
    doc: "Jamf managed device mode for the iPadOS thin shell (`packages/contracts/src/native-bridge.ts`).",
    schema: NativeDeviceModeSchema as JsonSchemaNode,
  },
  {
    name: "ExamPart",
    doc: "Active part in a dual-WebView exam session (`a` = Moodle, `b` = IDE).",
    schema: ExamPartSchema,
  },
  // Realtime & Workspace enums
  {
    name: "ExamLifecycleState",
    doc: "Exam lifecycle state communicated over realtime SSE streams (`packages/contracts/src/realtime.ts`).",
    schema: ExamLifecycleStateSchema as JsonSchemaNode,
  },
  {
    name: "StreamEvictionReason",
    doc: "Reason why an active SSE stream was evicted (`packages/contracts/src/realtime.ts`).",
    schema: StreamEvictionReasonSchema as JsonSchemaNode,
  },
  {
    name: "FileSaveOutcome",
    doc: "Deterministic Same-Session-OCC file save outcome (`packages/contracts/src/workspace.ts`).",
    schema: FileSaveOutcomeSchema as JsonSchemaNode,
  },
  // Auth & Error DTOs
  {
    name: "ThemeId",
    doc: "Built-in visual themes including high-contrast accessibility variants (`packages/contracts/src/common.ts`).",
    schema: ThemeIdSchema as JsonSchemaNode,
  },
  {
    name: "UiProfileId",
    doc: "Declarative age-appropriate UI profiles (`packages/contracts/src/common.ts`).",
    schema: UiProfileIdSchema as JsonSchemaNode,
  },
  {
    name: "UserUiPreferences",
    doc: "Bounded per-user UI and editor preferences (`packages/contracts/src/auth.ts`).",
    schema: UserUiPreferencesSchema as unknown as JsonSchemaNode,
  },
  {
    name: "Principal",
    doc: "Authenticated principal metadata (`packages/contracts/src/auth.ts`).",
    schema: PrincipalSchema as JsonSchemaNode,
  },
  {
    name: "AuthMeResponse",
    doc: "Response payload for `GET /api/v2/auth/me` (`packages/contracts/src/auth.ts`).",
    schema: AuthMeResponseSchema as unknown as JsonSchemaNode,
  },
  {
    name: "TokenExchangeRequest",
    doc: "Request payload for `POST /api/v2/auth/exchange` (`packages/contracts/src/auth.ts`).",
    schema: TokenExchangeRequestSchema as JsonSchemaNode,
  },
  {
    name: "TokenExchangeResponse",
    doc: "Response payload for `POST /api/v2/auth/exchange` (`packages/contracts/src/auth.ts`).",
    schema: TokenExchangeResponseSchema as JsonSchemaNode,
  },
  {
    name: "ApiError",
    doc: "Standardized JSON error envelope (`packages/contracts/src/common.ts`).",
    schema: ApiErrorSchema as JsonSchemaNode,
  },
  // Workspace file save DTOs (used by BackgroundSaveManager)
  {
    name: "FileSaveRequest",
    doc: "Request body for `PUT /api/v2/workspaces/:wsId/files/:fileId` (`packages/contracts/src/workspace.ts`).",
    schema: FileSaveRequestSchema as JsonSchemaNode,
  },
  {
    name: "FileSaveResponse",
    doc: "Response payload for `PUT /api/v2/workspaces/:wsId/files/:fileId` (`packages/contracts/src/workspace.ts`).",
    schema: FileSaveResponseSchema as JsonSchemaNode,
  },
  // Native bridge DTOs
  {
    name: "NativeDiagnostics",
    doc: "Strictly PII-free native diagnostics snapshot (`packages/contracts/src/native-bridge.ts`).",
    schema: NativeDiagnosticsSchema as JsonSchemaNode,
  },
  {
    name: "NativeEnvironment",
    doc: "Static environment capabilities exposed by `window.oideNative.getEnvironment()` (`packages/contracts/src/native-bridge.ts`).",
    schema: NativeEnvironmentSchema as JsonSchemaNode,
  },
  {
    name: "NativeCommandEvent",
    doc: "Native keyboard or shell command dispatched from UIKit `UIKeyCommand` (`packages/contracts/src/native-bridge.ts`).",
    schema: NativeCommandEventSchema,
  },
  {
    name: "NativeDirtyFileSnapshot",
    doc: "Dirty file snapshot returned by the web workbench before iPadOS backgrounding (`packages/contracts/src/native-bridge.ts`).",
    schema: NativeDirtyFileSnapshotSchema,
  },
  {
    name: "NativeSaveAckEvent",
    doc: "Acknowledgement emitted by `BackgroundSaveManager` after an HTTP PUT completes (`packages/contracts/src/native-bridge.ts`).",
    schema: NativeSaveAckEventSchema,
  },
  {
    name: "NativeExamEvent",
    doc: "Exam lifecycle event emitted by the native iPadOS lock container (`packages/contracts/src/native-bridge.ts`).",
    schema: NativeExamEventSchema,
  },
  {
    name: "NativeEditorContext",
    doc: "Editor context reported to `CodeAccessoryBar` (`packages/contracts/src/native-bridge.ts`).",
    schema: NativeEditorContextSchema,
  },
  {
    name: "NativeFlushOfflineResult",
    doc: "Result payload for `window.oideNative.flushPendingOfflineSaves()`.",
    schema: NativeFlushOfflineResultSchema,
  },
  {
    name: "NativeExamSubmitReceipt",
    doc: "Result payload for `window.oideNative.submitExamAndUnlock()`.",
    schema: NativeExamSubmitReceiptSchema,
  },
  // Exam & offline unlock DTOs
  {
    name: "ExamAllowance",
    doc: "Individual student exam accommodations applied to AAC/ASAM sessions.",
    schema: ExamAllowanceSchema,
  },
  {
    name: "OfflinePinChallenge",
    doc: "Tier-1 device-bound offline emergency unlock challenge parameters.",
    schema: OfflinePinChallengeSchema,
  },
  {
    name: "NativeExamTicket",
    doc: "Signed exam launch ticket parsed by `DualExamContainerVC`.",
    schema: NativeExamTicketSchema,
  },
  {
    name: "NativeExamStatus",
    doc: "Live status snapshot of an active native iPadOS exam session.",
    schema: NativeExamStatusSchema,
  },
  // Bidirectional WKWebView bridge envelopes
  {
    name: "NativeBridgeWebToHostMessage",
    doc: "Discriminated union of messages posted from `window.oideNative` (v1) to Swift `WKScriptMessageHandler`.",
    schema: NativeBridgeWebToHostMessageSchema,
    discriminator: "type",
  },
  {
    name: "NativeBridgeHostToWebEvent",
    doc: "Discriminated union of events pushed from Swift native shell into `window.oideNative` (v1).",
    schema: NativeBridgeHostToWebEventSchema,
    discriminator: "type",
  },
];

function isStringLiteralUnion(node: JsonSchemaNode): node is JsonSchemaNode & {
  readonly anyOf: readonly (JsonSchemaNode & { readonly const: string })[];
} {
  return (
    Array.isArray(node.anyOf) &&
    node.anyOf.length > 0 &&
    node.anyOf.every(
      (variant) => variant.type === "string" && typeof variant.const === "string",
    )
  );
}

function isDiscriminatedObjectUnion(
  node: JsonSchemaNode,
  discriminator: string,
): boolean {
  return (
    Array.isArray(node.anyOf) &&
    node.anyOf.length > 0 &&
    node.anyOf.every(
      (variant) =>
        variant.type === "object" &&
        variant.properties !== undefined &&
        typeof variant.properties[discriminator]?.const === "string",
    )
  );
}

function resolveSwiftType(
  node: JsonSchemaNode,
  knownTypesByFingerprint: ReadonlyMap<string, string>,
): string {
  const fingerprint = canonicalJson(node);
  const named = knownTypesByFingerprint.get(fingerprint);
  if (named !== undefined) {
    return named;
  }

  if (node.type === "string") {
    return "String";
  }
  if (node.type === "integer") {
    return "Int";
  }
  if (node.type === "number") {
    if (typeof node.const === "number" && Number.isInteger(node.const)) {
      return "Int";
    }
    return "Double";
  }
  if (node.type === "boolean") {
    return "Bool";
  }
  if (node.type === "array" && node.items !== undefined) {
    return `[${resolveSwiftType(node.items, knownTypesByFingerprint)}]`;
  }
  if (
    Array.isArray(node.anyOf) &&
    node.anyOf.length > 0 &&
    node.anyOf.every(
      (variant) =>
        (variant.type === "integer" || variant.type === "number") &&
        typeof variant.const === "number" &&
        Number.isInteger(variant.const),
    )
  ) {
    return "Int";
  }
  // Type.Unknown() in TypeBox 1.x has `{}` (no `type` field)
  if (node.type === undefined && node.anyOf === undefined) {
    return "String";
  }

  throw new Error(`Unsupported JSON Schema node for Swift codegen: ${fingerprint}`);
}

function emitStringEnum(entry: NamedSchemaEntry): string {
  const variants = entry.schema.anyOf ?? [];
  const lines: string[] = [];
  lines.push(`/// ${entry.doc}`);
  lines.push(
    `public enum ${entry.name}: String, Codable, Sendable, Equatable, CaseIterable {`,
  );
  for (const variant of variants) {
    const raw = String(variant.const);
    const caseName = toSwiftCaseName(raw);
    lines.push(`    case ${caseName} = ${JSON.stringify(raw)}`);
  }
  lines.push("}");
  return lines.join("\n");
}

function emitStruct(
  entry: NamedSchemaEntry,
  knownTypesByFingerprint: ReadonlyMap<string, string>,
): string {
  const properties = entry.schema.properties ?? {};
  const requiredSet = new Set(entry.schema.required ?? []);
  const propNames = Object.keys(properties);

  const lines: string[] = [];
  lines.push(`/// ${entry.doc}`);
  lines.push(`public struct ${entry.name}: Codable, Sendable, Equatable {`);

  const fieldDefs: {
    readonly jsonKey: string;
    readonly swiftName: string;
    readonly swiftType: string;
    readonly isOptional: boolean;
  }[] = [];

  for (const jsonKey of propNames) {
    const propSchema = properties[jsonKey];
    if (propSchema === undefined) {
      continue;
    }
    const baseType = resolveSwiftType(propSchema, knownTypesByFingerprint);
    const isOptional = !requiredSet.has(jsonKey);
    const swiftType = isOptional ? `${baseType}?` : baseType;
    const swiftName = escapeSwiftIdentifier(jsonKey);
    fieldDefs.push({ jsonKey, swiftName, swiftType, isOptional });
    lines.push(`    public let ${swiftName}: ${swiftType}`);
  }

  // Public memberwise initializer
  if (fieldDefs.length > 0) {
    lines.push("");
    const initParams = fieldDefs
      .map((f) =>
        f.isOptional
          ? `        ${f.swiftName}: ${f.swiftType} = nil`
          : `        ${f.swiftName}: ${f.swiftType}`,
      )
      .join(",\n");
    lines.push("    public init(");
    lines.push(initParams);
    lines.push("    ) {");
    for (const f of fieldDefs) {
      lines.push(`        self.${f.swiftName} = ${f.swiftName}`);
    }
    lines.push("    }");
  }

  // Explicit CodingKeys matching every TypeScript field name 1:1
  if (fieldDefs.length > 0) {
    lines.push("");
    lines.push("    public enum CodingKeys: String, CodingKey {");
    for (const f of fieldDefs) {
      lines.push(`        case ${f.swiftName} = ${JSON.stringify(f.jsonKey)}`);
    }
    lines.push("    }");
  }

  lines.push("}");
  return lines.join("\n");
}

function emitDiscriminatedUnion(
  entry: NamedSchemaEntry,
  discriminator: string,
  knownTypesByFingerprint: ReadonlyMap<string, string>,
): string {
  const variants = entry.schema.anyOf ?? [];
  const allExtraKeys = new Set<string>([discriminator]);

  interface VariantField {
    readonly jsonKey: string;
    readonly swiftName: string;
    readonly swiftType: string;
    readonly isOptional: boolean;
  }

  interface ParsedVariant {
    readonly tagValue: string;
    readonly caseName: string;
    readonly fields: readonly VariantField[];
  }

  const parsedVariants: ParsedVariant[] = [];

  for (const variant of variants) {
    const props = variant.properties ?? {};
    const tagNode = props[discriminator];
    const tagValue = String(tagNode?.const ?? "");
    const caseName = toSwiftCaseName(tagValue);
    const requiredSet = new Set(variant.required ?? []);
    const fields: VariantField[] = [];

    for (const key of Object.keys(props)) {
      if (key === discriminator) {
        continue;
      }
      const propSchema = props[key];
      if (propSchema === undefined) {
        continue;
      }
      allExtraKeys.add(key);
      const baseType = resolveSwiftType(propSchema, knownTypesByFingerprint);
      const isOptional = !requiredSet.has(key);
      fields.push({
        jsonKey: key,
        swiftName: escapeSwiftIdentifier(key),
        swiftType: isOptional ? `${baseType}?` : baseType,
        isOptional,
      });
    }

    parsedVariants.push({ tagValue, caseName, fields });
  }

  const sortedKeys = Array.from(allExtraKeys).sort((a, b) => {
    if (a === discriminator) return -1;
    if (b === discriminator) return 1;
    return a.localeCompare(b);
  });

  const lines: string[] = [];
  lines.push(`/// ${entry.doc}`);
  lines.push(`public enum ${entry.name}: Codable, Sendable, Equatable {`);

  for (const v of parsedVariants) {
    if (v.fields.length === 0) {
      lines.push(`    case ${v.caseName}`);
    } else {
      const assoc = v.fields
        .map((f) => `${f.swiftName}: ${f.swiftType}`)
        .join(", ");
      lines.push(`    case ${v.caseName}(${assoc})`);
    }
  }

  lines.push("");
  lines.push("    public enum CodingKeys: String, CodingKey {");
  for (const key of sortedKeys) {
    lines.push(`        case ${escapeSwiftIdentifier(key)} = ${JSON.stringify(key)}`);
  }
  lines.push("    }");

  // Decodable conformance
  lines.push("");
  lines.push("    public init(from decoder: Decoder) throws {");
  lines.push("        let container = try decoder.container(keyedBy: CodingKeys.self)");
  lines.push(
    `        let discriminator = try container.decode(String.self, forKey: .${escapeSwiftIdentifier(discriminator)})`,
  );
  lines.push("        switch discriminator {");
  for (const v of parsedVariants) {
    lines.push(`        case ${JSON.stringify(v.tagValue)}:`);
    if (v.fields.length === 0) {
      lines.push(`            self = .${v.caseName}`);
    } else {
      for (const f of v.fields) {
        const base = f.isOptional ? f.swiftType.slice(0, -1) : f.swiftType;
        const decodeFn = f.isOptional ? "decodeIfPresent" : "decode";
        lines.push(
          `            let ${f.swiftName} = try container.${decodeFn}(${base}.self, forKey: .${f.swiftName})`,
        );
      }
      const args = v.fields.map((f) => `${f.swiftName}: ${f.swiftName}`).join(", ");
      lines.push(`            self = .${v.caseName}(${args})`);
    }
  }
  lines.push("        default:");
  lines.push("            throw DecodingError.dataCorruptedError(");
  lines.push(`                forKey: .${escapeSwiftIdentifier(discriminator)},`);
  lines.push("                in: container,");
  lines.push(
    `                debugDescription: "Unknown ${entry.name} ${discriminator}: \\(discriminator)"`,
  );
  lines.push("            )");
  lines.push("        }");
  lines.push("    }");

  // Encodable conformance
  lines.push("");
  lines.push("    public func encode(to encoder: Encoder) throws {");
  lines.push("        var container = encoder.container(keyedBy: CodingKeys.self)");
  lines.push("        switch self {");
  for (const v of parsedVariants) {
    if (v.fields.length === 0) {
      lines.push(`        case .${v.caseName}:`);
      lines.push(
        `            try container.encode(${JSON.stringify(v.tagValue)}, forKey: .${escapeSwiftIdentifier(discriminator)})`,
      );
    } else {
      const bindings = v.fields.map((f) => `let ${f.swiftName}`).join(", ");
      lines.push(`        case .${v.caseName}(${bindings}):`);
      lines.push(
        `            try container.encode(${JSON.stringify(v.tagValue)}, forKey: .${escapeSwiftIdentifier(discriminator)})`,
      );
      for (const f of v.fields) {
        const encodeFn = f.isOptional ? "encodeIfPresent" : "encode";
        lines.push(
          `            try container.${encodeFn}(${f.swiftName}, forKey: .${f.swiftName})`,
        );
      }
    }
  }
  lines.push("        }");
  lines.push("    }");

  lines.push("}");
  return lines.join("\n");
}

/**
 * Generates the complete Swift 6 source file for `apps/ipad/Sources/Generated/OideContracts.swift`
 * deterministically from `packages/contracts`.
 */
export function generateSwiftContracts(
  registry: readonly NamedSchemaEntry[] = CONTRACT_REGISTRY,
): SwiftGenerationResult {
  const knownTypesByFingerprint = new Map<string, string>();
  for (const entry of registry) {
    knownTypesByFingerprint.set(canonicalJson(entry.schema), entry.name);
  }

  const checksumInput = canonicalJson({
    apiPrefix: OIDE_API_PREFIX,
    protocolVersion: OIDE_PROTOCOL_VERSION,
    bearerPrefix: BEARER_SESSION_PREFIX,
    sessionCookieName: SESSION_COOKIE_NAME,
    registry: registry.map((entry) => ({
      name: entry.name,
      discriminator: entry.discriminator ?? null,
      schema: entry.schema,
    })),
  });
  const schemaSha256 = createHash("sha256").update(checksumInput, "utf8").digest("hex");

  const sections: string[] = [];

  sections.push(
    [
      "// DO NOT EDIT — generated by scripts/gen-swift-contracts.ts",
      `// Schema SHA-256: ${schemaSha256}`,
      "// Source: packages/contracts (@oide/contracts)",
      "// Regenerate with: pnpm gen:swift-contracts",
      "",
      "import Foundation",
      "",
      "/// Native bridge protocol version matching `window.oideNative` (v1).",
      "public enum OideNativeBridgeVersion {",
      `    public static let current: Int = ${OIDE_PROTOCOL_VERSION}`,
      "}",
      "",
      "/// Shared wire protocol constants synchronized with `@oide/contracts`.",
      "public enum OideProtocolConstants {",
      `    public static let apiPrefix: String = ${JSON.stringify(OIDE_API_PREFIX)}`,
      `    public static let protocolVersion: Int = ${OIDE_PROTOCOL_VERSION}`,
      `    public static let bearerSessionPrefix: String = ${JSON.stringify(BEARER_SESSION_PREFIX)}`,
      `    public static let sessionCookieName: String = ${JSON.stringify(SESSION_COOKIE_NAME)}`,
      "}",
    ].join("\n"),
  );

  for (const entry of registry) {
    if (isStringLiteralUnion(entry.schema)) {
      sections.push(emitStringEnum(entry));
    } else if (
      entry.discriminator !== undefined &&
      isDiscriminatedObjectUnion(entry.schema, entry.discriminator)
    ) {
      sections.push(
        emitDiscriminatedUnion(entry, entry.discriminator, knownTypesByFingerprint),
      );
    } else if (entry.schema.type === "object") {
      sections.push(emitStruct(entry, knownTypesByFingerprint));
    } else {
      throw new Error(
        `Cannot emit Swift type '${entry.name}': unsupported root schema kind`,
      );
    }
  }

  sections.push(
    [
      "/// Convenience alias matching client-core terminology for authenticated session context.",
      "public typealias ClientAuthContext = AuthMeResponse",
    ].join("\n"),
  );

  const content = `${sections.join("\n\n")}\n`;
  return {
    content,
    schemaSha256,
    typeCount: registry.length,
  };
}

/**
 * Checks whether the file at `targetPath` matches the freshly generated Swift contracts byte-for-byte.
 */
export function checkSwiftContracts(
  targetPath: string = DEFAULT_OUTPUT_PATH,
): SwiftDriftCheckResult {
  const generated = generateSwiftContracts();
  let existing: string;
  try {
    existing = readFileSync(targetPath, "utf8");
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      inSync: false,
      targetPath,
      schemaSha256: generated.schemaSha256,
      reason: `Generated file missing or unreadable (${message}). Run 'pnpm gen:swift-contracts'.`,
    };
  }

  if (existing === generated.content) {
    return {
      inSync: true,
      targetPath,
      schemaSha256: generated.schemaSha256,
    };
  }

  const expectedLines = generated.content.split("\n");
  const actualLines = existing.split("\n");
  const maxLines = Math.max(expectedLines.length, actualLines.length);
  let firstDiffLine = 1;
  for (let i = 0; i < maxLines; i += 1) {
    if (expectedLines[i] !== actualLines[i]) {
      firstDiffLine = i + 1;
      break;
    }
  }

  return {
    inSync: false,
    targetPath,
    schemaSha256: generated.schemaSha256,
    reason: [
      `Swift contracts drifted at line ${firstDiffLine} in ${targetPath}.`,
      `  expected: ${JSON.stringify(expectedLines[firstDiffLine - 1] ?? "<EOF>")}`,
      `  actual:   ${JSON.stringify(actualLines[firstDiffLine - 1] ?? "<EOF>")}`,
      "Run 'pnpm gen:swift-contracts' and commit the updated OideContracts.swift.",
    ].join("\n"),
  };
}

function main(): void {
  const args = process.argv.slice(2);
  const checkMode = args.includes("--check");
  const outputFlagIdx = args.indexOf("--output");
  const targetPath =
    outputFlagIdx !== -1 && args[outputFlagIdx + 1] !== undefined
      ? resolve(args[outputFlagIdx + 1]!)
      : DEFAULT_OUTPUT_PATH;

  if (checkMode) {
    const result = checkSwiftContracts(targetPath);
    if (!result.inSync) {
      console.error(`[swift-contracts] DRIFT DETECTED:\n${result.reason}`);
      process.exitCode = 1;
      return;
    }
    console.log(
      `[swift-contracts] IN SYNC (${result.schemaSha256.slice(0, 12)}) -> ${result.targetPath}`,
    );
    return;
  }

  const generated = generateSwiftContracts();
  mkdirSync(dirname(targetPath), { recursive: true });
  writeFileSync(targetPath, generated.content, "utf8");
  console.log(
    `[swift-contracts] Generated ${generated.typeCount} Swift types (${generated.schemaSha256.slice(0, 12)}) -> ${targetPath}`,
  );
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main();
}
