import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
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
  type WorkspaceSummary,
} from "@oide/contracts";
import { AuthClient } from "@oide/client-core";
import { buildBeamerUrl } from "./beamer-hash.js";

type CockpitTab = "courses" | "beamer" | "bugs";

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

function slugify(value: string): string {
  const cleaned = value
    .toLowerCase()
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 64) : "neu";
}

interface BeamerStageRow {
  readonly view: BeamerWorkspaceView;
  readonly workspaceId: string | null;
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
  const [beamerSession, setBeamerSession] = useState<BeamerSessionCreateResponse | null>(null);
  const [beamerAssignmentId, setBeamerAssignmentId] = useState<string>("");
  const [beamerRows, setBeamerRows] = useState<readonly BeamerStageRow[]>([]);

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
      const res = await apiFetch(`${OIDE_API_PREFIX}/courses/${encodeURIComponent(courseId)}/assignments`);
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

  const loadBeamerWorkspaces = useCallback(
    async (session: BeamerSessionCreateResponse, courseId: string, assignmentId: string) => {
      const [beamerRes, courseWsRes] = await Promise.all([
        fetch(`${OIDE_API_PREFIX}/beamer/workspaces`, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${session.token}`,
            Accept: "application/json",
          },
          credentials: "omit",
        }),
        apiFetch(`${OIDE_API_PREFIX}/workspaces?courseId=${encodeURIComponent(courseId)}`),
      ]);

      if (!beamerRes.ok) {
        throw new Error(`Beamer-Workspaces konnten nicht geladen werden (HTTP ${beamerRes.status})`);
      }

      const views = (await beamerRes.json()) as BeamerWorkspaceView[];
      let matchingWorkspaces: WorkspaceSummary[] = [];
      if (courseWsRes.ok) {
        const allWs = (await courseWsRes.json()) as WorkspaceSummary[];
        matchingWorkspaces = allWs
          .filter(
            (ws) =>
              !ws.showcaseOptOut &&
              (assignmentId.length === 0 || ws.assignmentId === assignmentId),
          )
          .sort((a, b) => Number(a.id) - Number(b.id));
      }

      const rows: BeamerStageRow[] = views.map((view, idx) => ({
        view,
        workspaceId: matchingWorkspaces[idx]?.id ?? null,
      }));
      setBeamerRows(rows);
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
    const slug = (newCourseSlug.trim() || slugify(title)).toLowerCase();
    if (title.length === 0) {
      setErrorMsg("Bitte einen Kurstitel eingeben.");
      return;
    }
    const res = await apiFetch(`${OIDE_API_PREFIX}/courses`, {
      method: "POST",
      body: JSON.stringify({
        slug,
        title,
        schoolYear: newCourseYear.trim() || "2026/27",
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
    const slug = (newAssignSlug.trim() || slugify(title)).toLowerCase();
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
    setBeamerSession(created);
    await loadBeamerWorkspaces(created, selectedCourseId, beamerAssignmentId);
    setNotice("Beamer-Sitzung gestartet (Token nur im Fragment, gültig 4 h).");
  };

  const handleStageWorkspace = async (row: BeamerStageRow) => {
    if (beamerSession === null || row.workspaceId === null) {
      setErrorMsg("Workspace-ID für diesen Slot konnte nicht aufgelöst werden.");
      return;
    }
    setErrorMsg(null);
    const res = await apiFetch(`${OIDE_API_PREFIX}/beamer/stage`, {
      method: "POST",
      body: JSON.stringify({
        beamerToken: beamerSession.token,
        workspaceId: row.workspaceId,
        slotId: row.view.slotId,
        anonymousLabel: row.view.anonymousLabel,
      }),
    });
    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { message?: string };
      setErrorMsg(errBody.message ?? `Projektion fehlgeschlagen (HTTP ${res.status})`);
      return;
    }
    setNotice(`${row.view.anonymousLabel} wird auf dem Beamer projiziert.`);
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
    beamerSession !== null
      ? buildBeamerUrl(beamerSession.token, beamerSession.streamTopic)
      : null;

  return (
    <div class="oide-shell" data-theme="light" data-profile="sek2">
      <header class="oide-zone-a">
        <div class="oide-topbar-group">
          <strong class="oide-topbar-title">Informatik-Werkstatt — Lehrer-Cockpit</strong>
          <a href="/app" class="oide-btn">
            IDE öffnen (/app)
          </a>
        </div>
        <div class="oide-topbar-group">
          {principal !== null ? (
            <>
              <span>
                {principal.displayName} ({principal.schoolRole})
              </span>
              <button
                type="button"
                class="oide-btn"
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
              <a
                href={`${OIDE_API_PREFIX}/auth/oidc/login?redirectTo=${encodeURIComponent("/cockpit")}`}
                class="oide-btn oide-btn--primary"
              >
                Schul-Login (OIDC)
              </a>
              <button type="button" class="oide-btn" onClick={() => void handleDevLogin()}>
                Dev-Login (Lehrkraft)
              </button>
            </>
          )}
        </div>
      </header>

      <main style={{ flex: "1 1 auto", minHeight: 0, padding: "20px", overflow: "auto" }}>
        {errorMsg !== null ? (
          <div
            role="alert"
            style={{
              padding: "10px 14px",
              marginBottom: "12px",
              border: "1px solid #dc2626",
              background: "#fef2f2",
              color: "#991b1b",
              borderRadius: "6px",
            }}
          >
            {errorMsg}
          </div>
        ) : null}

        {notice !== null ? (
          <div
            role="status"
            style={{
              padding: "10px 14px",
              marginBottom: "12px",
              border: "1px solid #16a34a",
              background: "#f0fdf4",
              color: "#166534",
              borderRadius: "6px",
            }}
          >
            {notice}
          </div>
        ) : null}

        {principal === null ? (
          <section style={{ maxWidth: "560px", margin: "40px auto" }}>
            <h1>Anmeldung erforderlich</h1>
            <p>
              Melde dich als Lehrkraft über den Schul-Login (OIDC) oder im Entwicklungsmodus per
              Dev-Login an, um Kurse, Aufgaben, Beamer-Steuerung und das Bug-Triage-Board zu nutzen.
            </p>
          </section>
        ) : (
          <>
            <nav aria-label="Cockpit-Bereiche" style={{ display: "flex", gap: "8px", marginBottom: "16px" }}>
              <button
                type="button"
                class={`oide-btn${tab === "courses" ? " oide-btn--primary" : ""}`}
                onClick={() => setTab("courses")}
              >
                Kurse &amp; Aufgaben
              </button>
              <button
                type="button"
                class={`oide-btn${tab === "beamer" ? " oide-btn--primary" : ""}`}
                onClick={() => setTab("beamer")}
              >
                Beamer-Steuerung
              </button>
              <button
                type="button"
                class={`oide-btn${tab === "bugs" ? " oide-btn--primary" : ""}`}
                onClick={() => setTab("bugs")}
              >
                Fehlermeldungen (Triage-Board)
              </button>
            </nav>

            {tab === "courses" ? (
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "20px" }}>
                <section>
                  <h2>Kurse</h2>
                  <form
                    onSubmit={(e) => void handleCreateCourse(e)}
                    style={{ display: "flex", flexDirection: "column", gap: "8px", marginBottom: "16px" }}
                  >
                    <input
                      type="text"
                      placeholder="Kurstitel (z. B. EF Informatik Kurs 1)"
                      value={newCourseTitle}
                      onInput={(e) => setNewCourseTitle(e.currentTarget.value)}
                    />
                    <div style={{ display: "flex", gap: "8px" }}>
                      <input
                        type="text"
                        placeholder="Slug (optional, z. B. ef-inf-1)"
                        value={newCourseSlug}
                        onInput={(e) => setNewCourseSlug(e.currentTarget.value)}
                        style={{ flex: 1 }}
                      />
                      <input
                        type="text"
                        placeholder="Schuljahr"
                        value={newCourseYear}
                        onInput={(e) => setNewCourseYear(e.currentTarget.value)}
                        style={{ width: "110px" }}
                      />
                    </div>
                    <button type="submit" class="oide-btn oide-btn--primary">
                      Kurs anlegen
                    </button>
                  </form>

                  <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "flex", flexDirection: "column", gap: "6px" }}>
                    {courses.map((course) => (
                      <li key={course.id}>
                        <button
                          type="button"
                          class={`oide-btn${course.id === selectedCourseId ? " oide-btn--primary" : ""}`}
                          style={{ width: "100%", justifyContent: "space-between", display: "flex" }}
                          onClick={() => setSelectedCourseId(course.id)}
                        >
                          <span>{course.title}</span>
                          <span>
                            {course.slug} · {course.schoolYear}
                          </span>
                        </button>
                      </li>
                    ))}
                    {courses.length === 0 ? <li>Noch keine Kurse vorhanden.</li> : null}
                  </ul>
                </section>

                <section>
                  <h2>Aufgaben</h2>
                  <form
                    onSubmit={(e) => void handleCreateAssignment(e)}
                    style={{ display: "flex", flexDirection: "column", gap: "8px", marginBottom: "16px" }}
                  >
                    <input
                      type="text"
                      placeholder="Aufgabentitel (z. B. Vorzeichen prüfen)"
                      value={newAssignTitle}
                      onInput={(e) => setNewAssignTitle(e.currentTarget.value)}
                    />
                    <input
                      type="text"
                      placeholder="Slug (optional, z. B. vorzeichen-pruefen)"
                      value={newAssignSlug}
                      onInput={(e) => setNewAssignSlug(e.currentTarget.value)}
                    />
                    <div style={{ display: "flex", gap: "8px" }}>
                      <select
                        aria-label="Modultyp"
                        value={newAssignKind}
                        onChange={(e) => setNewAssignKind(e.currentTarget.value as ModuleKind)}
                        style={{ flex: 1 }}
                      >
                        {MODULE_KINDS.map((k) => (
                          <option key={k.id} value={k.id}>
                            {k.label}
                          </option>
                        ))}
                      </select>
                      <select
                        aria-label="Modus"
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

                  <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "flex", flexDirection: "column", gap: "8px" }}>
                    {assignments.map((assign) => (
                      <li
                        key={assign.id}
                        style={{
                          padding: "10px",
                          border: "1px solid var(--oide-border)",
                          borderRadius: "6px",
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center",
                        }}
                      >
                        <div>
                          <strong>{assign.title}</strong>
                          <div style={{ fontSize: "0.85rem", opacity: 0.8 }}>
                            {assign.slug} · {assign.moduleKind} · {assign.preset}
                          </div>
                        </div>
                        <a href="/app" class="oide-btn">
                          In IDE öffnen
                        </a>
                      </li>
                    ))}
                    {assignments.length === 0 ? <li>Keine Aufgaben in diesem Kurs.</li> : null}
                  </ul>
                </section>
              </div>
            ) : null}

            {tab === "beamer" ? (
              <section style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
                <h2>Dual-Screen Beamer-Steuerung</h2>
                <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
                  <select
                    aria-label="Kurs für Beamer"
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
                    Beamer-Sitzung starten
                  </button>
                  {beamerOpenUrl !== null ? (
                    <a
                      href={beamerOpenUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      class="oide-btn oide-btn--primary"
                    >
                      /beamer in neuem Fenster öffnen
                    </a>
                  ) : null}
                  {beamerSession !== null ? (
                    <button
                      type="button"
                      class="oide-btn"
                      onClick={() =>
                        void loadBeamerWorkspaces(
                          beamerSession,
                          selectedCourseId,
                          beamerAssignmentId,
                        )
                      }
                    >
                      Lösungen aktualisieren
                    </button>
                  ) : null}
                </div>

                {beamerSession !== null ? (
                  <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                    <p style={{ margin: 0, fontSize: "0.9rem" }}>
                      Aktives Topic: <code>{beamerSession.streamTopic}</code> · Gültig bis:{" "}
                      {beamerSession.expiresAt}
                    </p>
                    {beamerRows.length === 0 ? (
                      <p>Keine freigegebenen Schüler-Workspaces (Opt-Out wird automatisch gefiltert).</p>
                    ) : (
                      beamerRows.map((row) => (
                        <div
                          key={row.view.slotId}
                          style={{
                            padding: "12px",
                            border: "1px solid var(--oide-border)",
                            borderRadius: "6px",
                            display: "flex",
                            justifyContent: "space-between",
                            alignItems: "center",
                          }}
                        >
                          <div>
                            <strong>{row.view.anonymousLabel}</strong> ({row.view.moduleKind})
                            <div style={{ fontSize: "0.85rem", opacity: 0.8 }}>
                              Slot: {row.view.slotId} · Dateien:{" "}
                              {row.view.files.map((f) => f.path).join(", ") || "—"}
                            </div>
                          </div>
                          <button
                            type="button"
                            class="oide-btn oide-btn--primary"
                            disabled={row.workspaceId === null}
                            onClick={() => void handleStageWorkspace(row)}
                          >
                            Auf Beamer projizieren
                          </button>
                        </div>
                      ))
                    )}
                  </div>
                ) : null}
              </section>
            ) : null}

            {tab === "bugs" ? (
              <section style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <h2 style={{ margin: 0 }}>Fehlermeldungen (Triage-Board)</h2>
                  <button
                    type="button"
                    class="oide-btn"
                    onClick={() => void loadBugClusters()}
                  >
                    Aktualisieren
                  </button>
                </div>

                {bugClusters.length === 0 ? (
                  <p>Aktuell liegen keine gemeldeten Bug-Cluster vor.</p>
                ) : (
                  bugClusters.map((cluster) => (
                    <div
                      key={cluster.clusterId}
                      style={{
                        padding: "12px",
                        border: "1px solid var(--oide-border)",
                        borderRadius: "6px",
                        display: "flex",
                        flexDirection: "column",
                        gap: "8px",
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                        <div>
                          <strong>
                            {cluster.bestSamplePublicId} ({cluster.moduleKind} · {cluster.category})
                          </strong>{" "}
                          <span>· {cluster.reportCount} Meldung(en)</span>
                          {cluster.quarantineState === "exam_quarantine" ? (
                            <span
                              style={{
                                marginLeft: "8px",
                                padding: "2px 8px",
                                background: "#fef3c7",
                                color: "#92400e",
                                border: "1px solid #f59e0b",
                                borderRadius: "4px",
                                fontWeight: 600,
                              }}
                            >
                              ⚠ Klausur-Quarantäne
                            </span>
                          ) : null}
                        </div>
                        <button
                          type="button"
                          class="oide-btn"
                          onClick={() => void handleDownloadRepro(cluster.bestSamplePublicId)}
                        >
                          Repro-JSON herunterladen
                        </button>
                      </div>

                      <div style={{ display: "flex", gap: "12px", alignItems: "center", flexWrap: "wrap" }}>
                        <label style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                          <span>Status:</span>
                          <select
                            aria-label={`Status für Cluster ${cluster.clusterId}`}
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

                        <label style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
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
                  ))
                )}
              </section>
            ) : null}
          </>
        )}
      </main>

      <footer class="oide-zone-e">
        <span>Zone 2 (Control) · frame-ancestors &apos;none&apos; · 0 Execution-Worker</span>
        <span>{courses.length} Kurs(e)</span>
      </footer>
    </div>
  );
}
