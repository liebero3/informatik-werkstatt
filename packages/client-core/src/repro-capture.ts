import {
  CreateBugReportRequestSchema,
  OIDE_API_PREFIX,
  ReproBundleV1Schema,
  Value,
  type BugCategory,
  type CreateBugReportRequest,
  type CreateBugReportResponse,
  type DiagnosticItem,
  type EnvSummary,
  type ModuleKind,
  type QuickFix,
  type ReproBundleFile,
  type ReproBundleV1,
  type SourceAnchor,
  type StageReproBundle,
  type TargetRefV1,
} from "@oide/contracts";
import type { AuthClient, FetchLike } from "./auth-client.js";
import {
  scrubPiiText,
  scrubPiiValue,
  type KnownPiiIdentifiers,
} from "./pii-scrubber.js";

export const REPRO_MAX_FILES = 30 as const;
export const REPRO_MAX_TOTAL_FILE_BYTES = 262_144 as const; // 256 KiB
export const REPRO_MAX_STDIN_CHARS = 4_096 as const;
export const REPRO_MAX_ERROR_STACK_CHARS = 16_384 as const;
export const REPRO_MAX_SUMMARY_CHARS = 500 as const;
export const REPRO_MAX_FINGERPRINT_HINT_CHARS = 128 as const;
export const REPRO_MAX_VM_TRACE_ITEMS = 20 as const;
export const REPRO_MAX_STAGE_EVENT_ITEMS = 50 as const;

/**
 * Source file candidate supplied to `ReproCaptureService.buildRequest()`.
 * Any file with `isHiddenTest === true` is ALWAYS excluded.
 */
export interface ReproSourceFile {
  readonly path: string;
  readonly content: string;
  readonly isHiddenTest?: boolean;
  readonly isActive?: boolean;
  readonly hasDiagnostic?: boolean;
}

export interface ReproCaptureInput {
  readonly category: BugCategory;
  readonly summary?: string;
  readonly env: EnvSummary;
  readonly moduleKind: ModuleKind;
  readonly files: readonly ReproSourceFile[];
  readonly diagnostics: readonly DiagnosticItem[];
  readonly vmTraceTail?: readonly unknown[];
  readonly prngSeed?: number;
  readonly stdinLog?: string;
  readonly stageEventTail?: readonly unknown[];
  readonly stageRepro?: StageReproBundle;
  readonly errorStack?: string;
  readonly examMode?: boolean;
  readonly fingerprintHint?: string;
  readonly knownIdentifiers?: KnownPiiIdentifiers;
}

export interface ReproCaptureServiceOptions {
  readonly baseUrl?: string;
  readonly authClient?: AuthClient;
  readonly fetch?: FetchLike;
}

export class ReproCaptureError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "ReproCaptureError";
    if (status !== undefined) {
      this.status = status;
    }
  }
}

const utf8Encoder = new TextEncoder();

function normalizeBaseUrl(baseUrl: string | undefined): string {
  if (!baseUrl) {
    return "";
  }
  return baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
}

function truncateChars(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : value.slice(0, maxChars);
}

function truncateUtf8Bytes(value: string, maxBytes: number): string {
  if (utf8Encoder.encode(value).byteLength <= maxBytes) {
    return value;
  }
  // Binary search on UTF-16 code units to find the longest prefix fitting within maxBytes.
  let lo = 0;
  let hi = value.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const slice = value.slice(0, mid);
    if (utf8Encoder.encode(slice).byteLength <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  // Avoid splitting a UTF-16 surrogate pair.
  if (lo > 0) {
    const code = value.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      lo -= 1;
    }
  }
  return value.slice(0, lo);
}

function fileRelevanceRank(file: ReproSourceFile): number {
  if (file.isActive === true) return 0;
  if (file.hasDiagnostic === true) return 1;
  return 2;
}

function scrubTargetRef(
  targetRef: TargetRefV1,
  knownIdentifiers?: KnownPiiIdentifiers,
): TargetRefV1 {
  if (targetRef.kind === "workspace_root") {
    return targetRef;
  }
  const scrubbedPath = scrubPiiText(targetRef.filePath, knownIdentifiers) || "file";
  if (targetRef.excerpt !== undefined) {
    return {
      ...targetRef,
      filePath: scrubbedPath,
      excerpt: scrubPiiText(targetRef.excerpt, knownIdentifiers),
    };
  }
  return {
    ...targetRef,
    filePath: scrubbedPath,
  };
}

