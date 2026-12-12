import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import {
  OIDE_API_PREFIX,
  type AssignmentSummary,
  type BeamerSessionCreateResponse,
  type BugClusterStatus,
  type BugClusterSummary,
  type CourseSummary,
  type ModuleKind,
  type PedagogicalPreset,
  type Principal,
} from "@oide/contracts";
import { AuthClient } from "@oide/client-core";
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
  buildAssignmentCanonicalSlug,
  buildCourseCanonicalSlug,
} from "./slug-helpers.js";
import { SpeedGraderPanel } from "./SpeedGraderPanel.js";
import { ExamControlPanel } from "./ExamControlPanel.js";
import { HelpQueuePanel } from "./HelpQueuePanel.js";
import { OralExamPanel } from "./OralExamPanel.js";
import "./control.css";

type CockpitTab =
  | "courses"
  | "help"
  | "speedgrader"
  | "oral"
  | "exams"
  | "beamer"
  | "bugs";

const MODULE_KINDS: readonly { readonly id: ModuleKind; readonly label: string }[] = [
  { id: "struktogramm", label: "Struktogramm" },
  { id: "java", label: "Java 21" },
  { id: "sql", label: "SQL (SQLite)" },
  { id: "python", label: "Python" },
  { id: "web", label: "Web (HTML/CSS/JS)" },
  { id: "blocks", label: "Blöcke (Kl. 6)" },
  { id: "automata", label: "Automaten" },
];

const PRESETS: readonly { readonly id: PedagogicalPreset; readonly label: string }[] = [
  { id: "practice", label: "Übung" },
  { id: "abitur_training", label: "Abitur-Training" },
  { id: "exam", label: "Klausur" },
];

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

