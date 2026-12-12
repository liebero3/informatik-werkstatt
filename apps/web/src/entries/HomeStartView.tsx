import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import {
  OIDE_API_PREFIX,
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
  EyeIcon,
  FlaskIcon,
  HistoryIcon,
  PlayIcon,
  StageIcon,
  TerminalIcon,
  TrashIcon,
} from "@oide/ui";

export interface HomeStartViewProps {
  readonly principal: Principal | null;
  readonly sharedDevice: boolean;
  readonly devSharedDeviceChecked: boolean;
  readonly devAuthEnabled?: boolean;
  readonly authError: string | null;
  readonly oidcRedirectTo: string;
  readonly pendingRouteNotice: string | null;
  readonly hasPendingDrafts?: boolean;
  readonly courses: readonly CourseSummary[];
  readonly selectedCourseId: string;
  readonly assignments: readonly AssignmentSummary[];
  readonly theme: ThemeId;
  readonly profile: UiProfileId;
  readonly onSelectCourse: (courseId: string) => void;
  readonly onOpenAssignment: (
    course: CourseSummary,
    assignment: AssignmentSummary,
  ) => void;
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

interface WorkshopCardSpec {
  readonly kind: ModuleKind;
  readonly title: string;
  readonly badge: string;
  readonly description: string;
  readonly icon: ComponentChildren;
}

const WORKSHOP_CARDS: readonly WorkshopCardSpec[] = [
  {
    kind: "java",
    title: "Java 21",
    badge: "Sek II",
    description:
      "Objektorientierte Programmierung, NRW-Abitur-Klassen und Zeiger-Kamera.",
    icon: <TerminalIcon size={18} />,
  },
  {
    kind: "python",
    title: "Python",
    badge: "Diffkurs",
    description:
      "Skripte, Algorithmen und Turtle-Grafik direkt im Browser ausführen.",
    icon: <PlayIcon size={18} />,
  },
  {
    kind: "sql",
    title: "SQL",
    badge: "Datenbanken",
    description:
      "Abfragen auf der Schuldatenbank „Instahub“ mit ER-Diagramm und Stepper.",
    icon: <BookIcon size={18} />,
  },
  {
    kind: "blocks",
    title: "Blöcke (Kl. 6)",
    badge: "Kl. 6",
    description:
      "Visuelles Programmieren mit Bausteinen und interaktiver Bühne.",
    icon: <StageIcon size={18} />,
  },
  {
    kind: "web",
    title: "Web",
    badge: "HTML/CSS/JS",
    description:
      "Webseiten mit HTML, CSS und JavaScript in sicherer Live-Vorschau bauen.",
    icon: <EyeIcon size={18} />,
  },
  {
    kind: "automata",
    title: "Automaten",
    badge: "Q1/Q2",
    description:
      "DEA, NEA, Kellerautomaten und reguläre Grammatiken testen und prüfen.",
    icon: <FlaskIcon size={18} />,
  },
  {
    kind: "struktogramm",
    title: "Struktogramm",
    badge: "Algorithmen",
    description:
      "Nassi-Shneiderman-Diagramme entwerfen, schrittweise nachvollziehen und exportieren.",
    icon: <HistoryIcon size={18} />,
  },
];

const MODULE_LABELS: Readonly<Record<ModuleKind, string>> = {
  java: "Java 21",
  python: "Python",
  sql: "SQL",
  blocks: "Blöcke (Kl. 6)",
  web: "Web",
  automata: "Automaten",
  struktogramm: "Struktogramm",
};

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
  const plain = markdown
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^[-*+]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  if (plain.length <= 140) {
    return plain;
  }
  return `${plain.slice(0, 137).trimEnd()}…`;
}

function formatDueDateDe(iso: string | undefined): string | null {
  if (iso === undefined) {
    return null;
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return date.toLocaleDateString("de-DE", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });
}

