import { render } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  OIDE_API_PREFIX,
  type AssignmentSummary,
  type CourseSummary,
  type EnvSummary,
  type ModuleKind,
  type Principal,
  type SchoolRole,
  type ThemeId,
  type UiProfileId,
  type WorkspaceDetail,
  type WorkspaceFile,
} from "@oide/contracts";
import {
  AuthClient,
  KeepaliveBudgetScheduler,
  NativeHostAdapter,
  ReproCaptureService,
  SaveEngine,
  createDirtyJournal,
  type IndexedDbFactoryLike,
  type KnownPiiIdentifiers,
} from "@oide/client-core";
import {
  BugReportModal,
  CodeEditorCm6,
  CodeSymbolBar,
  GlossaryDrawer,
  IceBanner,
  ParsonsWidget,
  PrimmPhaseStepper,
  SafeMarkdown,
  TieredHintsPanel,
  WorkbenchShell,
  resolveEffectiveUiConfig,
  useVisualViewport,
  type CodeEditorApi,
  type ParsonsBlock,
  type PrimmPhase,
  type TieredHintItem,
  type WorkbenchInspectorTab,
  type WorkbenchModule,
  type WorkbenchToolbarAction,
} from "@oide/ui";
import {
  createStruktogrammModule,
  hasStruktogrammOptOut,
  setStruktogrammOptOut,
} from "@oide/edu-modules/struktogramm";
import {
  SqlWorkspaceView,
  type SqlExecuteResponse,
} from "@oide/edu-modules/sql";
import { JavaWorkspaceView } from "@oide/edu-modules/java";
import {
  AutomataWorkspaceView,
  createEmptyAutomatonDocument,
  hasAutomatonOptOut,
  serializeAutomatonDocument,
  setAutomatonOptOut,
} from "@oide/edu-modules/automata";
import {
  BlocksWorkspaceView,
  createDefaultBlocksSource,
  hasBlocksOptOut,
  setBlocksOptOut,
} from "@oide/edu-modules/blocks";
import {
  WebWorkspaceView,
  createDefaultWebSource,
  hasWebOptOut,
  setWebOptOut,
} from "@oide/edu-modules/web";
import {
  PythonWorkspaceView,
  createDefaultPythonSource,
  hasPythonOptOut,
  setPythonOptOut,
} from "@oide/edu-modules/python";
import { StageViewport } from "@oide/edu-modules/stage";
import {
  buildWorkspaceGradeRequest,
  formatGradeTestLabelDe,
  isGradableModuleKind,
  parseGradeHttpResponse,
  type ParsedGradeOutcome,
} from "./grade-helpers.js";
import "@oide/ui/styles/tokens.css";
import "@oide/ui/styles/workbench.css";

const DEFAULT_SOURCE = `// @oide:locked-start
public class Main {
  public static void main(String[] args) {
// @oide:locked-end
    System.out.println("Hallo Informatik-Werkstatt!");
// @oide:locked-start
  }
}
// @oide:locked-end
`;

const BEAMER_OPT_OUT_MARKER = "// nicht zeigen";

const DEFAULT_SQL_SOURCE = `-- Beispielabfrage auf der Q1-Schuldatenbank „Instahub“
SELECT u.username, COUNT(l.post_id) AS likes
FROM users u
JOIN posts p ON p.user_id = u.id
LEFT JOIN likes l ON l.post_id = p.id
WHERE u.grade_level = 'Q1'
GROUP BY u.username
ORDER BY likes DESC;
`;

const DEFAULT_AUTOMATA_SOURCE = serializeAutomatonDocument(
  createEmptyAutomatonDocument("dfa"),
);

const DEFAULT_BLOCKS_SOURCE = createDefaultBlocksSource();
const DEFAULT_WEB_SOURCE = createDefaultWebSource();
const DEFAULT_PYTHON_SOURCE = createDefaultPythonSource();

const DEFAULT_TASK_MARKDOWN = `# Informatik-Werkstatt

Wähle links im Aufgaben-Bereich einen Kurs und eine Aufgabe aus oder teste die Workbench direkt im Gastmodus.

- **Automatisches Speichern** mit Konfliktschutz (OCC)
- **Beamer-Schutz** (\`// nicht zeigen\`) blendet deine Lösung sofort aus
- **1-Klick-Fehlermeldung** mit 5-Sekunden-Undo
`;

const QUEUE_PARSONS_BLOCKS: readonly ParsonsBlock[] = [
  {
    id: "q-sig",
    code: "public int anzahlElemente(Queue<String> q) {",
    expectedIndent: 0,
  },
  {
    id: "q-init-help",
    code: "Queue<String> hilfe = new Queue<String>();",
    expectedIndent: 1,
  },
  {
    id: "q-init-count",
    code: "int anzahl = 0;",
    expectedIndent: 1,
  },
  {
    id: "q-while-count",
    code: "while (!q.isEmpty()) {",
    expectedIndent: 1,
  },
  {
    id: "q-distractor-early-deq",
    code: "q.dequeue(); // vor front()!",
    expectedIndent: 2,
    isDistractor: true,
  },
  {
    id: "q-enqueue-help",
    code: "hilfe.enqueue(q.front());",
    expectedIndent: 2,
  },
  {
    id: "q-dequeue",
    code: "q.dequeue();",
    expectedIndent: 2,
  },
  {
    id: "q-inc",
    code: "anzahl++;",
    expectedIndent: 2,
  },
  {
    id: "q-end-while-1",
    code: "}",
    expectedIndent: 1,
  },
  {
    id: "q-while-restore",
    code: "while (!hilfe.isEmpty()) {",
    expectedIndent: 1,
  },
  {
    id: "q-restore-enq",
    code: "q.enqueue(hilfe.front());",
    expectedIndent: 2,
  },
  {
    id: "q-restore-deq",
    code: "hilfe.dequeue();",
    expectedIndent: 2,
  },
  {
    id: "q-end-while-2",
    code: "}",
    expectedIndent: 1,
  },
  {
    id: "q-return",
    code: "return anzahl;",
    expectedIndent: 1,
  },
  {
    id: "q-close",
    code: "}",
    expectedIndent: 0,
  },
];

const QUEUE_PARSONS_INITIAL_ORDER: readonly string[] = [
  "q-sig",
  "q-init-count",
  "q-init-help",
  "q-while-count",
  "q-distractor-early-deq",
  "q-dequeue",
  "q-enqueue-help",
  "q-inc",
  "q-end-while-1",
  "q-while-restore",
  "q-restore-enq",
  "q-restore-deq",
  "q-end-while-2",
  "q-return",
  "q-close",
];

