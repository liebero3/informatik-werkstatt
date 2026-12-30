import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  type AssignmentSummary,
  type CourseSummary,
  type ModuleKind,
  type Principal,
  type SchoolRole,
  type ThemeId,
  type UiProfileId,
} from "@oide/contracts";
import {
  BookIcon,
  CloseIcon,
  DialogBox,
  EyeIcon,
  FlaskIcon,
  HistoryIcon,
  PlayIcon,
  StageIcon,
  TerminalIcon,
  TrashIcon,
  markdownToText,
} from "@oide/ui";
import {
  MODULE_LABELS_DE,
  filterAssignmentsByQuery,
  filterCoursesByQuery,
  formatDueMeta,
  formatRoleLabelDe,
  formatWorkStatusMeta,
  resolveAssignmentWorkStatus,
  type HomeContinueItem,
  type HomeDueItem,
  type HomeSummaryResponse,
  type WorkStatusBadgeMeta,
} from "./home-start-helpers.js";
import {
  UNFOCUSED_TOPIC_FOCUS,
  filterWorkshopsByModules,
  formatAllowedModulesSummaryDe,
  type ResolvedTopicFocus,
} from "./topic-focus.js";
import type { SchoolLoginLink } from "./session-expired.js";
import { AiFeedbackSettingPanel, type ApiFetch } from "./AiFeedbackSettingPanel.js";

export interface HomeStartViewProps {
  readonly apiFetch: ApiFetch;
  readonly principal: Principal | null;
  readonly sharedDevice: boolean;
  readonly devSharedDeviceChecked: boolean;
  readonly devAuthEnabled?: boolean;
  readonly authError: string | null;
  readonly schoolLogin: SchoolLoginLink;
  /** Shown instead of the login while it is not known whether somebody is signed in. */
  readonly signInStatus: string | null;
  readonly pendingRouteNotice: string | null;
  /** Replaces the plain `pendingRouteNotice` box when the notice offers actions. */
  readonly pendingRoutePanel?: ComponentChildren;
  readonly hasPendingDrafts?: boolean;
  readonly courses: readonly CourseSummary[];
  readonly coursesLoading?: boolean;
  readonly coursesError?: string | null;
  readonly selectedCourseId: string;
  readonly assignments: readonly AssignmentSummary[];
  readonly assignmentsLoading?: boolean;
  readonly assignmentsError?: string | null;
  readonly homeSummary?: HomeSummaryResponse | null;
  readonly homeSummaryLoading?: boolean;
  readonly homeSummaryError?: string | null;
  readonly theme: ThemeId;
  readonly profile: UiProfileId;
  /** Active topic focus (#162); filters free workshop switching without exam lockdown. */
  readonly topicFocus?: ResolvedTopicFocus;
  /** Non-alarming German hint when a disallowed workshop was blocked by topic focus. */
  readonly focusNotice?: string | null;
  readonly onDismissFocusNotice?: () => void;
  /** Hides the practice card only when exam mode forbids practice (#112/#212). */
  readonly hidePractice?: boolean;
  readonly onSelectCourse: (courseId: string) => void;
  readonly onOpenAssignment: (
    course: CourseSummary,
    assignment: AssignmentSummary,
  ) => void;
  readonly onContinueItem?: (item: HomeContinueItem) => void;
  readonly onOpenDueItem?: (item: HomeDueItem) => void;
  readonly onRetryCourses?: () => void;
  readonly onRetryAssignments?: () => void;
  readonly onRetryHomeSummary?: () => void;
  readonly onOpenWorkshop: (moduleKind: ModuleKind) => void;
  readonly onPrefetchWorkshop?: (moduleKind: ModuleKind) => void;
  readonly onOpenPractice: () => void;
  readonly onDevSharedDeviceChange: (checked: boolean) => void;
  readonly onDevLogin: (role: SchoolRole) => void;
  readonly onLogout: () => void;
  readonly onSharedWipe: () => void;
  readonly onThemeChange: (theme: ThemeId) => void;
  readonly onProfileChange: (profile: UiProfileId) => void;
}

/** Lets the shell scroll to the course list. */
export const HOME_COURSES_SECTION_ID = "oide-home-courses";

interface WorkshopCardSpec {
  readonly kind: ModuleKind;
  readonly title: string;
  readonly shortLabel: string;
  readonly badge: string;
  readonly description: string;
  readonly icon: ComponentChildren;
}

const WORKSHOP_CARDS: readonly WorkshopCardSpec[] = [
  {
    kind: "java",
    title: "Java 21",
    shortLabel: "Java",
    badge: "Sek II",
    description:
      "Objektorientierte Programmierung, NRW-Abitur-Klassen und Zeiger-Kamera.",
    icon: <TerminalIcon size={18} />,
  },
  {
    kind: "python",
    title: "Python",
    shortLabel: "Python",
    badge: "Diffkurs",
    description:
      "Skripte, Algorithmen und Turtle-Grafik direkt im Browser ausführen.",
    icon: <PlayIcon size={18} />,
  },
  {
    kind: "sql",
    title: "SQL",
    shortLabel: "SQL",
    badge: "Datenbanken",
    description:
      "Abfragen auf der Schuldatenbank „Instahub“ mit ER-Diagramm und Stepper.",
    icon: <BookIcon size={18} />,
  },
  {
    kind: "blocks",
    title: "Blöcke (Kl. 6)",
    shortLabel: "Blöcke",
    badge: "Kl. 6",
    description:
      "Visuelles Programmieren mit Bausteinen und interaktiver Bühne.",
    icon: <StageIcon size={18} />,
  },
  {
    kind: "web",
    title: "Web",
    shortLabel: "Web",
    badge: "HTML/CSS/JS",
    description:
      "Webseiten mit HTML, CSS und JavaScript in sicherer Live-Vorschau bauen.",
    icon: <EyeIcon size={18} />,
  },
  {
    kind: "automata",
    title: "Automaten",
    shortLabel: "Automaten",
    badge: "Q1/Q2",
    description:
      "DEA, NEA, Kellerautomaten und reguläre Grammatiken testen und prüfen.",
    icon: <FlaskIcon size={18} />,
  },
  {
    kind: "struktogramm",
    title: "Struktogramm",
    shortLabel: "Struktogramm",
    badge: "Algorithmen",
    description:
      "Nassi-Shneiderman-Diagramme entwerfen, als Pseudocode lesen und exportieren.",
    icon: <HistoryIcon size={18} />,
  },
];

const THEME_OPTIONS: readonly { readonly id: ThemeId; readonly label: string }[] = [
  { id: "light", label: "Hell" },
  { id: "dark", label: "Dunkel" },
  { id: "hc-light", label: "Beamer (HC Hell)" },
  { id: "hc-dark", label: "Kontrast (HC Dunkel)" },
];

