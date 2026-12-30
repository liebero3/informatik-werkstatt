import {
  canCheckSolution,
  describeMissingEditableFile,
  hasEditableProgram,
  normalizeAllowedModules,
  normalizeTaskHints,
  type AssignmentDetail,
  type AssignmentFileMode,
  type AssignmentStarterFile,
  type AssignmentSummary,
  type ModuleKind,
  type PedagogicalPreset,
  type TaskHint,
  type UpdateAssignmentRequest,
} from "@oide/contracts";
import { getModuleKindLabelDe, getPresetLabelDe } from "./cockpit-nav-helpers.js";

export const DISCARD_CHANGES_QUESTION = "Deine Änderungen verwerfen?";

/** Archived assignments go last, so they never become the default selection of a course. */
export function sortArchivedLast(
  assignments: readonly AssignmentSummary[],
): readonly AssignmentSummary[] {
  return [
    ...assignments.filter((a) => a.visibility !== "archived"),
    ...assignments.filter((a) => a.visibility === "archived"),
  ];
}

export function getAssignmentOptionLabel(assignment: AssignmentSummary): string {
  return assignment.visibility === "archived"
    ? `${assignment.title} (archiviert)`
    : assignment.title;
}

export interface AssignmentForm {
  readonly title: string;
  readonly instructions: string;
  readonly moduleKind: ModuleKind;
  /** Additional workshops allowed alongside `moduleKind` for topic focus (#162). */
  readonly extraModules: readonly ModuleKind[];
  readonly preset: PedagogicalPreset;
  /** Value of `<input type="datetime-local">` in local time, empty without a due date. */
  readonly dueLocal: string;
  readonly files: readonly AssignmentStarterFile[];
  readonly hints: readonly TaskHint[];
}

/** Canonical, deduplicated extra workshops excluding the assignment's own `moduleKind`. */
export function normalizeExtraModules(
  primaryModule: ModuleKind,
  extras: readonly ModuleKind[] | undefined,
): ModuleKind[] {
  return normalizeAllowedModules(primaryModule, extras).filter(
    (kind) => kind !== primaryModule,
  );
}

/**
 * Extra workshops shown in Cockpit badges: always empty for exams (`preset === "exam"`),
 * because exams strictly disallow secondary workshops (#112/#162/#212).
 */
export function getVisibleExtraModules(
  assignment: Pick<AssignmentSummary, "moduleKind" | "preset" | "allowedModules">,
): ModuleKind[] {
  if (assignment.preset === "exam") {
    return [];
  }
  return normalizeExtraModules(assignment.moduleKind, assignment.allowedModules);
}

/** Toggles one optional secondary workshop in `extraModules` (never removes `primaryModule`). */
export function toggleExtraModule(
  currentExtras: readonly ModuleKind[],
  primaryModule: ModuleKind,
  target: ModuleKind,
): ModuleKind[] {
  if (target === primaryModule) {
    return normalizeExtraModules(primaryModule, currentExtras);
  }
  const normalized = normalizeExtraModules(primaryModule, currentExtras);
  const next = normalized.includes(target)
    ? normalized.filter((kind) => kind !== target)
    : [...normalized, target];
  return normalizeExtraModules(primaryModule, next);
}

/** Explains how topic focus behaves for the current assignment configuration (#162). */
export function describeAllowedModules(
  form: Pick<AssignmentForm, "moduleKind" | "preset" | "extraModules">,
): string {
  const primaryLabel = getModuleKindLabelDe(form.moduleKind);
  const extras = normalizeExtraModules(form.moduleKind, form.extraModules);
  if (form.preset === "exam") {
    return `In Klausuren bleibt immer nur ${primaryLabel} freigeschaltet. Weitere ausgewählte Werkstätten bleiben für den Übungsmodus gespeichert.`;
  }
  if (extras.length === 0) {
    return `Standardmäßig sehen Lernende bei dieser Aufgabe nur ${primaryLabel}. Fremde Werkstätten bleiben ausgeblendet.`;
  }
  return `Zusätzlich zu ${primaryLabel} freigeschaltet: ${extras.map(getModuleKindLabelDe).join(", ")}. Alle übrigen Werkstätten bleiben ausgeblendet.`;
}