function scrubQuickFix(
  fix: QuickFix,
  knownIdentifiers?: KnownPiiIdentifiers,
): QuickFix {
  const out: {
    id: string;
    titleDe: string;
    descriptionDe?: string;
    replacementText?: string;
    targetRef?: TargetRefV1;
  } = {
    id: fix.id,
    titleDe: scrubPiiText(fix.titleDe, knownIdentifiers) || "Fix",
  };
  if (fix.descriptionDe !== undefined) {
    out.descriptionDe = scrubPiiText(fix.descriptionDe, knownIdentifiers);
  }
  if (fix.replacementText !== undefined) {
    out.replacementText = scrubPiiText(fix.replacementText, knownIdentifiers);
  }
  if (fix.targetRef !== undefined) {
    out.targetRef = scrubTargetRef(fix.targetRef, knownIdentifiers);
  }
  return out;
}

function scrubDiagnostic(
  diag: DiagnosticItem,
  knownIdentifiers?: KnownPiiIdentifiers,
): DiagnosticItem {
  const out: {
    id: string;
    severity: DiagnosticItem["severity"];
    code: string;
    messageDe: string;
    explanationDe?: string;
    hintDe?: string;
    targetRef: TargetRefV1;
    quickFixes?: QuickFix[];
    reportableEngineBug?: boolean;
  } = {
    id: diag.id,
    severity: diag.severity,
    code: diag.code,
    messageDe: scrubPiiText(diag.messageDe, knownIdentifiers) || "Diagnostic",
    targetRef: scrubTargetRef(diag.targetRef, knownIdentifiers),
  };

  if (diag.explanationDe !== undefined) {
    out.explanationDe = scrubPiiText(diag.explanationDe, knownIdentifiers);
  }
  if (diag.hintDe !== undefined) {
    out.hintDe = scrubPiiText(diag.hintDe, knownIdentifiers);
  }
  if (diag.quickFixes !== undefined) {
    out.quickFixes = diag.quickFixes.map((fix) => scrubQuickFix(fix, knownIdentifiers));
  }
  if (diag.reportableEngineBug !== undefined) {
    out.reportableEngineBug = diag.reportableEngineBug;
  }
  return out;
}

function scrubSourceAnchor(
  anchor: SourceAnchor,
  knownIdentifiers?: KnownPiiIdentifiers,
): SourceAnchor {
  const out: {
    sourceId: number;
    file: string;
    line: number;
    col?: number;
    blockId?: string;
  } = {
    sourceId: anchor.sourceId,
    file: scrubPiiText(anchor.file, knownIdentifiers) || "file",
    line: anchor.line,
  };
  if (anchor.col !== undefined) {
    out.col = anchor.col;
  }
  if (anchor.blockId !== undefined) {
    out.blockId = scrubPiiText(anchor.blockId, knownIdentifiers) || "block";
  }
  return out;
}

function scrubStageRepro(
  stageRepro: StageReproBundle,
  knownIdentifiers?: KnownPiiIdentifiers,
): StageReproBundle {
  const out: {
    schemaVersion: 1;
    mode: StageReproBundle["mode"];
    prngSeed: number;
    inputs: StageReproBundle["inputs"];
    finalSeq: number;
    anchors?: SourceAnchor[];
  } = {
    schemaVersion: stageRepro.schemaVersion,
    mode: stageRepro.mode,
    prngSeed: stageRepro.prngSeed,
    inputs: stageRepro.inputs,
    finalSeq: stageRepro.finalSeq,
  };
  if (stageRepro.anchors !== undefined) {
    out.anchors = stageRepro.anchors.map((anchor) =>
      scrubSourceAnchor(anchor, knownIdentifiers),
    );
  }
  return out;
}

/**
 * 1-click & 2-second bug report capture service:
 * - Hard-excludes hidden test files (`isHiddenTest === true`)
 * - Enforces relevance slicing (`<= 30` files, `<= 256 KiB` total UTF-8 file bytes)
 * - Scrubs all PII from files, diagnostics, stdinLog, errorStack, and user notes
 * - Validates output against `ReproBundleV1Schema` and `CreateBugReportRequestSchema` via `Value.Check`
 * - Enforces anti-nag tracking (max 1 automatic ICE banner per fingerprint per session)
 * - Submits reports (`POST /api/v2/bug-reports`) and supports 5-second undo (`DELETE /api/v2/bug-reports/:publicId/undo`)
 */