const PROFILE_OPTIONS: readonly {
  readonly id: UiProfileId;
  readonly label: string;
}[] = [
  { id: "explorer", label: "Entdecker (Kl. 6)" },
  { id: "workshop", label: "Werkstatt (9/10)" },
  { id: "sek2", label: "Sek II / Abitur" },
];

function extractInstructionsSnippet(markdown: string | undefined): string {
  if (markdown === undefined) {
    return "";
  }
  const plain = markdownToText(markdown);
  if (plain.length <= 140) {
    return plain;
  }
  return `${plain.slice(0, 137).trimEnd()}…`;
}

function formatUpdatedAtDe(iso: string): string | null {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return date.toLocaleString("de-DE", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function getStatusPillStyle(tone: WorkStatusBadgeMeta["tone"]): Record<string, string | number> {
  switch (tone) {
    case "accent":
      return {
        background: "var(--oide-accent-soft)",
        color: "var(--oide-accent)",
        border: "1px solid var(--oide-border-strong)",
      };
    case "success":
      return {
        background: "var(--oide-success-soft, #ecfdf5)",
        color: "var(--oide-success, #0f766e)",
        border: "1px solid var(--oide-success, #0f766e)",
      };
    case "warning":
      return {
        background: "var(--oide-warning-soft, #fef3c7)",
        color: "var(--oide-fg)",
        border: "1px solid var(--oide-warning, #b45309)",
      };
    case "neutral":
      return {
        background: "var(--oide-surface-subtle)",
        color: "var(--oide-fg-muted)",
        border: "1px solid var(--oide-border)",
      };
  }
}

export function HomeStartView({
  apiFetch,
  principal,
  sharedDevice,
  devSharedDeviceChecked,
  devAuthEnabled = true,
  authError,
  schoolLogin,
  signInStatus,
  pendingRouteNotice,
  pendingRoutePanel = null,
  hasPendingDrafts = false,
  courses,
  coursesLoading = false,
  coursesError = null,
  selectedCourseId,
  assignments: allAssignments,
  assignmentsLoading = false,
  assignmentsError = null,
  homeSummary = null,
  homeSummaryLoading = false,
  homeSummaryError = null,
  theme,
  profile,
  topicFocus,
  focusNotice = null,
  onDismissFocusNotice,
  hidePractice = false,
  onSelectCourse,
  onOpenAssignment,
  onContinueItem,
  onOpenDueItem,
  onRetryCourses,
  onRetryAssignments,
  onRetryHomeSummary,
  onOpenWorkshop,
  onPrefetchWorkshop,
  onOpenPractice,
  onDevSharedDeviceChange,
  onDevLogin,
  onLogout,
  onSharedWipe,
  onThemeChange,
  onProfileChange,
}: HomeStartViewProps) {
  const selectedCourse =
    courses.find((course) => course.id === selectedCourseId) ?? courses[0] ?? null;

  const [wipeConfirmOpen, setWipeConfirmOpen] = useState(false);
  const [filterQuery, setFilterQuery] = useState("");
  const [isCompactViewport, setIsCompactViewport] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth < 840 : false,
  );
  const [headerControlsOpen, setHeaderControlsOpen] = useState(false);

  const wipeCancelRef = useRef<HTMLButtonElement | null>(null);
  const wipeTriggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const updateViewport = () => {
      const compact = window.innerWidth < 840;
      setIsCompactViewport(compact);
      if (!compact) {
        setHeaderControlsOpen(false);
      }
    };
    updateViewport();
    window.addEventListener("resize", updateViewport);
    return () => {
      window.removeEventListener("resize", updateViewport);
    };
  }, []);

  useEffect(() => {
    setFilterQuery("");
  }, [principal?.userId]);

  useEffect(() => {
    if (!sharedDevice || principal === null) {
      setWipeConfirmOpen(false);
    }
  }, [principal, sharedDevice]);

  const filteredCourses = useMemo(
    () => filterCoursesByQuery(courses, filterQuery),
    [courses, filterQuery],
  );

  const assignments = useMemo(
    () => allAssignments.filter((a) => a.visibility !== "archived"),
    [allAssignments],
  );
  const archivedAssignments = useMemo(
    () =>
      allAssignments.filter((a) => a.visibility === "archived" && a.startable !== false),
    [allAssignments],
  );

  const filteredAssignments = useMemo(
    () => filterAssignmentsByQuery(assignments, filterQuery, homeSummary),
    [assignments, filterQuery, homeSummary],
  );

  const latestItem = homeSummary?.latestItem ?? null;
  const upcomingDue = homeSummary?.upcomingDue ?? [];

  const firstOpenAssignment = useMemo(() => {
    if (selectedCourse === null || assignments.length === 0) {
      return null;
    }
    return assignments[0] ?? null;
  }, [assignments, selectedCourse]);

  const effectiveFocus = topicFocus ?? UNFOCUSED_TOPIC_FOCUS;
  const isTopicFocused = effectiveFocus.active;
  const visibleWorkshopCards = useMemo(
    () => filterWorkshopsByModules(WORKSHOP_CARDS, effectiveFocus.homeWorkshopModules),
    [effectiveFocus],
  );
  const fallbackWorkshopKind: ModuleKind | null = isTopicFocused
    ? (visibleWorkshopCards[0]?.kind ?? null)
    : profile === "explorer"
      ? "blocks"
      : "python";
  const fallbackNoCourseKind: ModuleKind | null = isTopicFocused
    ? (visibleWorkshopCards[0]?.kind ?? null)
    : profile === "explorer"
      ? "blocks"
      : "java";

  const showHeaderControls = !isCompactViewport || headerControlsOpen;

  return (
    <div
      data-profile={profile}
      style={{
        minHeight: "100dvh",
        width: "100%",
        maxWidth: "100%",
        overflowX: "clip",
        background: "var(--oide-bg)",
        color: "var(--oide-fg)",
        fontFamily: "var(--oide-font-sans)",
        display: "flex",
        flexDirection: "column",
      }}
    >
      <header
        aria-label="Startseite"
        style={{
          position: "sticky",
          top: 0,
          zIndex: 20,
          width: "100%",
          background: "var(--oide-surface)",
          borderBottom: "1px solid var(--oide-border)",
          padding: isCompactViewport ? "8px 12px" : "10px clamp(12px, 3vw, 28px)",
        }}
      >
        <div
          style={{
            maxWidth: "1160px",
            margin: "0 auto",
            display: "flex",
            flexDirection: "column",
            gap: showHeaderControls && isCompactViewport ? "10px" : "0px",
            minWidth: 0,
          }}
        >
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "8px",
              minWidth: 0,
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "10px",
                minWidth: 0,
              }}
            >
              <span
                style={{
                  width: isCompactViewport ? "28px" : "32px",
                  height: isCompactViewport ? "28px" : "32px",
                  borderRadius: "var(--oide-radius-sm)",
                  background: "var(--oide-accent-soft)",
                  color: "var(--oide-accent)",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  flexShrink: 0,
                }}
              >
                <TerminalIcon size={16} />
              </span>
              <div style={{ minWidth: 0 }}>
                <h1
                  style={{
                    margin: 0,
                    fontSize: isCompactViewport ? "15px" : "16px",
                    fontWeight: 600,
                    letterSpacing: "-0.01em",
                    lineHeight: 1.25,
                  }}
                >
                  Informatik-Werkstatt
                </h1>
                {!isCompactViewport ? (
                  <p
                    style={{
                      margin: 0,
                      fontSize: "12px",
                      color: "var(--oide-fg-muted)",
                      lineHeight: 1.2,
                    }}
                  >
                    Kurse, Aufgaben &amp; freie Werkstätten
                  </p>
                ) : null}
              </div>
            </div>

            {isCompactViewport ? (
              <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                <button
                  type="button"
                  class="oide-btn oide-btn--compact"
                  aria-expanded={headerControlsOpen}
                  aria-controls="oide-home-header-controls"
                  onClick={() => setHeaderControlsOpen((open) => !open)}
                >
                  {headerControlsOpen ? "Ansicht schließen" : "Profil & Ansicht"}
                </button>
              </div>
            ) : null}

            {!isCompactViewport ? (
              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  gap: "8px",
                  minWidth: 0,
                  maxWidth: "100%",
                }}
              >
                <select
                  aria-label="Altersprofil"
                  class="oide-select"
                  value={profile}
                  onChange={(event) =>
                    onProfileChange(event.currentTarget.value as UiProfileId)
                  }
                  style={{ maxWidth: "100%" }}
                >
                  {PROFILE_OPTIONS.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.label}
                    </option>
                  ))}
                </select>

                <select
                  aria-label="Farbschema"
                  class="oide-select"
                  value={theme}
                  onChange={(event) =>
                    onThemeChange(event.currentTarget.value as ThemeId)
                  }
                  style={{ maxWidth: "100%" }}
                >
                  {THEME_OPTIONS.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.label}
                    </option>
                  ))}
                </select>

                {principal !== null ? (
                  <>
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "6px",
                        padding: "4px 10px",
                        borderRadius: "999px",
                        background: "var(--oide-surface-subtle)",
                        fontSize: "12.5px",
                        fontWeight: 500,
                        maxWidth: "100%",
                      }}
                    >
                      <span>{principal.displayName}</span>
                      <span style={{ color: "var(--oide-fg-muted)" }}>
                        ({formatRoleLabelDe(principal.schoolRole)})
                      </span>
                      {sharedDevice ? (
                        <span style={{ color: "var(--oide-fg-muted)" }}>
                          · 0-Byte
                        </span>
                      ) : null}
                    </span>

                    {principal.schoolRole !== "student" ? (
                      <a
                        href="/cockpit"
                        class="oide-btn oide-btn--primary oide-btn--compact"
                      >
                        Lehrer-Cockpit
                      </a>
                    ) : null}

                    {sharedDevice ? (
                      <button
                        ref={wipeTriggerRef}
                        type="button"
                        class="oide-btn oide-btn--compact"
                        onClick={() => setWipeConfirmOpen(true)}
                      >
                        <TrashIcon size={14} />
                        <span>iPad leeren</span>
                      </button>
                    ) : null}

                    <button
                      type="button"
                      class="oide-btn oide-btn--compact"
                      onClick={onLogout}
                    >
                      Abmelden
                    </button>
                  </>
                ) : null}
              </div>
            ) : null}
          </div>

          {isCompactViewport && headerControlsOpen ? (
            <div
              id="oide-home-header-controls"
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                gap: "8px",
                paddingTop: "8px",
                borderTop: "1px solid var(--oide-border)",
              }}
            >
              <select
                aria-label="Altersprofil"
                class="oide-select"
                value={profile}
                onChange={(event) =>
                  onProfileChange(event.currentTarget.value as UiProfileId)
                }
                style={{ flex: "1 1 150px", maxWidth: "100%" }}
              >
                {PROFILE_OPTIONS.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </select>

              <select
                aria-label="Farbschema"
                class="oide-select"
                value={theme}
                onChange={(event) =>
                  onThemeChange(event.currentTarget.value as ThemeId)
                }
                style={{ flex: "1 1 150px", maxWidth: "100%" }}
              >
                {THEME_OPTIONS.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </select>

              {principal !== null ? (
                <div
                  style={{
                    width: "100%",
                    display: "flex",
                    flexWrap: "wrap",
                    alignItems: "center",
                    gap: "8px",
                  }}
                >
                  <span
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "6px",
                      padding: "4px 10px",
                      borderRadius: "999px",
                      background: "var(--oide-surface-subtle)",
                      fontSize: "12.5px",
                      fontWeight: 500,
                    }}
                  >
                    <span>{principal.displayName}</span>
                    <span style={{ color: "var(--oide-fg-muted)" }}>
                      ({formatRoleLabelDe(principal.schoolRole)})
                    </span>
                  </span>

                  {principal.schoolRole !== "student" ? (
                    <a
                      href="/cockpit"
                      class="oide-btn oide-btn--primary oide-btn--compact"
                    >
                      Lehrer-Cockpit
                    </a>
                  ) : null}

                  {sharedDevice ? (
                    <button
                      ref={wipeTriggerRef}
                      type="button"
                      class="oide-btn oide-btn--compact"
                      onClick={() => setWipeConfirmOpen(true)}
                    >
                      <TrashIcon size={14} />
                      <span>iPad leeren</span>
                    </button>
                  ) : null}

                  <button
                    type="button"
                    class="oide-btn oide-btn--compact"
                    onClick={onLogout}
                  >
                    Abmelden
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </header>

      <main
        style={{
          flex: 1,
          width: "100%",
          maxWidth: "1160px",
          margin: "0 auto",
          padding: "clamp(14px, 3vw, 28px) clamp(12px, 3vw, 28px) 48px",
          display: "flex",
          flexDirection: "column",
          gap: "24px",
          minWidth: 0,
        }}
      >
        {authError !== null ? (
          <div
            role="alert"
            style={{
              padding: "12px 14px",
              borderRadius: "var(--oide-radius-md)",
              border: "1px solid var(--oide-danger)",
              background: "var(--oide-danger-soft)",
              color: "var(--oide-danger)",
              fontSize: "13.5px",
              fontWeight: 500,
            }}
          >
            {authError}
          </div>
        ) : null}

        {pendingRoutePanel !== null ? (
          pendingRoutePanel
        ) : pendingRouteNotice !== null ? (
          <div
            role="status"
            style={{
              padding: "12px 14px",
              borderRadius: "var(--oide-radius-md)",
              border: "1px solid var(--oide-border-strong)",
              background: "var(--oide-accent-soft)",
              color: "var(--oide-fg)",
              fontSize: "13.5px",
            }}
          >
            {pendingRouteNotice}
          </div>
        ) : null}

        {focusNotice !== null ? (
          <div
            role="status"
            aria-label="Themen-Fokus-Hinweis"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "8px",
              padding: "10px 14px",
              borderRadius: "var(--oide-radius-md)",
              border: "1px solid var(--oide-border-strong)",
              borderLeft: "3px solid var(--oide-accent)",
              background: "var(--oide-surface-raised)",
              color: "var(--oide-fg)",
              fontSize: "13.5px",
            }}
          >
            <span>{focusNotice}</span>
            {onDismissFocusNotice !== undefined ? (
              <button
                type="button"
                class="oide-btn oide-btn--ghost oide-btn--compact oide-btn--icon"
                aria-label="Themen-Fokus-Hinweis schließen"
                onClick={onDismissFocusNotice}
              >
                <CloseIcon size={14} />
              </button>
            ) : null}
          </div>
        ) : null}

        {visibleWorkshopCards.length > 0 &&
        (!isTopicFocused || visibleWorkshopCards.length > 1) ? (
          <nav
            aria-label="Schnellauswahl Werkstätten"
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              gap: "6px",
            }}
          >
            <span
              style={{
                fontSize: "12px",
                fontWeight: 600,
                color: "var(--oide-fg-muted)",
                marginRight: "4px",
              }}
            >
              {isTopicFocused ? "Erlaubte Werkstätten:" : "Direkt in Werkstatt:"}
            </span>
            {visibleWorkshopCards.map((card) => (
              <button
                key={`quick-${card.kind}`}
                type="button"
                class="oide-btn oide-btn--compact"
                onPointerEnter={() => onPrefetchWorkshop?.(card.kind)}
                onFocus={() => onPrefetchWorkshop?.(card.kind)}
                onTouchStart={() => onPrefetchWorkshop?.(card.kind)}
                onClick={() => onOpenWorkshop(card.kind)}
                style={{
                  borderRadius: "999px",
                  padding: "4px 10px",
                  fontSize: "12.5px",
                }}
              >
                {card.shortLabel}
              </button>
            ))}
          </nav>
        ) : null}

        {signInStatus !== null ? (
          <p role="status" style={{ margin: 0, color: "var(--oide-fg-muted)" }}>
            {signInStatus}
          </p>
        ) : principal === null ? (
          <section
            aria-label="Anmeldung"
            style={{
              padding: "clamp(16px, 2.5vw, 24px)",
              borderRadius: "var(--oide-radius-lg)",
              border: "1px solid var(--oide-border)",
              background: "var(--oide-surface-raised)",
              display: "flex",
              flexDirection: "column",
              gap: "14px",
            }}
          >
            <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
              <h2
                style={{
                  margin: 0,
                  fontSize: "18px",
                  fontWeight: 600,
                  letterSpacing: "-0.01em",
                }}
              >
                Anmelden für deine Kurse &amp; Aufgaben
              </h2>
              <p
                style={{
                  margin: 0,
                  fontSize: "14px",
                  color: "var(--oide-fg-muted)",
                  maxWidth: "68ch",
                }}
              >
                Mit deinem Schulkonto werden deine Lösungen automatisch und konfliktsicher gespeichert.{" "}
                {isTopicFocused
                  ? visibleWorkshopCards.length === 1
                    ? `Oder starte direkt im Gastmodus in die freigegebene Werkstatt (${visibleWorkshopCards[0]!.title}).`
                    : visibleWorkshopCards.length > 1
                      ? `Oder starte direkt im Gastmodus in eine der freigegebenen Werkstätten (${formatAllowedModulesSummaryDe(effectiveFocus.homeWorkshopModules)}).`
                      : ""
                  : "Oder starte direkt im Gastmodus in eine der 7 freien Werkstätten."}
              </p>
            </div>

            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                gap: "10px",
              }}
            >
              <a
                {...schoolLogin}
                class="oide-btn oide-btn--primary"
              >
                Schul-Login (OIDC)
              </a>

              {devAuthEnabled ? (
                <>
                  <button
                    type="button"
                    class="oide-btn"
                    onClick={() => onDevLogin("student")}
                  >
                    Dev: Schüler
                  </button>
                  <button
                    type="button"
                    class="oide-btn"
                    onClick={() => onDevLogin("teacher")}
                  >
                    Dev: Lehrkraft
                  </button>
                </>
              ) : null}

              <label
                class="oide-checkbox"
                style={{ fontSize: "13px", color: "var(--oide-fg-muted)" }}
              >
                <input
                  type="checkbox"
                  checked={devSharedDeviceChecked}
                  // Before signing in, only the iPad app itself knows that its device is shared.
                  disabled={sharedDevice}
                  onChange={(event) =>
                    onDevSharedDeviceChange(event.currentTarget.checked)
                  }
                />
                <span>Gemeinsames Gerät: nicht angemeldet bleiben</span>
              </label>
            </div>
          </section>
        ) : (
          <>
            <section
              aria-label="Weiterarbeiten"
              style={{
                padding: "clamp(16px, 2.5vw, 22px)",
                borderRadius: "var(--oide-radius-lg)",
                border: "1px solid var(--oide-border-strong)",
                background: "var(--oide-surface-raised)",
                display: "flex",
                flexDirection: "column",
                gap: "12px",
                minWidth: 0,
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
                <h2
                  style={{
                    margin: 0,
                    fontSize: "17px",
                    fontWeight: 600,
                    letterSpacing: "-0.01em",
                  }}
                >
                  Weiterarbeiten
                </h2>
                <span style={{ fontSize: "12px", color: "var(--oide-fg-muted)" }}>
                  Serverstand deines Kontos
                </span>
              </div>

              {homeSummaryLoading ? (
                <p style={{ margin: 0, fontSize: "13.5px", color: "var(--oide-fg-muted)" }}>
                  Lade deinen zuletzt bestätigten Bearbeitungsstand…
                </p>
              ) : homeSummaryError !== null ? (
                <div
                  role="alert"
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "10px",
                    fontSize: "13.5px",
                  }}
                >
                  <span>
                    Bearbeitungsstand konnte nicht geladen werden ({homeSummaryError}). Fehlende Daten werden nicht als abgeschlossen gewertet.
                  </span>
                  {onRetryHomeSummary !== undefined ? (
                    <button
                      type="button"
                      class="oide-btn oide-btn--compact"
                      onClick={onRetryHomeSummary}
                    >
                      Erneut versuchen
                    </button>
                  ) : null}
                </div>
              ) : latestItem !== null ? (
                (() => {
                  const statusMeta = formatWorkStatusMeta(latestItem.status);
                  const dueMeta = formatDueMeta(latestItem.dueAt);
                  const updatedLabel = formatUpdatedAtDe(latestItem.updatedAt);
                  return (
                    <div
                      style={{
                        display: "flex",
                        flexWrap: "wrap",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: "14px",
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          flexDirection: "column",
                          gap: "6px",
                          minWidth: 0,
                          flex: "1 1 260px",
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
                          <span
                            style={{
                              padding: "2px 8px",
                              borderRadius: "999px",
                              fontSize: "11.5px",
                              fontWeight: 600,
                              ...getStatusPillStyle(statusMeta.tone),
                            }}
                          >
                            {statusMeta.labelDe}
                          </span>
                          <span
                            style={{
                              padding: "2px 8px",
                              borderRadius: "999px",
                              background: "var(--oide-surface-subtle)",
                              color: "var(--oide-fg-muted)",
                              fontSize: "11.5px",
                              fontWeight: 600,
                            }}
                          >
                            {MODULE_LABELS_DE[latestItem.moduleKind]}
                          </span>
                          {dueMeta !== null ? (
                            <span
                              style={{
                                fontSize: "11.5px",
                                fontWeight: dueMeta.isOverdue ? 600 : 500,
                                color: dueMeta.isOverdue
                                  ? "var(--oide-danger)"
                                  : "var(--oide-fg-muted)",
                              }}
                            >
                              {dueMeta.labelDe}
                            </span>
                          ) : null}
                        </div>

                        <strong
                          style={{
                            fontSize: "16px",
                            lineHeight: 1.3,
                            overflowWrap: "anywhere",
                          }}
                        >
                          {latestItem.assignmentTitle}
                        </strong>
                        <span
                          style={{
                            fontSize: "13px",
                            color: "var(--oide-fg-muted)",
                          }}
                        >
                          Kurs: {latestItem.courseTitle}
                          {updatedLabel !== null ? ` · Zuletzt bearbeitet: ${updatedLabel}` : ""}
                        </span>
                      </div>

                      <button
                        type="button"
                        class="oide-btn oide-btn--primary"
                        onPointerEnter={() =>
                          onPrefetchWorkshop?.(latestItem.moduleKind)
                        }
                        onFocus={() =>
                          onPrefetchWorkshop?.(latestItem.moduleKind)
                        }
                        onClick={() => onContinueItem?.(latestItem)}
                      >
                        Weiterarbeiten
                      </button>
                    </div>
                  );
                })()
              ) : firstOpenAssignment !== null && selectedCourse !== null ? (
                <div
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "12px",
                  }}
                >
                  <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                    <span style={{ fontSize: "13.5px", fontWeight: 600 }}>
                      Erster Schritt: „{firstOpenAssignment.title}“ ({selectedCourse.title})
                    </span>
                    <span style={{ fontSize: "13px", color: "var(--oide-fg-muted)" }}>
                      Status: Offen — du hast noch keine Kursaufgabe begonnen.
                    </span>
                  </div>
                  <button
                    type="button"
                    class="oide-btn oide-btn--primary oide-btn--compact"
                    onClick={() =>
                      onOpenAssignment(selectedCourse, firstOpenAssignment)
                    }
                  >
                    Aufgabe starten
                  </button>
                </div>
              ) : (
                <div
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "12px",
                  }}
                >
                  <span style={{ fontSize: "13.5px", color: "var(--oide-fg-muted)" }}>
                    Noch keine angefangene Kursaufgabe vorhanden. Wähle unten einen Kurs oder starte direkt eine freie Werkstatt.
                  </span>
                  {fallbackWorkshopKind !== null ? (
                    <button
                      type="button"
                      class="oide-btn oide-btn--compact"
                      onClick={() => onOpenWorkshop(fallbackWorkshopKind)}
                    >
                      Freie Werkstatt starten
                    </button>
                  ) : null}
                </div>
              )}
            </section>

            {upcomingDue.length > 0 ? (
              <section
                aria-label="Fällige Aufgaben"
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "10px",
                  minWidth: 0,
                }}
              >
                <h2
                  style={{
                    margin: 0,
                    fontSize: "16px",
                    fontWeight: 600,
                    letterSpacing: "-0.01em",
                  }}
                >
                  Fällige Aufgaben
                </h2>
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns:
                      "repeat(auto-fill, minmax(min(260px, 100%), 1fr))",
                    gap: "10px",
                  }}
                >
                  {upcomingDue.map((item) => {
                    const statusMeta = formatWorkStatusMeta(item.status);
                    const dueMeta = formatDueMeta(item.dueAt);
                    return (
                      <article
                        key={`due-${item.assignmentId}`}
                        style={{
                          padding: "12px 14px",
                          borderRadius: "var(--oide-radius-md)",
                          border: "1px solid var(--oide-border)",
                          background: "var(--oide-surface)",
                          display: "flex",
                          flexDirection: "column",
                          justifyContent: "space-between",
                          gap: "8px",
                        }}
                      >
                        <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                          <div
                            style={{
                              display: "flex",
                              flexWrap: "wrap",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: "6px",
                            }}
                          >
                            <span
                              style={{
                                padding: "2px 8px",
                                borderRadius: "999px",
                                fontSize: "11px",
                                fontWeight: 600,
                                ...getStatusPillStyle(statusMeta.tone),
                              }}
                            >
                              {statusMeta.labelDe}
                            </span>
                            {dueMeta !== null ? (
                              <span
                                style={{
                                  fontSize: "11.5px",
                                  fontWeight: dueMeta.isOverdue ? 600 : 500,
                                  color: dueMeta.isOverdue
                                    ? "var(--oide-danger)"
                                    : "var(--oide-fg-muted)",
                                }}
                              >
                                {dueMeta.labelDe}
                              </span>
                            ) : null}
                          </div>
                          <strong style={{ fontSize: "14px", overflowWrap: "anywhere" }}>
                            {item.assignmentTitle}
                          </strong>
                          <span style={{ fontSize: "12px", color: "var(--oide-fg-muted)" }}>
                            {item.courseTitle} · {MODULE_LABELS_DE[item.moduleKind]}
                          </span>
                        </div>
                        <div style={{ display: "flex", justifyContent: "flex-end" }}>
                          <button
                            type="button"
                            class="oide-btn oide-btn--compact"
                            onClick={() => onOpenDueItem?.(item)}
                          >
                            {item.workspaceId !== undefined ? "Weiterarbeiten" : "Öffnen"}
                          </button>
                        </div>
                      </article>
                    );
                  })}
                </div>
              </section>
            ) : null}

            <section
              id={HOME_COURSES_SECTION_ID}
              aria-label="Meine Kurse und Aufgaben"
              style={{
                display: "flex",
                flexDirection: "column",
                gap: "14px",
                minWidth: 0,
              }}
            >
              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "10px",
                }}
              >
                <h2
                  style={{
                    margin: 0,
                    fontSize: "18px",
                    fontWeight: 600,
                    letterSpacing: "-0.01em",
                  }}
                >
                  Meine Kurse &amp; Aufgaben
                </h2>

                {courses.length > 0 ? (
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "6px",
                      flex: "1 1 220px",
                      maxWidth: "340px",
                    }}
                  >
                    <input
                      type="search"
                      aria-label="Kurse und Aufgaben filtern"
                      placeholder="Kurs oder Aufgabe suchen…"
                      value={filterQuery}
                      onInput={(e) => setFilterQuery(e.currentTarget.value)}
                      class="oide-toolbar-input"
                      style={{
                        width: "100%",
                        minHeight: "34px",
                        padding: "0 10px",
                        fontSize: "13px",
                      }}
                    />
                    {filterQuery.trim().length > 0 ? (
                      <button
                        type="button"
                        class="oide-btn oide-btn--compact"
                        onClick={() => setFilterQuery("")}
                      >
                        Zurücksetzen
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>

              {coursesLoading ? (
                <p style={{ margin: 0, fontSize: "14px", color: "var(--oide-fg-muted)" }}>
                  Kurse werden geladen…
                </p>
              ) : coursesError !== null ? (
                <div
                  role="alert"
                  style={{
                    padding: "16px",
                    borderRadius: "var(--oide-radius-md)",
                    border: "1px solid var(--oide-danger)",
                    background: "var(--oide-danger-soft)",
                    display: "flex",
                    flexWrap: "wrap",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "10px",
                    fontSize: "13.5px",
                  }}
                >
                  <span>Kurse konnten nicht geladen werden ({coursesError}).</span>
                  {onRetryCourses !== undefined ? (
                    <button
                      type="button"
                      class="oide-btn oide-btn--compact"
                      onClick={onRetryCourses}
                    >
                      Erneut versuchen
                    </button>
                  ) : null}
                </div>
              ) : courses.length === 0 ? (
                <div
                  style={{
                    padding: "18px",
                    borderRadius: "var(--oide-radius-md)",
                    border: "1px solid var(--oide-border)",
                    background: "var(--oide-surface-raised)",
                    display: "flex",
                    flexWrap: "wrap",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "12px",
                    fontSize: "14px",
                  }}
                >
                  <span style={{ color: "var(--oide-fg-muted)" }}>
                    Du bist noch in keinem Kurs eingeschrieben. Starte direkt eine freie Werkstatt oder lade deine Kursliste neu.
                  </span>
                  <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                    {onRetryCourses !== undefined ? (
                      <button
                        type="button"
                        class="oide-btn oide-btn--compact"
                        onClick={onRetryCourses}
                      >
                        Kurse neu laden
                      </button>
                    ) : null}
                    {fallbackNoCourseKind !== null ? (
                      <button
                        type="button"
                        class="oide-btn oide-btn--primary oide-btn--compact"
                        onClick={() => onOpenWorkshop(fallbackNoCourseKind)}
                      >
                        Freie Werkstatt öffnen
                      </button>
                    ) : null}
                  </div>
                </div>
              ) : (
                <>
                  <div
                    role="group"
                    aria-label="Kurse"
                    style={{
                      display: "flex",
                      flexWrap: "wrap",
                      gap: "8px",
                    }}
                  >
                    {(filteredCourses.length > 0 ? filteredCourses : courses).map(
                      (course) => {
                        const isSelected = selectedCourse?.id === course.id;
                        return (
                          <button
                            key={course.id}
                            type="button"
                            aria-pressed={isSelected}
                            onClick={() => onSelectCourse(course.id)}
                            style={{
                              padding: "8px 14px",
                              borderRadius: "var(--oide-radius-md)",
                              border: isSelected
                                ? "1px solid var(--oide-accent)"
                                : "1px solid var(--oide-border)",
                              background: isSelected
                                ? "var(--oide-accent-soft)"
                                : "var(--oide-surface)",
                              color: "var(--oide-fg)",
                              cursor: "pointer",
                              display: "inline-flex",
                              flexDirection: "column",
                              alignItems: "flex-start",
                              gap: "2px",
                              textAlign: "left",
                              maxWidth: "100%",
                            }}
                          >
                            <span style={{ fontSize: "13.5px", fontWeight: 600 }}>
                              {course.title}
                            </span>
                            <span
                              style={{
                                fontSize: "11.5px",
                                color: "var(--oide-fg-muted)",
                              }}
                            >
                              {course.schoolYear} · {formatRoleLabelDe(course.role)}
                            </span>
                          </button>
                        );
                      },
                    )}
                  </div>

                  {selectedCourse !== null ? (
                    <details
                      style={{
                        fontSize: "12px",
                        color: "var(--oide-fg-muted)",
                      }}
                    >
                      <summary style={{ cursor: "pointer" }}>
                        Technische Kursdetails ({selectedCourse.title})
                      </summary>
                      <div
                        style={{
                          marginTop: "4px",
                          fontFamily: "var(--oide-font-mono)",
                        }}
                      >
                        Kurs-Slug: {selectedCourse.slug}
                      </div>
                    </details>
                  ) : null}

                  {assignmentsLoading ? (
                    <p style={{ margin: 0, fontSize: "14px", color: "var(--oide-fg-muted)" }}>
                      Aufgaben werden geladen…
                    </p>
                  ) : assignmentsError !== null ? (
                    <div
                      role="alert"
                      style={{
                        padding: "14px",
                        borderRadius: "var(--oide-radius-md)",
                        border: "1px solid var(--oide-danger)",
                        background: "var(--oide-danger-soft)",
                        display: "flex",
                        flexWrap: "wrap",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: "10px",
                        fontSize: "13.5px",
                      }}
                    >
                      <span>
                        Aufgaben konnten nicht geladen werden ({assignmentsError}).
                      </span>
                      {onRetryAssignments !== undefined ? (
                        <button
                          type="button"
                          class="oide-btn oide-btn--compact"
                          onClick={onRetryAssignments}
                        >
                          Erneut versuchen
                        </button>
                      ) : null}
                    </div>
                  ) : assignments.length === 0 ? (
                    <div
                      style={{
                        padding: "16px",
                        borderRadius: "var(--oide-radius-md)",
                        border: "1px solid var(--oide-border)",
                        background: "var(--oide-surface-raised)",
                        display: "flex",
                        flexWrap: "wrap",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: "10px",
                        fontSize: "13.5px",
                      }}
                    >
                      <span style={{ color: "var(--oide-fg-muted)" }}>
                        In „{selectedCourse?.title ?? "diesem Kurs"}“ sind aktuell noch keine Aufgaben veröffentlicht.{" "}
                        {hidePractice
                          ? "Du kannst einen anderen Kurs wählen."
                          : "Du kannst einen anderen Kurs wählen oder unten frei üben."}
                      </span>
                      {!hidePractice ? (
                        <button
                          type="button"
                          class="oide-btn oide-btn--compact"
                          onClick={onOpenPractice}
                        >
                          Übung öffnen
                        </button>
                      ) : null}
                    </div>
                  ) : filteredAssignments.length === 0 ? (
                    <div
                      style={{
                        padding: "14px",
                        borderRadius: "var(--oide-radius-md)",
                        border: "1px solid var(--oide-border)",
                        background: "var(--oide-surface-raised)",
                        display: "flex",
                        flexWrap: "wrap",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: "10px",
                        fontSize: "13.5px",
                      }}
                    >
                      <span style={{ color: "var(--oide-fg-muted)" }}>
                        Keine Aufgaben passen zu „{filterQuery.trim()}“.
                      </span>
                      <button
                        type="button"
                        class="oide-btn oide-btn--compact"
                        onClick={() => setFilterQuery("")}
                      >
                        Filter zurücksetzen
                      </button>
                    </div>
                  ) : (
                    <div
                      style={{
                        display: "grid",
                        gridTemplateColumns:
                          "repeat(auto-fill, minmax(min(280px, 100%), 1fr))",
                        gap: "12px",
                      }}
                    >
                      {filteredAssignments.map((assignment) => {
                        const snippet = extractInstructionsSnippet(
                          assignment.instructionsMarkdown,
                        );
                        const dueMeta = formatDueMeta(assignment.dueAt);
                        const workStatus = resolveAssignmentWorkStatus(
                          assignment.id,
                          homeSummary,
                        );
                        const statusMeta = formatWorkStatusMeta(workStatus);
                        const isStarted =
                          workStatus === "in_progress" ||
                          workStatus === "needs_revision";

                        return (
                          <article
                            key={assignment.id}
                            style={{
                              padding: "16px",
                              borderRadius: "var(--oide-radius-md)",
                              border: "1px solid var(--oide-border)",
                              background: "var(--oide-surface)",
                              boxShadow: "var(--oide-shadow-sm)",
                              display: "flex",
                              flexDirection: "column",
                              justifyContent: "space-between",
                              gap: "12px",
                              minWidth: 0,
                            }}
                          >
                            <div
                              style={{
                                display: "flex",
                                flexDirection: "column",
                                gap: "8px",
                                minWidth: 0,
                              }}
                            >
                              <div
                                style={{
                                  display: "flex",
                                  alignItems: "center",
                                  justifyContent: "space-between",
                                  gap: "6px",
                                  flexWrap: "wrap",
                                }}
                              >
                                <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                                  <span
                                    style={{
                                      display: "inline-flex",
                                      alignItems: "center",
                                      padding: "2px 8px",
                                      borderRadius: "999px",
                                      background: "var(--oide-accent-soft)",
                                      color: "var(--oide-accent)",
                                      fontSize: "11.5px",
                                      fontWeight: 600,
                                    }}
                                  >
                                    {MODULE_LABELS_DE[assignment.moduleKind]}
                                  </span>
                                  <span
                                    style={{
                                      display: "inline-flex",
                                      alignItems: "center",
                                      padding: "2px 8px",
                                      borderRadius: "999px",
                                      fontSize: "11.5px",
                                      fontWeight: 600,
                                      ...getStatusPillStyle(statusMeta.tone),
                                    }}
                                  >
                                    {statusMeta.labelDe}
                                  </span>
                                </div>
                                {dueMeta !== null ? (
                                  <span
                                    style={{
                                      fontSize: "11.5px",
                                      fontWeight: dueMeta.isOverdue ? 600 : 500,
                                      color: dueMeta.isOverdue
                                        ? "var(--oide-danger)"
                                        : "var(--oide-fg-muted)",
                                    }}
                                  >
                                    {dueMeta.labelDe}
                                  </span>
                                ) : null}
                              </div>

                              <h3
                                style={{
                                  margin: 0,
                                  fontSize: "15px",
                                  fontWeight: 600,
                                  lineHeight: 1.35,
                                  overflowWrap: "anywhere",
                                }}
                              >
                                {assignment.title}
                              </h3>

                              {snippet.length > 0 ? (
                                <p
                                  style={{
                                    margin: 0,
                                    fontSize: "13px",
                                    lineHeight: 1.45,
                                    color: "var(--oide-fg-muted)",
                                    overflowWrap: "anywhere",
                                  }}
                                >
                                  {snippet}
                                </p>
                              ) : null}
                            </div>

                            <div
                              style={{
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: "8px",
                                paddingTop: "4px",
                              }}
                            >
                              <details
                                style={{
                                  fontSize: "11.5px",
                                  color: "var(--oide-fg-muted)",
                                  minWidth: 0,
                                }}
                              >
                                <summary style={{ cursor: "pointer" }}>
                                  Details
                                </summary>
                                <span
                                  style={{
                                    display: "block",
                                    marginTop: "3px",
                                    fontFamily: "var(--oide-font-mono)",
                                    overflowWrap: "anywhere",
                                  }}
                                >
                                  {assignment.slug}
                                </span>
                              </details>

                              <button
                                type="button"
                                class="oide-btn oide-btn--primary oide-btn--compact"
                                style={{ flexShrink: 0 }}
                                onPointerEnter={() =>
                                  onPrefetchWorkshop?.(assignment.moduleKind)
                                }
                                onFocus={() =>
                                  onPrefetchWorkshop?.(assignment.moduleKind)
                                }
                                onTouchStart={() =>
                                  onPrefetchWorkshop?.(assignment.moduleKind)
                                }
                                onClick={() => {
                                  if (selectedCourse !== null) {
                                    onOpenAssignment(selectedCourse, assignment);
                                  }
                                }}
                              >
                                {isStarted ? "Weiterarbeiten" : "Öffnen"}
                              </button>
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  )}

                  {!assignmentsLoading &&
                  selectedCourse !== null &&
                  archivedAssignments.length > 0 ? (
                    <details style={{ fontSize: "13.5px", minWidth: 0 }}>
                      <summary
                        style={{
                          cursor: "pointer",
                          padding: "8px 0",
                          color: "var(--oide-fg-muted)",
                        }}
                      >
                        Archivierte Aufgaben ({archivedAssignments.length})
                      </summary>
                      <ul
                        style={{
                          listStyle: "none",
                          margin: 0,
                          padding: 0,
                          display: "flex",
                          flexDirection: "column",
                          gap: "8px",
                        }}
                      >
                        {archivedAssignments.map((assignment) => (
                          <li
                            key={assignment.id}
                            style={{
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: "10px",
                              padding: "8px 14px",
                              borderRadius: "var(--oide-radius-md)",
                              border: "1px solid var(--oide-border)",
                              background: "var(--oide-surface)",
                            }}
                          >
                            <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>
                              {assignment.title}
                            </span>
                            <button
                              type="button"
                              class="oide-btn oide-btn--compact"
                              style={{ flexShrink: 0 }}
                              aria-label={`${assignment.title} öffnen`}
                              onClick={() => onOpenAssignment(selectedCourse, assignment)}
                            >
                              Öffnen
                            </button>
                          </li>
                        ))}
                      </ul>
                    </details>
                  ) : null}
                </>
              )}
            </section>
          </>
        )}

        {visibleWorkshopCards.length > 0 ? (
          <section
            aria-label="Freie Werkstätten"
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "14px",
              minWidth: 0,
            }}
          >
            <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
              <h2
                style={{
                  margin: 0,
                  fontSize: "18px",
                  fontWeight: 600,
                  letterSpacing: "-0.01em",
                }}
              >
                {isTopicFocused
                  ? visibleWorkshopCards.length === 1
                    ? "Freigegebene Werkstatt (Themen-Fokus)"
                    : "Freigegebene Werkstätten (Themen-Fokus)"
                  : "Freie Werkstätten (Schnellstart)"}
              </h2>
              <p
                style={{
                  margin: 0,
                  fontSize: "13.5px",
                  color: "var(--oide-fg-muted)",
                }}
              >
                {isTopicFocused
                  ? `Themen-Fokus aktiv: Es ${visibleWorkshopCards.length === 1 ? "ist" : "sind"} nur ${formatAllowedModulesSummaryDe(effectiveFocus.homeWorkshopModules)} freigeschaltet. Fremde Werkstätten bleiben ausgeblendet.`
                  : "Direkt loslegen ohne Kursbindung — alle 7 Werkstätten stehen sofort mit Einstiegsaufgabe bereit."}
              </p>
            </div>

            <div
              style={{
                display: "grid",
                gridTemplateColumns:
                  "repeat(auto-fill, minmax(min(240px, 100%), 1fr))",
                gap: "12px",
              }}
            >
              {visibleWorkshopCards.map((card) => (
                <button
                  key={card.kind}
                  type="button"
                  aria-label={card.title}
                  onPointerEnter={() => onPrefetchWorkshop?.(card.kind)}
                  onFocus={() => onPrefetchWorkshop?.(card.kind)}
                  onTouchStart={() => onPrefetchWorkshop?.(card.kind)}
                  onClick={() => onOpenWorkshop(card.kind)}
                  style={{
                    padding: "16px",
                    borderRadius: "var(--oide-radius-md)",
                    border: "1px solid var(--oide-border)",
                    background: "var(--oide-surface)",
                    boxShadow: "var(--oide-shadow-sm)",
                    color: "var(--oide-fg)",
                    cursor: "pointer",
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "flex-start",
                    gap: "10px",
                    textAlign: "left",
                    width: "100%",
                    minWidth: 0,
                  }}
                >
                  <div
                    style={{
                      width: "100%",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: "8px",
                    }}
                  >
                    <span
                      style={{
                        width: "34px",
                        height: "34px",
                        borderRadius: "var(--oide-radius-sm)",
                        background: "var(--oide-surface-subtle)",
                        color: "var(--oide-accent)",
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                        flexShrink: 0,
                      }}
                    >
                      {card.icon}
                    </span>
                    <span
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        background: "var(--oide-surface-subtle)",
                        color: "var(--oide-fg-muted)",
                        fontSize: "11.5px",
                        fontWeight: 500,
                      }}
                    >
                      {card.badge}
                    </span>
                  </div>

                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: "4px",
                      minWidth: 0,
                    }}
                  >
                    <span style={{ fontSize: "15px", fontWeight: 600 }}>
                      {card.title}
                    </span>
                    <span
                      style={{
                        fontSize: "13px",
                        lineHeight: 1.45,
                        color: "var(--oide-fg-muted)",
                        overflowWrap: "anywhere",
                      }}
                    >
                      {card.description}
                    </span>
                  </div>
                </button>
              ))}
            </div>
          </section>
        ) : null}

        {!hidePractice ? (
          <section
            aria-label="Üben"
            style={{
              padding: "16px",
              borderRadius: "var(--oide-radius-md)",
              border: "1px solid var(--oide-border)",
              background: "var(--oide-surface-raised)",
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "12px",
            }}
          >
            <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
              <strong style={{ fontSize: "14.5px" }}>
                Üben (PRIMM &amp; Parsons)
              </strong>
              <span style={{ fontSize: "13px", color: "var(--oide-fg-muted)" }}>
                Vorhersagen festhalten, mit dem Lauf vergleichen und werkstattspezifische Hilfen nutzen.
              </span>
            </div>
            <button
              type="button"
              class="oide-btn oide-btn--compact"
              onClick={onOpenPractice}
            >
              <BookIcon size={14} />
              <span>Übung öffnen</span>
            </button>
          </section>
        ) : null}

        {principal?.schoolRole === "student" &&
        principal.sessionScope.kind !== "exam_only" &&
        principal.examLockAttemptId === undefined ? (
          <AiFeedbackSettingPanel key={principal.userId} apiFetch={apiFetch} />
        ) : null}
      </main>

      {wipeConfirmOpen && sharedDevice && principal !== null ? (
        <div
          class="oide-modal-backdrop"
          data-theme={theme}
          data-profile={profile}
          style={{ zIndex: 95 }}
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              setWipeConfirmOpen(false);
              wipeTriggerRef.current?.focus();
            }
          }}
        >
          <DialogBox
            initialFocusRef={wipeCancelRef}
            restoreFocusRef={wipeTriggerRef}
            onEscape={() => setWipeConfirmOpen(false)}
            class="oide-modal"
            role="alertdialog"
            aria-labelledby="oide-home-wipe-confirm-title"
            aria-describedby="oide-home-wipe-confirm-desc"
          >
            <h2
              id="oide-home-wipe-confirm-title"
              style={{ margin: 0, fontSize: "1.05rem" }}
            >
              iPad-Sitzung wirklich leeren?
            </h2>
            <p
              id="oide-home-wipe-confirm-desc"
              style={{
                margin: 0,
                fontSize: "0.92rem",
                color: "var(--oide-fg-muted)",
              }}
            >
              Alle offenen Entwürfe auf diesem Gerät werden verworfen und deine
              Anmeldung wird beendet (0 Bytes bleiben lokal gespeichert). Bereits
              auf dem Server bestätigte Kursstände bleiben erhalten.
            </p>
            {hasPendingDrafts ? (
              <p
                role="status"
                style={{
                  margin: 0,
                  padding: "8px 10px",
                  borderRadius: "var(--oide-radius-sm)",
                  background: "var(--oide-warning-soft)",
                  color: "var(--oide-fg)",
                  fontSize: "0.86rem",
                  fontWeight: 500,
                }}
              >
                Hinweis: Es gibt noch ungesicherte Entwürfe aus freien
                Werkstätten in dieser Sitzung, die dabei gelöscht werden.
              </p>
            ) : null}
            <div class="oide-modal-actions">
              <button
                ref={wipeCancelRef}
                type="button"
                class="oide-btn"
                onClick={() => {
                  setWipeConfirmOpen(false);
                  wipeTriggerRef.current?.focus();
                }}
              >
                Abbrechen
              </button>
              <button
                type="button"
                class="oide-btn oide-btn--danger"
                onClick={() => {
                  setWipeConfirmOpen(false);
                  onSharedWipe();
                }}
              >
                Ja, iPad leeren
              </button>
            </div>
          </DialogBox>
        </div>
      ) : null}
    </div>
  );
}
