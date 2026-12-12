import { Type, type Static } from "typebox";
import { IsoUtcTimestampSchema, ModuleKindSchema } from "./common.js";
import type { FileSaveOutcome } from "./workspace.js";

/**
 * The four hardware-attested Apple App Attest exam lifecycle event kinds.
 */
export const AppAttestEventKindSchema = Type.Union([
  Type.Literal("exam.lock_entered"),
  Type.Literal("exam.part_switched"),
  Type.Literal("exam.lock_interrupted"),
  Type.Literal("exam.submitted_and_unlocked"),
]);
export type AppAttestEventKind = Static<typeof AppAttestEventKindSchema>;

/**
 * Native iPadOS exam lock mechanism in use.
 */
export const NativeLockMechanismSchema = Type.Union([
  Type.Literal("none"),
  Type.Literal("aac"),
  Type.Literal("asam"),
]);
export type NativeLockMechanism = Static<typeof NativeLockMechanismSchema>;

/**
 * Native device memory pressure indicator.
 */
export const NativeMemoryPressureSchema = Type.Union([
  Type.Literal("normal"),
  Type.Literal("warning"),
  Type.Literal("critical"),
]);
export type NativeMemoryPressure = Static<typeof NativeMemoryPressureSchema>;

/**
 * Jamf managed device mode for the iPadOS thin shell.
 */
export const NativeDeviceModeSchema = Type.Union([
  Type.Literal("shared_cart"),
  Type.Literal("one_to_one"),
  Type.Literal("teacher"),
]);
export type NativeDeviceMode = Static<typeof NativeDeviceModeSchema>;

/**
 * Strictly PII-free native diagnostics snapshot attached to 1-click bug reports.
 */
export const NativeDiagnosticsSchema = Type.Object(
  {
    appVersion: Type.String({ minLength: 1 }),
    osVersion: Type.String({ minLength: 1 }),
    deviceModelClass: Type.String({ minLength: 1 }),
    hasHardwareKeyboard: Type.Boolean(),
    lockMechanism: NativeLockMechanismSchema,
    memoryPressure: NativeMemoryPressureSchema,
    pendingOfflineSaves: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);
export type NativeDiagnostics = Static<typeof NativeDiagnosticsSchema>;

/**
 * Static environment capabilities exposed by `window.oideNative.getEnvironment()`.
 */
export const NativeEnvironmentSchema = Type.Object(
  {
    bridgeVersion: Type.Literal(1),
    platform: Type.Literal("ipados"),
    appVersion: Type.String({ minLength: 1 }),
    osVersion: Type.String({ minLength: 1 }),
    deviceMode: NativeDeviceModeSchema,
    sharedDevice: Type.Boolean(),
    aacAvailable: Type.Boolean(),
    asamFallbackEnabled: Type.Boolean(),
    appAttestSupported: Type.Boolean(),
  },
  { additionalProperties: false },
);
export type NativeEnvironment = Static<typeof NativeEnvironmentSchema>;

/**
 * Native keyboard or shell command dispatched from UIKit `UIKeyCommand` to the web workbench.
 */
export interface NativeCommandEvent {
  readonly command: string;
  readonly timestamp: string;
}

/**
 * Dirty file snapshot returned synchronously by the web workbench before iPadOS backgrounding.
 */
export interface NativeDirtyFileSnapshot {
  readonly workspaceId: string;
  readonly fileId: string;
  readonly content: string;
  readonly expectedVersion: number;
  readonly clientSessionId: string;
  readonly clientSeq: number;
}

/**
 * Acknowledgement emitted by the native background save manager after an HTTP PUT completes.
 */
export interface NativeSaveAckEvent {
  readonly workspaceId: string;
  readonly fileId: string;
  readonly outcome: FileSaveOutcome;
  readonly version: number;
  readonly savedAt: string;
  readonly clientSessionId?: string;
  readonly clientSeq?: number;
  readonly contentSha256?: string;
  readonly showcaseOptOut?: boolean;
  readonly serverContent?: string;
  readonly serverVersion?: number;
  readonly conflictBackupArtifactId?: string;
}

/**
 * Exam lifecycle event emitted by the native iPadOS lock container.
 */
export interface NativeExamEvent {
  readonly kind: AppAttestEventKind;
  readonly examAttemptId: string;
  readonly part?: "a" | "b";
  readonly detail?: string;
  readonly occurredAt: string;
}

/**
 * Editor context reported to the native `CodeAccessoryBar` to adapt its key row per module.
 */
export interface NativeEditorContext {
  readonly moduleKind: Static<typeof ModuleKindSchema>;
  readonly readOnly: boolean;
  readonly inExam: boolean;
  readonly filePath?: string;
  readonly canRunTests?: boolean;
  readonly tabSize?: number;
}

/**
 * Frozen bridge interface injected as `window.oideNative` (v1) into the main frame
 * of the iPadOS `WKWebView` thin shell.
 */
export interface OideNativeBridgeV1 {
  readonly protocolVersion: 1;
  getEnvironment(): Promise<NativeEnvironment>;
  getDiagnostics(): Promise<NativeDiagnostics>;
  loginKeycloak(): Promise<{ readonly exchangeToken: string }>;
  scanQrLogin(): Promise<{ readonly rawPayload: string }>;
  wipeSharedDevice(): Promise<void>;
  setAuthToken?(token: string | null): void;
  setEditorContext(context: NativeEditorContext): void;
  onCommand(handler: (event: NativeCommandEvent) => void): () => void;
  onInsertText(handler: (text: string) => void): () => void;
  registerDirtyCollector(collector: () => readonly NativeDirtyFileSnapshot[]): void;
  onNativeSaveAck(handler: (ack: NativeSaveAckEvent) => void): () => void;
  flushPendingOfflineSaves(): Promise<{ readonly flushedCount: number; readonly remainingCount: number }>;
  startExamFromTicket(ticket: string): Promise<void>;
  switchExamPart(part: "a" | "b"): Promise<void>;
  submitExamAndUnlock(): Promise<{ readonly receipt: string; readonly submittedAt: Static<typeof IsoUtcTimestampSchema> }>;
  claimHotSwapViaQr(): Promise<{ readonly examAttemptId: string }>;
  onExamEvent(handler: (event: NativeExamEvent) => void): () => void;
}
