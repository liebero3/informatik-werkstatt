import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  OIDE_API_PREFIX,
  type AssignmentSummary,
  type BeamerSessionCreateResponse,
  type BeamerWorkspaceView,
  type BugClusterStatus,
  type BugClusterSummary,
  type CourseSummary,
  type ModuleKind,
  type PedagogicalPreset,
  type Principal,
  type RealtimeEvent,
  type RealtimeTopic,
} from "@oide/contracts";
import {
  AuthClient,
  FetchSSEClient,
  NativeHostAdapter,
  isConnectionError,
} from "@oide/client-core";
import {
  BookIcon,
  BugIcon,
  CheckIcon,
  DownloadIcon,
  ExpandIcon,
  EyeIcon,
  FlaskIcon,
  HandIcon,
  HistoryIcon,
} from "@oide/ui";
import { buildBeamerUrl } from "./beamer-hash.js";
import {
  applyBeamerOptOutEvent,
  clearBeamerProjectionState,
  createBeamerFetchGuard,
  createInitialBeamerProjectionState,
  formatHighlightLinesInput,
  parseHighlightLinesInput,
  reconcileBeamerWorkspaces,
  resolveDisplayedWorkspace,
  type BeamerActivePane,
  type BeamerCompareMode,
  type BeamerFetchGuard,
  type BeamerFontScale,
  type BeamerProjectionState,
} from "./beamer-view-helpers.js";
import { BeamerSolutionView } from "./BeamerSolutionView.js";
import {
  getModuleKindLabelDe,
  getMoreMenuSummary,
  getPresetLabelDe,
  MODULE_KIND_OPTIONS,
  partitionCockpitNavItems,
  PRESET_OPTIONS,
  resolveAssignmentSelectionState,
  type CockpitTab,
} from "./cockpit-nav-helpers.js";
import {
  DISCARD_CHANGES_QUESTION,
  getAssignmentOptionLabel,
  sortArchivedLast,
} from "./assignment-editor-helpers.js";
import { AssignmentEditor } from "./AssignmentEditor.js";
import { canManageCourse } from "../course-permissions.js";
import { formatIdeRoute } from "../entries/ide-router.js";
import {
  announceCookieLogin,
  followCookieLogin,
  listenToOtherTabs,
  tellOtherTabs,
} from "../account-tabs.js";
import {
  CONNECTION_LOST_DE,
  buildSchoolLoginHref,
  describeLoginError,
  isInNativeApp,
  LOGOUT_FAILED_DE,
  wasSignedInByCode,
  type SignInHistoryState,
} from "../school-login.js";
import { keepLinksSignedIn } from "../signed-in-links.js";
import {
  buildAssignmentCanonicalSlug,
  buildCourseCanonicalSlug,
} from "./slug-helpers.js";
import { SpeedGraderPanel } from "./SpeedGraderPanel.js";
import { useGradingState } from "./grading-drafts.js";
import { SessionExpiredBanner } from "./SessionExpiredBanner.js";
import { ExamControlPanel } from "./ExamControlPanel.js";
import { HelpQueuePanel } from "./HelpQueuePanel.js";
import { OralExamPanel } from "./OralExamPanel.js";
import "./control.css";

const BUG_STATUSES: readonly BugClusterStatus[] = [
  "new",
  "needs_oracle",
  "confirmed_engine_bug",
  "confirmed_ui_bug",
  "student_code_error",
  "duplicate",
  "wontfix",
  "queued_for_agent",
  "pr_ready",
  "fixed_verified",
];

interface BeamerCandidate {
  readonly workspaceId: string;
  readonly slotId: string;
  readonly anonymousLabel: string;
  readonly moduleKind: ModuleKind;
  readonly fileCount: number;
  readonly updatedAt: string;
}

interface ActiveBeamerSession {
  readonly session: BeamerSessionCreateResponse;
  readonly courseId: string;
  readonly assignmentId: string;
}

function renderTabIcon(id: CockpitTab) {
  switch (id) {
    case "lesson":
      return <BookIcon size={15} />;
    case "help":
      return <HandIcon size={15} />;
    case "beamer":
      return <EyeIcon size={15} />;
    case "speedgrader":
      return <CheckIcon size={15} />;
    case "exams":
      return <FlaskIcon size={15} />;
    case "oral":
      return <HistoryIcon size={15} />;
    case "bugs":
      return <BugIcon size={15} />;
  }
}

function parseOptionalPositiveInt(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return undefined;
  }
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined;
}

/** The projection has a session of its own, which ends before the sign-in does. */
const INVALID_BEAMER_TOKEN = "invalid_beamer_token";
const BEAMER_SESSION_ENDED_DE =
  "Beamer-Sitzung abgelaufen oder nicht mehr berechtigt. Bitte neu starten.";

async function readErrorBody(
  res: Response,
): Promise<{ readonly code?: string; readonly message?: string }> {
  return res.json().catch(() => ({}));
}

/** Whether the answer shows that this page is not signed in any more. */
async function isSignInOver(res: Response): Promise<boolean> {
  if (res.status !== 401 && res.status !== 403) {
    return false;
  }
  const { code } = await readErrorBody(res.clone());
  // Another account that signed in in another tab has taken over the cookie, but not the token.
  return res.status === 403 ? code === "csrf_invalid" : code !== INVALID_BEAMER_TOKEN;
}

/** For effects: shows why loading failed, unless the effect was cleaned up meanwhile. */
function reportFailure(
  loading: Promise<void>,
  fallbackDe: string,
  onError: (msg: string) => void,
): () => void {
  let isOver = false;
  loading.catch((err: unknown) => {
    if (!isOver) {
      onError(err instanceof Error ? err.message : fallbackDe);
    }
  });
  return () => {
    isOver = true;
  };
}

interface CockpitAppProps {
  /** The iPad app runs on a shared device. */
  readonly isSharedApp: boolean;
}

export function CockpitApp({ isSharedApp }: CockpitAppProps) {
  const authClient = useMemo(() => new AuthClient(), []);
  const [principal, setPrincipal] = useState<Principal | null>(null);
  const [sessionExpired, setSessionExpired] = useState<boolean>(false);
  /** Until the first answer about the session, the page does not ask to sign in. */
  const [authPending, setAuthPending] = useState<boolean>(true);
  const [signInMessage, setSignInMessage] = useState<SignInMessage | null>(null);
  /** Outlives signing out, so that the next person at a shared device finds the box ticked. */
  const [sharedDeviceTicked, setSharedDeviceChecked] = useState<boolean>(false);

  useEffect(() => {
    const unsubscribe = authClient.onAuthChange((state) => {
      setPrincipal(state.principal);
      setSessionExpired(state.sessionEnd !== null);
      if (state.principal !== null) {
        setSignInMessage(null);
        setSharedDeviceChecked(state.principal.sharedDevice);
      }
    });
    const { hash, pathname, search } = window.location;
    const code = new URLSearchParams(hash.slice(1)).get("code");
    if (hash.length > 0) {
      const state: SignInHistoryState | null = code !== null ? { oideCodeLogin: true } : null;
      window.history.replaceState(state, "", `${pathname}${search}`);
    }
    const showLoginError = (fragment: string) => {
      const textDe = describeLoginError(fragment);
      setSignInMessage(textDe !== null ? { kind: "error", textDe } : null);
    };
    const findSession = async () => {
      if (code !== null) {
        return authClient.exchangeOneTimeCode(code);
      }
      return isInNativeApp() || wasSignedInByCode() ? null : authClient.fetchMe();
    };
    const signIn = () => {
      setAuthPending(true);
      setSignInMessage(null);
      void findSession()
        .then((session) => {
          if (session === null) {
            showLoginError(hash);
          }
        })
        .catch((error: unknown) => {
          if (isConnectionError(error)) {
            // A reload would not help: the address has lost the one-time code.
            setSignInMessage({ kind: "error", textDe: CONNECTION_LOST_DE, onRetry: signIn });
          } else {
            showLoginError(code !== null ? "#login_error=failed" : hash);
          }
        })
        .finally(() => setAuthPending(false));
    };
    signIn();
    return unsubscribe;
  }, [authClient]);

  useEffect(() => keepLinksSignedIn(authClient), [authClient]);
  useEffect(() => announceCookieLogin(authClient), [authClient]);

  /** `isFollowing`: another tab has signed this browser out, only this page is left. */
  const handleLogout = (isFollowing: boolean) => {
    if (!isFollowing) {
      // A reload may find a session in the cookie that is still to be ended.
      window.history.replaceState(null, "");
      tellOtherTabs({ kind: "signed-out", isWipe: isSharedApp });
    }
    // The iPad app still keeps the token of the IDE for saving in the background.
    const nativeHost = new NativeHostAdapter();
    nativeHost.setAuthToken(null);
    void (isFollowing ? authClient.followLogout() : authClient.logout())
      .then(
        () => setSignInMessage({ kind: "notice", textDe: "Abgemeldet." }),
        () => setSignInMessage({ kind: "error", textDe: LOGOUT_FAILED_DE }),
      )
      .finally(() => {
        if (isSharedApp) {
          // The app still holds the cookies of the school login, which only a wipe removes.
          void nativeHost.wipeSharedDevice();
        }
      });
  };

  // Every account gets a cockpit of its own, so nothing passes from one to another, not even a late
  // answer. Signing in again to the same account keeps everything.
  return (
    <AccountCockpit
      key={principal?.userId ?? ""}
      authClient={authClient}
      principal={principal}
      authPending={authPending}
      signInMessage={signInMessage}
      onClearSignInMessage={() => setSignInMessage(null)}
      isSharedApp={isSharedApp}
      sharedDeviceChecked={isSharedApp || sharedDeviceTicked}
      onSharedDeviceChange={setSharedDeviceChecked}
      sessionExpired={sessionExpired}
      onLogout={handleLogout}
    />
  );
}

/** How signing in or out went, for the sign-in page. */
interface SignInMessage {
  readonly kind: "notice" | "error";
  readonly textDe: string;
  readonly onRetry?: () => void;
}

interface AccountCockpitProps {
  readonly authClient: AuthClient;
  /** Null: the sign-in page. */
  readonly principal: Principal | null;
  readonly authPending: boolean;
  readonly signInMessage: SignInMessage | null;
  readonly onClearSignInMessage: () => void;
  /** The iPad app runs on a shared device, so the box stays ticked. */
  readonly isSharedApp: boolean;
  /** While somebody is signed in: whether the session is one for a shared device. */
  readonly sharedDeviceChecked: boolean;
  readonly onSharedDeviceChange: (checked: boolean) => void;
  /** The page keeps its content, but nothing can be loaded or saved until signing in again. */
  readonly sessionExpired: boolean;
  readonly onLogout: (isFollowing: boolean) => void;
}