export class ReproCaptureService {
  private readonly baseUrl: string;
  private readonly authClient: AuthClient | undefined;
  private readonly fetchImpl: FetchLike;
  private readonly shownIceFingerprints = new Set<string>();

  constructor(options: ReproCaptureServiceOptions = {}) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.authClient = options.authClient;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  /**
   * Anti-nag check: returns `true` if no automatic ICE banner has been shown for
   * this fingerprint during the current session.
   */
  shouldShowAutoIceBanner(fingerprint: string): boolean {
    const normalized = fingerprint.trim();
    if (normalized.length === 0) {
      return false;
    }
    return !this.shownIceFingerprints.has(normalized);
  }

  /**
   * Atomically checks and marks an automatic ICE fingerprint as shown (max 1 banner per
   * fingerprint per session). Returns `true` on the first call for that fingerprint and
   * `false` on all subsequent calls.
   */
  claimAutoIceBanner(fingerprint: string): boolean {
    const normalized = fingerprint.trim();
    if (normalized.length === 0 || this.shownIceFingerprints.has(normalized)) {
      return false;
    }
    this.shownIceFingerprints.add(normalized);
    return true;
  }

  /**
   * Clears the per-session anti-nag fingerprint registry.
   */
  resetAntiNag(): void {
    this.shownIceFingerprints.clear();
  }

  /**
   * Builds a strictly scrubbed, relevance-sliced, schema-validated `CreateBugReportRequest`.
   */
  buildRequest(input: ReproCaptureInput): CreateBugReportRequest {
    const known = input.knownIdentifiers;

    // 1. Hard-exclude hidden test files before any sorting or slicing.
    const visibleFiles = input.files.filter((file) => file.isHiddenTest !== true);

    // 2. Stable relevance ordering: active file > files with diagnostics > remaining files.
    const prioritized = [...visibleFiles].sort(
      (a, b) => fileRelevanceRank(a) - fileRelevanceRank(b),
    );

    // 3. Enforce <= 30 files AND <= 256 KiB total UTF-8 file bytes.
    const capturedFiles: ReproBundleFile[] = [];
    let totalBytes = 0;

    for (const file of prioritized) {
      if (capturedFiles.length >= REPRO_MAX_FILES) {
        break;
      }

      const scrubbedPath = scrubPiiText(file.path, known) || "unnamed";
      let scrubbedContent = scrubPiiText(file.content, known);
      let byteLength = utf8Encoder.encode(scrubbedContent).byteLength;

      if (totalBytes + byteLength > REPRO_MAX_TOTAL_FILE_BYTES) {
        if (capturedFiles.length === 0) {
          // Always preserve at least a truncated prefix of the top-priority file within 256 KiB.
          scrubbedContent = truncateUtf8Bytes(
            scrubbedContent,
            REPRO_MAX_TOTAL_FILE_BYTES,
          );
          byteLength = utf8Encoder.encode(scrubbedContent).byteLength;
        } else {
          continue;
        }
      }

      capturedFiles.push({
        path: scrubbedPath,
        content: scrubbedContent,
      });
      totalBytes += byteLength;
    }

    // 4. Scrub diagnostics, logs, traces, and stack traces.
    const scrubbedDiagnostics = input.diagnostics.map((diag) =>
      scrubDiagnostic(diag, known),
    );

    const reproBundle: {
      schemaVersion: 1;
      moduleKind: ModuleKind;
      files: ReproBundleFile[];
      diagnostics: DiagnosticItem[];
      vmTraceTail?: unknown[];
      prngSeed?: number;
      stdinLog?: string;
      stageEventTail?: unknown[];
      stageRepro?: StageReproBundle;
      errorStack?: string;
    } = {
      schemaVersion: 1,
      moduleKind: input.moduleKind,
      files: capturedFiles,
      diagnostics: scrubbedDiagnostics,
    };

    if (input.vmTraceTail !== undefined) {
      reproBundle.vmTraceTail = input.vmTraceTail
        .slice(-REPRO_MAX_VM_TRACE_ITEMS)
        .map((entry) => scrubPiiValue(entry, known));
    }
    if (input.prngSeed !== undefined) {
      reproBundle.prngSeed = input.prngSeed >>> 0;
    }
    if (input.stdinLog !== undefined) {
      reproBundle.stdinLog = truncateChars(
        scrubPiiText(input.stdinLog, known),
        REPRO_MAX_STDIN_CHARS,
      );
    }
    if (input.stageEventTail !== undefined) {
      reproBundle.stageEventTail = input.stageEventTail
        .slice(-REPRO_MAX_STAGE_EVENT_ITEMS)
        .map((entry) => scrubPiiValue(entry, known));
    }
    if (input.stageRepro !== undefined) {
      reproBundle.stageRepro = scrubStageRepro(input.stageRepro, known);
    }
    if (input.errorStack !== undefined) {
      reproBundle.errorStack = truncateChars(
        scrubPiiText(input.errorStack, known),
        REPRO_MAX_ERROR_STACK_CHARS,
      );
    }

    if (!Value.Check(ReproBundleV1Schema, reproBundle)) {
      throw new ReproCaptureError(
        "Constructed ReproBundleV1 failed contract schema validation",
      );
    }

    const request: {
      category: BugCategory;
      summary?: string;
      env: EnvSummary;
      reproBundle: ReproBundleV1;
      examMode?: boolean;
      fingerprintHint?: string;
    } = {
      category: input.category,
      env: input.env,
      reproBundle,
    };

    if (input.summary !== undefined) {
      request.summary = truncateChars(
        scrubPiiText(input.summary, known),
        REPRO_MAX_SUMMARY_CHARS,
      );
    }
    if (input.examMode !== undefined) {
      request.examMode = input.examMode;
    }
    if (input.fingerprintHint !== undefined) {
      request.fingerprintHint = truncateChars(
        scrubPiiText(input.fingerprintHint, known),
        REPRO_MAX_FINGERPRINT_HINT_CHARS,
      );
    }

    if (!Value.Check(CreateBugReportRequestSchema, request)) {
      throw new ReproCaptureError(
        "Constructed CreateBugReportRequest failed contract schema validation",
      );
    }

    return request;
  }

