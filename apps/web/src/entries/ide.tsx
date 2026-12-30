import { render, type ComponentType } from "preact";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  COLLAB_SESSION_NOTE_MAX_LENGTH,
  OIDE_API_PREFIX,
  isStoredWebProject,
  pickMainProgram,
  type AssignmentSummary,
  type CollabRole,
  type CourseSummary,
  type EnvSummary,
  type ModuleKind,
  type NativeCommandEvent,
  type NativeEditorContext,
  type Principal,
  type SchoolRole,
  type ThemeId,
  type UiProfileId,
  type UserUiPreferences,
  type WorkspaceDetail,
  type WorkspaceFile,
  type WorkspaceFileMutationResponse,
  type WorkspaceSnapshotDetailResponse,
  type WorkspaceSnapshotListResponse,
  type WorkspaceSnapshotRestoreResponse,
} from "@oide/contracts";
import {
  AuthClient,
  KeepaliveBudgetScheduler,
  NativeHostAdapter,
  ReproCaptureService,
  SaveEngine,
  createDirtyJournal,
  isConnectionError,
  type IndexedDbFactoryLike,
  type KnownPiiIdentifiers,
} from "@oide/client-core";
import {
  BookIcon,
  BugReportModal,
  CheckIcon,
  CloseIcon,
  LockIcon,
  CodeSymbolBar,
  DialogBox,
  DEFAULT_EDITOR_FONT_SIZE_PX,
  DEFAULT_EDITOR_TAB_SIZE,
  DEFAULT_EDITOR_WORD_WRAP,
  EditorSettingsControls,
  EyeIcon,
  EyeOffIcon,
  HandIcon,
  HistoryIcon,
  IceBanner,
  ParsonsWidget,
  PlayIcon,
  PrimmPhaseStepper,
  SafeInlineMarkdown,
  SafeMarkdown,
  TaskStepPinBar,
  TieredHintsPanel,
  WorkbenchShell,
  WorkshopSkeleton,
  clampEditorFontSizePx,
  extractTaskSteps,
  normalizeEditorTabSize,
  resolveEffectiveUiConfig,
  resolveShellMotionMode,
  useVisualViewport,
  type CodeEditorApi,
  type CollabEditorReceiver,
  type CommandPaletteItem,
  type EditorCollabConfig,
  type EditorTabSize,
  type GlossaryDrawerProps,
  type PrimmPhase,
  type ProjectReplaceExecution,
  type ProjectSearchMatch,
  type ProjectSearchModalProps,
  type SearchableProjectFile,
  type TaskStep,
  type WorkbenchDrawerView,
  type WorkbenchInspectorTab,
  type WorkbenchLayoutPreset,
  type WorkbenchModule,
  type WorkbenchToolbarAction,
} from "@oide/ui";
import type {
  SnapshotFileRestoreMode,
  SnapshotHistoryListState,
  SnapshotHistoryModalProps,
  SnapshotSummaryItem,
} from "@oide/ui/snapshot-history";

let cachedSnapshotHistoryModal: ComponentType<SnapshotHistoryModalProps> | null = null;
let cachedProjectSearchModal: ComponentType<ProjectSearchModalProps> | null = null;
let cachedGlossaryDrawer: ComponentType<GlossaryDrawerProps> | null = null;
import {
  createDefaultJavaClassContent,
  DEFAULT_JAVA_SOURCE,
  getDefaultWorkshopSpec,
  hasModuleOptOut,
  setModuleOptOut,
} from "@oide/edu-modules/meta";
import type { SqlExecuteResponse } from "@oide/edu-modules/sql";
import type { JavaProjectFile } from "@oide/edu-modules/java";
import type { BlocksPythonHandoffBundle } from "@oide/edu-modules/blocks/core";
import {
  buildGradeNextStepDe,
  buildWorkspaceGradeRequest,
  computeWorkspaceFilesFingerprint,
  createSavePendingGradeError,
  formatGradeTestLabelDe,
  isGradableModuleKind,
  parseGradeHttpResponse,
  type ParsedGradeOutcome,
} from "./grade-helpers.js";
import { AiHintsPanel, useReleasedAiHints } from "./AiHintsPanel.js";
import { HOME_COURSES_SECTION_ID, HomeStartView } from "./HomeStartView.js";
import {
  MissingAssignmentPanel,
  UnusableLinkPanel,
  type NewAssignmentInput,
} from "./MissingAssignmentPanel.js";
import {
  NO_ASSIGNMENT_SUGGESTIONS,
  parseAssignmentSuggestions,
  parseUnusableLink,
  type AssignmentSuggestions,
  type UnusableLink,
} from "./missing-assignment-helpers.js";
import { canManageCourse } from "../course-permissions.js";
import { lookForOwnLogin, tellOtherTabs } from "../account-tabs.js";
import {
  CONNECTION_LOST_DE,
  describeLoginError,
  devLogin,
  isSharedAppDevice,
  LOGOUT_FAILED_DE,
  wasSignedInByCode,
  type SignInHistoryState,
} from "../school-login.js";
import { followLink, keepLinksSignedIn } from "../signed-in-links.js";
import type {
  HomeContinueItem,
  HomeDueItem,
  HomeSummaryResponse,
} from "./home-start-helpers.js";
import type * as PracticeCatalogModule from "./practice-catalog.js";
import {
  formatIdeRoute,
  hasAuthHandoffQuery,
  ideRoutesEqual,
  parseIdeRoute,
  preserveAuthHandoffQuery,
  sanitizeAppReturnPath,
  type IdeRoute,
} from "./ide-router.js";
import {
  isChunkLoad404Error,
  prefetchModule,
  workshopRegistry,
  type LoadedWorkshopExports,
} from "./module-loader.js";
import { POLL_REQUEST_TIMEOUT_MS, usePolling } from "../use-polling.js";
import { HELP_HAND_LABELS_DE, HelpHandPanel, useHelpHand } from "./HelpHandPanel.js";
import { isWatchedWorkspace, lockIfWatched, WatchingNotice } from "./watched-workspace.js";
import type * as CollabClientModule from "./collab-client.js";
import type {
  CollabClient,
  CollabEditorLocation,
  CollabPresenceEvent,
  FollowState,
} from "./collab-client.js";
import { canShareFiles } from "../collab-modules.js";
import {
  isFinalRefusal,
  type ActiveCollabSession,
} from "./collab-session.js";
import {
  applyUpdatedWebProjectFiles,
  beamerOptOutAfterEdit,
  buildPythonDataFiles,
  buildSearchableProjectFiles,
  classifySnapshotListHttpError,
  collabSyncStatusLabelDe,
  collabSyncStatusTone,
  mapWorkspaceSnapshotSummary,
  offsetToLineColumn,
  replaceBlockedReasonDe,
  resolveActiveDriverName,
} from "./ide-integration-helpers.js";
import { useUnloadQuestion } from "./leave-guard.js";
import {
  ConnectionLostBanner,
  LoginWindow,
  SessionExpiredBanner,
  buildSchoolLoginLink,
  readLoginWindow,
  useAccountTabs,
} from "./session-expired.js";
import {
  SaveConflictPanel,
  findOpenConflict,
  useSaveConflicts,
  type SaveConflict,
} from "./save-conflicts.js";
import { readSaveState, type SaveIndicatorState } from "./save-status.js";
import {
  createCopyStore,
  findOwnFile,
  pickInitialFile,
  refreshTaskFiles as carryOutTaskFileRefresh,
} from "./task-file-refresh.js";
import {
  collectNewerText,
  describeUnsavedText,
  readUnsavedText,
  withUnsavedText,
  type UnsavedText,
} from "./unsaved-text.js";
import { pickWorkspaceHelp, WorkspaceHintsSection, type WorkspaceHelp } from "./workspace-hints.js";
import "@oide/ui/styles/tokens.css";
import "@oide/ui/styles/workbench.css";

const WORKSHOP_TITLES_DE: Readonly<Record<ModuleKind, string>> = {
  java: "Java-21-Werkstatt",
  python: "Python-Werkstatt",
  sql: "SQL-Werkstatt (Instahub)",
  blocks: "Blöcke & Bühne (Kl. 6)",
  web: "Web-Werkstatt",
  automata: "Automaten & Grammatiken",
  struktogramm: "Struktogramm (Nassi-Shneiderman)",
};

const MISSING_ASSIGNMENT_NOTICE_DE = "Diese Aufgabe steht noch nicht bereit.";

/** Marks the history entry of an LMS launch; survives a reload without any browser storage. */
interface LaunchHistoryState extends SignInHistoryState {
  readonly oideLmsLaunch?: boolean;
}

/** The bearer token is gone after a reload; people from the LMS sign in by opening its link again. */
function cameFromLms(): boolean {
  // Only configured LMS origins may frame the IDE (`frame-ancestors`).
  return (
    window.self !== window.top ||
    (window.history.state as LaunchHistoryState | null)?.oideLmsLaunch === true
  );
}

interface MissingAssignment {
  readonly course: CourseSummary;
  readonly assignmentSlug: string;
  /** Time of the latest look after a manual retry, `null` before that. */
  readonly recheckedAt: Date | null;
}

/** Okabe-Ito colorblind-safe 8-slot stroke palette for collaborator dots (keeps collab-extension lazy). */
const COLLAB_DOT_COLORS: readonly string[] = [
  "#0072B2",
  "#D55E00",
  "#009E73",
  "#CC79A7",
  "#E69F00",
  "#56B4E9",
  "#F0E442",
  "#332288",
] as const;

function getCollabDotColor(colorSlot: number): string {
  const idx =
    ((Math.floor(colorSlot) % COLLAB_DOT_COLORS.length) +
      COLLAB_DOT_COLORS.length) %
    COLLAB_DOT_COLORS.length;
  return COLLAB_DOT_COLORS[idx]!;
}

function collabRoleLabelDe(role: CollabRole): string {
  switch (role) {
    case "driver":
      return "Schreibt";
    case "navigator":
      return "Schaut zu";
    case "teacher_guest":
      return "Lehrkraft";
  }
}

/** Why an assignment could not be opened, in words for learners. */
async function describeOpenFailure(res: Response): Promise<string> {
  const body = (await res.json().catch(() => ({}))) as {
    code?: string;
    message?: string;
  };
  return (body.code === "assignment_not_available" ||
    body.code === "assignment_without_editable_file") &&
    body.message !== undefined
    ? body.message
    : `Aufgabe konnte nicht geöffnet werden (HTTP ${res.status}).`;
}

function formatWorkspaceCrudErrorDe(actionDe: string, status: number): string {
  switch (status) {
    case 423:
      return `${actionDe}: Arbeitsbereich ist eingefroren oder schreibgeschützt (HTTP 423).`;
    case 403:
      return `${actionDe}: Datei ist gesperrt oder fehlende Berechtigung (HTTP 403).`;
    case 409:
      return `${actionDe}: Eine Datei mit diesem Namen existiert bereits (HTTP 409).`;
    case 400:
      return `${actionDe}: Ungültiger Dateiname oder Pfad (HTTP 400).`;
    default:
      return `${actionDe} fehlgeschlagen (HTTP ${status}).`;
  }
}

export interface FreeWorkshopDraft {
  readonly source: string;
  readonly files: readonly JavaProjectFile[];
  readonly activeFilePath: string;
  readonly dirty: boolean;
  /** Optional auxiliary data files in RAM (e.g. `level.grid.json` for Python GridWorld handoff). */
  readonly dataFiles?: Readonly<Record<string, string>>;
}

export function isFreeWorkshopDraftDirty(
  kind: ModuleKind,
  source: string,
  files: readonly JavaProjectFile[],
  activeFilePath: string,
  dataFiles?: Readonly<Record<string, string>>,
): boolean {
  const spec = getDefaultWorkshopSpec(kind);
  if (kind === "java") {
    if (files.length !== 1) {
      return true;
    }
    const only = files[0];
    if (only === undefined) {
      return source !== spec.source;
    }
    return only.path !== spec.filePath || only.content !== spec.source;
  }
  if (kind === "python" && dataFiles !== undefined && Object.keys(dataFiles).length > 0) {
    return true;
  }
  return source !== spec.source || activeFilePath !== spec.filePath;
}

/**
 * Prepares a standalone in-memory Python draft from a Blocks-to-Python handoff bundle (#161).
 * Includes `level.grid.json` in `dataFiles` for GridWorld programs while leaving Blocks untouched.
 */
export function prepareBlocksPythonDraft(
  bundle: Pick<BlocksPythonHandoffBundle, "entryFilePath" | "mainPy" | "dataFiles">,
): FreeWorkshopDraft {
  const hasDataFiles = Object.keys(bundle.dataFiles).length > 0;
  return {
    source: bundle.mainPy,
    files: [],
    activeFilePath: bundle.entryFilePath,
    dirty: true,
    ...(hasDataFiles ? { dataFiles: { ...bundle.dataFiles } } : {}),
  };
}

/**
 * Finds a visible, startable, non-exam Python follow-up assignment in the same course linked via
 * canonical `continueFromSlug` to the currently open Blocks course assignment (never numeric LMS IDs).
 */
export function findPythonContinueFromAssignment(
  assignments: readonly AssignmentSummary[],
  currentAssignmentId: string | undefined,
): AssignmentSummary | undefined {
  if (currentAssignmentId === undefined) {
    return undefined;
  }
  const current = assignments.find((assignment) => assignment.id === currentAssignmentId);
  if (current === undefined || current.moduleKind !== "blocks") {
    return undefined;
  }
  return assignments.find(
    (candidate) =>
      candidate.id !== current.id &&
      candidate.courseId === current.courseId &&
      candidate.moduleKind === "python" &&
      candidate.preset !== "exam" &&
      candidate.continueFromSlug === current.slug &&
      (candidate.visibility === undefined || candidate.visibility === "visible") &&
      candidate.startable !== false,
  );
}

export type BlocksPendingHandoffResolution =
  | { readonly kind: "run_free_draft" }
  | { readonly kind: "prompt_free_draft_dirty" }
  | { readonly kind: "run_followup" };

/**
 * Decides the next step when confirming an action in the Blocks-to-Python conflict modal (#161).
 * Falling back from a modified follow-up warning to a free draft still asks before overwriting
 * an already dirty free Python draft.
 */
export function resolvePendingBlocksPythonHandoffAction(
  reason: "free_draft_dirty" | "followup_modified",
  action: "free_draft" | "followup",
  hasDirtyFreePythonDraft: boolean,
): BlocksPendingHandoffResolution {
  if (action === "followup") {
    return { kind: "run_followup" };
  }
  if (reason === "followup_modified" && hasDirtyFreePythonDraft) {
    return { kind: "prompt_free_draft_dirty" };
  }
  return { kind: "run_free_draft" };
}

/**
 * Picks strictly an editable Python program file (`.py`) from workspace files — never falls back
 * to auxiliary data files like `level.grid.json` or notes.
 */
export function findEditablePythonEntryFile(
  files: readonly WorkspaceFile[],
): WorkspaceFile | undefined {
  const editable = files.filter(
    (file) => file.readOnly !== true && file.hiddenFromStudents !== true,
  );
  return pickMainProgram("python", editable);
}

export interface BlocksReturnContext {
  readonly route: IdeRoute;
  readonly title: string;
  readonly isCourseAssignment: boolean;
  /** Target workspace id (`null` for free Python draft, workspace id for follow-up assignment). */
  readonly targetWorkspaceId: string | null;
  /** Optional honest German warning/fallback notice that survives the target route transition. */
  readonly warningDe?: string;
}

/**
 * Single source of truth for whether the Blocks-to-Python return banner should be shown
 * (used identically by `hasTopBannerContent` and the banner JSX).
 */
export function shouldShowBlocksReturnBanner(
  context: BlocksReturnContext | null,
  activeWorkspaceId: string | null,
  moduleKind: ModuleKind,
  canHandoffToPython: boolean,
): boolean {
  return (
    context !== null &&
    moduleKind === "python" &&
    canHandoffToPython &&
    context.targetWorkspaceId === activeWorkspaceId
  );
}

export type BlocksFollowUpFallbackReason =
  | "open_failed"
  | "frozen"
  | "network_error"
  | "no_editable_python_file"
  | "course_unavailable";

export type BlocksFollowUpFallbackStage = "prompt" | "cancelled" | "opened_free_draft";

/** Pure German cause statement when a `continueFromSlug` follow-up cannot be opened. */
export function formatBlocksFollowUpFallbackReasonDe(
  followUpTitle: string,
  reason: BlocksFollowUpFallbackReason,
): string {
  switch (reason) {
    case "frozen":
      return `Die Folgeaufgabe „${followUpTitle}“ ist gesperrt.`;
    case "no_editable_python_file":
      return `Die Folgeaufgabe „${followUpTitle}“ enthält keine bearbeitbare Python-Datei.`;
    case "network_error":
      return `Die Folgeaufgabe „${followUpTitle}“ konnte wegen fehlender Verbindung nicht geöffnet werden.`;
    case "course_unavailable":
      return `Der Kurs zur Folgeaufgabe „${followUpTitle}“ ist gerade nicht geladen.`;
    case "open_failed":
      return `Die Folgeaufgabe „${followUpTitle}“ konnte nicht geöffnet werden.`;
  }
}

/**
 * Stage-accurate German fallback notice:
 * - `prompt`: offers free draft as an option (never past tense before confirmation)
 * - `cancelled`: states the handoff was cancelled
 * - `opened_free_draft`: confirms the free Python draft was actually opened
 */
export function formatBlocksFollowUpFallbackNoticeDe(
  reasonTextDe: string,
  stage: BlocksFollowUpFallbackStage,
): string {
  switch (stage) {
    case "prompt":
      return `${reasonTextDe} Du kannst dein Programm stattdessen als freien Python-Entwurf öffnen.`;
    case "cancelled":
      return `${reasonTextDe} Übergabe abgebrochen.`;
    case "opened_free_draft":
      return `${reasonTextDe} Dein Programm wurde stattdessen als freier Python-Entwurf geöffnet.`;
  }
}

/**
 * Resolves the course record for a planned `continueFromSlug` follow-up assignment, or returns an
 * explicit German fallback reason when `courses` does not contain it (e.g. deep-link while loading).
 */
export function resolveFollowUpCourse(
  courses: readonly CourseSummary[],
  followUp: Pick<AssignmentSummary, "courseId" | "title">,
):
  | { readonly ok: true; readonly course: CourseSummary }
  | { readonly ok: false; readonly fallbackReasonDe: string } {
  const course = courses.find((c) => c.id === followUp.courseId);
  if (course !== undefined) {
    return { ok: true, course };
  }
  return {
    ok: false,
    fallbackReasonDe: formatBlocksFollowUpFallbackReasonDe(
      followUp.title,
      "course_unavailable",
    ),
  };
}

export type FollowUpLevelFileClassification =
  | { readonly kind: "missing" }
  | { readonly kind: "editable"; readonly file: WorkspaceFile }
  | { readonly kind: "readonly"; readonly file: WorkspaceFile }
  | { readonly kind: "hidden"; readonly file: WorkspaceFile };

/**
 * Single classification predicate for `level.grid.json` in a follow-up workspace, shared by
 * `isFollowUpWorkspaceAlreadyEdited` and `executeBlocksFollowUpHandoff`.
 */
export function classifyFollowUpLevelFile(
  files: readonly WorkspaceFile[],
): FollowUpLevelFileClassification {
  const existing = files.find((file) => file.path === "level.grid.json");
  if (existing === undefined) {
    return { kind: "missing" };
  }
  if (existing.hiddenFromStudents === true) {
    return { kind: "hidden", file: existing };
  }
  if (existing.readOnly === true) {
    return { kind: "readonly", file: existing };
  }
  return { kind: "editable", file: existing };
}

export interface ScopedCourseAssignments {
  readonly userId: string;
  readonly courseId: string;
  readonly assignments: readonly AssignmentSummary[];
}

/**
 * Resolves the assignment list belonging to `targetCourseId` for `principalUserId`, preferring
 * the workspace-scoped cache only when both `userId` and `courseId` match and falling back to
 * the drawer list only when it matches `targetCourseId`.
 */
export function resolveActiveCourseAssignments(
  principalUserId: string | undefined,
  targetCourseId: string | undefined,
  workspaceScoped: ScopedCourseAssignments | null,
  drawerCourseId: string,
  drawerAssignments: readonly AssignmentSummary[],
): readonly AssignmentSummary[] {
  if (
    principalUserId === undefined ||
    principalUserId.length === 0 ||
    targetCourseId === undefined ||
    targetCourseId.length === 0
  ) {
    return [];
  }
  if (
    workspaceScoped !== null &&
    workspaceScoped.userId === principalUserId &&
    workspaceScoped.courseId === targetCourseId
  ) {
    return workspaceScoped.assignments;
  }
  if (drawerCourseId === targetCourseId) {
    return drawerAssignments;
  }
  return [];
}

/**
 * Returns true if the follow-up Python entry file already has learner edits on the server
 * (`version > 1`) or locally in the offline `dirtyJournal`, preventing silent overwrite (#161).
 */
export function isFollowUpEntryFileAlreadyEdited(
  entryPyFile: Pick<WorkspaceFile, "id" | "version" | "content">,
  nextMainPy: string,
  unsaved: readonly UnsavedText[],
): boolean {
  const unsavedEntry = unsaved.find((item) => item.fileId === entryPyFile.id);
  if (unsavedEntry !== undefined && unsavedEntry.content !== nextMainPy) {
    return true;
  }
  return entryPyFile.version > 1 && entryPyFile.content !== nextMainPy;
}

/**
 * Returns true if ANY file the Blocks-to-Python follow-up handoff would overwrite (`entryPyFile`
 * or an existing editable `level.grid.json`) already has learner edits on the server (`version > 1`)
 * or locally in `dirtyJournal`, preventing silent overwrite (#161).
 */
export function isFollowUpWorkspaceAlreadyEdited(
  files: readonly WorkspaceFile[],
  entryPyFile: Pick<WorkspaceFile, "id" | "version" | "content">,
  bundle: Pick<BlocksPythonHandoffBundle, "mainPy" | "dataFiles">,
  unsaved: readonly UnsavedText[],
): boolean {
  if (isFollowUpEntryFileAlreadyEdited(entryPyFile, bundle.mainPy, unsaved)) {
    return true;
  }
  const nextLevelJson = bundle.dataFiles["level.grid.json"];
  if (nextLevelJson === undefined) {
    return false;
  }
  const levelClass = classifyFollowUpLevelFile(files);
  if (levelClass.kind !== "editable") {
    return false;
  }
  return isFollowUpEntryFileAlreadyEdited(levelClass.file, nextLevelJson, unsaved);
}

/**
 * Preserves unsaved offline journal entries for files NOT overwritten by the Blocks-to-Python
 * handoff while dropping entries for the files being replaced right now.
 */
export function filterRemainingFollowUpUnsaved(
  unsaved: readonly UnsavedText[],
  overwrittenFileIds: ReadonlySet<string>,
): readonly UnsavedText[] {
  return unsaved.filter((item) => !overwrittenFileIds.has(item.fileId));
}

export type ExecuteBlocksFollowUpHandoffResult =
  | { readonly ok: true; readonly warningDe?: string }
  | { readonly ok: false; readonly reason: "stale" | "no_editable_python_file" };

export interface ExecuteBlocksFollowUpHandoffInput {
  readonly bundle: BlocksPythonHandoffBundle;
  readonly followUp: AssignmentSummary;
  readonly course: CourseSummary;
  readonly openedWorkspace: WorkspaceDetail;
  /** Unsaved offline edits read from `dirtyJournal` for `openedWorkspace`. */
  readonly unsaved?: readonly UnsavedText[];
  readonly returnRoute: IdeRoute;
  readonly returnTitle: string;
  /** Returns false if the learner switched away while preparing the follow-up workspace. */
  readonly isStillCurrent: () => boolean;
  readonly createLevelFile: (
    workspaceId: string,
    content: string,
  ) => Promise<WorkspaceFile | undefined>;
  readonly onAppliedRouteKey: (routeKey: string) => void;
  readonly onLoadedWorkspace: (
    ws: WorkspaceDetail,
    statusMessage: string,
    preferredPath?: string,
    remainingUnsaved?: readonly UnsavedText[],
  ) => void;
  readonly onSetReturnContext: (context: BlocksReturnContext) => void;
  readonly onWriteTransferredFiles: (
    wsId: string,
    entryPyFile: WorkspaceFile,
    editableLevelFile: WorkspaceFile | undefined,
    mainPy: string,
    levelJson: string | undefined,
  ) => void;
  readonly onFlushWorkspace: (wsId: string) => Promise<unknown>;
  /** Direct route push (`showRoute`) so the newly loaded Python workspace never triggers a leave guard. */
  readonly onShowRoute: (route: IdeRoute, mode: "push" | "replace") => void;
}

/**
 * Pure orchestration helper for the `continueFromSlug` Blocks-to-Python follow-up handoff (#161).
 * Verifies an editable `.py` file BEFORE creating auxiliary files, preserves unsaved edits in
 * unrelated files, attaches any level-file warning directly to `BlocksReturnContext` so it
 * survives the route change, and switches routes via `onShowRoute` directly.
 */
export async function executeBlocksFollowUpHandoff(
  input: ExecuteBlocksFollowUpHandoffInput,
): Promise<ExecuteBlocksFollowUpHandoffResult> {
  const {
    bundle,
    followUp,
    course,
    openedWorkspace,
    unsaved = [],
    returnRoute,
    returnTitle,
    isStillCurrent,
    createLevelFile,
    onAppliedRouteKey,
    onLoadedWorkspace,
    onSetReturnContext,
    onWriteTransferredFiles,
    onFlushWorkspace,
    onShowRoute,
  } = input;

  if (!isStillCurrent()) {
    return { ok: false, reason: "stale" };
  }

  // Must verify an editable `.py` entry file BEFORE creating `level.grid.json` so we never
  // create orphan files or overwrite `level.grid.json`/notes with Python code.
  const entryPyFile = findEditablePythonEntryFile(openedWorkspace.files);
  if (entryPyFile === undefined) {
    return { ok: false, reason: "no_editable_python_file" };
  }

  const nextFiles = [...openedWorkspace.files];
  const levelJson = bundle.dataFiles["level.grid.json"];
  let editableLevelFile: WorkspaceFile | undefined;
  let warningDe: string | undefined;

  if (levelJson !== undefined) {
    const levelClass = classifyFollowUpLevelFile(nextFiles);
    switch (levelClass.kind) {
      case "missing":
        try {
          const created = await createLevelFile(openedWorkspace.id, levelJson);
          if (!isStillCurrent()) {
            return { ok: false, reason: "stale" };
          }
          if (created !== undefined) {
            nextFiles.push(created);
          } else {
            warningDe =
              "Die Gitterwelt-Datei „level.grid.json“ konnte in der Folgeaufgabe nicht angelegt werden — prüfe die Verbindung oder übertrage sie manuell.";
          }
        } catch {
          if (!isStillCurrent()) {
            return { ok: false, reason: "stale" };
          }
          warningDe =
            "Die Gitterwelt-Datei „level.grid.json“ konnte in der Folgeaufgabe nicht angelegt werden — prüfe die Verbindung oder übertrage sie manuell.";
        }
        break;
      case "hidden":
        warningDe =
          "Die versteckte „level.grid.json“ der Folgeaufgabe bleibt unverändert und wurde nicht durch die Gitterwelt deines Blockprogramms ersetzt.";
        break;
      case "readonly":
        if (levelClass.file.content.trim() !== levelJson.trim()) {
          warningDe =
            "Die schreibgeschützte „level.grid.json“ der Folgeaufgabe bleibt unverändert und weicht von der Gitterwelt deines Blockprogramms ab.";
        }
        break;
      case "editable":
        editableLevelFile = levelClass.file;
        break;
    }
  }

  if (!isStillCurrent()) {
    return { ok: false, reason: "stale" };
  }

  const hydratedWs: WorkspaceDetail = { ...openedWorkspace, files: nextFiles };
  const targetRoute: IdeRoute = {
    kind: "assignment",
    courseSlug: course.slug,
    assignmentSlug: followUp.slug,
  };
  const overwrittenIds = new Set<string>([
    entryPyFile.id,
    ...(editableLevelFile !== undefined ? [editableLevelFile.id] : []),
  ]);
  const remainingUnsaved = filterRemainingFollowUpUnsaved(unsaved, overwrittenIds);

  onAppliedRouteKey(`assignment:${course.slug}:${followUp.slug}`);
  const statusMessage =
    warningDe !== undefined
      ? `[Blöcke → Python] Folgeaufgabe „${followUp.title}“ vorbereitet — Hinweis: ${warningDe}`
      : `[Blöcke → Python] Folgeaufgabe „${followUp.title}“ aus deinem Blockprogramm vorbereitet (Blockoriginal bleibt unverändert).`;
  onLoadedWorkspace(hydratedWs, statusMessage, entryPyFile.path, remainingUnsaved);
  onSetReturnContext({
    route: returnRoute,
    title: returnTitle,
    isCourseAssignment: true,
    targetWorkspaceId: hydratedWs.id,
    ...(warningDe !== undefined ? { warningDe } : {}),
  });

  if (!hydratedWs.frozen) {
    onWriteTransferredFiles(
      hydratedWs.id,
      entryPyFile,
      editableLevelFile,
      bundle.mainPy,
      levelJson,
    );
    void onFlushWorkspace(hydratedWs.id).catch(() => {});
  }

  onShowRoute(targetRoute, "push");
  return warningDe !== undefined ? { ok: true, warningDe } : { ok: true };
}

export function resolveNonCollidingJavaFileName(
  existingPaths: ReadonlySet<string>,
  baseName: string,
): string {
  if (!existingPaths.has(baseName)) {
    return baseName;
  }
  const stem = baseName.replace(/\.java$/i, "");
  let suffix = 2;
  while (existingPaths.has(`${stem}${suffix}.java`)) {
    suffix += 1;
  }
  return `${stem}${suffix}.java`;
}

let lastFreeJavaFileId = 1;

/** Never the id of a deleted file, because the editor tells files apart by it. The template file has id 1. */
function newFreeJavaFileId(files: readonly JavaProjectFile[]): number {
  lastFreeJavaFileId = Math.max(lastFreeJavaFileId, ...files.map((file) => file.id)) + 1;
  return lastFreeJavaFileId;
}

export function prepareParsonsJavaDraft(
  existingDraft: FreeWorkshopDraft | undefined,
  parsonsCode: string,
  mode: "add_file" | "replace",
): FreeWorkshopDraft {
  const existingFiles =
    mode === "add_file" && existingDraft !== undefined && existingDraft.files.length > 0
      ? existingDraft.files
      : [];
  const existingPaths = new Set(existingFiles.map((f) => f.path));
  const targetFilePath =
    mode === "add_file"
      ? resolveNonCollidingJavaFileName(existingPaths, "QueueZaehler.java")
      : "QueueZaehler.java";
  const className = targetFilePath.replace(/\.java$/i, "");
  const wrappedCode = `public class ${className} {\n${parsonsCode}\n}\n`;
  const nextFiles: readonly JavaProjectFile[] = [
    ...existingFiles,
    { id: newFreeJavaFileId(existingFiles), path: targetFilePath, content: wrappedCode },
  ];
  return {
    source: wrappedCode,
    files: nextFiles,
    activeFilePath: targetFilePath,
    dirty: true,
  };
}

const TEXT_CODE_MODULES: ReadonlySet<ModuleKind> = new Set([
  "java",
  "python",
  "sql",
  "web",
]);

/**
 * Extracts the active web tab filename (e.g. `index.html`, `style.css`, `app.js`)
 * from CodeMirror's `aria-label="Quelltext von <path>"` attribute.
 */
export function extractWebActiveFilePathFromAriaLabel(
  ariaLabel: string | null | undefined,
): string | null {
  if (!ariaLabel) {
    return null;
  }
  const prefix = "Quelltext von ";
  if (!ariaLabel.startsWith(prefix)) {
    return null;
  }
  const filePath = ariaLabel.slice(prefix.length).trim();
  return filePath.length > 0 ? filePath : null;
}

/**
 * Returns `true` when DOM focus is inside a non-editor form control (stdin, rename input,
 * search field, select) or modal dialog so symbol bars and native keys never inject into
 * the source editor while typing elsewhere (#103, #111).
 */
export function isForeignInputElement(
  element: Pick<Element, "tagName" | "closest"> | null | undefined,
): boolean {
  if (element === null || element === undefined) {
    return false;
  }
  const tag = element.tagName.toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  if (typeof element.closest === "function") {
    if (element.closest('[role="dialog"], [role="alertdialog"]') !== null) {
      return true;
    }
  }
  return false;
}

export interface EditorBarVisibilityParams {
  readonly showCodeSymbolBar: boolean;
  readonly hasNativeAccessoryBar: boolean;
  readonly isWorkbenchVisible: boolean;
  readonly moduleKind: ModuleKind;
  readonly readOnly: boolean;
  readonly hasOpenModal: boolean;
  readonly hasForeignFocus: boolean;
}

/**
 * Determines whether the web `<CodeSymbolBar>` should be enabled (#103, #111).
 */
export function shouldEnableCodeSymbolBar(params: EditorBarVisibilityParams): boolean {
  if (!params.showCodeSymbolBar || params.hasNativeAccessoryBar) {
    return false;
  }
  if (!params.isWorkbenchVisible || !TEXT_CODE_MODULES.has(params.moduleKind)) {
    return false;
  }
  if (params.readOnly || params.hasOpenModal || params.hasForeignFocus) {
    return false;
  }
  return true;
}

export interface BuildNativeEditorContextParams {
  readonly isWorkbenchVisible: boolean;
  readonly moduleKind: ModuleKind;
  readonly readOnly: boolean;
  readonly inExam: boolean;
  readonly filePath: string;
  readonly canRunTests: boolean;
  readonly tabSize: number;
  readonly hasOpenModal: boolean;
  readonly hasForeignFocus: boolean;
}

/**
 * Builds the `NativeEditorContext` sent to `OideWebView` / `CodeAccessoryBar` (#111).
 * Marks `readOnly: true` whenever the Startseite, a modal dialog, a visual module, or a
 * foreign input (stdin, filename, search) has focus so native bars and Tab stay out of the way.
 */
export function buildNativeEditorContext(
  params: BuildNativeEditorContextParams,
): NativeEditorContext {
  const effectiveReadOnly =
    !params.isWorkbenchVisible ||
    params.readOnly ||
    params.hasOpenModal ||
    params.hasForeignFocus ||
    !TEXT_CODE_MODULES.has(params.moduleKind);

  return {
    moduleKind: params.moduleKind,
    readOnly: effectiveReadOnly,
    inExam: params.inExam,
    ...(params.filePath.length > 0 ? { filePath: params.filePath } : {}),
    canRunTests: params.isWorkbenchVisible && params.canRunTests,
    tabSize: Math.max(1, Math.min(8, Math.round(params.tabSize))),
  };
}

function scrollActiveEditorLineIntoView(): void {
  if (typeof document === "undefined") {
    return;
  }
  const target =
    document.querySelector(".cm-editor .cm-activeLine") ??
    document.querySelector(".cm-editor .cm-cursor");
  if (target !== null && typeof target.scrollIntoView === "function") {
    target.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
}

const PRACTICE_LOADING_FALLBACK_MARKDOWN = `# Freie Werkstatt

Einstiegsaufgabe wird geladen…`;

const THEMES: readonly { readonly id: ThemeId; readonly label: string }[] = [
  { id: "light", label: "Hell" },
  { id: "dark", label: "Dunkel" },
  { id: "hc-light", label: "Beamer (HC Hell)" },
  { id: "hc-dark", label: "Kontrast (HC Dunkel)" },
];

const PROFILES: readonly { readonly id: UiProfileId; readonly label: string }[] = [
  { id: "explorer", label: "Entdecker (Kl. 6)" },
  { id: "workshop", label: "Werkstatt (9/10)" },
  { id: "sek2", label: "Sek II / Abitur" },
];

const COLLAB_UNSUPPORTED_MESSAGE =
  "Diese Aufgabe kann nur eine Person zur selben Zeit bearbeiten. Das gilt für Blöcke, Automaten, Struktogramme und ältere Web-Projekte. Arbeitet an einem Bildschirm oder wechselt euch ab.";

/** How long leaving a workspace or a pair session waits for the last changes to be saved. */
const LEAVE_SAVE_TIMEOUT_MS = 3_000;

function saveIndicatorLabel(state: SaveIndicatorState): string {
  switch (state) {
    case "idle":
      return "Bereit";
    case "saving":
      return "Speichert…";
    case "saved":
      return "Gespeichert";
    case "conflict":
      return "Konflikt";
    case "exam_frozen":
      return "Klausur eingefroren";
    case "error":
      return "Speicherfehler";
  }
}

function readLocationRoute(): IdeRoute {
  return parseIdeRoute(window.location.pathname, window.location.search);
}

/** Reads the one-time code and the target that a login or an LMS start leaves in the fragment. */
function readAuthHandoff(): {
  readonly code: string;
  readonly target: URL;
  /** The whole fragment; LTI launches add details about the link. */
  readonly params: URLSearchParams;
} | null {
  const params = new URLSearchParams(window.location.hash.slice(1));
  const code = params.get("code");
  if (code === null || code.length === 0) {
    return null;
  }
  return {
    code,
    target: new URL(sanitizeAppReturnPath(params.get("next")), window.location.origin),
    params,
  };
}

function IdeApp({ isSharedApp }: { readonly isSharedApp: boolean }) {
  const initialRoute = useMemo(() => {
    const { pathname, search } = readAuthHandoff()?.target ?? window.location;
    return parseIdeRoute(pathname, search);
  }, []);
  const initialWorkshopKind: ModuleKind =
    initialRoute.kind === "workshop" ? initialRoute.moduleKind : "java";
  const initialWorkshopSpec = getDefaultWorkshopSpec(initialWorkshopKind);

  const [route, setRoute] = useState<IdeRoute>(initialRoute);
  const [routeStatusNotice, setRouteStatusNotice] = useState<string | null>(null);
  /** Until the first answer about the session, a link to a task shows neither login nor editor. */
  const [authPending, setAuthPending] = useState<boolean>(true);
  /** Set when the server could not be asked who is signed in; asks again. */
  const [retrySignIn, setRetrySignIn] = useState<(() => void) | null>(null);
  /** Set while the course of an assignment route lacks that assignment (#182). */
  const [missingAssignment, setMissingAssignment] = useState<MissingAssignment | null>(null);
  /** Bumped to look for a missing assignment again. */
  const [routeRetryTick, setRouteRetryTick] = useState<number>(0);
  const [routeRetryPending, setRouteRetryPending] = useState<boolean>(false);
  /** Form suggestions of the LTI launch that opened this page, bound to its assignment route. */
  const launchSuggestionsRef = useRef<{
    readonly route: IdeRoute;
    readonly suggestions: AssignmentSuggestions;
  } | null>(null);
  /** Set after an LTI launch whose link names no valid assignment; the start page explains it. */
  const [unusableLink, setUnusableLink] = useState<UnusableLink | null>(null);
  const [wipeHandoverNotice, setWipeHandoverNotice] = useState<string | null>(null);
  const [theme, setTheme] = useState<ThemeId>("light");
  const [profile, setProfile] = useState<UiProfileId>("sek2");
  const [editorFontSizePx, setEditorFontSizePx] = useState<number>(
    DEFAULT_EDITOR_FONT_SIZE_PX,
  );
  const [editorWordWrap, setEditorWordWrap] = useState<boolean>(
    DEFAULT_EDITOR_WORD_WRAP,
  );
  const [editorTabSize, setEditorTabSize] = useState<EditorTabSize>(
    DEFAULT_EDITOR_TAB_SIZE,
  );
  const [moduleKind, setModuleKind] = useState<ModuleKind>(initialWorkshopKind);
  const [activeFilePath, setActiveFilePath] = useState<string>(
    initialWorkshopSpec.filePath,
  );
  const [source, setSource] = useState<string>(initialWorkshopSpec.source);
  const [consoleOutput, setConsoleOutput] = useState<string>(
    "Bereit. Wähle eine Aufgabe aus oder starte eine lokale Prüfung.",
  );
  const [beamerOptOut, setBeamerOptOut] = useState<boolean>(false);
  const [bugModalOpen, setBugModalOpen] = useState<boolean>(false);
  const [iceFingerprint, setIceFingerprint] = useState<string | null>(null);
  const [isSharedSession, setSharedDevice] = useState<boolean>(false);
  const sharedDevice = isSharedApp || isSharedSession;
  /** Outlives signing out, so that the next person at a shared device finds the box ticked. */
  const [sharedDeviceTicked, setDevSharedDeviceChecked] = useState<boolean>(false);
  const devSharedDeviceChecked = isSharedApp || sharedDeviceTicked;
  const [principal, setPrincipal] = useState<Principal | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);

  // Backend Course / Assignment / Workspace state
  const [courses, setCourses] = useState<readonly CourseSummary[]>([]);
  const [coursesLoaded, setCoursesLoaded] = useState<boolean>(false);
  const [coursesLoading, setCoursesLoading] = useState<boolean>(false);
  const [coursesError, setCoursesError] = useState<string | null>(null);
  const [selectedCourseId, setSelectedCourseId] = useState<string>("");
  const [assignments, setAssignments] = useState<readonly AssignmentSummary[]>([]);
  const [workspaceCourseAssignments, setWorkspaceCourseAssignments] =
    useState<ScopedCourseAssignments | null>(null);
  const workspaceCourseAssignSeqRef = useRef<number>(0);
  const workspaceCourseAssignAbortRef = useRef<AbortController | null>(null);
  const activeAssignments = useMemo(
    () => assignments.filter((a) => a.visibility !== "archived"),
    [assignments],
  );
  const [assignmentsLoading, setAssignmentsLoading] = useState<boolean>(false);
  const [assignmentsError, setAssignmentsError] = useState<string | null>(null);
  const [homeSummary, setHomeSummary] = useState<HomeSummaryResponse | null>(null);
  const [homeSummaryLoading, setHomeSummaryLoading] = useState<boolean>(false);
  const [homeSummaryError, setHomeSummaryError] = useState<string | null>(null);
  const coursesReqSeqRef = useRef<number>(0);
  const assignmentsReqSeqRef = useRef<number>(0);
  const homeSummaryReqSeqRef = useRef<number>(0);
  const coursesAbortRef = useRef<AbortController | null>(null);
  const assignmentsAbortRef = useRef<AbortController | null>(null);
  const homeSummaryAbortRef = useRef<AbortController | null>(null);
  const loggingOutRef = useRef<boolean>(false);
  const [activeWorkspace, setActiveWorkspace] = useState<WorkspaceDetail | null>(null);
  /** Changes while the workspace stays open (#188), so it is not part of `activeWorkspace`. */
  const [workspaceHelp, setWorkspaceHelp] = useState<WorkspaceHelp>({});
  const [workspaceFiles, setWorkspaceFiles] = useState<readonly WorkspaceFile[]>([]);
  const [activeFileId, setActiveFileId] = useState<string | null>(null);
  const [guestJavaFiles, setGuestJavaFiles] = useState<readonly JavaProjectFile[]>(() => [
    { id: 1, path: "Main.java", content: DEFAULT_JAVA_SOURCE },
  ]);
  const [guestPythonDataFiles, setGuestPythonDataFiles] = useState<
    Readonly<Record<string, string>>
  >({});
  // A new object each time: the save engine may have changed although the report is the same.
  const [saveReport, setSaveReport] = useState<{ readonly state: SaveIndicatorState }>({
    state: "idle",
  });
  const setSaveState = useCallback((state: SaveIndicatorState) => setSaveReport({ state }), []);
  const [snapshotStatus, setSnapshotStatus] = useState<string | null>(null);

  // Lazy-loaded workshop state (#57)
  const [loadedWorkshop, setLoadedWorkshop] = useState<LoadedWorkshopExports | null>(() =>
    workshopRegistry.getCached(initialWorkshopKind),
  );
  const [workshopLoadError, setWorkshopLoadError] = useState<{
    readonly message: string;
    readonly isChunkStale: boolean;
  } | null>(null);

  // Snapshot History & Diff modal state (#70, #125, lazy-loaded chunk to protect Zone-1 budget)
  const [historyModalOpen, setHistoryModalOpen] = useState<boolean>(false);
  const [historySummaries, setHistorySummaries] = useState<readonly SnapshotSummaryItem[]>([]);
  const [historyListState, setHistoryListState] = useState<SnapshotHistoryListState>("idle");
  const [historyListError, setHistoryListError] = useState<string | null>(null);
  const [historyHasMore, setHistoryHasMore] = useState<boolean>(false);
  const [historyNextBeforeSeq, setHistoryNextBeforeSeq] = useState<string | null>(null);
  const [historyLoadingMore, setHistoryLoadingMore] = useState<boolean>(false);
  const [historyCreatingSnapshot, setHistoryCreatingSnapshot] = useState<boolean>(false);
  const [historyCreateError, setHistoryCreateError] = useState<string | null>(null);
  const [historyRestoring, setHistoryRestoring] = useState<boolean>(false);
  const [HistoryModalComp, setHistoryModalComp] = useState<
    ComponentType<SnapshotHistoryModalProps> | null
  >(() => cachedSnapshotHistoryModal);
  const [historyChunkError, setHistoryChunkError] = useState<string | null>(null);
  const [historyChunkRetryTick, setHistoryChunkRetryTick] = useState<number>(0);
  const historyListAbortRef = useRef<AbortController | null>(null);
  const historyDetailAbortRef = useRef<AbortController | null>(null);

  // Project-wide Search & Replace modal state (#120, lazy-loaded chunk to protect Zone-1 budget)
  const [projectSearchOpen, setProjectSearchOpen] = useState<boolean>(false);
  const [ProjectSearchModalComp, setProjectSearchModalComp] = useState<
    ComponentType<ProjectSearchModalProps> | null
  >(() => cachedProjectSearchModal);
  const [projectSearchChunkError, setProjectSearchChunkError] = useState<string | null>(null);
  const [projectSearchChunkRetryTick, setProjectSearchChunkRetryTick] = useState<number>(0);

  // Task step pinning, layout presets & sidebar drawer views (#119, purely ephemeral in RAM)
  const [pinnedTaskStepId, setPinnedTaskStepId] = useState<string | null>(null);
  const [layoutPreset, setLayoutPreset] = useState<WorkbenchLayoutPreset>("compare");
  const [activeDrawerViewId, setActiveDrawerViewId] = useState<string>("courses");

  useEffect(() => {
    if (!historyModalOpen || HistoryModalComp !== null) {
      return;
    }
    let cancelled = false;
    setHistoryChunkError(null);
    void import("@oide/ui/snapshot-history")
      .then((mod) => {
        cachedSnapshotHistoryModal = mod.SnapshotHistoryModal;
        if (!cancelled) {
          setHistoryModalComp(() => mod.SnapshotHistoryModal);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setHistoryChunkError(
            "Verlaufsansicht konnte nicht geladen werden. Bitte erneut versuchen.",
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [historyModalOpen, HistoryModalComp, historyChunkRetryTick]);

  useEffect(() => {
    if (!projectSearchOpen || ProjectSearchModalComp !== null) {
      return;
    }
    let cancelled = false;
    setProjectSearchChunkError(null);
    void import("@oide/ui/project-search")
      .then((mod) => {
        cachedProjectSearchModal = mod.ProjectSearchModal;
        if (!cancelled) {
          setProjectSearchModalComp(() => mod.ProjectSearchModal);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setProjectSearchChunkError(
            "Suchdialog konnte nicht geladen werden. Bitte erneut versuchen.",
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [projectSearchOpen, ProjectSearchModalComp, projectSearchChunkRetryTick]);

  const activeFile = useMemo(
    () =>
      activeFileId !== null
        ? (workspaceFiles.find((f) => f.id === activeFileId) ?? workspaceFiles[0] ?? null)
        : (workspaceFiles[0] ?? null),
    [activeFileId, workspaceFiles],
  );

  // Quiet Live-Help Queue state (strictly ephemeral in RAM, 0 local browser storage)
  const [helpPanelOpen, setHelpPanelOpen] = useState<boolean>(false);

  // Zone-1 server-grader state (strictly ephemeral in RAM)
  const [gradeBusy, setGradeBusy] = useState<boolean>(false);
  const [gradeOutcome, setGradeOutcome] = useState<ParsedGradeOutcome | null>(null);
  const [gradePanelOpen, setGradePanelOpen] = useState<boolean>(false);
  const [gradeDetailsExpanded, setGradeDetailsExpanded] = useState<boolean>(true);
  const [gradeSnapshotHash, setGradeSnapshotHash] = useState<string | null>(null);

  // Pure in-memory RAM drafts for free workshops (#96, 0 bytes browser storage)
  const freeDraftsRef = useRef<Map<ModuleKind, FreeWorkshopDraft>>(new Map());
  const [freeDraftRevision, setFreeDraftRevision] = useState<number>(0);
  /** Counts replaced projects: undo steps of the old one must not reach the new one. */
  const [projectReplacements, setProjectReplacements] = useState<number>(0);
  const [resetDraftConfirmOpen, setResetDraftConfirmOpen] = useState<boolean>(false);
  const resetDraftCancelRef = useRef<HTMLButtonElement | null>(null);

  // Safe Parsons-to-editor handoff state (#98, strictly ephemeral in RAM)
  const [parsonsReturnContext, setParsonsReturnContext] = useState<{
    readonly route: IdeRoute;
    readonly title: string;
  } | null>(null);
  const [pendingParsonsHandoff, setPendingParsonsHandoff] = useState<{
    readonly code: string;
    readonly hasCollision: boolean;
  } | null>(null);
  const parsonsCancelRef = useRef<HTMLButtonElement | null>(null);
  const parsonsHandoffInFlightRef = useRef<boolean>(false);

  // Safe one-way Blocks-to-Python handoff state (#161, strictly ephemeral in RAM)
  const [blocksReturnContext, setBlocksReturnContext] = useState<BlocksReturnContext | null>(null);
  const [pendingBlocksPythonHandoff, setPendingBlocksPythonHandoff] = useState<{
    readonly bundle: BlocksPythonHandoffBundle;
    readonly reason: "free_draft_dirty" | "followup_modified";
    readonly sourceWorkspaceId: string | null;
    readonly fallbackReasonDe?: string;
    readonly followUpAssignment?: AssignmentSummary;
    readonly followUpCourse?: CourseSummary;
    readonly followUpWorkspace?: WorkspaceDetail;
    readonly followUpUnsaved?: readonly UnsavedText[];
  } | null>(null);
  const blocksPythonCancelRef = useRef<HTMLButtonElement | null>(null);
  const blocksPythonHandoffInFlightRef = useRef<boolean>(false);
  const pendingDiagnosticJumpRef = useRef<{
    readonly path: string;
    readonly line: number;
    readonly column: number;
  } | null>(null);

  /** Leaving `workspaceId` waits for a decision because its last changes are not saved. */
  const [blockedLeave, setBlockedLeave] = useState<{
    readonly workspaceId: string;
    readonly proceed: () => void;
  } | null>(null);
  const leaveSeqRef = useRef<number>(0);
  const saveConflicts = useSaveConflicts();
  const {
    open: openSaveConflicts,
    report: reportSaveConflict,
    start: startSaveConflicts,
  } = saveConflicts;

  // Collapsible Partnerarbeit details for small viewports (#116)
  const [collabDetailsExpanded, setCollabDetailsExpanded] = useState<boolean>(true);

  // Offline DaZ Glossary & PRIMM/Parsons ephemeral practice state (RAM-only, 0 bytes browser storage)
  const [glossaryOpen, setGlossaryOpen] = useState<boolean>(false);
  const [GlossaryDrawerComp, setGlossaryDrawerComp] = useState<
    ComponentType<GlossaryDrawerProps> | null
  >(() => cachedGlossaryDrawer);

  useEffect(() => {
    if (!glossaryOpen || GlossaryDrawerComp !== null) {
      return;
    }
    let cancelled = false;
    void import("./lazy-glossary.js")
      .then((mod) => {
        cachedGlossaryDrawer = mod.GlossaryDrawer;
        if (!cancelled) {
          setGlossaryDrawerComp(() => mod.GlossaryDrawer);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [GlossaryDrawerComp, glossaryOpen]);
  const [practiceOpen, setPracticeOpen] = useState<boolean>(false);
  const [practiceCatalog, setPracticeCatalog] = useState<typeof PracticeCatalogModule | null>(null);
  const [practiceCatalogError, setPracticeCatalogError] = useState<string | null>(null);
  const [practiceCatalogRetryTick, setPracticeCatalogRetryTick] = useState<number>(0);
  const [primmPhase, setPrimmPhase] = useState<PrimmPhase>("predict");
  const [primmPrediction, setPrimmPrediction] = useState<string>("");
  const [primmSavedPrediction, setPrimmSavedPrediction] = useState<string | null>(null);
  const [primmSelfCheckOpen, setPrimmSelfCheckOpen] = useState<boolean>(false);

  // Realtime Pair Programming state (strictly ephemeral in RAM, 0 bytes local browser storage)
  const [collabSession, setCollabSession] = useState<ActiveCollabSession | null>(null);
  const [collabBusy, setCollabBusy] = useState<boolean>(false);
  const [collabHandoverBusy, setCollabHandoverBusy] = useState<boolean>(false);
  const [collabNotice, setCollabNotice] = useState<string | null>(null);
  const [taskFileNotice, setTaskFileNotice] = useState<string | null>(null);
  const [collabLinkCopied, setCollabLinkCopied] = useState<boolean>(false);
  const [collabSessionNoteDraft, setCollabSessionNoteDraft] = useState<string>("");
  const [collabPartnerLocations, setCollabPartnerLocations] = useState<
    Readonly<Record<string, CollabPresenceEvent>>
  >({});
  const [collabFollowState, setCollabFollowState] = useState<FollowState>({
    mode: "idle",
    targetUserId: null,
    returnLocation: null,
  });
  const collabFollowStateRef = useRef<FollowState>(collabFollowState);
  collabFollowStateRef.current = collabFollowState;
  const collabLocalLocationRef = useRef<CollabEditorLocation | null>(null);
  const collabProgrammaticJumpUntilRef = useRef<number>(0);
  const collabClientRef = useRef<CollabClient | null>(null);
  const collabClientModuleRef = useRef<typeof CollabClientModule | null>(null);
  const collabReceiverRef = useRef<CollabEditorReceiver | null>(null);
  const collabSessionRef = useRef<ActiveCollabSession | null>(null);
  collabSessionRef.current = collabSession;
  /** The last known position of everybody else, in whichever file. */
  const remotePresenceRef = useRef<Map<string, CollabPresenceEvent>>(new Map());
  const collabLifecycleGenRef = useRef<number>(0);
  const collabJoinRef = useRef<Promise<boolean> | null>(null);
  /** Joins if others are at work here. Resolves to `false` if this person works alone. */
  const joinRunningCollabRef = useRef<() => Promise<boolean>>(async () => false);
  /** Workspace in which the session was ended here on purpose, or could not be joined by itself. */
  const soloWorkspaceIdRef = useRef<string | null>(null);
  const missingFollowFileIdRef = useRef<string | null>(null);
  const autoJoinedCollabKeyRef = useRef<string | null>(null);
  const collabCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sourceRef = useRef<string>(source);
  sourceRef.current = source;
  const moduleKindRef = useRef<ModuleKind>(moduleKind);
  moduleKindRef.current = moduleKind;
  const activeFilePathRef = useRef<string>(activeFilePath);
  activeFilePathRef.current = activeFilePath;
  const guestJavaFilesRef = useRef<readonly JavaProjectFile[]>(guestJavaFiles);
  guestJavaFilesRef.current = guestJavaFiles;
  const guestPythonDataFilesRef = useRef<Readonly<Record<string, string>>>(guestPythonDataFiles);
  guestPythonDataFilesRef.current = guestPythonDataFiles;
  const lastPrincipalUserIdRef = useRef<string | null>(null);
  const workspaceFilesRef = useRef<readonly WorkspaceFile[]>(workspaceFiles);
  /** The only way to change the files: whoever reads the ref next already finds the change. */
  const changeWorkspaceFiles = useCallback(
    (change: (files: readonly WorkspaceFile[]) => readonly WorkspaceFile[]) => {
      workspaceFilesRef.current = change(workspaceFilesRef.current);
      setWorkspaceFiles(workspaceFilesRef.current);
    },
    [],
  );

  const editorApiRef = useRef<CodeEditorApi | null>(null);
  const saveEngineRef = useRef<SaveEngine | null>(null);
  const refreshTaskFilesRef = useRef<() => Promise<void>>(async () => {});
  const [hasForeignFocus, setHasForeignFocus] = useState(false);
  const [webActiveFilePath, setWebActiveFilePath] = useState<string>("index.html");
  const activeWorkspaceIdRef = useRef<string | null>(null);
  activeWorkspaceIdRef.current = activeWorkspace?.id ?? null;
  const activeFileIdRef = useRef<string | null>(null);
  activeFileIdRef.current = activeFile?.id ?? null;
  /** Opens a file. News about its text may arrive before the page is drawn again. */
  const showFile = useCallback((id: string | null, path: string, content: string) => {
    activeFileIdRef.current = id;
    activeFilePathRef.current = path;
    sourceRef.current = content;
    setActiveFileId(id);
    setActiveFilePath(path);
    setSource(content);
  }, []);
  const historyRequestSeqRef = useRef<number>(0);
  const workshopLoadSeqRef = useRef<number>(0);
  const routeRef = useRef<IdeRoute>(route);
  routeRef.current = route;
  const navSeqRef = useRef<number>(0);
  const appliedRouteKeyRef = useRef<string>(
    initialRoute.kind === "workshop"
      ? `workshop:${initialRoute.moduleKind}`
      : initialRoute.kind === "home"
        ? "home"
        : "",
  );
  const gradeRequestSeqRef = useRef<number>(0);
  const gradeInFlightRef = useRef<boolean>(false);
  const hydratedUserIdRef = useRef<string | null>(null);
  const prefsHydratedRef = useRef<boolean>(false);
  const prefsSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelPendingPrefsSave = useCallback(() => {
    if (prefsSaveTimerRef.current !== null) {
      clearTimeout(prefsSaveTimerRef.current);
      prefsSaveTimerRef.current = null;
    }
  }, []);

  const applyHydratedPreferences = useCallback(
    (prefs: UserUiPreferences | undefined) => {
      cancelPendingPrefsSave();
      prefsHydratedRef.current = true;
      if (prefs === undefined) {
        return;
      }
      if (prefs.theme !== undefined) {
        setTheme(prefs.theme);
      }
      if (prefs.profile !== undefined) {
        setProfile(prefs.profile);
      }
      if (prefs.editorFontSizePx !== undefined) {
        setEditorFontSizePx(clampEditorFontSizePx(prefs.editorFontSizePx));
      }
      if (prefs.editorWordWrap !== undefined) {
        setEditorWordWrap(prefs.editorWordWrap);
      }
      if (prefs.editorTabSize !== undefined) {
        setEditorTabSize(normalizeEditorTabSize(prefs.editorTabSize));
      }
    },
    [cancelPendingPrefsSave],
  );

  const resetUiPreferences = useCallback(() => {
    cancelPendingPrefsSave();
    hydratedUserIdRef.current = null;
    prefsHydratedRef.current = false;
    setTheme("light");
    setProfile("sek2");
    setEditorFontSizePx(DEFAULT_EDITOR_FONT_SIZE_PX);
    setEditorWordWrap(DEFAULT_EDITOR_WORD_WRAP);
    setEditorTabSize(DEFAULT_EDITOR_TAB_SIZE);
  }, [cancelPendingPrefsSave]);

  const resetGradeState = useCallback(() => {
    gradeRequestSeqRef.current += 1;
    gradeInFlightRef.current = false;
    setGradeBusy(false);
    setGradeOutcome(null);
    setGradePanelOpen(false);
    setGradeDetailsExpanded(true);
    setGradeSnapshotHash(null);
  }, []);

  const resetHistoryState = useCallback(() => {
    historyRequestSeqRef.current += 1;
    historyListAbortRef.current?.abort();
    historyListAbortRef.current = null;
    historyDetailAbortRef.current?.abort();
    historyDetailAbortRef.current = null;
    setHistoryModalOpen(false);
    setHistorySummaries([]);
    setHistoryListState("idle");
    setHistoryListError(null);
    setHistoryHasMore(false);
    setHistoryNextBeforeSeq(null);
    setHistoryLoadingMore(false);
    setHistoryCreatingSnapshot(false);
    setHistoryCreateError(null);
    setHistoryRestoring(false);
    setSnapshotStatus(null);
  }, []);

  const saveFreeDraft = useCallback(
    (
      kind: ModuleKind,
      nextSource: string,
      nextFiles: readonly JavaProjectFile[],
      nextActivePath: string,
      nextDataFiles?: Readonly<Record<string, string>>,
    ) => {
      const normalizedFiles: readonly JavaProjectFile[] =
        kind === "java"
          ? nextFiles.map((f) =>
              f.path === nextActivePath ? { ...f, content: nextSource } : f,
            )
          : [];
      const effectiveDataFiles =
        kind === "python" ? (nextDataFiles ?? guestPythonDataFilesRef.current) : undefined;
      const dirty = isFreeWorkshopDraftDirty(
        kind,
        nextSource,
        normalizedFiles,
        nextActivePath,
        effectiveDataFiles,
      );
      if (dirty) {
        freeDraftsRef.current.set(kind, {
          source: nextSource,
          files: normalizedFiles,
          activeFilePath: nextActivePath,
          dirty: true,
          ...(effectiveDataFiles !== undefined && Object.keys(effectiveDataFiles).length > 0
            ? { dataFiles: effectiveDataFiles }
            : {}),
        });
      } else {
        freeDraftsRef.current.delete(kind);
      }
      setFreeDraftRevision((rev) => rev + 1);
    },
    [],
  );

  const hasPendingFreeDraft = useCallback(
    () => [...freeDraftsRef.current.values()].some((draft) => draft.dirty),
    [],
  );
  const hasAnyPendingFreeDraft = useMemo(() => {
    void freeDraftRevision;
    return hasPendingFreeDraft();
  }, [freeDraftRevision, hasPendingFreeDraft]);

  const clearAllFreeDrafts = useCallback(() => {
    freeDraftsRef.current.clear();
    setGuestPythonDataFiles({});
    setFreeDraftRevision((rev) => rev + 1);
    setResetDraftConfirmOpen(false);
    setPendingParsonsHandoff(null);
    setParsonsReturnContext(null);
    setPendingBlocksPythonHandoff(null);
    setBlocksReturnContext(null);
  }, []);

  const authClient = useMemo(() => new AuthClient(), []);
  const reproService = useMemo(
    () => new ReproCaptureService({ authClient }),
    [authClient],
  );
  const nativeHost = useMemo(() => new NativeHostAdapter(), []);
  const viewport = useVisualViewport();

  // Not the whole principal: a new engine would not know the versions of the open files.
  const principalUserId = principal?.userId;
  const dirtyJournal = useMemo(() => {
    const idbFactory =
      !sharedDevice && typeof globalThis.indexedDB !== "undefined"
        ? (globalThis.indexedDB as unknown as IndexedDbFactoryLike)
        : null;
    return createDirtyJournal({
      sharedDevice,
      ...(principalUserId !== undefined ? { userId: principalUserId } : {}),
      idbFactory,
    });
  }, [principalUserId, sharedDevice]);

  const keepaliveScheduler = useMemo(
    () => new KeepaliveBudgetScheduler({ nativeAdapter: nativeHost }),
    [nativeHost],
  );

  const saveEngine = useMemo(
    () =>
      new SaveEngine({
        sharedDevice,
        authClient,
        dirtyJournal,
        keepaliveScheduler,
        onSaved: (evt) => {
          if (evt.workspaceId !== activeWorkspaceIdRef.current) {
            return;
          }
          setBeamerOptOut(evt.showcaseOptOut);
          setSaveState("saved");
          if (evt.collabActive) {
            void joinRunningCollabRef.current();
          }
        },
        onConflict: (evt) => {
          if (evt.workspaceId !== activeWorkspaceIdRef.current) {
            return;
          }
          setSaveState("conflict");
          // The session merges both texts, so nobody has to choose.
          void (evt.collabActive ? joinRunningCollabRef.current() : Promise.resolve(false)).then(
            (isJoined) => {
              if (!isJoined && evt.workspaceId === activeWorkspaceIdRef.current) {
                reportSaveConflict(evt);
              }
            },
          );
        },
        onExamLateSave: (evt) => {
          if (evt.workspaceId !== activeWorkspaceIdRef.current) {
            return;
          }
          setSaveState("exam_frozen");
        },
        onError: (evt) => {
          if (evt.workspaceId !== activeWorkspaceIdRef.current) {
            return;
          }
          setSaveState("error");
          if (evt.httpStatus === 403 || evt.httpStatus === 404) {
            // The teacher may have locked or removed this file in the meantime (#186).
            void refreshTaskFilesRef.current();
          }
        },
      }),
    [authClient, dirtyJournal, keepaliveScheduler, reportSaveConflict, sharedDevice],
  );
  saveEngineRef.current = saveEngine;

  // Sync in-RAM Bearer token to native iPadOS host for authorized background PUTs (#110).
  useEffect(() => nativeHost.bindAuthClient(authClient), [authClient, nativeHost]);

  // Bind SaveEngine to NativeHostAdapter, flush on background/pagehide, and reconcile on foreground (#110).
  useEffect(() => {
    const unbindNative = nativeHost.bindSaveEngine(saveEngine);

    const onPageHide = () => {
      void saveEngine.flushPagehide().catch(() => {});
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        void saveEngine.flushPagehide().catch(() => {});
        return;
      }
      if (document.visibilityState === "visible") {
        void (async () => {
          if (nativeHost.isAvailable()) {
            await nativeHost.flushPendingOfflineSaves().catch(() => null);
          }
          const wsId = activeWorkspaceIdRef.current;
          if (wsId !== null && saveEngine.hasRetryableDirtyChanges(wsId)) {
            await saveEngine.flushAll(wsId);
            if (activeWorkspaceIdRef.current !== wsId) {
              return;
            }
            setSaveState("saved");
          }
          await refreshTaskFilesRef.current();
        })();
      }
    };

    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      unbindNative();
      saveEngine.dispose();
    };
  }, [nativeHost, saveEngine]);

  const hostKind = nativeHost.isAvailable()
    ? "ipad-app"
    : window.parent !== window
      ? "lti-iframe"
      : "standalone";

  // An assignment in exam mode (#212) restricts the tools, but it is no exam session: nobody hands
  // it in, so it must stay possible to leave it.
  const isExamAttempt =
    activeWorkspace?.preset === "exam" && activeWorkspace.assignmentId === undefined;
  const hasActiveExamSession =
    activeWorkspace?.frozen === true ||
    isExamAttempt ||
    principal?.sessionScope.kind === "exam_only";
  /** Only for the person writing the exam and only until it is handed in, never for teachers. */
  const isNavigationLocked =
    principal?.sessionScope.kind === "exam_only" ||
    (isExamAttempt &&
      !activeWorkspace.frozen &&
      principal?.examLockAttemptId !== undefined);

  const config = useMemo(
    () =>
      resolveEffectiveUiConfig({
        profile,
        preset: hasActiveExamSession ? "exam" : (activeWorkspace?.preset ?? "practice"),
        sharedDevice,
        hostKind,
      }),
    [activeWorkspace?.preset, hasActiveExamSession, hostKind, profile, sharedDevice],
  );
  const isExamMode = config.examMode || hasActiveExamSession;
  const isPracticeHidden =
    isExamMode ||
    principal?.examLockAttemptId !== undefined ||
    (activeWorkspace !== null && workspaceHelp.helpDisabled === true);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  useEffect(() => {
    if (isExamMode) {
      setProjectSearchOpen(false);
      setResetDraftConfirmOpen(false);
      setPendingBlocksPythonHandoff(null);
    }
  }, [isExamMode]);

  useEffect(() => {
    if (isPracticeHidden) {
      setPracticeOpen(false);
      setPendingParsonsHandoff(null);
    }
  }, [isPracticeHidden]);

  // Execute deferred diagnostic jump after switching to another Java file (#115).
  useEffect(() => {
    const pending = pendingDiagnosticJumpRef.current;
    if (pending === null || pending.path !== activeFilePath) {
      pendingDiagnosticJumpRef.current = null;
      return;
    }
    // The editor shows the file only after its own effects.
    const rafId = requestAnimationFrame(() => {
      if (pendingDiagnosticJumpRef.current === pending) {
        pendingDiagnosticJumpRef.current = null;
        editorApiRef.current?.jumpToPosition(pending.line, pending.column, { focus: true });
      }
    });
    return () => {
      cancelAnimationFrame(rafId);
    };
  }, [activeFilePath]);

  // On a slow device that takes a while. Whoever types or clicks until then is not moved any more.
  useEffect(() => {
    const dropPendingJump = () => {
      pendingDiagnosticJumpRef.current = null;
    };
    const inputEvents = ["pointerdown", "keydown", "beforeinput"] as const;
    for (const type of inputEvents) {
      document.addEventListener(type, dropPendingJump, true);
    }
    return () => {
      for (const type of inputEvents) {
        document.removeEventListener(type, dropPendingJump, true);
      }
    };
  }, []);

  // Clear wipe handover notice once the user leaves the Startseite (#101).
  useEffect(() => {
    if (route.kind !== "home") {
      setWipeHandoverNotice(null);
    }
  }, [route.kind]);

  const resetMissingAssignment = useCallback(() => {
    setMissingAssignment(null);
    setRouteRetryTick(0);
    setRouteRetryPending(false);
  }, []);

  // Handle OIDC one-time handoff fragment (`#code=...`) if present, then scrub URL.
  useEffect(() => {
    const unsubscribe = authClient.onAuthChange((state) => {
      const nextUserId = state.principal?.userId ?? null;
      const prevUserId = lastPrincipalUserIdRef.current;
      // After a wipe, the one-time code of the previous person must not be tried again.
      setRetrySignIn(null);
      if (nextUserId !== null) {
        setWipeHandoverNotice(null);
      }
      if (prevUserId !== null && prevUserId !== nextUserId) {
        // What the previous account's link and course role revealed is not for the next one.
        resetMissingAssignment();
        launchSuggestionsRef.current = null;
        setUnusableLink(null);
        // Clear account-scoped course assignment caches synchronously on account switch so the
        // next account can never inherit cached assignments for the same `courseId`.
        assignmentsAbortRef.current?.abort();
        assignmentsReqSeqRef.current += 1;
        workspaceCourseAssignAbortRef.current?.abort();
        workspaceCourseAssignSeqRef.current += 1;
        setSelectedCourseId("");
        setAssignments([]);
        setWorkspaceCourseAssignments(null);
        // Account switch or logout: clear private free-workshop drafts (#96)
        // and reset the visible free editor state if currently on a free workshop route.
        clearAllFreeDrafts();
        resetHistoryState();
        setProjectSearchOpen(false);
        setPinnedTaskStepId(null);
        if (activeWorkspaceIdRef.current === null && routeRef.current.kind === "workshop") {
          const currentKind = moduleKindRef.current;
          const spec = getDefaultWorkshopSpec(currentKind);
          setActiveFilePath(spec.filePath);
          setSource(spec.source);
          setBeamerOptOut(false);
          if (currentKind === "java") {
            setGuestJavaFiles([{ id: 1, path: spec.filePath, content: spec.source }]);
          }
        }
      }
      lastPrincipalUserIdRef.current = nextUserId;

      setSharedDevice(state.sharedDevice);
      if (state.principal !== null) {
        setDevSharedDeviceChecked(state.sharedDevice);
      }
      setPrincipal(state.principal);
      setAuthPending(false);
      if (nextUserId !== null && nextUserId !== prevUserId) {
        // In the same render, or the start page with its call to sign in would show up once more.
        setRouteStatusNotice(null);
      }
      if (state.principal === null) {
        launchSuggestionsRef.current = null;
        setUnusableLink(null);
        assignmentsAbortRef.current?.abort();
        assignmentsReqSeqRef.current += 1;
        workspaceCourseAssignAbortRef.current?.abort();
        workspaceCourseAssignSeqRef.current += 1;
        setSelectedCourseId("");
        setAssignments([]);
        setWorkspaceCourseAssignments(null);
        activeWorkspaceIdRef.current = null;
        setActiveWorkspace(null);
        changeWorkspaceFiles(() => []);
        setActiveFileId(null);
        resetHistoryState();
        setProjectSearchOpen(false);
        setPinnedTaskStepId(null);
        clearAllFreeDrafts();
        resetGradeState();
        resetUiPreferences();
      }
    });

    const handoff = readAuthHandoff();
    if (handoff !== null) {
      const { params } = handoff;
      const { pathname, search } = handoff.target;
      // Only LTI launches carry the course; school logins and links use the same handoff.
      const launchState: LaunchHistoryState = {
        oideCodeLogin: true,
        ...(params.has("course") ? { oideLmsLaunch: true } : {}),
      };
      window.history.replaceState(launchState, "", `${pathname}${search}`);
      const nextRoute = parseIdeRoute(pathname, search);
      routeRef.current = nextRoute;
      setRoute(nextRoute);
      launchSuggestionsRef.current = {
        route: nextRoute,
        suggestions: parseAssignmentSuggestions(params),
      };
      setUnusableLink(parseUnusableLink(params));
      const redeemCode = () => {
        setAuthPending(true);
        void authClient
          .signIn(authClient.redeemOneTimeCode(handoff.code))
          .catch((error: unknown) => {
            if (isConnectionError(error)) {
              setRetrySignIn(() => redeemCode);
              return;
            }
            setRetrySignIn(null);
            // Without a valid code nothing vouches for the rest of the fragment.
            launchSuggestionsRef.current = null;
            setUnusableLink(null);
            setAuthError(
              `Einmal-Anmeldecode ungültig oder abgelaufen. ${
                cameFromLms()
                  ? "Öffne die Aufgabe bitte neu aus Moodle."
                  : "Bitte melde dich noch einmal an."
              }`,
            );
          })
          .finally(() => setAuthPending(false));
      };
      redeemCode();
      return unsubscribe;
    }

    const loginError = describeLoginError(window.location.hash);
    if (loginError !== null) {
      window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
    }
    if (wasSignedInByCode() || nativeHost.isAvailable()) {
      // The iPad app needs a token; a window it opened may have left a cookie.
      setAuthError(loginError);
      setAuthPending(false);
      return unsubscribe;
    }

    const findSession = () => {
      setAuthPending(true);
      void authClient
        .fetchMe()
        .then((me) => {
          setRetrySignIn(null);
          if (me === null) {
            setAuthError(loginError);
          } else if (!me.principal.sharedDevice) {
            hydratedUserIdRef.current = me.principal.userId;
            applyHydratedPreferences(me.preferences);
          }
        })
        .catch(() => {
          // The free workshops remain usable meanwhile.
          setAuthError(loginError);
          setRetrySignIn(() => findSession);
        })
        .finally(() => setAuthPending(false));
    };
    findSession();
    return unsubscribe;
  }, [
    applyHydratedPreferences,
    authClient,
    clearAllFreeDrafts,
    nativeHost,
    resetGradeState,
    resetMissingAssignment,
    resetUiPreferences,
  ]);

  useEffect(() => keepLinksSignedIn(authClient), [authClient]);

  const apiFetch = useCallback(
    (path: string, init: RequestInit = {}) => authClient.send(() => {
      const headers = authClient.buildAuthHeaders({
        includeCsrf: init.method !== undefined && init.method !== "GET",
        extra: {
          Accept: "application/json",
          ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
      });
      return fetch(path, { ...init, headers, credentials: authClient.getCredentialsMode() });
    }, principalUserId ?? null),
    [authClient, principalUserId],
  );

  // Latest auth/preference refs for explicit user-action debounced saves (0 effect-driven PATCHes).
  const prefsAuthRef = useRef({
    principal,
    sharedDevice,
    hasActiveExamSession,
  });
  prefsAuthRef.current = { principal, sharedDevice, hasActiveExamSession };

  const prefsValuesRef = useRef<Required<UserUiPreferences>>({
    theme,
    profile,
    editorFontSizePx,
    editorWordWrap,
    editorTabSize,
  });
  prefsValuesRef.current = {
    theme,
    profile,
    editorFontSizePx,
    editorWordWrap,
    editorTabSize,
  };

  // Clear any pending preference save timer on unmount.
  useEffect(() => {
    return () => {
      cancelPendingPrefsSave();
    };
  }, [cancelPendingPrefsSave]);

  const schedulePreferencesSave = useCallback(
    (override: Partial<UserUiPreferences>) => {
      cancelPendingPrefsSave();
      const auth = prefsAuthRef.current;
      if (
        auth.principal === null ||
        auth.sharedDevice ||
        auth.hasActiveExamSession ||
        !prefsHydratedRef.current
      ) {
        return;
      }
      const nextValues = {
        ...prefsValuesRef.current,
        ...override,
      };
      const payload: UserUiPreferences = {
        theme: nextValues.theme,
        profile: nextValues.profile,
        editorFontSizePx: clampEditorFontSizePx(nextValues.editorFontSizePx),
        editorWordWrap: nextValues.editorWordWrap,
        editorTabSize: nextValues.editorTabSize,
      };
      prefsSaveTimerRef.current = setTimeout(() => {
        prefsSaveTimerRef.current = null;
        const latestAuth = prefsAuthRef.current;
        if (
          latestAuth.principal === null ||
          latestAuth.sharedDevice ||
          latestAuth.hasActiveExamSession ||
          !prefsHydratedRef.current
        ) {
          return;
        }
        void apiFetch(`${OIDE_API_PREFIX}/auth/preferences`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        }).catch(() => {
          // Non-fatal: preferences stay active in RAM for the session.
        });
      }, 400);
    },
    [apiFetch, cancelPendingPrefsSave],
  );

  // Hydrate persisted preferences when a non-shared user signs in via exchange/dev-login.
  useEffect(() => {
    // Effects run a little later: for a guest, asking would sign in with the cookie.
    if (principal === null || sharedDevice || authClient.getPrincipal() === null) {
      return;
    }
    if (hydratedUserIdRef.current === principal.userId) {
      return;
    }
    hydratedUserIdRef.current = principal.userId;
    prefsHydratedRef.current = false;
    let cancelled = false;
    void authClient
      .fetchMe()
      .then((me) => {
        if (!cancelled && me !== null && !me.principal.sharedDevice) {
          applyHydratedPreferences(me.preferences);
        }
      })
      .catch(() => {
        // Non-fatal: keep RAM defaults.
      });
    return () => {
      cancelled = true;
    };
  }, [applyHydratedPreferences, authClient, principal, sharedDevice]);

  const loadCourses = useCallback(async () => {
    if (loggingOutRef.current) {
      return;
    }
    coursesAbortRef.current?.abort();
    const controller = new AbortController();
    coursesAbortRef.current = controller;
    const seq = ++coursesReqSeqRef.current;
    setCoursesLoading(true);
    setCoursesError(null);
    try {
      const res = await apiFetch(`${OIDE_API_PREFIX}/courses`, {
        signal: controller.signal,
      });
      if (seq !== coursesReqSeqRef.current || loggingOutRef.current) {
        return;
      }
      if (!res.ok) {
        setCoursesError(`HTTP ${res.status}`);
        return;
      }
      const list = (await res.json()) as CourseSummary[];
      if (seq !== coursesReqSeqRef.current || loggingOutRef.current) {
        return;
      }
      setCourses(list);
      setCoursesLoaded(true);
      setSelectedCourseId((prev) =>
        prev.length > 0 && list.some((c) => c.id === prev) ? prev : (list[0]?.id ?? ""),
      );
    } catch {
      if (seq === coursesReqSeqRef.current && !controller.signal.aborted && !loggingOutRef.current) {
        setCoursesError("Netzwerkfehler");
      }
    } finally {
      if (seq === coursesReqSeqRef.current && !loggingOutRef.current) {
        setCoursesLoading(false);
      }
    }
  }, [apiFetch]);

  const loadHomeSummary = useCallback(async () => {
    if (loggingOutRef.current) {
      return;
    }
    homeSummaryAbortRef.current?.abort();
    const controller = new AbortController();
    homeSummaryAbortRef.current = controller;
    const seq = ++homeSummaryReqSeqRef.current;
    setHomeSummaryLoading(true);
    setHomeSummaryError(null);
    try {
      const res = await apiFetch(`${OIDE_API_PREFIX}/courses/home-summary`, {
        signal: controller.signal,
      });
      if (seq !== homeSummaryReqSeqRef.current || loggingOutRef.current) {
        return;
      }
      if (!res.ok) {
        setHomeSummary(null);
        setHomeSummaryError(`HTTP ${res.status}`);
        return;
      }
      const data = (await res.json()) as HomeSummaryResponse;
      if (seq !== homeSummaryReqSeqRef.current || loggingOutRef.current) {
        return;
      }
      setHomeSummary(data);
    } catch {
      if (
        seq === homeSummaryReqSeqRef.current &&
        !controller.signal.aborted &&
        !loggingOutRef.current
      ) {
        setHomeSummary(null);
        setHomeSummaryError("Netzwerkfehler");
      }
    } finally {
      if (seq === homeSummaryReqSeqRef.current && !loggingOutRef.current) {
        setHomeSummaryLoading(false);
      }
    }
  }, [apiFetch]);

  const loadAssignmentsForCourse = useCallback(
    async (courseId: string) => {
      if (loggingOutRef.current) {
        return;
      }
      assignmentsAbortRef.current?.abort();
      const controller = new AbortController();
      assignmentsAbortRef.current = controller;
      const seq = ++assignmentsReqSeqRef.current;
      setAssignmentsLoading(true);
      setAssignmentsError(null);
      try {
        const res = await apiFetch(
          `${OIDE_API_PREFIX}/courses/${encodeURIComponent(courseId)}/assignments`,
          { signal: controller.signal },
        );
        if (seq !== assignmentsReqSeqRef.current || loggingOutRef.current) {
          return;
        }
        if (!res.ok) {
          setAssignments([]);
          setAssignmentsError(`HTTP ${res.status}`);
          return;
        }
        const list = (await res.json()) as AssignmentSummary[];
        if (seq !== assignmentsReqSeqRef.current || loggingOutRef.current) {
          return;
        }
        setAssignments(list);
      } catch {
        if (
          seq === assignmentsReqSeqRef.current &&
          !controller.signal.aborted &&
          !loggingOutRef.current
        ) {
          setAssignments([]);
          setAssignmentsError("Netzwerkfehler");
        }
      } finally {
        if (seq === assignmentsReqSeqRef.current && !loggingOutRef.current) {
          setAssignmentsLoading(false);
        }
      }
    },
    [apiFetch],
  );

  useEffect(() => {
    coursesAbortRef.current?.abort();
    assignmentsAbortRef.current?.abort();
    homeSummaryAbortRef.current?.abort();
    workspaceCourseAssignAbortRef.current?.abort();
    coursesReqSeqRef.current += 1;
    assignmentsReqSeqRef.current += 1;
    homeSummaryReqSeqRef.current += 1;
    workspaceCourseAssignSeqRef.current += 1;

    setCourses([]);
    setSelectedCourseId("");
    setAssignments([]);
    setWorkspaceCourseAssignments(null);
    setHomeSummary(null);
    setCoursesLoaded(false);
    setCoursesLoading(false);
    setCoursesError(null);
    setAssignmentsLoading(false);
    setAssignmentsError(null);
    setHomeSummaryLoading(false);
    setHomeSummaryError(null);

    if (principal === null) {
      loggingOutRef.current = false;
      return;
    }

    loggingOutRef.current = false;
    void loadCourses();
    void loadHomeSummary();
  }, [loadCourses, loadHomeSummary, principal?.userId]);

  useEffect(() => {
    if (principal === null || selectedCourseId.length === 0 || loggingOutRef.current) {
      assignmentsAbortRef.current?.abort();
      assignmentsReqSeqRef.current += 1;
      setAssignments([]);
      setAssignmentsLoading(false);
      setAssignmentsError(null);
      return;
    }
    void loadAssignmentsForCourse(selectedCourseId);
  }, [loadAssignmentsForCourse, principal, selectedCourseId]);

  // Refresh authorized server-side continue-work summary when returning to HomeStartView (#118).
  useEffect(() => {
    if (principal !== null && route.kind === "home" && !loggingOutRef.current) {
      void loadHomeSummary();
    }
  }, [loadHomeSummary, principal, route.kind]);

  // Reset ephemeral PRIMM prediction state whenever workshop, course workspace, or account changes (#117).
  useEffect(() => {
    setPrimmPhase("predict");
    setPrimmPrediction("");
    setPrimmSavedPrediction(null);
    setPrimmSelfCheckOpen(false);
  }, [activeWorkspace?.id, moduleKind, principal?.userId]);

  // Lazy-load workshop practice catalog on demand so ide.html stays strictly under its gzip budget.
  useEffect(() => {
    if (practiceCatalog !== null) {
      return;
    }
    if (route.kind === "home" && !practiceOpen) {
      return;
    }
    let cancelled = false;
    setPracticeCatalogError(null);
    void import("./practice-catalog.js")
      .then((mod) => {
        if (!cancelled) {
          setPracticeCatalog(mod);
          setPracticeCatalogError(null);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setPracticeCatalogError(
            err instanceof Error && err.message.trim().length > 0
              ? err.message
              : "Netzwerkfehler beim Laden des Übungskatalogs.",
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [practiceCatalog, practiceCatalogRetryTick, practiceOpen, route.kind]);

  /** Signing in again after the session has ended is for the same kind of device. */
  const isSharedLogin = principal !== null ? sharedDevice : devSharedDeviceChecked;
  const handleDevLogin = useCallback(
    async (role: SchoolRole) => {
      setAuthError(null);
      setAuthError(await devLogin(authClient, role, isSharedLogin));
    },
    [authClient, isSharedLogin],
  );

  /** Helpers who open a module without shared typing watch the learner's saved work. */
  const isWatching = activeWorkspace !== null && isWatchedWorkspace(route, activeWorkspace);
  const canBlocksHandoffToPython =
    !isExamMode && !isWatching && principal?.examLockAttemptId === undefined;
  useEffect(() => {
    if (!canBlocksHandoffToPython) {
      setPendingBlocksPythonHandoff(null);
    }
  }, [canBlocksHandoffToPython]);

  // Whoever has left a pair session works alone until the end of the visit.
  useEffect(() => {
    soloWorkspaceIdRef.current = null;
  }, [principal?.userId, route]);

  const applyLoadedWorkspace = useCallback(
    (
      loaded: WorkspaceDetail,
      statusMessage?: string,
      preferredPath?: string,
      unsaved: readonly UnsavedText[] = [],
    ) => {
      const ws = withUnsavedText(loaded, unsaved);
      startSaveConflicts(loaded, unsaved);
      activeWorkspaceIdRef.current = ws.id;
      resetHistoryState();
      setProjectSearchOpen(false);
      setParsonsReturnContext(null);
      setBlocksReturnContext(null);
      setPinnedTaskStepId(null);
      setTaskFileNotice(describeUnsavedText(unsaved, ws.frozen));
      setActiveWorkspace(ws);
      setWorkspaceHelp(pickWorkspaceHelp(ws));
      changeWorkspaceFiles(() => ws.files);
      setModuleKind(ws.moduleKind);
      setBeamerOptOut(ws.showcaseOptOut);
      setSaveState(ws.frozen ? "exam_frozen" : "saved");

      saveEngine.resetFiles();
      const unsavedById = new Map(unsaved.map((item) => [item.fileId, item]));
      for (const f of ws.files) {
        const item = unsavedById.get(f.id);
        saveEngine.registerFile({
          workspaceId: ws.id,
          fileId: f.id,
          content: item?.savedContent ?? f.content,
          version: f.version,
          priority: ws.frozen ? "exam_code" : "practice_code",
          ...(item !== undefined ? { formerOrigins: item.formerOrigins } : {}),
        });
      }
      if (unsaved.length > 0) {
        setSaveState("saving");
        for (const item of unsaved) {
          saveEngine.markDirty(ws.id, item.fileId, item.content, item.typedAt);
        }
        void saveEngine.flushAll(ws.id);
      }

      const selectedFile =
        (preferredPath !== undefined
          ? ws.files.find((f) => f.path === preferredPath)
          : undefined) ?? pickInitialFile(ws.files, ws.moduleKind);
      showFile(
        selectedFile?.id ?? null,
        selectedFile?.path ?? getDefaultWorkshopSpec(ws.moduleKind).filePath,
        selectedFile?.content ?? "",
      );
      if (statusMessage !== undefined) {
        setConsoleOutput(statusMessage);
      }
    },
    [changeWorkspaceFiles, resetHistoryState, saveEngine, showFile, startSaveConflicts],
  );

  /** Shows new versions of the open files; `adopted` are those whose text now comes from the server. */
  const showWorkspaceFiles = useCallback(
    (files: readonly WorkspaceFile[], adopted: readonly WorkspaceFile[]) => {
      const activeId = activeFileIdRef.current;
      const active =
        files.find((f) => f.id === activeId) ?? pickInitialFile(files, moduleKindRef.current);
      const isAdopted = adopted.some((f) => f.id === active?.id);
      const gone = workspaceFilesRef.current.find((f) => f.id === activeId);
      if (gone !== undefined && active !== null && active.id !== activeId) {
        // Whoever is typing must not go on in the other file without noticing.
        const editor = document.activeElement?.closest<HTMLElement>(".cm-content");
        if (editor) {
          editor.blur();
          // Safari goes on typing where the selection is, even without the focus.
          document.getSelection()?.removeAllRanges();
        }
        setTaskFileNotice(`„${gone.path}“ wurde gelöscht. Jetzt ist „${active.path}“ geöffnet.`);
      }
      changeWorkspaceFiles(() => files);
      if (active !== null && (active.id !== activeId || isAdopted)) {
        showFile(active.id, active.path, active.content);
      } else if (active !== null) {
        setActiveFileId(active.id);
        setActiveFilePath(active.path);
      }
    },
    [changeWorkspaceFiles, showFile],
  );

  const showServerText = useCallback(
    (conflict: SaveConflict, copy: WorkspaceFile | null) => {
      const adopted: WorkspaceFile[] = copy === null ? [] : [copy];
      const files = workspaceFilesRef.current.map((file) => {
        if (file.id !== conflict.fileId) {
          return file;
        }
        const next = {
          ...file,
          content: conflict.serverContent,
          version: conflict.serverVersion,
        };
        adopted.push(next);
        return next;
      });
      showWorkspaceFiles(copy === null ? files : [...files, copy], adopted);
      if (copy !== null) {
        setTaskFileNotice(`Deine Fassung liegt jetzt in der neuen Datei „${copy.path}“.`);
      }
    },
    [showWorkspaceFiles],
  );

  /** Brings files that are new, or were changed by others, into the running pair session. */
  const shareFiles = useCallback(
    (files: readonly WorkspaceFile[]): void => {
      const client = collabClientRef.current;
      if (client === null) {
        return;
      }
      client.files.share(files, (fileId) => saveEngine.getFileState(client.workspaceId, fileId));
      saveEngine.setSharedFiles(client.files);
      // The open file may only now have a shared document.
      setCollabSession((prev) => (prev === null ? prev : { ...prev }));
    },
    [saveEngine],
  );

  // Fetches files the teacher or a partner changed while this workspace was open (#186).
  const refreshTaskFiles = useCallback(async (): Promise<void> => {
    const wsId = activeWorkspaceIdRef.current;
    const canChange =
      activeWorkspace?.assignmentId !== undefined || collabClientRef.current !== null;
    if (wsId === null || (!isWatching && (!canChange || hasActiveExamSession))) {
      return;
    }
    const filesUrl = `${OIDE_API_PREFIX}/workspaces/${encodeURIComponent(wsId)}`;
    const requestedIds = new Set(workspaceFilesRef.current.map((f) => f.id));
    const res = await apiFetch(filesUrl, { signal: AbortSignal.timeout(POLL_REQUEST_TIMEOUT_MS) });
    if (!res.ok) {
      return;
    }
    const detail = lockIfWatched(routeRef.current, (await res.json()) as WorkspaceDetail);
    if (activeWorkspaceIdRef.current !== wsId) {
      return;
    }
    setWorkspaceHelp(pickWorkspaceHelp(detail));
    if (detail.frozen) {
      return;
    }
    const notice = await carryOutTaskFileRefresh({
      workspaceId: wsId,
      server: detail.files,
      requestedIds,
      saveEngine,
      readFiles: () => workspaceFilesRef.current,
      show: showWorkspaceFiles,
      storeCopy: createCopyStore(apiFetch, wsId),
      isStillOpen: () => activeWorkspaceIdRef.current === wsId,
    });
    if (activeWorkspaceIdRef.current !== wsId) {
      return;
    }
    if (notice !== null && !isWatching) {
      setTaskFileNotice(notice);
    }
    shareFiles(detail.files);
  }, [
    activeWorkspace?.assignmentId,
    apiFetch,
    hasActiveExamSession,
    isWatching,
    saveEngine,
    shareFiles,
    showWorkspaceFiles,
  ]);
  const refreshTaskFilesLatestRef = useRef(refreshTaskFiles);
  refreshTaskFilesLatestRef.current = refreshTaskFiles;
  const refreshTaskFilesQueueRef = useRef<Promise<void>>(Promise.resolve());
  refreshTaskFilesRef.current = () => {
    // One at a time; offline is fine, the next occasion tries again.
    refreshTaskFilesQueueRef.current = refreshTaskFilesQueueRef.current
      .then(() => refreshTaskFilesLatestRef.current())
      .catch(() => {});
    return refreshTaskFilesQueueRef.current;
  };
  usePolling(useCallback(() => refreshTaskFilesRef.current(), []), isWatching);

  const applyFreeWorkshop = useCallback(
    (kind: ModuleKind) => {
      activeWorkspaceIdRef.current = null;
      resetHistoryState();
      setProjectSearchOpen(false);
      saveEngine.resetFiles();
      resetGradeState();
      setPinnedTaskStepId(null);
      setBlocksReturnContext(null);
      setActiveWorkspace(null);
      changeWorkspaceFiles(() => []);
      setActiveFileId(null);
      setSaveState("idle");

      const savedDraft = freeDraftsRef.current.get(kind);
      if (savedDraft !== undefined) {
        setModuleKind(kind);
        setActiveFilePath(savedDraft.activeFilePath);
        setSource(savedDraft.source);
        setBeamerOptOut(hasModuleOptOut(kind, savedDraft.source));
        if (kind === "java") {
          const filesToRestore =
            savedDraft.files.length > 0
              ? savedDraft.files
              : [{ id: 1, path: savedDraft.activeFilePath, content: savedDraft.source }];
          setGuestJavaFiles(filesToRestore);
        } else if (kind === "python") {
          setGuestPythonDataFiles(savedDraft.dataFiles ?? {});
        }
        return;
      }

      const spec = getDefaultWorkshopSpec(kind);
      setBeamerOptOut(false);
      setModuleKind(kind);
      setActiveFilePath(spec.filePath);
      setSource(spec.source);
      if (kind === "java") {
        setGuestJavaFiles([{ id: 1, path: spec.filePath, content: spec.source }]);
      } else if (kind === "python") {
        setGuestPythonDataFiles({});
      }
    },
    [resetGradeState, resetHistoryState, saveEngine],
  );

  const handleResetFreeWorkshopDraft = useCallback(
    (force = false) => {
      if (activeWorkspace !== null) {
        return;
      }
      const existing = freeDraftsRef.current.get(moduleKind);
      if (!force && existing?.dirty === true) {
        setResetDraftConfirmOpen(true);
        return;
      }
      freeDraftsRef.current.delete(moduleKind);
      setFreeDraftRevision((rev) => rev + 1);
      setProjectReplacements((count) => count + 1);
      setResetDraftConfirmOpen(false);
      const spec = getDefaultWorkshopSpec(moduleKind);
      setActiveFilePath(spec.filePath);
      setSource(spec.source);
      setBeamerOptOut(false);
      if (moduleKind === "java") {
        setGuestJavaFiles([{ id: 1, path: spec.filePath, content: spec.source }]);
      } else if (moduleKind === "python") {
        setGuestPythonDataFiles({});
        setBlocksReturnContext(null);
      }
      setConsoleOutput(
        `Freie Werkstatt „${WORKSHOP_TITLES_DE[moduleKind]}“ auf Vorlage zurückgesetzt.`,
      );
    },
    [activeWorkspace, moduleKind],
  );

  /** Switches to the route without looking at unsaved changes; see `navigateToRoute`. */
  const showRoute = useCallback(
    (nextRoute: IdeRoute, mode: "push" | "replace") => {
      const targetPath = formatIdeRoute(nextRoute);
      const nextUrl = hasAuthHandoffQuery(window.location.search)
        ? preserveAuthHandoffQuery(targetPath, window.location.search)
        : targetPath;
      if (mode === "push") {
        // After Back and Forward the address is already the new one.
        if (!ideRoutesEqual(readLocationRoute(), nextRoute)) {
          window.history.pushState({ ...window.history.state, oideRoute: nextRoute }, "", nextUrl);
        }
      } else if (
        window.location.pathname !== targetPath ||
        window.location.search !== ""
      ) {
        window.history.replaceState({ ...window.history.state, oideRoute: nextRoute }, "", nextUrl);
      }
      routeRef.current = nextRoute;
      setRoute(nextRoute);
    },
    [],
  );

  /** The browser's own buttons change the address before anyone can object. */
  const restoreAddress = useCallback(() => {
    if (!ideRoutesEqual(readLocationRoute(), routeRef.current)) {
      window.history.pushState(
        { ...window.history.state, oideRoute: routeRef.current },
        "",
        formatIdeRoute(routeRef.current),
      );
    }
  }, []);

  /** Text after the end of an exam needs no decision, the server keeps it as handed in late. */
  const hasTextToDecide = useCallback(
    (workspaceId: string) =>
      saveEngine.hasRetryableDirtyChanges(workspaceId) ||
      saveEngine.getFailureKind(workspaceId) === "conflict",
    [saveEngine],
  );

  /**
   * Runs `proceed`, which leaves the open workspace, once everything typed there has reached the
   * server. If that fails or takes too long, a banner asks what to do.
   */
  const leaveWorkspace = useCallback(
    (proceed: () => void) => {
      const seq = ++leaveSeqRef.current;
      setBlockedLeave(null);
      const workspaceId = activeWorkspaceIdRef.current;
      if (workspaceId === null || !saveEngine.hasPendingOrFailedChanges(workspaceId)) {
        proceed();
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, LEAVE_SAVE_TIMEOUT_MS);
      });
      const saved = lookForOwnLogin(authClient)
        .then(() => saveEngine.flushAll(workspaceId))
        .catch(() => {});
      void Promise.race([saved, timeout]).then(() => {
        clearTimeout(timer);
        if (leaveSeqRef.current !== seq || activeWorkspaceIdRef.current !== workspaceId) {
          return;
        }
        if (!hasTextToDecide(workspaceId)) {
          proceed();
          return;
        }
        restoreAddress();
        setBlockedLeave({ workspaceId, proceed });
      });
    },
    [authClient, hasTextToDecide, restoreAddress, saveEngine],
  );

  /** The browser can only ask before it leaves the page; it does not wait for a save. */
  const handleCockpitClick = (event: MouseEvent): void => {
    const opensElsewhere =
      event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || window.self !== window.top;
    const workspaceId = activeWorkspaceIdRef.current;
    if (!opensElsewhere && workspaceId !== null && hasTextToDecide(workspaceId)) {
      event.preventDefault();
      leaveWorkspace(() => followLink("/cockpit"));
    }
  };

  /** Decides for every change of route, also by the browser's buttons, whether the task is left. */
  const navigateToRoute = useCallback(
    (nextRoute: IdeRoute, mode: "push" | "replace" = "push") => {
      if (ideRoutesEqual(routeRef.current, nextRoute)) {
        // Staying also calls off a leave that is still waiting for its save.
        leaveSeqRef.current += 1;
        setBlockedLeave(null);
        showRoute(nextRoute, mode);
      } else if (isNavigationLocked) {
        restoreAddress();
      } else {
        leaveWorkspace(() => showRoute(nextRoute, mode));
      }
    },
    [isNavigationLocked, leaveWorkspace, restoreAddress, showRoute],
  );

  // Sync browser Back/Forward navigation cleanly via popstate. Before the browser paints: whoever
  // sees the exam can no longer leave it, and no step back gets lost while the page starts.
  useLayoutEffect(() => {
    const handlePopState = () => navigateToRoute(readLocationRoute());
    window.addEventListener("popstate", handlePopState);
    return () => {
      window.removeEventListener("popstate", handlePopState);
    };
  }, [navigateToRoute]);

  // Saving, restoring, deleting or refetching files can settle what the question was about. No
  // dependencies: the engine is no state, but each of these changes renders again.
  useEffect(() => {
    if (blockedLeave !== null && !hasTextToDecide(blockedLeave.workspaceId)) {
      setBlockedLeave(null);
    }
  });

  const closeActiveWorkspace = useCallback(() => {
    const workspaceId = activeWorkspaceIdRef.current;
    if (workspaceId === null) {
      return;
    }
    // `leaveWorkspace` has saved everything; this is only for a key pressed since then.
    void saveEngine
      .flushAll(workspaceId)
      .catch(() => {})
      .finally(() => {
        if (activeWorkspaceIdRef.current !== workspaceId) {
          saveEngine.resetFiles(workspaceId);
        }
      });
    activeWorkspaceIdRef.current = null;
    setActiveWorkspace(null);
    changeWorkspaceFiles(() => []);
    setActiveFileId(null);
    resetGradeState();
    resetHistoryState();
    setProjectSearchOpen(false);
    setPinnedTaskStepId(null);
    setBlocksReturnContext((prev) => (prev?.targetWorkspaceId !== null ? null : prev));
  }, [resetGradeState, resetHistoryState, saveEngine]);

  // Every address starts with a first look of its own. Must run before the effect below.
  useEffect(() => {
    resetMissingAssignment();
    setRouteStatusNotice(null);
  }, [resetMissingAssignment, route]);

  // Reconcile active workshop / workspace / assignment whenever route or auth changes.
  useEffect(() => {
    const seq = ++navSeqRef.current;

    if (route.kind === "home") {
      setRouteStatusNotice(null);
      if (appliedRouteKeyRef.current !== "home") {
        appliedRouteKeyRef.current = "home";
        resetHistoryState();
        setProjectSearchOpen(false);
        setPinnedTaskStepId(null);
        closeActiveWorkspace();
      }
      return;
    }

    if (route.kind === "workshop") {
      setRouteStatusNotice(null);
      const key = `workshop:${route.moduleKind}`;
      if (appliedRouteKeyRef.current !== key) {
        appliedRouteKeyRef.current = key;
        applyFreeWorkshop(route.moduleKind);
      }
      return;
    }

    if (principal === null) {
      if (authPending) {
        return;
      }
      setRouteStatusNotice(
        retrySignIn !== null
          ? CONNECTION_LOST_DE
          : cameFromLms()
            ? "Du bist hier nicht mehr angemeldet. Öffne die Aufgabe bitte neu aus Moodle."
            : route.kind === "workspace"
              ? "Bitte melde dich an, um den gewählten Arbeitsbereich zu öffnen."
              : "Bitte melde dich an, um die gewählte Aufgabe zu öffnen.",
      );
      return;
    }

    if (route.kind === "workspace") {
      const key = `workspace:${route.workspaceId}`;
      if (
        appliedRouteKeyRef.current === key &&
        activeWorkspaceIdRef.current === route.workspaceId
      ) {
        setRouteStatusNotice(null);
        return;
      }
      // Nobody goes on typing into the previous task while the next one is loading.
      closeActiveWorkspace();
      void (async () => {
        try {
          const res = await apiFetch(
            `${OIDE_API_PREFIX}/workspaces/${encodeURIComponent(route.workspaceId)}`,
          );
          if (navSeqRef.current !== seq) {
            return;
          }
          if (!res.ok) {
            setRouteStatusNotice(
              `Arbeitsbereich konnte nicht geladen werden (HTTP ${res.status}).`,
            );
            return;
          }
          const ws = (await res.json()) as WorkspaceDetail;
          const unsaved = isWatchedWorkspace(route, ws)
            ? []
            : await readUnsavedText(dirtyJournal, ws);
          if (navSeqRef.current !== seq) {
            return;
          }
          appliedRouteKeyRef.current = key;
          setRouteStatusNotice(null);
          resetGradeState();
          applyLoadedWorkspace(
            lockIfWatched(route, ws),
            `Arbeitsbereich „${ws.title}“ geladen.`,
            pickInitialFile(ws.files, ws.moduleKind)?.path,
            unsaved,
          );
        } catch {
          if (navSeqRef.current === seq) {
            setRouteStatusNotice("Arbeitsbereich konnte nicht geladen werden.");
          }
        }
      })();
      return;
    }

    // route.kind === "assignment" (canonical courseSlug + assignmentSlug)
    const key = `assignment:${route.courseSlug}:${route.assignmentSlug}`;
    if (appliedRouteKeyRef.current === key && activeWorkspaceIdRef.current !== null) {
      setRouteStatusNotice(null);
      return;
    }
    closeActiveWorkspace();
    if (coursesError !== null) {
      setRouteStatusNotice(
        "Die Aufgabe konnte nicht geladen werden, weil deine Kurse fehlen. Prüfe die Verbindung und tippe bei den Kursen auf „Erneut versuchen“.",
      );
      return;
    }
    if (!coursesLoaded || coursesLoading) {
      return;
    }
    const matchedCourse = courses.find(
      (course) => course.slug === route.courseSlug,
    );
    if (matchedCourse === undefined) {
      resetMissingAssignment();
      setRouteStatusNotice(
        `Kurs „${route.courseSlug}“ wurde nicht gefunden oder du bist nicht eingeschrieben.`,
      );
      return;
    }
    void (async () => {
      try {
        setSelectedCourseId(matchedCourse.id);
        const assignRes = await apiFetch(
          `${OIDE_API_PREFIX}/courses/${encodeURIComponent(matchedCourse.id)}/assignments`,
        );
        if (navSeqRef.current !== seq) {
          return;
        }
        if (!assignRes.ok) {
          setRouteStatusNotice(
            `Aufgaben des Kurses konnten nicht geladen werden (HTTP ${assignRes.status}).`,
          );
          return;
        }
        const courseAssignments = (await assignRes.json()) as AssignmentSummary[];
        if (navSeqRef.current !== seq) {
          return;
        }
        setAssignments(courseAssignments);
        const matchedAssignment = courseAssignments.find(
          (item) => item.slug === route.assignmentSlug,
        );
        if (matchedAssignment === undefined) {
          setMissingAssignment({
            course: matchedCourse,
            assignmentSlug: route.assignmentSlug,
            recheckedAt: routeRetryTick > 0 ? new Date() : null,
          });
          setRouteStatusNotice(MISSING_ASSIGNMENT_NOTICE_DE);
          return;
        }
        const openRes = await apiFetch(
          `${OIDE_API_PREFIX}/assignments/${encodeURIComponent(matchedAssignment.id)}/open`,
          { method: "POST" },
        );
        if (navSeqRef.current !== seq) {
          return;
        }
        if (!openRes.ok) {
          setMissingAssignment(null);
          const message = await describeOpenFailure(openRes);
          if (navSeqRef.current === seq) {
            setRouteStatusNotice(message);
          }
          return;
        }
        const ws = (await openRes.json()) as WorkspaceDetail;
        const unsaved = await readUnsavedText(dirtyJournal, ws);
        if (navSeqRef.current !== seq) {
          return;
        }
        appliedRouteKeyRef.current = key;
        setMissingAssignment(null);
        setRouteStatusNotice(null);
        resetGradeState();
        applyLoadedWorkspace(
          ws,
          `Aufgabe „${matchedAssignment.title}“ geladen (${ws.moduleKind}).`,
          undefined,
          unsaved,
        );
      } catch {
        if (navSeqRef.current === seq) {
          setRouteStatusNotice("Aufgabe konnte nicht geladen werden.");
        }
      } finally {
        if (navSeqRef.current === seq) {
          setRouteRetryPending(false);
        }
      }
    })();
  }, [
    apiFetch,
    applyFreeWorkshop,
    applyLoadedWorkspace,
    authPending,
    closeActiveWorkspace,
    courses,
    coursesError,
    coursesLoaded,
    coursesLoading,
    dirtyJournal,
    principal,
    resetGradeState,
    resetHistoryState,
    resetMissingAssignment,
    retrySignIn,
    route,
    routeRetryTick,
    saveEngine,
  ]);

  // The explanation of an unusable link belongs to the start page it was opened on.
  const unusableLinkCourse =
    principal !== null && route.kind === "home" && unusableLink !== null
      ? courses.find((course) => course.id === unusableLink.courseId)
      : undefined;
  const unusableLinkCourseId = unusableLinkCourse?.id;
  useEffect(() => {
    if (unusableLinkCourseId !== undefined) {
      setSelectedCourseId(unusableLinkCourseId);
    }
  }, [unusableLinkCourseId]);
  useEffect(() => {
    if (route.kind !== "home") {
      setUnusableLink(null);
    }
  }, [route.kind]);

  // Any navigation or workspace switch invalidates a pending Blocks-to-Python conflict modal.
  useEffect(() => {
    setPendingBlocksPythonHandoff(null);
  }, [activeWorkspace?.id, route]);

  const handleRetryAssignmentRoute = useCallback(() => {
    setRouteRetryPending(true);
    setRouteRetryTick((tick) => tick + 1);
  }, []);

  const handleCreateMissingAssignment = async (
    input: NewAssignmentInput,
  ): Promise<string | null> => {
    if (missingAssignment === null) {
      return null;
    }
    const { course, assignmentSlug } = missingAssignment;
    const { templateSlug, continueFromSlug } = missingAssignmentSuggestions;
    try {
      const res = await apiFetch(
        `${OIDE_API_PREFIX}/courses/${encodeURIComponent(course.id)}/assignments`,
        {
          method: "POST",
          body: JSON.stringify({
            slug: assignmentSlug,
            title: input.title,
            moduleKind: input.moduleKind,
            ...(input.instructionsMarkdown.length > 0
              ? { instructionsMarkdown: input.instructionsMarkdown }
              : {}),
            ...(templateSlug !== null ? { templateSlug } : {}),
            ...(continueFromSlug !== null ? { continueFromSlug } : {}),
          }),
        },
      );
      // 409: someone else was faster; the assignment exists, so opening it is right as well.
      if (res.ok || res.status === 409) {
        // Someone who moved on meanwhile stays where they are.
        if (routeRef.current === route) {
          handleRetryAssignmentRoute();
        }
        return null;
      }
      return res.status === 403
        ? "Du darfst in diesem Kurs keine Aufgaben anlegen."
        : `Die Aufgabe konnte nicht angelegt werden (HTTP ${res.status}).`;
    } catch {
      return "Die Aufgabe konnte nicht angelegt werden. Bitte prüfe die Verbindung.";
    }
  };

  const handleOpenAssignment = useCallback(
    (assignment: AssignmentSummary, courseOverride?: CourseSummary) => {
      const course = courseOverride ?? courses.find((c) => c.id === assignment.courseId);
      if (course !== undefined) {
        navigateToRoute({
          kind: "assignment",
          courseSlug: course.slug,
          assignmentSlug: assignment.slug,
        });
      }
    },
    [courses, navigateToRoute],
  );

  /** The server refuses text of somebody with the role „Schaut zu“. */
  const isWatchingPartner = collabSession?.role === "navigator";
  const canChangeFiles = !isWatching && !isWatchingPartner;
  const handleContentChange = useCallback(
    (nextValue: string) => {
      if (activeWorkspace !== null && activeFile?.readOnly === true) {
        return;
      }
      if (
        isWatchingPartner &&
        nextValue !== collabClientRef.current?.files.getDocument(activeFile?.id ?? "")?.text
      ) {
        return; // Not the text of the others, but an example or a quick fix.
      }
      // Until the page is drawn again, this is still about the file that was open before.
      if ((activeFile?.id ?? null) === activeFileIdRef.current) {
        setSource(nextValue);
        setBeamerOptOut((on) => beamerOptOutAfterEdit(moduleKind, nextValue, on));
      }

      if (activeWorkspace !== null && activeFile !== null) {
        changeWorkspaceFiles((files) =>
          files.map((f) => (f.id === activeFile.id ? { ...f, content: nextValue } : f)),
        );
        setSaveState("saving");
        saveEngine.markDirty(activeWorkspace.id, activeFile.id, nextValue);
      } else if (moduleKind === "java") {
        const nextFiles = guestJavaFilesRef.current.map((f) =>
          f.path === activeFilePath ? { ...f, content: nextValue } : f,
        );
        setGuestJavaFiles(nextFiles);
        saveFreeDraft("java", nextValue, nextFiles, activeFilePath);
      } else {
        saveFreeDraft(moduleKind, nextValue, [], activeFilePath);
      }
    },
    [activeFile, activeFilePath, activeWorkspace, changeWorkspaceFiles, isWatchingPartner, moduleKind, saveEngine, saveFreeDraft],
  );

  const handleToggleBeamerOptOut = useCallback(() => {
    const next = !beamerOptOut;
    // A text we may not change stays as it is; the setting below covers the whole workspace.
    const updated =
      activeWorkspace !== null && (activeFile?.readOnly === true || isWatchingPartner)
        ? source
        : setModuleOptOut(moduleKind, source, next);

    setBeamerOptOut(next);
    setSource(updated);

    if (activeWorkspace !== null && activeFile !== null) {
      changeWorkspaceFiles((files) =>
        files.map((f) => (f.id === activeFile.id ? { ...f, content: updated } : f)),
      );
      if (updated !== source) {
        setSaveState("saving");
        saveEngine.markDirty(activeWorkspace.id, activeFile.id, updated);
      }
    } else if (moduleKind === "java") {
      const nextFiles = guestJavaFilesRef.current.map((f) =>
        f.path === activeFilePath ? { ...f, content: updated } : f,
      );
      setGuestJavaFiles(nextFiles);
      saveFreeDraft("java", updated, nextFiles, activeFilePath);
    } else {
      saveFreeDraft(moduleKind, updated, [], activeFilePath);
    }

    if (activeWorkspace !== null) {
      void apiFetch(
        `${OIDE_API_PREFIX}/workspaces/${encodeURIComponent(activeWorkspace.id)}/showcase-opt-out`,
        {
          method: "PATCH",
          body: JSON.stringify({ showcaseOptOut: next }),
        },
      ).catch(() => {});
    }
  }, [activeFile, activeFilePath, activeWorkspace, apiFetch, beamerOptOut, changeWorkspaceFiles, isWatchingPartner, moduleKind, saveEngine, saveFreeDraft, source]);

  // Realtime Pair Programming eligibility & lifecycle (#75)
  const isCollabAllowed =
    principal !== null &&
    activeWorkspace !== null &&
    activeFile !== null &&
    !hasActiveExamSession &&
    !isExamMode &&
    !activeWorkspace.frozen;
  const hasShareableFiles = canShareFiles(moduleKind, workspaceFiles);
  const canUseCollab = isCollabAllowed && hasShareableFiles;

  const teardownCollabSession = useCallback(
    async (notice: string | null = null): Promise<void> => {
      collabLifecycleGenRef.current += 1;
      if (collabCopyTimerRef.current !== null) {
        clearTimeout(collabCopyTimerRef.current);
        collabCopyTimerRef.current = null;
      }
      const client = collabClientRef.current;
      collabClientRef.current = null;
      collabSessionRef.current = null;
      collabLocalLocationRef.current = null;
      remotePresenceRef.current.clear();
      collabReceiverRef.current?.setRemoteCursors([]);

      if (client !== null) {
        if (activeWorkspaceIdRef.current === client.workspaceId) {
          saveEngine.takeBackSharedFiles();
        } else {
          saveEngine.setSharedFiles(null);
        }
      }

      setCollabSession(null);
      setCollabBusy(false);
      setCollabHandoverBusy(false);
      setCollabLinkCopied(false);
      setCollabSessionNoteDraft("");
      setCollabPartnerLocations({});
      setCollabFollowState({
        mode: "idle",
        targetUserId: null,
        returnLocation: null,
      });
      if (notice !== null) {
        setCollabNotice(notice);
      }

      if (client !== null) {
        await client.destroy().catch(() => {});
      }
    },
    [saveEngine],
  );

  /** Shows the cursors of those who are in the open file. */
  const showRemoteCursors = useCallback(() => {
    collabReceiverRef.current?.setRemoteCursors(
      [...remotePresenceRef.current.values()].filter(
        (presence) => presence.fileId === activeFileIdRef.current,
      ),
    );
  }, []);

  const navigateToCollabLocation = useCallback(
    (target: {
      readonly fileId: string;
      readonly line?: number;
      readonly column?: number;
    }) => {
      const targetFile = workspaceFilesRef.current.find((f) => f.id === target.fileId);
      if (targetFile === undefined) {
        // The partner has just created it, or it is not meant for this person: ask only once.
        if (missingFollowFileIdRef.current !== target.fileId) {
          missingFollowFileIdRef.current = target.fileId;
          void refreshTaskFilesRef.current().then(() => {
            if (workspaceFilesRef.current.some((f) => f.id === target.fileId)) {
              missingFollowFileIdRef.current = null;
              navigateToCollabLocation(target);
            }
          });
        }
        return;
      }
      collabProgrammaticJumpUntilRef.current = Date.now() + 300;
      const targetLine = target.line ?? 1;
      const targetCol = target.column ?? 1;
      if (targetFile.id !== activeFileIdRef.current) {
        pendingDiagnosticJumpRef.current = {
          path: targetFile.path,
          line: targetLine,
          column: targetCol,
        };
        showFile(targetFile.id, targetFile.path, targetFile.content);
        return;
      }
      editorApiRef.current?.jumpToPosition(targetLine, targetCol, { focus: false });
    },
    [showFile],
  );

  const startCollab = async (isAutomatic: boolean): Promise<boolean> => {
    if (
      !canUseCollab ||
      principal === null ||
      activeWorkspace === null ||
      collabClientRef.current !== null
    ) {
      return false;
    }

    const targetWsId = activeWorkspace.id;
    const gen = ++collabLifecycleGenRef.current;
    /** The session was ended, or another task was opened, since this attempt began. */
    const isOutdated = () =>
      collabLifecycleGenRef.current !== gen || activeWorkspaceIdRef.current !== targetWsId;
    const updateSession = (changes: Partial<ActiveCollabSession>) => {
      if (!isOutdated()) {
        setCollabSession((prev) => (prev !== null ? { ...prev, ...changes } : prev));
      }
    };
    setCollabBusy(true);
    setCollabNotice(null);

    const begin = async (): Promise<boolean> => {
      // Lazy-load CollabClient + FetchSSEClient only when collaboration is activated.
      const collabMod = await import("./collab-client.js");
      collabClientModuleRef.current = collabMod;
      if (isOutdated()) {
        return false;
      }

      const client = new collabMod.CollabClient({
        workspaceId: targetWsId,
        selfUserId: principal.userId,
        clientSessionId: saveEngine.clientSessionId,
        apiFetch,
        authClient,
        journal: dirtyJournal,
        onFileTextChange: (fileId, content) => {
          if (isOutdated()) {
            return;
          }
          changeWorkspaceFiles((files) =>
            files.map((f) => (f.id === fileId ? { ...f, content } : f)),
          );
          if (fileId === activeFileIdRef.current) {
            setSource(content);
          }
        },
        onParticipantsChange: (participants, hasTeacherGuest) => {
          if (isOutdated()) {
            return;
          }
          const participantIds = new Set(participants.map((p) => p.userId));
          for (const uid of Array.from(remotePresenceRef.current.keys())) {
            if (!participantIds.has(uid)) {
              remotePresenceRef.current.delete(uid);
            }
          }
          showRemoteCursors();
          setCollabPartnerLocations(Object.fromEntries(remotePresenceRef.current));
          setCollabFollowState((prev) => {
            if (prev.targetUserId !== null && !participantIds.has(prev.targetUserId)) {
              return collabMod.stopFollowing(prev);
            }
            return prev;
          });
          const selfEntry = participants.find(
            (p) => p.userId === principal.userId,
          );
          updateSession({
            ...(selfEntry !== undefined ? { role: selfEntry.role } : {}),
            participants,
            hasTeacherGuest,
          });
        },
        onPresence: (evt) => {
          if (isOutdated() || evt.userId === principal.userId) {
            return;
          }
          remotePresenceRef.current.set(evt.userId, evt);
          showRemoteCursors();
          setCollabPartnerLocations(Object.fromEntries(remotePresenceRef.current));
          // Voluntary follow (#128): NEVER jump on mere presence unless explicitly following this user.
          const followTarget = collabMod.resolveFollowTargetOnPresence(
            collabFollowStateRef.current,
            evt,
          );
          if (followTarget !== null) {
            navigateToCollabLocation(followTarget);
          }
        },
        onHandoverChange: (pendingHandover) => updateSession({ pendingHandover }),
        onSessionNoteChange: (sessionNote) => {
          updateSession({ sessionNote });
          if (!isOutdated()) {
            setCollabSessionNoteDraft(sessionNote);
          }
        },
        onSyncStatusChange: (syncStatus, filesState) => updateSession({ syncStatus, filesState }),
        onFilesChanged: () => {
          if (!isOutdated()) {
            void refreshTaskFilesRef.current();
          }
        },
        onBeamerOptOut: (optedOut) => {
          if (!isOutdated()) {
            setBeamerOptOut(optedOut);
          }
        },
        onEvicted: () => {
          if (!isOutdated()) {
            void teardownCollabSession(
              "Partnerarbeit wurde beendet (Verbindung getrennt).",
            );
          }
        },
      });

      const load = async (): Promise<WorkspaceDetail> => {
        await client.join();
        const res = await apiFetch(
          `${OIDE_API_PREFIX}/workspaces/${encodeURIComponent(targetWsId)}`,
          { signal: AbortSignal.timeout(POLL_REQUEST_TIMEOUT_MS) },
        );
        if (!res.ok) {
          throw new Error(`Die Dateien konnten nicht geladen werden (HTTP ${res.status}).`);
        }
        return (await res.json()) as WorkspaceDetail;
      };
      const detail = await load().catch(async (error: unknown) => {
        // Waits for the server: leaving late would end the next session.
        await client.destroy();
        throw error;
      });
      if (isOutdated()) {
        await client.destroy();
        return false;
      }

      // Until here every file was saved alone, so a failed attempt has changed nothing. From here
      // on the session keeps what is typed and merges it with the text of the others.
      collabClientRef.current = client;
      // Files that are not open here yet are added by the refresh below.
      const openIds = new Set(workspaceFilesRef.current.map((f) => f.id));
      shareFiles(detail.files.filter((f) => openIds.has(f.id)));
      client.catchUpIfConnected();

      const nextSession: ActiveCollabSession = {
        workspaceId: targetWsId,
        role: client.getRole(),
        participants: client.getParticipants(),
        hasTeacherGuest: client.getHasTeacherGuest(),
        pendingHandover: client.getPendingHandover(),
        sessionNote: client.getSessionNote(),
        syncStatus: client.getSyncStatus(),
        filesState: client.files.state,
      };
      collabSessionRef.current = nextSession;
      setCollabSession(nextSession);
      setCollabSessionNoteDraft(nextSession.sessionNote);
      soloWorkspaceIdRef.current = null;
      // Files may have been added or removed since this page was opened.
      void refreshTaskFilesRef.current();
      return true;
    };

    let notice: string | null = null;
    const isJoined = await begin().catch((err: unknown) => {
      const message =
        err instanceof Error && err.message.length > 0
          ? err.message
          : "Partnerarbeit konnte nicht gestartet werden.";
      notice = isAutomatic ? null : `Partnerarbeit nicht verfügbar: ${message}`;
      if (isFinalRefusal(err)) {
        soloWorkspaceIdRef.current = targetWsId;
      }
      return false;
    });
    if (collabLifecycleGenRef.current === gen) {
      setCollabBusy(false);
      if (notice !== null) {
        setCollabNotice(notice);
      }
    }
    return isJoined;
  };
  const startCollabRef = useRef(startCollab);
  startCollabRef.current = startCollab;

  /** Only one attempt at a time; everybody who asks meanwhile gets its result. */
  const handleJoinCollab = useCallback((isAutomatic = false): Promise<boolean> => {
    collabJoinRef.current ??= startCollabRef.current(isAutomatic).finally(() => {
      collabJoinRef.current = null;
    });
    return collabJoinRef.current;
  }, []);
  joinRunningCollabRef.current = async () => {
    if (collabSessionRef.current !== null) {
      return true;
    }
    return soloWorkspaceIdRef.current === activeWorkspaceIdRef.current
      ? false
      : handleJoinCollab(true);
  };

  const handleLeaveCollab = useCallback(async () => {
    setCollabNotice(null);
    setCollabBusy(true);
    soloWorkspaceIdRef.current = activeWorkspaceIdRef.current;
    const gen = collabLifecycleGenRef.current;
    // What is typed last still belongs to everybody; later it could only be saved alone.
    await Promise.race([
      saveEngine.flushAll(activeWorkspaceIdRef.current ?? undefined).catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, LEAVE_SAVE_TIMEOUT_MS)),
    ]);
    if (collabLifecycleGenRef.current === gen) {
      await teardownCollabSession(null);
    }
  }, [saveEngine, teardownCollabSession]);

  const handleSwitchCollabRole = useCallback(
    async (targetUserId: string, nextRole: "driver" | "navigator") => {
      const client = collabClientRef.current;
      if (client === null) {
        return;
      }
      try {
        setCollabNotice(null);
        await client.setRole(targetUserId, nextRole);
      } catch {
        setCollabNotice(
          "Rollenwechsel nur für Arbeitsbereich-Eigentümer oder Kurs-Lehrkraft möglich.",
        );
      }
    },
    [],
  );

  const handleRequestCollabHandover = useCallback(async () => {
    const client = collabClientRef.current;
    if (client === null || collabHandoverBusy) {
      return;
    }
    setCollabHandoverBusy(true);
    try {
      setCollabNotice(null);
      await client.requestHandover();
    } catch {
      setCollabNotice("Übergabe konnte nicht angefragt werden.");
    } finally {
      setCollabHandoverBusy(false);
    }
  }, [collabHandoverBusy]);

  const handleRespondCollabHandover = useCallback(
    async (accept: boolean) => {
      const client = collabClientRef.current;
      const pending = collabSessionRef.current?.pendingHandover;
      if (client === null || pending === null || pending === undefined || collabHandoverBusy) {
        return;
      }
      setCollabHandoverBusy(true);
      try {
        setCollabNotice(null);
        await client.respondHandover(accept, pending.requesterUserId);
      } catch {
        setCollabNotice("Antwort auf Übergabe-Anfrage fehlgeschlagen.");
      } finally {
        setCollabHandoverBusy(false);
      }
    },
    [collabHandoverBusy],
  );

  const handleSaveCollabSessionNote = useCallback(async (nextNote: string) => {
    const client = collabClientRef.current;
    if (client === null) {
      return;
    }
    try {
      setCollabNotice(null);
      const bounded = nextNote.slice(0, COLLAB_SESSION_NOTE_MAX_LENGTH);
      await client.setSessionNote(bounded);
    } catch {
      setCollabNotice("Sitzungsnotiz konnte nicht aktualisiert werden.");
    }
  }, []);

  const getCurrentLocalCollabLocation = useCallback((): CollabEditorLocation | null => {
    if (collabLocalLocationRef.current !== null) {
      return collabLocalLocationRef.current;
    }
    const fileId = activeFileIdRef.current;
    if (fileId === null) {
      return null;
    }
    return {
      fileId,
      filePath: activeFilePathRef.current,
      line: 1,
      column: 1,
    };
  }, []);

  const handleJumpToPartner = useCallback(
    (userId: string) => {
      const collabMod = collabClientModuleRef.current;
      const loc = collabPartnerLocations[userId];
      if (collabMod === null || loc === undefined) {
        return;
      }
      const { nextState, target } = collabMod.jumpOnceToPartner(
        loc,
        getCurrentLocalCollabLocation(),
      );
      setCollabFollowState(nextState);
      navigateToCollabLocation(target);
    },
    [collabPartnerLocations, getCurrentLocalCollabLocation, navigateToCollabLocation],
  );

  const handleToggleFollowPartner = useCallback(
    (userId: string) => {
      const collabMod = collabClientModuleRef.current;
      if (collabMod === null) {
        return;
      }
      const current = collabFollowStateRef.current;
      if (current.mode === "following" && current.targetUserId === userId) {
        setCollabFollowState(collabMod.stopFollowing(current));
        return;
      }
      const next = collabMod.startFollowing(
        userId,
        current.returnLocation ?? getCurrentLocalCollabLocation(),
      );
      setCollabFollowState(next);
      const loc = collabPartnerLocations[userId];
      if (loc !== undefined) {
        navigateToCollabLocation(loc);
      }
    },
    [collabPartnerLocations, getCurrentLocalCollabLocation, navigateToCollabLocation],
  );

  const handleReturnToOwnLocation = useCallback(() => {
    const collabMod = collabClientModuleRef.current;
    if (collabMod === null) {
      return;
    }
    const { location, nextState } = collabMod.consumeReturnLocation(
      collabFollowStateRef.current,
    );
    setCollabFollowState(nextState);
    if (location !== null) {
      navigateToCollabLocation(location);
    }
  }, [navigateToCollabLocation]);

  // Pause voluntary following immediately on manual user scroll or typing (#128).
  useEffect(() => {
    if (collabFollowState.mode !== "following" || typeof document === "undefined") {
      return;
    }
    const pause = () => {
      const collabMod = collabClientModuleRef.current;
      if (collabMod !== null) {
        // At once, because the next jump would move the cursor away from what is being typed.
        collabFollowStateRef.current = collabMod.pauseFollowOnManualScroll(
          collabFollowStateRef.current,
        );
        setCollabFollowState(collabFollowStateRef.current);
      }
    };
    const pauseIfManual = () => {
      if (Date.now() >= collabProgrammaticJumpUntilRef.current) {
        pause();
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest(".cm-editor") !== null) {
        pause();
      }
    };
    document.addEventListener("wheel", pauseIfManual, { passive: true, capture: true });
    document.addEventListener("touchmove", pauseIfManual, { passive: true, capture: true });
    document.addEventListener("keydown", handleKeyDown, { capture: true });
    return () => {
      document.removeEventListener("wheel", pauseIfManual, { capture: true });
      document.removeEventListener("touchmove", pauseIfManual, { capture: true });
      document.removeEventListener("keydown", handleKeyDown, { capture: true });
    };
  }, [collabFollowState.mode]);

  const handleCopyCollabLink = useCallback(() => {
    const current = collabSessionRef.current;
    if (current === null) {
      return;
    }
    const url = `${window.location.origin}/app/workspace/${encodeURIComponent(current.workspaceId)}?collab=join`;
    if (typeof navigator !== "undefined" && navigator.clipboard !== undefined) {
      void navigator.clipboard
        .writeText(url)
        .then(() => {
          setCollabLinkCopied(true);
          if (collabCopyTimerRef.current !== null) {
            clearTimeout(collabCopyTimerRef.current);
          }
          collabCopyTimerRef.current = setTimeout(() => {
            collabCopyTimerRef.current = null;
            setCollabLinkCopied(false);
          }, 2_000);
        })
        .catch(() => {
          setCollabNotice(`Einladungslink: ${url}`);
        });
    } else {
      setCollabNotice(`Einladungslink: ${url}`);
    }
  }, []);

  // Automatically tear down collab on exam freeze, workspace switch, logout, or unsupported module.
  useEffect(() => {
    if (collabSession === null) {
      return;
    }
    if (
      hasActiveExamSession ||
      isExamMode ||
      principal === null ||
      activeWorkspace === null ||
      activeWorkspace.frozen ||
      activeWorkspace.id !== collabSession.workspaceId ||
      !hasShareableFiles
    ) {
      void teardownCollabSession(
        hasActiveExamSession || isExamMode
          ? "Partnerarbeit wurde wegen des Klausurmodus beendet."
          : null,
      );
    }
  }, [
    activeWorkspace,
    collabSession,
    hasActiveExamSession,
    hasShareableFiles,
    isExamMode,
    principal,
    teardownCollabSession,
  ]);

  // Tear down any active collab session on unmount.
  useEffect(() => {
    return () => {
      void teardownCollabSession(null);
    };
  }, [teardownCollabSession]);

  // Auto-join collab when arriving via ?collab=help (teacher from HelpQueuePanel) or ?collab=join.
  useEffect(() => {
    if (route.kind !== "workspace" || route.collab === undefined) {
      autoJoinedCollabKeyRef.current = null;
      return;
    }
    if (
      !isCollabAllowed ||
      activeWorkspace.id !== route.workspaceId ||
      collabSession !== null ||
      collabBusy
    ) {
      return;
    }
    const autoKey = `${route.workspaceId}:${route.collab}`;
    if (autoJoinedCollabKeyRef.current === autoKey) {
      return;
    }
    autoJoinedCollabKeyRef.current = autoKey;
    if (canUseCollab) {
      void handleJoinCollab();
    } else if (!isWatching) {
      setCollabNotice(COLLAB_UNSUPPORTED_MESSAGE);
    }
  }, [
    activeWorkspace,
    canUseCollab,
    collabBusy,
    collabSession,
    handleJoinCollab,
    isCollabAllowed,
    isWatching,
    route,
  ]);

  const openFileId = activeFile?.id;
  const editorCollabConfig: EditorCollabConfig | undefined = useMemo(() => {
    const document =
      collabSession !== null && openFileId !== undefined
        ? collabClientRef.current?.files.getDocument(openFileId)
        : null;
    // Read-only files are not part of the session.
    if (collabSession === null || openFileId === undefined || document == null) {
      return undefined;
    }
    return {
      enabled: true,
      document,
      role: collabSession.role,
      onPresenceChange: (selection) => {
        const { line, column } = offsetToLineColumn(document.text, selection.head);
        const location = {
          fileId: openFileId,
          filePath: activeFilePathRef.current,
          line,
          column,
          ...selection,
        };
        collabLocalLocationRef.current = location;
        collabClientRef.current?.updatePresence(location);
      },
      onRegisterReceiver: (receiver) => {
        collabReceiverRef.current = receiver;
        showRemoteCursors();
      },
    };
  }, [openFileId, collabSession, showRemoteCursors]);

  // Multi-file Java workspace wiring (#69)
  const javaProjectFiles: readonly JavaProjectFile[] = useMemo(() => {
    if (moduleKind !== "java") {
      return [];
    }
    if (activeWorkspace !== null && workspaceFiles.length > 0) {
      return workspaceFiles.map((f, index) => ({
        id: index + 1,
        path: f.path,
        content: f.id === activeFile?.id ? source : f.content,
        ...(f.readOnly === true ? { isLocked: true } : {}),
        ...(f.hiddenFromStudents === true ? { isHiddenTest: true } : {}),
      }));
    }
    return guestJavaFiles.map((f) =>
      f.path === activeFilePath ? { ...f, content: source } : f,
    );
  }, [activeFile?.id, activeFilePath, activeWorkspace, guestJavaFiles, moduleKind, source, workspaceFiles]);

  const pythonDataFiles: Readonly<Record<string, string>> = useMemo(
    () =>
      moduleKind === "python"
        ? activeWorkspace !== null
          ? buildPythonDataFiles(workspaceFiles)
          : guestPythonDataFiles
        : {},
    [activeWorkspace, guestPythonDataFiles, moduleKind, workspaceFiles],
  );

  const handleSelectJavaFile = useCallback(
    (targetPath: string) => {
      if (targetPath === activeFilePath) {
        return;
      }
      if (activeWorkspace !== null) {
        void saveEngine.flushAll().catch(() => {});
        const target = workspaceFilesRef.current.find((f) => f.path === targetPath);
        if (target === undefined) {
          return;
        }
        showFile(target.id, target.path, target.content);
        if (moduleKind !== "web") {
          setBeamerOptOut(hasModuleOptOut(moduleKind, target.content));
        }
        return;
      }
      const guestTarget = guestJavaFiles.find((f) => f.path === targetPath);
      if (guestTarget === undefined) {
        return;
      }
      setActiveFilePath(guestTarget.path);
      setSource(guestTarget.content);
      setBeamerOptOut(hasModuleOptOut(moduleKind, guestTarget.content));
      saveFreeDraft("java", guestTarget.content, guestJavaFiles, guestTarget.path);
    },
    [activeFilePath, activeWorkspace, guestJavaFiles, moduleKind, saveEngine, saveFreeDraft, showFile],
  );

  /** Shows a file the server has just created and leaves the others with their unsaved text alone. */
  const addWorkspaceFile = useCallback(
    (workspaceId: string, file: WorkspaceFile, priority: "exam_code" | "practice_code") => {
      // In a pair session the server announces the file to everybody, perhaps before it answers
      // here. Then somebody may already have typed into it.
      const known = workspaceFilesRef.current.find((f) => f.id === file.id);
      showFile(file.id, file.path, known?.content ?? file.content);
      if (known !== undefined) {
        return;
      }
      saveEngine.registerFile({
        workspaceId,
        fileId: file.id,
        content: file.content,
        version: file.version,
        priority,
      });
      changeWorkspaceFiles((files) => [...files, file]);
      shareFiles([file]);
    },
    [changeWorkspaceFiles, saveEngine, shareFiles, showFile],
  );

  const handleCreateJavaFile = useCallback(
    async (newPath: string, initialContent = createDefaultJavaClassContent(newPath)) => {
      if (activeWorkspace !== null) {
        const targetWsId = activeWorkspace.id;
        const targetFrozen = activeWorkspace.frozen;
        await saveEngine.flushAll().catch(() => {});
        if (activeWorkspaceIdRef.current !== targetWsId) {
          return;
        }
        const res = await apiFetch(
          `${OIDE_API_PREFIX}/workspaces/${encodeURIComponent(targetWsId)}/files`,
          {
            method: "POST",
            body: JSON.stringify({
              path: newPath,
              content: initialContent,
              ...(moduleKind === "java" ? { mimeType: "text/x-java-source" } : {}),
            }),
          },
        );
        if (activeWorkspaceIdRef.current !== targetWsId) {
          return;
        }
        if (!res.ok) {
          if (res.status === 423) {
            setSaveState("exam_frozen");
          }
          const msg = formatWorkspaceCrudErrorDe(`Datei „${newPath}“ anlegen`, res.status);
          setConsoleOutput(msg);
          throw new Error(msg);
        }
        const data = (await res.json()) as WorkspaceFileMutationResponse;
        if (activeWorkspaceIdRef.current !== targetWsId || data.file === undefined) {
          return;
        }
        const created = data.file;
        addWorkspaceFile(targetWsId, created, targetFrozen ? "exam_code" : "practice_code");
        setConsoleOutput(`Datei „${created.path}“ angelegt.`);
        return;
      }

      const prevFiles = guestJavaFilesRef.current;
      if (prevFiles.some((f) => f.path === newPath)) {
        return;
      }
      const nextFiles: readonly JavaProjectFile[] = [
        ...prevFiles,
        { id: newFreeJavaFileId(prevFiles), path: newPath, content: initialContent },
      ];
      setGuestJavaFiles(nextFiles);
      setActiveFilePath(newPath);
      setSource(initialContent);
      saveFreeDraft("java", initialContent, nextFiles, newPath);
    },
    [activeWorkspace, addWorkspaceFile, apiFetch, moduleKind, saveEngine, saveFreeDraft],
  );

  const handleRenameJavaFile = useCallback(
    async (oldPath: string, newPath: string) => {
      if (oldPath === newPath) {
        return;
      }
      if (activeWorkspace !== null) {
        const targetWsId = activeWorkspace.id;
        const target = workspaceFiles.find((f) => f.path === oldPath);
        if (target === undefined) {
          return;
        }
        await saveEngine.flushAll().catch(() => {});
        if (activeWorkspaceIdRef.current !== targetWsId) {
          return;
        }
        const res = await apiFetch(
          `${OIDE_API_PREFIX}/workspaces/${encodeURIComponent(targetWsId)}/files/${encodeURIComponent(target.id)}`,
          {
            method: "PATCH",
            body: JSON.stringify({ path: newPath }),
          },
        );
        if (activeWorkspaceIdRef.current !== targetWsId) {
          return;
        }
        if (!res.ok) {
          if (res.status === 423) {
            setSaveState("exam_frozen");
          }
          const msg = formatWorkspaceCrudErrorDe(`Datei „${oldPath}“ umbenennen`, res.status);
          setConsoleOutput(msg);
          throw new Error(msg);
        }
        const data = (await res.json()) as WorkspaceFileMutationResponse;
        if (activeWorkspaceIdRef.current !== targetWsId) {
          return;
        }
        const renamed = data.file;
        changeWorkspaceFiles((files) =>
          files.map((f) =>
            f.id === target.id
              ? renamed !== undefined
                ? { ...renamed, content: f.content }
                : { ...f, path: newPath }
              : f,
          ),
        );
        if (activeFileIdRef.current === target.id) {
          setActiveFilePath(renamed?.path ?? newPath);
        }
        setConsoleOutput(`Datei „${oldPath}“ umbenannt zu „${renamed?.path ?? newPath}“.`);
        return;
      }

      const nextFiles = guestJavaFilesRef.current.map((f) =>
        f.path === oldPath ? { ...f, path: newPath } : f,
      );
      setGuestJavaFiles(nextFiles);
      const nextActivePath = activeFilePath === oldPath ? newPath : activeFilePath;
      if (activeFilePath === oldPath) {
        setActiveFilePath(newPath);
      }
      saveFreeDraft("java", sourceRef.current, nextFiles, nextActivePath);
    },
    [activeFilePath, activeWorkspace, apiFetch, changeWorkspaceFiles, saveEngine, saveFreeDraft, workspaceFiles],
  );

  const handleDeleteJavaFile = useCallback(
    async (targetPath: string) => {
      if (activeWorkspace !== null) {
        const targetWsId = activeWorkspace.id;
        const target = workspaceFiles.find((f) => f.path === targetPath);
        if (
          target === undefined ||
          !workspaceFiles.some((f) => f.id !== target.id && f.readOnly !== true)
        ) {
          return;
        }
        await saveEngine.flushAll().catch(() => {});
        if (activeWorkspaceIdRef.current !== targetWsId) {
          return;
        }
        const res = await apiFetch(
          `${OIDE_API_PREFIX}/workspaces/${encodeURIComponent(targetWsId)}/files/${encodeURIComponent(target.id)}`,
          { method: "DELETE" },
        );
        if (activeWorkspaceIdRef.current !== targetWsId) {
          return;
        }
        if (!res.ok) {
          if (res.status === 423) {
            setSaveState("exam_frozen");
          }
          const msg = formatWorkspaceCrudErrorDe(`Datei „${targetPath}“ löschen`, res.status);
          setConsoleOutput(msg);
          throw new Error(msg);
        }
        saveEngine.unregisterFile(targetWsId, target.id);
        changeWorkspaceFiles((files) => files.filter((f) => f.id !== target.id));
        if (activeFileIdRef.current === target.id) {
          const fallback = pickInitialFile(workspaceFilesRef.current, moduleKind);
          showFile(fallback?.id ?? null, fallback?.path ?? "Main.java", fallback?.content ?? "");
        }
        setConsoleOutput(`Datei „${targetPath}“ gelöscht.`);
        return;
      }

      if (guestJavaFiles.length <= 1) {
        return;
      }
      const remaining = guestJavaFilesRef.current.filter((f) => f.path !== targetPath);
      const nextGuestFallback = remaining[0];
      setGuestJavaFiles(remaining);
      const nextActivePath =
        activeFilePath === targetPath && nextGuestFallback !== undefined
          ? nextGuestFallback.path
          : activeFilePath;
      const nextSource =
        activeFilePath === targetPath && nextGuestFallback !== undefined
          ? nextGuestFallback.content
          : sourceRef.current;
      if (activeFilePath === targetPath && nextGuestFallback !== undefined) {
        setActiveFilePath(nextGuestFallback.path);
        setSource(nextGuestFallback.content);
      }
      saveFreeDraft("java", nextSource, remaining, nextActivePath);
    },
    [activeFilePath, activeWorkspace, apiFetch, guestJavaFiles, moduleKind, saveEngine, saveFreeDraft, workspaceFiles],
  );

  // Fast Snapshot History & Diff wiring (#70, #125 — immediate summaries, on-demand details, pagination, single-file restore)
  const loadHistoryPage = useCallback(
    async (
      targetWsId: string,
      options: { readonly beforeSeq?: string; readonly append?: boolean } = {},
    ) => {
      const append = options.append === true;
      const seq = append ? historyRequestSeqRef.current : ++historyRequestSeqRef.current;
      if (!append) {
        historyListAbortRef.current?.abort();
        setHistoryListState("loading");
        setHistoryListError(null);
      } else {
        setHistoryLoadingMore(true);
      }
      const controller = new AbortController();
      historyListAbortRef.current = controller;

      try {
        const params = new URLSearchParams({ limit: "15" });
        if (options.beforeSeq !== undefined && options.beforeSeq.length > 0) {
          params.set("beforeSeq", options.beforeSeq);
        }
        const listRes = await apiFetch(
          `${OIDE_API_PREFIX}/workspaces/${encodeURIComponent(targetWsId)}/snapshots?${params.toString()}`,
          { signal: controller.signal },
        );
        if (
          controller.signal.aborted ||
          historyRequestSeqRef.current !== seq ||
          activeWorkspaceIdRef.current !== targetWsId
        ) {
          return;
        }
        if (!listRes.ok) {
          const classified = classifySnapshotListHttpError(listRes.status);
          if (!append) {
            setHistorySummaries([]);
            setHistoryListState(classified.state);
          }
          setHistoryListError(classified.messageDe);
          setSnapshotStatus(classified.messageDe);
          return;
        }
        const listData = (await listRes.json()) as WorkspaceSnapshotListResponse;
        if (
          controller.signal.aborted ||
          historyRequestSeqRef.current !== seq ||
          activeWorkspaceIdRef.current !== targetWsId
        ) {
          return;
        }
        const mapped = listData.snapshots.map(mapWorkspaceSnapshotSummary);
        setHistorySummaries((prev) => {
          if (!append) {
            return mapped;
          }
          const seen = new Set(prev.map((item) => item.id));
          return [...prev, ...mapped.filter((item) => !seen.has(item.id))];
        });
        setHistoryHasMore(listData.hasMore === true);
        setHistoryNextBeforeSeq(listData.nextBeforeSeq ?? null);
        setHistoryListState("ready");
        setHistoryListError(null);
      } catch (err: unknown) {
        if (
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === "AbortError") ||
          historyRequestSeqRef.current !== seq ||
          activeWorkspaceIdRef.current !== targetWsId
        ) {
          return;
        }
        const messageDe =
          "Verlauf konnte wegen eines Netzwerkfehlers nicht geladen werden. Bitte erneut versuchen.";
        if (!append) {
          setHistoryListState("error");
        }
        setHistoryListError(messageDe);
        setSnapshotStatus(messageDe);
      } finally {
        if (append) {
          setHistoryLoadingMore(false);
        }
      }
    },
    [apiFetch],
  );

  const handleOpenHistory = useCallback(async () => {
    if (activeWorkspace === null) {
      setSnapshotStatus("Bitte zuerst eine Aufgabe öffnen.");
      return;
    }
    const targetWsId = activeWorkspace.id;
    setHistoryModalOpen(true);
    setHistoryListState("loading");
    setHistoryListError(null);
    setHistoryCreateError(null);
    await saveEngine.flushAll().catch(() => {});
    if (activeWorkspaceIdRef.current !== targetWsId) {
      return;
    }
    await loadHistoryPage(targetWsId, { append: false });
  }, [activeWorkspace, loadHistoryPage, saveEngine]);

  const handleRetryHistoryList = useCallback(() => {
    if (activeWorkspace === null) {
      return;
    }
    void loadHistoryPage(activeWorkspace.id, { append: false });
  }, [activeWorkspace, loadHistoryPage]);

  const handleLoadMoreHistory = useCallback(async () => {
    if (
      activeWorkspace === null ||
      historyLoadingMore ||
      !historyHasMore ||
      historyNextBeforeSeq === null
    ) {
      return;
    }
    await loadHistoryPage(activeWorkspace.id, {
      beforeSeq: historyNextBeforeSeq,
      append: true,
    });
  }, [activeWorkspace, historyHasMore, historyLoadingMore, historyNextBeforeSeq, loadHistoryPage]);

  const handleLoadSnapshotDetail = useCallback(
    async (snapshotId: string): Promise<Readonly<Record<string, string>>> => {
      const targetWsId = activeWorkspaceIdRef.current;
      if (targetWsId === null) {
        throw new Error("Kein aktiver Arbeitsbereich.");
      }
      historyDetailAbortRef.current?.abort();
      const controller = new AbortController();
      historyDetailAbortRef.current = controller;

      const detailRes = await apiFetch(
        `${OIDE_API_PREFIX}/workspaces/${encodeURIComponent(targetWsId)}/snapshots/${encodeURIComponent(snapshotId)}`,
        { signal: controller.signal },
      );
      if (activeWorkspaceIdRef.current !== targetWsId) {
        throw new Error("Arbeitsbereich gewechselt.");
      }
      if (!detailRes.ok) {
        if (detailRes.status === 403) {
          throw new Error("Keine Berechtigung für diesen Stand (HTTP 403).");
        }
        throw new Error(`Stand-Details konnten nicht geladen werden (HTTP ${detailRes.status}).`);
      }
      const detail = (await detailRes.json()) as WorkspaceSnapshotDetailResponse;
      const fileMap: Record<string, string> = {};
      for (const f of detail.files) {
        fileMap[f.path] = f.content;
      }
      return fileMap;
    },
    [apiFetch],
  );

  const showRestoredWorkspace = useCallback(
    async (restored: WorkspaceDetail, message: string, path: string): Promise<void> => {
      if (collabSessionRef.current === null) {
        applyLoadedWorkspace(restored, message, path, collectNewerText(saveEngine, restored));
        return;
      }
      // The session brings the restored text to everybody like any other change.
      resetHistoryState();
      setConsoleOutput(message);
      await refreshTaskFilesRef.current();
      const target = workspaceFilesRef.current.find((file) => file.path === path);
      if (target !== undefined && target.id !== activeFileIdRef.current) {
        showFile(target.id, target.path, target.content);
      }
    },
    [applyLoadedWorkspace, resetHistoryState, saveEngine, showFile],
  );

  const handleRestoreSnapshot = useCallback(
    async (snapshotIdOrOid: string) => {
      if (activeWorkspace === null || historyRestoring) {
        return;
      }
      const targetWsId = activeWorkspace.id;
      const resolvedId =
        historySummaries.find(
          (s) => s.id === snapshotIdOrOid || s.oid === snapshotIdOrOid,
        )?.id ?? snapshotIdOrOid;
      setHistoryRestoring(true);
      try {
        const saved = await saveEngine.flushAll(targetWsId);
        if (activeWorkspaceIdRef.current !== targetWsId) {
          return;
        }
        if (!saved.ok) {
          setSnapshotStatus("Nicht wiederhergestellt: Dein Text ist noch nicht gespeichert.");
          return;
        }
        const res = await apiFetch(
          `${OIDE_API_PREFIX}/workspaces/${encodeURIComponent(targetWsId)}/snapshots/${encodeURIComponent(resolvedId)}/restore`,
          { method: "POST" },
        );
        if (activeWorkspaceIdRef.current !== targetWsId) {
          return;
        }
        if (!res.ok) {
          if (res.status === 423) {
            setSaveState("exam_frozen");
          }
          setSnapshotStatus(`Wiederherstellen fehlgeschlagen (HTTP ${res.status}).`);
          return;
        }
        const data = (await res.json()) as WorkspaceSnapshotRestoreResponse;
        if (activeWorkspaceIdRef.current !== targetWsId) {
          return;
        }
        await showRestoredWorkspace(
          data.workspace,
          `Stand ${data.restoredSnapshotId.slice(0, 7)} wiederhergestellt (Sicherung: ${data.safetySnapshotId.slice(0, 7)}).`,
          activeFilePath,
        );
        setSnapshotStatus(`Wiederhergestellt (${data.restoredSnapshotId.slice(0, 7)})`);
      } catch {
        setSnapshotStatus("Wiederherstellen fehlgeschlagen.");
      } finally {
        setHistoryRestoring(false);
      }
    },
    [
      activeFilePath,
      activeWorkspace,
      apiFetch,
      applyLoadedWorkspace,
      historyRestoring,
      historySummaries,
      saveEngine,
    ],
  );

  const handleRestoreSnapshotFile = useCallback(
    async (
      snapshotIdOrOid: string,
      filePath: string,
      mode: SnapshotFileRestoreMode,
      targetPath?: string,
    ) => {
      if (activeWorkspace === null || historyRestoring) {
        return;
      }
      const targetWsId = activeWorkspace.id;
      const resolvedId =
        historySummaries.find(
          (s) => s.id === snapshotIdOrOid || s.oid === snapshotIdOrOid,
        )?.id ?? snapshotIdOrOid;
      setHistoryRestoring(true);
      try {
        const saved = await saveEngine.flushAll(targetWsId);
        if (activeWorkspaceIdRef.current !== targetWsId) {
          return;
        }
        // A copy leaves the open files alone, everything else replaces them.
        if (!saved.ok && mode !== "copy") {
          setSnapshotStatus("Nicht wiederhergestellt: Dein Text ist noch nicht gespeichert.");
          return;
        }
        const res = await apiFetch(
          `${OIDE_API_PREFIX}/workspaces/${encodeURIComponent(targetWsId)}/snapshots/${encodeURIComponent(resolvedId)}/restore`,
          {
            method: "POST",
            body: JSON.stringify({
              filePath,
              mode,
              ...(targetPath !== undefined ? { targetPath } : {}),
            }),
          },
        );
        if (activeWorkspaceIdRef.current !== targetWsId) {
          return;
        }
        if (!res.ok) {
          if (res.status === 423) {
            setSaveState("exam_frozen");
          }
          const isLocked = workspaceFilesRef.current.some(
            (f) => f.path === filePath && f.readOnly === true,
          );
          setSnapshotStatus(
            mode === "copy"
              ? `Kopie konnte nicht erstellt werden (HTTP ${res.status}).`
              : isLocked
                ? `„${filePath}“ ist schreibgeschützt und bleibt, wie sie ist.`
                : `Datei konnte nicht wiederhergestellt werden (HTTP ${res.status}).`,
          );
          return;
        }
        const data = (await res.json()) as WorkspaceSnapshotRestoreResponse;
        if (activeWorkspaceIdRef.current !== targetWsId) {
          return;
        }
        const nextFocusPath = data.restoredFilePath ?? filePath;
        const actionMsg =
          mode === "copy"
            ? `Datei als Kopie „${nextFocusPath}“ übernommen (Sicherung: ${data.safetySnapshotId.slice(0, 7)}).`
            : `Datei „${nextFocusPath}“ aus Stand ${data.restoredSnapshotId.slice(0, 7)} wiederhergestellt (Sicherung: ${data.safetySnapshotId.slice(0, 7)}).`;
        const copy =
          mode === "copy"
            ? data.workspace.files.find((f) => f.path === nextFocusPath)
            : undefined;
        if (copy !== undefined) {
          resetHistoryState();
          addWorkspaceFile(targetWsId, copy, "practice_code");
          setConsoleOutput(actionMsg);
        } else {
          await showRestoredWorkspace(data.workspace, actionMsg, nextFocusPath);
        }
        setSnapshotStatus(
          mode === "copy"
            ? `Kopie angelegt (${nextFocusPath})`
            : `Datei wiederhergestellt (${nextFocusPath})`,
        );
      } catch {
        setSnapshotStatus("Einzeldatei-Wiederherstellung fehlgeschlagen.");
      } finally {
        setHistoryRestoring(false);
      }
    },
    [
      activeWorkspace,
      addWorkspaceFile,
      apiFetch,
      applyLoadedWorkspace,
      historyRestoring,
      historySummaries,
      resetHistoryState,
      saveEngine,
    ],
  );

  const handleCreateSnapshot = useCallback(
    async (label?: string): Promise<boolean> => {
      if (activeWorkspace === null || historyCreatingSnapshot) {
        if (activeWorkspace === null) {
          setSnapshotStatus("Bitte zuerst eine Aufgabe öffnen.");
        }
        return false;
      }
      const targetWsId = activeWorkspace.id;
      const fail = (message: string): false => {
        setSnapshotStatus(message);
        setHistoryCreateError(message);
        return false;
      };
      setHistoryCreatingSnapshot(true);
      setHistoryCreateError(null);
      try {
        const saved = await saveEngine.flushAll(targetWsId);
        if (activeWorkspaceIdRef.current !== targetWsId) {
          return false;
        }
        if (!saved.ok) {
          // The server would store its own older text under this name.
          return fail(
            saved.conflictFileIds.length > 0
              ? "Stand nicht gesichert: Entscheide zuerst, welche Fassung gelten soll."
              : "Stand nicht gesichert: Dein Text ist noch nicht gespeichert.",
          );
        }
        const trimmedLabel = label?.trim();
        const res = await apiFetch(
          `${OIDE_API_PREFIX}/workspaces/${encodeURIComponent(targetWsId)}/snapshots`,
          {
            method: "POST",
            body: JSON.stringify({
              ...(trimmedLabel !== undefined && trimmedLabel.length > 0
                ? { label: trimmedLabel, message: trimmedLabel }
                : { message: "Manueller Snapshot" }),
              reason: "manual",
            }),
          },
        );
        if (activeWorkspaceIdRef.current !== targetWsId) {
          return false;
        }
        if (!res.ok) {
          if (res.status === 423) {
            setSaveState("exam_frozen");
          }
          return fail(`Stand nicht gesichert (HTTP ${res.status}).`);
        }
        const created = (await res.json()) as { oid: string };
        const labelSuffix =
          trimmedLabel !== undefined && trimmedLabel.length > 0
            ? ` „${trimmedLabel}“`
            : "";
        setSnapshotStatus(`Stand${labelSuffix} gespeichert (${created.oid.slice(0, 7)})`);
        setConsoleOutput(`Manueller Snapshot erstellt${labelSuffix}: ${created.oid}`);
        if (historyModalOpen) {
          await loadHistoryPage(targetWsId, { append: false });
        }
        return true;
      } catch {
        return fail("Stand nicht gesichert: Die Verbindung ist gestört.");
      } finally {
        setHistoryCreatingSnapshot(false);
      }
    },
    [activeWorkspace, apiFetch, historyCreatingSnapshot, historyModalOpen, loadHistoryPage, saveEngine],
  );

  const handleRun = useCallback(() => {
    const lineCount = source.split("\n").length;
    if (moduleKind === "struktogramm") {
      const nonEmptyLines = source
        .split("\n")
        .filter((line) => line.trim().length > 0).length;
      setConsoleOutput(
        nonEmptyLines === 0
          ? "Struktogramm ist leer (0 Zeilen mit Anweisungen) — füge zuerst Pseudocode ein."
          : `Struktogramm-Vorschau aktualisiert (${lineCount} Zeilen) — dies prüft nur die Darstellung, keine fachliche Bewertung.`,
      );
      return;
    }
    setConsoleOutput(
      `${activeFilePath} aktualisiert (${lineCount} Zeilen, Modul: ${moduleKind}).`,
    );
  }, [activeFilePath, moduleKind, source]);

  const currentWorkspaceFingerprint = useMemo(() => {
    if (activeWorkspace === null) {
      return null;
    }
    const files = workspaceFiles.map((f) => ({
      path: f.path,
      content: f.id === activeFile?.id ? source : f.content,
    }));
    return computeWorkspaceFilesFingerprint(files);
  }, [activeFile?.id, activeWorkspace, source, workspaceFiles]);

  const gradeResultStale =
    gradeOutcome !== null &&
    gradeOutcome.ok &&
    gradeSnapshotHash !== null &&
    currentWorkspaceFingerprint !== null &&
    gradeSnapshotHash !== currentWorkspaceFingerprint;

  /** Not a verdict: neither green nor red. */
  const isGradeNeutral = gradeBusy || (gradeOutcome?.ok === true && gradeOutcome.unchecked);

  const canServerGrade =
    principal !== null &&
    activeWorkspace !== null &&
    isGradableModuleKind(moduleKind);

  const handleServerGrade = useCallback(async () => {
    if (principal === null || activeWorkspace === null || gradeInFlightRef.current) {
      return;
    }
    const targetWsId = activeWorkspace.id;
    const gradeReq = buildWorkspaceGradeRequest({
      workspaceId: targetWsId,
      moduleKind,
      entryFile: activeFilePath,
    });
    if (gradeReq === null) {
      return;
    }

    const reqSeq = ++gradeRequestSeqRef.current;
    gradeInFlightRef.current = true;
    setGradeBusy(true);
    setGradePanelOpen(true);
    setGradeDetailsExpanded(true);
    try {
      // Authoritative save verification before grading (#97):
      // NEVER send POST /grade against stale server code if any file failed, conflicted, or is frozen.
      let flushResult: Awaited<ReturnType<SaveEngine["flushAll"]>>;
      try {
        flushResult = await saveEngine.flushAll(targetWsId);
      } catch {
        flushResult = {
          ok: false,
          failedFileIds: [activeFileIdRef.current ?? "unknown"],
          conflictFileIds: [],
          frozenFileIds: [],
        };
      }
      // The check uses the current files of the assignment, so show those as well.
      await refreshTaskFilesRef.current();
      if (flushResult.failedFileIds.length > 0) {
        flushResult = await saveEngine.flushAll(targetWsId);
      }
      if (gradeRequestSeqRef.current !== reqSeq || activeWorkspaceIdRef.current !== targetWsId) {
        return;
      }

      if (!flushResult.ok || saveEngine.hasPendingOrFailedChanges(targetWsId)) {
        const saveBlockedOutcome =
          authClient.getState().sessionEnd !== null
            ? parseGradeHttpResponse(401, null, gradeReq.engine)
            : createSavePendingGradeError({
                conflict: flushResult.conflictFileIds.length > 0,
                frozen: flushResult.frozenFileIds.length > 0,
              });
        setGradeOutcome(saveBlockedOutcome);
        setGradeSnapshotHash(null);
        setConsoleOutput(`[Prüfung] ${saveBlockedOutcome.statusBannerDe}`);
        return;
      }

      const gradedFingerprint = computeWorkspaceFilesFingerprint(
        workspaceFilesRef.current.map((f) => ({
          path: f.path,
          content: f.id === activeFileIdRef.current ? sourceRef.current : f.content,
        })),
      );

      const res = await apiFetch(gradeReq.endpoint, {
        method: "POST",
        body: JSON.stringify(gradeReq.body),
      });
      if (gradeRequestSeqRef.current !== reqSeq || activeWorkspaceIdRef.current !== targetWsId) {
        return;
      }

      let payload: unknown = null;
      try {
        payload = await res.json();
      } catch {
        payload = null;
      }
      if (gradeRequestSeqRef.current !== reqSeq || activeWorkspaceIdRef.current !== targetWsId) {
        return;
      }

      if (res.ok) {
        setWorkspaceHelp(pickWorkspaceHelp(payload));
      }
      const outcome = parseGradeHttpResponse(res.status, payload, gradeReq.engine);
      setGradeOutcome(outcome);
      setGradeSnapshotHash(outcome.ok ? gradedFingerprint : null);
      setConsoleOutput(`[Prüfung] ${outcome.statusBannerDe}`);
    } catch {
      if (gradeRequestSeqRef.current !== reqSeq || activeWorkspaceIdRef.current !== targetWsId) {
        return;
      }
      const outcome = parseGradeHttpResponse(0, null, gradeReq.engine);
      setGradeOutcome(outcome);
      setGradeSnapshotHash(null);
      setConsoleOutput(`[Prüfung] ${outcome.statusBannerDe}`);
    } finally {
      if (gradeRequestSeqRef.current === reqSeq) {
        gradeInFlightRef.current = false;
        setGradeBusy(false);
      }
    }
  }, [activeFilePath, activeWorkspace, apiFetch, moduleKind, principal, saveEngine]);

  const helpCourseId = activeWorkspace?.courseId ?? selectedCourseId;
  const helpHand = useHelpHand({
    apiFetch,
    userId: principal?.userId ?? null,
    courseId: helpCourseId.length > 0 ? helpCourseId : null,
    workspaceId: activeWorkspace?.courseId !== undefined ? activeWorkspace.id : null,
  });

  /** `isFollowing`: another tab has signed this browser out, only this page is left to clear. */
  const handleSharedWipe = useCallback((isFollowing: boolean) => {
    if (!isFollowing) {
      tellOtherTabs({ kind: "signed-out", isWipe: true });
    }
    // Prevent any route-triggered home-summary/course fetch from firing with the outgoing token.
    loggingOutRef.current = true;
    coursesAbortRef.current?.abort();
    assignmentsAbortRef.current?.abort();
    homeSummaryAbortRef.current?.abort();
    workspaceCourseAssignAbortRef.current?.abort();
    coursesReqSeqRef.current += 1;
    assignmentsReqSeqRef.current += 1;
    homeSummaryReqSeqRef.current += 1;
    workspaceCourseAssignSeqRef.current += 1;
    setCourses([]);
    setSelectedCourseId("");
    setAssignments([]);
    setWorkspaceCourseAssignments(null);
    setCoursesLoading(false);
    setAssignmentsLoading(false);
    setHomeSummaryLoading(false);
    // Clear activeWorkspaceIdRef first so teardown skips SaveEngine re-baseline,
    // and await bounded collab leave (<= 800ms) BEFORE authClient.logout() revokes auth.
    activeWorkspaceIdRef.current = null;
    const teardownPromise = teardownCollabSession(null);
    setCollabNotice(null);
    setAuthError(null);
    resetHistoryState();
    setProjectSearchOpen(false);
    setPinnedTaskStepId(null);
    saveEngine.resetFiles();
    appliedRouteKeyRef.current = "home";
    clearAllFreeDrafts();
    resetGradeState();
    resetUiPreferences();
    const lastRequests = Promise.race([
      teardownPromise,
      new Promise<void>((resolve) => {
        setTimeout(resolve, 800);
      }),
    ]);
    void (isFollowing ? authClient.followLogout(lastRequests) : authClient.logout(lastRequests))
      .then(
        () =>
          setWipeHandoverNotice(
            // Only the other tab knows whether the whole device is ready.
            isFollowing
              ? "In einem anderen Tab wurde abgemeldet. Auch diese Seite ist jetzt leer."
              : "Gerätesitzung geleert — 0 Bytes lokal gespeichert. Das Gerät ist bereit für die nächste Person.",
          ),
        () => setAuthError(LOGOUT_FAILED_DE),
      )
      // The app throws this page away, and with it a logout that is still on its way.
      .finally(() => void nativeHost.wipeSharedDevice());
    nativeHost.setAuthToken(null);
    setActiveWorkspace(null);
    changeWorkspaceFiles(() => []);
    setActiveFileId(null);
    setGuestJavaFiles([{ id: 1, path: "Main.java", content: DEFAULT_JAVA_SOURCE }]);
    setModuleKind("java");
    setActiveFilePath("Main.java");
    setSource(DEFAULT_JAVA_SOURCE);
    setSaveState("idle");
    setHelpPanelOpen(false);
    setGlossaryOpen(false);
    setPracticeOpen(false);
    setPrimmPhase("predict");
    setPrimmPrediction("");
    setPrimmSavedPrediction(null);
    setPrimmSelfCheckOpen(false);
    setHomeSummary(null);
    setHomeSummaryError(null);
    setCoursesError(null);
    setAssignmentsError(null);
    setRouteStatusNotice(null);
    setConsoleOutput("Gerätesitzung geleert (0 Bytes lokal gespeichert).");
    window.history.replaceState(null, "", "/app");
    routeRef.current = { kind: "home" };
    setRoute({ kind: "home" });
  }, [
    authClient,
    clearAllFreeDrafts,
    nativeHost,
    resetGradeState,
    resetHistoryState,
    resetUiPreferences,
    saveEngine,
    teardownCollabSession,
  ]);

  const handleLogout = useCallback((isFollowing: boolean) => {
    if (isSharedApp) {
      // The app still holds the cookies of the school login, which only a wipe removes.
      handleSharedWipe(isFollowing);
      return;
    }
    if (!isFollowing) {
      tellOtherTabs({ kind: "signed-out", isWipe: false });
    }
    // Prevent any route-triggered home-summary/course fetch from firing with the outgoing token.
    loggingOutRef.current = true;
    coursesAbortRef.current?.abort();
    assignmentsAbortRef.current?.abort();
    homeSummaryAbortRef.current?.abort();
    workspaceCourseAssignAbortRef.current?.abort();
    coursesReqSeqRef.current += 1;
    assignmentsReqSeqRef.current += 1;
    homeSummaryReqSeqRef.current += 1;
    workspaceCourseAssignSeqRef.current += 1;
    setCourses([]);
    setSelectedCourseId("");
    setAssignments([]);
    setWorkspaceCourseAssignments(null);
    setCoursesLoading(false);
    setAssignmentsLoading(false);
    setHomeSummaryLoading(false);
    // Clear activeWorkspaceIdRef first so teardown skips SaveEngine re-baseline,
    // and await bounded collab leave (<= 800ms) BEFORE authClient.logout() revokes auth.
    activeWorkspaceIdRef.current = null;
    const teardownPromise = teardownCollabSession(null);
    setCollabNotice(null);
    setAuthError(null);
    resetHistoryState();
    setProjectSearchOpen(false);
    setPinnedTaskStepId(null);
    saveEngine.resetFiles();
    appliedRouteKeyRef.current = "home";
    clearAllFreeDrafts();
    resetGradeState();
    resetUiPreferences();
    setActiveWorkspace(null);
    changeWorkspaceFiles(() => []);
    setActiveFileId(null);
    setGuestJavaFiles([{ id: 1, path: "Main.java", content: DEFAULT_JAVA_SOURCE }]);
    setPrimmPhase("predict");
    setPrimmPrediction("");
    setPrimmSavedPrediction(null);
    setHelpPanelOpen(false);
    setPrimmSelfCheckOpen(false);
    setHomeSummary(null);
    setHomeSummaryError(null);
    setCoursesError(null);
    setAssignmentsError(null);
    setRouteStatusNotice(null);
    const lastRequests = Promise.race([
      teardownPromise,
      new Promise<void>((resolve) => {
        setTimeout(resolve, 800);
      }),
    ]);
    void (
      isFollowing ? authClient.followLogout(lastRequests) : authClient.logout(lastRequests)
    ).catch(() => setAuthError(LOGOUT_FAILED_DE));
    nativeHost.setAuthToken(null);
    window.history.replaceState(null, "", "/app");
    routeRef.current = { kind: "home" };
    setRoute({ kind: "home" });
  }, [
    authClient,
    clearAllFreeDrafts,
    handleSharedWipe,
    isSharedApp,
    nativeHost,
    resetGradeState,
    resetHistoryState,
    resetUiPreferences,
    saveEngine,
    teardownCollabSession,
  ]);

  const usesSelfContainedView =
    moduleKind === "java" ||
    moduleKind === "sql" ||
    moduleKind === "python" ||
    moduleKind === "blocks" ||
    moduleKind === "web" ||
    moduleKind === "automata";

  const launchSuggestions = launchSuggestionsRef.current;
  const missingAssignmentSuggestions =
    launchSuggestions !== null && ideRoutesEqual(launchSuggestions.route, route)
      ? launchSuggestions.suggestions
      : NO_ASSIGNMENT_SUGGESTIONS;
  const scrollToCourses = () => {
    document.getElementById(HOME_COURSES_SECTION_ID)?.scrollIntoView({ block: "start" });
  };
  const missingAssignmentPanel =
    principal !== null &&
    routeStatusNotice !== null &&
    missingAssignment !== null &&
    route.kind === "assignment" &&
    route.courseSlug === missingAssignment.course.slug &&
    route.assignmentSlug === missingAssignment.assignmentSlug ? (
      <MissingAssignmentPanel
        key={formatIdeRoute(route)}
        courseTitle={missingAssignment.course.title}
        assignmentSlug={missingAssignment.assignmentSlug}
        canCreate={canManageCourse(missingAssignment.course.role, principal.schoolRole)}
        suggestions={missingAssignmentSuggestions}
        checking={routeRetryPending}
        checkMessage={
          routeStatusNotice !== MISSING_ASSIGNMENT_NOTICE_DE
            ? routeStatusNotice
            : missingAssignment.recheckedAt !== null
              ? `Die Aufgabe ist noch nicht da (geprüft um ${missingAssignment.recheckedAt.toLocaleTimeString("de-DE")} Uhr).`
              : null
        }
        onRetry={handleRetryAssignmentRoute}
        onShowCourse={() => {
          navigateToRoute({ kind: "home" }, "push");
          scrollToCourses();
        }}
        onCreate={handleCreateMissingAssignment}
      />
    ) : null;
  const unusableLinkPanel =
    principal !== null && unusableLink !== null && unusableLinkCourse !== undefined ? (
      <UnusableLinkPanel
        courseTitle={unusableLinkCourse.title}
        canCreate={canManageCourse(unusableLinkCourse.role, principal.schoolRole)}
        shownSlug={unusableLink.shownSlug}
        onShowCourse={() => {
          setUnusableLink(null);
          scrollToCourses();
        }}
      />
    ) : null;

  /** Keeps the free workshop, which offers more than an exam does, out of sight until then. */
  const isTaskLoading =
    (route.kind === "assignment" || route.kind === "workspace") &&
    activeWorkspace === null &&
    routeStatusNotice === null;
  const showHomeStartView =
    !isTaskLoading &&
    !isNavigationLocked &&
    (route.kind === "home" ||
      ((route.kind === "assignment" || route.kind === "workspace") &&
        (principal === null ||
          (routeStatusNotice !== null && activeWorkspace === null))));
  const isWorkbenchVisible = !showHomeStartView && !isTaskLoading;

  const isActiveEditorReadOnly =
    activeWorkspace?.frozen === true ||
    activeFile?.readOnly === true ||
    editorCollabConfig?.role === "navigator";
  const saveState =
    activeWorkspace !== null
      ? readSaveState(
          saveEngine,
          activeWorkspace,
          // The session itself knows whether an attempt has failed.
          collabSession !== null ? "saved" : saveReport.state,
        )
      : saveReport.state;
  const hasOtherModal =
    bugModalOpen ||
    historyModalOpen ||
    projectSearchOpen ||
    practiceOpen ||
    resetDraftConfirmOpen ||
    pendingParsonsHandoff !== null ||
    pendingBlocksPythonHandoff !== null;
  // Waits behind another dialog, so that Escape and Tab only ever belong to one.
  const shownConflict =
    saveConflicts.isOpen && !hasOtherModal
      ? findOpenConflict(saveConflicts.list, saveEngine, activeWorkspace?.id)
      : undefined;
  const hasOpenModal = hasOtherModal || shownConflict !== undefined;
  const effectiveEditorFilePath =
    moduleKind === "web" && (activeFile === null || isStoredWebProject(source))
      ? webActiveFilePath
      : activeFilePath;

  const handleOpenProjectSearch = useCallback(() => {
    setProjectSearchOpen(true);
  }, []);

  // Global Mod-Shift-F shortcut for project-wide Search & Replace (#120).
  useEffect(() => {
    if (!isWorkbenchVisible || typeof document === "undefined") {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === "f"
      ) {
        event.preventDefault();
        setProjectSearchOpen(true);
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [isWorkbenchVisible]);

  // Abort any in-flight history requests on unmount (#125).
  useEffect(() => {
    return () => {
      historyListAbortRef.current?.abort();
      historyDetailAbortRef.current?.abort();
    };
  }, []);

  const handleManualSave = useCallback(async () => {
    if (activeWorkspace === null) {
      return;
    }
    // Late text of a finished exam can still be handed in.
    if (activeWorkspace.frozen && !saveEngine.hasRetryableDirtyChanges(activeWorkspace.id)) {
      return;
    }
    setSaveState("saving");
    await lookForOwnLogin(authClient);
    const result = await saveEngine.flushAll(activeWorkspace.id, { retryConflicts: true });
    if (activeWorkspaceIdRef.current !== activeWorkspace.id) {
      return;
    }
    setSaveState("saved");
    if (result.conflictFileIds.length > 0) {
      openSaveConflicts();
    }
  }, [activeWorkspace, authClient, openSaveConflicts, saveEngine]);

  /**
   * The person at the other tab is done, but text that could not be saved waits for its account,
   * unless the device is for everybody or is to be ready for the next person.
   */
  const followSignOut = async (isWipe: boolean) => {
    if (principal === null) {
      if (isWipe) {
        handleSharedWipe(true);
      } else {
        // The program stays, but a sign-in that is under way or could be tried again does not count.
        void authClient.endOwnSession();
        setRetrySignIn(null);
        launchSuggestionsRef.current = null;
        setUnusableLink(null);
      }
      return;
    }
    await Promise.race([
      saveEngine.flushAll().catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, LEAVE_SAVE_TIMEOUT_MS)),
    ]);
    if (loggingOutRef.current || authClient.getPrincipal()?.userId !== principal.userId) {
      // Signed out here in the meantime, and perhaps somebody else is signed in already.
      return;
    }
    const workspaceId = activeWorkspaceIdRef.current;
    if (isWipe || sharedDevice) {
      handleSharedWipe(true);
    } else if (
      hasPendingFreeDraft() ||
      (workspaceId !== null && hasTextToDecide(workspaceId))
    ) {
      void authClient.endOwnSession();
    } else {
      handleLogout(true);
    }
  };
  const sessionEnd = useAccountTabs({
    authClient,
    onResumed: () => {
      setAuthError(null);
      if (coursesError !== null) {
        void loadCourses();
      }
      setRouteRetryTick((tick) => tick + 1);
      void handleManualSave();
    },
    onSignedOut: (isWipe) => void followSignOut(isWipe),
    onLoginMessage: setAuthError,
  });
  const settleSaveConflict = saveConflicts.settle;
  const handleConflictSettled = useCallback(
    (conflict: SaveConflict) => {
      settleSaveConflict(conflict);
      setSaveState("saved");
    },
    [settleSaveConflict],
  );

  // Clear stale editorApiRef when leaving a text code workbench (#103, #111).
  useEffect(() => {
    if (!isWorkbenchVisible || !TEXT_CODE_MODULES.has(moduleKind)) {
      editorApiRef.current = null;
    }
  }, [isWorkbenchVisible, moduleKind]);

  // Track foreign focus (stdin, filename input, modals) so symbol bars never inject into code (#103, #111).
  useEffect(() => {
    if (typeof document === "undefined") {
      return;
    }
    const updateFocusState = () => {
      const active = document.activeElement;
      setHasForeignFocus(isForeignInputElement(active));
      if (moduleKind === "web" && active instanceof Element) {
        const cmContent = active.closest(".cm-content");
        const detected = extractWebActiveFilePathFromAriaLabel(
          cmContent?.getAttribute("aria-label"),
        );
        if (detected !== null) {
          setWebActiveFilePath(detected);
        }
      }
    };
    document.addEventListener("focusin", updateFocusState);
    document.addEventListener("focusout", updateFocusState);
    return () => {
      document.removeEventListener("focusin", updateFocusState);
      document.removeEventListener("focusout", updateFocusState);
    };
  }, [moduleKind]);

  // Keep cursor line visible above the virtual keyboard / symbol bar when software keyboard opens (#103).
  useEffect(() => {
    if (!viewport.isKeyboardOpen || !isWorkbenchVisible) {
      return;
    }
    const rafId = requestAnimationFrame(() => {
      scrollActiveEditorLineIntoView();
    });
    return () => {
      cancelAnimationFrame(rafId);
    };
  }, [isWorkbenchVisible, viewport.isKeyboardOpen, viewport.keyboardInsetPx]);

  const handleInsertEditorSymbol = useCallback(
    (text: string) => {
      if (
        !isWorkbenchVisible ||
        !TEXT_CODE_MODULES.has(moduleKind) ||
        isActiveEditorReadOnly ||
        hasOpenModal ||
        isForeignInputElement(typeof document !== "undefined" ? document.activeElement : null)
      ) {
        return;
      }
      const api = editorApiRef.current;
      if (api === null) {
        return;
      }
      api.insertText(text);
      api.focus();
      requestAnimationFrame(() => {
        scrollActiveEditorLineIntoView();
      });
    },
    [hasOpenModal, isActiveEditorReadOnly, isWorkbenchVisible, moduleKind],
  );

  // Report active editor context to native iPadOS CodeAccessoryBar & OideWebView (#111).
  useEffect(() => {
    if (!nativeHost.isAvailable()) {
      return;
    }
    nativeHost.setEditorContext(
      buildNativeEditorContext({
        isWorkbenchVisible,
        moduleKind,
        readOnly: isActiveEditorReadOnly,
        inExam: hasActiveExamSession,
        filePath: effectiveEditorFilePath,
        canRunTests: canServerGrade,
        tabSize: editorTabSize,
        hasOpenModal,
        hasForeignFocus,
      }),
    );
  }, [
    canServerGrade,
    editorTabSize,
    effectiveEditorFilePath,
    hasActiveExamSession,
    hasForeignFocus,
    hasOpenModal,
    isActiveEditorReadOnly,
    isWorkbenchVisible,
    moduleKind,
    nativeHost,
  ]);

  // Receive native CodeAccessoryBar insertions and UIKeyCommand shortcuts (#111).
  useEffect(() => {
    if (!nativeHost.isAvailable()) {
      return;
    }
    const unsubInsert = nativeHost.onInsertText((text) => {
      handleInsertEditorSymbol(text);
    });

    const dispatchEditorKey = (init: KeyboardEventInit) => {
      if (typeof document === "undefined") {
        return;
      }
      const cmContent = document.querySelector<HTMLElement>(".cm-editor .cm-content");
      if (cmContent === null) {
        return;
      }
      cmContent.focus();
      cmContent.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          ...init,
        }),
      );
    };

    const unsubCommand = nativeHost.onCommand((event: NativeCommandEvent) => {
      const cmd = event.command;
      const canEdit =
        isWorkbenchVisible &&
        TEXT_CODE_MODULES.has(moduleKind) &&
        !isActiveEditorReadOnly &&
        !hasOpenModal &&
        !isForeignInputElement(typeof document !== "undefined" ? document.activeElement : null);

      switch (cmd) {
        case "save":
          void handleManualSave();
          break;
        case "run":
          if (!isWorkbenchVisible) {
            break;
          }
          if (!usesSelfContainedView) {
            handleRun();
          } else if (typeof document !== "undefined") {
            const pane = document.querySelector<HTMLElement>(".oide-workspace-pane");
            pane?.dispatchEvent(
              new KeyboardEvent("keydown", {
                key: "Enter",
                metaKey: true,
                bubbles: true,
                cancelable: true,
              }),
            );
          }
          break;
        case "runTests":
          if (isWorkbenchVisible && canServerGrade && !gradeBusy) {
            void handleServerGrade();
          }
          break;
        case "stop":
          if (isWorkbenchVisible && typeof document !== "undefined") {
            const buttons = document.querySelectorAll<HTMLButtonElement>(
              ".oide-workspace-pane button:not(:disabled)",
            );
            for (const btn of buttons) {
              const label = `${btn.getAttribute("aria-label") ?? ""} ${btn.textContent ?? ""}`;
              if (/\bStopp\b/i.test(label)) {
                btn.click();
                break;
              }
            }
          }
          break;
        case "commandPalette":
          if (isWorkbenchVisible && typeof document !== "undefined") {
            document.dispatchEvent(
              new KeyboardEvent("keydown", {
                key: "k",
                metaKey: true,
                bubbles: true,
                cancelable: true,
              }),
            );
          }
          break;
        case "reportBug":
          if (isWorkbenchVisible) {
            setBugModalOpen(true);
          }
          break;
        case "find":
          if (isWorkbenchVisible && TEXT_CODE_MODULES.has(moduleKind)) {
            dispatchEditorKey({ key: "f", metaKey: true });
          }
          break;
        case "toggleComment":
          if (canEdit) {
            dispatchEditorKey({ key: "/", metaKey: true });
          }
          break;
        case "indent":
          if (canEdit) {
            // Delegate Tab to CodeMirror's indentWithTab so multi-line selections indent
            // without deleting selected text and respect the configured tabSizeCompartment.
            dispatchEditorKey({ key: "Tab" });
          }
          break;
        case "outdent":
          if (canEdit) {
            dispatchEditorKey({ key: "Tab", shiftKey: true });
          }
          break;
        case "undo":
          if (canEdit) {
            dispatchEditorKey({ key: "z", metaKey: true });
          }
          break;
        case "redo":
          if (canEdit) {
            dispatchEditorKey({ key: "z", metaKey: true, shiftKey: true });
          }
          break;
        case "dismissKeyboard":
          if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
            document.activeElement.blur();
          }
          break;
        default:
          break;
      }
    });

    return () => {
      unsubInsert();
      unsubCommand();
    };
  }, [
    canServerGrade,
    gradeBusy,
    handleInsertEditorSymbol,
    handleManualSave,
    handleRun,
    handleServerGrade,
    hasOpenModal,
    isActiveEditorReadOnly,
    isWorkbenchVisible,
    moduleKind,
    nativeHost,
    usesSelfContainedView,
  ]);

  const toolbarActions: readonly WorkbenchToolbarAction[] = useMemo(
    () => [
      ...(!isNavigationLocked
        ? [
            {
              id: "home",
              labelDe: "Startseite",
              priority: "secondary" as const,
              onClick: () => navigateToRoute({ kind: "home" }, "push"),
            },
          ]
        : []),
      ...(!usesSelfContainedView
        ? [
            {
              id: "run",
              labelDe:
                moduleKind === "struktogramm"
                  ? "Aktualisieren"
                  : "Ausführen",
              ...(moduleKind === "struktogramm" ? { ariaLabel: "Struktur aktualisieren" } : {}),
              icon: <PlayIcon size={14} />,
              variant: "primary" as const,
              priority: "primary" as const,
              onClick: handleRun,
            },
          ]
        : []),
      ...(canServerGrade
        ? [
            {
              id: "server-grade",
              labelDe: gradeBusy ? "Prüft…" : "Prüfen",
              icon: <CheckIcon size={14} />,
              variant: "primary" as const,
              priority: "primary" as const,
              disabled: gradeBusy,
              onClick: () => void handleServerGrade(),
            },
          ]
        : []),
      {
        id: "beamer-opt-out",
        labelDe: beamerOptOut ? "Beamer-Schutz aktiv" : "Beamer-Schutz",
        icon: beamerOptOut ? <EyeOffIcon size={15} /> : <EyeIcon size={15} />,
        priority: "secondary",
        pressed: beamerOptOut,
        disabled: isWatching,
        onClick: handleToggleBeamerOptOut,
      },
      {
        id: "help-hand",
        labelDe: HELP_HAND_LABELS_DE[helpHand.status],
        icon: <HandIcon size={15} />,
        priority: "secondary",
        pressed: helpHand.status === "open" || helpHand.status === "claimed",
        onClick: () => setHelpPanelOpen((prev) => !prev),
      },
      {
        id: "glossary",
        labelDe: "Glossar (DaZ)",
        icon: <BookIcon size={15} />,
        priority: "secondary",
        pressed: glossaryOpen,
        onClick: () => setGlossaryOpen((prev) => !prev),
      },
      ...(!isExamMode
        ? [
            {
              id: "pair-programming",
              labelDe:
                collabSession !== null
                  ? "Partnerarbeit verlassen"
                  : collabBusy
                    ? "Partnerarbeit startet…"
                    : "Partnerarbeit starten / beitreten",
              priority: "overflow" as const,
              disabled: collabBusy || (collabSession === null && !canUseCollab),
              onClick: () => {
                if (collabSession !== null) {
                  handleLeaveCollab();
                } else {
                  void handleJoinCollab();
                }
              },
            },
          ]
        : []),
      ...(activeWorkspace === null && !isExamMode
        ? [
            {
              id: "reset-free-draft",
              labelDe: "Auf Vorlage zurücksetzen",
              priority: "overflow" as const,
              onClick: () => handleResetFreeWorkshopDraft(false),
            },
          ]
        : []),
      {
        id: "history",
        labelDe: "Verlauf / Snapshots",
        icon: <HistoryIcon size={15} />,
        priority: "overflow",
        disabled: activeWorkspace === null,
        onClick: () => void handleOpenHistory(),
      },
      {
        id: "snapshot",
        labelDe: "Snapshot speichern",
        icon: <HistoryIcon size={15} />,
        priority: "overflow",
        disabled: activeWorkspace === null || isWatching,
        onClick: () => void handleCreateSnapshot(),
      },
    ],
    [
      activeWorkspace,
      beamerOptOut,
      canServerGrade,
      canUseCollab,
      collabBusy,
      collabSession,
      glossaryOpen,
      gradeBusy,
      handleCreateSnapshot,
      handleJoinCollab,
      handleLeaveCollab,
      handleOpenHistory,
      handleResetFreeWorkshopDraft,
      handleRun,
      handleServerGrade,
      handleToggleBeamerOptOut,
      helpHand.status,
      isExamMode,
      isNavigationLocked,
      isWatching,
      moduleKind,
      navigateToRoute,
      usesSelfContainedView,
    ],
  );

  const executeParsonsHandoff = useCallback(
    async (code: string, mode: "add_file" | "replace") => {
      if (isPracticeHidden || parsonsHandoffInFlightRef.current) {
        return;
      }
      parsonsHandoffInFlightRef.current = true;
      try {
        // Preserve current course workspace completely untouched (#98):
        // await authoritative flush BEFORE detaching/resetting SaveEngine, NEVER call handleContentChange.
        if (activeWorkspace !== null) {
          const wsIdToFlush = activeWorkspace.id;
          const wsTitle = activeWorkspace.title;
          const returnRoute = routeRef.current;

          let flushResult: Awaited<ReturnType<SaveEngine["flushAll"]>>;
          try {
            flushResult = await saveEngine.flushAll(wsIdToFlush);
          } catch {
            flushResult = {
              ok: false,
              failedFileIds: [activeFileIdRef.current ?? "unknown"],
              conflictFileIds: [],
              frozenFileIds: [],
            };
          }

          if (activeWorkspaceIdRef.current !== wsIdToFlush) {
            return;
          }

          if (!flushResult.ok || saveEngine.hasPendingOrFailedChanges(wsIdToFlush)) {
            // Keep pending edits intact in SaveEngine; abort handoff instead of losing changes.
            setPendingParsonsHandoff(null);
            setRouteStatusNotice(
              "Änderungen in der Kursaufgabe konnten noch nicht gespeichert werden — Parsons-Übernahme abgebrochen, deine Kursdatei bleibt erhalten.",
            );
            setConsoleOutput(
              "[Parsons] Übernahme abgebrochen: offene Änderungen der Kursdatei konnten noch nicht gespeichert werden.",
            );
            return;
          }

          setParsonsReturnContext({
            route: returnRoute,
            title: wsTitle,
          });
          activeWorkspaceIdRef.current = null;
          saveEngine.resetFiles(wsIdToFlush);
          setActiveWorkspace(null);
          changeWorkspaceFiles(() => []);
          setActiveFileId(null);
          resetGradeState();
          setSaveState("idle");
        }

        resetHistoryState();
        setProjectSearchOpen(false);
        setPinnedTaskStepId(null);
        const nextDraft = prepareParsonsJavaDraft(
          freeDraftsRef.current.get("java"),
          code,
          mode,
        );
        freeDraftsRef.current.set("java", nextDraft);
        setFreeDraftRevision((rev) => rev + 1);
        setPendingParsonsHandoff(null);

        appliedRouteKeyRef.current = "workshop:java";
        setModuleKind("java");
        setGuestJavaFiles(nextDraft.files);
        setActiveFilePath(nextDraft.activeFilePath);
        setSource(nextDraft.source);
        setBeamerOptOut(false);
        setPracticeOpen(false);
        navigateToRoute({ kind: "workshop", moduleKind: "java" }, "push");
        setConsoleOutput(
          `[Parsons] Gelöste Methode als freie Datei „${nextDraft.activeFilePath}“ geöffnet (Kursdatei bleibt unverändert).`,
        );
      } finally {
        parsonsHandoffInFlightRef.current = false;
      }
    },
    [
      activeWorkspace,
      isPracticeHidden,
      navigateToRoute,
      resetGradeState,
      resetHistoryState,
      saveEngine,
    ],
  );

  // Keep a course- and user-scoped assignment cache for the open Blocks workspace so switching
  // the drawer's `selectedCourseId` or deep-linking `/app/workspace/:id` never hides its
  // `continueFromSlug` target and never leaks across account switches.
  useEffect(() => {
    const targetCourseId =
      activeWorkspace?.moduleKind === "blocks" ? activeWorkspace.courseId : undefined;
    const currentUserId = principal?.userId;
    if (
      currentUserId === undefined ||
      currentUserId.length === 0 ||
      loggingOutRef.current ||
      !canBlocksHandoffToPython ||
      targetCourseId === undefined ||
      targetCourseId.length === 0
    ) {
      if (currentUserId === undefined || currentUserId.length === 0) {
        workspaceCourseAssignAbortRef.current?.abort();
        workspaceCourseAssignSeqRef.current += 1;
        setWorkspaceCourseAssignments(null);
      }
      return;
    }
    if (selectedCourseId === targetCourseId && assignments.length > 0) {
      setWorkspaceCourseAssignments((prev) =>
        prev !== null &&
        prev.userId === currentUserId &&
        prev.courseId === targetCourseId &&
        prev.assignments === assignments
          ? prev
          : { userId: currentUserId, courseId: targetCourseId, assignments },
      );
      return;
    }
    if (
      workspaceCourseAssignments?.userId === currentUserId &&
      workspaceCourseAssignments.courseId === targetCourseId
    ) {
      return;
    }
    workspaceCourseAssignAbortRef.current?.abort();
    const controller = new AbortController();
    workspaceCourseAssignAbortRef.current = controller;
    const seq = ++workspaceCourseAssignSeqRef.current;
    void (async () => {
      try {
        const res = await apiFetch(
          `${OIDE_API_PREFIX}/courses/${encodeURIComponent(targetCourseId)}/assignments`,
          { signal: controller.signal },
        );
        if (
          seq !== workspaceCourseAssignSeqRef.current ||
          loggingOutRef.current ||
          lastPrincipalUserIdRef.current !== currentUserId ||
          !res.ok
        ) {
          return;
        }
        const list = (await res.json()) as AssignmentSummary[];
        if (
          seq === workspaceCourseAssignSeqRef.current &&
          !loggingOutRef.current &&
          lastPrincipalUserIdRef.current === currentUserId
        ) {
          setWorkspaceCourseAssignments({
            userId: currentUserId,
            courseId: targetCourseId,
            assignments: list,
          });
        }
      } catch {
        // Offline or aborted: keep current cache; free-draft fallback remains available.
      }
    })();
    return () => {
      controller.abort();
    };
  }, [
    activeWorkspace?.courseId,
    activeWorkspace?.moduleKind,
    apiFetch,
    assignments,
    canBlocksHandoffToPython,
    principal?.userId,
    selectedCourseId,
    workspaceCourseAssignments?.courseId,
    workspaceCourseAssignments?.userId,
  ]);

  const activeBlocksCourseAssignments = useMemo(
    () =>
      resolveActiveCourseAssignments(
        principal?.userId,
        activeWorkspace?.courseId,
        workspaceCourseAssignments,
        selectedCourseId,
        assignments,
      ),
    [
      activeWorkspace?.courseId,
      assignments,
      principal?.userId,
      selectedCourseId,
      workspaceCourseAssignments,
    ],
  );

  const pythonFollowUpAssignment = useMemo(
    () =>
      canBlocksHandoffToPython
        ? findPythonContinueFromAssignment(activeBlocksCourseAssignments, activeWorkspace?.assignmentId)
        : undefined,
    [activeBlocksCourseAssignments, activeWorkspace?.assignmentId, canBlocksHandoffToPython],
  );

  const applyBlocksPythonFreeDraft = useCallback(
    async (bundle: BlocksPythonHandoffBundle, fallbackReasonDe?: string): Promise<void> => {
      if (!canBlocksHandoffToPython) {
        return;
      }
      const returnRoute = routeRef.current;
      const wasCourseAssignment = activeWorkspace !== null;
      const returnTitle = activeWorkspace?.title ?? bundle.titleDe;

      // Preserve current course workspace completely untouched (#98 / #161):
      // await authoritative flush BEFORE detaching SaveEngine, NEVER mutate the Blocks file.
      if (activeWorkspace !== null) {
        const wsIdToFlush = activeWorkspace.id;
        let flushResult: Awaited<ReturnType<SaveEngine["flushAll"]>>;
        try {
          flushResult = await saveEngine.flushAll(wsIdToFlush);
        } catch {
          flushResult = {
            ok: false,
            failedFileIds: [activeFileIdRef.current ?? "unknown"],
            conflictFileIds: [],
            frozenFileIds: [],
          };
        }
        if (activeWorkspaceIdRef.current !== wsIdToFlush) {
          return;
        }
        if (!flushResult.ok || saveEngine.hasPendingOrFailedChanges(wsIdToFlush)) {
          setPendingBlocksPythonHandoff(null);
          setRouteStatusNotice(
            "Änderungen im Blockprogramm konnten noch nicht gespeichert werden — Übergabe an Python abgebrochen, dein Blockprogramm bleibt erhalten.",
          );
          setConsoleOutput(
            "[Blöcke → Python] Übergabe abgebrochen: offene Änderungen konnten noch nicht gespeichert werden.",
          );
          return;
        }
        activeWorkspaceIdRef.current = null;
        saveEngine.resetFiles(wsIdToFlush);
        setActiveWorkspace(null);
        changeWorkspaceFiles(() => []);
        setActiveFileId(null);
        resetGradeState();
        setSaveState("idle");
      }

      resetHistoryState();
      setProjectSearchOpen(false);
      setPinnedTaskStepId(null);
      setParsonsReturnContext(null);
      const nextDraft = prepareBlocksPythonDraft(bundle);
      freeDraftsRef.current.set("python", nextDraft);
      setGuestPythonDataFiles(nextDraft.dataFiles ?? {});
      setFreeDraftRevision((rev) => rev + 1);
      setProjectReplacements((count) => count + 1);
      setPendingBlocksPythonHandoff(null);

      const openedWarningDe =
        fallbackReasonDe !== undefined
          ? formatBlocksFollowUpFallbackNoticeDe(fallbackReasonDe, "opened_free_draft")
          : undefined;
      setBlocksReturnContext({
        route: returnRoute,
        title: returnTitle,
        isCourseAssignment: wasCourseAssignment,
        targetWorkspaceId: null,
        ...(openedWarningDe !== undefined ? { warningDe: openedWarningDe } : {}),
      });
      appliedRouteKeyRef.current = "workshop:python";
      setModuleKind("python");
      setActiveFilePath(nextDraft.activeFilePath);
      sourceRef.current = nextDraft.source;
      setSource(nextDraft.source);
      setBeamerOptOut(false);
      showRoute({ kind: "workshop", moduleKind: "python" }, "push");
      const fileSummary = bundle.files.map((f) => f.path).join(" + ");
      setConsoleOutput(
        openedWarningDe !== undefined
          ? `[Blöcke → Python] ${openedWarningDe} (${fileSummary})`
          : `[Blöcke → Python] Eigenständiger Python-Entwurf (${fileSummary}) geöffnet — dein Blockoriginal bleibt unverändert.`,
      );
    },
    [
      activeWorkspace,
      canBlocksHandoffToPython,
      changeWorkspaceFiles,
      resetGradeState,
      resetHistoryState,
      saveEngine,
      setSaveState,
      showRoute,
    ],
  );

  const applyBlocksPythonToFollowUpWorkspace = useCallback(
    async (
      bundle: BlocksPythonHandoffBundle,
      followUp: AssignmentSummary,
      course: CourseSummary,
      openedWorkspace: WorkspaceDetail,
      expectedSourceWorkspaceId: string | null,
      unsaved: readonly UnsavedText[] = [],
    ): Promise<ExecuteBlocksFollowUpHandoffResult> => {
      if (!canBlocksHandoffToPython) {
        return { ok: false, reason: "stale" };
      }
      const returnRoute = routeRef.current;
      const returnTitle = activeWorkspace?.title ?? bundle.titleDe;

      return executeBlocksFollowUpHandoff({
        bundle,
        followUp,
        course,
        openedWorkspace,
        unsaved,
        returnRoute,
        returnTitle,
        isStillCurrent: () => activeWorkspaceIdRef.current === expectedSourceWorkspaceId,
        createLevelFile: async (workspaceId, content) => {
          const createRes = await apiFetch(
            `${OIDE_API_PREFIX}/workspaces/${encodeURIComponent(workspaceId)}/files`,
            {
              method: "POST",
              body: JSON.stringify({
                path: "level.grid.json",
                content,
              }),
            },
          );
          if (!createRes.ok) {
            return undefined;
          }
          const created = (await createRes.json()) as WorkspaceFileMutationResponse;
          return created.file;
        },
        onAppliedRouteKey: (routeKey) => {
          appliedRouteKeyRef.current = routeKey;
          setPendingBlocksPythonHandoff(null);
          resetGradeState();
        },
        onLoadedWorkspace: (ws, statusMessage, preferredPath, remainingUnsaved) => {
          applyLoadedWorkspace(ws, statusMessage, preferredPath, remainingUnsaved);
        },
        onSetReturnContext: setBlocksReturnContext,
        onWriteTransferredFiles: (wsId, entryPyFile, editableLevelFile, mainPy, levelJson) => {
          changeWorkspaceFiles((files) =>
            files.map((f) => {
              if (f.id === entryPyFile.id) {
                return { ...f, content: mainPy };
              }
              if (
                editableLevelFile !== undefined &&
                levelJson !== undefined &&
                f.id === editableLevelFile.id
              ) {
                return { ...f, content: levelJson };
              }
              return f;
            }),
          );
          sourceRef.current = mainPy;
          setSource(mainPy);
          setSaveState("saving");
          saveEngine.markDirty(wsId, entryPyFile.id, mainPy);
          if (editableLevelFile !== undefined && levelJson !== undefined) {
            saveEngine.markDirty(wsId, editableLevelFile.id, levelJson);
          }
        },
        onFlushWorkspace: (wsId) => saveEngine.flushAll(wsId),
        onShowRoute: showRoute,
      });
    },
    [
      activeWorkspace?.title,
      apiFetch,
      applyLoadedWorkspace,
      canBlocksHandoffToPython,
      changeWorkspaceFiles,
      resetGradeState,
      saveEngine,
      setSaveState,
      showRoute,
    ],
  );

  const confirmPendingBlocksPythonHandoff = useCallback(
    async (action: "free_draft" | "followup") => {
      if (
        !canBlocksHandoffToPython ||
        blocksPythonHandoffInFlightRef.current ||
        pendingBlocksPythonHandoff === null
      ) {
        return;
      }
      const pending = pendingBlocksPythonHandoff;
      if (pending.sourceWorkspaceId !== activeWorkspaceIdRef.current) {
        setPendingBlocksPythonHandoff(null);
        return;
      }

      const resolution = resolvePendingBlocksPythonHandoffAction(
        pending.reason,
        action,
        freeDraftsRef.current.get("python")?.dirty === true,
      );
      if (resolution.kind === "prompt_free_draft_dirty") {
        setPendingBlocksPythonHandoff({
          bundle: pending.bundle,
          reason: "free_draft_dirty",
          sourceWorkspaceId: pending.sourceWorkspaceId,
          ...(pending.fallbackReasonDe !== undefined
            ? { fallbackReasonDe: pending.fallbackReasonDe }
            : {}),
        });
        return;
      }

      blocksPythonHandoffInFlightRef.current = true;
      try {
        if (resolution.kind === "run_free_draft") {
          await applyBlocksPythonFreeDraft(pending.bundle, pending.fallbackReasonDe);
          return;
        }
        if (
          pending.followUpAssignment !== undefined &&
          pending.followUpCourse !== undefined &&
          pending.followUpWorkspace !== undefined
        ) {
          // Flush any pending Blocks edits before applyLoadedWorkspace resets SaveEngine (#161).
          if (pending.sourceWorkspaceId !== null) {
            let flushResult: Awaited<ReturnType<SaveEngine["flushAll"]>>;
            try {
              flushResult = await saveEngine.flushAll(pending.sourceWorkspaceId);
            } catch {
              flushResult = {
                ok: false,
                failedFileIds: [activeFileIdRef.current ?? "unknown"],
                conflictFileIds: [],
                frozenFileIds: [],
              };
            }
            if (activeWorkspaceIdRef.current !== pending.sourceWorkspaceId) {
              setPendingBlocksPythonHandoff(null);
              return;
            }
            if (!flushResult.ok || saveEngine.hasPendingOrFailedChanges(pending.sourceWorkspaceId)) {
              setPendingBlocksPythonHandoff(null);
              setRouteStatusNotice(
                "Änderungen im Blockprogramm konnten noch nicht gespeichert werden — Übergabe an Python abgebrochen, dein Blockprogramm bleibt erhalten.",
              );
              return;
            }
          }
          const result = await applyBlocksPythonToFollowUpWorkspace(
            pending.bundle,
            pending.followUpAssignment,
            pending.followUpCourse,
            pending.followUpWorkspace,
            pending.sourceWorkspaceId,
            pending.followUpUnsaved ?? [],
          );
          if (!result.ok && result.reason === "no_editable_python_file") {
            const fallbackReasonDe = formatBlocksFollowUpFallbackReasonDe(
              pending.followUpAssignment.title,
              "no_editable_python_file",
            );
            setPendingBlocksPythonHandoff(null);
            if (freeDraftsRef.current.get("python")?.dirty === true) {
              setPendingBlocksPythonHandoff({
                bundle: pending.bundle,
                reason: "free_draft_dirty",
                sourceWorkspaceId: pending.sourceWorkspaceId,
                fallbackReasonDe,
              });
              return;
            }
            await applyBlocksPythonFreeDraft(pending.bundle, fallbackReasonDe);
          }
        }
      } finally {
        blocksPythonHandoffInFlightRef.current = false;
      }
    },
    [
      applyBlocksPythonFreeDraft,
      applyBlocksPythonToFollowUpWorkspace,
      canBlocksHandoffToPython,
      pendingBlocksPythonHandoff,
      saveEngine,
    ],
  );

  const handleBlocksToPythonHandoff = useCallback(
    async (bundle: BlocksPythonHandoffBundle) => {
      if (!canBlocksHandoffToPython || blocksPythonHandoffInFlightRef.current) {
        return;
      }
      blocksPythonHandoffInFlightRef.current = true;
      let fallbackReasonDe: string | undefined;
      try {
        // Server mode with a matching `continueFromSlug` Python follow-up assignment:
        if (activeWorkspace !== null && pythonFollowUpAssignment !== undefined) {
          const resolvedCourse = resolveFollowUpCourse(courses, pythonFollowUpAssignment);
          if (!resolvedCourse.ok) {
            fallbackReasonDe = resolvedCourse.fallbackReasonDe;
          } else {
            const { course } = resolvedCourse;
            const wsIdToFlush = activeWorkspace.id;
            let flushResult: Awaited<ReturnType<SaveEngine["flushAll"]>>;
            try {
              flushResult = await saveEngine.flushAll(wsIdToFlush);
            } catch {
              flushResult = {
                ok: false,
                failedFileIds: [activeFileIdRef.current ?? "unknown"],
                conflictFileIds: [],
                frozenFileIds: [],
              };
            }
            if (activeWorkspaceIdRef.current !== wsIdToFlush) {
              return;
            }
            if (!flushResult.ok || saveEngine.hasPendingOrFailedChanges(wsIdToFlush)) {
              setRouteStatusNotice(
                "Änderungen im Blockprogramm konnten noch nicht gespeichert werden — Übergabe an Python abgebrochen, dein Blockprogramm bleibt erhalten.",
              );
              return;
            }
            try {
              const openRes = await apiFetch(
                `${OIDE_API_PREFIX}/assignments/${encodeURIComponent(pythonFollowUpAssignment.id)}/open`,
                { method: "POST" },
              );
              if (activeWorkspaceIdRef.current !== wsIdToFlush) {
                return;
              }
              if (!openRes.ok) {
                fallbackReasonDe = formatBlocksFollowUpFallbackReasonDe(
                  pythonFollowUpAssignment.title,
                  "open_failed",
                );
              } else {
                const followUpWs = (await openRes.json()) as WorkspaceDetail;
                if (activeWorkspaceIdRef.current !== wsIdToFlush) {
                  return;
                }
                const unsaved = await readUnsavedText(dirtyJournal, followUpWs);
                if (activeWorkspaceIdRef.current !== wsIdToFlush) {
                  return;
                }
                if (followUpWs.frozen) {
                  fallbackReasonDe = formatBlocksFollowUpFallbackReasonDe(
                    pythonFollowUpAssignment.title,
                    "frozen",
                  );
                } else {
                  const entryPyFile = findEditablePythonEntryFile(followUpWs.files);
                  if (entryPyFile === undefined) {
                    fallbackReasonDe = formatBlocksFollowUpFallbackReasonDe(
                      pythonFollowUpAssignment.title,
                      "no_editable_python_file",
                    );
                  } else {
                    const alreadyEdited = isFollowUpWorkspaceAlreadyEdited(
                      followUpWs.files,
                      entryPyFile,
                      bundle,
                      unsaved,
                    );
                    if (alreadyEdited) {
                      setPendingBlocksPythonHandoff({
                        bundle,
                        reason: "followup_modified",
                        sourceWorkspaceId: wsIdToFlush,
                        followUpAssignment: pythonFollowUpAssignment,
                        followUpCourse: course,
                        followUpWorkspace: followUpWs,
                        followUpUnsaved: unsaved,
                      });
                      return;
                    }
                    const result = await applyBlocksPythonToFollowUpWorkspace(
                      bundle,
                      pythonFollowUpAssignment,
                      course,
                      followUpWs,
                      wsIdToFlush,
                      unsaved,
                    );
                    if (result.ok || result.reason === "stale") {
                      return;
                    }
                    fallbackReasonDe = formatBlocksFollowUpFallbackReasonDe(
                      pythonFollowUpAssignment.title,
                      "no_editable_python_file",
                    );
                  }
                }
              }
            } catch {
              if (activeWorkspaceIdRef.current !== wsIdToFlush) {
                return;
              }
              fallbackReasonDe = formatBlocksFollowUpFallbackReasonDe(
                pythonFollowUpAssignment.title,
                "network_error",
              );
            }
          }
        }

        // Static / serverless / free-draft path: check for an existing dirty free Python draft.
        const existingPythonDraft = freeDraftsRef.current.get("python");
        if (existingPythonDraft?.dirty === true) {
          setPendingBlocksPythonHandoff({
            bundle,
            reason: "free_draft_dirty",
            sourceWorkspaceId: activeWorkspaceIdRef.current,
            ...(fallbackReasonDe !== undefined ? { fallbackReasonDe } : {}),
          });
          return;
        }
        await applyBlocksPythonFreeDraft(bundle, fallbackReasonDe);
      } finally {
        blocksPythonHandoffInFlightRef.current = false;
      }
    },
    [
      activeWorkspace,
      apiFetch,
      applyBlocksPythonFreeDraft,
      applyBlocksPythonToFollowUpWorkspace,
      canBlocksHandoffToPython,
      courses,
      dirtyJournal,
      pythonFollowUpAssignment,
      saveEngine,
    ],
  );

  const practiceInspectorTab: WorkbenchInspectorTab = useMemo(
    () => ({
      id: "practice",
      labelDe: "Üben (PRIMM & Parsons)",
      shortLabelDe: "Üben",
      render: () => {
        const isCourseAssignment = activeWorkspace?.assignmentId !== undefined;
        const courseHints =
          isCourseAssignment && workspaceHelp.hints !== undefined ? (
            <WorkspaceHintsSection key={activeWorkspace.id} hints={workspaceHelp.hints} />
          ) : null;
        if (practiceCatalog === null) {
          if (practiceCatalogError !== null) {
            return (
              <div class="oide-stack" style={{ gap: "14px" }}>
                {courseHints}
                <div
                  role="alert"
                  class="oide-card"
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: "10px",
                    borderColor: "var(--oide-danger)",
                    background: "var(--oide-danger-soft)",
                  }}
                >
                  <strong style={{ fontSize: "0.92rem" }}>
                    Übungsmodul konnte nicht geladen werden
                  </strong>
                  <p style={{ margin: 0, fontSize: "0.85rem" }}>
                    {practiceCatalogError}
                  </p>
                  <div>
                    <button
                      type="button"
                      class="oide-btn oide-btn--compact"
                      onClick={() => setPracticeCatalogRetryTick((tick) => tick + 1)}
                    >
                      Erneut versuchen
                    </button>
                  </div>
                </div>
              </div>
            );
          }
          return (
            <div class="oide-stack" style={{ gap: "10px" }}>
              {courseHints}
              <p style={{ margin: 0, fontSize: "0.9rem", color: "var(--oide-fg-muted)" }}>
                Übungsmodul wird geladen…
              </p>
            </div>
          );
        }

        const entry = practiceCatalog.getWorkshopPracticeEntry(moduleKind, profile);
        const profileLabels = practiceCatalog.PROFILE_PRACTICE_LABELS[profile];
        const hasLockedPrediction =
          primmSavedPrediction !== null && primmSavedPrediction.trim().length > 0;
        const effectiveHasPrediction =
          hasLockedPrediction || primmPrediction.trim().length > 0;
        const observedText = consoleOutput.trim();

        return (
          <div class="oide-stack" style={{ gap: "14px" }}>
            {activeWorkspace !== null ? (
              <section
                aria-label="Kursaufgabe hat Vorrang"
                class="oide-card"
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "6px",
                  background: "var(--oide-accent-soft)",
                  borderColor: "var(--oide-border-strong)",
                }}
              >
                <strong style={{ fontSize: "0.92rem" }}>
                  Aktive Kursaufgabe: {activeWorkspace.title}
                </strong>
                <p style={{ margin: 0, fontSize: "0.84rem", color: "var(--oide-fg-muted)" }}>
                  Die Aufgabenstellung im Tab „Aufgabe“ hat Vorrang.{" "}
                  {courseHints === null
                    ? "Für diese Kursaufgabe ist kein eigenes Zusatzmaterial hinterlegt — du"
                    : "Du"}{" "}
                  kannst hier eine Vorhersage zu deinem Programm festhalten oder die
                  Einstiegsübung für {entry.workshopLabelDe} nutzen.
                  Deine Kursdatei bleibt unverändert zugänglich.
                </p>
              </section>
            ) : null}

            {courseHints}

            <section
              aria-label="PRIMM-Übung"
              class="oide-card"
              style={{
                display: "flex",
                flexDirection: "column",
                gap: "10px",
                background: "var(--oide-surface)",
              }}
            >
              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "6px",
                }}
              >
                <h3 style={{ margin: 0, fontSize: "1rem" }}>{entry.primmHeadingDe}</h3>
                <span
                  style={{
                    padding: "2px 8px",
                    borderRadius: "999px",
                    background: "var(--oide-surface-subtle)",
                    color: "var(--oide-fg-muted)",
                    fontSize: "0.75rem",
                    fontWeight: 600,
                  }}
                >
                  {entry.workshopLabelDe} · {profileLabels.badgeDe}
                </span>
              </div>

              <p style={{ margin: 0, fontSize: "0.82rem", color: "var(--oide-fg-muted)" }}>
                {profileLabels.extensionHintDe}
              </p>

              <PrimmPhaseStepper
                phase={primmPhase}
                predictBeforeRun={true}
                hasPrediction={effectiveHasPrediction}
                onPhaseChange={setPrimmPhase}
              />

              <label style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                <span style={{ fontSize: "0.85rem", fontWeight: 600 }}>
                  Vorhersage (Predict): <SafeInlineMarkdown markdown={entry.predictQuestionDe} />
                </span>
                <input
                  type="text"
                  placeholder={entry.predictPlaceholderDe}
                  value={primmPrediction}
                  onInput={(e) => setPrimmPrediction(e.currentTarget.value)}
                  class="oide-toolbar-input"
                  style={{ minHeight: "var(--oide-touch-min, 44px)", padding: "0 10px" }}
                />
              </label>

              <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center" }}>
                <button
                  type="button"
                  class="oide-btn oide-btn--primary oide-btn--compact"
                  disabled={primmPrediction.trim().length === 0}
                  onClick={() => {
                    const locked = primmPrediction.trim();
                    if (locked.length === 0) {
                      return;
                    }
                    setPrimmSavedPrediction(locked);
                    if (primmPhase === "predict") {
                      setPrimmPhase("run");
                    }
                  }}
                >
                  Vorhersage festhalten
                </button>
                {hasLockedPrediction ? (
                  <button
                    type="button"
                    class="oide-btn oide-btn--compact"
                    onClick={() => {
                      setPrimmSavedPrediction(null);
                      setPrimmSelfCheckOpen(false);
                      setPrimmPhase("predict");
                    }}
                  >
                    Vorhersage ändern
                  </button>
                ) : null}
              </div>

              {hasLockedPrediction ? (
                <div
                  aria-label="Vergleich Vorhersage und Ergebnis"
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fit, minmax(min(220px, 100%), 1fr))",
                    gap: "10px",
                    paddingTop: "4px",
                  }}
                >
                  <div
                    style={{
                      padding: "10px 12px",
                      borderRadius: "var(--oide-radius-sm)",
                      border: "1px solid var(--oide-border)",
                      background: "var(--oide-surface-raised)",
                      display: "flex",
                      flexDirection: "column",
                      gap: "4px",
                    }}
                  >
                    <strong style={{ fontSize: "0.82rem" }}>Deine Vorhersage</strong>
                    <p style={{ margin: 0, fontSize: "0.86rem", overflowWrap: "anywhere" }}>
                      {primmSavedPrediction}
                    </p>
                  </div>

                  <div
                    style={{
                      padding: "10px 12px",
                      borderRadius: "var(--oide-radius-sm)",
                      border: "1px solid var(--oide-border)",
                      background: "var(--oide-surface-raised)",
                      display: "flex",
                      flexDirection: "column",
                      gap: "6px",
                    }}
                  >
                    <strong style={{ fontSize: "0.82rem" }}>
                      Tatsächliches Ergebnis (Lauf)
                    </strong>
                    <pre
                      class="oide-code"
                      style={{
                        margin: 0,
                        fontSize: "0.8rem",
                        whiteSpace: "pre-wrap",
                        maxHeight: "120px",
                        overflowY: "auto",
                      }}
                    >
                      {observedText.length > 0
                        ? observedText
                        : "Noch kein Programmlauf in dieser Sitzung — starte dein Programm im Editor, es bleibt unverändert zugänglich."}
                    </pre>
                    <div>
                      <button
                        type="button"
                        class="oide-btn oide-btn--compact"
                        aria-expanded={primmSelfCheckOpen}
                        onClick={() => setPrimmSelfCheckOpen((open) => !open)}
                      >
                        {primmSelfCheckOpen
                          ? "Selbstcheck ausblenden"
                          : "Selbstcheck / Auflösung anzeigen"}
                      </button>
                    </div>
                    {primmSelfCheckOpen ? (
                      <p
                        style={{
                          margin: 0,
                          fontSize: "0.84rem",
                          color: "var(--oide-fg-muted)",
                        }}
                      >
                        <SafeInlineMarkdown markdown={entry.expectedResultDe} />
                      </p>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </section>

            {entry.parsons !== undefined ? (
              <ParsonsWidget
                key={`parsons:${moduleKind}:${profile}`}
                titleDe={entry.parsons.titleDe}
                blocks={entry.parsons.blocks}
                initialOrder={entry.parsons.initialOrder}
                maxIndent={entry.parsons.maxIndent}
                onSolved={() => {
                  setConsoleOutput(entry.parsons!.solvedMessageDe);
                }}
                {...(entry.parsons.allowOpenInEditor
                  ? {
                      onOpenInEditor: (code: string) => {
                        if (isPracticeHidden) {
                          return;
                        }
                        const existingJavaDraft = freeDraftsRef.current.get("java");
                        if (existingJavaDraft?.dirty === true) {
                          const hasCollision = existingJavaDraft.files.some(
                            (f) => f.path === "QueueZaehler.java",
                          );
                          setPendingParsonsHandoff({ code, hasCollision });
                          return;
                        }
                        void executeParsonsHandoff(code, "replace");
                      },
                    }
                  : {})}
              />
            ) : (
              <section
                aria-label="Werkstatt-Check"
                class="oide-card"
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "8px",
                  background: "var(--oide-surface)",
                }}
              >
                <h3 style={{ margin: 0, fontSize: "0.96rem" }}>
                  {entry.alternativeTitleDe ?? "Selbstcheck für diese Werkstatt"}
                </h3>
                {entry.alternativeIntroDe !== undefined ? (
                  <p style={{ margin: 0, fontSize: "0.84rem", color: "var(--oide-fg-muted)" }}>
                    {entry.alternativeIntroDe}
                  </p>
                ) : null}
                {(entry.alternativeChecks ?? []).map((item) => (
                  <details
                    key={item.id}
                    style={{
                      padding: "8px 10px",
                      borderRadius: "var(--oide-radius-sm)",
                      border: "1px solid var(--oide-border)",
                      background: "var(--oide-surface-raised)",
                      fontSize: "0.86rem",
                    }}
                  >
                    <summary style={{ cursor: "pointer", fontWeight: 500 }}>
                      <SafeInlineMarkdown markdown={item.promptDe} />
                    </summary>
                    <p style={{ margin: "6px 0 0", color: "var(--oide-fg-muted)" }}>
                      <SafeInlineMarkdown markdown={item.answerDe} />
                    </p>
                  </details>
                ))}
              </section>
            )}

            {isCourseAssignment ? null : (
              <TieredHintsPanel
                key={`hints:${moduleKind}:${profile}`}
                headingDe={entry.hintsHeadingDe}
                hints={entry.hints}
              />
            )}
          </div>
        );
      },
    }),
    [
      activeWorkspace,
      consoleOutput,
      executeParsonsHandoff,
      isPracticeHidden,
      moduleKind,
      practiceCatalog,
      practiceCatalogError,
      primmPhase,
      primmPrediction,
      primmSavedPrediction,
      primmSelfCheckOpen,
      profile,
      workspaceHelp,
    ],
  );

  const taskMarkdown = useMemo(() => {
    if (practiceCatalog !== null) {
      return practiceCatalog.resolveWorkshopTaskMarkdown(
        activeWorkspace,
        moduleKind,
        profile,
      );
    }
    if (activeWorkspace !== null) {
      const trimmed = activeWorkspace.instructionsMarkdown?.trim() ?? "";
      if (trimmed.length === 0) {
        return `# ${activeWorkspace.title}\n\nFür diese Kursaufgabe wurde keine Aufgabenstellung hinterlegt.`;
      }
      return /^#\s/.test(trimmed)
        ? activeWorkspace.instructionsMarkdown!
        : `# ${activeWorkspace.title}\n\n${trimmed}`;
    }
    return PRACTICE_LOADING_FALLBACK_MARKDOWN;
  }, [activeWorkspace, moduleKind, practiceCatalog, profile]);

  const taskSteps = useMemo(() => extractTaskSteps(taskMarkdown), [taskMarkdown]);

  const handleJumpToPinnedTaskStep = useCallback((_step: TaskStep) => {
    setActiveDrawerViewId("task");
    if (typeof document !== "undefined") {
      if (typeof window !== "undefined" && window.innerWidth < 840) {
        const mobileTaskBtn = document.querySelector<HTMLButtonElement>(
          '.oide-mobile-nav button[aria-label="Aufgabe"]',
        );
        mobileTaskBtn?.click();
      } else {
        const taskTabBtn = Array.from(
          document.querySelectorAll<HTMLButtonElement>('.oide-zone-d [role="tab"]'),
        ).find((btn) => /^Aufgabe\d*$/.test(btn.textContent?.trim() ?? "")); // may end with a badge
        taskTabBtn?.click();
      }
    }
  }, []);

  const aiHints = useReleasedAiHints(
    activeWorkspace?.assignmentId !== undefined && principal !== null ? activeWorkspace.id : null,
    apiFetch,
    sessionEnd !== null,
  );

  const taskInspectorTab: WorkbenchInspectorTab = useMemo(
    () => ({
      id: "task",
      labelDe: "Aufgabe",
      badgeCount: aiHints.length,
      render: () => (
        <div class="oide-stack" style={{ gap: "10px" }}>
          <TaskStepPinBar
            steps={taskSteps}
            pinnedStepId={pinnedTaskStepId}
            onSelectStep={setPinnedTaskStepId}
            placement="panel"
          />
          <AiHintsPanel hints={aiHints} />
          {activeWorkspace === null &&
          practiceCatalog === null &&
          practiceCatalogError !== null ? (
            <div
              role="alert"
              class="oide-card"
              style={{
                display: "flex",
                flexDirection: "column",
                gap: "8px",
                borderColor: "var(--oide-danger)",
                background: "var(--oide-danger-soft)",
              }}
            >
              <strong style={{ fontSize: "0.9rem" }}>
                Einstiegsaufgabe konnte nicht geladen werden
              </strong>
              <p style={{ margin: 0, fontSize: "0.84rem" }}>
                {practiceCatalogError}
              </p>
              <div>
                <button
                  type="button"
                  class="oide-btn oide-btn--compact"
                  onClick={() => setPracticeCatalogRetryTick((tick) => tick + 1)}
                >
                  Erneut versuchen
                </button>
              </div>
            </div>
          ) : (
            <SafeMarkdown markdown={taskMarkdown} />
          )}
        </div>
      ),
    }),
    [activeWorkspace, aiHints, pinnedTaskStepId, practiceCatalog, practiceCatalogError, taskMarkdown, taskSteps],
  );

  const isGuestUser = principal === null;
  const schoolLogin = buildSchoolLoginLink({
    returnTo: formatIdeRoute(route),
    sharedDevice: isSharedLogin,
    keepsPageOpen: principal !== null || hasAnyPendingFreeDraft,
    asksWho: principal !== null,
  });
  /** Until it is known whether somebody is signed in, a login would lose the one-time code. */
  const signInStatus =
    principal !== null
      ? null
      : authPending
        ? "Anmeldung wird geprüft…"
        : retrySignIn !== null
          ? "Ohne Verbindung kannst du dich nicht anmelden."
          : null;
  const accountBanner =
    principal !== null && sessionEnd !== null ? (
      <SessionExpiredBanner
        sessionEnd={sessionEnd}
        principal={principal}
        loginLink={cameFromLms() || principal.authMethod.startsWith("lti") ? null : schoolLogin}
        onDevLogin={() =>
          void handleDevLogin(principal.schoolRole === "student" ? "student" : "teacher")
        }
      />
    ) : principal === null && retrySignIn !== null ? (
      <ConnectionLostBanner isRetrying={authPending} onRetry={retrySignIn} />
    ) : null;
  const handleRequestLogin = useCallback(() => {
    navigateToRoute({ kind: "home" }, "push");
  }, [navigateToRoute]);

  const handleExecuteSql = useCallback(
    async ({ sql, profile: sqlProfile }: { readonly sql: string; readonly profile: "abitur-nrw" | "sqlite-standard" }): Promise<SqlExecuteResponse> => {
      const res = await apiFetch(`${OIDE_API_PREFIX}/sql/execute`, {
        method: "POST",
        body: JSON.stringify({
          sql,
          profile: sqlProfile,
          dataset: "instahub",
        }),
      });
      if (res.status === 401) {
        throw new Error("Bitte melde dich links im Konto-Bereich an, um SQL-Abfragen auszuführen.");
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      return (await res.json()) as SqlExecuteResponse;
    },
    [apiFetch],
  );

  // Load active workshop chunk lazily with shared monotonic sequence guard (#57).
  useEffect(() => {
    if (showHomeStartView) {
      return;
    }
    const seq = ++workshopLoadSeqRef.current;
    const cached = workshopRegistry.getCached(moduleKind);
    if (cached !== null) {
      setLoadedWorkshop(cached);
      setWorkshopLoadError(null);
      return;
    }
    let cancelled = false;
    setWorkshopLoadError(null);
    const { promise } = workshopRegistry.loadLatest(moduleKind);
    void promise.then((result) => {
      if (cancelled || result.stale || workshopLoadSeqRef.current !== seq) {
        return;
      }
      if (result.status === "ready" && result.exports !== undefined) {
        setLoadedWorkshop(result.exports);
        setWorkshopLoadError(null);
      } else if (result.status === "error") {
        setWorkshopLoadError({
          message: result.error?.message ?? "Werkstatt konnte nicht geladen werden.",
          isChunkStale: result.isChunkStale === true,
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [moduleKind, showHomeStartView]);

  const handleRetryWorkshopLoad = useCallback(() => {
    const seq = ++workshopLoadSeqRef.current;
    setWorkshopLoadError(null);
    void workshopRegistry
      .retry(moduleKind)
      .then((exportsObj) => {
        if (workshopLoadSeqRef.current !== seq) {
          return;
        }
        setLoadedWorkshop(exportsObj);
        setWorkshopLoadError(null);
      })
      .catch((err: unknown) => {
        if (workshopLoadSeqRef.current !== seq) {
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        setWorkshopLoadError({
          message,
          isChunkStale: isChunkLoad404Error(err),
        });
      });
  }, [moduleKind]);

  const workspaceSessionKey = activeWorkspace?.id ?? `free:${moduleKind}`;

  const handleEditorReady = useCallback((api: CodeEditorApi) => {
    editorApiRef.current = api;
  }, []);

  const handleWebEditorReady = useCallback((api: CodeEditorApi) => {
    editorApiRef.current = api;
    if (typeof document !== "undefined") {
      requestAnimationFrame(() => {
        const cmContent = document.querySelector(".cm-editor .cm-content");
        const detected = extractWebActiveFilePathFromAriaLabel(
          cmContent?.getAttribute("aria-label"),
        );
        if (detected !== null) {
          setWebActiveFilePath(detected);
        }
      });
    }
  }, []);

  const moduleInspectorTabs: readonly WorkbenchInspectorTab[] = useMemo(
    () => (isPracticeHidden ? [taskInspectorTab] : [taskInspectorTab, practiceInspectorTab]),
    [isPracticeHidden, practiceInspectorTab, taskInspectorTab],
  );

  // Selection, insertion mark and undo steps belong to one file and must not follow into another.
  const programKey = `${activeWorkspace?.id ?? "free"}:${activeFile?.id ?? activeFilePath}`;

  const activeModule: WorkbenchModule = useMemo(() => {
    const title = activeWorkspace?.title ?? WORKSHOP_TITLES_DE[moduleKind];
    const readyExports =
      loadedWorkshop !== null && loadedWorkshop.kind === moduleKind
        ? loadedWorkshop
        : null;

    if (readyExports === null) {
      return {
        id: `workbench-${moduleKind}`,
        kind: moduleKind,
        title,
        PrimaryView: () =>
          workshopLoadError !== null ? (
            <div
              role="alert"
              style={{
                display: "flex",
                flexDirection: "column",
                alignItems: "flex-start",
                justifyContent: "center",
                gap: "12px",
                padding: "24px",
                height: "100%",
                maxWidth: "560px",
                margin: "0 auto",
              }}
            >
              <strong style={{ fontSize: "15px", color: "var(--oide-danger)" }}>
                Werkstatt „{WORKSHOP_TITLES_DE[moduleKind]}“ konnte nicht geladen werden.
              </strong>
              <p style={{ margin: 0, fontSize: "13.5px", color: "var(--oide-fg-muted)" }}>
                {workshopLoadError.isChunkStale
                  ? "Die Datei konnte nicht abgerufen werden (möglicherweise wurde gerade eine neue Version bereitgestellt oder das WLAN war kurz unterbrochen)."
                  : workshopLoadError.message}
              </p>
              <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
                <button
                  type="button"
                  class="oide-btn oide-btn--primary oide-btn--compact"
                  onClick={handleRetryWorkshopLoad}
                >
                  Erneut versuchen
                </button>
                {workshopLoadError.isChunkStale ? (
                  <button
                    type="button"
                    class="oide-btn oide-btn--compact"
                    onClick={() => {
                      void saveEngine
                        .flushAll()
                        .catch(() => {})
                        .finally(() => {
                          window.location.reload();
                        });
                    }}
                  >
                    Seite neu laden
                  </button>
                ) : null}
              </div>
            </div>
          ) : (
            <WorkshopSkeleton
              labelDe={`${WORKSHOP_TITLES_DE[moduleKind]} wird geladen…`}
              showSecondaryPane={moduleKind !== "struktogramm"}
            />
          ),
        InspectorTabs: moduleInspectorTabs,
      };
    }

    if (readyExports.kind === "struktogramm") {
      return readyExports.createStruktogrammModule({
        value: source,
        theme,
        onChange: handleContentChange,
        readOnly: activeWorkspace?.frozen === true || activeFile?.readOnly === true,
        extraInspectorTabs: [
          taskInspectorTab,
          {
            id: "console",
            labelDe: "Konsole",
            render: () => (
              <pre
                class="oide-code"
                style={{ margin: 0, padding: "12px", whiteSpace: "pre-wrap" }}
              >
                {consoleOutput}
              </pre>
            ),
          },
          ...(!isPracticeHidden ? [practiceInspectorTab] : []),
        ],
      });
    }

    if (readyExports.kind === "sql") {
      const SqlView = readyExports.SqlWorkspaceView;
      return {
        id: "workbench-sql",
        kind: "sql",
        title,
        PrimaryView: (ctx) => (
          <SqlView
            value={source}
            theme={theme}
            sessionKey={workspaceSessionKey}
            readOnly={activeWorkspace?.frozen === true || activeFile?.readOnly === true}
            examMode={isExamMode}
            isGuest={isGuestUser}
            onRequestLogin={handleRequestLogin}
            fontSizePx={editorFontSizePx}
            wordWrap={editorWordWrap}
            tabSize={editorTabSize}
            {...(editorCollabConfig !== undefined ? { collab: editorCollabConfig } : {})}
            onChange={handleContentChange}
            onExecute={handleExecuteSql}
            onEditorReady={handleEditorReady}
            {...(ctx.registerSecondarySlot !== undefined
              ? { onSecondarySlotChange: ctx.registerSecondarySlot }
              : {})}
          />
        ),
        InspectorTabs: moduleInspectorTabs,
      };
    }

    if (readyExports.kind === "automata") {
      const AutomataView = readyExports.AutomataWorkspaceView;
      return {
        id: "workbench-automata",
        kind: "automata",
        title,
        PrimaryView: (ctx) => (
          <AutomataView
            key={programKey}
            source={source}
            theme={theme}
            examMode={isExamMode}
            readOnly={activeWorkspace?.frozen === true || activeFile?.readOnly === true}
            onChange={handleContentChange}
            {...(ctx.registerSecondarySlot !== undefined
              ? { onSecondarySlotChange: ctx.registerSecondarySlot }
              : {})}
          />
        ),
        InspectorTabs: moduleInspectorTabs,
      };
    }

    if (readyExports.kind === "blocks") {
      const BlocksView = readyExports.BlocksWorkspaceView;
      return {
        id: "workbench-blocks",
        kind: "blocks",
        title,
        PrimaryView: (ctx) => (
          <BlocksView
            key={programKey}
            source={source}
            theme={theme}
            profile={profile}
            readOnly={activeWorkspace?.frozen === true || activeFile?.readOnly === true}
            canPracticeParsons={!isPracticeHidden}
            canHandoffToPython={canBlocksHandoffToPython}
            {...(pythonFollowUpAssignment !== undefined
              ? { pythonFollowUpTitleDe: pythonFollowUpAssignment.title }
              : {})}
            onHandoffToPython={(bundle) => {
              void handleBlocksToPythonHandoff(bundle);
            }}
            filePath={activeFilePath}
            onChange={handleContentChange}
            {...(ctx.registerSecondarySlot !== undefined
              ? { onSecondarySlotChange: ctx.registerSecondarySlot }
              : {})}
          />
        ),
        InspectorTabs: moduleInspectorTabs,
      };
    }

    if (readyExports.kind === "web") {
      const WebView = readyExports.WebWorkspaceView;
      return {
        id: "workbench-web",
        kind: "web",
        title,
        PrimaryView: (ctx) => (
          <WebView
            source={source}
            {...(activeFile !== null
              ? { files: workspaceFiles, activeFilePath: activeFile.path, onSelectFile: handleSelectJavaFile }
              : {})}
            {...(activeFile !== null && activeWorkspace?.frozen !== true && canChangeFiles
              ? { onCreateFile: handleCreateJavaFile, onDeleteFile: handleDeleteJavaFile }
              : {})}
            theme={theme}
            key={workspaceSessionKey}
            readOnly={activeWorkspace?.frozen === true || activeFile?.readOnly === true}
            fontSizePx={editorFontSizePx}
            wordWrap={editorWordWrap}
            tabSize={editorTabSize}
            {...(editorCollabConfig !== undefined ? { collab: editorCollabConfig } : {})}
            onChange={handleContentChange}
            onProjectReplaced={() => setProjectReplacements((count) => count + 1)}
            onEditorReady={handleWebEditorReady}
            {...(ctx.registerSecondarySlot !== undefined
              ? { onSecondarySlotChange: ctx.registerSecondarySlot }
              : {})}
          />
        ),
        InspectorTabs: moduleInspectorTabs,
      };
    }

    if (readyExports.kind === "python") {
      const PythonView = readyExports.PythonWorkspaceView;
      return {
        id: "workbench-python",
        kind: "python",
        title,
        PrimaryView: (ctx) => (
          <PythonView
            value={source}
            theme={theme}
            sessionKey={workspaceSessionKey}
            readOnly={activeWorkspace?.frozen === true}
            fileLocked={activeFile?.readOnly === true}
            showVmMetrics={config.showVmMetrics}
            examMode={isExamMode}
            fontSizePx={editorFontSizePx}
            wordWrap={editorWordWrap}
            tabSize={editorTabSize}
            {...(editorCollabConfig !== undefined ? { collab: editorCollabConfig } : {})}
            dataFiles={pythonDataFiles}
            onChange={handleContentChange}
            onEditorReady={handleEditorReady}
            {...(ctx.registerSecondarySlot !== undefined
              ? { onSecondarySlotChange: ctx.registerSecondarySlot }
              : {})}
          />
        ),
        InspectorTabs: moduleInspectorTabs,
      };
    }

    const JavaView = readyExports.JavaWorkspaceView;
    return {
      id: "workbench-java",
      kind: "java",
      title,
      PrimaryView: (ctx) => (
        <JavaView
          value={source}
          theme={theme}
          profile={profile}
          sessionKey={workspaceSessionKey}
          readOnly={activeWorkspace?.frozen === true}
          showVmMetrics={config.showVmMetrics}
          examMode={isExamMode}
          fontSizePx={editorFontSizePx}
          wordWrap={editorWordWrap}
          tabSize={editorTabSize}
          {...(editorCollabConfig !== undefined ? { collab: editorCollabConfig } : {})}
          onChange={handleContentChange}
          onEditorReady={handleEditorReady}
          projectFiles={javaProjectFiles}
          activeFilePath={activeFilePath}
          onSelectFile={handleSelectJavaFile}
          {...(canChangeFiles
            ? {
                onCreateFile: handleCreateJavaFile,
                onRenameFile: handleRenameJavaFile,
                onDeleteFile: handleDeleteJavaFile,
              }
            : {})}
          {...(ctx.registerSecondarySlot !== undefined
            ? { onSecondarySlotChange: ctx.registerSecondarySlot }
            : {})}
        />
      ),
      InspectorTabs: moduleInspectorTabs,
    };
  }, [
    activeFile?.path,
    activeFile?.readOnly,
    activeFilePath,
    activeWorkspace?.frozen,
    canBlocksHandoffToPython,
    canChangeFiles,
    activeWorkspace?.title,
    config.showVmMetrics,
    consoleOutput,
    editorCollabConfig,
    editorFontSizePx,
    editorTabSize,
    editorWordWrap,
    handleBlocksToPythonHandoff,
    handleContentChange,
    handleCreateJavaFile,
    handleDeleteJavaFile,
    handleEditorReady,
    handleExecuteSql,
    handleRenameJavaFile,
    handleRequestLogin,
    handleRetryWorkshopLoad,
    handleSelectJavaFile,
    handleWebEditorReady,
    isExamMode,
    isGuestUser,
    isPracticeHidden,
    javaProjectFiles,
    loadedWorkshop,
    moduleInspectorTabs,
    moduleKind,
    practiceInspectorTab,
    profile,
    pythonDataFiles,
    pythonFollowUpAssignment,
    programKey,
    saveEngine,
    source,
    taskInspectorTab,
    theme,
    workshopLoadError,
    workspaceFiles,
    workspaceSessionKey,
  ]);

  const envSummary: EnvSummary = useMemo(
    () => ({
      zone: "ide",
      moduleKind: activeModule.kind,
      uiProfile: config.id,
      deviceKind: nativeHost.isAvailable() ? "ipad_native" : "web",
      osFamily: navigator.platform || "unknown",
      browserFamily: "web",
      viewportWidth: window.innerWidth,
      viewportHeight: viewport.viewportHeight,
      appBuildSha: import.meta.env.VITE_APP_BUILD_SHA || "dev",
    }),
    [activeModule.kind, config.id, nativeHost, viewport.viewportHeight],
  );

  const knownIdentifiers: KnownPiiIdentifiers | undefined = useMemo(() => {
    if (principal === null) {
      return undefined;
    }
    return {
      username: principal.username,
      displayName: principal.displayName,
    };
  }, [principal]);

  const searchableProjectFiles: readonly SearchableProjectFile[] = useMemo(
    () =>
      buildSearchableProjectFiles({
        moduleKind,
        source,
        activeFilePath,
        activeFileId: activeFile?.id ?? null,
        workspaceFiles,
        guestJavaFiles,
        isWorkspaceFrozen: activeWorkspace?.frozen === true,
      }),
    [
      activeFile?.id,
      activeFilePath,
      activeWorkspace?.frozen,
      guestJavaFiles,
      moduleKind,
      source,
      workspaceFiles,
    ],
  );

  const replaceBlockedReason = replaceBlockedReasonDe(moduleKind);
  const canReplaceInProjectSearch =
    replaceBlockedReason === null &&
    !isActiveEditorReadOnly &&
    !isExamMode &&
    activeWorkspace?.frozen !== true;

  const handleSelectProjectFile = useCallback(
    (targetPath: string) => {
      if (moduleKind === "web") {
        if (typeof document !== "undefined") {
          const tabs = Array.from(
            document.querySelectorAll<HTMLButtonElement>(
              '[role="tablist"][aria-label="Projektdateien"] button[role="tab"]',
            ),
          );
          const matchingTab = tabs.find((btn) => btn.textContent?.trim() === targetPath);
          matchingTab?.click();
        }
        setWebActiveFilePath(targetPath);
        return;
      }
      if (moduleKind === "java" || workspaceFiles.length > 0) {
        handleSelectJavaFile(targetPath);
      }
    },
    [handleSelectJavaFile, moduleKind, workspaceFiles.length],
  );

  const handleJumpToProjectSearchMatch = useCallback(
    (match: ProjectSearchMatch) => {
      if (moduleKind === "web") {
        if (match.path !== effectiveEditorFilePath) {
          handleSelectProjectFile(match.path);
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              editorApiRef.current?.jumpToPosition(match.line, match.column, { focus: true });
            });
          });
          return;
        }
        editorApiRef.current?.jumpToPosition(match.line, match.column, { focus: true });
        return;
      }
      if (match.path !== activeFilePath) {
        pendingDiagnosticJumpRef.current = {
          path: match.path,
          line: match.line,
          column: match.column,
        };
        handleSelectProjectFile(match.path);
        return;
      }
      editorApiRef.current?.jumpToPosition(match.line, match.column, { focus: true });
    },
    [activeFilePath, effectiveEditorFilePath, handleSelectProjectFile, moduleKind],
  );

  const handleApplyProjectSearchFiles = useCallback(
    (
      nextFiles: readonly SearchableProjectFile[],
      _meta: { readonly kind: "replace" | "undo"; readonly execution?: ProjectReplaceExecution },
    ) => {
      if (!canReplaceInProjectSearch) {
        return;
      }
      if (moduleKind === "web") {
        const nextWebSource = applyUpdatedWebProjectFiles(sourceRef.current, nextFiles);
        if (nextWebSource !== null) {
          handleContentChange(nextWebSource);
          return;
        }
      }
      const nextByPath = new Map<string, SearchableProjectFile>();
      for (const f of nextFiles) {
        nextByPath.set(f.path, f);
      }
      if (activeWorkspace !== null && workspaceFiles.length > 0) {
        let nextActiveContent: string | null = null;
        const updatedWorkspaceFiles = workspaceFilesRef.current.map((wf) => {
          if (wf.readOnly === true) {
            return wf;
          }
          const updated = nextByPath.get(wf.path);
          if (updated === undefined || updated.isLocked === true || updated.readOnly === true) {
            return wf;
          }
          const currentContent = wf.id === activeFile?.id ? sourceRef.current : wf.content;
          if (updated.content === currentContent) {
            return wf;
          }
          if (wf.id === activeFile?.id) {
            nextActiveContent = updated.content;
          } else {
            saveEngine.markDirty(activeWorkspace.id, wf.id, updated.content);
          }
          return { ...wf, content: updated.content };
        });
        changeWorkspaceFiles(() => updatedWorkspaceFiles);
        if (nextActiveContent !== null) {
          handleContentChange(nextActiveContent);
        } else {
          setSaveState("saving");
        }
        return;
      }
      if (moduleKind === "java") {
        let nextActiveContent = sourceRef.current;
        const nextGuestFiles = guestJavaFilesRef.current.map((gf) => {
          if (gf.isLocked === true) {
            return gf;
          }
          const updated = nextByPath.get(gf.path);
          if (updated === undefined || updated.isLocked === true || updated.readOnly === true) {
            return gf;
          }
          if (gf.path === activeFilePath) {
            nextActiveContent = updated.content;
          }
          return { ...gf, content: updated.content };
        });
        setGuestJavaFiles(nextGuestFiles);
        setSource(nextActiveContent);
        setBeamerOptOut(hasModuleOptOut("java", nextActiveContent));
        saveFreeDraft("java", nextActiveContent, nextGuestFiles, activeFilePath);
        return;
      }
      const single = nextByPath.get(activeFilePath);
      if (single !== undefined && single.isLocked !== true && single.readOnly !== true) {
        handleContentChange(single.content);
      }
    },
    [
      activeFile?.id,
      activeFilePath,
      activeWorkspace,
      canReplaceInProjectSearch,
      handleContentChange,
      moduleKind,
      saveEngine,
      saveFreeDraft,
      workspaceFiles,
    ],
  );

  const drawerContent = (
    <div class="oide-stack" style={{ gap: "14px" }}>
      {!isNavigationLocked ? (
        <section aria-label="Navigation">
          <button
            type="button"
            class="oide-btn oide-btn--compact"
            style={{ width: "100%", justifyContent: "flex-start" }}
            onClick={() => navigateToRoute({ kind: "home" }, "push")}
          >
            ← Zur Startseite
          </button>
        </section>
      ) : null}

      <section aria-label="Anmeldung">
        <h3 class="oide-section-heading">Konto</h3>
        {principal !== null ? (
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            <div style={{ fontSize: "13px" }}>
              <strong>{principal.displayName}</strong>{" "}
              <span style={{ color: "var(--oide-fg-muted)" }}>({principal.schoolRole})</span>
              {sharedDevice ? (
                <span style={{ color: "var(--oide-fg-muted)" }}> · Gemeinsames Gerät</span>
              ) : null}
            </div>
            <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
              {principal.schoolRole !== "student" ? (
                <a
                  href="/cockpit"
                  class="oide-btn oide-btn--primary oide-btn--compact"
                  onClick={handleCockpitClick}
                >
                  Lehrer-Cockpit
                </a>
              ) : null}
              <button
                type="button"
                class="oide-btn oide-btn--compact"
                onClick={() => leaveWorkspace(() => handleLogout(false))}
              >
                Abmelden
              </button>
            </div>
          </div>
        ) : signInStatus !== null ? (
          <p role="status" style={{ margin: 0, color: "var(--oide-fg-muted)" }}>
            {signInStatus}
          </p>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            <a
              {...schoolLogin}
              class="oide-btn oide-btn--primary"
            >
              Schul-Login (OIDC)
            </a>
            <label class="oide-checkbox">
              <input
                type="checkbox"
                checked={devSharedDeviceChecked}
                disabled={isSharedApp}
                onChange={(e) => setDevSharedDeviceChecked(e.currentTarget.checked)}
              />
              <span>Gemeinsames Gerät: nicht angemeldet bleiben</span>
            </label>
            <div style={{ display: "flex", gap: "6px" }}>
              <button
                type="button"
                class="oide-btn oide-btn--compact"
                style={{ flex: 1 }}
                onClick={() => void handleDevLogin("student")}
              >
                Dev: Schüler
              </button>
              <button
                type="button"
                class="oide-btn oide-btn--compact"
                style={{ flex: 1 }}
                onClick={() => void handleDevLogin("teacher")}
              >
                Dev: Lehrkraft
              </button>
            </div>
          </div>
        )}
      </section>

      {!isNavigationLocked && principal !== null ? (
        <section
          aria-label="Kurse und Aufgaben"
          style={{ borderTop: "1px solid var(--oide-border)", paddingTop: "12px" }}
        >
          <h3 class="oide-section-heading">Kurse &amp; Aufgaben</h3>
          {courses.length > 0 ? (
            <>
              <select
                aria-label="Kurs auswählen"
                class="oide-select"
                value={selectedCourseId}
                onChange={(e) => setSelectedCourseId(e.currentTarget.value)}
                style={{ width: "100%", marginBottom: "8px" }}
              >
                {courses.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.title} ({c.schoolYear})
                  </option>
                ))}
              </select>
              <ul
                style={{
                  listStyle: "none",
                  padding: 0,
                  margin: 0,
                  display: "flex",
                  flexDirection: "column",
                  gap: "4px",
                }}
              >
                {activeAssignments.map((a) => (
                  <li key={a.id}>
                    <button
                      type="button"
                      class={`oide-btn oide-btn--compact${activeWorkspace?.assignmentId === a.id ? " oide-btn--primary" : ""}`}
                      style={{ width: "100%", justifyContent: "flex-start" }}
                      onPointerEnter={() => prefetchModule(a.moduleKind)}
                      onFocus={() => prefetchModule(a.moduleKind)}
                      onTouchStart={() => prefetchModule(a.moduleKind)}
                      onClick={() => handleOpenAssignment(a)}
                    >
                      <span
                        style={{
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {a.title} ({a.moduleKind})
                      </span>
                    </button>
                  </li>
                ))}
                {activeAssignments.length === 0 ? (
                  <li style={{ fontSize: "12.5px", color: "var(--oide-fg-muted)" }}>
                    Keine Aufgaben im Kurs.
                  </li>
                ) : null}
              </ul>
            </>
          ) : (
            <p style={{ fontSize: "12.5px", color: "var(--oide-fg-muted)", margin: 0 }}>
              Noch in keinem Kurs eingeschrieben.
            </p>
          )}
        </section>
      ) : null}

      {!isNavigationLocked ? (
        <section
          aria-label="Schnellstart-Module"
          style={{ borderTop: "1px solid var(--oide-border)", paddingTop: "12px" }}
        >
          <h3 class="oide-section-heading">Schnellstart</h3>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
              gap: "6px",
            }}
          >
            {(
              [
                { kind: "java", label: "Java 21" },
                { kind: "sql", label: "SQL" },
                { kind: "blocks", label: "Blöcke (Kl. 6)" },
                { kind: "python", label: "Python" },
                { kind: "web", label: "Web" },
                { kind: "automata", label: "Automaten" },
                { kind: "struktogramm", label: "Struktogramm" },
              ] as const
            ).map((item) => (
              <button
                key={item.kind}
                type="button"
                class={`oide-btn oide-btn--compact${moduleKind === item.kind && activeWorkspace === null ? " oide-btn--primary" : ""}`}
                onPointerEnter={() => prefetchModule(item.kind)}
                onFocus={() => prefetchModule(item.kind)}
                onTouchStart={() => prefetchModule(item.kind)}
                onClick={() =>
                  navigateToRoute({ kind: "workshop", moduleKind: item.kind }, "push")
                }
              >
                {item.label}
              </button>
            ))}
          </div>
        </section>
      ) : null}

      {!isPracticeHidden ? (
        <section
          aria-label="Übungseinheiten"
          style={{ borderTop: "1px solid var(--oide-border)", paddingTop: "12px" }}
        >
          <h3 class="oide-section-heading">Übung</h3>
          <button
            type="button"
            class={`oide-btn oide-btn--compact${practiceOpen ? " oide-btn--primary" : ""}`}
            style={{ width: "100%", justifyContent: "flex-start" }}
            aria-pressed={practiceOpen}
            onClick={() => setPracticeOpen((prev) => !prev)}
          >
            <BookIcon size={14} />
            <span>Üben (PRIMM &amp; Parsons)</span>
          </button>
        </section>
      ) : null}
    </div>
  );

  const drawerViews: readonly WorkbenchDrawerView[] = useMemo(
    () => [
      {
        id: "courses",
        labelDe: "Kurse",
        render: () => drawerContent,
      },
      {
        id: "task",
        labelDe: "Aufgabe",
        render: () => taskInspectorTab.render(),
      },
      {
        id: "files",
        labelDe: "Projektdateien",
        render: () => (
          <div class="oide-stack" style={{ gap: "10px" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px" }}>
              <strong style={{ fontSize: "13px" }}>
                Dateien ({searchableProjectFiles.length})
              </strong>
              <button
                type="button"
                class="oide-btn oide-btn--compact"
                onClick={handleOpenProjectSearch}
              >
                Im Projekt suchen
              </button>
            </div>
            {searchableProjectFiles.length === 0 ? (
              <p style={{ margin: 0, fontSize: "12.5px", color: "var(--oide-fg-muted)" }}>
                Keine Projektdateien verfügbar.
              </p>
            ) : (
              <ul
                style={{
                  listStyle: "none",
                  padding: 0,
                  margin: 0,
                  display: "flex",
                  flexDirection: "column",
                  gap: "4px",
                }}
              >
                {searchableProjectFiles.map((file) => {
                  const isCurrent = file.path === effectiveEditorFilePath;
                  return (
                    <li key={file.path}>
                      <button
                        type="button"
                        class={`oide-btn oide-btn--compact${isCurrent ? " oide-btn--primary" : ""}`}
                        style={{
                          width: "100%",
                          justifyContent: "space-between",
                          minHeight: "var(--oide-touch-min, 44px)",
                        }}
                        aria-current={isCurrent ? "page" : undefined}
                        onClick={() => handleSelectProjectFile(file.path)}
                      >
                        <span
                          class="oide-code"
                          style={{
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                            fontSize: "12.5px",
                          }}
                        >
                          {file.path}
                        </span>
                        {file.isLocked === true ? (
                          <span
                            class="oide-status-pill oide-status-pill--idle"
                            style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}
                          >
                            <LockIcon size={12} />
                            Schreibgeschützt
                          </span>
                        ) : null}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        ),
      },
    ],
    [
      drawerContent,
      effectiveEditorFilePath,
      handleOpenProjectSearch,
      handleSelectProjectFile,
      searchableProjectFiles,
      taskInspectorTab,
    ],
  );

  const overflowMenuFooter = (
    <>
      <label style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
        <span
          style={{
            fontSize: "11px",
            fontWeight: 600,
            letterSpacing: "0.04em",
            textTransform: "uppercase",
            color: "var(--oide-fg-muted)",
          }}
        >
          Altersprofil
        </span>
        <select
          aria-label="Altersprofil"
          class="oide-select"
          style={{ width: "100%" }}
          value={profile}
          onChange={(event) => {
            const nextProfile = event.currentTarget.value as UiProfileId;
            setProfile(nextProfile);
            schedulePreferencesSave({ profile: nextProfile });
          }}
        >
          {PROFILES.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
        </select>
      </label>
      <label style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
        <span
          style={{
            fontSize: "11px",
            fontWeight: 600,
            letterSpacing: "0.04em",
            textTransform: "uppercase",
            color: "var(--oide-fg-muted)",
          }}
        >
          Farbschema
        </span>
        <select
          aria-label="Farbschema"
          class="oide-select"
          style={{ width: "100%" }}
          value={theme}
          onChange={(event) => {
            const nextTheme = event.currentTarget.value as ThemeId;
            setTheme(nextTheme);
            schedulePreferencesSave({ theme: nextTheme });
          }}
        >
          {THEMES.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
        </select>
      </label>
      <EditorSettingsControls
        fontSizePx={editorFontSizePx}
        wordWrap={editorWordWrap}
        tabSize={editorTabSize}
        defaultFontSizePx={DEFAULT_EDITOR_FONT_SIZE_PX}
        onFontSizeChange={(nextPx) => {
          const clamped = clampEditorFontSizePx(nextPx);
          setEditorFontSizePx(clamped);
          schedulePreferencesSave({ editorFontSizePx: clamped });
        }}
        onWordWrapChange={(nextWrap) => {
          setEditorWordWrap(nextWrap);
          schedulePreferencesSave({ editorWordWrap: nextWrap });
        }}
        onTabSizeChange={(nextTabSize) => {
          setEditorTabSize(nextTabSize);
          schedulePreferencesSave({ editorTabSize: nextTabSize });
        }}
      />
    </>
  );

  const paletteCommands: readonly CommandPaletteItem[] = useMemo(() => {
    const fileItems: CommandPaletteItem[] = searchableProjectFiles.map((file) => ({
      id: `open-file-${file.path}`,
      labelDe: file.path,
      group: "file" as const,
      descriptionDe:
        file.path === effectiveEditorFilePath
          ? "Aktive Datei"
          : file.isLocked === true
            ? "Schreibgeschützte Projektdatei"
            : `Projektdatei (${WORKSHOP_TITLES_DE[moduleKind]})`,
      keywords: [file.path, "datei", "file", moduleKind],
      onSelect: () => handleSelectProjectFile(file.path),
    }));

    const taskItems: CommandPaletteItem[] =
      !isNavigationLocked && principal !== null
        ? activeAssignments.map((a) => ({
            id: `open-assignment-${a.id}`,
            labelDe: a.title,
            group: "task" as const,
            descriptionDe: `Aufgabe (${WORKSHOP_TITLES_DE[a.moduleKind]})`,
            keywords: [a.title, a.slug, a.moduleKind, "aufgabe", "task"],
            onSelect: () => handleOpenAssignment(a),
          }))
        : [];

    const workshopItems: CommandPaletteItem[] = (
      [
        { kind: "java", label: "Werkstatt: Java 21", keywords: ["java", "oop", "abi", "sek2"] },
        { kind: "python", label: "Werkstatt: Python", keywords: ["python", "turtle", "diffkurs"] },
        { kind: "sql", label: "Werkstatt: SQL (Instahub)", keywords: ["sql", "datenbank", "select"] },
        { kind: "blocks", label: "Werkstatt: Blöcke (Kl. 6)", keywords: ["bloecke", "scratch", "kl6"] },
        { kind: "web", label: "Werkstatt: Web (HTML/CSS/JS)", keywords: ["web", "html", "css", "js"] },
        { kind: "automata", label: "Werkstatt: Automaten & Grammatiken", keywords: ["dea", "nea", "kellerautomat"] },
        { kind: "struktogramm", label: "Werkstatt: Struktogramm", keywords: ["nassi", "shneiderman", "diagramm"] },
      ] as const
    ).map((w) => ({
      id: `switch-workshop-${w.kind}`,
      labelDe: w.label,
      group: "module" as const,
      keywords: w.keywords,
      hideInExam: isNavigationLocked,
      onSelect: () => navigateToRoute({ kind: "workshop", moduleKind: w.kind }, "push"),
    }));

    const themeItems: CommandPaletteItem[] = THEMES.map((t) => ({
      id: `set-theme-${t.id}`,
      labelDe: `Farbschema: ${t.label}`,
      group: "setting" as const,
      keywords: ["theme", "farbschema", "hell", "dunkel", "beamer", "kontrast", t.id],
      onSelect: () => {
        setTheme(t.id);
        schedulePreferencesSave({ theme: t.id });
      },
    }));

    const profileItems: CommandPaletteItem[] = PROFILES.map((p) => ({
      id: `set-profile-${p.id}`,
      labelDe: `Altersprofil: ${p.label}`,
      group: "setting" as const,
      keywords: ["profil", "altersprofil", p.id],
      hideInExam: true,
      onSelect: () => {
        setProfile(p.id);
        schedulePreferencesSave({ profile: p.id });
      },
    }));

    return [
      ...fileItems,
      ...taskItems,
      {
        id: "open-project-search",
        labelDe: "Im Projekt suchen & ersetzen",
        group: "action",
        descriptionDe: "Text in der aktuellen Datei oder im gesamten Projekt finden",
        shortcut: "⇧⌘F",
        keywords: ["suchen", "ersetzen", "search", "replace", "projekt", "find", "code"],
        onSelect: handleOpenProjectSearch,
      },
      {
        id: "go-home",
        labelDe: "Zur Startseite wechseln",
        group: "action",
        keywords: ["startseite", "home", "kurse", "uebersicht"],
        hideInExam: isNavigationLocked,
        onSelect: () => navigateToRoute({ kind: "home" }, "push"),
      },
      {
        id: "toggle-pair-programming",
        labelDe:
          collabSession !== null
            ? "Partnerarbeit verlassen"
            : "Partnerarbeit starten / beitreten",
        group: "action",
        keywords: ["partnerarbeit", "collab", "pair", "live", "zusammen", "editor"],
        hideInExam: true,
        disabled: collabBusy || (collabSession === null && !canUseCollab),
        onSelect: () => {
          if (collabSession !== null) {
            handleLeaveCollab();
          } else {
            void handleJoinCollab();
          }
        },
      },
      {
        id: "reset-free-draft",
        labelDe: "Freie Werkstatt auf Vorlage zurücksetzen",
        group: "action",
        keywords: ["zuruecksetzen", "vorlage", "reset", "entwurf", "neu"],
        hideInExam: true,
        disabled: activeWorkspace !== null,
        onSelect: () => handleResetFreeWorkshopDraft(false),
      },
      {
        id: "open-history",
        labelDe: "Verlauf / Snapshots öffnen",
        group: "action",
        keywords: ["verlauf", "history", "snapshot", "diff", "wiederherstellen", "zeitreise"],
        disabled: activeWorkspace === null,
        onSelect: () => void handleOpenHistory(),
      },
      {
        id: "create-snapshot",
        labelDe: "Manuellen Snapshot speichern",
        group: "action",
        keywords: ["snapshot", "sichern", "speichern", "commit"],
        disabled: activeWorkspace === null || isWatching,
        onSelect: () => void handleCreateSnapshot(),
      },
      {
        id: "toggle-beamer-opt-out",
        labelDe: beamerOptOut ? "Beamer-Schutz deaktivieren" : "Beamer-Schutz aktivieren",
        group: "action",
        keywords: ["beamer", "schutz", "nicht zeigen", "opt-out"],
        disabled: isWatching,
        onSelect: handleToggleBeamerOptOut,
      },
      {
        id: "toggle-glossary",
        labelDe: glossaryOpen ? "Glossar (DaZ) schließen" : "Glossar (DaZ) öffnen",
        group: "glossary",
        keywords: ["glossar", "daz", "begriffe", "woerterbuch"],
        onSelect: () => setGlossaryOpen((prev) => !prev),
      },
      ...(isPracticeHidden
        ? []
        : [
            {
              id: "toggle-practice",
              labelDe: "Üben (PRIMM & Parsons) öffnen",
              group: "action" as const,
              keywords: ["ueben", "primm", "parsons", "bausteine"],
              onSelect: () => setPracticeOpen(true),
            },
          ]),
      {
        id: "toggle-word-wrap",
        labelDe: editorWordWrap ? "Zeilenumbruch ausschalten" : "Zeilenumbruch einschalten",
        group: "setting",
        keywords: ["wrap", "zeilenumbruch", "editor", "einstellungen"],
        onSelect: () => {
          const next = !editorWordWrap;
          setEditorWordWrap(next);
          schedulePreferencesSave({ editorWordWrap: next });
        },
      },
      ...workshopItems,
      ...themeItems,
      ...profileItems,
    ];
  }, [
    activeAssignments,
    activeWorkspace,
    beamerOptOut,
    canUseCollab,
    collabBusy,
    collabSession,
    editorWordWrap,
    effectiveEditorFilePath,
    glossaryOpen,
    handleCreateSnapshot,
    handleJoinCollab,
    handleLeaveCollab,
    handleOpenAssignment,
    handleOpenHistory,
    handleOpenProjectSearch,
    handleResetFreeWorkshopDraft,
    handleSelectProjectFile,
    handleToggleBeamerOptOut,
    isExamMode,
    isNavigationLocked,
    isPracticeHidden,
    isWatching,
    moduleKind,
    navigateToRoute,
    principal,
    schedulePreferencesSave,
    searchableProjectFiles,
  ]);

  const currentFilesMap: Readonly<Record<string, string>> = useMemo(() => {
    const map: Record<string, string> = {};
    if (workspaceFiles.length > 0) {
      for (const f of workspaceFiles) {
        map[f.path] = f.id === activeFile?.id ? source : f.content;
      }
      return map;
    }
    if (moduleKind === "java") {
      for (const f of guestJavaFiles) {
        map[f.path] = f.path === activeFilePath ? source : f.content;
      }
      return map;
    }
    map[activeFilePath] = source;
    return map;
  }, [activeFile?.id, activeFilePath, guestJavaFiles, moduleKind, source, workspaceFiles]);

  const bugReportFiles = useMemo(() => {
    if (workspaceFiles.length > 0) {
      return workspaceFiles.map((f) => ({
        path: f.path,
        content: f.id === activeFile?.id ? source : f.content,
        isActive: f.id === activeFile?.id,
        ...(f.hiddenFromStudents === true ? { isHiddenTest: true } : {}),
      }));
    }
    if (moduleKind === "java") {
      return guestJavaFiles.map((f) => ({
        path: f.path,
        content: f.path === activeFilePath ? source : f.content,
        isActive: f.path === activeFilePath,
      }));
    }
    return [{ path: activeFilePath, content: source, isActive: true }];
  }, [activeFile?.id, activeFilePath, guestJavaFiles, moduleKind, source, workspaceFiles]);

  useUnloadQuestion(hasAnyPendingFreeDraft);

  const currentFreeDraftDirty = useMemo(() => {
    void freeDraftRevision;
    return activeWorkspace === null && freeDraftsRef.current.get(moduleKind)?.dirty === true;
  }, [activeWorkspace, freeDraftRevision, moduleKind]);

  const practiceModal = practiceOpen && !isPracticeHidden ? (
    <DialogBox
      onEscape={() => setPracticeOpen(false)}
      class="oide-modal-backdrop"
      role="dialog"
      aria-label="Üben (PRIMM & Parsons)"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          setPracticeOpen(false);
        }
      }}
    >
      <div class="oide-modal" style={{ width: "min(720px, 100%)" }}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "8px",
            paddingBottom: "8px",
            borderBottom: "1px solid var(--oide-border)",
          }}
        >
          <strong style={{ fontSize: "15px" }}>Üben (PRIMM &amp; Parsons)</strong>
          <button
            type="button"
            class="oide-btn oide-btn--ghost oide-btn--compact oide-btn--icon"
            aria-label="Übungsfenster schließen"
            onClick={() => setPracticeOpen(false)}
          >
            <CloseIcon size={16} />
          </button>
        </div>
        {practiceInspectorTab.render()}
      </div>
    </DialogBox>
  ) : null;

  const isLeaveBlocked = blockedLeave !== null && blockedLeave.workspaceId === activeWorkspace?.id;
  // The task was changed elsewhere, so trying again cannot help.
  const isLeaveConflict =
    isLeaveBlocked &&
    saveState === "conflict" &&
    !saveEngine.hasRetryableDirtyChanges(blockedLeave.workspaceId);
  const isTaskFileReadOnly =
    activeWorkspace !== null &&
    !activeWorkspace.frozen &&
    !isWatching &&
    activeFile?.readOnly === true;
  const showBlocksReturnBanner = shouldShowBlocksReturnBanner(
    blocksReturnContext,
    activeWorkspace?.id ?? null,
    moduleKind,
    canBlocksHandoffToPython,
  );
  const firstOwnFile = findOwnFile(workspaceFiles, moduleKind);
  const hasTopBannerContent =
    isExamMode ||
    accountBanner !== null ||
    isLeaveBlocked ||
    (parsonsReturnContext !== null && activeWorkspace === null) ||
    showBlocksReturnBanner ||
    collabSession !== null ||
    collabNotice !== null ||
    taskFileNotice !== null ||
    isTaskFileReadOnly ||
    isWatching ||
    authError !== null ||
    routeStatusNotice !== null ||
    iceFingerprint !== null ||
    helpPanelOpen ||
    (gradePanelOpen && (gradeBusy || gradeOutcome !== null));

  const gradeHasExpandableDetails =
    gradeOutcome !== null &&
    ((gradeOutcome.ok &&
      (gradeOutcome.tests.length > 0 ||
        gradeOutcome.diagnostics.length > 0 ||
        gradeOutcome.counterexample !== undefined)) ||
      (!gradeOutcome.ok && gradeOutcome.detail !== undefined));

  const handleJumpToGradeDiagnostic = useCallback(
    (file: string | undefined, line: number | undefined, column: number | undefined) => {
      if (file !== undefined && file !== activeFilePath) {
        const match = workspaceFiles.find((f) => f.path === file || f.path.endsWith(`/${file}`));
        if (match !== undefined) {
          if (line !== undefined) {
            pendingDiagnosticJumpRef.current = {
              path: match.path,
              line,
              column: column ?? 1,
            };
          }
          handleSelectJavaFile(match.path);
          return;
        }
      }
      if (line !== undefined) {
        editorApiRef.current?.jumpToPosition(line, column ?? 1, { focus: true });
      }
    },
    [activeFilePath, handleSelectJavaFile, workspaceFiles],
  );

  const cancelPendingBlocksPythonHandoff = () => {
    const reasonDe = pendingBlocksPythonHandoff?.fallbackReasonDe;
    setPendingBlocksPythonHandoff(null);
    if (reasonDe !== undefined) {
      setRouteStatusNotice(formatBlocksFollowUpFallbackNoticeDe(reasonDe, "cancelled"));
    }
  };

  const blocksPythonHandoffModal =
    pendingBlocksPythonHandoff !== null && canBlocksHandoffToPython ? (
      <div
        class="oide-modal-backdrop"
        data-theme={theme}
        data-profile={config.id}
        style={{ zIndex: 95 }}
        onClick={(event) => {
          if (event.target === event.currentTarget) {
            cancelPendingBlocksPythonHandoff();
          }
        }}
      >
        <DialogBox
          initialFocusRef={blocksPythonCancelRef}
          onEscape={cancelPendingBlocksPythonHandoff}
          class="oide-modal"
          role="alertdialog"
          aria-labelledby="oide-blocks-py-handoff-title"
          aria-describedby="oide-blocks-py-handoff-desc"
        >
          <h2 id="oide-blocks-py-handoff-title" style={{ margin: 0, fontSize: "1.05rem" }}>
            {pendingBlocksPythonHandoff.reason === "followup_modified"
              ? `Bestehenden Stand in „${pendingBlocksPythonHandoff.followUpAssignment?.title ?? "Folgeaufgabe"}“ ersetzen?`
              : "Bestehenden freien Python-Entwurf ersetzen?"}
          </h2>
          {pendingBlocksPythonHandoff.fallbackReasonDe !== undefined ? (
            <p
              role="note"
              class="oide-card oide-card--warning"
              style={{ margin: 0, fontSize: "0.88rem" }}
            >
              <strong>Hinweis:</strong>{" "}
              {formatBlocksFollowUpFallbackNoticeDe(
                pendingBlocksPythonHandoff.fallbackReasonDe,
                "prompt",
              )}
            </p>
          ) : null}
          <p
            id="oide-blocks-py-handoff-desc"
            style={{ margin: 0, fontSize: "0.92rem", color: "var(--oide-fg-muted)" }}
          >
            {pendingBlocksPythonHandoff.reason === "followup_modified"
              ? "In der Python-Folgeaufgabe liegen bereits eigene Änderungen. Du kannst sie mit deinem Blockprogramm ersetzen oder stattdessen einen freien Python-Entwurf öffnen. Dein Blockoriginal bleibt in jedem Fall unverändert."
              : "In deiner freien Python-Werkstatt liegt bereits ein eigener Entwurf. Soll er durch den Python-Code aus deinem Blockprogramm ersetzt werden? Dein Blockoriginal bleibt in jedem Fall unverändert."}
          </p>
          <div class="oide-modal-actions">
            <button
              ref={blocksPythonCancelRef}
              type="button"
              class="oide-btn"
              onClick={cancelPendingBlocksPythonHandoff}
            >
              Abbrechen
            </button>
            {pendingBlocksPythonHandoff.reason === "followup_modified" ? (
              <>
                <button
                  type="button"
                  class="oide-btn"
                  onClick={() => void confirmPendingBlocksPythonHandoff("free_draft")}
                >
                  Als freien Entwurf öffnen
                </button>
                <button
                  type="button"
                  class="oide-btn oide-btn--primary"
                  onClick={() => void confirmPendingBlocksPythonHandoff("followup")}
                >
                  In Folgeaufgabe übernehmen
                </button>
              </>
            ) : (
              <button
                type="button"
                class="oide-btn oide-btn--primary"
                onClick={() => void confirmPendingBlocksPythonHandoff("free_draft")}
              >
                Freien Python-Entwurf ersetzen
              </button>
            )}
          </div>
        </DialogBox>
      </div>
    ) : null;

  const parsonsHandoffModal =
    pendingParsonsHandoff !== null && !isExamMode ? (
      <div
        class="oide-modal-backdrop"
        data-theme={theme}
        data-profile={config.id}
        style={{ zIndex: 95 }}
        onClick={(event) => {
          if (event.target === event.currentTarget) {
            setPendingParsonsHandoff(null);
          }
        }}
      >
        <DialogBox
          initialFocusRef={parsonsCancelRef}
          onEscape={() => setPendingParsonsHandoff(null)}
          class="oide-modal"
          role="alertdialog"
          aria-labelledby="oide-parsons-handoff-title"
          aria-describedby="oide-parsons-handoff-desc"
        >
          <h2 id="oide-parsons-handoff-title" style={{ margin: 0, fontSize: "1.05rem" }}>
            Parsons-Lösung in freie Java-Werkstatt übernehmen?
          </h2>
          <p
            id="oide-parsons-handoff-desc"
            style={{ margin: 0, fontSize: "0.92rem", color: "var(--oide-fg-muted)" }}
          >
            In deiner freien Java-Werkstatt liegt bereits ein eigener Entwurf
            {pendingParsonsHandoff.hasCollision
              ? " (inklusive einer Datei „QueueZaehler.java“)"
              : ""}
            .{activeWorkspace !== null ? " Deine geöffnete Kursaufgabe bleibt in jedem Fall unverändert." : ""}
          </p>
          <div class="oide-modal-actions">
            <button
              ref={parsonsCancelRef}
              type="button"
              class="oide-btn"
              onClick={() => setPendingParsonsHandoff(null)}
            >
              Abbrechen
            </button>
            <button
              type="button"
              class="oide-btn"
              onClick={() =>
                void executeParsonsHandoff(pendingParsonsHandoff.code, "add_file")
              }
            >
              Als neue Datei hinzufügen
            </button>
            <button
              type="button"
              class="oide-btn oide-btn--primary"
              onClick={() =>
                void executeParsonsHandoff(pendingParsonsHandoff.code, "replace")
              }
            >
              Freien Entwurf ersetzen
            </button>
          </div>
        </DialogBox>
      </div>
    ) : null;

  if (isTaskLoading) {
    return (
      <div
        class="oide-shell"
        data-theme={theme}
        data-profile={config.id}
      >
        {!isNavigationLocked ? (
          <header style={{ padding: "8px 12px" }}>
            <button
              type="button"
              class="oide-btn oide-btn--compact"
              onClick={() => navigateToRoute({ kind: "home" }, "push")}
            >
              ← Zur Startseite
            </button>
          </header>
        ) : null}
        <WorkshopSkeleton labelDe="Aufgabe wird geladen…" />
      </div>
    );
  }

  if (showHomeStartView) {
    return (
      <>
        <HomeStartView
          apiFetch={apiFetch}
          principal={principal}
          sharedDevice={sharedDevice}
          devSharedDeviceChecked={devSharedDeviceChecked}
          authError={authError}
          schoolLogin={schoolLogin}
          signInStatus={signInStatus}
          pendingRouteNotice={routeStatusNotice ?? wipeHandoverNotice}
          pendingRoutePanel={accountBanner ?? missingAssignmentPanel ?? unusableLinkPanel}
          hasPendingDrafts={hasAnyPendingFreeDraft}
          courses={courses}
          coursesLoading={coursesLoading}
          coursesError={coursesError}
          selectedCourseId={selectedCourseId}
          assignments={assignments}
          assignmentsLoading={assignmentsLoading}
          assignmentsError={assignmentsError}
          homeSummary={homeSummary}
          homeSummaryLoading={homeSummaryLoading}
          homeSummaryError={homeSummaryError}
          theme={theme}
          profile={profile}
          onSelectCourse={setSelectedCourseId}
          onOpenAssignment={(course, assignment) =>
            handleOpenAssignment(assignment, course)
          }
          onContinueItem={(item: HomeContinueItem) =>
            navigateToRoute(
              {
                kind: "assignment",
                courseSlug: item.courseSlug,
                assignmentSlug: item.assignmentSlug,
              },
              "push",
            )
          }
          onOpenDueItem={(item: HomeDueItem) =>
            navigateToRoute(
              {
                kind: "assignment",
                courseSlug: item.courseSlug,
                assignmentSlug: item.assignmentSlug,
              },
              "push",
            )
          }
          onRetryCourses={() => void loadCourses()}
          onRetryAssignments={() => {
            if (selectedCourseId.length > 0) {
              void loadAssignmentsForCourse(selectedCourseId);
            }
          }}
          onRetryHomeSummary={() => void loadHomeSummary()}
          onOpenWorkshop={(kind) =>
            navigateToRoute({ kind: "workshop", moduleKind: kind }, "push")
          }
          onPrefetchWorkshop={prefetchModule}
          onOpenPractice={() => {
            if (!isPracticeHidden) {
              setPracticeOpen(true);
            }
          }}
          onDevSharedDeviceChange={setDevSharedDeviceChecked}
          onDevLogin={(role) => void handleDevLogin(role)}
          onLogout={() => handleLogout(false)}
          onSharedWipe={() => handleSharedWipe(false)}
          onThemeChange={(nextTheme) => {
            setTheme(nextTheme);
            schedulePreferencesSave({ theme: nextTheme });
          }}
          onProfileChange={(nextProfile) => {
            setProfile(nextProfile);
            schedulePreferencesSave({ profile: nextProfile });
          }}
        />
        {practiceModal}
        {parsonsHandoffModal}
      </>
    );
  }

  return (
    <>
      <WorkbenchShell
        config={config}
        theme={theme}
        module={activeModule}
        activeFilePath={effectiveEditorFilePath}
        editorScope={`${principal?.userId ?? "guest"}:${workspaceSessionKey}:${projectReplacements}`}
        editorFileKey={activeFile?.id ?? String(guestJavaFiles.find((f) => f.path === activeFilePath)?.id ?? activeFilePath)}
        topBarActions={toolbarActions}
        commands={paletteCommands}
        overflowMenuFooter={overflowMenuFooter}
        isKeyboardOpen={viewport.isKeyboardOpen}
        layoutPreset={layoutPreset}
        onLayoutPresetChange={setLayoutPreset}
        showLayoutPresets={true}
        drawerViews={drawerViews}
        activeDrawerViewId={activeDrawerViewId}
        onDrawerViewChange={setActiveDrawerViewId}
        onOpenSearch={handleOpenProjectSearch}
        pinnedTaskBar={
          pinnedTaskStepId !== null ? (
            <TaskStepPinBar
              steps={taskSteps}
              pinnedStepId={pinnedTaskStepId}
              onSelectStep={setPinnedTaskStepId}
              onJumpToStep={handleJumpToPinnedTaskStep}
              placement="compact"
            />
          ) : undefined
        }
        topBanner={
          hasTopBannerContent ? (
            <div
              data-testid="oide-top-banner-stack"
              style={{
                maxHeight: "30vh",
                overflowY: "auto",
                flexShrink: 0,
                display: "flex",
                flexDirection: "column",
              }}
            >
              {isExamMode ? (
                <div
                  role="status"
                  aria-label="Prüfungsmodus"
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "6px 12px",
                    padding: "6px 12px",
                    borderBottom: "1px solid var(--oide-border)",
                    borderLeft: `3px solid ${activeWorkspace?.frozen ? "var(--oide-danger)" : "var(--oide-accent)"}`,
                    background: "var(--oide-surface-raised)",
                    color: "var(--oide-fg)",
                    fontSize: "12.5px",
                  }}
                >
                  <strong>
                    {activeWorkspace?.frozen
                      ? "Klausur eingefroren — schreibgeschützt"
                      : hasActiveExamSession
                        ? "Prüfungsmodus aktiv"
                        : "Klausuraufgabe"}
                  </strong>
                  <span style={{ color: "var(--oide-fg-muted)" }}>
                    Zugelassen: Editor, Aufgabe, Glossar (DaZ), ruhige Live-Hilfe · Gesperrt: Üben/Parsons, Partnerarbeit{isNavigationLocked ? ", Startseite" : ""}
                  </span>
                </div>
              ) : null}
              {accountBanner}
              {isLeaveBlocked ? (
                <div
                  role="alert"
                  aria-label="Noch nicht gespeichert"
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "8px",
                    padding: "6px 12px",
                    borderBottom: "1px solid var(--oide-border)",
                    borderLeft: "3px solid var(--oide-danger)",
                    background: "var(--oide-danger-soft)",
                    color: "var(--oide-fg)",
                    fontSize: "13px",
                  }}
                >
                  <span>
                    {isLeaveConflict
                      ? "Die Aufgabe wurde an anderer Stelle geändert. Dein Text hier ist nicht gespeichert: Entscheide, welche Fassung gelten soll."
                      : "Deine letzten Änderungen sind noch nicht gespeichert. Deshalb bleibt die Aufgabe geöffnet."}
                  </span>
                  <div style={{ display: "inline-flex", flexWrap: "wrap", gap: "6px" }}>
                    {!isLeaveConflict ? (
                      <button
                        type="button"
                        class="oide-btn oide-btn--primary oide-btn--compact"
                        onClick={() => {
                          saveEngine.resendRunningSaves(blockedLeave.workspaceId);
                          leaveWorkspace(blockedLeave.proceed);
                        }}
                      >
                        Erneut versuchen
                      </button>
                    ) : (
                      <button
                        type="button"
                        class="oide-btn oide-btn--primary oide-btn--compact"
                        onClick={() => void handleManualSave()}
                      >
                        Fassungen vergleichen
                      </button>
                    )}
                    <button
                      type="button"
                      class="oide-btn oide-btn--compact"
                      onClick={() => setBlockedLeave(null)}
                    >
                      Hier bleiben
                    </button>
                    <button
                      type="button"
                      class="oide-btn oide-btn--compact"
                      onClick={() => {
                        setBlockedLeave(null);
                        saveEngine.discardChanges(blockedLeave.workspaceId);
                        // Never keep an editor open whose files the engine no longer knows.
                        closeActiveWorkspace();
                        blockedLeave.proceed();
                      }}
                    >
                      Ohne Speichern verlassen
                    </button>
                  </div>
                </div>
              ) : null}
              {showBlocksReturnBanner && blocksReturnContext !== null ? (
                <div
                  role="status"
                  aria-label="Rückkehr zum Blockprogramm"
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "8px",
                    padding: "6px 12px",
                    borderBottom: "1px solid var(--oide-border)",
                    borderLeft:
                      blocksReturnContext.warningDe !== undefined
                        ? "3px solid var(--oide-warning)"
                        : "3px solid var(--oide-accent)",
                    background:
                      blocksReturnContext.warningDe !== undefined
                        ? "var(--oide-warning-soft)"
                        : "var(--oide-accent-soft)",
                    color: "var(--oide-fg)",
                    fontSize: "12.5px",
                  }}
                >
                  <div style={{ display: "flex", flexDirection: "column", gap: "2px", minWidth: 0 }}>
                    <span>
                      {blocksReturnContext.isCourseAssignment
                        ? `Blockprogramm in Python übernommen — dein Blockoriginal „${blocksReturnContext.title}“ bleibt unverändert.`
                        : `Blockprogramm als Python-Entwurf geöffnet — dein Blockoriginal „${blocksReturnContext.title}“ bleibt unverändert.`}
                    </span>
                    {blocksReturnContext.warningDe !== undefined ? (
                      <span>
                        <strong>Hinweis:</strong> {blocksReturnContext.warningDe}
                      </span>
                    ) : null}
                  </div>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                    <button
                      type="button"
                      class="oide-btn oide-btn--primary oide-btn--compact"
                      onClick={() => {
                        const target = blocksReturnContext.route;
                        setBlocksReturnContext(null);
                        navigateToRoute(target, "push");
                      }}
                    >
                      Zurück zum Blockprogramm
                    </button>
                    <button
                      type="button"
                      class="oide-btn oide-btn--ghost oide-btn--compact oide-btn--icon"
                      aria-label="Rückkehr-Hinweis schließen"
                      onClick={() => setBlocksReturnContext(null)}
                    >
                      <CloseIcon size={14} />
                    </button>
                  </div>
                </div>
              ) : null}
              {parsonsReturnContext !== null &&
              activeWorkspace === null &&
              !isExamMode ? (
                <div
                  role="status"
                  aria-label="Parsons-Rückkehr"
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "8px",
                    padding: "6px 12px",
                    borderBottom: "1px solid var(--oide-border)",
                    borderLeft: "3px solid var(--oide-accent)",
                    background: "var(--oide-accent-soft)",
                    color: "var(--oide-fg)",
                    fontSize: "12.5px",
                  }}
                >
                  <span>
                    Parsons-Lösung im freien Entwurf geöffnet — deine Kursaufgabe „{parsonsReturnContext.title}“ bleibt unverändert.
                  </span>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                    <button
                      type="button"
                      class="oide-btn oide-btn--primary oide-btn--compact"
                      onClick={() => {
                        const target = parsonsReturnContext.route;
                        setParsonsReturnContext(null);
                        navigateToRoute(target, "push");
                      }}
                    >
                      Zurück zur Aufgabe
                    </button>
                    <button
                      type="button"
                      class="oide-btn oide-btn--ghost oide-btn--compact oide-btn--icon"
                      aria-label="Rückkehr-Hinweis schließen"
                      onClick={() => setParsonsReturnContext(null)}
                    >
                      <CloseIcon size={14} />
                    </button>
                  </div>
                </div>
              ) : null}
              {collabSession !== null &&
              (collabSession.hasTeacherGuest ||
                collabSession.participants.some(
                  (p) => p.role === "teacher_guest",
                )) ? (
                <div
                  role="status"
                  aria-label="Lehrkraft-Anwesenheit"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "8px",
                    padding: "6px 12px",
                    borderBottom: "1px solid var(--oide-border)",
                    borderLeft: "3px solid var(--oide-accent)",
                    background: "var(--oide-accent-soft, var(--oide-surface-subtle))",
                    color: "var(--oide-fg)",
                    fontSize: "13px",
                    fontWeight: 600,
                  }}
                >
                  <span>
                    Lehrkraft schreibt mit
                    {(() => {
                      const teachers = collabSession.participants
                        .filter((p) => p.role === "teacher_guest")
                        .map((p) => p.displayName);
                      return teachers.length > 0 ? ` · ${teachers.join(", ")}` : "";
                    })()}
                  </span>
                </div>
              ) : null}
              {collabSession !== null ? (
                <div
                  role="region"
                  aria-label="Partnerarbeit"
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: "6px",
                    padding: "6px 12px",
                    borderBottom: "1px solid var(--oide-border)",
                    background: "var(--oide-surface-raised)",
                    color: "var(--oide-fg)",
                    fontSize: "12.5px",
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      flexWrap: "wrap",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: "8px",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        flexWrap: "wrap",
                        alignItems: "center",
                        gap: "6px",
                      }}
                    >
                      <strong style={{ fontSize: "12.5px", marginRight: "2px" }}>
                        Partnerarbeit
                      </strong>
                      {(() => {
                        const activeWriter = resolveActiveDriverName(collabSession.participants);
                        return activeWriter !== null ? (
                          <span
                            class="oide-status-pill oide-status-pill--accent"
                            aria-label={`Aktuell schreibende Person: ${activeWriter}`}
                          >
                            ✎ Schreibt: {activeWriter}
                          </span>
                        ) : null;
                      })()}
                      <span
                        class={`oide-status-pill oide-status-pill--${collabSyncStatusTone(collabSession.syncStatus)}`}
                        role="status"
                        aria-live="polite"
                      >
                        {collabSyncStatusLabelDe(collabSession.syncStatus)}
                      </span>
                      <span style={{ color: "var(--oide-fg-muted)", fontSize: "12px" }}>
                        (Du: {collabRoleLabelDe(collabSession.role)} · {collabSession.participants.length})
                      </span>
                      {collabSession.role === "navigator" &&
                      collabSession.pendingHandover?.requesterUserId !== principal?.userId ? (
                        <button
                          type="button"
                          class="oide-btn oide-btn--compact"
                          style={{ minHeight: "var(--oide-touch-min, 44px)" }}
                          disabled={collabHandoverBusy}
                          onClick={() => void handleRequestCollabHandover()}
                        >
                          Übernehmen anfragen
                        </button>
                      ) : null}
                      {collabSession.role === "navigator" &&
                      collabSession.pendingHandover?.requesterUserId === principal?.userId ? (
                        <span class="oide-status-pill oide-status-pill--idle" role="status">
                          Übergabe angefragt…
                        </span>
                      ) : null}
                      {collabFollowState.returnLocation !== null ? (
                        <button
                          type="button"
                          class="oide-btn oide-btn--compact"
                          style={{ minHeight: "var(--oide-touch-min, 44px)" }}
                          onClick={handleReturnToOwnLocation}
                        >
                          Zurück zu meinem Ort
                        </button>
                      ) : null}
                      <button
                        type="button"
                        class="oide-btn oide-btn--ghost oide-btn--compact"
                        style={{ minHeight: "var(--oide-touch-min, 44px)" }}
                        aria-expanded={collabDetailsExpanded}
                        onClick={() => setCollabDetailsExpanded((prev) => !prev)}
                      >
                        {collabDetailsExpanded ? "Weniger" : "Details"}
                      </button>
                    </div>
                    <div
                      style={{
                        display: "flex",
                        flexWrap: "wrap",
                        alignItems: "center",
                        gap: "6px",
                        flexShrink: 0,
                      }}
                    >
                      <button
                        type="button"
                        class="oide-btn oide-btn--compact"
                        style={{ minHeight: "var(--oide-touch-min, 44px)" }}
                        onClick={handleCopyCollabLink}
                      >
                        {collabLinkCopied ? "Link kopiert" : "Link kopieren"}
                      </button>
                      <button
                        type="button"
                        class="oide-btn oide-btn--compact"
                        style={{ minHeight: "var(--oide-touch-min, 44px)" }}
                        onClick={handleLeaveCollab}
                      >
                        Beenden
                      </button>
                    </div>
                  </div>

                  {collabSession.pendingHandover !== null &&
                  principal !== null &&
                  collabSession.pendingHandover.requesterUserId !== principal.userId &&
                  (collabSession.role === "driver" || principal.schoolRole !== "student") ? (
                    <div
                      role="status"
                      aria-live="polite"
                      style={{
                        display: "flex",
                        flexWrap: "wrap",
                        alignItems: "center",
                        gap: "8px",
                        padding: "4px 8px",
                        borderRadius: "var(--oide-radius-sm)",
                        background: "var(--oide-warning-soft)",
                        border: "1px solid var(--oide-border)",
                      }}
                    >
                      <span>
                        <strong>{collabSession.pendingHandover.requesterDisplayName}</strong> möchte
                        die Tastatur übernehmen.
                      </span>
                      <button
                        type="button"
                        class="oide-btn oide-btn--primary oide-btn--compact"
                        style={{ minHeight: "var(--oide-touch-min, 44px)" }}
                        disabled={collabHandoverBusy}
                        onClick={() => void handleRespondCollabHandover(true)}
                      >
                        Annehmen
                      </button>
                      <button
                        type="button"
                        class="oide-btn oide-btn--compact"
                        style={{ minHeight: "var(--oide-touch-min, 44px)" }}
                        disabled={collabHandoverBusy}
                        onClick={() => void handleRespondCollabHandover(false)}
                      >
                        Ablehnen
                      </button>
                    </div>
                  ) : null}

                  {collabDetailsExpanded ? (
                    <div
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: "6px",
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          flexWrap: "wrap",
                          alignItems: "center",
                          gap: "6px",
                        }}
                      >
                        {collabSession.participants.map((p) => {
                          const dotColor = getCollabDotColor(p.colorSlot);
                          const isSelf = principal !== null && p.userId === principal.userId;
                          const partnerLoc = collabPartnerLocations[p.userId];
                          const isFollowingThis =
                            collabFollowState.mode === "following" &&
                            collabFollowState.targetUserId === p.userId;
                          const canSwitchThisRole =
                            p.role !== "teacher_guest" &&
                            principal !== null &&
                            (principal.schoolRole !== "student" ||
                              collabSession.role === "driver" ||
                              collabSession.participants[0]?.userId === principal.userId);
                          const nextRole: "driver" | "navigator" =
                            p.role === "driver" ? "navigator" : "driver";
                          return (
                            <span
                              key={p.userId}
                              style={{
                                display: "inline-flex",
                                flexWrap: "wrap",
                                alignItems: "center",
                                gap: "6px",
                                padding: "2px 8px",
                                borderRadius: "12px",
                                border: "1px solid var(--oide-border)",
                                background: "var(--oide-surface)",
                                fontSize: "12px",
                              }}
                            >
                              <span
                                aria-hidden="true"
                                style={{
                                  width: "8px",
                                  height: "8px",
                                  borderRadius: "999px",
                                  background: dotColor,
                                  flexShrink: 0,
                                }}
                              />
                              <span>
                                {p.role === "driver" ? "✎ " : ""}
                                {p.displayName}
                              </span>
                              <span
                                style={{
                                  color: "var(--oide-fg-muted)",
                                  fontWeight: 500,
                                }}
                              >
                                · {collabRoleLabelDe(p.role)}
                              </span>
                              {!isSelf && partnerLoc !== undefined ? (
                                <span
                                  class="oide-code"
                                  style={{
                                    color: "var(--oide-fg-muted)",
                                    fontSize: "11.5px",
                                  }}
                                >
                                  {partnerLoc.filePath ?? activeFilePath}:Z.{partnerLoc.line ?? 1}
                                </span>
                              ) : null}
                              {!isSelf && partnerLoc !== undefined ? (
                                <button
                                  type="button"
                                  class="oide-btn oide-btn--ghost oide-btn--compact"
                                  style={{
                                    minHeight: "var(--oide-touch-min, 44px)",
                                    fontSize: "11.5px",
                                  }}
                                  aria-label={`Zu ${p.displayName} hinspringen`}
                                  onClick={() => handleJumpToPartner(p.userId)}
                                >
                                  Hinspringen
                                </button>
                              ) : null}
                              {!isSelf ? (
                                <button
                                  type="button"
                                  class={`oide-btn oide-btn--compact${isFollowingThis ? " oide-btn--primary" : " oide-btn--ghost"}`}
                                  style={{
                                    minHeight: "var(--oide-touch-min, 44px)",
                                    fontSize: "11.5px",
                                  }}
                                  aria-pressed={isFollowingThis}
                                  onClick={() => handleToggleFollowPartner(p.userId)}
                                >
                                  {isFollowingThis ? "Folgen beenden" : "Folgen"}
                                </button>
                              ) : null}
                              {canSwitchThisRole ? (
                                <button
                                  type="button"
                                  class="oide-btn oide-btn--ghost oide-btn--compact"
                                  style={{
                                    padding: "2px 8px",
                                    minHeight: "var(--oide-touch-min, 44px)",
                                    marginLeft: "2px",
                                    fontSize: "11.5px",
                                  }}
                                  aria-label={`${p.displayName} wechseln zu ${collabRoleLabelDe(nextRole)}`}
                                  onClick={() =>
                                    void handleSwitchCollabRole(p.userId, nextRole)
                                  }
                                >
                                  {nextRole === "driver" ? "→ Schreibt" : "→ Schaut zu"}
                                </button>
                              ) : null}
                            </span>
                          );
                        })}
                      </div>

                      <form
                        style={{
                          display: "flex",
                          flexWrap: "wrap",
                          alignItems: "center",
                          gap: "6px",
                        }}
                        onSubmit={(event) => {
                          event.preventDefault();
                          void handleSaveCollabSessionNote(collabSessionNoteDraft);
                        }}
                      >
                        <input
                          type="text"
                          class="oide-input"
                          maxLength={COLLAB_SESSION_NOTE_MAX_LENGTH}
                          aria-label="Sitzungsnotiz für Partnerarbeit"
                          placeholder="Kurze Sitzungsnotiz zur nächsten Aufgabe (nur RAM)…"
                          value={collabSessionNoteDraft}
                          style={{
                            flex: "1 1 200px",
                            minWidth: "160px",
                            minHeight: "var(--oide-touch-min, 44px)",
                          }}
                          onInput={(event) =>
                            setCollabSessionNoteDraft(
                              (event.currentTarget as HTMLInputElement).value,
                            )
                          }
                        />
                        <button
                          type="submit"
                          class="oide-btn oide-btn--compact"
                          style={{ minHeight: "var(--oide-touch-min, 44px)" }}
                        >
                          Notiz setzen
                        </button>
                      </form>
                    </div>
                  ) : null}
                </div>
              ) : null}
            {collabNotice !== null ? (
              <div
                role="status"
                aria-label="Partnerarbeit-Hinweis"
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "8px",
                  padding: "6px 12px",
                  borderBottom: "1px solid var(--oide-border)",
                  background: "var(--oide-warning-soft)",
                  color: "var(--oide-fg)",
                  fontSize: "12.5px",
                }}
              >
                <span>{collabNotice}</span>
                <button
                  type="button"
                  class="oide-btn oide-btn--ghost oide-btn--compact oide-btn--icon"
                  aria-label="Partnerarbeit-Hinweis schließen"
                  onClick={() => setCollabNotice(null)}
                >
                  <CloseIcon size={14} />
                </button>
              </div>
            ) : null}
            {taskFileNotice !== null ? (
              <div
                role="status"
                aria-label="Hinweis zu Aufgabendateien"
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "8px",
                  padding: "6px 12px",
                  borderBottom: "1px solid var(--oide-border)",
                  background: "var(--oide-warning-soft)",
                  color: "var(--oide-fg)",
                  fontSize: "12.5px",
                }}
              >
                <span style={{ overflowWrap: "anywhere" }}>{taskFileNotice}</span>
                <button
                  type="button"
                  class="oide-btn oide-btn--ghost oide-btn--compact oide-btn--icon"
                  aria-label="Hinweis zu Aufgabendateien schließen"
                  onClick={() => setTaskFileNotice(null)}
                >
                  <CloseIcon size={14} />
                </button>
              </div>
            ) : null}
            {isWatching ? <WatchingNotice /> : null}
            {isTaskFileReadOnly ? (
              <div
                role="note"
                aria-label="Schreibgeschützte Datei"
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  gap: "6px 10px",
                  padding: "6px 12px",
                  borderBottom: "1px solid var(--oide-border)",
                  background: "var(--oide-surface-raised)",
                  color: "var(--oide-fg)",
                  fontSize: "12.5px",
                }}
              >
                <LockIcon size={14} />
                <span style={{ flex: "1 1 220px", overflowWrap: "anywhere" }}>
                  <strong>Schreibgeschützt:</strong>{" "}
                  {activeFile?.hiddenFromStudents === true
                    ? `„${activeFilePath}“ ist ein versteckter Test. Lernende sehen diese Datei nicht.`
                    : `„${activeFilePath}“ gehört zur Aufgabe. Du kannst die Datei lesen, aber nicht ändern.`}
                </span>
                {firstOwnFile !== undefined ? (
                  <button
                    type="button"
                    class="oide-btn oide-btn--compact"
                    style={{ minHeight: "var(--oide-touch-min, 44px)" }}
                    onClick={() => handleSelectJavaFile(firstOwnFile.path)}
                  >
                    Zu meiner Datei
                  </button>
                ) : null}
              </div>
            ) : null}
            {authError !== null ? (
              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "8px",
                  padding: "6px 12px",
                  borderBottom: "1px solid var(--oide-border)",
                  borderLeft: "3px solid var(--oide-danger)",
                  background: "var(--oide-danger-soft)",
                  color: "var(--oide-fg)",
                  fontSize: "13px",
                }}
              >
                <span role="alert">{authError}</span>
                <div style={{ display: "inline-flex", gap: "6px" }}>
                  {principal === null && signInStatus === null ? (
                    <a {...schoolLogin} class="oide-btn oide-btn--primary oide-btn--compact">
                      Erneut anmelden
                    </a>
                  ) : null}
                  <button
                    type="button"
                    class="oide-btn oide-btn--compact"
                    onClick={() => setAuthError(null)}
                  >
                    Schließen
                  </button>
                </div>
              </div>
            ) : null}
            {routeStatusNotice !== null ? (
              <div
                role="status"
                aria-label="Navigationshinweis"
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "8px",
                  padding: "8px 12px",
                  borderBottom: "1px solid var(--oide-border)",
                  background: "var(--oide-warning-soft)",
                  color: "var(--oide-fg)",
                  fontSize: "13px",
                }}
              >
                <span>{routeStatusNotice}</span>
                <button
                  type="button"
                  class="oide-btn oide-btn--ghost oide-btn--compact oide-btn--icon"
                  aria-label="Navigationshinweis schließen"
                  onClick={() => setRouteStatusNotice(null)}
                >
                  <CloseIcon size={14} />
                </button>
              </div>
            ) : null}
            <IceBanner
              fingerprint={iceFingerprint}
              reproService={reproService}
              onReportClick={() => setBugModalOpen(true)}
              onDismiss={() => setIceFingerprint(null)}
            />
            {helpPanelOpen ? (
              <HelpHandPanel help={helpHand} onClose={() => setHelpPanelOpen(false)} />
            ) : null}
            {gradePanelOpen && (gradeBusy || gradeOutcome !== null) ? (
              <section
                role="region"
                aria-label="Prüfergebnis"
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "6px",
                  padding: "8px 12px",
                  borderBottom: "1px solid var(--oide-border)",
                  borderLeft: `3px solid ${
                    isGradeNeutral
                      ? "var(--oide-border-strong)"
                      : gradeOutcome !== null && gradeOutcome.ok && gradeOutcome.passed
                        ? "var(--oide-success)"
                        : gradeOutcome !== null && !gradeOutcome.ok
                          ? "var(--oide-warning, var(--oide-border-strong))"
                          : "var(--oide-danger)"
                  }`,
                  background: "var(--oide-surface-raised)",
                  color: "var(--oide-fg)",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "8px",
                    flexWrap: "wrap",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "4px",
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "12px",
                        fontWeight: 600,
                        background: isGradeNeutral
                          ? "var(--oide-surface-subtle)"
                          : gradeOutcome !== null && gradeOutcome.ok && gradeOutcome.passed
                            ? "var(--oide-success-soft)"
                            : gradeOutcome !== null && !gradeOutcome.ok
                              ? "var(--oide-warning-soft)"
                              : "var(--oide-danger-soft)",
                        color: isGradeNeutral
                          ? "var(--oide-fg)"
                          : gradeOutcome !== null && gradeOutcome.ok && gradeOutcome.passed
                            ? "var(--oide-success)"
                            : gradeOutcome !== null && !gradeOutcome.ok
                              ? "var(--oide-fg)"
                              : "var(--oide-danger)",
                      }}
                    >
                      {gradeBusy ? (
                        "Prüfung läuft…"
                      ) : gradeOutcome !== null && gradeOutcome.ok && gradeOutcome.passed ? (
                        <>
                          <CheckIcon size={12} />
                          <span>Bestanden</span>
                        </>
                      ) : gradeOutcome !== null && gradeOutcome.ok && !gradeOutcome.unchecked ? (
                        <>
                          <CloseIcon size={12} />
                          <span>{gradeOutcome.badgeDe}</span>
                        </>
                      ) : (
                        gradeOutcome?.badgeDe ?? "Hinweis"
                      )}
                    </span>
                    <strong
                      role={gradeOutcome !== null && !gradeOutcome.ok ? "alert" : "status"}
                      style={{ fontSize: "13px" }}
                    >
                      {gradeBusy
                        ? "Lösung wird auf dem Server geprüft…"
                        : gradeOutcome?.statusBannerDe}
                    </strong>
                    {gradeResultStale ? (
                      <span
                        role="status"
                        style={{
                          padding: "2px 8px",
                          borderRadius: "999px",
                          background: "var(--oide-warning-soft)",
                          color: "var(--oide-fg)",
                          fontSize: "11.5px",
                          fontWeight: 600,
                        }}
                      >
                        Stand vor letzter Änderung
                      </span>
                    ) : null}
                  </div>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                    {!gradeBusy &&
                    gradeOutcome !== null &&
                    !gradeOutcome.ok &&
                    gradeOutcome.retryable ? (
                      <button
                        type="button"
                        class="oide-btn oide-btn--primary oide-btn--compact"
                        onClick={() => void handleServerGrade()}
                      >
                        {gradeOutcome.category === "save_pending"
                          ? "Speichern & erneut prüfen"
                          : "Erneut prüfen"}
                      </button>
                    ) : null}
                    {!gradeBusy && gradeResultStale ? (
                      <button
                        type="button"
                        class="oide-btn oide-btn--primary oide-btn--compact"
                        onClick={() => void handleServerGrade()}
                      >
                        Erneut prüfen
                      </button>
                    ) : null}
                    {!gradeBusy && gradeHasExpandableDetails ? (
                      <button
                        type="button"
                        class="oide-btn oide-btn--ghost oide-btn--compact"
                        aria-expanded={gradeDetailsExpanded}
                        onClick={() => setGradeDetailsExpanded((prev) => !prev)}
                      >
                        {gradeDetailsExpanded ? "Details ausblenden" : "Details anzeigen"}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      class="oide-btn oide-btn--ghost oide-btn--compact oide-btn--icon"
                      aria-label="Prüfergebnis schließen"
                      onClick={() => setGradePanelOpen(false)}
                    >
                      <CloseIcon size={14} />
                    </button>
                  </div>
                </div>

                {!gradeBusy && gradeOutcome !== null ? (
                  <p
                    style={{
                      margin: 0,
                      fontSize: "12.5px",
                      color: "var(--oide-fg-muted)",
                    }}
                  >
                    {gradeOutcome.ok
                      ? `${buildGradeNextStepDe(gradeOutcome, { examMode: isExamMode })}${
                          !gradeOutcome.passed &&
                          !isPracticeHidden &&
                          (workspaceHelp.hints?.unlocked.length ?? 0) > 0
                            ? " Hilfen zu dieser Aufgabe findest du unter „Üben“."
                            : ""
                        }`
                      : gradeOutcome.nextStepDe}
                  </p>
                ) : null}

                {gradeDetailsExpanded &&
                gradeOutcome !== null &&
                !gradeOutcome.ok &&
                gradeOutcome.detail !== undefined ? (
                  <div class="oide-code" style={{ fontSize: "12.5px", color: "var(--oide-fg-muted)" }}>
                    {gradeOutcome.detail}
                  </div>
                ) : null}

                {gradeDetailsExpanded &&
                gradeOutcome !== null &&
                gradeOutcome.ok &&
                gradeOutcome.tests.length > 0 ? (
                  <ul
                    aria-label="Einzelne Testergebnisse"
                    style={{
                      listStyle: "none",
                      margin: 0,
                      padding: 0,
                      display: "flex",
                      flexDirection: "column",
                      gap: "4px",
                    }}
                  >
                    {(() => {
                      let hiddenCounter = 0;
                      return gradeOutcome.tests.map((test, idx) => {
                        if (test.hidden) {
                          hiddenCounter += 1;
                        }
                        const label = formatGradeTestLabelDe(test, hiddenCounter);
                        return (
                          <li
                            key={`${test.hidden ? "hidden" : "public"}-${idx}`}
                            style={{
                              display: "flex",
                              alignItems: "baseline",
                              gap: "8px",
                              flexWrap: "wrap",
                              fontSize: "13px",
                            }}
                          >
                            <span
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                gap: "3px",
                                padding: "1px 7px",
                                borderRadius: "999px",
                                fontSize: "11.5px",
                                fontWeight: 600,
                                background: test.passed
                                  ? "var(--oide-success-soft)"
                                  : "var(--oide-danger-soft)",
                                color: test.passed
                                  ? "var(--oide-success)"
                                  : "var(--oide-danger)",
                              }}
                            >
                              {test.passed ? <CheckIcon size={11} /> : <CloseIcon size={11} />}
                              <span>{test.passed ? "OK" : "Fehler"}</span>
                            </span>
                            <span>{label}</span>
                            {!test.hidden && test.durationMs !== undefined ? (
                              <span style={{ fontSize: "12px", color: "var(--oide-fg-muted)" }}>
                                ({Math.round(test.durationMs)} ms)
                              </span>
                            ) : null}
                            {!test.hidden && test.message !== undefined ? (
                              <span class="oide-code" style={{ fontSize: "12px", color: "var(--oide-fg-muted)" }}>
                                — {test.message}
                              </span>
                            ) : null}
                          </li>
                        );
                      });
                    })()}
                  </ul>
                ) : null}

                {gradeDetailsExpanded &&
                gradeOutcome !== null &&
                gradeOutcome.ok &&
                gradeOutcome.diagnostics.length > 0 ? (
                  <ul
                    aria-label="Diagnosen"
                    style={{
                      listStyle: "none",
                      margin: 0,
                      padding: 0,
                      display: "flex",
                      flexDirection: "column",
                      gap: "4px",
                      fontSize: "12.5px",
                    }}
                  >
                    {gradeOutcome.diagnostics.map((diag, idx) => (
                      <li
                        key={idx}
                        class="oide-code"
                        style={{ display: "flex", alignItems: "baseline", gap: "6px", flexWrap: "wrap" }}
                      >
                        {diag.line !== undefined ? (
                          <button
                            type="button"
                            class="oide-btn oide-btn--ghost oide-btn--compact"
                            style={{ padding: "0 8px", minHeight: "var(--oide-touch-min, 44px)", fontSize: "12px" }}
                            onClick={() =>
                              handleJumpToGradeDiagnostic(diag.file, diag.line, diag.column)
                            }
                          >
                            {diag.file !== undefined ? `${diag.file}:${diag.line}` : `Zeile ${diag.line}`}
                          </button>
                        ) : null}
                        <span>
                          [{diag.severity}]
                          {diag.line === undefined && diag.file !== undefined ? ` ${diag.file}` : ""}: {diag.message}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : null}

                {gradeDetailsExpanded &&
                gradeOutcome !== null &&
                gradeOutcome.ok &&
                gradeOutcome.counterexample !== undefined ? (
                  <div class="oide-code" style={{ fontSize: "12.5px" }}>
                    Gegenbeispiel: {gradeOutcome.counterexample}
                  </div>
                ) : null}
              </section>
            ) : null}
            </div>
          ) : null
        }
        bottomLeft={
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              padding: "2px 8px",
              borderRadius: "999px",
              background: "var(--oide-surface-subtle)",
              color: "var(--oide-fg)",
              fontWeight: 500,
              fontSize: "11.5px",
            }}
          >
            {principal !== null
              ? `${principal.displayName} (${principal.schoolRole})`
              : "Gastmodus"}
          </span>
        }
        bottomRight={
          <>
            {activeWorkspace === null ? (
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  padding: "1px 8px",
                  borderRadius: "999px",
                  background: currentFreeDraftDirty
                    ? "var(--oide-warning-soft)"
                    : "var(--oide-surface-subtle)",
                  color: "var(--oide-fg)",
                  fontSize: "11.5px",
                  fontWeight: 500,
                }}
              >
                Nur in dieser Sitzung
              </span>
            ) : (
              <>
                <span>{saveIndicatorLabel(saveState)}</span>
                {saveState === "error" || saveState === "conflict" ? (
                  <button
                    type="button"
                    class="oide-btn oide-btn--ghost oide-btn--compact"
                    style={{ padding: "0 8px", minHeight: "var(--oide-touch-min, 44px)", fontSize: "11.5px" }}
                    onClick={() => void handleManualSave()}
                  >
                    {saveState === "conflict" ? "Fassungen vergleichen" : "Erneut speichern"}
                  </button>
                ) : null}
              </>
            )}
            {snapshotStatus !== null ? (
              <span class="oide-statusbar-secondary">· {snapshotStatus}</span>
            ) : null}
            {beamerOptOut ? (
              <span class="oide-statusbar-secondary">· Beamer-Schutz</span>
            ) : null}
          </>
        }
        onBugReportClick={() => setBugModalOpen(true)}
        onSharedWipeClick={() => leaveWorkspace(() => handleSharedWipe(false))}
      />

      {practiceModal}

      {resetDraftConfirmOpen ? (
        <div
          class="oide-modal-backdrop"
          data-theme={theme}
          data-profile={config.id}
          style={{ zIndex: 95 }}
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              setResetDraftConfirmOpen(false);
            }
          }}
        >
          <DialogBox
            initialFocusRef={resetDraftCancelRef}
            onEscape={() => setResetDraftConfirmOpen(false)}
            class="oide-modal"
            role="alertdialog"
            aria-labelledby="oide-reset-draft-title"
            aria-describedby="oide-reset-draft-desc"
          >
            <h2 id="oide-reset-draft-title" style={{ margin: 0, fontSize: "1.05rem" }}>
              Freien Entwurf auf Vorlage zurücksetzen?
            </h2>
            <p
              id="oide-reset-draft-desc"
              style={{ margin: 0, fontSize: "0.92rem", color: "var(--oide-fg-muted)" }}
            >
              Alle eigenen Änderungen in der freien Werkstatt „{WORKSHOP_TITLES_DE[moduleKind]}“ werden verworfen und die Startvorlage wird neu geladen.
            </p>
            <div class="oide-modal-actions">
              <button
                ref={resetDraftCancelRef}
                type="button"
                class="oide-btn"
                onClick={() => setResetDraftConfirmOpen(false)}
              >
                Abbrechen
              </button>
              <button
                type="button"
                class="oide-btn oide-btn--danger"
                onClick={() => handleResetFreeWorkshopDraft(true)}
              >
                Auf Vorlage zurücksetzen
              </button>
            </div>
          </DialogBox>
        </div>
      ) : null}

      {parsonsHandoffModal}
      {blocksPythonHandoffModal}

      <CodeSymbolBar
        isKeyboardOpen={viewport.isKeyboardOpen}
        hasNativeAccessoryBar={nativeHost.isAvailable()}
        tabSize={editorTabSize}
        enabled={shouldEnableCodeSymbolBar({
          showCodeSymbolBar: config.showCodeSymbolBar,
          hasNativeAccessoryBar: nativeHost.isAvailable(),
          isWorkbenchVisible,
          moduleKind,
          readOnly: isActiveEditorReadOnly,
          hasOpenModal,
          hasForeignFocus,
        })}
        onInsertSymbol={handleInsertEditorSymbol}
      />

      {glossaryOpen && GlossaryDrawerComp !== null ? (
        <GlossaryDrawerComp
          open={glossaryOpen}
          onClose={() => setGlossaryOpen(false)}
        />
      ) : null}

      <BugReportModal
        open={bugModalOpen}
        onClose={() => setBugModalOpen(false)}
        reproService={reproService}
        env={envSummary}
        moduleKind={activeModule.kind}
        files={bugReportFiles}
        diagnostics={[]}
        examMode={hasActiveExamSession}
        {...(knownIdentifiers !== undefined ? { knownIdentifiers } : {})}
      />

      {shownConflict !== undefined ? (
        <SaveConflictPanel
          key={`${shownConflict.fileId}:${shownConflict.serverVersion}`}
          conflict={shownConflict}
          times={saveConflicts.times}
          filePath={workspaceFiles.find((f) => f.id === shownConflict.fileId)?.path ?? activeFilePath}
          moduleKind={moduleKind}
          saveEngine={saveEngine}
          apiFetch={apiFetch}
          theme={theme}
          profileId={profile}
          motionMode={resolveShellMotionMode(isExamMode)}
          showServerText={showServerText}
          onSettled={handleConflictSettled}
          onLater={saveConflicts.putOff}
        />
      ) : null}

      {historyModalOpen && HistoryModalComp !== null ? (
        <HistoryModalComp
          open={historyModalOpen}
          snapshots={[]}
          summaries={historySummaries}
          currentFiles={currentFilesMap}
          workspaceKey={activeWorkspace?.id ?? "none"}
          initialFilePath={activeFilePath}
          readOnly={isExamMode || activeWorkspace?.frozen === true || !canChangeFiles}
          restoring={historyRestoring}
          hasUnsavedChanges={
            activeWorkspace !== null
              ? saveEngine.hasPendingOrFailedChanges(activeWorkspace.id)
              : false
          }
          hasConflict={saveState === "conflict"}
          listState={historyListState}
          listError={historyListError}
          hasMore={historyHasMore}
          loadingMore={historyLoadingMore}
          creatingSnapshot={historyCreatingSnapshot}
          createError={historyCreateError}
          theme={theme}
          profileId={profile}
          motionMode={resolveShellMotionMode(isExamMode)}
          onClose={() => setHistoryModalOpen(false)}
          onRestore={(oid) => void handleRestoreSnapshot(oid)}
          onRestoreFile={handleRestoreSnapshotFile}
          onLoadSnapshotDetail={handleLoadSnapshotDetail}
          onLoadMore={handleLoadMoreHistory}
          onRetryList={handleRetryHistoryList}
          onCreateSnapshot={handleCreateSnapshot}
        />
      ) : historyModalOpen ? (
        <div
          class="oide-modal-backdrop"
          data-theme={theme}
          data-profile={profile}
          data-motion={resolveShellMotionMode(isExamMode)}
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              setHistoryModalOpen(false);
            }
          }}
        >
          <DialogBox
            onEscape={() => setHistoryModalOpen(false)}
            class="oide-modal oide-history-modal"
            role="dialog"
            aria-label="Verlauf & Vergleich"
          >
            <div class="oide-empty-state" role={historyChunkError !== null ? "alert" : "status"}>
              {historyChunkError !== null ? (
                <>
                  <p style={{ margin: "0 0 10px 0" }}>{historyChunkError}</p>
                  <div class="oide-topbar-group" style={{ justifyContent: "center" }}>
                    <button
                      type="button"
                      class="oide-btn oide-btn--primary"
                      onClick={() => setHistoryChunkRetryTick((t) => t + 1)}
                    >
                      Erneut versuchen
                    </button>
                    <button
                      type="button"
                      class="oide-btn"
                      onClick={() => setHistoryModalOpen(false)}
                    >
                      Schließen
                    </button>
                  </div>
                </>
              ) : (
                "Verlaufsansicht wird geladen…"
              )}
            </div>
          </DialogBox>
        </div>
      ) : null}
      {projectSearchOpen && ProjectSearchModalComp !== null ? (
        <ProjectSearchModalComp
          key={`${principal?.userId ?? "guest"}:${workspaceSessionKey}`}
          open={projectSearchOpen}
          files={searchableProjectFiles}
          activeFilePath={effectiveEditorFilePath}
          canReplace={canReplaceInProjectSearch}
          {...(replaceBlockedReason !== null
            ? { replaceDisabledReasonDe: replaceBlockedReason }
            : {})}
          theme={theme}
          profileId={profile}
          motionMode={resolveShellMotionMode(isExamMode)}
          onClose={() => setProjectSearchOpen(false)}
          onJumpToMatch={handleJumpToProjectSearchMatch}
          onApplyFiles={handleApplyProjectSearchFiles}
        />
      ) : projectSearchOpen ? (
        <div
          class="oide-modal-backdrop"
          data-theme={theme}
          data-profile={profile}
          data-motion={resolveShellMotionMode(isExamMode)}
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              setProjectSearchOpen(false);
            }
          }}
        >
          <DialogBox
            onEscape={() => setProjectSearchOpen(false)}
            class="oide-modal oide-search-modal"
            role="dialog"
            aria-label="Suchen & Ersetzen"
          >
            <div
              class="oide-empty-state"
              role={projectSearchChunkError !== null ? "alert" : "status"}
            >
              {projectSearchChunkError !== null ? (
                <>
                  <p style={{ margin: "0 0 10px 0" }}>{projectSearchChunkError}</p>
                  <div class="oide-topbar-group" style={{ justifyContent: "center" }}>
                    <button
                      type="button"
                      class="oide-btn oide-btn--primary"
                      onClick={() => setProjectSearchChunkRetryTick((t) => t + 1)}
                    >
                      Erneut versuchen
                    </button>
                    <button
                      type="button"
                      class="oide-btn"
                      onClick={() => setProjectSearchOpen(false)}
                    >
                      Schließen
                    </button>
                  </div>
                </>
              ) : (
                "Suchdialog wird geladen…"
              )}
            </div>
          </DialogBox>
        </div>
      ) : null}
    </>
  );
}

if (typeof document !== "undefined") {
  const root = document.getElementById("app");
  if (root !== null) {
    const loginWindow = readLoginWindow(window.location);
    if (loginWindow !== null) {
      render(<LoginWindow {...loginWindow} />, root);
    } else {
      void isSharedAppDevice().then((isSharedApp) =>
        render(<IdeApp isSharedApp={isSharedApp} />, root),
      );
    }
  }
}