function AccountCockpit({
  authClient,
  principal,
  authPending,
  signInMessage,
  onClearSignInMessage,
  isSharedApp,
  sharedDeviceChecked,
  onSharedDeviceChange,
  sessionExpired,
  onLogout,
}: AccountCockpitProps) {
  const userId = principal?.userId ?? null;
  const [tab, setTab] = useState<CockpitTab>("lesson");
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Viewport width & accessible "Mehr" menu state
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== "undefined" ? window.innerWidth : 1024,
  );
  const [moreMenuOpen, setMoreMenuOpen] = useState<boolean>(false);
  const moreButtonRef = useRef<HTMLButtonElement | null>(null);
  const moreDialogRef = useRef<HTMLDivElement | null>(null);

  // Shared Course & Assignment selection (persists across all tabs)
  const [courses, setCourses] = useState<readonly CourseSummary[]>([]);
  const [selectedCourseId, setSelectedCourseId] = useState<string>("");
  const [assignments, setAssignments] = useState<readonly AssignmentSummary[]>(
    [],
  );
  const [assignmentsLoading, setAssignmentsLoading] = useState<boolean>(false);
  const [selectedAssignmentId, setSelectedAssignmentId] = useState<string>("");
  /** „Alle Aufgaben“ in the filters; the lesson keeps its own assignment meanwhile. */
  const [showsAllAssignments, setShowsAllAssignments] = useState<boolean>(false);
  const selectAssignment = (assignmentId: string) => {
    setShowsAllAssignments(assignmentId.length === 0);
    if (assignmentId.length > 0) {
      setSelectedAssignmentId(assignmentId);
    }
  };
  const grading = useGradingState();
  const [openHelpCount, setOpenHelpCount] = useState<number>(0);
  // The open editor survives switching tabs or courses, so nothing typed gets lost.
  const [editing, setEditing] = useState<{
    readonly assignmentId: string;
    readonly courseId: string;
  } | null>(null);
  const editorDirtyRef = useRef<boolean>(false);
  const handleEditorDirtyChange = useCallback((dirty: boolean) => {
    editorDirtyRef.current = dirty;
  }, []);
  const confirmDiscardEditor = () =>
    !editorDirtyRef.current || window.confirm(DISCARD_CHANGES_QUESTION);

  // Replies that arrive after another course was selected must not show up there.
  const selectedCourseIdRef = useRef<string>(selectedCourseId);
  selectedCourseIdRef.current = selectedCourseId;
  const assignmentsRequestRef = useRef<number>(0);

  // Collapsible Course & Assignment creation drawer (behind explicit action)
  const [showCreateForms, setShowCreateForms] = useState<boolean>(false);
  const [newCourseTitle, setNewCourseTitle] = useState<string>("");
  const [newCourseSlug, setNewCourseSlug] = useState<string>("");
  const [newCourseYear, setNewCourseYear] = useState<string>("2026/27");
  const [newAssignTitle, setNewAssignTitle] = useState<string>("");
  const [newAssignSlug, setNewAssignSlug] = useState<string>("");
  const [newAssignKind, setNewAssignKind] =
    useState<ModuleKind>("struktogramm");
  const [newAssignPreset, setNewAssignPreset] =
    useState<PedagogicalPreset>("practice");

  // Beamer session & dual-solution projection controls
  const [activeBeamer, setActiveBeamer] =
    useState<ActiveBeamerSession | null>(null);
  const [beamerCandidates, setBeamerCandidates] = useState<
    readonly BeamerCandidate[]
  >([]);
  const [beamerPreviewState, setBeamerPreviewState] =
    useState<BeamerProjectionState>(() =>
      createInitialBeamerProjectionState("Noch keine Lösung ausgewählt."),
    );
  const beamerPreviewGuardRef = useRef<BeamerFetchGuard | null>(null);
  if (beamerPreviewGuardRef.current === null) {
    beamerPreviewGuardRef.current = createBeamerFetchGuard();
  }
  const beamerCandidatesGuardRef = useRef<BeamerFetchGuard | null>(null);
  if (beamerCandidatesGuardRef.current === null) {
    beamerCandidatesGuardRef.current = createBeamerFetchGuard();
  }
  const [primaryWorkspaceId, setPrimaryWorkspaceId] = useState<string>("");
  const [secondaryWorkspaceId, setSecondaryWorkspaceId] = useState<string>("");
  const [compareMode, setCompareMode] = useState<BeamerCompareMode>("split");
  const [activePane, setActivePane] = useState<BeamerActivePane>("a");
  const [fontScale, setFontScale] = useState<BeamerFontScale>("lg");
  const [lineWrap, setLineWrap] = useState<boolean>(false);
  const [paused, setPaused] = useState<boolean>(false);
  const [excerptStartText, setExcerptStartText] = useState<string>("");
  const [excerptEndText, setExcerptEndText] = useState<string>("");
  const [highlightText, setHighlightText] = useState<string>("");
  const [secondaryExcerptStartText, setSecondaryExcerptStartText] =
    useState<string>("");
  const [secondaryExcerptEndText, setSecondaryExcerptEndText] =
    useState<string>("");
  const [secondaryHighlightText, setSecondaryHighlightText] =
    useState<string>("");

  // Bug Triage state
  const [bugClusters, setBugClusters] = useState<readonly BugClusterSummary[]>(
    [],
  );

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", "light");
  }, []);

  useEffect(() => {
    const onResize = () => {
      setViewportWidth(window.innerWidth);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Accessible focus trap + Escape handling for "Mehr" menu dialog
  useEffect(() => {
    if (!moreMenuOpen) {
      return;
    }
    const getFocusables = (): HTMLElement[] => {
      const dialog = moreDialogRef.current;
      if (dialog === null) {
        return [];
      }
      return Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
        ),
      );
    };
    getFocusables()[0]?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setMoreMenuOpen(false);
        moreButtonRef.current?.focus();
        return;
      }
      if (event.key === "Tab") {
        const dialog = moreDialogRef.current;
        const focusables = getFocusables();
        if (dialog === null || focusables.length === 0) {
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement;
        if (!dialog.contains(active)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        } else if (event.shiftKey && active === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && active === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [moreMenuOpen]);

  const apiFetch = useCallback(
    async (path: string, init: RequestInit = {}): Promise<Response> => {
      const sentAs = authClient.getPrincipal();
      const res = await authClient.sendWithCurrentCsrfToken(async () => {
        if ((authClient.getPrincipal()?.userId ?? null) !== userId) {
          throw new Error("Hier ist jetzt ein anderes Konto angemeldet.");
        }
        const headers = authClient.buildAuthHeaders({
          includeCsrf: init.method !== undefined && init.method !== "GET",
          extra: {
            Accept: "application/json",
            ...(init.body !== undefined
              ? { "Content-Type": "application/json" }
              : {}),
            ...(init.headers as Record<string, string> | undefined),
          },
        });
        return fetch(path, {
          ...init,
          headers,
          credentials: authClient.getCredentialsMode(),
        });
      });
      if (await isSignInOver(res)) {
        authClient.reportUnauthorized(sentAs);
      }
      return res;
    },
    [authClient, userId],
  );

  const loadCourses = useCallback(async () => {
    const res = await apiFetch(`${OIDE_API_PREFIX}/courses`);
    if (!res.ok) {
      throw new Error(`Kurse konnten nicht geladen werden (HTTP ${res.status})`);
    }
    const list = (await res.json()) as CourseSummary[];
    setCourses(list);
    setSelectedCourseId((prev) =>
      prev.length > 0 && list.some((c) => c.id === prev)
        ? prev
        : (list[0]?.id ?? ""),
    );
  }, [apiFetch]);

  const loadAssignments = useCallback(
    async (courseId: string) => {
      if (courseId.length === 0) {
        setAssignments([]);
        return;
      }
      assignmentsRequestRef.current += 1;
      const requestNo = assignmentsRequestRef.current;
      const isOutdated = () =>
        requestNo !== assignmentsRequestRef.current ||
        courseId !== selectedCourseIdRef.current;
      setAssignmentsLoading(true);
      try {
        const res = await apiFetch(
          `${OIDE_API_PREFIX}/courses/${encodeURIComponent(courseId)}/assignments`,
        );
        if (isOutdated()) {
          return;
        }
        if (!res.ok) {
          throw new Error(
            `Aufgaben konnten nicht geladen werden (HTTP ${res.status})`,
          );
        }
        const list = (await res.json()) as AssignmentSummary[];
        if (!isOutdated()) {
          setAssignments(sortArchivedLast(list));
        }
      } finally {
        if (requestNo === assignmentsRequestRef.current) {
          setAssignmentsLoading(false);
        }
      }
    },
    [apiFetch],
  );

  const loadOpenHelpCount = useCallback(
    async (courseId: string) => {
      if (courseId.length === 0) {
        setOpenHelpCount(0);
        return;
      }
      try {
        const res = await apiFetch(
          `${OIDE_API_PREFIX}/courses/${encodeURIComponent(courseId)}/help-requests`,
        );
        if (!res.ok) {
          return;
        }
        const data = (await res.json()) as {
          requests?: readonly unknown[];
        };
        if (courseId === selectedCourseIdRef.current) {
          setOpenHelpCount(data.requests?.length ?? 0);
        }
      } catch {
        // Ignore transient background count errors
      }
    },
    [apiFetch],
  );

  const loadBugClusters = useCallback(async () => {
    const res = await apiFetch(`${OIDE_API_PREFIX}/cockpit/bug-clusters`);
    if (!res.ok) {
      throw new Error(
        `Fehlermeldungen konnten nicht geladen werden (HTTP ${res.status})`,
      );
    }
    setBugClusters((await res.json()) as BugClusterSummary[]);
  }, [apiFetch]);

  const resetBeamerState = useCallback(() => {
    beamerPreviewGuardRef.current?.invalidate();
    beamerCandidatesGuardRef.current?.invalidate();
    setActiveBeamer(null);
    setBeamerCandidates([]);
    setBeamerPreviewState(
      clearBeamerProjectionState("Noch keine Lösung ausgewählt."),
    );
    setPrimaryWorkspaceId("");
    setSecondaryWorkspaceId("");
    setExcerptStartText("");
    setExcerptEndText("");
    setHighlightText("");
    setSecondaryExcerptStartText("");
    setSecondaryExcerptEndText("");
    setSecondaryHighlightText("");
    setPaused(false);
  }, []);

  const loadBeamerWorkspacesPreview = useCallback(
    async (beamerToken: string) => {
      const guard = beamerPreviewGuardRef.current!;
      const { seq, signal } = guard.beginFetch();
      let res: Response;
      try {
        res = await fetch(`${OIDE_API_PREFIX}/beamer/workspaces`, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${beamerToken}`,
            Accept: "application/json",
          },
          credentials: "omit",
          signal,
        });
      } catch (err: unknown) {
        if (err instanceof DOMException && err.name === "AbortError") {
          return;
        }
        return;
      }
      if (!guard.isCurrent(seq)) {
        return;
      }
      if (res.status === 401 || res.status === 403) {
        resetBeamerState();
        setErrorMsg(BEAMER_SESSION_ENDED_DE);
        return;
      }
      if (!res.ok) {
        return;
      }
      const list = (await res.json()) as BeamerWorkspaceView[];
      if (!guard.isCurrent(seq)) {
        return;
      }
      setBeamerPreviewState((prev) => reconcileBeamerWorkspaces(prev, list));
    },
    [resetBeamerState],
  );

  const loadBeamerCandidates = useCallback(
    async (courseId: string, assignmentId: string, beamerToken?: string) => {
      const guard = beamerCandidatesGuardRef.current!;
      const { seq, signal } = guard.beginFetch();
      const qs =
        assignmentId.length > 0
          ? `?assignmentId=${encodeURIComponent(assignmentId)}`
          : "";
      let res: Response;
      try {
        res = await apiFetch(
          `${OIDE_API_PREFIX}/courses/${encodeURIComponent(courseId)}/beamer-candidates${qs}`,
          { signal },
        );
      } catch (err: unknown) {
        if (err instanceof DOMException && err.name === "AbortError") {
          return;
        }
        throw err;
      }
      if (!guard.isCurrent(seq)) {
        return;
      }
      if (res.status === 401 || res.status === 403) {
        resetBeamerState();
        throw new Error(
          `Beamer-Zugriff nicht mehr berechtigt (HTTP ${res.status})`,
        );
      }
      if (!res.ok) {
        throw new Error(
          `Beamer-Kandidaten konnten nicht geladen werden (HTTP ${res.status})`,
        );
      }
      const list = (await res.json()) as BeamerCandidate[];
      if (!guard.isCurrent(seq)) {
        return;
      }
      setBeamerCandidates(list);
      setPrimaryWorkspaceId((prev) =>
        prev.length > 0 && list.some((c) => c.workspaceId === prev)
          ? prev
          : (list[0]?.workspaceId ?? ""),
      );
      setSecondaryWorkspaceId((prev) =>
        prev.length > 0 && list.some((c) => c.workspaceId === prev) ? prev : "",
      );
      if (beamerToken !== undefined) {
        await loadBeamerWorkspacesPreview(beamerToken);
      }
    },
    [apiFetch, loadBeamerWorkspacesPreview, resetBeamerState],
  );

  // Subscribe to the active Beamer SSE stream so student opt-outs immediately purge
  // the revoked solution from the Cockpit preview & candidate list as well!
  useEffect(() => {
    if (activeBeamer === null) {
      return;
    }
    let cancelled = false;
    const token = activeBeamer.session.token;
    const courseId = activeBeamer.courseId;
    const assignmentId = activeBeamer.assignmentId;

    const sseClient = new FetchSSEClient({
      topics: [activeBeamer.session.streamTopic as RealtimeTopic],
      getHeaders: () => ({
        Authorization: `Bearer ${token}`,
      }),
      getCredentialsMode: () => "omit",
      onStatusChange: (status) => {
        if (!cancelled && status === "open") {
          void loadBeamerCandidates(courseId, assignmentId, token).catch(
            () => {},
          );
        }
      },
      onEvent: (event: RealtimeEvent) => {
        if (cancelled) {
          return;
        }
        if (event.type === "beamer.optout" && event.optedOut) {
          // Invalidate any in-flight stale fetches immediately before purging RAM.
          beamerPreviewGuardRef.current?.invalidate();
          beamerCandidatesGuardRef.current?.invalidate();
          setBeamerPreviewState((prev) => applyBeamerOptOutEvent(prev, event));
          setBeamerCandidates((prev) => {
            const remaining = prev.filter(
              (c) => c.workspaceId !== event.workspaceId,
            );
            setPrimaryWorkspaceId((curPrimary) => {
              if (curPrimary !== event.workspaceId) {
                return curPrimary;
              }
              return remaining[0]?.workspaceId ?? "";
            });
            setSecondaryWorkspaceId((curSecondary) =>
              curSecondary === event.workspaceId ? "" : curSecondary,
            );
            return remaining;
          });
          setNotice("Eine Lösung wurde zurückgezogen und sofort entfernt.");
          void loadBeamerWorkspacesPreview(token).catch(() => {});
        }
      },
    });

    sseClient.connect();
    return () => {
      cancelled = true;
      beamerPreviewGuardRef.current?.invalidate();
      beamerCandidatesGuardRef.current?.invalidate();
      void sseClient.disconnect();
    };
  }, [activeBeamer, loadBeamerCandidates, loadBeamerWorkspacesPreview]);

  useEffect(() => {
    // Signing in again brings another principal object.
    setErrorMsg(null);
    if (principal === null) {
      return;
    }
    return reportFailure(loadCourses(), "Fehler beim Laden der Kurse", setErrorMsg);
  }, [loadCourses, principal]);

  useEffect(() => {
    if (principal === null || selectedCourseId.length === 0) {
      setAssignments([]);
      setOpenHelpCount(0);
      return;
    }
    void loadOpenHelpCount(selectedCourseId);
    return reportFailure(
      loadAssignments(selectedCourseId),
      "Fehler beim Laden der Aufgaben",
      setErrorMsg,
    );
  }, [loadAssignments, loadOpenHelpCount, principal, selectedCourseId]);

  useEffect(() => {
    if (principal === null || tab !== "bugs") {
      return;
    }
    return reportFailure(
      loadBugClusters(),
      "Fehler beim Laden der Fehlermeldungen",
      setErrorMsg,
    );
  }, [loadBugClusters, principal, tab]);

  const selectedCourse =
    courses.find((c) => c.id === selectedCourseId) ?? null;

  const assignmentSelection = useMemo(
    () =>
      resolveAssignmentSelectionState(
        assignments,
        selectedAssignmentId,
        assignmentsLoading,
      ),
    [assignments, selectedAssignmentId, assignmentsLoading],
  );

  const effectiveAssignment = assignmentSelection.effectiveAssignment;
  const activeAssignmentId =
    assignmentSelection.status === "missing"
      ? ""
      : (effectiveAssignment?.id ?? "");
  const filterAssignmentId = showsAllAssignments ? "" : activeAssignmentId;

  const canEdit =
    selectedCourse !== null &&
    principal !== null &&
    canManageCourse(selectedCourse.role, principal.schoolRole);
  const isEditorVisible =
    editing !== null && tab === "lesson" && editing.courseId === selectedCourseId;
  const archivedCount = assignments.filter(
    (a) => a.visibility === "archived",
  ).length;

  const handleSelectCourse = useCallback((courseId: string) => {
    setSelectedCourseId(courseId);
  }, []);

  const handleSelectTab = useCallback((nextTab: CockpitTab) => {
    setTab(nextTab);
    setMoreMenuOpen(false);
  }, []);

  const hasUnsavedInput = () => editorDirtyRef.current || grading.hasDrafts;
  // Somebody signed out in another tab. Unsaved input waits for its account, unless the device is
  // for everybody or is to be ready for the next person.
  const followSignOutRef = useRef<(isWipe: boolean) => void>(() => {});
  followSignOutRef.current = (isWipe) => {
    if (principal === null) {
      return;
    }
    if (isWipe || sharedDeviceChecked || !hasUnsavedInput()) {
      onLogout(true);
    } else {
      void authClient.endOwnSession();
    }
  };
  useEffect(
    () =>
      listenToOtherTabs((message) => {
        if (message.kind === "signed-out") {
          followSignOutRef.current(message.isWipe);
        } else {
          followCookieLogin(authClient, message);
        }
      }),
    [authClient],
  );

  const confirmAccount = (nextUserId: string) =>
    nextUserId === userId ||
    !hasUnsavedInput() ||
    window.confirm(
      "Das ist ein anderes Konto. Deine nicht gespeicherten Eingaben gehen dabei verloren. Trotzdem wechseln?",
    );

  /** Resolves to an error message, or null after signing in. */
  const handleDevLogin = async (): Promise<string | null> => {
    setErrorMsg(null);
    setNotice(null);
    onClearSignInMessage();
    return devLogin().catch(
      () => "Dev-Login fehlgeschlagen. Bitte prüfe die Internetverbindung.",
    );
  };

  const devLogin = async (): Promise<string | null> => {
    const res = await fetch(`${OIDE_API_PREFIX}/auth/dev-login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      credentials: "omit",
      body: JSON.stringify({
        username: "demo-teacher",
        displayName: "Lehrkraft (Dev)",
        role: "teacher",
        sharedDevice: sharedDeviceChecked,
        mode: "bearer",
      }),
    });
    if (res.status === 404) {
      return "Dev-Login ist auf diesem Server deaktiviert (OIDE_DEV_AUTH_ENABLED=false).";
    }
    if (!res.ok) {
      return `Dev-Login fehlgeschlagen (HTTP ${res.status})`;
    }
    const data = (await res.json()) as {
      accessToken: string;
      expiresAt: string;
      principal: Principal;
    };
    if (!confirmAccount(data.principal.userId)) {
      return null;
    }
    authClient.setAccessToken(data.accessToken, data.expiresAt);
    await authClient.fetchMe();
    return null;
  };

  const handleCreateCourse = async (event: Event) => {
    event.preventDefault();
    setErrorMsg(null);
    setNotice(null);
    const title = newCourseTitle.trim();
    const schoolYear = newCourseYear.trim() || "2026/27";
    const slug = buildCourseCanonicalSlug(schoolYear, title, newCourseSlug);
    if (title.length === 0) {
      setErrorMsg("Bitte einen Kurstitel eingeben.");
      return;
    }
    const res = await apiFetch(`${OIDE_API_PREFIX}/courses`, {
      method: "POST",
      body: JSON.stringify({
        slug,
        title,
        schoolYear,
      }),
    });
    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as {
        message?: string;
      };
      setErrorMsg(
        errBody.message ??
          `Kurs konnte nicht angelegt werden (HTTP ${res.status})`,
      );
      return;
    }
    const created = (await res.json()) as CourseSummary;
    setNewCourseTitle("");
    setNewCourseSlug("");
    await loadCourses();
    setSelectedCourseId(created.id);
    setSelectedAssignmentId("");
    setShowCreateForms(false);
    setNotice(`Kurs „${created.title}“ angelegt.`);
  };

  const handleCreateAssignment = async (event: Event) => {
    event.preventDefault();
    setErrorMsg(null);
    setNotice(null);
    if (selectedCourseId.length === 0) {
      setErrorMsg("Bitte zuerst einen Kurs auswählen.");
      return;
    }
    const title = newAssignTitle.trim();
    const slug = buildAssignmentCanonicalSlug(
      selectedCourse?.slug ?? "kurs",
      title,
      newAssignSlug,
    );
    if (title.length === 0) {
      setErrorMsg("Bitte einen Aufgabentitel eingeben.");
      return;
    }
    // The new assignment opens in the editor and replaces the one that is open there.
    if (!confirmDiscardEditor()) {
      return;
    }
    const res = await apiFetch(
      `${OIDE_API_PREFIX}/courses/${encodeURIComponent(selectedCourseId)}/assignments`,
      {
        method: "POST",
        body: JSON.stringify({
          slug,
          title,
          moduleKind: newAssignKind,
          preset: newAssignPreset,
        }),
      },
    );
    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as {
        message?: string;
      };
      setErrorMsg(
        errBody.message ??
          `Aufgabe konnte nicht angelegt werden (HTTP ${res.status})`,
      );
      return;
    }
    const created = (await res.json()) as AssignmentSummary;
    setNewAssignTitle("");
    setNewAssignSlug("");
    setShowCreateForms(false);
    if (selectedCourseIdRef.current !== created.courseId) {
      setNotice(`Aufgabe „${created.title}“ erstellt.`);
      return;
    }
    await loadAssignments(created.courseId);
    setSelectedAssignmentId(created.id);
    setEditing({ assignmentId: created.id, courseId: created.courseId });
    setNotice(
      `Aufgabe „${created.title}“ (${getModuleKindLabelDe(created.moduleKind)}) erstellt. Ergänze jetzt Auftrag und Startdateien.`,
    );
  };

  const handleAssignmentChanged = (message: string) => {
    setErrorMsg(null);
    setNotice(message);
    // Not the course of this render: another one may have been selected while saving.
    void loadAssignments(selectedCourseIdRef.current).catch((err: unknown) => {
      setErrorMsg(
        err instanceof Error ? err.message : "Fehler beim Laden der Aufgaben",
      );
    });
  };

  /** The next one becomes the default; a deleted selection would warn about a missing assignment. */
  const handleAssignmentDeleted = (assignmentId: string) => {
    setAssignments((prev) => prev.filter((a) => a.id !== assignmentId));
    setSelectedAssignmentId((prev) => (prev === assignmentId ? "" : prev));
  };

  /** The task in the IDE; it opens in a new tab, so the cockpit stays as it is. */
  const getIdeHref = (assign: AssignmentSummary | undefined): string => {
    const course = courses.find((c) => c.id === assign?.courseId);
    return assign === undefined || course === undefined
      ? formatIdeRoute({ kind: "home" })
      : formatIdeRoute({
          kind: "assignment",
          courseSlug: course.slug,
          assignmentSlug: assign.slug,
        });
  };

  const renderAssignmentRow = (assign: AssignmentSummary) => {
    const isSelected = assign.id === activeAssignmentId;
    return (
      <li
        key={assign.id}
        class={`oide-ctrl-list-item${isSelected ? " oide-ctrl-list-item--accent" : ""}`}
      >
        <button
          type="button"
          class="oide-ctrl-assignment-pick"
          aria-pressed={isSelected}
          onClick={() => selectAssignment(assign.id)}
        >
          <span class="oide-ctrl-full-title">{assign.title}</span>
          <span class="oide-ctrl-row" style={{ marginTop: "4px" }}>
            <span class="oide-ctrl-badge">
              {getModuleKindLabelDe(assign.moduleKind)}
            </span>
            <span class="oide-ctrl-badge">{getPresetLabelDe(assign.preset)}</span>
            {isSelected ? (
              <span class="oide-ctrl-badge oide-ctrl-badge--accent">
                Ausgewählt
              </span>
            ) : null}
          </span>
        </button>
        <span class="oide-ctrl-row">
          {canEdit ? (
            <button
              type="button"
              class="oide-btn oide-ctrl-touch-btn"
              aria-label={`${assign.title} bearbeiten`}
              onClick={() => {
                if (!confirmDiscardEditor()) {
                  return;
                }
                setNotice(null);
                setEditing({
                  assignmentId: assign.id,
                  courseId: assign.courseId,
                });
              }}
            >
              Bearbeiten
            </button>
          ) : null}
          <a
            href={getIdeHref(assign)}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`${assign.title} in der IDE öffnen`}
            class="oide-btn oide-ctrl-touch-btn oide-ctrl-link-btn"
          >
            <ExpandIcon size={14} />
            <span>IDE</span>
          </a>
        </span>
      </li>
    );
  };

  const handleStartBeamer = async () => {
    setErrorMsg(null);
    setNotice(null);
    if (selectedCourseId.length === 0) {
      setErrorMsg("Bitte zuerst einen Kurs auswählen.");
      return;
    }
    const boundAssignmentId = filterAssignmentId;
    const res = await apiFetch(
      `${OIDE_API_PREFIX}/courses/${encodeURIComponent(selectedCourseId)}/beamer-sessions`,
      {
        method: "POST",
        body: JSON.stringify(
          boundAssignmentId.length > 0
            ? { assignmentId: boundAssignmentId }
            : {},
        ),
      },
    );
    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as {
        message?: string;
      };
      setErrorMsg(
        errBody.message ?? `Beamer-Sitzung fehlgeschlagen (HTTP ${res.status})`,
      );
      return;
    }
    const created = (await res.json()) as BeamerSessionCreateResponse;
    const boundCourseId = selectedCourseId;
    setActiveBeamer({
      session: created,
      courseId: boundCourseId,
      assignmentId: boundAssignmentId,
    });
    await loadBeamerCandidates(boundCourseId, boundAssignmentId, created.token);
    setNotice("Beamer-Sitzung gestartet (anonym, 4 Stunden gültig).");
  };

  const parsedPrimaryHighlights = useMemo(
    () => parseHighlightLinesInput(highlightText),
    [highlightText],
  );
  const parsedSecondaryHighlights = useMemo(
    () => parseHighlightLinesInput(secondaryHighlightText),
    [secondaryHighlightText],
  );

  const handleTogglePreviewHighlight = useCallback(
    (pane: "a" | "b", lineNumber: number) => {
      if (pane === "a") {
        const next = parsedPrimaryHighlights.includes(lineNumber)
          ? parsedPrimaryHighlights.filter((n) => n !== lineNumber)
          : [...parsedPrimaryHighlights, lineNumber];
        setHighlightText(formatHighlightLinesInput(next));
      } else {
        const next = parsedSecondaryHighlights.includes(lineNumber)
          ? parsedSecondaryHighlights.filter((n) => n !== lineNumber)
          : [...parsedSecondaryHighlights, lineNumber];
        setSecondaryHighlightText(formatHighlightLinesInput(next));
      }
    },
    [parsedPrimaryHighlights, parsedSecondaryHighlights],
  );

  const handleStageProjection = async (overrides?: {
    primaryId?: string;
    secondaryId?: string;
    nextPaused?: boolean;
    nextActivePane?: BeamerActivePane;
  }) => {
    if (activeBeamer === null) {
      setErrorMsg("Bitte zuerst eine Beamer-Sitzung starten.");
      return;
    }
    const pId = overrides?.primaryId ?? primaryWorkspaceId;
    const sId = overrides?.secondaryId ?? secondaryWorkspaceId;
    const effectivePaused = overrides?.nextPaused ?? paused;
    const effectiveActivePane = overrides?.nextActivePane ?? activePane;

    const primaryCandidate = beamerCandidates.find(
      (c) => c.workspaceId === pId,
    );
    if (primaryCandidate === undefined) {
      setErrorMsg("Bitte eine freigegebene Lösung A auswählen.");
      return;
    }
    const secondaryCandidate =
      sId.length > 0 && sId !== pId
        ? beamerCandidates.find((c) => c.workspaceId === sId)
        : undefined;

    setErrorMsg(null);
    const excerptStartLine = parseOptionalPositiveInt(excerptStartText);
    const excerptEndLine = parseOptionalPositiveInt(excerptEndText);
    const secondaryExcerptStartLine = parseOptionalPositiveInt(
      secondaryExcerptStartText,
    );
    const secondaryExcerptEndLine = parseOptionalPositiveInt(
      secondaryExcerptEndText,
    );

    const effectiveMode: BeamerCompareMode =
      secondaryCandidate !== undefined
        ? compareMode === "single"
          ? "split"
          : compareMode
        : "single";

    const res = await apiFetch(`${OIDE_API_PREFIX}/beamer/stage`, {
      method: "POST",
      body: JSON.stringify({
        beamerToken: activeBeamer.session.token,
        workspaceId: primaryCandidate.workspaceId,
        slotId: primaryCandidate.slotId,
        anonymousLabel: primaryCandidate.anonymousLabel,
        ...(secondaryCandidate !== undefined
          ? {
              secondaryWorkspaceId: secondaryCandidate.workspaceId,
              secondarySlotId: secondaryCandidate.slotId,
              secondaryAnonymousLabel: secondaryCandidate.anonymousLabel,
            }
          : {}),
        compareMode: effectiveMode,
        activePane: effectiveActivePane,
        fontScale,
        lineWrap,
        paused: effectivePaused,
        ...(excerptStartLine !== undefined ? { excerptStartLine } : {}),
        ...(excerptEndLine !== undefined ? { excerptEndLine } : {}),
        highlightLines: parsedPrimaryHighlights,
        ...(secondaryExcerptStartLine !== undefined
          ? { secondaryExcerptStartLine }
          : {}),
        ...(secondaryExcerptEndLine !== undefined
          ? { secondaryExcerptEndLine }
          : {}),
        secondaryHighlightLines: parsedSecondaryHighlights,
      }),
    });

    if (!res.ok) {
      const errBody = await readErrorBody(res);
      if (errBody.code === INVALID_BEAMER_TOKEN) {
        resetBeamerState();
        setErrorMsg(BEAMER_SESSION_ENDED_DE);
        return;
      }
      setErrorMsg(
        errBody.message ?? `Projektion fehlgeschlagen (HTTP ${res.status})`,
      );
      return;
    }
    setNotice(
      secondaryCandidate !== undefined
        ? `${primaryCandidate.anonymousLabel} & ${secondaryCandidate.anonymousLabel} werden im Beamer verglichen.`
        : `${primaryCandidate.anonymousLabel} wird auf dem Beamer projiziert.`,
    );
  };

  const handleTriageUpdate = async (
    clusterId: string,
    patch: { status?: BugClusterStatus; agentApproved?: boolean },
  ) => {
    setErrorMsg(null);
    setNotice(null);
    const res = await apiFetch(
      `${OIDE_API_PREFIX}/cockpit/bug-clusters/${encodeURIComponent(clusterId)}/triage`,
      {
        method: "PATCH",
        body: JSON.stringify(patch),
      },
    );
    if (res.status === 409) {
      const errBody = (await res.json().catch(() => ({}))) as {
        message?: string;
      };
      setErrorMsg(
        `Klausur-Quarantäne-Sperre (409): ${errBody.message ?? "Cluster darf erst nach Klausur-Freigabe für den Agenten freigegeben werden."}`,
      );
      return;
    }
    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as {
        message?: string;
      };
      setErrorMsg(
        errBody.message ?? `Triage fehlgeschlagen (HTTP ${res.status})`,
      );
      return;
    }
    await loadBugClusters();
    setNotice(`Cluster #${clusterId} aktualisiert.`);
  };

  const handleDownloadRepro = async (publicId: string) => {
    setErrorMsg(null);
    const res = await apiFetch(
      `${OIDE_API_PREFIX}/cockpit/bug-reports/${encodeURIComponent(publicId)}/bundle`,
    );
    if (!res.ok) {
      setErrorMsg(
        `Repro-Bundle konnte nicht geladen werden (HTTP ${res.status})`,
      );
      return;
    }
    const jsonText = JSON.stringify(await res.json(), null, 2);
    const blob = new Blob([jsonText], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${publicId}-repro.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const beamerOpenUrl =
    activeBeamer !== null
      ? buildBeamerUrl(
          activeBeamer.session.token,
          activeBeamer.session.streamTopic,
        )
      : null;

  const shownError = errorMsg ?? (signInMessage?.kind === "error" ? signInMessage.textDe : null);
  /** Nobody can sign in for now, and it is not known whether somebody still is. */
  const retrySignIn = errorMsg === null ? signInMessage?.onRetry : undefined;
  const shownNotice = notice ?? (signInMessage?.kind === "notice" ? signInMessage.textDe : null);

  const schoolLoginHref = buildSchoolLoginHref({
    returnTo: "/cockpit",
    sharedDevice: sharedDeviceChecked,
  });

  const { primary: primaryNavItems, overflow: overflowNavItems } = useMemo(
    () => partitionCockpitNavItems(viewportWidth),
    [viewportWidth],
  );
  const moreSummary = useMemo(
    () => getMoreMenuSummary(tab, overflowNavItems),
    [tab, overflowNavItems],
  );

  // Anonymous Beamer preview workspaces (strictly 0 PII, resolved from /api/v2/beamer/workspaces)
  const primaryCandidate =
    beamerCandidates.find((c) => c.workspaceId === primaryWorkspaceId) ?? null;
  const secondaryCandidate =
    secondaryWorkspaceId.length > 0 &&
    secondaryWorkspaceId !== primaryWorkspaceId
      ? (beamerCandidates.find((c) => c.workspaceId === secondaryWorkspaceId) ??
        null)
      : null;

  const previewPrimaryWs = resolveDisplayedWorkspace(
    beamerPreviewState,
    primaryCandidate?.slotId ?? null,
  );
  const previewSecondaryWs = resolveDisplayedWorkspace(
    beamerPreviewState,
    secondaryCandidate?.slotId ?? null,
  );

  return (
    <div class="oide-shell" data-theme="light" data-profile="sek2">
      <header class="oide-zone-a">
        <div class="oide-topbar-inner">
          <div class="oide-topbar-group oide-topbar-left">
            <strong class="oide-topbar-title">Lehrer-Cockpit</strong>
            <a
              href="/app"
              class="oide-btn oide-btn--ghost oide-btn--compact oide-ctrl-link-btn"
            >
              <ExpandIcon size={13} />
              <span>IDE</span>
            </a>
          </div>
          <div class="oide-topbar-group oide-topbar-right">
            {principal !== null ? (
              <>
                <span class="oide-ctrl-user-pill">
                  <span class="oide-ctrl-user-name">
                    {principal.displayName}
                  </span>
                </span>
                <button
                  type="button"
                  class="oide-btn oide-btn--compact"
                  onClick={() => {
                    if (
                      (editorDirtyRef.current || grading.hasDrafts) &&
                      !window.confirm(DISCARD_CHANGES_QUESTION)
                    ) {
                      return;
                    }
                    resetBeamerState();
                    setErrorMsg(null);
                    setNotice(null);
                    onLogout(false);
                  }}
                >
                  Abmelden
                </button>
              </>
            ) : authPending || retrySignIn !== undefined ? null : (
              <>
                <a
                  href={schoolLoginHref}
                  class="oide-btn oide-btn--primary oide-btn--compact oide-ctrl-link-btn"
                >
                  Schul-Login
                </a>
                <button
                  type="button"
                  class="oide-btn oide-btn--compact"
                  onClick={() => void handleDevLogin().then(setErrorMsg)}
                >
                  Dev-Login
                </button>
              </>
            )}
          </div>
        </div>
      </header>

      <main class="oide-ctrl-main">
        <div class="oide-ctrl-container">
          {sessionExpired && principal !== null ? (
            <SessionExpiredBanner
              authClient={authClient}
              loginHref={schoolLoginHref}
              cookieLogin={!sharedDeviceChecked && !isInNativeApp()}
              onDevLogin={handleDevLogin}
              confirmAccount={confirmAccount}
            />
          ) : shownError !== null ? (
            <div role="alert" class="oide-ctrl-banner oide-ctrl-banner--error">
              <span>{shownError}</span>
              {retrySignIn !== undefined ? (
                <button
                  type="button"
                  class="oide-btn oide-btn--compact"
                  onClick={retrySignIn}
                >
                  Erneut versuchen
                </button>
              ) : null}
            </div>
          ) : null}

          {shownNotice !== null ? (
            <div
              role="status"
              class="oide-ctrl-banner oide-ctrl-banner--success"
            >
              <span>{shownNotice}</span>
            </div>
          ) : null}

          {principal === null && authPending ? (
            <div class="oide-ctrl-signin-wrap">
              <p role="status" class="oide-ctrl-signin-desc">
                Anmeldung wird geprüft…
              </p>
            </div>
          ) : principal === null && retrySignIn !== undefined ? null : principal === null ? (
            <div class="oide-ctrl-signin-wrap">
              <section
                class="oide-ctrl-signin-card"
                aria-label="Anmeldung Lehrkraft"
              >
                <div>
                  <h1 class="oide-ctrl-signin-title">Lehrer-Cockpit</h1>
                  <p class="oide-ctrl-signin-desc" style={{ marginTop: "8px" }}>
                    Melde dich als Lehrkraft über den Schul-Login (OIDC) oder im
                    Entwicklungsmodus per Dev-Login an, um Unterricht,
                    Live-Hilfe, Beamer-Projektion, SpeedGrader und Prüfungen zu
                    steuern.
                  </p>
                </div>
                <div class="oide-ctrl-signin-actions">
                  <a
                    href={schoolLoginHref}
                    class="oide-btn oide-btn--primary oide-ctrl-link-btn"
                  >
                    Schul-Login (OIDC)
                  </a>
                  <button
                    type="button"
                    class="oide-btn"
                    onClick={() => void handleDevLogin().then(setErrorMsg)}
                  >
                    Dev-Login (Lehrkraft)
                  </button>
                  <label class="oide-checkbox">
                    <input
                      type="checkbox"
                      checked={sharedDeviceChecked}
                      disabled={isSharedApp}
                      onChange={(e) => onSharedDeviceChange(e.currentTarget.checked)}
                    />
                    <span>Gemeinsames Gerät: nicht angemeldet bleiben</span>
                  </label>
                </div>
              </section>
            </div>
          ) : (
            <>
              <nav aria-label="Cockpit-Bereiche" class="oide-ctrl-nav">
                <div class="oide-ctrl-nav-bar">
                  <div role="tablist" class="oide-ctrl-tablist">
                    {primaryNavItems.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        role="tab"
                        aria-selected={tab === item.id}
                        class="oide-tab oide-ctrl-nav-tab"
                        onClick={() => handleSelectTab(item.id)}
                      >
                        {renderTabIcon(item.id)}
                        <span class="oide-ctrl-nav-label">
                          {item.shortLabel}
                        </span>
                        {item.id === "help" && openHelpCount > 0 ? (
                          <span
                            class="oide-ctrl-count-pill"
                            aria-label={`${openHelpCount} offene Hilferufe`}
                          >
                            {openHelpCount}
                          </span>
                        ) : null}
                      </button>
                    ))}
                  </div>

                  {overflowNavItems.length > 0 ? (
                    <button
                      ref={moreButtonRef}
                      type="button"
                      class={`oide-tab oide-ctrl-nav-tab oide-ctrl-more-btn${moreSummary.hasActiveOverflow ? " oide-ctrl-more-btn--active" : ""}`}
                      aria-haspopup="dialog"
                      aria-expanded={moreMenuOpen}
                      aria-controls="cockpit-more-dialog"
                      aria-current={
                        moreSummary.hasActiveOverflow ? "page" : undefined
                      }
                      onClick={() => setMoreMenuOpen((open) => !open)}
                    >
                      <span class="oide-ctrl-nav-label">
                        {moreSummary.label}
                      </span>
                      <span aria-hidden="true" class="oide-ctrl-nav-caret">
                        ▾
                      </span>
                    </button>
                  ) : null}
                </div>
              </nav>

              {assignmentSelection.warningMessage !== null ? (
                <div
                  role="status"
                  class="oide-ctrl-banner oide-ctrl-banner--warning"
                >
                  <div
                    class="oide-ctrl-row"
                    style={{ justifyContent: "space-between", width: "100%" }}
                  >
                    <span>{assignmentSelection.warningMessage}</span>
                    {tab !== "lesson" ? (
                      <button
                        type="button"
                        class="oide-btn oide-ctrl-touch-btn"
                        onClick={() => handleSelectTab("lesson")}
                      >
                        Aufgabe wählen
                      </button>
                    ) : null}
                  </div>
                </div>
              ) : null}

              {moreMenuOpen ? (
                <div
                  class="oide-ctrl-menu-backdrop"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    moreButtonRef.current?.focus();
                  }}
                >
                  <div
                    id="cockpit-more-dialog"
                    ref={moreDialogRef}
                    role="dialog"
                    aria-modal="true"
                    aria-label="Weitere Cockpit-Bereiche"
                    class="oide-ctrl-menu-dialog"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div class="oide-ctrl-menu-header">
                      <h2 class="oide-ctrl-subheading">Weitere Bereiche</h2>
                      <button
                        type="button"
                        class="oide-btn oide-ctrl-touch-btn"
                        onClick={() => {
                          setMoreMenuOpen(false);
                          moreButtonRef.current?.focus();
                        }}
                      >
                        Schließen
                      </button>
                    </div>
                    <ul class="oide-ctrl-menu-list">
                      {overflowNavItems.map((item) => {
                        const isActive = tab === item.id;
                        return (
                          <li key={item.id}>
                            <button
                              type="button"
                              class={`oide-ctrl-menu-item${isActive ? " oide-ctrl-menu-item--active" : ""}`}
                              aria-current={isActive ? "page" : undefined}
                              onClick={() => handleSelectTab(item.id)}
                            >
                              <span class="oide-ctrl-menu-item-icon">
                                {renderTabIcon(item.id)}
                              </span>
                              <span class="oide-ctrl-menu-item-body">
                                <span class="oide-ctrl-menu-item-title">
                                  {item.label}
                                </span>
                                <span class="oide-ctrl-menu-item-desc">
                                  {item.description}
                                </span>
                              </span>
                              {isActive ? (
                                <span class="oide-ctrl-badge oide-ctrl-badge--accent">
                                  Aktiv
                                </span>
                              ) : null}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                </div>
              ) : null}

              {tab === "lesson" ? (
                <section
                  aria-label="Laufende Stunde"
                  class="oide-ctrl-section"
                >
                  {/* Primary compact "Unterricht" summary card */}
                  <div class="oide-ctrl-card oide-ctrl-lesson-hero">
                    <div class="oide-ctrl-lesson-header">
                      <div class="oide-ctrl-lesson-title-block">
                        <span class="oide-ctrl-eyebrow">Aktuelle Stunde</span>
                        <h1 class="oide-ctrl-lesson-title">
                          {selectedCourse !== null
                            ? selectedCourse.title
                            : "Noch kein Kurs ausgewählt"}
                        </h1>
                        {effectiveAssignment !== null ? (
                          <div class="oide-ctrl-lesson-assignment">
                            <span class="oide-ctrl-lesson-assignment-title">
                              {effectiveAssignment.title}
                            </span>
                            <div class="oide-ctrl-row">
                              <span class="oide-ctrl-badge oide-ctrl-badge--accent">
                                {getModuleKindLabelDe(
                                  effectiveAssignment.moduleKind,
                                )}
                              </span>
                              <span class="oide-ctrl-badge">
                                {getPresetLabelDe(effectiveAssignment.preset)}
                              </span>
                              <span
                                class={`oide-ctrl-badge${openHelpCount > 0 ? " oide-ctrl-badge--warning" : " oide-ctrl-badge--success"}`}
                              >
                                {openHelpCount === 0
                                  ? "Keine offenen Hilferufe"
                                  : `${openHelpCount} offene${openHelpCount === 1 ? "r Hilferuf" : " Hilferufe"}`}
                              </span>
                            </div>
                          </div>
                        ) : (
                          <div class="oide-ctrl-row" style={{ marginTop: "6px" }}>
                            <span
                              class={`oide-ctrl-badge${openHelpCount > 0 ? " oide-ctrl-badge--warning" : " oide-ctrl-badge--success"}`}
                            >
                              {openHelpCount === 0
                                ? "Keine offenen Hilferufe"
                                : `${openHelpCount} offene${openHelpCount === 1 ? "r Hilferuf" : " Hilferufe"}`}
                            </span>
                          </div>
                        )}
                      </div>

                      <div class="oide-ctrl-lesson-selectors">
                        <div class="oide-ctrl-field">
                          <span class="oide-ctrl-field-label">
                            Kurs wechseln ({courses.length})
                          </span>
                          {courses.length === 0 ? (
                            <span class="oide-ctrl-subtitle">
                              Noch kein Kurs vorhanden.
                            </span>
                          ) : (
                            <ul
                              aria-label="Verfügbare Kurse"
                              class="oide-ctrl-course-chips"
                            >
                              {courses.map((c) => {
                                const isCurrent = c.id === selectedCourseId;
                                return (
                                  <li key={c.id}>
                                    <button
                                      type="button"
                                      class={`oide-ctrl-course-chip${isCurrent ? " oide-ctrl-course-chip--active" : ""}`}
                                      aria-current={
                                        isCurrent ? "true" : undefined
                                      }
                                      onClick={() => handleSelectCourse(c.id)}
                                    >
                                      {c.title}
                                    </button>
                                  </li>
                                );
                              })}
                            </ul>
                          )}
                        </div>

                        <label class="oide-ctrl-field">
                          <span class="oide-ctrl-field-label">Aufgabe</span>
                          <select
                            aria-label="Aktuelle Aufgabe"
                            class="oide-select oide-ctrl-select oide-ctrl-touch-select"
                            value={activeAssignmentId}
                            disabled={assignments.length === 0}
                            onChange={(e) =>
                              selectAssignment(e.currentTarget.value)
                            }
                          >
                            {assignments.length === 0 ? (
                              <option value="">Keine Aufgabe im Kurs</option>
                            ) : activeAssignmentId.length === 0 ? (
                              <option value="">Bitte Aufgabe wählen…</option>
                            ) : null}
                            {assignments.map((a) => (
                              <option key={a.id} value={a.id}>
                                {getAssignmentOptionLabel(a)}
                              </option>
                            ))}
                          </select>
                        </label>
                      </div>
                    </div>

                    {/* Direct classroom actions for IDE, Hilfe, Beamer */}
                    <div class="oide-ctrl-action-row">
                      <a
                        href={getIdeHref(assignments.find((a) => a.id === activeAssignmentId))}
                        target="_blank"
                        rel="noopener noreferrer"
                        class="oide-btn oide-btn--primary oide-ctrl-touch-btn oide-ctrl-link-btn"
                      >
                        <ExpandIcon size={15} />
                        <span>In IDE öffnen</span>
                      </a>
                      <button
                        type="button"
                        class="oide-btn oide-ctrl-touch-btn"
                        onClick={() => handleSelectTab("help")}
                      >
                        <HandIcon size={15} />
                        <span>
                          Hilfe{openHelpCount > 0 ? ` (${openHelpCount})` : ""}
                        </span>
                      </button>
                      <button
                        type="button"
                        class="oide-btn oide-ctrl-touch-btn"
                        onClick={() => handleSelectTab("beamer")}
                      >
                        <EyeIcon size={15} />
                        <span>
                          {activeBeamer !== null
                            ? "Beamer (aktiv)"
                            : "Beamer steuern"}
                        </span>
                      </button>
                      <button
                        type="button"
                        class="oide-btn oide-btn--ghost oide-ctrl-touch-btn"
                        aria-expanded={showCreateForms}
                        aria-controls="cockpit-create-drawer"
                        onClick={() => setShowCreateForms((prev) => !prev)}
                      >
                        <span>
                          {showCreateForms
                            ? "Anlegen ausblenden"
                            : "Kurs / Aufgabe anlegen"}
                        </span>
                      </button>
                    </div>
                  </div>

                  {/* Creation forms kept behind explicit action */}
                  {showCreateForms ? (
                    <div
                      id="cockpit-create-drawer"
                      class="oide-ctrl-grid-2"
                    >
                      <section class="oide-ctrl-card">
                        <div>
                          <h2 class="oide-ctrl-heading">Neuen Kurs anlegen</h2>
                          <p class="oide-ctrl-subtitle">
                            Kurstitel genügt — der kanonische Slug wird
                            automatisch erzeugt.
                          </p>
                        </div>
                        <form
                          onSubmit={(e) => void handleCreateCourse(e)}
                          style={{
                            display: "flex",
                            flexDirection: "column",
                            gap: "10px",
                          }}
                        >
                          <input
                            type="text"
                            class="oide-ctrl-input"
                            placeholder="Kurstitel (z. B. EF Informatik Kurs 1)"
                            value={newCourseTitle}
                            onInput={(e) =>
                              setNewCourseTitle(e.currentTarget.value)
                            }
                          />
                          <div class="oide-ctrl-row-nowrap">
                            <input
                              type="text"
                              class="oide-ctrl-input"
                              placeholder="Schuljahr (z. B. 2026/27)"
                              value={newCourseYear}
                              onInput={(e) =>
                                setNewCourseYear(e.currentTarget.value)
                              }
                            />
                            <input
                              type="text"
                              class="oide-ctrl-input"
                              placeholder="Slug (optional)"
                              value={newCourseSlug}
                              onInput={(e) =>
                                setNewCourseSlug(e.currentTarget.value)
                              }
                            />
                          </div>
                          <button
                            type="submit"
                            class="oide-btn oide-btn--primary oide-ctrl-touch-btn"
                          >
                            Kurs anlegen
                          </button>
                        </form>
                      </section>

                      <section class="oide-ctrl-card">
                        <div>
                          <h2 class="oide-ctrl-heading">
                            Neue Aufgabe anlegen
                          </h2>
                          <p class="oide-ctrl-subtitle">
                            Für Kurs:{" "}
                            <strong>
                              {selectedCourse?.title ?? "Bitte Kurs wählen"}
                            </strong>
                          </p>
                        </div>
                        <form
                          onSubmit={(e) => void handleCreateAssignment(e)}
                          style={{
                            display: "flex",
                            flexDirection: "column",
                            gap: "10px",
                          }}
                        >
                          <input
                            type="text"
                            class="oide-ctrl-input"
                            placeholder="Aufgabentitel (z. B. Vorzeichen prüfen)"
                            value={newAssignTitle}
                            onInput={(e) =>
                              setNewAssignTitle(e.currentTarget.value)
                            }
                          />
                          <div class="oide-ctrl-row-nowrap">
                            <select
                              aria-label="Modultyp"
                              class="oide-select oide-ctrl-select"
                              value={newAssignKind}
                              onChange={(e) =>
                                setNewAssignKind(
                                  e.currentTarget.value as ModuleKind,
                                )
                              }
                              style={{ flex: "1 1 auto" }}
                            >
                              {MODULE_KIND_OPTIONS.map((k) => (
                                <option key={k.id} value={k.id}>
                                  {k.label}
                                </option>
                              ))}
                            </select>
                            <select
                              aria-label="Modus"
                              class="oide-select oide-ctrl-select"
                              value={newAssignPreset}
                              onChange={(e) =>
                                setNewAssignPreset(
                                  e.currentTarget.value as PedagogicalPreset,
                                )
                              }
                            >
                              {PRESET_OPTIONS.map((p) => (
                                <option key={p.id} value={p.id}>
                                  {p.label}
                                </option>
                              ))}
                            </select>
                          </div>
                          <input
                            type="text"
                            class="oide-ctrl-input"
                            placeholder="Slug (optional)"
                            value={newAssignSlug}
                            onInput={(e) =>
                              setNewAssignSlug(e.currentTarget.value)
                            }
                          />
                          <button
                            type="submit"
                            class="oide-btn oide-btn--primary oide-ctrl-touch-btn"
                            disabled={selectedCourseId.length === 0}
                          >
                            Aufgabe erstellen
                          </button>
                        </form>
                      </section>
                    </div>
                  ) : null}

                  {/* Existing assignments list FIRST (readable full titles, zero hover dependency) */}
                  {!isEditorVisible ? (
                    <section class="oide-ctrl-card">
                      <div>
                        <h2 class="oide-ctrl-heading">Aufgaben im Kurs</h2>
                        <p class="oide-ctrl-subtitle">
                          {assignments.length - archivedCount} Aufgabe(n)
                          verfügbar · Tippen zum Auswählen für Hilfe, Beamer und
                          Bewertung.
                        </p>
                      </div>

                      <ul class="oide-ctrl-list">
                        {assignments
                          .filter((a) => a.visibility !== "archived")
                          .map(renderAssignmentRow)}
                        {assignments.length === archivedCount ? (
                          <li class="oide-ctrl-empty">
                            Keine Aufgaben in diesem Kurs. Nutze „Kurs / Aufgabe
                            anlegen“, um eine erste Aufgabe zu erstellen.
                          </li>
                        ) : null}
                      </ul>

                      {archivedCount > 0 ? (
                        <details class="oide-ctrl-details">
                          <summary class="oide-ctrl-details-summary">
                            Archivierte Aufgaben ({archivedCount})
                          </summary>
                          <ul
                            class="oide-ctrl-list"
                            style={{ marginTop: "10px" }}
                          >
                            {assignments
                              .filter((a) => a.visibility === "archived")
                              .map(renderAssignmentRow)}
                          </ul>
                        </details>
                      ) : null}
                    </section>
                  ) : null}

                  {/* Technical metadata tucked inside collapsible <details> */}
                  <details class="oide-ctrl-details" hidden={isEditorVisible}>
                    <summary class="oide-ctrl-details-summary">
                      Technische Details (Slugs &amp; Sicherheitsstatus)
                    </summary>
                    <div class="oide-ctrl-details-body">
                      {selectedCourse !== null ? (
                        <div>
                          <strong>Kurs-Slug:</strong>{" "}
                          <code>{selectedCourse.slug}</code> · Schuljahr:{" "}
                          {selectedCourse.schoolYear}
                        </div>
                      ) : null}
                      {effectiveAssignment !== null ? (
                        <div>
                          <strong>Aufgaben-Slug:</strong>{" "}
                          <code>{effectiveAssignment.slug}</code>
                        </div>
                      ) : null}
                      <div>
                        <strong>Bereich:</strong> Zone 2 (Control ·
                        frame-ancestors &apos;none&apos; · 0 Execution-Worker ·
                        {courses.length} Kurs(e))
                      </div>
                    </div>
                  </details>
                </section>
              ) : null}

              {editing !== null ? (
                <div hidden={!isEditorVisible}>
                  <AssignmentEditor
                    key={editing.assignmentId}
                    assignmentId={editing.assignmentId}
                    apiFetch={apiFetch}
                    onChanged={handleAssignmentChanged}
                    onDeleted={() => handleAssignmentDeleted(editing.assignmentId)}
                    onClose={() =>
                      setEditing((open) =>
                        open?.assignmentId === editing.assignmentId ? null : open,
                      )
                    }
                    onDirtyChange={handleEditorDirtyChange}
                  />
                </div>
              ) : null}

              {tab === "help" ? (
                <HelpQueuePanel
                  courses={courses}
                  selectedCourseId={selectedCourseId}
                  onSelectCourse={handleSelectCourse}
                  selectedAssignmentTitle={effectiveAssignment?.title ?? null}
                  onOpenAssignment={() => handleSelectTab("lesson")}
                  onQueueCountChange={setOpenHelpCount}
                  sessionExpired={sessionExpired}
                  apiFetch={apiFetch}
                  onNotice={setNotice}
                  onError={setErrorMsg}
                />
              ) : null}

              {tab === "speedgrader" ? (
                <SpeedGraderPanel
                  courses={courses}
                  selectedCourseId={selectedCourseId}
                  onSelectCourse={handleSelectCourse}
                  assignments={assignments}
                  assignmentId={filterAssignmentId}
                  onSelectAssignment={selectAssignment}
                  grading={grading}
                  sessionExpired={sessionExpired}
                  apiFetch={apiFetch}
                  onNotice={setNotice}
                  onError={setErrorMsg}
                />
              ) : null}

              {tab === "oral" ? (
                <OralExamPanel
                  courses={courses}
                  selectedCourseId={selectedCourseId}
                  onSelectCourse={handleSelectCourse}
                  assignments={assignments}
                  assignmentId={filterAssignmentId}
                  onSelectAssignment={selectAssignment}
                  grading={grading}
                  sessionExpired={sessionExpired}
                  apiFetch={apiFetch}
                  onNotice={setNotice}
                  onError={setErrorMsg}
                />
              ) : null}

              {tab === "exams" ? (
                <ExamControlPanel
                  courses={courses}
                  selectedCourseId={selectedCourseId}
                  onSelectCourse={handleSelectCourse}
                  assignments={assignments}
                  sessionExpired={sessionExpired}
                  apiFetch={apiFetch}
                  onNotice={setNotice}
                  onError={setErrorMsg}
                />
              ) : null}

              {tab === "beamer" ? (
                <section class="oide-ctrl-section" aria-label="Beamer-Steuerung">
                  <div class="oide-ctrl-card">
                    <div>
                      <h2 class="oide-ctrl-heading">
                        Beamer-Steuerung (Anonym · 0 Namen)
                      </h2>
                      <p class="oide-ctrl-subtitle">
                        Projiziere eine oder zwei freigegebene anonyme Lösungen
                        mit Ausschnitt, Schriftgröße, Zeilenumbruch und
                        markierten Zeilen. Opt-out und Widerruf wirken sofort —
                        auch bei Pause.
                      </p>
                    </div>

                    <div class="oide-ctrl-toolbar">
                      <select
                        aria-label="Kurs für Beamer"
                        class="oide-select oide-ctrl-select oide-ctrl-touch-select"
                        value={selectedCourseId}
                        onChange={(e) =>
                          handleSelectCourse(e.currentTarget.value)
                        }
                      >
                        {courses.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.title}
                          </option>
                        ))}
                      </select>
                      <select
                        aria-label="Aufgabe filtern (optional)"
                        class="oide-select oide-ctrl-select oide-ctrl-touch-select"
                        value={filterAssignmentId}
                        onChange={(e) =>
                          selectAssignment(e.currentTarget.value)
                        }
                      >
                        <option value="">Alle Aufgaben im Kurs</option>
                        {assignments.map((a) => (
                          <option key={a.id} value={a.id}>
                            {getAssignmentOptionLabel(a)}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        class="oide-btn oide-btn--primary oide-ctrl-touch-btn"
                        onClick={() => void handleStartBeamer()}
                        disabled={selectedCourseId.length === 0}
                      >
                        <EyeIcon size={15} />
                        <span>
                          {activeBeamer !== null
                            ? "Neue Sitzung starten"
                            : "Beamer-Sitzung starten"}
                        </span>
                      </button>
                      {beamerOpenUrl !== null ? (
                        <a
                          href={beamerOpenUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          class="oide-btn oide-btn--primary oide-ctrl-touch-btn oide-ctrl-link-btn"
                        >
                          <ExpandIcon size={15} />
                          <span>Beamer-Fenster öffnen</span>
                        </a>
                      ) : null}
                      {activeBeamer !== null ? (
                        <button
                          type="button"
                          class="oide-btn oide-ctrl-touch-btn"
                          onClick={() =>
                            void loadBeamerCandidates(
                              activeBeamer.courseId,
                              activeBeamer.assignmentId,
                              activeBeamer.session.token,
                            )
                          }
                        >
                          <HistoryIcon size={15} />
                          <span>Lösungen aktualisieren</span>
                        </button>
                      ) : null}
                    </div>
                  </div>

                  {activeBeamer !== null ? (
                    <>
                      <div class="oide-ctrl-card">
                        <h3 class="oide-ctrl-subheading">
                          Auswahl &amp; Darstellungsoptionen
                        </h3>

                        {beamerCandidates.length === 0 ? (
                          <div class="oide-ctrl-empty">
                            Keine freigegebenen Lösungen vorhanden (Klausuren
                            und Opt-out werden automatisch ausgeschlossen).
                          </div>
                        ) : (
                          <>
                            <div class="oide-ctrl-form-grid">
                              <label class="oide-ctrl-field">
                                <span class="oide-ctrl-field-label">
                                  Lösung A (Hauptansicht)
                                </span>
                                <select
                                  aria-label="Lösung A auswählen"
                                  class="oide-select oide-ctrl-select oide-ctrl-touch-select"
                                  value={primaryWorkspaceId}
                                  onChange={(e) => {
                                    const next = e.currentTarget.value;
                                    setPrimaryWorkspaceId(next);
                                    if (secondaryWorkspaceId === next) {
                                      setSecondaryWorkspaceId("");
                                    }
                                  }}
                                >
                                  <option value="">Bitte Lösung wählen…</option>
                                  {beamerCandidates.map((c) => (
                                    <option
                                      key={c.workspaceId}
                                      value={c.workspaceId}
                                    >
                                      {c.anonymousLabel} (
                                      {getModuleKindLabelDe(c.moduleKind)})
                                    </option>
                                  ))}
                                </select>
                              </label>

                              <label class="oide-ctrl-field">
                                <span class="oide-ctrl-field-label">
                                  Lösung B (optional für Vergleich)
                                </span>
                                <select
                                  aria-label="Lösung B für Vergleich auswählen"
                                  class="oide-select oide-ctrl-select oide-ctrl-touch-select"
                                  value={secondaryWorkspaceId}
                                  onChange={(e) =>
                                    setSecondaryWorkspaceId(
                                      e.currentTarget.value,
                                    )
                                  }
                                >
                                  <option value="">
                                    Keine (Einzelansicht)
                                  </option>
                                  {beamerCandidates
                                    .filter(
                                      (c) =>
                                        c.workspaceId !== primaryWorkspaceId,
                                    )
                                    .map((c) => (
                                      <option
                                        key={c.workspaceId}
                                        value={c.workspaceId}
                                      >
                                        {c.anonymousLabel} (
                                        {getModuleKindLabelDe(c.moduleKind)})
                                      </option>
                                    ))}
                                </select>
                              </label>
                            </div>

                            {/* Reading controls: font size, wrap, compare mode, pause */}
                            <div class="oide-ctrl-toolbar">
                              <label class="oide-ctrl-inline-field">
                                <span>Schriftgröße:</span>
                                <select
                                  aria-label="Beamer-Schriftgröße"
                                  class="oide-select oide-ctrl-select"
                                  value={fontScale}
                                  onChange={(e) =>
                                    setFontScale(
                                      e.currentTarget.value as BeamerFontScale,
                                    )
                                  }
                                >
                                  <option value="md">Normal</option>
                                  <option value="lg">Groß</option>
                                  <option value="xl">Sehr groß</option>
                                </select>
                              </label>

                              {secondaryCandidate !== null ? (
                                <label class="oide-ctrl-inline-field">
                                  <span>Vergleich:</span>
                                  <select
                                    aria-label="Vergleichsmodus"
                                    class="oide-select oide-ctrl-select"
                                    value={
                                      compareMode === "single"
                                        ? "split"
                                        : compareMode
                                    }
                                    onChange={(e) =>
                                      setCompareMode(
                                        e.currentTarget
                                          .value as BeamerCompareMode,
                                      )
                                    }
                                  >
                                    <option value="split">
                                      Nebeneinander (Full HD)
                                    </option>
                                    <option value="toggle">
                                      Im Wechsel (A / B)
                                    </option>
                                  </select>
                                </label>
                              ) : null}

                              {secondaryCandidate !== null &&
                              compareMode === "toggle" ? (
                                <div
                                  class="oide-ctrl-row"
                                  role="group"
                                  aria-label="Aktive Lösung im Wechselmodus"
                                >
                                  <button
                                    type="button"
                                    class={`oide-btn oide-ctrl-touch-btn${activePane === "a" ? " oide-btn--primary" : ""}`}
                                    onClick={() => {
                                      setActivePane("a");
                                      void handleStageProjection({
                                        nextActivePane: "a",
                                      });
                                    }}
                                  >
                                    Zeige A
                                  </button>
                                  <button
                                    type="button"
                                    class={`oide-btn oide-ctrl-touch-btn${activePane === "b" ? " oide-btn--primary" : ""}`}
                                    onClick={() => {
                                      setActivePane("b");
                                      void handleStageProjection({
                                        nextActivePane: "b",
                                      });
                                    }}
                                  >
                                    Zeige B
                                  </button>
                                </div>
                              ) : null}

                              <label class="oide-ctrl-toggle-label">
                                <input
                                  type="checkbox"
                                  checked={lineWrap}
                                  onChange={(e) =>
                                    setLineWrap(e.currentTarget.checked)
                                  }
                                />
                                <span>Zeilenumbruch</span>
                              </label>

                              <button
                                type="button"
                                class={`oide-btn oide-ctrl-touch-btn${paused ? " oide-btn--primary" : ""}`}
                                aria-pressed={paused}
                                onClick={() => {
                                  const nextPaused = !paused;
                                  setPaused(nextPaused);
                                  void handleStageProjection({
                                    nextPaused,
                                  });
                                }}
                              >
                                <span>
                                  {paused ? "Pausiert (Fortsetzen)" : "Pausieren"}
                                </span>
                              </button>
                            </div>

                            {/* Excerpt & highlighted lines for Solution A */}
                            <div class="oide-ctrl-excerpt-grid">
                              <label class="oide-ctrl-field">
                                <span class="oide-ctrl-field-label">
                                  Ausschnitt A · Von Zeile
                                </span>
                                <input
                                  type="number"
                                  min={1}
                                  class="oide-ctrl-input"
                                  placeholder="1"
                                  value={excerptStartText}
                                  onInput={(e) =>
                                    setExcerptStartText(e.currentTarget.value)
                                  }
                                />
                              </label>
                              <label class="oide-ctrl-field">
                                <span class="oide-ctrl-field-label">
                                  Ausschnitt A · Bis Zeile
                                </span>
                                <input
                                  type="number"
                                  min={1}
                                  class="oide-ctrl-input"
                                  placeholder="Ende"
                                  value={excerptEndText}
                                  onInput={(e) =>
                                    setExcerptEndText(e.currentTarget.value)
                                  }
                                />
                              </label>
                              <label class="oide-ctrl-field">
                                <span class="oide-ctrl-field-label">
                                  Markierte Zeilen A (z. B. 3, 5-7)
                                </span>
                                <input
                                  type="text"
                                  class="oide-ctrl-input"
                                  placeholder="z. B. 2, 5-8"
                                  value={highlightText}
                                  onInput={(e) =>
                                    setHighlightText(e.currentTarget.value)
                                  }
                                />
                              </label>
                            </div>

                            {/* Excerpt & highlighted lines for Solution B when comparing */}
                            {secondaryCandidate !== null ? (
                              <div class="oide-ctrl-excerpt-grid">
                                <label class="oide-ctrl-field">
                                  <span class="oide-ctrl-field-label">
                                    Ausschnitt B · Von Zeile
                                  </span>
                                  <input
                                    type="number"
                                    min={1}
                                    class="oide-ctrl-input"
                                    placeholder="1"
                                    value={secondaryExcerptStartText}
                                    onInput={(e) =>
                                      setSecondaryExcerptStartText(
                                        e.currentTarget.value,
                                      )
                                    }
                                  />
                                </label>
                                <label class="oide-ctrl-field">
                                  <span class="oide-ctrl-field-label">
                                    Ausschnitt B · Bis Zeile
                                  </span>
                                  <input
                                    type="number"
                                    min={1}
                                    class="oide-ctrl-input"
                                    placeholder="Ende"
                                    value={secondaryExcerptEndText}
                                    onInput={(e) =>
                                      setSecondaryExcerptEndText(
                                        e.currentTarget.value,
                                      )
                                    }
                                  />
                                </label>
                                <label class="oide-ctrl-field">
                                  <span class="oide-ctrl-field-label">
                                    Markierte Zeilen B (z. B. 4, 9-10)
                                  </span>
                                  <input
                                    type="text"
                                    class="oide-ctrl-input"
                                    placeholder="z. B. 4, 9-10"
                                    value={secondaryHighlightText}
                                    onInput={(e) =>
                                      setSecondaryHighlightText(
                                        e.currentTarget.value,
                                      )
                                    }
                                  />
                                </label>
                              </div>
                            ) : null}

                            <div class="oide-ctrl-toolbar">
                              <button
                                type="button"
                                class="oide-btn oide-btn--primary oide-ctrl-touch-btn"
                                onClick={() => void handleStageProjection()}
                              >
                                <EyeIcon size={15} />
                                <span>
                                  {secondaryCandidate !== null
                                    ? "Vergleich auf Beamer projizieren"
                                    : "Auf Beamer projizieren"}
                                </span>
                              </button>
                            </div>
                          </>
                        )}
                      </div>

                      {/* Anonymous Beamer preview without admin chrome or student names */}
                      {previewPrimaryWs !== null ? (
                        <div class="oide-ctrl-card">
                          <div class="oide-ctrl-row" style={{ justifyContent: "space-between" }}>
                            <div>
                              <h3 class="oide-ctrl-subheading">
                                Anonyme Beamer-Vorschau
                              </h3>
                              <p class="oide-ctrl-subtitle">
                                Tippe auf eine Codezeile, um sie direkt zu
                                markieren. Keine Schülernamen, keine
                                Ausführung.
                              </p>
                            </div>
                          </div>

                          <div
                            class="oide-ctrl-beamer-preview"
                            data-theme="hc-light"
                          >
                            <div
                              class={
                                previewSecondaryWs !== null
                                  ? "oide-beamer-compare-grid oide-beamer-compare-grid--preview"
                                  : undefined
                              }
                            >
                              <BeamerSolutionView
                                workspace={previewPrimaryWs}
                                displayLabel={
                                  primaryCandidate?.anonymousLabel ?? "Lösung A"
                                }
                                fontScale={fontScale}
                                lineWrap={lineWrap}
                                compact
                                options={{
                                  ...(parseOptionalPositiveInt(
                                    excerptStartText,
                                  ) !== undefined
                                    ? {
                                        excerptStartLine:
                                          parseOptionalPositiveInt(
                                            excerptStartText,
                                          ),
                                      }
                                    : {}),
                                  ...(parseOptionalPositiveInt(
                                    excerptEndText,
                                  ) !== undefined
                                    ? {
                                        excerptEndLine:
                                          parseOptionalPositiveInt(
                                            excerptEndText,
                                          ),
                                      }
                                    : {}),
                                  highlightLines: parsedPrimaryHighlights,
                                }}
                                onLineClick={(ln) =>
                                  handleTogglePreviewHighlight("a", ln)
                                }
                              />
                              {previewSecondaryWs !== null ? (
                                <BeamerSolutionView
                                  workspace={previewSecondaryWs}
                                  displayLabel={
                                    secondaryCandidate?.anonymousLabel ??
                                    "Lösung B"
                                  }
                                  fontScale={fontScale}
                                  lineWrap={lineWrap}
                                  compact
                                  options={{
                                    ...(parseOptionalPositiveInt(
                                      secondaryExcerptStartText,
                                    ) !== undefined
                                      ? {
                                          excerptStartLine:
                                            parseOptionalPositiveInt(
                                              secondaryExcerptStartText,
                                            ),
                                        }
                                      : {}),
                                    ...(parseOptionalPositiveInt(
                                      secondaryExcerptEndText,
                                    ) !== undefined
                                      ? {
                                          excerptEndLine:
                                            parseOptionalPositiveInt(
                                              secondaryExcerptEndText,
                                            ),
                                        }
                                      : {}),
                                    highlightLines: parsedSecondaryHighlights,
                                  }}
                                  onLineClick={(ln) =>
                                    handleTogglePreviewHighlight("b", ln)
                                  }
                                />
                              ) : null}
                            </div>
                          </div>
                        </div>
                      ) : null}

                      <details class="oide-ctrl-details">
                        <summary class="oide-ctrl-details-summary">
                          Technische Beamer-Details
                        </summary>
                        <div class="oide-ctrl-details-body">
                          <div>
                            <strong>Stream-Topic:</strong>{" "}
                            <code>{activeBeamer.session.streamTopic}</code>
                          </div>
                          <div>
                            <strong>Gültig bis:</strong>{" "}
                            {activeBeamer.session.expiresAt}
                          </div>
                          <div>
                            <strong>Freigegebene Lösungen:</strong>{" "}
                            {beamerCandidates.length}
                          </div>
                        </div>
                      </details>
                    </>
                  ) : null}
                </section>
              ) : null}

              {tab === "bugs" ? (
                <section class="oide-ctrl-section">
                  <div class="oide-ctrl-section-header">
                    <div>
                      <h2 class="oide-ctrl-heading">
                        Fehlermeldungen (Triage-Board)
                      </h2>
                      <p class="oide-ctrl-subtitle">
                        Gemeldete Bug-Cluster sichten, kategorisieren und bei
                        Bedarf für den Fix-Agenten freigeben.
                      </p>
                    </div>
                    <button
                      type="button"
                      class="oide-btn oide-ctrl-touch-btn"
                      onClick={() => void loadBugClusters()}
                    >
                      <HistoryIcon size={14} />
                      <span>Aktualisieren</span>
                    </button>
                  </div>

                  {bugClusters.length === 0 ? (
                    <div class="oide-ctrl-empty">
                      Aktuell liegen keine gemeldeten Bug-Cluster vor.
                    </div>
                  ) : (
                    <div class="oide-ctrl-list">
                      {bugClusters.map((cluster) => (
                        <div key={cluster.clusterId} class="oide-ctrl-card">
                          <div
                            class="oide-ctrl-row"
                            style={{ justifyContent: "space-between" }}
                          >
                            <div class="oide-ctrl-row">
                              <strong>{cluster.bestSamplePublicId}</strong>
                              <span class="oide-ctrl-badge">
                                {cluster.moduleKind}
                              </span>
                              <span class="oide-ctrl-badge">
                                {cluster.category}
                              </span>
                              <span
                                class="oide-ctrl-subtitle"
                                style={{ margin: 0 }}
                              >
                                {cluster.reportCount} Meldung(en)
                              </span>
                              {cluster.quarantineState ===
                              "exam_quarantine" ? (
                                <span class="oide-ctrl-badge oide-ctrl-badge--warning">
                                  Klausur-Quarantäne
                                </span>
                              ) : null}
                            </div>
                            <button
                              type="button"
                              class="oide-btn oide-btn--compact"
                              onClick={() =>
                                void handleDownloadRepro(
                                  cluster.bestSamplePublicId,
                                )
                              }
                            >
                              <DownloadIcon size={14} />
                              <span>Repro-JSON</span>
                            </button>
                          </div>

                          <div class="oide-ctrl-row" style={{ gap: "14px" }}>
                            <label
                              class="oide-ctrl-row"
                              style={{ gap: "6px", fontSize: "13px" }}
                            >
                              <span style={{ color: "var(--oide-fg-muted)" }}>
                                Status:
                              </span>
                              <select
                                aria-label={`Status für Cluster ${cluster.clusterId}`}
                                class="oide-select oide-ctrl-select"
                                value={cluster.status}
                                onChange={(e) =>
                                  void handleTriageUpdate(cluster.clusterId, {
                                    status: e.currentTarget
                                      .value as BugClusterStatus,
                                  })
                                }
                              >
                                {BUG_STATUSES.map((st) => (
                                  <option key={st} value={st}>
                                    {st}
                                  </option>
                                ))}
                              </select>
                            </label>

                            <label
                              class="oide-ctrl-row"
                              style={{
                                gap: "6px",
                                fontSize: "13px",
                                cursor: "pointer",
                              }}
                            >
                              <input
                                type="checkbox"
                                checked={cluster.agentApproved}
                                onChange={(e) =>
                                  void handleTriageUpdate(cluster.clusterId, {
                                    agentApproved: e.currentTarget.checked,
                                  })
                                }
                              />
                              <span>Für Agenten freigegeben</span>
                            </label>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              ) : null}
            </>
          )}
        </div>
      </main>
    </div>
  );
}