  private send(request: () => Promise<Response>): Promise<Response> {
    return this.authClient ? this.authClient.sendWithCurrentCsrfToken(request) : request();
  }

  /**
   * Submits a validated `CreateBugReportRequest` to `POST /api/v2/bug-reports`.
   */
  async submitReport(request: CreateBugReportRequest): Promise<CreateBugReportResponse> {
    if (!Value.Check(CreateBugReportRequestSchema, request)) {
      throw new ReproCaptureError(
        "CreateBugReportRequest failed contract schema validation before submission",
      );
    }

    const buildHeaders = () => this.authClient
      ? this.authClient.buildAuthHeaders({
          includeCsrf: true,
          extra: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
        })
      : {
          "Content-Type": "application/json",
          Accept: "application/json",
        };

    const response = await this.send(() =>
      this.fetchImpl(`${this.baseUrl}${OIDE_API_PREFIX}/bug-reports`, {
        method: "POST",
        headers: buildHeaders(),
        credentials: this.authClient ? this.authClient.getCredentialsMode() : "omit",
        body: JSON.stringify(request),
      }),
    );

    if (!response.ok) {
      throw new ReproCaptureError(
        `Bug report submission failed with HTTP ${response.status}`,
        response.status,
      );
    }

    return (await response.json()) as CreateBugReportResponse;
  }

  /**
   * Executes the 5-second undo action (`DELETE /api/v2/bug-reports/:publicId/undo`).
   * Passes `undoToken` via header & JSON body (never in the URL).
   */
  async undoReport(publicId: string, undoToken: string): Promise<void> {
    const buildHeaders = () => this.authClient
      ? this.authClient.buildAuthHeaders({
          includeCsrf: true,
          extra: {
            "Content-Type": "application/json",
            Accept: "application/json",
            "X-Oide-Undo-Token": undoToken,
          },
        })
      : {
          "Content-Type": "application/json",
          Accept: "application/json",
          "X-Oide-Undo-Token": undoToken,
        };

    const response = await this.send(() =>
      this.fetchImpl(
        `${this.baseUrl}${OIDE_API_PREFIX}/bug-reports/${encodeURIComponent(publicId)}/undo`,
        {
          method: "DELETE",
          headers: buildHeaders(),
          credentials: this.authClient ? this.authClient.getCredentialsMode() : "omit",
          body: JSON.stringify({ undoToken }),
        },
      ),
    );

    if (!response.ok) {
      throw new ReproCaptureError(
        `Bug report undo failed with HTTP ${response.status}`,
        response.status,
      );
    }
  }
}
