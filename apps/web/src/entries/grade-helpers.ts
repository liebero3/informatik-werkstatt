import { OIDE_API_PREFIX, type ModuleKind } from "@oide/contracts/common";

/**
 * Module kinds supported by `POST /api/v2/workspaces/:wsId/grade`.
 */
export const GRADABLE_ENGINES = [
  "java",
  "sql",
  "python",
  "blocks",
  "automata",
] as const;

export type GradableEngine = (typeof GRADABLE_ENGINES)[number];

const GRADABLE_ENGINE_SET: ReadonlySet<string> = new Set<string>(GRADABLE_ENGINES);

export function isGradableModuleKind(kind: ModuleKind): kind is GradableEngine {
  return GRADABLE_ENGINE_SET.has(kind);
}

export function resolveGraderEngine(kind: ModuleKind): GradableEngine | null {
  return isGradableModuleKind(kind) ? kind : null;
}

/**
 * Request body accepted by `POST /api/v2/workspaces/:wsId/grade`.
 * Strictly contains only schema-valid keys (`additionalProperties: false` on backend).
 */
export interface WorkspaceGradeRequestBody {
  readonly entryFile?: string;
  readonly timeoutMs?: number;
  readonly maxSteps?: number;
  readonly profile?: "abitur-nrw" | "sqlite-standard";
}

export interface BuildWorkspaceGradeRequestInput {
  readonly workspaceId: string;
  readonly moduleKind: ModuleKind;
  readonly entryFile?: string;
  readonly timeoutMs?: number;
  readonly maxSteps?: number;
  readonly profile?: "abitur-nrw" | "sqlite-standard";
}

export interface BuiltWorkspaceGradeRequest {
  readonly engine: GradableEngine;
  readonly endpoint: string;
  readonly body: WorkspaceGradeRequestBody;
}

/**
 * Maps the active workspace kind and optional active file path to the
 * `POST /api/v2/workspaces/:wsId/grade` endpoint and strict request payload.
 * Returns `null` when the workspace module does not support server grading.
 */
export function buildWorkspaceGradeRequest(
  input: BuildWorkspaceGradeRequestInput,
): BuiltWorkspaceGradeRequest | null {
  const engine = resolveGraderEngine(input.moduleKind);
  const wsId = input.workspaceId.trim();
  if (engine === null || wsId.length === 0) {
    return null;
  }

  const trimmedEntry = input.entryFile?.trim();
  const body: WorkspaceGradeRequestBody = {
    ...(trimmedEntry !== undefined && trimmedEntry.length > 0
      ? { entryFile: trimmedEntry }
      : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.maxSteps !== undefined ? { maxSteps: input.maxSteps } : {}),
    ...(engine === "sql"
      ? { profile: input.profile ?? "abitur-nrw" }
      : input.profile !== undefined
        ? { profile: input.profile }
        : {}),
  };

  return {
    engine,
    endpoint: `${OIDE_API_PREFIX}/workspaces/${encodeURIComponent(wsId)}/grade`,
    body,
  };
}

export interface GradeTestItem {
  readonly name: string;
  readonly hidden: boolean;
  readonly passed: boolean;
  readonly status?: "passed" | "failed" | "error";
  readonly message?: string;
  readonly durationMs?: number;
}

export interface GradeDiagnosticItem {
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly file?: string;
  readonly line?: number;
  readonly column?: number;
}

export type GradeErrorCode =
  | "exam_workspace_frozen"
  | "exam_check_disallowed"
  | "grader_busy"
  | "grade_payload_too_large"
  | "rate_limited"
  | "unauthorized"
  | "unsupported_engine"
  | "validation_error"
  | "timeout"
  | "oom"
  | "output_limit"
  | "crashed"
  | "invalid_request"
  | "network_error"
  | "unknown_error";

export interface ParsedGradeSuccess {
  readonly ok: true;
  readonly engine: GradableEngine;
  readonly passed: boolean;
  readonly summary: string;
  readonly totalTests: number;
  readonly passedTests: number;
  readonly failedTests: number;
  readonly tests: readonly GradeTestItem[];
  readonly diagnostics: readonly GradeDiagnosticItem[];
  readonly stdout?: string;
  readonly counterexample?: string;
  readonly durationMs: number;
  readonly statusBannerDe: string;
}