const QUEUE_TIERED_HINTS: readonly TieredHintItem[] = [
  {
    tier: 1,
    titleDe: "Stufe 1 · Denkanstoß (FIFO-Erhalt)",
    markdown:
      "Eine NRW-`Queue` hat keine `size()`-Methode. Wenn du Elemente zum Zählen entnimmst, gehen sie verloren — außer du parkst sie zwischen.",
  },
  {
    tier: 2,
    titleDe: "Stufe 2 · Struktur-Hinweis",
    markdown:
      "Nutze eine zweite Schlange `hilfe`: In der ersten `while`-Schleife schiebst du jedes Element von `q` nach `hilfe` und erhöhst `anzahl`. Vergiss das Zurückschütten in einer zweiten Schleife nicht!",
  },
  {
    tier: 3,
    titleDe: "Stufe 3 · Konkretes Muster",
    markdown:
      "Lies immer **zuerst** `q.front()` und rufe erst **danach** `q.dequeue()` auf. Eine Zeile in den Bausteinen ist ein Ablenker und gehört aussortiert.",
  },
];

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

type HelpTopicTag =
  | "syntax"
  | "logic"
  | "pointers"
  | "sql"
  | "understanding"
  | "other";

const HELP_TOPICS: readonly { readonly id: HelpTopicTag; readonly label: string }[] = [
  { id: "syntax", label: "Syntax" },
  { id: "logic", label: "Logik" },
  { id: "pointers", label: "Zeiger" },
  { id: "sql", label: "SQL" },
  { id: "understanding", label: "Verständnis" },
  { id: "other", label: "Sonstiges" },
];

type SaveIndicatorState =
  | "idle"
  | "saving"
  | "saved"
  | "conflict"
  | "exam_frozen"
  | "error";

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

function toggleBeamerOptOutComment(source: string, optOut: boolean): string {
  const lines = source.split("\n");
  const hasMarker = lines[0]?.trim() === BEAMER_OPT_OUT_MARKER;
  if (optOut && !hasMarker) {
    return `${BEAMER_OPT_OUT_MARKER}\n${source}`;
  }
  if (!optOut && hasMarker) {
    return lines.slice(1).join("\n");
  }
  return source;
}

