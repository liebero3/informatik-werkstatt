import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { DiagnosticItem, ThemeId } from "@oide/contracts";
import { checkSqlProfile, type SqlProfile } from "@oide/sql-engine/profile";
import type { ErSchemaModel, SqlRow } from "@oide/sql-engine/schema";
import type { QueryStepSnapshot } from "@oide/sql-engine/stepper";
import {
  AdaptiveTabBar,
  CodeEditorCm6,
  formatRunTooltipDe,
  isRunShortcutEvent,
  PlayIcon,
  RUN_SHORTCUT_ARIA,
  type AdaptiveTabItem,
  type CodeEditorApi,
  type EditorCollabConfig,
  type WorkbenchInspectorTab,
  type WorkbenchSecondarySlotPayload,
  type WorkbenchSecondaryTabFocusRequest,
} from "@oide/ui";
import { ErDiagram } from "./ErDiagram.js";
import { QueryStepperPanel } from "./QueryStepperPanel.js";

export interface SqlExecuteResponse {
  readonly ok: boolean;
  readonly errorCode?: string;
  readonly durationMs?: number;
  readonly profileDiagnostics: readonly DiagnosticItem[];
  readonly schema: ErSchemaModel;
  readonly steps: readonly QueryStepSnapshot[];
  readonly result: {
    readonly columns: readonly string[];
    readonly rows: readonly SqlRow[];
    readonly rowCount: number;
    readonly truncated: boolean;
    readonly changes?: number;
    readonly error?: string;
  };
}

export interface SqlWorkspaceViewProps {
  readonly value: string;
  readonly theme: ThemeId;
  readonly readOnly?: boolean;
  readonly showVmMetrics?: boolean;
  readonly examMode?: boolean;
  readonly fontSizePx?: number;
  readonly wordWrap?: boolean;
  readonly tabSize?: number;
  /** Optional realtime pair-programming collaboration config forwarded to CodeEditorCm6. */
  readonly collab?: EditorCollabConfig;
  readonly initialProfile?: SqlProfile;
  readonly defaultTab?: "result" | "er" | "stepper";
  readonly autoLoadSchema?: boolean;
  readonly onChange?: (nextSql: string) => void;
  readonly onExecute: (req: {
    readonly sql: string;
    readonly profile: SqlProfile;
  }) => Promise<SqlExecuteResponse>;
  readonly onEditorReady?: (api: CodeEditorApi) => void;
  /** Optional WorkbenchShell split-slot callback to project Result/Schema/Stepper into Zone D. */
  readonly onSecondarySlotChange?: (payload: WorkbenchSecondarySlotPayload | null) => void;
}

export interface SqlResultNotice {
  readonly kind: "empty_rows" | "no_statement" | "dml_ok";
  readonly message: string;
  readonly hint?: string;
}

export function resolveSqlResultNotice(input: {
  readonly columnsCount: number;
  readonly rowsCount: number;
  readonly changes: number | undefined;
  readonly hasError: boolean;
  readonly examMode: boolean;
}): SqlResultNotice | null {
  if (input.hasError) {
    return null;
  }
  if (input.columnsCount > 0 && input.rowsCount === 0) {
    const hint = input.examMode
      ? undefined
      : "Tipp: Prüfe die WHERE-Bedingung oder die Tabellen im Tab „ER-Diagramm“.";
    return {
      kind: "empty_rows",
      message: "Abfrage erfolgreich, aber es wurden keine passenden Zeilen gefunden (leere Ergebnismenge).",
      ...(hint !== undefined ? { hint } : {}),
    };
  }
  if (input.columnsCount === 0 && input.changes === undefined) {
    return {
      kind: "no_statement",
      message: "Keine SQL-Anweisung zum Ausführen gefunden.",
    };
  }
  if (input.columnsCount === 0 && input.changes !== undefined) {
    return {
      kind: "dml_ok",
      message: `Anweisung erfolgreich ausgeführt (${input.changes} ${input.changes === 1 ? "Zeile" : "Zeilen"} geändert).`,
    };
  }
  return null;
}

const EMPTY_SCHEMA: ErSchemaModel = { tables: [] };
const EMPTY_STEPS: readonly QueryStepSnapshot[] = [];

function formatSqlCell(value: unknown): string {
  if (value === null || value === undefined) {
    return "NULL";
  }
  if (typeof value === "object") {
    return JSON.stringify(value);
  }
  return String(value);
}