/** `2027-01-31T10:00:00.000Z` -> `2027-01-31T11:00` (local time of the browser). */
export function toLocalInputValue(iso: string | undefined): string {
  if (iso === undefined) {
    return "";
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${String(date.getFullYear()).padStart(4, "0")}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function fromLocalInputValue(value: string): string | null {
  const date = new Date(value);
  return value.length === 0 || Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function createAssignmentForm(detail: AssignmentDetail): AssignmentForm {
  return {
    title: detail.title,
    instructions: detail.instructionsMarkdown ?? "",
    moduleKind: detail.moduleKind,
    extraModules: normalizeExtraModules(detail.moduleKind, detail.allowedModules),
    preset: detail.preset,
    dueLocal: toLocalInputValue(detail.dueAt),
    files: detail.starterFiles,
    hints: detail.hints,
  };
}

export const FILE_MODE_OPTIONS: readonly {
  readonly id: AssignmentFileMode;
  readonly label: string;
}[] = [
  { id: "editable", label: "Bearbeitbar" },
  { id: "readonly", label: "Schreibgeschützt" },
  { id: "hidden", label: "Versteckter Test" },
];

/** What a hidden test has to look like, so that „Prüfen“ can use it. */
const HIDDEN_TEST_FORMATS: Readonly<Record<ModuleKind, string>> = {
  java: "Schreibe ihn als JUnit-Klasse in eine .java-Datei.",
  python: 'Schreibe ihn als .json-Datei, z. B. {"stdoutContains": "Hallo"}. Für Programme mit input() kommen Eingaben dazu: {"stdinLines": ["Ada"], "stdoutContains": "Hallo Ada"}.',
  blocks: 'Schreibe ihn als .json-Datei, z. B. {"expectedStdout": "Fertig"}.',
  automata:
    'Schreibe ihn als .json-Datei, z. B. {"wordTests": [{"word": "ab", "expected": true}]}.',
  sql: 'Schreibe ihn als .json-Datei, z. B. {"referenceSql": "SELECT …"}. Geprüft wird mit der InstaHub-Datenbank, außer du gibst mit "seedSql": "CREATE TABLE …" eine eigene an.',
  web: "Für dieses Modul gibt es noch kein „Prüfen“, der Test bleibt also ohne Wirkung.",
  struktogramm:
    "Für dieses Modul gibt es noch kein „Prüfen“, der Test bleibt also ohne Wirkung.",
};

export function describeFileMode(mode: AssignmentFileMode, moduleKind: ModuleKind): string {
  switch (mode) {
    case "editable":
      return "Lernende arbeiten in dieser Datei.";
    case "readonly":
      return "Lernende können die Datei lesen, aber nicht ändern oder löschen.";
    case "hidden":
      return `Lernende sehen nur, ob sie den Test bestehen, nicht Namen oder Inhalt. ${HIDDEN_TEST_FORMATS[moduleKind]}`;
  }
}

/** A row that was added but never filled in is not a file. */
function filledFiles(files: readonly AssignmentStarterFile[]): AssignmentStarterFile[] {
  return files
    .map((f) => normalizeFile({ ...f, path: f.path.trim() }))
    .filter((f) => f.path.length > 0 || f.content.length > 0);
}

/** Who receives the starter files, and what happens to workspaces that already exist. */
export function describeStarterFiles(
  detail: Pick<AssignmentDetail, "workspaceCount" | "preset">,
  moduleKind: ModuleKind,
  files: readonly AssignmentStarterFile[],
): string {
  const nothingToEdit = describeMissingEditableFile(moduleKind, filledFiles(files));
  if (nothingToEdit !== undefined) {
    return nothingToEdit;
  }
  if (detail.workspaceCount > 0) {
    return detail.preset === "exam"
      ? "Geänderte Dateien bekommt nur, wer neu anfängt. Schon geschriebene Klausuren bleiben, wie sie sind."
      : "Wer die Aufgabe schon geöffnet hat, behält die eigenen Dateien; geänderte bearbeitbare Dateien bekommt nur, wer neu anfängt. Schreibgeschützte Dateien und versteckte Tests werden dagegen bei allen aktualisiert.";
  }
  if (files.length === 0) {
    return "Ohne eigene Dateien beginnen die Lernenden mit der Standardvorlage des Moduls.";
  }
  return hasEditableProgram(moduleKind, files)
    ? "Diese Dateien bekommen die Lernenden beim ersten Öffnen."
    : "Weil keine Programmdatei bearbeitbar ist, bekommen die Lernenden zusätzlich die Standardvorlage des Moduls.";
}

/** Failed checks to choose from; keeps a stored value that is not in the usual list. */
export function listUnlockOptions(
  current: number,
): readonly { readonly value: number; readonly label: string }[] {
  const usual = [0, 1, 2, 3, 4, 5, 10];
  const values = usual.includes(current) ? usual : [...usual, current].sort((a, b) => a - b);
  return values.map((value) => ({
    value,
    label: value === 0 ? "Sofort verfügbar" : `Nach ${value}-mal „Prüfen“ ohne Erfolg`,
  }));
}

/** When learners get to see the hints; tells the teacher if the chosen number has no effect. */
export function describeHints(
  form: Pick<AssignmentForm, "moduleKind" | "preset" | "files" | "hints">,
): string {
  if (form.preset === "exam") {
    return "In Klausuren sehen Lernende keine Hilfen. Eingetragene Hilfen bleiben gespeichert.";
  }
  const hints = filledHints(form.hints);
  if (hints.length === 0) {
    return "Ohne eigene Hilfen fällt der Bereich bei den Lernenden weg.";
  }
  const inOrder = "Lernende öffnen eine Hilfe nach der anderen.";
  if (!hints.some((hint) => (hint.unlockAfterFailedRuns ?? 0) > 0)) {
    return inOrder;
  }
  return canCheckSolution(form.moduleKind, filledFiles(form.files))
    ? `${inOrder} Gesperrte Hilfen werden frei, sobald „Prüfen“ oft genug ohne Erfolg war.`
    : `${inOrder} Ohne Test kann „Prüfen“ falsche Lösungen nicht erkennen. Deshalb sind alle Hilfen sofort verfügbar, egal was du hier einstellst.`;
}

/** A row that was added but never filled in is not a hint. */
function filledHints(hints: readonly TaskHint[]): TaskHint[] {
  return normalizeTaskHints(
    hints
      .map((hint, index) => ({ ...hint, level: index + 1 }))
      .filter(({ title, body }) => title.trim() !== "" || body.trim() !== ""),
  );
}

/** „Bearbeitbar“ is the default and not stored, so equal files always compare equal. */
function normalizeFile({ path, content, mode }: AssignmentStarterFile): AssignmentStarterFile {
  return mode === undefined || mode === "editable" ? { path, content } : { path, content, mode };
}

export type AssignmentChanges = Omit<UpdateAssignmentRequest, "expectedUpdatedAt">;

/** Only what the teacher really changed; an empty object means there is nothing to save. */
export function buildAssignmentChanges(
  detail: AssignmentDetail,
  form: AssignmentForm,
): AssignmentChanges {
  const saved = createAssignmentForm(detail);
  const title = form.title.trim();
  const files = filledFiles(form.files);
  const hints = filledHints(form.hints);
  const extraModules = normalizeExtraModules(form.moduleKind, form.extraModules);
  const savedExtras = normalizeExtraModules(saved.moduleKind, saved.extraModules);
  const allowedModules = normalizeAllowedModules(form.moduleKind, extraModules);
  return {
    ...(title !== saved.title.trim() ? { title } : {}),
    ...(form.instructions !== saved.instructions
      ? { instructionsMarkdown: form.instructions }
      : {}),
    ...(form.moduleKind !== saved.moduleKind ? { moduleKind: form.moduleKind } : {}),
    ...(JSON.stringify(extraModules) !== JSON.stringify(savedExtras)
      ? { allowedModules }
      : {}),
    ...(form.preset !== saved.preset ? { preset: form.preset } : {}),
    ...(form.dueLocal !== saved.dueLocal
      ? { dueAt: fromLocalInputValue(form.dueLocal) }
      : {}),
    ...(JSON.stringify(files) !== JSON.stringify(saved.files.map(normalizeFile))
      ? { starterFiles: files }
      : {}),
    ...(JSON.stringify(hints) !== JSON.stringify(normalizeTaskHints(saved.hints))
      ? { hints }
      : {}),
  };
}

/** First problem the teacher has to fix before saving, or `null`. */
export function validateAssignmentChanges(
  changes: AssignmentChanges,
  form: Pick<AssignmentForm, "moduleKind" | "files">,
): string | null {
  if (changes.title !== undefined && changes.title.length === 0) {
    return "Bitte einen Titel eingeben.";
  }
  if (changes.starterFiles?.some((f) => f.path.length === 0) === true) {
    return "Bitte jeder Startdatei einen Namen geben.";
  }
  if (changes.hints?.some((h) => h.title === "" || h.body.trim() === "") === true) {
    return "Bitte jeder Hilfe einen Titel und einen Text geben.";
  }
  if (changes.starterFiles !== undefined || changes.moduleKind !== undefined) {
    return describeMissingEditableFile(form.moduleKind, filledFiles(form.files)) ?? null;
  }
  return null;
}

export interface ConflictField {
  readonly label: string;
  /** Latest value on the server; empty when the field was cleared. */
  readonly current: string;
  /** Own input when the teacher changed the same field, otherwise `null`. */
  readonly own: string | null;
}

const CONFLICT_FIELDS: readonly {
  readonly label: string;
  readonly read: (form: AssignmentForm) => string;
}[] = [
  { label: "Titel", read: (f) => f.title },
  { label: "Auftrag", read: (f) => f.instructions },
  {
    label: "Abgabe bis",
    read: (f) =>
      f.dueLocal === ""
        ? ""
        : new Date(f.dueLocal).toLocaleString("de-DE", {
            dateStyle: "medium",
            timeStyle: "short",
          }),
  },
  { label: "Modus", read: (f) => getPresetLabelDe(f.preset) },
  { label: "Modul", read: (f) => getModuleKindLabelDe(f.moduleKind) },
  {
    label: "Weitere Werkstätten",
    read: (f) =>
      normalizeExtraModules(f.moduleKind, f.extraModules)
        .map(getModuleKindLabelDe)
        .join(", "),
  },
  {
    label: "Startdateien",
    read: (f) =>
      f.files
        .map((file) => {
          const mode = FILE_MODE_OPTIONS.find((option) => option.id === file.mode);
          const suffix =
            mode === undefined || mode.id === "editable" ? "" : ` (${mode.label})`;
          return `${file.path}${suffix}\n${file.content}`;
        })
        .join("\n\n"),
  },
  {
    label: "Hilfen",
    read: (f) =>
      filledHints(f.hints)
        .map(
          ({ level, title, body, unlockAfterFailedRuns = 0 }) =>
            `${level}. ${title} (${listUnlockOptions(unlockAfterFailedRuns).find((option) => option.value === unlockAfterFailedRuns)!.label})\n${body}`,
        )
        .join("\n\n"),
  },
];

/** What somebody else changed between `base` (loaded into the editor) and `latest`. */
export function describeConflict(
  base: AssignmentDetail,
  latest: AssignmentDetail,
  form: AssignmentForm,
): readonly ConflictField[] {
  const baseForm = createAssignmentForm(base);
  const latestForm = createAssignmentForm(latest);
  const fields = CONFLICT_FIELDS.flatMap(({ label, read }) => {
    const [before, current, own] = [read(baseForm), read(latestForm), read(form)];
    return current === before ? [] : [{ label, current, own: own === before ? null : own }];
  });
  return latest.visibility === base.visibility
    ? fields
    : [
        ...fields,
        {
          label: "Sichtbarkeit",
          current: latest.visibility === "archived" ? "Archiviert" : "Sichtbar",
          own: null,
        },
      ];
}

/** Puts the teacher's own changes on top of the latest state, so they can be saved again. */
export function rebaseAssignmentForm(
  base: AssignmentDetail,
  latest: AssignmentDetail,
  form: AssignmentForm,
): AssignmentForm {
  const own = buildAssignmentChanges(base, form);
  const latestForm = createAssignmentForm(latest);
  const moduleSwitchRejected = own.moduleKind !== undefined && latest.workspaceCount > 0;
  const nextModuleKind =
    own.moduleKind !== undefined && latest.workspaceCount === 0
      ? form.moduleKind
      : latestForm.moduleKind;

  const baseExtras = normalizeExtraModules(base.moduleKind, base.allowedModules);
  const baselineExtrasForForm = normalizeExtraModules(form.moduleKind, baseExtras);
  const formExtras = normalizeExtraModules(form.moduleKind, form.extraModules);
  const hasOwnExtraChange =
    JSON.stringify(formExtras) !== JSON.stringify(baselineExtrasForForm);

  let nextExtraModules: ModuleKind[];
  if (!hasOwnExtraChange) {
    nextExtraModules = normalizeExtraModules(nextModuleKind, latestForm.extraModules);
  } else if (moduleSwitchRejected) {
    // Preserve a previously allowed module that only disappeared as a side effect of
    // switching primary module to it before the switch was rejected.
    const restored = baseExtras.includes(form.moduleKind)
      ? [...formExtras, form.moduleKind]
      : formExtras;
    nextExtraModules = normalizeExtraModules(nextModuleKind, restored);
  } else {
    nextExtraModules = normalizeExtraModules(nextModuleKind, formExtras);
  }

  return {
    ...latestForm,
    ...(own.title !== undefined ? { title: form.title } : {}),
    ...(own.instructionsMarkdown !== undefined ? { instructions: form.instructions } : {}),
    moduleKind: nextModuleKind,
    extraModules: nextExtraModules,
    ...(own.preset !== undefined ? { preset: form.preset } : {}),
    ...(own.dueAt !== undefined ? { dueLocal: form.dueLocal } : {}),
    ...(own.starterFiles !== undefined ? { files: form.files } : {}),
    ...(own.hints !== undefined ? { hints: form.hints } : {}),
  };
}

/**
 * Question to ask before `changes` end a 'Klausur' (or end it earlier), which also unlocks its
 * content; `null` when they do not. Does not rely on `examLocked` alone, because learners may
 * have started since the editor was opened.
 */
export function describeExamEnd(
  detail: AssignmentDetail,
  changes: AssignmentChanges,
  nowMs: number,
): string | null {
  const currentDue = detail.dueAt === undefined ? Infinity : Date.parse(detail.dueAt);
  if (
    detail.preset !== "exam" ||
    detail.visibility === "archived" ||
    currentDue <= nowMs
  ) {
    return null;
  }
  const nextDue = typeof changes.dueAt === "string" ? Date.parse(changes.dueAt) : Infinity;
  if (changes.visibility === "archived" || nextDue <= nowMs) {
    return `Damit gilt die Klausur „${detail.title}“ sofort als beendet, auch wenn noch jemand daran schreibt. Auftrag, Hilfen, Modus und Startdateien lassen sich danach wieder ändern. Klausur jetzt beenden?`;
  }
  if (detail.examLocked && Number.isFinite(currentDue) && nextDue < currentDue) {
    return `Lernende schreiben die Klausur „${detail.title}“ gerade. Mit dem neuen Abgabetermin endet sie früher als bisher. Termin vorziehen?`;
  }
  return null;
}

export function describeDeletion(detail: AssignmentDetail): string {
  const drafts =
    detail.briefingCount === 0
      ? ""
      : detail.briefingCount === 1
        ? " Dabei wird auch ein Plenums-Entwurf zu dieser Aufgabe gelöscht."
        : ` Dabei werden auch ${detail.briefingCount} Plenums-Entwürfe zu dieser Aufgabe gelöscht.`;
  return `Aufgabe „${detail.title}“ endgültig löschen?${drafts}`;
}

/** Request size the backend accepts (Fastify's default `bodyLimit`). */
const MAX_REQUEST_BYTES = 1_048_576;

/**
 * Whether the backend would refuse a request because of its size. It hangs up while the upload is
 * still running, which browsers may report as a network error instead of the status 413.
 */
export function isRequestTooLarge(body: string): boolean {
  return new TextEncoder().encode(body).byteLength > MAX_REQUEST_BYTES;
}

/**
 * German explanation of a rejected request. Only the assignment rules answer in German; messages
 * of the web server itself (expired session, size limit, validation) are English.
 */
export function describeRequestProblem(
  status: number,
  body: { readonly code?: string; readonly message?: string } | null,
): string {
  if (
    body?.message !== undefined &&
    (body.code?.startsWith("assignment_") === true || body.code === "invalid_starter_files")
  ) {
    return body.message;
  }
  switch (status) {
    case 401:
      return "Deine Anmeldung ist abgelaufen. Es wurde nichts gespeichert. Kopiere deine Eingaben und melde dich dann neu an.";
    case 403:
      return "Du darfst die Aufgaben dieses Kurses nicht bearbeiten.";
    case 404:
      return "Diese Aufgabe gibt es nicht mehr.";
    case 413:
      return "Auftrag, Hilfen und Startdateien sind zusammen zu groß (höchstens 1 MB). Es wurde nichts gespeichert. Kürze sie oder entferne eine Datei.";
    case 429:
      return "Das waren gerade zu viele Anfragen. Warte einen Moment und versuche es noch einmal.";
    default:
      return status >= 500
        ? "Auf dem Server ist ein Fehler aufgetreten. Deine Eingaben stehen noch hier. Versuche es gleich noch einmal."
        : "Der Server hat die Eingaben nicht angenommen. Prüfe Titel, Abgabetermin und Dateinamen.";
  }
}

/** Like `describeRequestProblem`, for loading an assignment: nothing was typed or saved yet. */
export function describeLoadProblem(
  status: number,
  body: { readonly code?: string; readonly message?: string } | null,
): { readonly message: string; readonly canRetry: boolean } {
  if (status === 401) {
    return { message: "Deine Anmeldung ist abgelaufen. Melde dich neu an.", canRetry: false };
  }
  if (status >= 500) {
    return {
      message: "Die Aufgabe konnte nicht geladen werden. Versuche es gleich noch einmal.",
      canRetry: true,
    };
  }
  return { message: describeRequestProblem(status, body), canRetry: status === 429 };
}