function IdeApp() {
  const [theme, setTheme] = useState<ThemeId>("light");
  const [profile, setProfile] = useState<UiProfileId>("sek2");
  const [moduleKind, setModuleKind] = useState<ModuleKind>("java");
  const [activeFilePath, setActiveFilePath] = useState<string>("Main.java");
  const [source, setSource] = useState<string>(DEFAULT_SOURCE);
  const [consoleOutput, setConsoleOutput] = useState<string>(
    "Bereit. Wähle eine Aufgabe aus oder starte eine lokale Prüfung.",
  );
  const [beamerOptOut, setBeamerOptOut] = useState<boolean>(false);
  const [bugModalOpen, setBugModalOpen] = useState<boolean>(false);
  const [iceFingerprint, setIceFingerprint] = useState<string | null>(null);
  const [sharedDevice, setSharedDevice] = useState<boolean>(false);
  const [devSharedDeviceChecked, setDevSharedDeviceChecked] = useState<boolean>(false);
  const [principal, setPrincipal] = useState<Principal | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);

  // Backend Course / Assignment / Workspace state
  const [courses, setCourses] = useState<readonly CourseSummary[]>([]);
  const [selectedCourseId, setSelectedCourseId] = useState<string>("");
  const [assignments, setAssignments] = useState<readonly AssignmentSummary[]>([]);
  const [activeWorkspace, setActiveWorkspace] = useState<WorkspaceDetail | null>(null);
  const [activeFile, setActiveFile] = useState<WorkspaceFile | null>(null);
  const [saveState, setSaveState] = useState<SaveIndicatorState>("idle");
  const [snapshotStatus, setSnapshotStatus] = useState<string | null>(null);

  // Quiet Live-Help Queue state (strictly ephemeral in RAM, 0 local browser storage)
  const [helpPanelOpen, setHelpPanelOpen] = useState<boolean>(false);
  const [helpRaised, setHelpRaised] = useState<boolean>(false);
  const [helpTopic, setHelpTopic] = useState<HelpTopicTag>("understanding");
  const [helpNote, setHelpNote] = useState<string>("");
  const [helpBusy, setHelpBusy] = useState<boolean>(false);
  const [helpStatus, setHelpStatus] = useState<string | null>(null);

  // Zone-1 server-grader state (strictly ephemeral in RAM)
  const [gradeBusy, setGradeBusy] = useState<boolean>(false);
  const [gradeOutcome, setGradeOutcome] = useState<ParsedGradeOutcome | null>(null);
  const [gradePanelOpen, setGradePanelOpen] = useState<boolean>(false);

  // Offline DaZ Glossary & PRIMM/Parsons ephemeral practice state
  const [glossaryOpen, setGlossaryOpen] = useState<boolean>(false);
  const [primmPhase, setPrimmPhase] = useState<PrimmPhase>("predict");
  const [primmPrediction, setPrimmPrediction] = useState<string>("");

  const editorApiRef = useRef<CodeEditorApi | null>(null);
  const activeWorkspaceIdRef = useRef<string | null>(null);
  activeWorkspaceIdRef.current = activeWorkspace?.id ?? null;
  const gradeRequestSeqRef = useRef<number>(0);
  const gradeInFlightRef = useRef<boolean>(false);

  const resetGradeState = useCallback(() => {
    gradeRequestSeqRef.current += 1;
    gradeInFlightRef.current = false;
    setGradeBusy(false);
    setGradeOutcome(null);
    setGradePanelOpen(false);
  }, []);

  const authClient = useMemo(() => new AuthClient(), []);
  const reproService = useMemo(
    () => new ReproCaptureService({ authClient }),
    [authClient],
  );
  const nativeHost = useMemo(() => new NativeHostAdapter(), []);
  const viewport = useVisualViewport();

  const dirtyJournal = useMemo(() => {
    const idbFactory =
      !sharedDevice && typeof globalThis.indexedDB !== "undefined"
        ? (globalThis.indexedDB as unknown as IndexedDbFactoryLike)
        : null;
    return createDirtyJournal({
      sharedDevice,
      ...(principal !== null ? { userId: principal.userId } : {}),
      idbFactory,
    });
  }, [principal, sharedDevice]);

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
          setSaveState("saved");
          setBeamerOptOut(evt.showcaseOptOut);
        },
        onConflict: (evt) => {
          if (evt.workspaceId !== activeWorkspaceIdRef.current) {
            return;
          }
          setSaveState("conflict");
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
        },
      }),
    [authClient, dirtyJournal, keepaliveScheduler, sharedDevice],
  );

  useEffect(() => {
    const onPageHide = () => {
      void saveEngine.flushPagehide();
    };
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      saveEngine.dispose();
    };
  }, [saveEngine]);

  const hostKind = nativeHost.isAvailable()
    ? "ipad-app"
    : window.parent !== window
      ? "lti-iframe"
      : "standalone";

  const config = useMemo(
    () =>
      resolveEffectiveUiConfig({
        profile,
        preset: activeWorkspace?.frozen ? "exam" : "practice",
        sharedDevice,
        hostKind,
      }),
    [activeWorkspace?.frozen, hostKind, profile, sharedDevice],
  );

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  // Handle OIDC one-time handoff fragment (`#code=...`) if present, then scrub URL.
  useEffect(() => {
    const unsubscribe = authClient.onAuthChange((state) => {
      setSharedDevice(state.sharedDevice);
      setPrincipal(state.principal);
      if (state.principal === null) {
        activeWorkspaceIdRef.current = null;
        setActiveWorkspace(null);
        setActiveFile(null);
        resetGradeState();
      }
    });

    const hash = window.location.hash;
    if (hash.startsWith("#")) {
      const params = new URLSearchParams(hash.slice(1));
      const code = params.get("code");
      if (code !== null && code.length > 0) {
        window.history.replaceState(null, "", "/app");
        void authClient.exchangeOneTimeCode(code).catch(() => {
          setAuthError("Einmal-Anmeldecode ungültig oder abgelaufen.");
        });
        return unsubscribe;
      }
    }

    void authClient.fetchMe().catch(() => {
      // Offline / unauthenticated standalone mode remains usable.
    });
    return unsubscribe;
  }, [authClient, resetGradeState]);

  const apiFetch = useCallback(
    async (path: string, init: RequestInit = {}): Promise<Response> => {
      const headers = authClient.buildAuthHeaders({
        includeCsrf: init.method !== undefined && init.method !== "GET",
        extra: {
          Accept: "application/json",
          ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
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
      return;
    }
    const list = (await res.json()) as CourseSummary[];
    setCourses(list);
    setSelectedCourseId((prev) =>
      prev.length > 0 && list.some((c) => c.id === prev) ? prev : (list[0]?.id ?? ""),
    );
  }, [apiFetch]);

  useEffect(() => {
    if (principal === null) {
      setCourses([]);
      setAssignments([]);
      return;
    }
    void loadCourses().catch(() => {});
  }, [loadCourses, principal]);

  useEffect(() => {
    if (principal === null || selectedCourseId.length === 0) {
      setAssignments([]);
      return;
    }
    void apiFetch(
      `${OIDE_API_PREFIX}/courses/${encodeURIComponent(selectedCourseId)}/assignments`,
    )
      .then((res) => (res.ok ? (res.json() as Promise<AssignmentSummary[]>) : []))
      .then((list) => setAssignments(list))
      .catch(() => {});
  }, [apiFetch, principal, selectedCourseId]);

  const handleDevLogin = useCallback(
    async (role: SchoolRole) => {
      setAuthError(null);
      const res = await fetch(`${OIDE_API_PREFIX}/auth/dev-login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        credentials: "omit",
        body: JSON.stringify({
          username: role === "teacher" ? "demo-teacher" : "demo-student",
          displayName: role === "teacher" ? "Lehrkraft (Dev)" : "Schüler:in (Dev)",
          role,
          sharedDevice: devSharedDeviceChecked,
          mode: "bearer",
        }),
      });
      if (res.status === 404) {
        setAuthError("Dev-Login ist auf diesem Server deaktiviert.");
        return;
      }
      if (!res.ok) {
        setAuthError(`Dev-Login fehlgeschlagen (HTTP ${res.status})`);
        return;
      }
      const data = (await res.json()) as {
        accessToken: string;
        expiresAt: string;
      };
      authClient.setAccessToken(data.accessToken, data.expiresAt);
      await authClient.fetchMe();
    },
    [authClient, devSharedDeviceChecked],
  );

  const handleOpenAssignment = useCallback(
    async (assignment: AssignmentSummary) => {
      setSnapshotStatus(null);
      resetGradeState();
      try {
        await saveEngine.flushAll();
      } catch {
        // Best-effort flush before switching workspace.
      }
      const res = await apiFetch(
        `${OIDE_API_PREFIX}/assignments/${encodeURIComponent(assignment.id)}/open`,
        { method: "POST" },
      );
      if (!res.ok) {
        setConsoleOutput(`Aufgabe konnte nicht geöffnet werden (HTTP ${res.status}).`);
        return;
      }
      const ws = (await res.json()) as WorkspaceDetail;
      activeWorkspaceIdRef.current = ws.id;
      setActiveWorkspace(ws);
      setModuleKind(ws.moduleKind);
      setBeamerOptOut(ws.showcaseOptOut);
      setSaveState(ws.frozen ? "exam_frozen" : "saved");

      for (const f of ws.files) {
        saveEngine.registerFile({
          workspaceId: ws.id,
          fileId: f.id,
          content: f.content,
          version: f.version,
          priority: ws.frozen ? "exam_code" : "practice_code",
        });
      }

      const firstFile = ws.files[0] ?? null;
      setActiveFile(firstFile);
      setActiveFilePath(firstFile?.path ?? "Main.java");
      setSource(firstFile?.content ?? "");
      setConsoleOutput(`Aufgabe „${assignment.title}“ geladen (${ws.moduleKind}).`);
    },
    [apiFetch, resetGradeState, saveEngine],
  );

  const handleContentChange = useCallback(
    (nextValue: string) => {
      setSource(nextValue);
      const optOutDetected =
        moduleKind === "struktogramm"
          ? hasStruktogrammOptOut(nextValue)
          : moduleKind === "automata"
            ? hasAutomatonOptOut(nextValue)
            : moduleKind === "blocks"
              ? hasBlocksOptOut(nextValue)
              : moduleKind === "web"
                ? hasWebOptOut(nextValue)
                : moduleKind === "python"
                  ? hasPythonOptOut(nextValue)
                  : nextValue.split("\n")[0]?.trim() === BEAMER_OPT_OUT_MARKER;
      setBeamerOptOut(optOutDetected);

      if (activeWorkspace !== null && activeFile !== null) {
        setSaveState("saving");
        saveEngine.markDirty(activeWorkspace.id, activeFile.id, nextValue);
      }
    },
    [activeFile, activeWorkspace, moduleKind, saveEngine],
  );

  const handleToggleBeamerOptOut = useCallback(() => {
    const next = !beamerOptOut;
    const updated =
      moduleKind === "struktogramm"
        ? setStruktogrammOptOut(source, next)
        : moduleKind === "automata"
          ? setAutomatonOptOut(source, next)
          : moduleKind === "blocks"
            ? setBlocksOptOut(source, next)
            : moduleKind === "web"
              ? setWebOptOut(source, next)
              : moduleKind === "python"
                ? setPythonOptOut(source, next)
                : toggleBeamerOptOutComment(source, next);

    setBeamerOptOut(next);
    setSource(updated);

    if (activeWorkspace !== null && activeFile !== null) {
      setSaveState("saving");
      saveEngine.markDirty(activeWorkspace.id, activeFile.id, updated);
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
  }, [activeFile, activeWorkspace, apiFetch, beamerOptOut, moduleKind, saveEngine, source]);

  const handleCreateSnapshot = useCallback(async () => {
    if (activeWorkspace === null) {
      setSnapshotStatus("Bitte zuerst eine Aufgabe öffnen.");
      return;
    }
    await saveEngine.flushAll();
    const res = await apiFetch(
      `${OIDE_API_PREFIX}/workspaces/${encodeURIComponent(activeWorkspace.id)}/snapshots`,
      {
        method: "POST",
        body: JSON.stringify({
          message: "Manueller Snapshot",
          reason: "manual",
        }),
      },
    );
    if (!res.ok) {
      setSnapshotStatus(`Snapshot fehlgeschlagen (HTTP ${res.status})`);
      return;
    }
    const created = (await res.json()) as { oid: string };
    setSnapshotStatus(`Snapshot gespeichert (${created.oid.slice(0, 7)})`);
    setConsoleOutput(`Manueller Snapshot erstellt: ${created.oid}`);
  }, [activeWorkspace, apiFetch, saveEngine]);

  const handleRun = useCallback(() => {
    const lineCount = source.split("\n").length;
    setConsoleOutput(
      `[OK] ${activeFilePath} geprüft (${lineCount} Zeilen, Modul: ${moduleKind}).`,
    );
  }, [activeFilePath, moduleKind, source]);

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
    try {
      try {
        await saveEngine.flushAll();
      } catch {
        // Best-effort flush so server grading sees the latest saved edits.
      }
      if (gradeRequestSeqRef.current !== reqSeq || activeWorkspaceIdRef.current !== targetWsId) {
        return;
      }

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

      const outcome = parseGradeHttpResponse(res.status, payload, gradeReq.engine);
      setGradeOutcome(outcome);
      setConsoleOutput(`[Prüfung] ${outcome.statusBannerDe}`);
    } catch {
      if (gradeRequestSeqRef.current !== reqSeq || activeWorkspaceIdRef.current !== targetWsId) {
        return;
      }
      const outcome = parseGradeHttpResponse(0, null, gradeReq.engine);
      setGradeOutcome(outcome);
      setConsoleOutput(`[Prüfung] ${outcome.statusBannerDe}`);
    } finally {
      if (gradeRequestSeqRef.current === reqSeq) {
        gradeInFlightRef.current = false;
        setGradeBusy(false);
      }
    }
  }, [activeFilePath, activeWorkspace, apiFetch, moduleKind, principal, saveEngine]);

  const handleRaiseHand = useCallback(async () => {
    setHelpBusy(true);
    try {
      const trimmedNote = helpNote.trim().slice(0, 200);
      if (principal !== null && selectedCourseId.length > 0) {
        const res = await apiFetch(
          `${OIDE_API_PREFIX}/courses/${encodeURIComponent(selectedCourseId)}/help-requests`,
          {
            method: "POST",
            body: JSON.stringify({
              topicTag: helpTopic,
              ...(trimmedNote.length > 0 ? { note: trimmedNote } : {}),
              ...(activeWorkspace !== null &&
              activeWorkspace.courseId === selectedCourseId
                ? { workspaceId: activeWorkspace.id }
                : {}),
            }),
          },
        );
        if (!res.ok) {
          setHelpStatus(`Meldung fehlgeschlagen (HTTP ${res.status}).`);
          return;
        }
        setHelpRaised(true);
        setHelpStatus("Ruhig gemeldet — Lehrkraft sieht deine Anfrage.");
      } else {
        setHelpRaised(true);
        setHelpStatus("Hand lokal gehoben (Offline-/Vorschau-Modus).");
      }
    } catch {
      setHelpRaised(true);
      setHelpStatus("Hand lokal gehoben (Server nicht erreichbar).");
    } finally {
      setHelpBusy(false);
    }
  }, [activeWorkspace, apiFetch, helpNote, helpTopic, principal, selectedCourseId]);

  const handleLowerHand = useCallback(async () => {
    setHelpBusy(true);
    try {
      if (principal !== null && selectedCourseId.length > 0) {
        await apiFetch(
          `${OIDE_API_PREFIX}/courses/${encodeURIComponent(selectedCourseId)}/help-requests/mine`,
          { method: "DELETE" },
        ).catch(() => {});
      }
      setHelpRaised(false);
      setHelpNote("");
      setHelpStatus("Meldung zurückgezogen.");
    } finally {
      setHelpBusy(false);
    }
  }, [apiFetch, principal, selectedCourseId]);

  const handleSharedWipe = useCallback(() => {
    activeWorkspaceIdRef.current = null;
    resetGradeState();
    void authClient.logout();
    void nativeHost.wipeSharedDevice();
    setActiveWorkspace(null);
    setActiveFile(null);
    setModuleKind("java");
    setActiveFilePath("Main.java");
    setSource(DEFAULT_SOURCE);
    setSaveState("idle");
    setHelpRaised(false);
    setHelpPanelOpen(false);
    setHelpNote("");
    setHelpStatus(null);
    setGlossaryOpen(false);
    setPrimmPhase("predict");
    setPrimmPrediction("");
    setConsoleOutput("Gerätesitzung geleert (0 Bytes lokal gespeichert).");
  }, [authClient, nativeHost, resetGradeState]);

  const toolbarActions: readonly WorkbenchToolbarAction[] = useMemo(
    () => [
      {
        id: "run",
        labelDe: "▶ Start",
        variant: "primary",
        onClick: handleRun,
      },
      ...(canServerGrade
        ? [
            {
              id: "server-grade",
              labelDe: gradeBusy ? "⏳ Prüft…" : "✓ Prüfen",
              variant: "primary" as const,
              disabled: gradeBusy,
              onClick: () => void handleServerGrade(),
            },
          ]
        : []),
      {
        id: "beamer-opt-out",
        labelDe: beamerOptOut ? "🙈 Nicht zeigen" : "👁 Beamer erlaubt",
        pressed: beamerOptOut,
        onClick: handleToggleBeamerOptOut,
      },
      {
        id: "help-hand",
        labelDe: helpRaised ? "✋ Hand gehoben" : "✋ Hand heben",
        pressed: helpRaised,
        onClick: () => setHelpPanelOpen((prev) => !prev),
      },
      {
        id: "glossary",
        labelDe: "📖 Glossar (DaZ)",
        pressed: glossaryOpen,
        onClick: () => setGlossaryOpen((prev) => !prev),
      },
      {
        id: "snapshot",
        labelDe: "📌 Snapshot",
        disabled: activeWorkspace === null,
        onClick: () => void handleCreateSnapshot(),
      },
    ],
    [
      activeWorkspace,
      beamerOptOut,
      canServerGrade,
      glossaryOpen,
      gradeBusy,
      handleCreateSnapshot,
      handleRun,
      handleServerGrade,
      handleToggleBeamerOptOut,
      helpRaised,
    ],
  );

  const practiceInspectorTab: WorkbenchInspectorTab = useMemo(
    () => ({
      id: "practice",
      labelDe: "Üben (PRIMM & Parsons)",
      render: () => (
        <div
          style={{
            padding: "12px",
            display: "flex",
            flexDirection: "column",
            gap: "14px",
          }}
        >
          <section
            aria-label="PRIMM-Übung"
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "8px",
              padding: "12px",
              border: "1px solid var(--oide-border, #cbd5e1)",
              borderRadius: "8px",
            }}
          >
            <h3 style={{ margin: 0, fontSize: "1rem" }}>
              PRIMM-Ablauf · NRW-Queue zählen
            </h3>
            <PrimmPhaseStepper
              phase={primmPhase}
              predictBeforeRun={true}
              hasPrediction={primmPrediction.trim().length > 0}
              onPhaseChange={setPrimmPhase}
            />
            <label style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
              <span style={{ fontSize: "0.85rem", fontWeight: 600 }}>
                Vorhersage (Predict): Was passiert mit einer NRW-Queue, wenn du ihre Elemente nur mit{" "}
                <code>dequeue()</code> zählst?
              </span>
              <input
                type="text"
                placeholder="Kurze Prognose eingeben, um die nächsten Phasen freizuschalten…"
                value={primmPrediction}
                onInput={(e) => setPrimmPrediction(e.currentTarget.value)}
                style={{
                  minHeight: "38px",
                  padding: "0 10px",
                  borderRadius: "6px",
                  border: "1px solid var(--oide-border, #cbd5e1)",
                }}
              />
            </label>
          </section>

          <ParsonsWidget
            titleDe="2D-Parsons · Elemente einer NRW-Queue zerstörungsfrei zählen"
            blocks={QUEUE_PARSONS_BLOCKS}
            initialOrder={QUEUE_PARSONS_INITIAL_ORDER}
            maxIndent={3}
            onSolved={() => {
              setConsoleOutput(
                "[Parsons] Gelöst! Alle Zeilen der NRW-Queue-Methode sind korrekt geordnet.",
              );
            }}
            onOpenInEditor={(code) => {
              setModuleKind("java");
              setActiveFilePath("QueueZaehler.java");
              handleContentChange(
                `public class QueueZaehler {\n${code}\n}\n`,
              );
              setConsoleOutput(
                "[Parsons] Gelöste Methode in den Java-Editor übernommen.",
              );
            }}
          />

          <TieredHintsPanel
            headingDe="Gestufte Hilfen (NRW-Queue)"
            hints={QUEUE_TIERED_HINTS}
          />
        </div>
      ),
    }),
    [handleContentChange, primmPhase, primmPrediction],
  );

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

  const activeModule: WorkbenchModule = useMemo(() => {
    if (moduleKind === "struktogramm") {
      return createStruktogrammModule({
        value: source,
        theme,
        onChange: handleContentChange,
        readOnly: activeWorkspace?.frozen === true,
        toolbarActions,
        extraInspectorTabs: [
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
          practiceInspectorTab,
        ],
      });
    }

    if (moduleKind === "sql") {
      return {
        id: "workbench-sql",
        kind: "sql",
        title: activeWorkspace?.title ?? "SQL-Werkstatt (Instahub)",
        toolbarActions,
        PrimaryView: () => (
          <SqlWorkspaceView
            value={source}
            theme={theme}
            readOnly={activeWorkspace?.frozen === true}
            onChange={handleContentChange}
            onExecute={handleExecuteSql}
            onEditorReady={(api) => {
              editorApiRef.current = api;
            }}
          />
        ),
        InspectorTabs: [
          {
            id: "task",
            labelDe: "Aufgabe",
            render: () => (
              <div style={{ padding: "12px" }}>
                <SafeMarkdown markdown={DEFAULT_TASK_MARKDOWN} />
              </div>
            ),
          },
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
          practiceInspectorTab,
        ],
      };
    }

    if (moduleKind === "automata") {
      return {
        id: "workbench-automata",
        kind: "automata",
        title: activeWorkspace?.title ?? "Automaten & Reguläre Grammatiken (Q1/Q2)",
        toolbarActions,
        PrimaryView: () => (
          <AutomataWorkspaceView
            source={source}
            theme={theme}
            readOnly={activeWorkspace?.frozen === true}
            onChange={handleContentChange}
          />
        ),
        InspectorTabs: [
          {
            id: "task",
            labelDe: "Aufgabe",
            render: () => (
              <div style={{ padding: "12px" }}>
                <SafeMarkdown markdown={DEFAULT_TASK_MARKDOWN} />
              </div>
            ),
          },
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
        ],
      };
    }

    if (moduleKind === "blocks") {
      return {
        id: "workbench-blocks",
        kind: "blocks",
        title: activeWorkspace?.title ?? "Blöcke & Bühne (Kl. 6)",
        toolbarActions,
        PrimaryView: () => (
          <BlocksWorkspaceView
            source={source}
            theme={theme}
            readOnly={activeWorkspace?.frozen === true}
            onChange={handleContentChange}
          />
        ),
        InspectorTabs: [
          {
            id: "task",
            labelDe: "Aufgabe",
            render: () => (
              <div style={{ padding: "12px" }}>
                <SafeMarkdown markdown={DEFAULT_TASK_MARKDOWN} />
              </div>
            ),
          },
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
        ],
      };
    }

    if (moduleKind === "web") {
      return {
        id: "workbench-web",
        kind: "web",
        title: activeWorkspace?.title ?? "Web-Werkstatt (HTML/CSS/JS)",
        toolbarActions,
        PrimaryView: () => (
          <WebWorkspaceView
            source={source}
            theme={theme}
            readOnly={activeWorkspace?.frozen === true}
            onChange={handleContentChange}
          />
        ),
        InspectorTabs: [
          {
            id: "task",
            labelDe: "Aufgabe",
            render: () => (
              <div style={{ padding: "12px" }}>
                <SafeMarkdown markdown={DEFAULT_TASK_MARKDOWN} />
              </div>
            ),
          },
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
        ],
      };
    }

    if (moduleKind === "python") {
      return {
        id: "workbench-python",
        kind: "python",
        title: activeWorkspace?.title ?? "Python-Werkstatt (Diffkurs 9/10)",
        toolbarActions,
        PrimaryView: () => (
          <PythonWorkspaceView
            value={source}
            theme={theme}
            readOnly={activeWorkspace?.frozen === true}
            onChange={handleContentChange}
            onEditorReady={(api) => {
              editorApiRef.current = api;
            }}
          />
        ),
        InspectorTabs: [
          {
            id: "stage",
            labelDe: "Bühnen-Demos (A–D)",
            render: () => (
              <StageViewport
                onSelectSourceAnchor={(anchor) => {
                  setConsoleOutput(
                    `Bühnen-Element ausgewählt: ${anchor.file}, Zeile ${anchor.line}`,
                  );
                }}
              />
            ),
          },
          {
            id: "task",
            labelDe: "Aufgabe",
            render: () => (
              <div style={{ padding: "12px" }}>
                <SafeMarkdown markdown={DEFAULT_TASK_MARKDOWN} />
              </div>
            ),
          },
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
        ],
      };
    }

    if (moduleKind === "java") {
      return {
        id: "workbench-java",
        kind: "java",
        title: activeWorkspace?.title ?? "Java-21-Werkstatt (NRW-Abitur)",
        toolbarActions,
        PrimaryView: () => (
          <JavaWorkspaceView
            value={source}
            theme={theme}
            readOnly={activeWorkspace?.frozen === true}
            onChange={handleContentChange}
            onEditorReady={(api) => {
              editorApiRef.current = api;
            }}
          />
        ),
        InspectorTabs: [
          {
            id: "task",
            labelDe: "Aufgabe",
            render: () => (
              <div style={{ padding: "12px" }}>
                <SafeMarkdown markdown={DEFAULT_TASK_MARKDOWN} />
              </div>
            ),
          },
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
          practiceInspectorTab,
        ],
      };
    }

    const showStageTab =
      moduleKind === "python" || moduleKind === "blocks";

    return {
      id: `workbench-${moduleKind}`,
      kind: moduleKind,
      title: activeWorkspace?.title ?? "Informatik-Werkstatt",
      toolbarActions,
      PrimaryView: () => (
        <CodeEditorCm6
          value={source}
          theme={theme}
          readOnly={activeWorkspace?.frozen === true}
          onChange={handleContentChange}
          onEditorReady={(api) => {
            editorApiRef.current = api;
          }}
        />
      ),
      InspectorTabs: [
        ...(showStageTab
          ? [
              {
                id: "stage",
                labelDe: "Bühne (Turtle/GridWorld)",
                render: () => (
                  <StageViewport
                    onSelectSourceAnchor={(anchor) => {
                      setConsoleOutput(
                        `Bühnen-Element ausgewählt: ${anchor.file}, Zeile ${anchor.line}`,
                      );
                    }}
                  />
                ),
              },
            ]
          : []),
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
        {
          id: "task",
          labelDe: "Aufgabe",
          render: () => (
            <div style={{ padding: "12px" }}>
              <SafeMarkdown markdown={DEFAULT_TASK_MARKDOWN} />
            </div>
          ),
        },
      ],
    };
  }, [
    activeWorkspace?.frozen,
    activeWorkspace?.title,
    consoleOutput,
    handleContentChange,
    handleExecuteSql,
    moduleKind,
    practiceInspectorTab,
    source,
    theme,
    toolbarActions,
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
      appBuildSha: "dev",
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

  const drawerContent = (
    <div style={{ padding: "12px", display: "flex", flexDirection: "column", gap: "12px" }}>
      <section aria-label="Anmeldung">
        <h3 style={{ margin: "0 0 8px 0" }}>Konto</h3>
        {authError !== null ? (
          <p role="alert" style={{ color: "#b91c1c", margin: "0 0 8px 0", fontSize: "0.85rem" }}>
            {authError}
          </p>
        ) : null}

        {principal !== null ? (
          <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
            <div>
              <strong>{principal.displayName}</strong> ({principal.schoolRole})
              {sharedDevice ? " · Gemeinsames Gerät" : ""}
            </div>
            <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
              {principal.schoolRole !== "student" ? (
                <a href="/cockpit" class="oide-btn oide-btn--primary">
                  Lehrer-Cockpit
                </a>
              ) : null}
              <button
                type="button"
                class="oide-btn"
                onClick={() => {
                  activeWorkspaceIdRef.current = null;
                  resetGradeState();
                  setActiveWorkspace(null);
                  setActiveFile(null);
                  void authClient.logout();
                }}
              >
                Abmelden
              </button>
            </div>
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            <a
              href={`${OIDE_API_PREFIX}/auth/oidc/login?redirectTo=${encodeURIComponent("/app")}`}
              class="oide-btn oide-btn--primary"
            >
              Schul-Login (OIDC)
            </a>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "0.85rem" }}>
              <input
                type="checkbox"
                checked={devSharedDeviceChecked}
                onChange={(e) => setDevSharedDeviceChecked(e.currentTarget.checked)}
              />
              <span>Gemeinsames Gerät (0-Byte-Modus)</span>
            </label>
            <div style={{ display: "flex", gap: "6px" }}>
              <button
                type="button"
                class="oide-btn"
                onClick={() => void handleDevLogin("student")}
              >
                Dev: Schüler
              </button>
              <button
                type="button"
                class="oide-btn"
                onClick={() => void handleDevLogin("teacher")}
              >
                Dev: Lehrkraft
              </button>
            </div>
          </div>
        )}
      </section>

      {principal !== null ? (
        <section aria-label="Kurse und Aufgaben">
          <h3 style={{ margin: "0 0 8px 0" }}>Kurse &amp; Aufgaben</h3>
          {courses.length > 0 ? (
            <>
              <select
                aria-label="Kurs auswählen"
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
              <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "flex", flexDirection: "column", gap: "6px" }}>
                {assignments.map((a) => (
                  <li key={a.id}>
                    <button
                      type="button"
                      class={`oide-btn${activeWorkspace?.assignmentId === a.id ? " oide-btn--primary" : ""}`}
                      style={{ width: "100%", textAlign: "left" }}
                      onClick={() => void handleOpenAssignment(a)}
                    >
                      {a.title} ({a.moduleKind})
                    </button>
                  </li>
                ))}
                {assignments.length === 0 ? (
                  <li style={{ fontSize: "0.85rem", opacity: 0.75 }}>Keine Aufgaben im Kurs.</li>
                ) : null}
              </ul>
            </>
          ) : (
            <p style={{ fontSize: "0.85rem", margin: 0 }}>
              Noch in keinem Kurs eingeschrieben.
            </p>
          )}
        </section>
      ) : null}

      <section aria-label="Schnellstart-Module">
        <h3 style={{ margin: "0 0 8px 0" }}>Schnellstart</h3>
        <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
          <button
            type="button"
            class={`oide-btn oide-btn--compact${moduleKind === "java" && activeWorkspace === null ? " oide-btn--primary" : ""}`}
            onClick={() => {
              activeWorkspaceIdRef.current = null;
              resetGradeState();
              setActiveWorkspace(null);
              setActiveFile(null);
              setModuleKind("java");
              setActiveFilePath("Main.java");
              setSource(DEFAULT_SOURCE);
            }}
          >
            Java &amp; Bühne
          </button>
          <button
            type="button"
            class={`oide-btn oide-btn--compact${moduleKind === "sql" && activeWorkspace === null ? " oide-btn--primary" : ""}`}
            onClick={() => {
              activeWorkspaceIdRef.current = null;
              resetGradeState();
              setActiveWorkspace(null);
              setActiveFile(null);
              setModuleKind("sql");
              setActiveFilePath("query.sql");
              setSource(DEFAULT_SQL_SOURCE);
            }}
          >
            SQL (Instahub)
          </button>
          <button
            type="button"
            class={`oide-btn oide-btn--compact${moduleKind === "blocks" && activeWorkspace === null ? " oide-btn--primary" : ""}`}
            onClick={() => {
              activeWorkspaceIdRef.current = null;
              resetGradeState();
              setActiveWorkspace(null);
              setActiveFile(null);
              setProfile("explorer");
              setModuleKind("blocks");
              setActiveFilePath("program.blocks.json");
              setSource(DEFAULT_BLOCKS_SOURCE);
            }}
          >
            Blöcke (Kl. 6)
          </button>
          <button
            type="button"
            class={`oide-btn oide-btn--compact${moduleKind === "python" && activeWorkspace === null ? " oide-btn--primary" : ""}`}
            onClick={() => {
              activeWorkspaceIdRef.current = null;
              resetGradeState();
              setActiveWorkspace(null);
              setActiveFile(null);
              setProfile("workshop");
              setModuleKind("python");
              setActiveFilePath("main.py");
              setSource(DEFAULT_PYTHON_SOURCE);
            }}
          >
            Python (Diffkurs)
          </button>
          <button
            type="button"
            class={`oide-btn oide-btn--compact${moduleKind === "web" && activeWorkspace === null ? " oide-btn--primary" : ""}`}
            onClick={() => {
              activeWorkspaceIdRef.current = null;
              resetGradeState();
              setActiveWorkspace(null);
              setActiveFile(null);
              setProfile("workshop");
              setModuleKind("web");
              setActiveFilePath("project.web.json");
              setSource(DEFAULT_WEB_SOURCE);
            }}
          >
            Web (HTML/CSS/JS)
          </button>
          <button
            type="button"
            class={`oide-btn oide-btn--compact${moduleKind === "automata" && activeWorkspace === null ? " oide-btn--primary" : ""}`}
            onClick={() => {
              activeWorkspaceIdRef.current = null;
              resetGradeState();
              setActiveWorkspace(null);
              setActiveFile(null);
              setModuleKind("automata");
              setActiveFilePath("automaton.json");
              setSource(DEFAULT_AUTOMATA_SOURCE);
            }}
          >
            Automaten (Q1/Q2)
          </button>
        </div>
      </section>

      <SafeMarkdown markdown={DEFAULT_TASK_MARKDOWN} />
    </div>
  );

  return (
    <>
      <WorkbenchShell
        config={config}
        theme={theme}
        module={activeModule}
        activeFilePath={activeFilePath}
        drawerContent={drawerContent}
        topBanner={
          <>
            <IceBanner
              fingerprint={iceFingerprint}
              reproService={reproService}
              onReportClick={() => setBugModalOpen(true)}
              onDismiss={() => setIceFingerprint(null)}
            />
            {helpPanelOpen ? (
              <div
                role="region"
                aria-label="Ruhig Hand heben"
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  gap: "8px",
                  padding: "8px 12px",
                  borderBottom: "1px solid var(--oide-border)",
                  background: helpRaised ? "#FFF4E5" : "var(--oide-surface, #f8fafc)",
                }}
              >
                <strong style={{ fontSize: "0.9rem" }}>✋ Ruhige Live-Hilfe:</strong>
                <label style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                  <span class="oide-sr-only">Thema der Frage</span>
                  <select
                    aria-label="Thema der Frage"
                    value={helpTopic}
                    onChange={(e) => setHelpTopic(e.currentTarget.value as HelpTopicTag)}
                    style={{ minHeight: "36px", padding: "0 8px" }}
                  >
                    {HELP_TOPICS.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                </label>
                <input
                  type="text"
                  maxLength={200}
                  aria-label="Kurze Notiz (optional)"
                  placeholder="Optional: kurze Stichworte (max. 200 Zeichen)"
                  value={helpNote}
                  onInput={(e) => setHelpNote(e.currentTarget.value)}
                  style={{ flex: "1 1 200px", minHeight: "36px", padding: "0 8px" }}
                />
                <button
                  type="button"
                  class="oide-btn oide-btn--primary"
                  disabled={helpBusy}
                  onClick={() => void handleRaiseHand()}
                >
                  {helpRaised ? "Anfrage aktualisieren" : "Hand heben"}
                </button>
                {helpRaised ? (
                  <button
                    type="button"
                    class="oide-btn"
                    disabled={helpBusy}
                    onClick={() => void handleLowerHand()}
                  >
                    Hat sich erledigt
                  </button>
                ) : null}
                <button
                  type="button"
                  class="oide-btn"
                  onClick={() => setHelpPanelOpen(false)}
                >
                  Schließen
                </button>
                {helpStatus !== null ? (
                  <span role="status" style={{ fontSize: "0.85rem", fontWeight: 600 }}>
                    {helpStatus}
                  </span>
                ) : null}
              </div>
            ) : null}
            {gradePanelOpen && (gradeBusy || gradeOutcome !== null) ? (
              <section
                role="region"
                aria-label="Prüfergebnis"
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "8px",
                  padding: "10px 12px",
                  borderBottom: "1px solid var(--oide-border)",
                  borderLeft: `4px solid ${
                    gradeBusy
                      ? "var(--oide-border)"
                      : gradeOutcome !== null && gradeOutcome.ok && gradeOutcome.passed
                        ? "#15803d"
                        : "#b91c1c"
                  }`,
                  background: "var(--oide-surface, #f8fafc)",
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
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "0.8rem",
                        fontWeight: 700,
                        background: gradeBusy
                          ? "var(--oide-surface-raised, #e2e8f0)"
                          : gradeOutcome !== null && gradeOutcome.ok && gradeOutcome.passed
                            ? "#15803d"
                            : "#b91c1c",
                        color: gradeBusy ? "var(--oide-fg)" : "#ffffff",
                      }}
                    >
                      {gradeBusy
                        ? "Prüfung läuft…"
                        : gradeOutcome !== null && gradeOutcome.ok && gradeOutcome.passed
                          ? "✓ Bestanden"
                          : gradeOutcome !== null && gradeOutcome.ok
                            ? "✗ Nicht bestanden"
                            : "Hinweis"}
                    </span>
                    <strong
                      role={gradeOutcome !== null && !gradeOutcome.ok ? "alert" : "status"}
                      style={{ fontSize: "0.9rem" }}
                    >
                      {gradeBusy
                        ? "Lösung wird auf dem Server geprüft…"
                        : gradeOutcome?.statusBannerDe}
                    </strong>
                    {gradeOutcome !== null && gradeOutcome.ok ? (
                      <span style={{ fontSize: "0.8rem", opacity: 0.75 }}>
                        ({gradeOutcome.durationMs} ms)
                      </span>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    class="oide-btn oide-btn--compact"
                    onClick={() => setGradePanelOpen(false)}
                  >
                    Schließen
                  </button>
                </div>

                {gradeOutcome !== null &&
                !gradeOutcome.ok &&
                gradeOutcome.detail !== undefined ? (
                  <div class="oide-code" style={{ fontSize: "0.82rem", opacity: 0.9 }}>
                    {gradeOutcome.detail}
                  </div>
                ) : null}

                {gradeOutcome !== null && gradeOutcome.ok && gradeOutcome.tests.length > 0 ? (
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
                              fontSize: "0.85rem",
                            }}
                          >
                            <span
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                padding: "1px 7px",
                                borderRadius: "999px",
                                fontSize: "0.75rem",
                                fontWeight: 700,
                                background: test.passed ? "#dcfce7" : "#fee2e2",
                                color: test.passed ? "#166534" : "#991b1b",
                              }}
                            >
                              {test.passed ? "✓ OK" : "✗ Fehler"}
                            </span>
                            <span>{label}</span>
                            {!test.hidden && test.durationMs !== undefined ? (
                              <span style={{ fontSize: "0.75rem", opacity: 0.7 }}>
                                ({Math.round(test.durationMs)} ms)
                              </span>
                            ) : null}
                            {!test.hidden && test.message !== undefined ? (
                              <span class="oide-code" style={{ fontSize: "0.8rem", opacity: 0.9 }}>
                                — {test.message}
                              </span>
                            ) : null}
                          </li>
                        );
                      });
                    })()}
                  </ul>
                ) : null}

                {gradeOutcome !== null &&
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
                      gap: "2px",
                      fontSize: "0.82rem",
                    }}
                  >
                    {gradeOutcome.diagnostics.map((diag, idx) => (
                      <li key={idx} class="oide-code">
                        [{diag.severity}]
                        {diag.file !== undefined ? ` ${diag.file}` : ""}
                        {diag.line !== undefined ? `:${diag.line}` : ""}: {diag.message}
                      </li>
                    ))}
                  </ul>
                ) : null}

                {gradeOutcome !== null &&
                gradeOutcome.ok &&
                gradeOutcome.counterexample !== undefined ? (
                  <div class="oide-code" style={{ fontSize: "0.82rem" }}>
                    Gegenbeispiel: {gradeOutcome.counterexample}
                  </div>
                ) : null}
              </section>
            ) : null}
          </>
        }
        bottomLeft={
          <>
            <span>
              {principal !== null
                ? `${principal.displayName} (${principal.schoolRole})`
                : "Gastmodus"}
            </span>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
              <span class="oide-sr-only">Altersprofil</span>
              <select
                aria-label="Altersprofil"
                value={profile}
                onChange={(event) =>
                  setProfile(event.currentTarget.value as UiProfileId)
                }
              >
                {PROFILES.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </select>
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
              <span class="oide-sr-only">Farbschema</span>
              <select
                aria-label="Farbschema"
                value={theme}
                onChange={(event) => setTheme(event.currentTarget.value as ThemeId)}
              >
                {THEMES.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </select>
            </label>
          </>
        }
        bottomRight={
          <>
            <span>{saveIndicatorLabel(saveState)}</span>
            {snapshotStatus !== null ? <span> · {snapshotStatus}</span> : null}
            {beamerOptOut ? <span> · Beamer-Opt-Out aktiv</span> : null}
          </>
        }
        onBugReportClick={() => setBugModalOpen(true)}
        onSharedWipeClick={handleSharedWipe}
      />

      <CodeSymbolBar
        keyboardInsetPx={viewport.keyboardInsetPx}
        hasNativeAccessoryBar={nativeHost.isAvailable()}
        enabled={
          config.showCodeSymbolBar &&
          moduleKind !== "struktogramm" &&
          moduleKind !== "automata" &&
          moduleKind !== "blocks"
        }
        onInsertSymbol={(text) => editorApiRef.current?.insertText(text)}
      />

      <GlossaryDrawer
        open={glossaryOpen}
        onClose={() => setGlossaryOpen(false)}
      />

      <BugReportModal
        open={bugModalOpen}
        onClose={() => setBugModalOpen(false)}
        reproService={reproService}
        env={envSummary}
        moduleKind={activeModule.kind}
        files={[{ path: activeFilePath, content: source, isActive: true }]}
        diagnostics={[]}
        examMode={config.examMode}
        {...(knownIdentifiers !== undefined ? { knownIdentifiers } : {})}
      />
    </>
  );
}

const root = document.getElementById("app");
if (root !== null) {
  render(<IdeApp />, root);
}