/**
 * Interactive SQL workspace combining CodeMirror 6 (`<CodeEditorCm6>`), NRW-Abitur /
 * SQLite-Standard profile selector, live didactic German diagnostics (`S001`–`S015`),
 * result table, `<ErDiagram>`, and `<QueryStepperPanel>`.
 */
export function SqlWorkspaceView({
  value,
  theme,
  readOnly = false,
  examMode = false,
  fontSizePx,
  wordWrap,
  tabSize,
  collab,
  initialProfile = "abitur-nrw",
  defaultTab = "result",
  autoLoadSchema = false,
  onChange,
  onExecute,
  onEditorReady,
  onSecondarySlotChange,
}: SqlWorkspaceViewProps) {
  const [profile, setProfile] = useState<SqlProfile>(initialProfile);
  const [activeTab, setActiveTab] = useState<"result" | "er" | "stepper">(defaultTab);
  const focusSeqRef = useRef<number>(0);
  const [focusTabRequest, setFocusTabRequest] =
    useState<WorkbenchSecondaryTabFocusRequest | null>(null);
  const requestPanelTab = useCallback(
    (tab: "result" | "er" | "stepper", revealOnCompact = true) => {
      setActiveTab(tab);
      focusSeqRef.current += 1;
      setFocusTabRequest({ tabId: tab, seq: focusSeqRef.current, revealOnCompact });
    },
    [],
  );
  const [running, setRunning] = useState<boolean>(false);
  const [networkError, setNetworkError] = useState<string | null>(null);
  const [response, setResponse] = useState<SqlExecuteResponse | null>(null);

  const requestSeqRef = useRef<number>(0);
  const mountedRef = useRef<boolean>(true);
  const editorApiRef = useRef<CodeEditorApi | null>(null);
  const handleEditorReady = useCallback(
    (api: CodeEditorApi) => {
      editorApiRef.current = api;
      onEditorReady?.(api);
    },
    [onEditorReady],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const liveDiagnostics = useMemo(() => checkSqlProfile(value, profile), [value, profile]);

  const runQuery = useCallback(
    async (sqlToRun: string) => {
      const reqId = ++requestSeqRef.current;
      setRunning(true);
      setNetworkError(null);
      try {
        const res = await onExecute({ sql: sqlToRun, profile });
        if (!mountedRef.current || reqId !== requestSeqRef.current) {
          return;
        }
        setResponse(res);
      } catch (err: unknown) {
        if (!mountedRef.current || reqId !== requestSeqRef.current) {
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        setNetworkError(`Ausführung fehlgeschlagen: ${msg}`);
      } finally {
        if (mountedRef.current && reqId === requestSeqRef.current) {
          setRunning(false);
        }
      }
    },
    [onExecute, profile],
  );

  useEffect(() => {
    if (!autoLoadSchema || response !== null) {
      return;
    }
    void runQuery(value);
  }, [autoLoadSchema]);

  const schema: ErSchemaModel = response?.schema ?? EMPTY_SCHEMA;
  const steps: readonly QueryStepSnapshot[] = response?.steps ?? EMPTY_STEPS;
  const runTooltip = useMemo(() => formatRunTooltipDe("Ausführen"), []);
  const handleRunQuery = useCallback(() => {
    if (!running) {
      requestPanelTab("result");
      void runQuery(value);
    }
  }, [requestPanelTab, runQuery, running, value]);

  const sqlNotice = useMemo(
    () =>
      response !== null
        ? resolveSqlResultNotice({
            columnsCount: response.result.columns.length,
            rowsCount: response.result.rows.length,
            changes: response.result.changes,
            hasError: response.result.error !== undefined,
            examMode,
          })
        : null,
    [examMode, response],
  );

  const renderResultTab = useCallback(
    () => (
      <div class="oide-stack">
        {networkError !== null ? (
          <div role="alert" class="oide-card oide-card--error">
            {networkError}
          </div>
        ) : null}

        {response?.result.error !== undefined ? (
          <div role="alert" class="oide-card oide-card--error oide-code">
            {response.result.error}
          </div>
        ) : null}

        {response === null ? (
          <p class="oide-empty-state" style={{ margin: 0, padding: 0 }}>
            Klicke auf „Ausführen“, um deine SQL-Abfrage isoliert gegen die Schuldatenbank (Instahub) auszuführen.
          </p>
        ) : response.result.columns.length > 0 ? (
          <>
            <div style={{ fontSize: "12px", color: "var(--oide-fg-muted)" }}>
              {response.result.rowCount} {response.result.rowCount === 1 ? "Zeile" : "Zeilen"}
              {response.result.truncated ? " (Ausgabe gekürzt)" : ""}
            </div>
            <div class="oide-table-wrap">
              <table aria-label="SQL-Ergebnistabelle" class="oide-table oide-code">
                <thead>
                  <tr>
                    {response.result.columns.map((col) => (
                      <th key={col} scope="col">
                        {col}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {response.result.rows.length === 0 && sqlNotice?.kind === "empty_rows" ? (
                    <tr>
                      <td
                        colSpan={response.result.columns.length}
                        style={{
                          padding: "12px 10px",
                          fontFamily: "var(--oide-font-sans)",
                          fontSize: "13px",
                          color: "var(--oide-fg)",
                          background: "var(--oide-success-soft)",
                        }}
                      >
                        <div style={{ fontWeight: 500 }}>{sqlNotice.message}</div>
                        {sqlNotice.hint !== undefined ? (
                          <div style={{ fontSize: "12px", color: "var(--oide-fg-muted)", marginTop: "4px" }}>
                            {sqlNotice.hint}
                          </div>
                        ) : null}
                      </td>
                    </tr>
                  ) : (
                    response.result.rows.map((row, idx) => (
                      <tr key={idx}>
                        {response.result.columns.map((col) => {
                          const val = row[col];
                          const isNull = val === null || val === undefined;
                          return (
                            <td
                              key={col}
                              style={{
                                color: isNull ? "var(--oide-fg-muted)" : "var(--oide-fg)",
                                fontStyle: isNull ? "italic" : "normal",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {formatSqlCell(val)}
                            </td>
                          );
                        })}
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </>
        ) : sqlNotice !== null ? (
          <div
            role="status"
            class={`oide-card${sqlNotice.kind === "dml_ok" ? " oide-card--ok" : ""}`}
          >
            {sqlNotice.message}
          </div>
        ) : null}
      </div>
    ),
    [networkError, response, sqlNotice],
  );

  const renderErTab = useCallback(() => <ErDiagram schema={schema} />, [schema]);
  const renderStepperTab = useCallback(() => <QueryStepperPanel steps={steps} />, [steps]);

  const secondaryTabs: readonly WorkbenchInspectorTab[] = useMemo(
    () => [
      {
        id: "result",
        labelDe: "Ergebnis",
        render: renderResultTab,
      },
      {
        id: "er",
        labelDe: "Schema (ER)",
        shortLabelDe: "Schema",
        ...(schema.tables.length > 0 ? { badgeCount: schema.tables.length } : {}),
        render: renderErTab,
      },
      {
        id: "stepper",
        labelDe: "Query-Stepper",
        shortLabelDe: "Stepper",
        ...(steps.length > 0 ? { badgeCount: steps.length } : {}),
        render: renderStepperTab,
      },
    ],
    [renderErTab, renderResultTab, renderStepperTab, schema.tables.length, steps.length],
  );

  const standaloneTabItems: readonly AdaptiveTabItem[] = useMemo(
    () =>
      secondaryTabs.map((t) => ({
        id: t.id,
        label: t.labelDe,
        ...(t.shortLabelDe !== undefined ? { shortLabel: t.shortLabelDe } : {}),
        ...(t.badgeCount !== undefined ? { badgeCount: t.badgeCount } : {}),
      })),
    [secondaryTabs],
  );

  useEffect(() => {
    if (onSecondarySlotChange === undefined) {
      return;
    }
    onSecondarySlotChange({
      tabs: secondaryTabs,
      defaultTabId: defaultTab,
      ...(focusTabRequest !== null ? { focusTab: focusTabRequest } : {}),
    });
  }, [defaultTab, focusTabRequest, onSecondarySlotChange, secondaryTabs]);

  useEffect(() => {
    if (onSecondarySlotChange === undefined) {
      return;
    }
    return () => {
      onSecondarySlotChange(null);
    };
  }, [onSecondarySlotChange]);

  const isSplitSlot = onSecondarySlotChange !== undefined;

  return (
    <div
      class="oide-workspace-pane"
      onKeyDown={(e) => {
        if (isRunShortcutEvent(e)) {
          e.preventDefault();
          handleRunQuery();
        }
      }}
    >
      {/* SQL Control Bar — Responsive Wrap on Narrow Viewports */}
      <div
        role="toolbar"
        aria-label="SQL-Steuerung"
        class="oide-toolbar oide-toolbar--bar"
      >
        <button
          type="button"
          class="oide-btn oide-btn--primary oide-btn--compact"
          disabled={running}
          title={runTooltip}
          aria-keyshortcuts={RUN_SHORTCUT_ARIA}
          onClick={handleRunQuery}
        >
          <PlayIcon size={13} />
          <span>{running ? "Läuft…" : "Ausführen"}</span>
        </button>

        <select
          aria-label="SQL-Profil"
          class="oide-select oide-toolbar-select"
          value={profile}
          onChange={(e) => setProfile(e.currentTarget.value as SqlProfile)}
        >
          <option value="abitur-nrw">NRW-Abitur SQL</option>
          <option value="sqlite-standard">SQLite Standard</option>
        </select>

        {response?.durationMs !== undefined ? (
          <span class="oide-toolbar-meta">
            {response.durationMs} ms · {schema.tables.length} Tabellen
          </span>
        ) : null}
      </div>

      {/* Editor area — full height in split-slot mode, 42% in standalone embed mode */}
      <div
        class="oide-workspace-editor-slot"
        style={
          isSplitSlot
            ? undefined
            : {
                flex: "0 0 42%",
                minHeight: "140px",
                borderBottom: "1px solid var(--oide-border)",
              }
        }
      >
        <CodeEditorCm6
          value={value}
          theme={theme}
          language="sql"
          readOnly={readOnly}
          diagnostics={liveDiagnostics}
          ariaLabel="SQL-Editor"
          {...(collab !== undefined ? { collab } : {})}
          {...(fontSizePx !== undefined ? { fontSizePx } : {})}
          {...(wordWrap !== undefined ? { wordWrap } : {})}
          {...(tabSize !== undefined ? { tabSize } : {})}
          onRunShortcut={handleRunQuery}
          {...(onChange !== undefined ? { onChange } : {})}
          onEditorReady={handleEditorReady}
        />
      </div>

      {/* Live didactic diagnostics */}
      {liveDiagnostics.length > 0 ? (
        <div
          role="region"
          aria-label="SQL-Hinweise und Diagnosen"
          class="oide-card--warning"
          style={{
            padding: "6px 10px",
            borderTop: "1px solid var(--oide-border)",
            borderBottom: isSplitSlot ? "none" : "1px solid var(--oide-border)",
            maxHeight: "110px",
            overflow: "auto",
            display: "flex",
            flexDirection: "column",
            gap: "4px",
            fontSize: "0.82rem",
          }}
        >
          {liveDiagnostics.map((diag) => {
            const textRange = diag.targetRef.kind === "text_range" ? diag.targetRef : null;
            if (textRange !== null) {
              return (
                <button
                  key={diag.id}
                  type="button"
                  class="oide-diag-btn"
                  onClick={() =>
                    editorApiRef.current?.jumpToPosition(
                      textRange.startLine,
                      textRange.startCol,
                      {
                        endLine: textRange.endLine,
                        endColumn: textRange.endCol,
                      },
                    )
                  }
                >
                  <strong>
                    [{diag.code}] {diag.severity === "error" ? "Fehler" : "Hinweis"} (Zeile{" "}
                    {textRange.startLine}):
                  </strong>{" "}
                  {diag.messageDe}
                  {diag.hintDe !== undefined ? (
                    <span style={{ color: "var(--oide-fg-muted)" }}> — {diag.hintDe}</span>
                  ) : null}
                </button>
              );
            }
            return (
              <div key={diag.id}>
                <strong>
                  [{diag.code}] {diag.severity === "error" ? "Fehler" : "Hinweis"}:
                </strong>{" "}
                {diag.messageDe}
                {diag.hintDe !== undefined ? (
                  <span style={{ color: "var(--oide-fg-muted)" }}> — {diag.hintDe}</span>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {/* Standalone Backwards-Compatible Output Tabs (omitted when projected into Zone D) */}
      {!isSplitSlot ? (
        <>
          <div class="oide-tabbar-strip">
            <AdaptiveTabBar
              items={standaloneTabItems}
              activeId={activeTab}
              onSelect={(id) => setActiveTab(id as "result" | "er" | "stepper")}
              ariaLabel="SQL-Ansichten"
              variant="segmented"
            />
          </div>

          <div style={{ flex: "1 1 auto", minHeight: 0, minWidth: 0, maxWidth: "100%", overflow: "auto" }}>
            {activeTab === "result" ? renderResultTab() : null}
            {activeTab === "er" ? renderErTab() : null}
            {activeTab === "stepper" ? renderStepperTab() : null}
          </div>
        </>
      ) : null}
    </div>
  );
}