export interface ParsedGradeError {
  readonly ok: false;
  readonly httpStatus: number;
  readonly errorCode: GradeErrorCode;
  readonly statusBannerDe: string;
  readonly detail?: string;
}

export type ParsedGradeOutcome = ParsedGradeSuccess | ParsedGradeError;

/**
 * Formats a single test row label in German.
 * For `hidden: true` tests, strictly renders `"Versteckter Test #N ✓"` / `"Versteckter Test #N ✗"`
 * and never exposes raw test names or assertion messages.
 */
export function formatGradeTestLabelDe(
  test: Pick<GradeTestItem, "name" | "hidden" | "passed">,
  hiddenIndex: number,
): string {
  const mark = test.passed ? "✓" : "✗";
  if (test.hidden) {
    return `Versteckter Test #${hiddenIndex} ${mark}`;
  }
  return `${test.name} ${mark}`;
}

export function formatGradeSuccessBannerDe(
  passed: boolean,
  passedTests: number,
  totalTests: number,
  durationMs: number,
): string {
  const ms = Math.max(0, Math.round(durationMs));
  if (totalTests <= 0) {
    return passed
      ? `Prüfung bestanden (${ms} ms)`
      : `Prüfung nicht bestanden (${ms} ms)`;
  }
  if (passed) {
    return `Alle Tests bestanden (${passedTests}/${totalTests} · ${ms} ms)`;
  }
  return `${passedTests} von ${totalTests} Tests bestanden (${ms} ms)`;
}

/**
 * Formats clear German error banners for server grader HTTP error statuses and codes.
 */
export function formatGradeErrorBannerDe(
  httpStatus: number,
  serverCode?: string,
): { readonly errorCode: GradeErrorCode; readonly statusBannerDe: string } {
  const normalizedCode = serverCode?.trim().toLowerCase() ?? "";

  if (httpStatus === 423 || normalizedCode === "exam_workspace_frozen") {
    return {
      errorCode: "exam_workspace_frozen",
      statusBannerDe:
        "Klausur-Arbeitsbereich ist eingefroren — eine Prüfung ist nicht mehr möglich.",
    };
  }

  if (
    normalizedCode === "exam_check_disallowed" ||
    (httpStatus === 403 && normalizedCode === "exam_check_disallowed")
  ) {
    return {
      errorCode: "exam_check_disallowed",
      statusBannerDe:
        "Automatische Prüfungen sind in dieser Klausur deaktiviert.",
    };
  }

  if (httpStatus === 503 || normalizedCode === "grader_busy") {
    return {
      errorCode: "grader_busy",
      statusBannerDe:
        "Der Prüfserver ist gerade ausgelastet. Bitte in wenigen Sekunden erneut versuchen.",
    };
  }

  if (
    httpStatus === 413 ||
    normalizedCode === "grade_payload_too_large" ||
    normalizedCode === "payload_too_large"
  ) {
    return {
      errorCode: "grade_payload_too_large",
      statusBannerDe:
        "Die Abgabe ist zu groß für die automatische Prüfung (Limit: 1 MiB).",
    };
  }

  if (httpStatus === 429 || normalizedCode === "rate_limited") {
    return {
      errorCode: "rate_limited",
      statusBannerDe:
        "Zu viele Prüfungen in kurzer Zeit. Bitte einen Moment warten.",
    };
  }

  if (httpStatus === 401) {
    return {
      errorCode: "unauthorized",
      statusBannerDe: "Bitte melde dich an, um deine Lösung zu prüfen.",
    };
  }

  if (httpStatus === 403) {
    return {
      errorCode: "unknown_error",
      statusBannerDe: "Keine Berechtigung zur Prüfung dieses Arbeitsbereichs.",
    };
  }

  if (normalizedCode === "unsupported_engine") {
    return {
      errorCode: "unsupported_engine",
      statusBannerDe:
        "Dieses Modul unterstützt derzeit keine automatische Server-Prüfung.",
    };
  }

  if (normalizedCode === "validation_error") {
    return {
      errorCode: "validation_error",
      statusBannerDe:
        "Prüfung konnte nicht gestartet werden (ungültige Arbeitsbereich-Daten).",
    };
  }

  if (httpStatus === 0) {
    return {
      errorCode: "network_error",
      statusBannerDe:
        "Prüfserver nicht erreichbar. Bitte Verbindung prüfen und erneut versuchen.",
    };
  }

  return {
    errorCode: "unknown_error",
    statusBannerDe: `Prüfung fehlgeschlagen (HTTP ${httpStatus}).`,
  };
}