export function HomeStartView({
  principal,
  sharedDevice,
  devSharedDeviceChecked,
  devAuthEnabled = true,
  authError,
  oidcRedirectTo,
  pendingRouteNotice,
  hasPendingDrafts = false,
  courses,
  selectedCourseId,
  assignments,
  theme,
  profile,
  onSelectCourse,
  onOpenAssignment,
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
  const wipeCancelRef = useRef<HTMLButtonElement | null>(null);
  const wipeTriggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!sharedDevice || principal === null) {
      setWipeConfirmOpen(false);
    }
  }, [principal, sharedDevice]);

  useEffect(() => {
    if (!wipeConfirmOpen) {
      return;
    }
    wipeCancelRef.current?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setWipeConfirmOpen(false);
        wipeTriggerRef.current?.focus();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [wipeConfirmOpen]);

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
          padding: "10px clamp(12px, 3vw, 28px)",
        }}
      >
        <div
          style={{
            maxWidth: "1160px",
            margin: "0 auto",
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "10px",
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
                width: "32px",
                height: "32px",
                borderRadius: "var(--oide-radius-sm)",
                background: "var(--oide-accent-soft)",
                color: "var(--oide-accent)",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
              }}
            >
              <TerminalIcon size={17} />
            </span>
            <div style={{ minWidth: 0 }}>
              <h1
                style={{
                  margin: 0,
                  fontSize: "16px",
                  fontWeight: 600,
                  letterSpacing: "-0.01em",
                  lineHeight: 1.25,
                }}
              >
                Informatik-Werkstatt
              </h1>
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
            </div>
          </div>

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
                    ({principal.schoolRole})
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
            ) : (
              <a
                href={`${OIDE_API_PREFIX}/auth/oidc/login?redirectTo=${encodeURIComponent(oidcRedirectTo)}`}
                class="oide-btn oide-btn--primary oide-btn--compact"
              >
                Schul-Login (OIDC)
              </a>
            )}
          </div>
        </div>
      </header>

      <main
        style={{
          flex: 1,
          width: "100%",
          maxWidth: "1160px",
          margin: "0 auto",
          padding: "clamp(16px, 3vw, 32px) clamp(12px, 3vw, 28px) 48px",
          display: "flex",
          flexDirection: "column",
          gap: "28px",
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

        {pendingRouteNotice !== null ? (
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

        {principal === null ? (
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
                Mit deinem Schulkonto werden deine Lösungen automatisch und konfliktsicher gespeichert. Oder starte unten direkt im Gastmodus in eine freie Werkstatt.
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
                href={`${OIDE_API_PREFIX}/auth/oidc/login?redirectTo=${encodeURIComponent(oidcRedirectTo)}`}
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
                  onChange={(event) =>
                    onDevSharedDeviceChange(event.currentTarget.checked)
                  }
                />
                <span>Gemeinsames Gerät (0-Byte-Modus)</span>
              </label>
            </div>
          </section>
        ) : (
          <section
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
                alignItems: "baseline",
                justifyContent: "space-between",
                gap: "8px",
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
              {selectedCourse !== null ? (
                <span
                  style={{
                    fontSize: "12.5px",
                    color: "var(--oide-fg-muted)",
                    fontFamily: "var(--oide-font-mono)",
                  }}
                >
                  {selectedCourse.slug}
                </span>
              ) : null}
            </div>

            {courses.length === 0 ? (
              <div
                style={{
                  padding: "18px",
                  borderRadius: "var(--oide-radius-md)",
                  border: "1px solid var(--oide-border)",
                  background: "var(--oide-surface-raised)",
                  color: "var(--oide-fg-muted)",
                  fontSize: "14px",
                }}
              >
                Noch in keinem Kurs eingeschrieben. Du kannst unten jederzeit eine der freien Werkstätten öffnen.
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
                  {courses.map((course) => {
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
                          {course.schoolYear} · {course.role}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {assignments.length === 0 ? (
                  <p
                    style={{
                      margin: 0,
                      fontSize: "14px",
                      color: "var(--oide-fg-muted)",
                    }}
                  >
                    Keine Aufgaben in diesem Kurs vorhanden.
                  </p>
                ) : (
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns:
                        "repeat(auto-fill, minmax(min(280px, 100%), 1fr))",
                      gap: "12px",
                    }}
                  >
                    {assignments.map((assignment) => {
                      const snippet = extractInstructionsSnippet(
                        assignment.instructionsMarkdown,
                      );
                      const dueLabel = formatDueDateDe(assignment.dueAt);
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
                                gap: "8px",
                                flexWrap: "wrap",
                              }}
                            >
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
                                {MODULE_LABELS[assignment.moduleKind]}
                              </span>
                              {dueLabel !== null ? (
                                <span
                                  style={{
                                    fontSize: "11.5px",
                                    color: "var(--oide-fg-muted)",
                                  }}
                                >
                                  Fällig: {dueLabel}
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
                            <span
                              style={{
                                fontSize: "11.5px",
                                color: "var(--oide-fg-muted)",
                                fontFamily: "var(--oide-font-mono)",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                                minWidth: 0,
                              }}
                            >
                              {assignment.slug}
                            </span>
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
                              Öffnen
                            </button>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </section>
        )}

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
              Freie Werkstätten (Schnellstart)
            </h2>
            <p
              style={{
                margin: 0,
                fontSize: "13.5px",
                color: "var(--oide-fg-muted)",
              }}
            >
              Direkt loslegen ohne Kursbindung — alle 7 Werkstätten stehen sofort bereit.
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
            {WORKSHOP_CARDS.map((card) => (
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
              Code-Bausteine ordnen, Vorhersagen treffen und gestufte Hilfen nutzen.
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
          <div
            class="oide-modal"
            role="alertdialog"
            aria-modal="true"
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
          </div>
        </div>
      ) : null}
    </div>
  );
}