export function CockpitApp() {
  const authClient = useMemo(() => new AuthClient(), []);
  const [principal, setPrincipal] = useState<Principal | null>(null);
  const [tab, setTab] = useState<CockpitTab>("courses");
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Courses & Assignments state
  const [courses, setCourses] = useState<readonly CourseSummary[]>([]);
  const [selectedCourseId, setSelectedCourseId] = useState<string>("");
  const [assignments, setAssignments] = useState<readonly AssignmentSummary[]>([]);
  const [newCourseTitle, setNewCourseTitle] = useState<string>("");
  const [newCourseSlug, setNewCourseSlug] = useState<string>("");
  const [newCourseYear, setNewCourseYear] = useState<string>("2026/27");
  const [newAssignTitle, setNewAssignTitle] = useState<string>("");
  const [newAssignSlug, setNewAssignSlug] = useState<string>("");
  const [newAssignKind, setNewAssignKind] = useState<ModuleKind>("struktogramm");
  const [newAssignPreset, setNewAssignPreset] = useState<PedagogicalPreset>("practice");

  // Beamer state
  const [activeBeamer, setActiveBeamer] = useState<ActiveBeamerSession | null>(null);
  const [beamerAssignmentId, setBeamerAssignmentId] = useState<string>("");
  const [beamerCandidates, setBeamerCandidates] = useState<readonly BeamerCandidate[]>([]);

  // Bug Triage state
  const [bugClusters, setBugClusters] = useState<readonly BugClusterSummary[]>([]);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", "light");
  }, []);

  useEffect(() => {
    const unsubscribe = authClient.onAuthChange((state) => {
      setPrincipal(state.principal);
    });
    void authClient.fetchMe().catch(() => {});
    return unsubscribe;
  }, [authClient]);

  const apiFetch = useCallback(
    async (path: string, init: RequestInit = {}): Promise<Response> => {
      const headers = authClient.buildAuthHeaders({
        includeCsrf: init.method !== undefined && init.method !== "GET",
        extra: {
          Accept: "application/json",
          ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...(init.headers as Record<string, string> | undefined),
        },
      });
      return fetch(path, {
        ...init,
        headers,
        credentials: authClient.getCredentialsMode(),
      });
    },
    [authClient],
  );

  const loadCourses = useCallback(async () => {
    const res = await apiFetch(`${OIDE_API_PREFIX}/courses`);
    if (!res.ok) {
      throw new Error(`Kurse konnten nicht geladen werden (HTTP ${res.status})`);
    }
    const list = (await res.json()) as CourseSummary[];
    setCourses(list);
    setSelectedCourseId((prev) =>
      prev.length > 0 && list.some((c) => c.id === prev) ? prev : (list[0]?.id ?? ""),
    );
  }, [apiFetch]);

  const loadAssignments = useCallback(
    async (courseId: string) => {
      if (courseId.length === 0) {
        setAssignments([]);
        return;
      }
      const res = await apiFetch(
        `${OIDE_API_PREFIX}/courses/${encodeURIComponent(courseId)}/assignments`,
      );
      if (!res.ok) {
        throw new Error(`Aufgaben konnten nicht geladen werden (HTTP ${res.status})`);
      }
      setAssignments((await res.json()) as AssignmentSummary[]);
    },
    [apiFetch],
  );

  const loadBugClusters = useCallback(async () => {
    const res = await apiFetch(`${OIDE_API_PREFIX}/cockpit/bug-clusters`);
    if (!res.ok) {
      throw new Error(`Fehlermeldungen konnten nicht geladen werden (HTTP ${res.status})`);
    }
    setBugClusters((await res.json()) as BugClusterSummary[]);
  }, [apiFetch]);

  const loadBeamerCandidates = useCallback(
    async (courseId: string, assignmentId: string) => {
      const qs =
        assignmentId.length > 0
          ? `?assignmentId=${encodeURIComponent(assignmentId)}`
          : "";
      const res = await apiFetch(
        `${OIDE_API_PREFIX}/courses/${encodeURIComponent(courseId)}/beamer-candidates${qs}`,
      );
      if (!res.ok) {
        throw new Error(`Beamer-Kandidaten konnten nicht geladen werden (HTTP ${res.status})`);
      }
      setBeamerCandidates((await res.json()) as BeamerCandidate[]);
    },
    [apiFetch],
  );

  useEffect(() => {
    if (principal === null) {
      setCourses([]);
      setAssignments([]);
      setBugClusters([]);
      return;
    }
    void loadCourses().catch((err: unknown) => {
      setErrorMsg(err instanceof Error ? err.message : "Fehler beim Laden der Kurse");
    });
  }, [loadCourses, principal]);

  useEffect(() => {
    if (principal === null || selectedCourseId.length === 0) {
      setAssignments([]);
      return;
    }
    void loadAssignments(selectedCourseId).catch((err: unknown) => {
      setErrorMsg(err instanceof Error ? err.message : "Fehler beim Laden der Aufgaben");
    });
  }, [loadAssignments, principal, selectedCourseId]);

  useEffect(() => {
    if (principal !== null && tab === "bugs") {
      void loadBugClusters().catch((err: unknown) => {
        setErrorMsg(err instanceof Error ? err.message : "Fehler beim Laden der Fehlermeldungen");
      });
    }
  }, [loadBugClusters, principal, tab]);

  const handleDevLogin = async () => {
    setErrorMsg(null);
    setNotice(null);
    const res = await fetch(`${OIDE_API_PREFIX}/auth/dev-login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      credentials: "omit",
      body: JSON.stringify({
        username: "demo-teacher",
        displayName: "Lehrkraft (Dev)",
        role: "teacher",
        mode: "bearer",
      }),
    });
    if (res.status === 404) {
      setErrorMsg("Dev-Login ist auf diesem Server deaktiviert (OIDE_DEV_AUTH_ENABLED=false).");
      return;
    }
    if (!res.ok) {
      setErrorMsg(`Dev-Login fehlgeschlagen (HTTP ${res.status})`);
      return;
    }
    const data = (await res.json()) as {
      accessToken: string;
      expiresAt: string;
      principal: Principal;
    };
    authClient.setAccessToken(data.accessToken, data.expiresAt);
    await authClient.fetchMe();
    setNotice("Als Lehrkraft (Dev-Login) angemeldet.");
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
      const errBody = (await res.json().catch(() => ({}))) as { message?: string };
      setErrorMsg(errBody.message ?? `Kurs konnte nicht angelegt werden (HTTP ${res.status})`);
      return;
    }
    const created = (await res.json()) as CourseSummary;
    setNewCourseTitle("");
    setNewCourseSlug("");
    await loadCourses();
    setSelectedCourseId(created.id);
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
    const selectedCourse = courses.find((c) => c.id === selectedCourseId);
    const slug = buildAssignmentCanonicalSlug(
      selectedCourse?.slug ?? "kurs",
      title,
      newAssignSlug,
    );
    if (title.length === 0) {
      setErrorMsg("Bitte einen Aufgabentitel eingeben.");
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
      const errBody = (await res.json().catch(() => ({}))) as { message?: string };
      setErrorMsg(errBody.message ?? `Aufgabe konnte nicht angelegt werden (HTTP ${res.status})`);
      return;
    }
    const created = (await res.json()) as AssignmentSummary;
    setNewAssignTitle("");
    setNewAssignSlug("");
    await loadAssignments(selectedCourseId);
    setNotice(`Aufgabe „${created.title}“ (${created.moduleKind}) erstellt.`);
  };

  const handleStartBeamer = async () => {
    setErrorMsg(null);
    setNotice(null);
    if (selectedCourseId.length === 0) {
      setErrorMsg("Bitte zuerst einen Kurs auswählen.");
      return;
    }
    const res = await apiFetch(
      `${OIDE_API_PREFIX}/courses/${encodeURIComponent(selectedCourseId)}/beamer-sessions`,
      {
        method: "POST",
        body: JSON.stringify(
          beamerAssignmentId.length > 0 ? { assignmentId: beamerAssignmentId } : {},
        ),
      },
    );
    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { message?: string };
      setErrorMsg(errBody.message ?? `Beamer-Sitzung fehlgeschlagen (HTTP ${res.status})`);
      return;
    }
    const created = (await res.json()) as BeamerSessionCreateResponse;
    const boundCourseId = selectedCourseId;
    const boundAssignmentId = beamerAssignmentId;
    setActiveBeamer({
      session: created,
      courseId: boundCourseId,
      assignmentId: boundAssignmentId,
    });
    await loadBeamerCandidates(boundCourseId, boundAssignmentId);
    setNotice("Beamer-Sitzung gestartet (Token nur im Fragment, gültig 4 h).");
  };

  const handleStageWorkspace = async (candidate: BeamerCandidate) => {
    if (activeBeamer === null) {
      setErrorMsg("Bitte zuerst eine Beamer-Sitzung starten.");
      return;
    }
    setErrorMsg(null);
    const res = await apiFetch(`${OIDE_API_PREFIX}/beamer/stage`, {
      method: "POST",
      body: JSON.stringify({
        beamerToken: activeBeamer.session.token,
        workspaceId: candidate.workspaceId,
        slotId: candidate.slotId,
        anonymousLabel: candidate.anonymousLabel,
      }),
    });
    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { message?: string };
      setErrorMsg(errBody.message ?? `Projektion fehlgeschlagen (HTTP ${res.status})`);
      return;
    }
    setNotice(`${candidate.anonymousLabel} wird auf dem Beamer projiziert.`);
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
      const errBody = (await res.json().catch(() => ({}))) as { message?: string };
      setErrorMsg(
        `Klausur-Quarantäne-Sperre (409): ${errBody.message ?? "Cluster darf erst nach Klausur-Freigabe für den Agenten freigegeben werden."}`,
      );
      return;
    }
    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { message?: string };
      setErrorMsg(errBody.message ?? `Triage fehlgeschlagen (HTTP ${res.status})`);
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
      setErrorMsg(`Repro-Bundle konnte nicht geladen werden (HTTP ${res.status})`);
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
      ? buildBeamerUrl(activeBeamer.session.token, activeBeamer.session.streamTopic)
      : null;

  const oidcLoginHref = `${OIDE_API_PREFIX}/auth/oidc/login?redirectTo=${encodeURIComponent("/cockpit")}`;

  return (
    <div class="oide-shell" data-theme="light" data-profile="sek2">
      <header class="oide-zone-a">
        <div class="oide-topbar-inner">
          <div class="oide-topbar-group oide-topbar-left">
            <strong class="oide-topbar-title">Lehrer-Cockpit</strong>
            <a href="/app" class="oide-btn oide-btn--ghost oide-btn--compact oide-ctrl-link-btn">
              <ExpandIcon size={13} />
              <span>IDE</span>
              <span class="oide-ctrl-hide-xs">(/app)</span>
            </a>
          </div>
          <div class="oide-topbar-group oide-topbar-right">
            {principal !== null ? (
              <>
                <span class="oide-ctrl-user-pill" title={`${principal.displayName} (${principal.schoolRole})`}>
                  <span class="oide-ctrl-user-name">{principal.displayName}</span>
                  <span class="oide-ctrl-hide-xs">· {principal.schoolRole}</span>
                </span>
                <button
                  type="button"
                  class="oide-btn oide-btn--compact"
                  onClick={() => {
                    void authClient.logout();
                    setNotice("Abgemeldet.");
                  }}
                >
                  Abmelden
                </button>
              </>
            ) : (
              <>
                <a href={oidcLoginHref} class="oide-btn oide-btn--primary oide-btn--compact oide-ctrl-link-btn">
                  Schul-Login
                </a>
                <button
                  type="button"
                  class="oide-btn oide-btn--compact"
                  onClick={() => void handleDevLogin()}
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
          {errorMsg !== null ? (
            <div role="alert" class="oide-ctrl-banner oide-ctrl-banner--error">
              <span>{errorMsg}</span>
            </div>
          ) : null}

          {notice !== null ? (
            <div role="status" class="oide-ctrl-banner oide-ctrl-banner--success">
              <span>{notice}</span>
            </div>
          ) : null}

          {principal === null ? (
            <div class="oide-ctrl-signin-wrap">
              <section class="oide-ctrl-signin-card" aria-label="Anmeldung Lehrkraft">
                <div>
                  <h1 class="oide-ctrl-signin-title">Lehrer-Cockpit</h1>
                  <p class="oide-ctrl-signin-desc" style={{ marginTop: "8px" }}>
                    Melde dich als Lehrkraft über den Schul-Login (OIDC) oder im Entwicklungsmodus
                    per Dev-Login an, um Kurse, Aufgaben, SpeedGrader, Beamer-Steuerung und
                    Prüfungen zu verwalten.
                  </p>
                </div>
                <div class="oide-ctrl-signin-actions">
                  <a href={oidcLoginHref} class="oide-btn oide-btn--primary oide-ctrl-link-btn">
                    Schul-Login (OIDC)
                  </a>
                  <button
                    type="button"
                    class="oide-btn"
                    onClick={() => void handleDevLogin()}
                  >
                    Dev-Login (Lehrkraft)
                  </button>
                </div>
              </section>
            </div>
          ) : (
            <>
              <nav aria-label="Cockpit-Bereiche" class="oide-ctrl-nav-scroll">
                <div role="tablist" class="oide-segmented oide-ctrl-segmented">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "courses"}
                    class="oide-tab"
                    onClick={() => setTab("courses")}
                  >
                    <BookIcon size={15} />
                    <span>Kurse &amp; Aufgaben</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "help"}
                    class="oide-tab"
                    onClick={() => setTab("help")}
                  >
                    <HandIcon size={15} />
                    <span>Live-Hilfe</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "speedgrader"}
                    class="oide-tab"
                    onClick={() => setTab("speedgrader")}
                  >
                    <CheckIcon size={15} />
                    <span>SpeedGrader 2.0</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "oral"}
                    class="oide-tab"
                    onClick={() => setTab("oral")}
                  >
                    <HistoryIcon size={15} />
                    <span>Kurzgespräch (5 Min.)</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "exams"}
                    class="oide-tab"
                    onClick={() => setTab("exams")}
                  >
                    <FlaskIcon size={15} />
                    <span>Prüfungen &amp; Klausuren</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "beamer"}
                    class="oide-tab"
                    onClick={() => setTab("beamer")}
                  >
                    <EyeIcon size={15} />
                    <span>Beamer-Steuerung</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "bugs"}
                    class="oide-tab"
                    onClick={() => setTab("bugs")}
                  >
                    <BugIcon size={15} />
                    <span>Fehlermeldungen (Triage-Board)</span>
                  </button>
                </div>
              </nav>

              {tab === "courses" ? (
                <div class="oide-ctrl-grid-2">
                  <section class="oide-ctrl-card">
                    <div>
                      <h2 class="oide-ctrl-heading">Kurse</h2>
                      <p class="oide-ctrl-subtitle">
                        Kurs anlegen oder auswählen, um Aufgaben zu verwalten.
                      </p>
                    </div>
                    <form
                      onSubmit={(e) => void handleCreateCourse(e)}
                      style={{ display: "flex", flexDirection: "column", gap: "10px" }}
                    >
                      <input
                        type="text"
                        class="oide-ctrl-input"
                        placeholder="Kurstitel (z. B. EF Informatik Kurs 1)"
                        value={newCourseTitle}
                        onInput={(e) => setNewCourseTitle(e.currentTarget.value)}
                      />
                      <div class="oide-ctrl-row-nowrap">
                        <input
                          type="text"
                          class="oide-ctrl-input"
                          placeholder="Slug (optional, z. B. 2026-27/ef-inf-1)"
                          value={newCourseSlug}
                          onInput={(e) => setNewCourseSlug(e.currentTarget.value)}
                          style={{ flex: "1 1 auto" }}
                        />
                        <input
                          type="text"
                          class="oide-ctrl-input"
                          placeholder="Schuljahr"
                          value={newCourseYear}
                          onInput={(e) => setNewCourseYear(e.currentTarget.value)}
                          style={{ width: "110px", flexShrink: 0 }}
                        />
                      </div>
                      <button type="submit" class="oide-btn oide-btn--primary">
                        Kurs anlegen
                      </button>
                    </form>

                    <ul class="oide-ctrl-list">
                      {courses.map((course) => (
                        <li key={course.id}>
                          <button
                            type="button"
                            class="oide-ctrl-course-btn"
                            aria-current={course.id === selectedCourseId ? "true" : undefined}
                            onClick={() => setSelectedCourseId(course.id)}
                          >
                            <span style={{ fontWeight: 600, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {course.title}
                            </span>
                            <span class="oide-ctrl-course-meta">
                              {course.slug} · {course.schoolYear}
                            </span>
                          </button>
                        </li>
                      ))}
                      {courses.length === 0 ? (
                        <li class="oide-ctrl-empty">Noch keine Kurse vorhanden.</li>
                      ) : null}
                    </ul>
                  </section>

                  <section class="oide-ctrl-card">
                    <div>
                      <h2 class="oide-ctrl-heading">Aufgaben</h2>
                      <p class="oide-ctrl-subtitle">
                        Neue Aufgabe für den gewählten Kurs anlegen.
                      </p>
                    </div>
                    <form
                      onSubmit={(e) => void handleCreateAssignment(e)}
                      style={{ display: "flex", flexDirection: "column", gap: "10px" }}
                    >
                      <input
                        type="text"
                        class="oide-ctrl-input"
                        placeholder="Aufgabentitel (z. B. Vorzeichen prüfen)"
                        value={newAssignTitle}
                        onInput={(e) => setNewAssignTitle(e.currentTarget.value)}
                      />
                      <input
                        type="text"
                        class="oide-ctrl-input"
                        placeholder="Slug (optional, z. B. ef-inf-1/vorzeichen-pruefen)"
                        value={newAssignSlug}
                        onInput={(e) => setNewAssignSlug(e.currentTarget.value)}
                      />
                      <div class="oide-ctrl-row-nowrap">
                        <select
                          aria-label="Modultyp"
                          class="oide-select oide-ctrl-select"
                          value={newAssignKind}
                          onChange={(e) => setNewAssignKind(e.currentTarget.value as ModuleKind)}
                          style={{ flex: "1 1 auto" }}
                        >
                          {MODULE_KINDS.map((k) => (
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
                            setNewAssignPreset(e.currentTarget.value as PedagogicalPreset)
                          }
                        >
                          {PRESETS.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.label}
                            </option>
                          ))}
                        </select>
                      </div>
                      <button
                        type="submit"
                        class="oide-btn oide-btn--primary"
                        disabled={selectedCourseId.length === 0}
                      >
                        Aufgabe erstellen
                      </button>
                    </form>

                    <ul class="oide-ctrl-list">
                      {assignments.map((assign) => (
                        <li key={assign.id} class="oide-ctrl-list-item">
                          <div style={{ minWidth: 0, flex: "1 1 200px" }}>
                            <strong style={{ display: "block", fontSize: "14px" }}>
                              {assign.title}
                            </strong>
                            <div class="oide-ctrl-subtitle" style={{ marginTop: "2px" }}>
                              {assign.slug} · {assign.moduleKind} · {assign.preset}
                            </div>
                          </div>
                          <a href="/app" class="oide-btn oide-btn--compact oide-ctrl-link-btn">
                            <ExpandIcon size={13} />
                            <span>In IDE öffnen</span>
                          </a>
                        </li>
                      ))}
                      {assignments.length === 0 ? (
                        <li class="oide-ctrl-empty">Keine Aufgaben in diesem Kurs.</li>
                      ) : null}
                    </ul>
                  </section>
                </div>
              ) : null}

              {tab === "help" ? (
                <HelpQueuePanel
                  courses={courses}
                  selectedCourseId={selectedCourseId}
                  onSelectCourse={setSelectedCourseId}
                  apiFetch={apiFetch}
                  onNotice={setNotice}
                  onError={setErrorMsg}
                />
              ) : null}

              {tab === "speedgrader" ? (
                <SpeedGraderPanel
                  courses={courses}
                  selectedCourseId={selectedCourseId}
                  onSelectCourse={setSelectedCourseId}
                  assignments={assignments}
                  apiFetch={apiFetch}
                  onNotice={setNotice}
                  onError={setErrorMsg}
                />
              ) : null}

              {tab === "oral" ? (
                <OralExamPanel
                  courses={courses}
                  selectedCourseId={selectedCourseId}
                  onSelectCourse={setSelectedCourseId}
                  assignments={assignments}
                  apiFetch={apiFetch}
                  onNotice={setNotice}
                  onError={setErrorMsg}
                />
              ) : null}

              {tab === "exams" ? (
                <ExamControlPanel
                  courses={courses}
                  selectedCourseId={selectedCourseId}
                  onSelectCourse={setSelectedCourseId}
                  assignments={assignments}
                  apiFetch={apiFetch}
                  onNotice={setNotice}
                  onError={setErrorMsg}
                />
              ) : null}

              {tab === "beamer" ? (
                <section class="oide-ctrl-section">
                  <div class="oide-ctrl-card">
                    <div>
                      <h2 class="oide-ctrl-heading">Dual-Screen Beamer-Steuerung</h2>
                      <p class="oide-ctrl-subtitle">
                        Anonyme Projektion (0 PII) im High-Contrast-Hellmodus. Opt-Out-Schüler
                        werden automatisch herausgefiltert.
                      </p>
                    </div>

                    <div class="oide-ctrl-toolbar">
                      <select
                        aria-label="Kurs für Beamer"
                        class="oide-select oide-ctrl-select"
                        value={selectedCourseId}
                        onChange={(e) => setSelectedCourseId(e.currentTarget.value)}
                      >
                        {courses.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.title}
                          </option>
                        ))}
                      </select>
                      <select
                        aria-label="Aufgabe filtern (optional)"
                        class="oide-select oide-ctrl-select"
                        value={beamerAssignmentId}
                        onChange={(e) => setBeamerAssignmentId(e.currentTarget.value)}
                      >
                        <option value="">Alle Aufgaben im Kurs</option>
                        {assignments.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.title} ({a.moduleKind})
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        class="oide-btn oide-btn--primary"
                        onClick={() => void handleStartBeamer()}
                        disabled={selectedCourseId.length === 0}
                      >
                        <EyeIcon size={14} />
                        <span>Beamer-Sitzung starten</span>
                      </button>
                      {beamerOpenUrl !== null ? (
                        <a
                          href={beamerOpenUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          class="oide-btn oide-btn--primary oide-ctrl-link-btn"
                        >
                          <ExpandIcon size={14} />
                          <span>/beamer öffnen</span>
                        </a>
                      ) : null}
                      {activeBeamer !== null ? (
                        <button
                          type="button"
                          class="oide-btn"
                          onClick={() =>
                            void loadBeamerCandidates(
                              activeBeamer.courseId,
                              activeBeamer.assignmentId,
                            )
                          }
                        >
                          <HistoryIcon size={14} />
                          <span>Lösungen aktualisieren</span>
                        </button>
                      ) : null}
                    </div>
                  </div>

                  {activeBeamer !== null ? (
                    <div class="oide-ctrl-card">
                      <div class="oide-ctrl-row" style={{ justifyContent: "space-between" }}>
                        <h3 class="oide-ctrl-subheading">Freigegebene Lösungen</h3>
                        <span class="oide-ctrl-subtitle" style={{ margin: 0 }}>
                          Topic: <code>{activeBeamer.session.streamTopic}</code> · Gültig bis:{" "}
                          {activeBeamer.session.expiresAt}
                        </span>
                      </div>

                      {beamerCandidates.length === 0 ? (
                        <div class="oide-ctrl-empty">
                          Keine freigegebenen Schüler-Workspaces (Opt-Out wird automatisch
                          gefiltert).
                        </div>
                      ) : (
                        <div class="oide-ctrl-list">
                          {beamerCandidates.map((candidate) => (
                            <div key={candidate.workspaceId} class="oide-ctrl-list-item">
                              <div style={{ minWidth: 0 }}>
                                <div class="oide-ctrl-row">
                                  <strong>{candidate.anonymousLabel}</strong>
                                  <span class="oide-ctrl-badge">{candidate.moduleKind}</span>
                                </div>
                                <div class="oide-ctrl-subtitle" style={{ marginTop: "2px" }}>
                                  Slot: {candidate.slotId} · {candidate.fileCount} Datei(en)
                                </div>
                              </div>
                              <button
                                type="button"
                                class="oide-btn oide-btn--primary"
                                onClick={() => void handleStageWorkspace(candidate)}
                              >
                                <EyeIcon size={14} />
                                <span>Auf Beamer projizieren</span>
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  ) : null}
                </section>
              ) : null}

              {tab === "bugs" ? (
                <section class="oide-ctrl-section">
                  <div class="oide-ctrl-section-header">
                    <div>
                      <h2 class="oide-ctrl-heading">Fehlermeldungen (Triage-Board)</h2>
                      <p class="oide-ctrl-subtitle">
                        Gemeldete Bug-Cluster sichten, kategorisieren und bei Bedarf für den
                        Fix-Agenten freigeben.
                      </p>
                    </div>
                    <button
                      type="button"
                      class="oide-btn"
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
                          <div class="oide-ctrl-row" style={{ justifyContent: "space-between" }}>
                            <div class="oide-ctrl-row">
                              <strong>{cluster.bestSamplePublicId}</strong>
                              <span class="oide-ctrl-badge">{cluster.moduleKind}</span>
                              <span class="oide-ctrl-badge">{cluster.category}</span>
                              <span class="oide-ctrl-subtitle" style={{ margin: 0 }}>
                                {cluster.reportCount} Meldung(en)
                              </span>
                              {cluster.quarantineState === "exam_quarantine" ? (
                                <span class="oide-ctrl-badge oide-ctrl-badge--warning">
                                  Klausur-Quarantäne
                                </span>
                              ) : null}
                            </div>
                            <button
                              type="button"
                              class="oide-btn oide-btn--compact"
                              onClick={() => void handleDownloadRepro(cluster.bestSamplePublicId)}
                            >
                              <DownloadIcon size={14} />
                              <span>Repro-JSON</span>
                            </button>
                          </div>

                          <div class="oide-ctrl-row" style={{ gap: "14px" }}>
                            <label class="oide-ctrl-row" style={{ gap: "6px", fontSize: "13px" }}>
                              <span style={{ color: "var(--oide-fg-muted)" }}>Status:</span>
                              <select
                                aria-label={`Status für Cluster ${cluster.clusterId}`}
                                class="oide-select oide-ctrl-select"
                                value={cluster.status}
                                onChange={(e) =>
                                  void handleTriageUpdate(cluster.clusterId, {
                                    status: e.currentTarget.value as BugClusterStatus,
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
                              style={{ gap: "6px", fontSize: "13px", cursor: "pointer" }}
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

      <footer class="oide-zone-e">
        <div class="oide-statusbar-left">
          <span>Zone 2 (Control)</span>
          <span class="oide-statusbar-secondary">
            · frame-ancestors &apos;none&apos; · 0 Execution-Worker
          </span>
        </div>
        <div class="oide-statusbar-right">
          <span>{courses.length} Kurs(e)</span>
        </div>
      </footer>
    </div>
  );
}
