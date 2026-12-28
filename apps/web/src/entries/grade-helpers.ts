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
  | "save_failed"
  | "save_conflict"
  | "exam_workspace_frozen"
  | "exam_check_disallowed"
  | "grader_busy"
  | "grade_payload_too_large"
  | "rate_limited"
  | "unauthorized"
  | "unsupported_engine"
  | "validation_error"
  | "no_own_program"
  | "hidden_tests_invalid"
  | "hidden_tests_missing"
  | "timeout"
  | "oom"
  | "output_limit"
  | "crashed"
  | "invalid_request"
  | "network_error"
  | "unknown_error";

export type GradeErrorCategory =
  | "save_pending"
  | "infrastructure"
  | "limit"
  | "policy";

export interface ParsedGradeSuccess {
  readonly ok: true;
  readonly engine: GradableEngine;
  readonly passed: boolean;
  /** Without tests there is no verdict, neither „Bestanden“ nor „Nicht bestanden“. */
  readonly unchecked: boolean;
  readonly badgeDe: string;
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
  readonly nextStepDe: string;
}

export interface ParsedGradeError {
  readonly ok: false;
  readonly httpStatus: number;
  readonly errorCode: GradeErrorCode;
  readonly category: GradeErrorCategory;
  readonly retryable: boolean;
  readonly badgeDe: string;
  readonly statusBannerDe: string;
  readonly nextStepDe: string;
  readonly detail?: string;
}

export type ParsedGradeOutcome = ParsedGradeSuccess | ParsedGradeError;

/**
 * Computes a deterministic, synchronous fingerprint of all workspace files so the IDE
 * can bind a grade result to the exact code revision that was graded (#97).
 */
