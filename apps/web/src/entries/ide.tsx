import { render } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  OIDE_API_PREFIX,
  type EnvSummary,
  type Principal,
  type ThemeId,
  type UiProfileId,
} from "@oide/contracts";
import {
  AuthClient,
  NativeHostAdapter,
  ReproCaptureService,
  type KnownPiiIdentifiers,
} from "@oide/client-core";
import {
  BugReportModal,
  CodeEditorCm6,
  CodeSymbolBar,
  IceBanner,
  SafeMarkdown,
  WorkbenchShell,
  resolveEffectiveUiConfig,
  useVisualViewport,
  type CodeEditorApi,
  type WorkbenchModule,
} from "@oide/ui";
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

const TASK_MARKDOWN = `# Aufgabe: Hallo Werkstatt

Bearbeite den freien Bereich zwischen den gesperrten Zeilen:

- Gib eine eigene Begrüßung aus.
- Nutze den **Beamer-Schutz**, wenn dein Code nicht an der Tafel erscheinen soll.
- Dokumentationslink: [Informatik-Werkstatt](https://online-ide.luisen-gym.de)
`;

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
  const [source, setSource] = useState<string>(DEFAULT_SOURCE);
  const [consoleOutput, setConsoleOutput] = useState<string>(
    "Bereit. Klicke auf ▶ Start, um das Programm zu testen.",
  );
  const [beamerOptOut, setBeamerOptOut] = useState<boolean>(false);
  const [bugModalOpen, setBugModalOpen] = useState<boolean>(false);
  const [iceFingerprint, setIceFingerprint] = useState<string | null>(null);
  const [sharedDevice, setSharedDevice] = useState<boolean>(false);
  const [principal, setPrincipal] = useState<Principal | null>(null);
  const [authStatus, setAuthStatus] = useState<string>("Gastmodus");

  const editorApiRef = useRef<CodeEditorApi | null>(null);
  const authClient = useMemo(() => new AuthClient(), []);
  const reproService = useMemo(
    () => new ReproCaptureService({ authClient }),
    [authClient],
  );
  const nativeHost = useMemo(() => new NativeHostAdapter(), []);
  const viewport = useVisualViewport();

  const hostKind = nativeHost.isAvailable()
    ? "ipad-app"
    : window.parent !== window
      ? "lti-iframe"
      : "standalone";

  const config = useMemo(
    () =>
      resolveEffectiveUiConfig({
        profile,
        preset: "practice",
        sharedDevice,
        hostKind,
      }),
    [hostKind, profile, sharedDevice],
  );

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  useEffect(() => {
    const unsubscribe = authClient.onAuthChange((state) => {
      setSharedDevice(state.sharedDevice);
      setPrincipal(state.principal);
      setAuthStatus(
        state.principal !== null
          ? `${state.principal.displayName} (${state.principal.schoolRole})`
          : "Gastmodus",
      );
    });
    void authClient.fetchMe().catch(() => {
      // Offline / unauthenticated standalone mode remains usable.
    });
    return unsubscribe;
  }, [authClient]);

  const handleToggleBeamerOptOut = useCallback(() => {
    setBeamerOptOut((prev) => {
      const next = !prev;
      setSource((current) => toggleBeamerOptOutComment(current, next));
      void fetch(`${OIDE_API_PREFIX}/workspaces/active/showcase-opt-out`, {
        method: "PUT",
        headers: authClient.buildAuthHeaders({
          includeCsrf: true,
          extra: { "Content-Type": "application/json" },
        }),
        credentials: authClient.getCredentialsMode(),
        body: JSON.stringify({ optOut: next }),
      }).catch(() => {
        // Best-effort express sync; local marker stays authoritative.
      });
      return next;
    });
  }, [authClient]);

  const handleRun = useCallback(() => {
    const lineCount = source.split("\n").length;
    setConsoleOutput(
      `[OK] Quellcode geprüft (${lineCount} Zeilen). Laufzeit-Worker werden ab PR #7 eingebunden.`,
    );
  }, [source]);

  const handleSharedWipe = useCallback(() => {
    void authClient.logout();
    void nativeHost.wipeSharedDevice();
    setSource(DEFAULT_SOURCE);
    setConsoleOutput("Gerätesitzung geleert.");
  }, [authClient, nativeHost]);

  const activeModule: WorkbenchModule = useMemo(
    () => ({
      id: "workbench-base",
      kind: "java",
      title: "Informatik-Werkstatt",
      toolbarActions: [
        {
          id: "run",
          labelDe: "▶ Start",
          variant: "primary",
          onClick: handleRun,
        },
        {
          id: "beamer-opt-out",
          labelDe: beamerOptOut ? "🙈 Nicht zeigen" : "👁 Beamer erlaubt",
          pressed: beamerOptOut,
          onClick: handleToggleBeamerOptOut,
        },
      ],
      PrimaryView: () => (
        <CodeEditorCm6
          value={source}
          theme={theme}
          onChange={(nextValue) => {
            setSource(nextValue);
            setBeamerOptOut(nextValue.split("\n")[0]?.trim() === BEAMER_OPT_OUT_MARKER);
          }}
          onEditorReady={(api) => {
            editorApiRef.current = api;
          }}
        />
      ),
      InspectorTabs: [
        {
          id: "console",
          labelDe: "Konsole",
          render: () => (
            <pre class="oide-code" style={{ margin: 0, padding: "12px", whiteSpace: "pre-wrap" }}>
              {consoleOutput}
            </pre>
          ),
        },
        {
          id: "task",
          labelDe: "Aufgabe",
          render: () => (
            <div style={{ padding: "12px" }}>
              <SafeMarkdown markdown={TASK_MARKDOWN} />
            </div>
          ),
        },
      ],
    }),
    [beamerOptOut, consoleOutput, handleRun, handleToggleBeamerOptOut, source, theme],
  );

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
    [activeModule.kind, config.id, sharedDevice, viewport.viewportHeight],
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

  return (
    <>
      <WorkbenchShell
        config={config}
        theme={theme}
        module={activeModule}
        activeFilePath="Main.java"
        drawerContent={
          <div style={{ padding: "12px" }}>
            <SafeMarkdown markdown={TASK_MARKDOWN} />
          </div>
        }
        topBanner={
          <IceBanner
            fingerprint={iceFingerprint}
            reproService={reproService}
            onReportClick={() => setBugModalOpen(true)}
            onDismiss={() => setIceFingerprint(null)}
          />
        }
        bottomLeft={
          <>
            <span>{authStatus}</span>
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
          <span>{beamerOptOut ? "Beamer-Opt-Out aktiv" : "Bereit"}</span>
        }
        onBugReportClick={() => setBugModalOpen(true)}
        onSharedWipeClick={handleSharedWipe}
      />

      <CodeSymbolBar
        keyboardInsetPx={viewport.keyboardInsetPx}
        hasNativeAccessoryBar={nativeHost.isAvailable()}
        enabled={config.showCodeSymbolBar}
        onInsertSymbol={(text) => editorApiRef.current?.insertText(text)}
      />

      <BugReportModal
        open={bugModalOpen}
        onClose={() => setBugModalOpen(false)}
        reproService={reproService}
        env={envSummary}
        moduleKind={activeModule.kind}
        files={[{ path: "Main.java", content: source, isActive: true }]}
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