/**
 * Formats clear German banners for HTTP-200 worker abort outcomes (`ok: false`).
 */
export function formatWorkerAbortBannerDe(
  rawErrorCode?: string,
): { readonly errorCode: GradeErrorCode; readonly statusBannerDe: string } {
  const normalized = rawErrorCode?.trim().toLowerCase() ?? "";
  switch (normalized) {
    case "timeout":
      return {
        errorCode: "timeout",
        statusBannerDe: "Zeitlimit überschritten (Endlosschleife?).",
      };
    case "oom":
      return {
        errorCode: "oom",
        statusBannerDe: "Speicherlimit überschritten.",
      };
    case "output_limit":
      return {
        errorCode: "output_limit",
        statusBannerDe: "Ausgabelimit überschritten.",
      };
    case "crashed":
      return {
        errorCode: "crashed",
        statusBannerDe: "Prüfprozess abgebrochen.",
      };
    case "invalid_request":
      return {
        errorCode: "invalid_request",
        statusBannerDe: "Ungültige Prüfungsanfrage.",
      };
    case "payload_too_large":
    case "grade_payload_too_large":
      return {
        errorCode: "grade_payload_too_large",
        statusBannerDe:
          "Die Abgabe ist zu groß für die automatische Prüfung (Limit: 1 MiB).",
      };
    case "grader_busy":
      return {
        errorCode: "grader_busy",
        statusBannerDe:
          "Der Prüfserver ist gerade ausgelastet. Bitte in wenigen Sekunden erneut versuchen.",
      };
    default:
      return {
        errorCode: "crashed",
        statusBannerDe: "Prüfprozess abgebrochen.",
      };
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function parseTestsList(raw: unknown): readonly GradeTestItem[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: GradeTestItem[] = [];
  let hiddenCounter = 0;

  for (const item of raw) {
    const obj = asRecord(item);
    if (obj === null) {
      continue;
    }
    const hidden = obj["hidden"] === true;
    const passed = obj["passed"] === true;

    if (hidden) {
      hiddenCounter += 1;
      // Defense-in-depth client-side redaction: never retain message/raw name for hidden tests.
      result.push({
        name: `Versteckter Test #${hiddenCounter}`,
        hidden: true,
        passed,
      });
      continue;
    }

    const name =
      typeof obj["name"] === "string" && obj["name"].trim().length > 0
        ? obj["name"]
        : `Test #${result.length + 1}`;
    const status =
      obj["status"] === "passed" ||
      obj["status"] === "failed" ||
      obj["status"] === "error"
        ? obj["status"]
        : undefined;
    const message =
      typeof obj["message"] === "string" && obj["message"].length > 0
        ? obj["message"]
        : undefined;
    const durationMs =
      typeof obj["durationMs"] === "number" && Number.isFinite(obj["durationMs"])
        ? obj["durationMs"]
        : undefined;

    result.push({
      name,
      hidden: false,
      passed,
      ...(status !== undefined ? { status } : {}),
      ...(message !== undefined ? { message } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    });
  }

  return result;
}

function parseDiagnosticsList(raw: unknown): readonly GradeDiagnosticItem[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const diagnostics: GradeDiagnosticItem[] = [];
  for (const item of raw) {
    const obj = asRecord(item);
    if (obj === null || typeof obj["message"] !== "string") {
      continue;
    }
    const severity =
      obj["severity"] === "error" ||
      obj["severity"] === "warning" ||
      obj["severity"] === "info"
        ? obj["severity"]
        : "error";
    const file = typeof obj["file"] === "string" ? obj["file"] : undefined;
    const line =
      typeof obj["line"] === "number" && Number.isFinite(obj["line"])
        ? obj["line"]
        : undefined;
    const column =
      typeof obj["column"] === "number" && Number.isFinite(obj["column"])
        ? obj["column"]
        : undefined;

    diagnostics.push({
      severity,
      message: obj["message"],
      ...(file !== undefined ? { file } : {}),
      ...(line !== undefined ? { line } : {}),
      ...(column !== undefined ? { column } : {}),
    });
  }
  return diagnostics;
}

/**
 * Parses an HTTP response from `POST /api/v2/workspaces/:wsId/grade` into a
 * strongly typed, UI-ready outcome with German status banners.
 */
export function parseGradeHttpResponse(
  httpStatus: number,
  payload: unknown,
  fallbackEngine: GradableEngine,
): ParsedGradeOutcome {
  const obj = asRecord(payload);

  if (httpStatus < 200 || httpStatus >= 300) {
    const rawCode =
      typeof obj?.["error"] === "string"
        ? obj["error"]
        : typeof obj?.["code"] === "string"
          ? obj["code"]
          : typeof obj?.["errorCode"] === "string"
            ? obj["errorCode"]
            : undefined;
    const detail =
      typeof obj?.["message"] === "string" && obj["message"].trim().length > 0
        ? obj["message"]
        : undefined;
    const formatted = formatGradeErrorBannerDe(httpStatus, rawCode);
    return {
      ok: false,
      httpStatus,
      errorCode: formatted.errorCode,
      statusBannerDe: formatted.statusBannerDe,
      ...(detail !== undefined ? { detail } : {}),
    };
  }

  if (obj === null) {
    const formatted = formatGradeErrorBannerDe(500);
    return {
      ok: false,
      httpStatus: 500,
      errorCode: formatted.errorCode,
      statusBannerDe: "Ungültige Antwort vom Prüfserver erhalten.",
    };
  }

  if (obj["ok"] === false) {
    const rawWorkerCode =
      typeof obj["errorCode"] === "string"
        ? obj["errorCode"]
        : typeof obj["code"] === "string"
          ? obj["code"]
          : typeof obj["error"] === "string"
            ? obj["error"]
            : undefined;
    const detail =
      typeof obj["errorMessage"] === "string" && obj["errorMessage"].trim().length > 0
        ? obj["errorMessage"]
        : typeof obj["summary"] === "string" && obj["summary"].trim().length > 0
          ? obj["summary"]
          : undefined;
    const formatted = formatWorkerAbortBannerDe(rawWorkerCode);
    return {
      ok: false,
      httpStatus,
      errorCode: formatted.errorCode,
      statusBannerDe: formatted.statusBannerDe,
      ...(detail !== undefined ? { detail } : {}),
    };
  }

  const rawEngine = obj["engine"];
  const engine: GradableEngine =
    typeof rawEngine === "string" && GRADABLE_ENGINE_SET.has(rawEngine)
      ? (rawEngine as GradableEngine)
      : fallbackEngine;

  const tests = parseTestsList(obj["tests"]);
  const diagnostics = parseDiagnosticsList(obj["diagnostics"]);
  const totalTests =
    typeof obj["totalTests"] === "number" && Number.isFinite(obj["totalTests"])
      ? Math.max(0, Math.round(obj["totalTests"]))
      : tests.length;
  const passedTests =
    typeof obj["passedTests"] === "number" && Number.isFinite(obj["passedTests"])
      ? Math.max(0, Math.round(obj["passedTests"]))
      : tests.filter((t) => t.passed).length;
  const failedTests =
    typeof obj["failedTests"] === "number" && Number.isFinite(obj["failedTests"])
      ? Math.max(0, Math.round(obj["failedTests"]))
      : Math.max(0, totalTests - passedTests);
  const passed =
    typeof obj["passed"] === "boolean"
      ? obj["passed"]
      : totalTests > 0
        ? failedTests === 0
        : obj["ok"] === true;
  const durationMs =
    typeof obj["durationMs"] === "number" && Number.isFinite(obj["durationMs"])
      ? Math.max(0, Math.round(obj["durationMs"]))
      : 0;
  const summary =
    typeof obj["summary"] === "string" && obj["summary"].trim().length > 0
      ? obj["summary"]
      : formatGradeSuccessBannerDe(passed, passedTests, totalTests, durationMs);
  const stdout =
    typeof obj["stdout"] === "string" && obj["stdout"].length > 0
      ? obj["stdout"]
      : undefined;
  const counterexample =
    typeof obj["counterexample"] === "string" && obj["counterexample"].length > 0
      ? obj["counterexample"]
      : undefined;

  return {
    ok: true,
    engine,
    passed,
    summary,
    totalTests,
    passedTests,
    failedTests,
    tests,
    diagnostics,
    ...(stdout !== undefined ? { stdout } : {}),
    ...(counterexample !== undefined ? { counterexample } : {}),
    durationMs,
    statusBannerDe: formatGradeSuccessBannerDe(
      passed,
      passedTests,
      totalTests,
      durationMs,
    ),
  };
}