export function computeWorkspaceFilesFingerprint(
  files: ReadonlyArray<{ readonly path: string; readonly content: string }>,
): string {
  const sorted = [...files].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (const file of sorted) {
    const chunk = `${file.path}\u0000${file.content}\u0001`;
    for (let i = 0; i < chunk.length; i += 1) {
      const code = chunk.charCodeAt(i);
      h1 ^= code;
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= code + ((i + 1) & 0xff);
      h2 = Math.imul(h2, 0x85ebca6b);
    }
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

/**
 * Classifies a `GradeErrorCode` into a clear category, badge label, retryability flag,
 * and concrete German next-step guidance (#115).
 */
export function classifyGradeErrorDe(errorCode: GradeErrorCode): {
  readonly category: GradeErrorCategory;
  readonly retryable: boolean;
  readonly badgeDe: string;
  readonly nextStepDe: string;
} {
  switch (errorCode) {
    case "save_failed":
      return {
        category: "save_pending",
        retryable: true,
        badgeDe: "Nicht gespeichert",
        nextStepDe:
          "Klicke auf „Speichern & erneut prüfen“, sobald die Verbindung steht. Dein Entwurf bleibt im Editor erhalten.",
      };
    case "save_conflict":
      return {
        category: "save_pending",
        retryable: true,
        badgeDe: "Speicherkonflikt",
        nextStepDe:
          "Es liegt ein Versionskonflikt vor. Prüfe deinen Stand und speichere erneut, bevor du bewertest.",
      };
    case "grader_busy":
    case "network_error":
    case "crashed":
    case "unknown_error":
      return {
        category: "infrastructure",
        retryable: true,
        badgeDe: "Technikfehler",
        nextStepDe:
          "Das ist kein Fehler in deinem Code. Warte einen Moment und klicke dann auf „Erneut prüfen“.",
      };
    case "timeout":
      return {
        category: "limit",
        retryable: true,
        badgeDe: "Zeitlimit",
        nextStepDe:
          "Prüfe Schleifen und Rekursion auf fehlende Abbruchbedingungen und starte die Prüfung danach erneut.",
      };
    case "oom":
      return {
        category: "limit",
        retryable: true,
        badgeDe: "Speicherlimit",
        nextStepDe:
          "Reduziere sehr große Arrays, Listen oder tiefe Rekursion und prüfe erneut.",
      };
    case "output_limit":
      return {
        category: "limit",
        retryable: true,
        badgeDe: "Ausgabelimit",
        nextStepDe:
          "Entferne übermäßige Konsolenausgaben (z. B. in Schleifen) und prüfe erneut.",
      };
    case "grade_payload_too_large":
      return {
        category: "limit",
        retryable: false,
        badgeDe: "Abgabe zu groß",
        nextStepDe:
          "Entferne nicht benötigte große Dateien oder Datenblöcke aus dem Arbeitsbereich.",
      };
    case "rate_limited":
      return {
        category: "limit",
        retryable: true,
        badgeDe: "Kurz warten",
        nextStepDe:
          "Warte einige Sekunden und klicke dann erneut auf „Prüfen“.",
      };
    case "exam_workspace_frozen":
      return {
        category: "policy",
        retryable: false,
        badgeDe: "Eingefroren",
        nextStepDe:
          "Dieser Klausurstand ist bereits abgeschlossen und kann nicht mehr geändert oder geprüft werden.",
      };
    case "exam_check_disallowed":
      return {
        category: "policy",
        retryable: false,
        badgeDe: "Deaktiviert",
        nextStepDe:
          "Teste dein Programm stattdessen direkt mit „Ausführen“ und eigenen Eingaben.",
      };
    case "unauthorized":
      return {
        category: "policy",
        retryable: false,
        badgeDe: "Anmeldung nötig",
        nextStepDe:
          "Melde dich zuerst mit deinem Schulkonto an, um Lösungen automatisch zu prüfen.",
      };
    case "unsupported_engine":
      return {
        category: "policy",
        retryable: false,
        badgeDe: "Nicht verfügbar",
        nextStepDe:
          "Nutze die direkte Vorschau bzw. Ausführung in dieser Werkstatt.",
      };
    case "no_own_program":
      return {
        category: "policy",
        retryable: false,
        badgeDe: "Nichts zu prüfen",
        nextStepDe:
          "Lege eine eigene Datei an und schreibe dein Programm dort hinein. Schreibgeschützte Dateien zählen nicht.",
      };
    case "hidden_tests_invalid":
      return {
        category: "policy",
        retryable: false,
        badgeDe: "Test ungültig",
        nextStepDe: "Sag deiner Lehrkraft Bescheid, damit sie den Test korrigiert.",
      };
    case "hidden_tests_missing":
      return {
        category: "policy",
        retryable: false,
        badgeDe: "Kein Ergebnis",
        nextStepDe:
          "Der Arbeitsstand bleibt unverändert. Die Lehrkraft kann ihn selbst ansehen und bewerten.",
      };
    case "validation_error":
    case "invalid_request":
      return {
        category: "policy",
        retryable: false,
        badgeDe: "Hinweis",
        nextStepDe:
          "Prüfe, ob die erwartete Hauptdatei vorhanden und nicht leer ist.",
      };
  }
}

/**
 * Creates a structured `ParsedGradeError` when pre-grade authoritative save fails (#97).
 */
export function createSavePendingGradeError(options: {
  readonly conflict?: boolean;
  readonly frozen?: boolean;
  readonly detail?: string;
}): ParsedGradeError {
  if (options.frozen === true) {
    const meta = classifyGradeErrorDe("exam_workspace_frozen");
    return {
      ok: false,
      httpStatus: 423,
      errorCode: "exam_workspace_frozen",
      ...meta,
      statusBannerDe:
        "Änderung noch nicht gespeichert — der Klausur-Arbeitsbereich ist eingefroren.",
      ...(options.detail !== undefined ? { detail: options.detail } : {}),
    };
  }
  if (options.conflict === true) {
    const meta = classifyGradeErrorDe("save_conflict");
    return {
      ok: false,
      httpStatus: 409,
      errorCode: "save_conflict",
      ...meta,
      statusBannerDe:
        "Änderung noch nicht gespeichert (Versionskonflikt) — Prüfung wurde nicht gestartet.",
      ...(options.detail !== undefined ? { detail: options.detail } : {}),
    };
  }
  const meta = classifyGradeErrorDe("save_failed");
  return {
    ok: false,
    httpStatus: 0,
    errorCode: "save_failed",
    ...meta,
    statusBannerDe:
      "Änderung noch nicht gespeichert — Prüfung wurde nicht gegen einen alten Stand gestartet.",
    ...(options.detail !== undefined ? { detail: options.detail } : {}),
  };
}

/**
 * Builds a concise, actionable German next-learning-step hint for a valid grade result (#115).
 * Strictly avoids leaking hidden test names or offering disallowed aids during exams.
 */
export function buildGradeNextStepDe(
  result: Pick<
    ParsedGradeSuccess,
    "passed" | "tests" | "diagnostics" | "counterexample"
  > & { readonly unchecked?: boolean },
  options: { readonly examMode?: boolean } = {},
): string {
  const examMode = options.examMode === true;
  if (result.unchecked === true) {
    return "Vergleiche dein Ergebnis selbst mit der Aufgabenstellung.";
  }
  if (result.passed) {
    return examMode
      ? "Alle freigegebenen Prüfungen sind erfüllt. Prüfe deine Lösung abschließend anhand der Aufgabenstellung."
      : "Alle Tests sind erfüllt — du kannst deine Lösung weiter verfeinern oder die nächste Aufgabe öffnen.";
  }

  const firstErrorDiag =
    result.diagnostics.find((d) => d.severity === "error") ??
    result.diagnostics[0];
  if (firstErrorDiag !== undefined) {
    const location =
      firstErrorDiag.file !== undefined && firstErrorDiag.line !== undefined
        ? `${firstErrorDiag.file} (Zeile ${firstErrorDiag.line})`
        : firstErrorDiag.line !== undefined
          ? `Zeile ${firstErrorDiag.line}`
          : firstErrorDiag.file !== undefined
            ? firstErrorDiag.file
            : null;
    return location !== null
      ? `Nächster Schritt: Behebe zuerst den Fehler in ${location} und prüfe erneut.`
      : "Nächster Schritt: Behebe zuerst die angezeigte Fehlermeldung im Programm und prüfe erneut.";
  }

  const firstFailedPublicTest = result.tests.find(
    (t) => !t.hidden && !t.passed,
  );
  if (firstFailedPublicTest !== undefined) {
    return `Nächster Schritt: Prüfe den fehlgeschlagenen Test „${firstFailedPublicTest.name}“ und vergleiche Ausgabe und Erwartung.`;
  }

  if (result.counterexample !== undefined) {
    return `Nächster Schritt: Teste dein Programm mit dem Gegenbeispiel „${result.counterexample}“.`;
  }

  return examMode
    ? "Nächster Schritt: Mindestens eine Anforderung ist noch nicht erfüllt. Prüfe Randfälle anhand der Aufgabenstellung."
    : "Nächster Schritt: Prüfe Randfälle anhand der Aufgabenstellung oder nutze die ruhige Live-Hilfe.";
}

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

  if (normalizedCode === "no_own_program") {
    return {
      errorCode: "no_own_program",
      statusBannerDe: "In diesem Arbeitsbereich gibt es noch kein eigenes Programm.",
    };
  }

  if (normalizedCode === "hidden_tests_invalid") {
    return {
      errorCode: "hidden_tests_invalid",
      statusBannerDe:
        "Der versteckte Test dieser Aufgabe ist ungültig. Das liegt nicht an deinem Programm.",
    };
  }

  if (normalizedCode === "hidden_tests_missing") {
    return {
      errorCode: "hidden_tests_missing",
      statusBannerDe:
        "In diesem Arbeitsstand fehlen die versteckten Tests der Aufgabe, zum Beispiel weil sie erst später dazukamen. Deshalb gibt es kein automatisches Ergebnis.",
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
    const meta = classifyGradeErrorDe(formatted.errorCode);
    return {
      ok: false,
      httpStatus,
      errorCode: formatted.errorCode,
      ...meta,
      statusBannerDe: formatted.statusBannerDe,
      ...(detail !== undefined ? { detail } : {}),
    };
  }

  if (obj === null) {
    const formatted = formatGradeErrorBannerDe(500);
    const meta = classifyGradeErrorDe(formatted.errorCode);
    return {
      ok: false,
      httpStatus: 500,
      errorCode: formatted.errorCode,
      ...meta,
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
    const meta = classifyGradeErrorDe(formatted.errorCode);
    return {
      ok: false,
      httpStatus,
      errorCode: formatted.errorCode,
      ...meta,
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

  // Another file may be open in the editor.
  const checkedFileDe =
    typeof obj["checkedFile"] === "string" ? ` · Datei: ${obj["checkedFile"]}` : "";

  const unchecked = obj["unchecked"] === true && !passed;
  const nextStepDe = buildGradeNextStepDe({
    passed,
    unchecked,
    tests,
    diagnostics,
    ...(counterexample !== undefined ? { counterexample } : {}),
  });

  return {
    ok: true,
    engine,
    passed,
    unchecked,
    badgeDe: unchecked
      ? "Nicht bewertet"
      : passed
        ? "Bestanden"
        : totalTests > 0
          ? "Nicht bestanden"
          : "Fehler",
    summary,
    totalTests,
    passedTests,
    failedTests,
    tests,
    diagnostics,
    ...(stdout !== undefined ? { stdout } : {}),
    ...(counterexample !== undefined ? { counterexample } : {}),
    durationMs,
    // Without test results, only the summary says what happened.
    statusBannerDe:
      (totalTests > 0
        ? formatGradeSuccessBannerDe(passed, passedTests, totalTests, durationMs)
        : summary) + checkedFileDe,
    nextStepDe,
  };
}
