import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { DiagnosticItem, ThemeId } from "@oide/contracts";
import { checkSqlProfile, type SqlProfile } from "@oide/sql-engine/profile";
import type { ErSchemaModel, SqlRow } from "@oide/sql-engine/schema";
import type { QueryStepSnapshot } from "@oide/sql-engine/stepper";
import {
  CodeEditorCm6,
  formatRunTooltipDe,
  isRunShortcutEvent,
  PlayIcon,
  RUN_SHORTCUT_ARIA,
  type CodeEditorApi,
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
  readonly initialProfile?: SqlProfile;
  readonly defaultTab?: "result" | "er" | "stepper";
  readonly autoLoadSchema?: boolean;
  readonly onChange?: (nextSql: string) => void;
  readonly onExecute: (req: {
    readonly sql: string;
    readonly profile: SqlProfile;
  }) => Promise<SqlExecuteResponse>;
  readonly onEditorReady?: (api: CodeEditorApi) => void;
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
  initialProfile = "abitur-nrw",
  defaultTab = "result",
  autoLoadSchema = false,
  onChange,
  onExecute,
  onEditorReady,
}: SqlWorkspaceViewProps) {
  const [profile, setProfile] = useState<SqlProfile>(initialProfile);
  const [activeTab, setActiveTab] = useState<"result" | "er" | "stepper">(defaultTab);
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

  const schema: ErSchemaModel = response?.schema ?? { tables: [] };
  const steps: readonly QueryStepSnapshot[] = response?.steps ?? [];
  const runTooltip = useMemo(() => formatRunTooltipDe("Ausführen"), []);
  const handleRunQuery = useCallback(() => {
    if (!running) {
      void runQuery(value);
    }
  }, [runQuery, running, value]);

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

  return (
    <div
      onKeyDown={(e) => {
        if (isRunShortcutEvent(e)) {
          e.preventDefault();
          handleRunQuery();
        }
      }}
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        width: "100%",
        minHeight: 0,
        minWidth: 0,
        maxWidth: "100%",
        background: "var(--oide-surface)",
        color: "var(--oide-fg)",
      }}
    >
      {/* SQL Control Bar — Responsive Wrap on Narrow Viewports */}
      <div
        role="toolbar"
        aria-label="SQL-Steuerung"
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: "6px",
          padding: "6px 10px",
          borderBottom: "1px solid var(--oide-border)",
          background: "var(--oide-surface-raised)",
          minWidth: 0,
          maxWidth: "100%",
        }}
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
          class="oide-select"
          value={profile}
          onChange={(e) => setProfile(e.currentTarget.value as SqlProfile)}
          style={{ height: "28px", fontSize: "12px" }}
        >
          <option value="abitur-nrw">NRW-Abitur SQL</option>
          <option value="sqlite-standard">SQLite Standard</option>
        </select>

        {response?.durationMs !== undefined ? (
          <span
            style={{
              marginLeft: "auto",
              fontSize: "12px",
              color: "var(--oide-fg-muted)",
              whiteSpace: "nowrap",
            }}
          >
            {response.durationMs} ms · {schema.tables.length} Tabellen
          </span>
        ) : null}
      </div>

      {/* Editor area */}
      <div
        style={{
          flex: "0 0 42%",
          minHeight: "140px",
          minWidth: 0,
          maxWidth: "100%",
          borderBottom: "1px solid var(--oide-border)",
          overflow: "hidden",
          display: "flex",
          flexDirection: "column",
        }}
      >
        <CodeEditorCm6
          value={value}
          theme={theme}
          language="sql"
          readOnly={readOnly}
          diagnostics={liveDiagnostics}
          ariaLabel="SQL-Editor"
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
          style={{
            padding: "6px 10px",
            borderBottom: "1px solid var(--oide-border)",
            background: "var(--oide-warning-soft)",
            maxHeight: "110px",
            minWidth: 0,
            maxWidth: "100%",
            overflow: "auto",
            overflowWrap: "anywhere",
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
                  style={{
                    display: "block",
                    width: "100%",
                    textAlign: "left",
                    padding: "2px 4px",
                    border: "none",
                    borderRadius: "4px",
                    background: "transparent",
                    color: "inherit",
                    cursor: "pointer",
                  }}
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

      {/* Output Tabs — Single-Row Horizontal-Scrolling Apple-Style Segmented Control */}
      <div
        style={{
          padding: "6px 10px",
          borderBottom: "1px solid var(--oide-border)",
          background: "var(--oide-surface-raised)",
          overflowX: "auto",
          minWidth: 0,
          maxWidth: "100%",
        }}
      >
        <div
          role="tablist"
          aria-label="SQL-Ansichten"
          class="oide-segmented"
          style={{ width: "max-content", minWidth: "100%" }}
        >
          {(
            [
              { id: "result", label: "Ergebnis" },
              { id: "er", label: `ER-Diagramm (${schema.tables.length})` },
              { id: "stepper", label: `Query-Stepper (${steps.length})` },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              class="oide-tab"
              style={{ flex: "1 0 auto" }}
              onClick={() => setActiveTab(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Tab Content */}
      <div style={{ flex: "1 1 auto", minHeight: 0, minWidth: 0, maxWidth: "100%", overflow: "auto" }}>
        {activeTab === "result" ? (
          <div style={{ padding: "12px", minWidth: 0, maxWidth: "100%" }}>
            {networkError !== null ? (
              <div
                role="alert"
                style={{
                  padding: "8px 10px",
                  borderRadius: "6px",
                  background: "var(--oide-danger-soft)",
                  color: "var(--oide-danger)",
                  marginBottom: "8px",
                  fontSize: "0.85rem",
                  overflowWrap: "anywhere",
                  minWidth: 0,
                  maxWidth: "100%",
                }}
              >
                {networkError}
              </div>
            ) : null}

            {response?.result.error !== undefined ? (
              <div
                role="alert"
                style={{
                  padding: "8px 10px",
                  borderRadius: "6px",
                  background: "var(--oide-danger-soft)",
                  color: "var(--oide-danger)",
                  marginBottom: "8px",
                  fontFamily: "var(--oide-font-mono, monospace)",
                  fontSize: "0.85rem",
                  overflowWrap: "anywhere",
                  minWidth: 0,
                  maxWidth: "100%",
                }}
              >
                {response.result.error}
              </div>
            ) : null}

            {response === null ? (
              <p style={{ margin: 0, color: "var(--oide-fg-muted)", fontSize: "13px" }}>
                Klicke auf „Ausführen“, um deine SQL-Abfrage isoliert gegen die Schuldatenbank (Instahub) auszuführen.
              </p>
            ) : response.result.columns.length > 0 ? (
              <>
                <div style={{ fontSize: "12px", color: "var(--oide-fg-muted)", marginBottom: "8px" }}>
                  {response.result.rowCount} {response.result.rowCount === 1 ? "Zeile" : "Zeilen"}
                  {response.result.truncated ? " (Ausgabe gekürzt)" : ""}
                </div>
                <div
                  style={{
                    overflowX: "auto",
                    minWidth: 0,
                    maxWidth: "100%",
                    border: "1px solid var(--oide-border)",
                    borderRadius: "8px",
                  }}
                >
                  <table
                    aria-label="SQL-Ergebnistabelle"
                    style={{
                      width: "100%",
                      borderCollapse: "collapse",
                      fontSize: "12.5px",
                      fontFamily: "var(--oide-font-mono, monospace)",
                    }}
                  >
                    <thead>
                      <tr>
                        {response.result.columns.map((col) => (
                          <th
                            key={col}
                            scope="col"
                            style={{
                              textAlign: "left",
                              padding: "7px 10px",
                              borderBottom: "1px solid var(--oide-border)",
                              background: "var(--oide-surface-raised)",
                              color: "var(--oide-fg-muted)",
                              fontWeight: 600,
                              whiteSpace: "nowrap",
                            }}
                          >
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
                                    padding: "6px 10px",
                                    borderBottom: "1px solid var(--oide-border)",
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
                style={{
                  padding: "10px 12px",
                  borderRadius: "8px",
                  border:
                    sqlNotice.kind === "dml_ok"
                      ? "1px solid var(--oide-success)"
                      : "1px solid var(--oide-border)",
                  background:
                    sqlNotice.kind === "dml_ok"
                      ? "var(--oide-success-soft)"
                      : "var(--oide-surface-raised)",
                  color:
                    sqlNotice.kind === "dml_ok"
                      ? "var(--oide-fg)"
                      : "var(--oide-fg-muted)",
                  fontSize: "13px",
                }}
              >
                {sqlNotice.message}
              </div>
            ) : null}
          </div>
        ) : null}

        {activeTab === "er" ? <ErDiagram schema={schema} /> : null}
        {activeTab === "stepper" ? <QueryStepperPanel steps={steps} /> : null}
      </div>
    </div>
  );
}
