import { Fragment } from "preact";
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
import {
  clearPinnedRunSnapshots,
  compareSqlResults,
  computeTextLineDiff,
  createPinnedRunSnapshot,
  pinRunSnapshot,
  removePinnedRunSnapshot,
  shouldResetWorkspaceSession,
  type PinnedRunSnapshot,
  type SqlComparableResult,
  type SqlComparisonResult,
} from "../run-compare.js";
import {
  buildSqlRowDetailEntries,
  classifySqlCell,
  formatSqlComparisonSummaryDe,
  formatSqlResultSummaryDe,
  orderColumnsWithPinned,
  resolvePinnedColumn,
  resolveSqlCompareKeyColumn,
  resolveSqlCompareNotices,
  toSqlComparableResult,
  type SqlCellDisplay,
} from "./sql-result-helpers.js";

export interface SqlResponseTable {
  /** Line of the query in the executed SQL text (1-based). */
  readonly line: number;
  readonly columns: readonly string[];
  /** Missing if this is the last query and its rows are already in the `rows` of the result. */
  readonly rows?: readonly SqlRow[];
  readonly rowCount: number;
  readonly truncated: boolean;
}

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
    /** `false` if only statements without row changes ran, such as `CREATE TABLE`. */
    readonly dml?: boolean;
    readonly error?: string;
    /** Line of the failed statement in a script with several statements. */
    readonly errorLine?: number;
    /** Results of all queries of a script; missing if there is only the one in `rows`. */
    readonly tables?: readonly SqlResponseTable[];
  };
}

export interface SqlWorkspaceViewProps {
  readonly value: string;
  readonly theme: ThemeId;
  /** The open file, if the workspace has several. */
  readonly activeFilePath?: string;
  readonly readOnly?: boolean;
  readonly showVmMetrics?: boolean;
  readonly examMode?: boolean;
  /** Optional session/task/workspace identity key; changing it clears RAM-only run-compare state (#122). */
  readonly sessionKey?: string;
  readonly fontSizePx?: number;
  readonly wordWrap?: boolean;
  readonly tabSize?: number;
  /** Optional realtime pair-programming collaboration config forwarded to CodeEditorCm6. */
  readonly collab?: EditorCollabConfig;
  readonly initialProfile?: SqlProfile;
  readonly defaultTab?: "result" | "er" | "stepper";
  readonly autoLoadSchema?: boolean;
  readonly onChange?: (nextSql: string) => void;
  readonly onExecute?: (req: {
    readonly sql: string;
    readonly profile: SqlProfile;
  }) => Promise<SqlExecuteResponse>;
  /** Indicates unauthenticated guest mode where SQL execution requires a school login (#107). */
  readonly isGuest?: boolean;
  /** Direct callback to open the login flow from SQL guest/expired-session notices (#107). */
  readonly onRequestLogin?: () => void;
  readonly onEditorReady?: (api: CodeEditorApi) => void;
  /** Optional WorkbenchShell split-slot callback to project Result/Schema/Stepper into Zone D. */
  readonly onSecondarySlotChange?: (payload: WorkbenchSecondarySlotPayload | null) => void;
  /**
   * Compact embed layout for short heights (e.g. 360x320 or 420px):
   * switches cleanly between Editor and Result panes and auto-reveals results
   * after explicit run while keeping cursor position intact (#130).
   */
  readonly compactEmbed?: boolean;
  /** Monotonic trigger counter incremented by host (`oide:run`) to execute & reveal results (#130). */
  readonly externalRunSeq?: number;
}

export interface SqlExecutionErrorInfo {
  readonly kind: "auth_required" | "session_expired" | "busy" | "network" | "unknown";
  readonly titleDe: string;
  readonly messageDe: string;
}

/**
 * Classifies SQL execution failures into distinct didactic categories (missing login,
 * expired session, network failure, or server error) so the UI never shows misleading
 * generic messages or contradictory empty states (Issue #107).
 */
export function classifySqlExecutionError(error: unknown): SqlExecutionErrorInfo {
  const raw = error instanceof Error ? error.message : String(error);
  const lower = raw.toLowerCase();

  if (
    lower.includes("abgelaufen") ||
    lower.includes("expired") ||
    lower.includes("sitzung")
  ) {
    return {
      kind: "session_expired",
      titleDe: "Sitzung abgelaufen",
      messageDe:
        "Deine Schulsitzung ist abgelaufen. Melde dich erneut an, um SQL-Abfragen wieder auszuführen. Dein getippter Text bleibt im Editor erhalten.",
    };
  }

  if (
    lower.includes("401") ||
    lower.includes("anmeld") ||
    lower.includes("konto") ||
    lower.includes("unauthorized") ||
    lower.includes("unauthenticated")
  ) {
    return {
      kind: "auth_required",
      titleDe: "Anmeldung erforderlich",
      messageDe:
        "SQL-Abfragen werden in einer angemeldeten Schulsitzung gegen die Schuldatenbank ausgeführt. Du kannst deinen Code hier weiter bearbeiten und dich zum Ausführen direkt anmelden.",
    };
  }

  if (/\bhttp (?:429|503)\b/.test(lower)) {
    return {
      kind: "busy",
      titleDe: "Gerade viel los",
      messageDe:
        "Es laufen gerade sehr viele Abfragen gleichzeitig. Warte ein paar Sekunden und führe deine Abfrage dann erneut aus.",
    };
  }

  if (
    lower.includes("failed to fetch") ||
    lower.includes("networkerror") ||
    lower.includes("network") ||
    lower.includes("offline") ||
    lower.includes("timeout") ||
    lower.includes("econnrefused")
  ) {
    return {
      kind: "network",
      titleDe: "Netzwerkfehler",
      messageDe:
        "Der Datenbankserver ist gerade nicht erreichbar. Prüfe deine Verbindung und versuche es erneut.",
    };
  }

  return {
    kind: "unknown",
    titleDe: "Ausführung fehlgeschlagen",
    messageDe: raw.length > 0 ? raw : "Unbekannter Fehler beim Ausführen der SQL-Abfrage.",
  };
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
  readonly dml?: boolean | undefined;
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
      message:
        input.dml === false
          ? "Anweisung erfolgreich ausgeführt."
          : `Anweisung erfolgreich ausgeführt (${input.changes} ${input.changes === 1 ? "Zeile" : "Zeilen"} geändert).`,
    };
  }
  return null;
}

const EMPTY_SCHEMA: ErSchemaModel = { tables: [] };
const EMPTY_STEPS: readonly QueryStepSnapshot[] = [];

function SqlCellValue({
  cell,
  showFull = false,
}: {
  readonly cell: SqlCellDisplay;
  readonly showFull?: boolean;
}) {
  if (cell.kind === "null") {
    return (
      <span class="oide-sql-cell-null" aria-label={cell.ariaLabel}>
        NULL
      </span>
    );
  }
  if (cell.kind === "empty") {
    return (
      <span class="oide-sql-cell-empty" aria-label={cell.ariaLabel}>
        <span>&quot;&quot;</span>
        <span class="oide-sql-cell-empty-tag">(leer)</span>
      </span>
    );
  }
  if (showFull) {
    return <span>{cell.fullText}</span>;
  }
  return <span title={cell.isTruncated ? cell.fullText : undefined}>{cell.previewText}</span>;
}

const SQL_TOUCH_BUTTON_STYLE = {
  minHeight: "var(--oide-touch-min, 44px)",
  minWidth: "var(--oide-touch-min, 44px)",
} as const;

const SQL_TOUCH_SELECT_STYLE = {
  minHeight: "var(--oide-touch-min, 44px)",
  fontSize: "12px",
} as const;

interface SqlResultViewProps {
  readonly columns: readonly string[];
  readonly rows: readonly SqlRow[];
  readonly rowCount: number;
  readonly truncated: boolean;
  readonly sqlNotice: SqlResultNotice | null;
  readonly stepsCount: number;
  readonly onOpenStepper?: () => void;
  readonly onPinRun?: () => void;
  readonly pinnedCount?: number;
}

/**
 * Isolated result-table & mobile row-card viewer so interactive table state
 * (pinned reference column, cards/table toggle, selected row detail, horizontal
 * overflow indicator) never triggers idle re-renders in `SqlWorkspaceView` (#89, #124).
 */
function SqlResultView({
  columns,
  rows,
  rowCount,
  truncated,
  sqlNotice,
  stepsCount,
  onOpenStepper,
  onPinRun,
  pinnedCount = 0,
}: SqlResultViewProps) {
  const [viewMode, setViewMode] = useState<"table" | "cards">("table");
  const [pinnedOverride, setPinnedOverride] = useState<string | null | undefined>(undefined);
  const [selectedRowIndex, setSelectedRowIndex] = useState<number | null>(null);
  const [expandedCards, setExpandedCards] = useState<Readonly<Record<string, boolean>>>({});
  const [canScrollRight, setCanScrollRight] = useState<boolean>(false);
  const tableWrapRef = useRef<HTMLDivElement | null>(null);
  const rowRefs = useRef<Map<number, HTMLTableRowElement>>(new Map());

  const handleCloseRowDetail = useCallback(() => {
    const returnIdx = selectedRowIndex;
    setSelectedRowIndex(null);
    if (returnIdx !== null) {
      const targetRow = rowRefs.current.get(returnIdx);
      if (targetRow !== undefined) {
        if (typeof requestAnimationFrame !== "undefined") {
          requestAnimationFrame(() => targetRow.focus());
        } else {
          targetRow.focus();
        }
      }
    }
  }, [selectedRowIndex]);

  const pinnedColumn = useMemo(
    () => resolvePinnedColumn(columns, pinnedOverride),
    [columns, pinnedOverride],
  );
  const orderedColumns = useMemo(
    () => orderColumnsWithPinned(columns, pinnedColumn),
    [columns, pinnedColumn],
  );

  useEffect(() => {
    setSelectedRowIndex(null);
    setExpandedCards({});
  }, [columns, rows]);

  const updateScrollOverflow = useCallback(() => {
    const el = tableWrapRef.current;
    if (el === null) {
      setCanScrollRight(false);
      return;
    }
    const moreRight = el.scrollWidth - el.clientWidth - el.scrollLeft > 4;
    setCanScrollRight((prev) => (prev === moreRight ? prev : moreRight));
  }, []);

  useEffect(() => {
    if (viewMode !== "table") {
      setCanScrollRight(false);
      return;
    }
    updateScrollOverflow();
    const el = tableWrapRef.current;
    if (el === null || typeof ResizeObserver === "undefined") {
      return;
    }
    const ro = new ResizeObserver(() => updateScrollOverflow());
    ro.observe(el);
    return () => ro.disconnect();
  }, [orderedColumns, rows, updateScrollOverflow, viewMode]);

  const summaryDe = useMemo(
    () =>
      formatSqlResultSummaryDe({
        shownRows: rows.length,
        totalRowCount: rowCount,
        truncated,
      }),
    [rowCount, rows.length, truncated],
  );

  const selectedRow =
    selectedRowIndex !== null && selectedRowIndex >= 0 && selectedRowIndex < rows.length
      ? rows[selectedRowIndex]!
      : null;

  const selectedRowEntries = useMemo(
    () =>
      selectedRow !== null
        ? buildSqlRowDetailEntries(selectedRow, columns, pinnedColumn)
        : [],
    [columns, pinnedColumn, selectedRow],
  );

  return (
    <>
      <div
        role="toolbar"
        aria-label="Ergebnis-Ansichtssteuerung"
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: "6px",
          fontSize: "12px",
          color: "var(--oide-fg-muted)",
        }}
      >
        <span style={{ fontWeight: truncated ? 600 : 400, color: truncated ? "var(--oide-fg)" : undefined }}>
          {summaryDe}
        </span>

        {rows.length > 0 ? (
          <div
            role="group"
            aria-label="Darstellung umschalten"
            style={{ display: "inline-flex", gap: "4px" }}
          >
            <button
              type="button"
              class={`oide-btn oide-btn--compact${viewMode === "table" ? " oide-btn--primary" : ""}`}
              aria-pressed={viewMode === "table"}
              onClick={() => setViewMode("table")}
            >
              Tabelle
            </button>
            <button
              type="button"
              class={`oide-btn oide-btn--compact${viewMode === "cards" ? " oide-btn--primary" : ""}`}
              aria-pressed={viewMode === "cards"}
              onClick={() => setViewMode("cards")}
            >
              Karten
            </button>
          </div>
        ) : null}

        {viewMode === "table" && columns.length >= 2 ? (
          <label style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
            <span>Bezugsspalte:</span>
            <select
              aria-label="Bezugsspalte fixieren"
              class="oide-select"
              style={{ height: "26px", fontSize: "12px", maxWidth: "150px" }}
              value={pinnedColumn ?? ""}
              onChange={(e) => {
                const next = e.currentTarget.value;
                setPinnedOverride(next.length === 0 ? null : next);
              }}
            >
              <option value="">Keine</option>
              {columns.map((col) => (
                <option key={col} value={col}>
                  {col}
                </option>
              ))}
            </select>
          </label>
        ) : null}

        {viewMode === "table" && canScrollRight ? (
          <span
            aria-live="polite"
            style={{
              padding: "1px 6px",
              borderRadius: "999px",
              background: "var(--oide-accent-soft)",
              color: "var(--oide-fg)",
              fontWeight: 500,
            }}
          >
            Weitere Spalten →
          </span>
        ) : null}

        <div
          style={{
            display: "inline-flex",
            flexWrap: "wrap",
            alignItems: "center",
            gap: "var(--oide-control-gap, 8px)",
            marginLeft: "auto",
          }}
        >
          {onPinRun !== undefined ? (
            <button
              type="button"
              class="oide-btn oide-btn--compact"
              style={SQL_TOUCH_BUTTON_STYLE}
              title="Aktuelle SQL-Abfrage und Ergebnistabelle zum Vergleichen im RAM festhalten"
              onClick={onPinRun}
            >
              Lauf als Vergleich festhalten
              {pinnedCount > 0 ? ` (${pinnedCount})` : ""}
            </button>
          ) : null}

          {stepsCount > 0 && onOpenStepper !== undefined ? (
            <button
              type="button"
              class="oide-btn oide-btn--compact"
              style={SQL_TOUCH_BUTTON_STYLE}
              onClick={onOpenStepper}
            >
              Im Stepper ({stepsCount})
            </button>
          ) : null}
        </div>
      </div>

      {viewMode === "cards" && rows.length > 0 ? (
        <div class="oide-sql-cards" role="list" aria-label="SQL-Ergebnis als Karten">
          {rows.map((row, idx) => {
            const entries = buildSqlRowDetailEntries(row, columns, pinnedColumn);
            return (
              <div key={idx} role="listitem" class="oide-sql-row-card">
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "8px",
                    fontSize: "12px",
                    color: "var(--oide-fg-muted)",
                    borderBottom: "1px solid var(--oide-border)",
                    paddingBottom: "4px",
                  }}
                >
                  <strong class="oide-code" style={{ color: "var(--oide-fg)" }}>
                    #{idx + 1}
                  </strong>
                  <span>
                    Zeile {idx + 1} von {rows.length}
                  </span>
                </div>
                <dl class="oide-sql-kv-list oide-code">
                  {entries.map((entry) => {
                    const cellKey = `${idx}:${entry.column}`;
                    const isExpanded = expandedCards[cellKey] === true;
                    return (
                      <Fragment key={cellKey}>
                        <dt>
                          {entry.column}
                          {entry.isPinned ? " (Bezug)" : ""}
                        </dt>
                        <dd>
                          <SqlCellValue cell={entry.cell} showFull={isExpanded} />
                          {entry.cell.isTruncated ? (
                            <button
                              type="button"
                              class="oide-btn oide-btn--compact"
                              style={{ marginLeft: "6px", fontSize: "11px" }}
                              onClick={() =>
                                setExpandedCards((prev) => ({
                                  ...prev,
                                  [cellKey]: !isExpanded,
                                }))
                              }
                            >
                              {isExpanded ? "Weniger" : "Vollständig"}
                            </button>
                          ) : null}
                        </dd>
                      </Fragment>
                    );
                  })}
                </dl>
              </div>
            );
          })}
        </div>
      ) : (
        <>
          <div
            class={`oide-sql-table-shell${canScrollRight ? " oide-sql-table-shell--more-right" : ""}`}
          >
            <div
              ref={tableWrapRef}
              class="oide-sql-table-wrap"
              onScroll={updateScrollOverflow}
            >
              <table aria-label="SQL-Ergebnistabelle" class="oide-table oide-sql-table oide-code">
                <thead>
                  <tr>
                    <th scope="col" class="oide-sql-col-index" aria-label="Zeilennummer">
                      #
                    </th>
                    {orderedColumns.map((col) => {
                      const isPinned = pinnedColumn === col;
                      return (
                        <th
                          key={col}
                          scope="col"
                          class={isPinned ? "oide-sql-col-pinned" : undefined}
                        >
                          <span style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                            <span>{col}</span>
                            {columns.length >= 2 ? (
                              <button
                                type="button"
                                class="oide-btn oide-btn--compact"
                                style={{
                                  padding: "0 4px",
                                  minHeight: "20px",
                                  fontSize: "10.5px",
                                }}
                                aria-pressed={isPinned}
                                aria-label={
                                  isPinned
                                    ? `Bezugsspalte ${col} lösen`
                                    : `Spalte ${col} als Bezugsspalte fixieren`
                                }
                                title={
                                  isPinned
                                    ? "Fixierung lösen"
                                    : "Als Bezugsspalte links fixieren"
                                }
                                onClick={() => setPinnedOverride(isPinned ? null : col)}
                              >
                                {isPinned ? "Fixiert" : "Fixieren"}
                              </button>
                            ) : null}
                          </span>
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody>
                  {rows.length === 0 && sqlNotice?.kind === "empty_rows" ? (
                    <tr>
                      <td
                        colSpan={orderedColumns.length + 1}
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
                          <div
                            style={{
                              fontSize: "12px",
                              color: "var(--oide-fg-muted)",
                              marginTop: "4px",
                            }}
                          >
                            {sqlNotice.hint}
                          </div>
                        ) : null}
                      </td>
                    </tr>
                  ) : (
                    rows.map((row, idx) => {
                      const isSelected = selectedRowIndex === idx;
                      return (
                        <tr
                          key={idx}
                          ref={(el) => {
                            if (el !== null) {
                              rowRefs.current.set(idx, el);
                            } else {
                              rowRefs.current.delete(idx);
                            }
                          }}
                          tabIndex={0}
                          data-selected={isSelected ? "true" : undefined}
                          class={`oide-sql-row-interactive${isSelected ? " oide-sql-row-selected" : ""}`}
                          title="Klicken oder Enter drücken für vollständige Zeilendetails"
                          onClick={() =>
                            setSelectedRowIndex((prev) => (prev === idx ? null : idx))
                          }
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              setSelectedRowIndex((prev) => (prev === idx ? null : idx));
                            }
                          }}
                        >
                          <td class="oide-sql-col-index">#{idx + 1}</td>
                          {orderedColumns.map((col) => {
                            const cell = classifySqlCell(row[col]);
                            const isPinned = pinnedColumn === col;
                            return (
                              <td
                                key={col}
                                class={isPinned ? "oide-sql-col-pinned" : undefined}
                                style={{ whiteSpace: "nowrap" }}
                              >
                                <SqlCellValue cell={cell} />
                              </td>
                            );
                          })}
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {selectedRow !== null && selectedRowIndex !== null ? (
            <section
              role="region"
              aria-label={`Zeilendetails Zeile #${selectedRowIndex + 1}`}
              class="oide-sql-row-card oide-sql-row-card--detail"
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  handleCloseRowDetail();
                }
              }}
            >
              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "6px",
                  borderBottom: "1px solid var(--oide-border)",
                  paddingBottom: "6px",
                }}
              >
                <strong style={{ fontSize: "13px" }}>
                  Zeilendetails #{selectedRowIndex + 1} von {rows.length}
                  {truncated ? " (gekürzt)" : ""}
                </strong>
                <div style={{ display: "inline-flex", gap: "4px" }}>
                  <button
                    type="button"
                    class="oide-btn oide-btn--compact"
                    disabled={selectedRowIndex <= 0}
                    aria-label="Vorherige Zeile"
                    onClick={() => setSelectedRowIndex((prev) => (prev !== null ? Math.max(0, prev - 1) : 0))}
                  >
                    ◀
                  </button>
                  <button
                    type="button"
                    class="oide-btn oide-btn--compact"
                    disabled={selectedRowIndex >= rows.length - 1}
                    aria-label="Nächste Zeile"
                    onClick={() =>
                      setSelectedRowIndex((prev) =>
                        prev !== null ? Math.min(rows.length - 1, prev + 1) : 0,
                      )
                    }
                  >
                    ▶
                  </button>
                  <button
                    type="button"
                    class="oide-btn oide-btn--compact"
                    onClick={handleCloseRowDetail}
                  >
                    Schließen
                  </button>
                </div>
              </div>
              <dl class="oide-sql-kv-list oide-code">
                {selectedRowEntries.map((entry) => (
                  <Fragment key={entry.column}>
                    <dt>
                      {entry.column}
                      {entry.isPinned ? " (Bezug)" : ""}
                    </dt>
                    <dd>
                      <SqlCellValue cell={entry.cell} showFull={true} />
                    </dd>
                  </Fragment>
                ))}
              </dl>
            </section>
          ) : null}
        </>
      )}
    </>
  );
}

interface SqlRunComparePanelProps {
  readonly pinnedRuns: readonly PinnedRunSnapshot[];
  readonly selectedPinnedRun: PinnedRunSnapshot;
  readonly currentResult: SqlComparableResult | null;
  readonly hasExecutedResponse: boolean;
  readonly currentHasError: boolean;
  readonly currentErrorMessage: string | null;
  readonly lastExecutedSql: string | null;
  readonly getCurrentSql: () => string;
  readonly onSelectPinnedRun: (id: string) => void;
  readonly onRemovePinnedRun: (id: string) => void;
  readonly onClearPinnedRuns: () => void;
}

const MAX_COMPARE_DISPLAY_ROWS = 100;

function formatSqlCompareCell(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) {
    return "NULL";
  }
  if (typeof value === "string" && value.length === 0) {
    return '""';
  }
  const text = String(value);
  return text.length > 64 ? `${text.slice(0, 63)}…` : text;
}

/**
 * Isolated RAM-only SQL Run Comparison panel (Issue #122).
 * Keeps interactive diff/key-column/filter state local so toggling controls
 * never triggers idle re-renders in `SqlWorkspaceView` (#89).
 */
function SqlRunComparePanel({
  pinnedRuns,
  selectedPinnedRun,
  currentResult,
  hasExecutedResponse,
  currentHasError,
  currentErrorMessage,
  lastExecutedSql,
  getCurrentSql,
  onSelectPinnedRun,
  onRemovePinnedRun,
  onClearPinnedRuns,
}: SqlRunComparePanelProps) {
  const [showQueryDiff, setShowQueryDiff] = useState<boolean>(false);
  const [keyColumnSelection, setKeyColumnSelection] = useState<string>("__auto__");
  const [showUnchangedRows, setShowUnchangedRows] = useState<boolean>(false);

  const baselineResult = selectedPinnedRun.sqlResult ?? null;

  const commonColumnOptions = useMemo(() => {
    if (baselineResult === null || currentResult === null) {
      return [] as readonly string[];
    }
    const baseSet = new Set(baselineResult.columns);
    return currentResult.columns.filter((col) => baseSet.has(col));
  }, [baselineResult, currentResult]);

  const resolvedKey = useMemo(() => {
    if (baselineResult === null || currentResult === null) {
      return { keyColumn: undefined, mode: "position" as const, ambiguous: false };
    }
    return resolveSqlCompareKeyColumn(baselineResult, currentResult, keyColumnSelection);
  }, [baselineResult, currentResult, keyColumnSelection]);

  const comparison: SqlComparisonResult | null = useMemo(() => {
    if (baselineResult === null || currentResult === null || currentHasError) {
      return null;
    }
    return compareSqlResults(
      baselineResult,
      currentResult,
      resolvedKey.keyColumn !== undefined ? { keyColumn: resolvedKey.keyColumn } : undefined,
    );
  }, [baselineResult, currentHasError, currentResult, resolvedKey.keyColumn]);

  const compareNotices = useMemo(
    () =>
      resolveSqlCompareNotices({
        baselineResult,
        currentResult,
        currentHasError,
        currentErrorMessage,
        hasExecutedResponse,
        comparison,
        resolvedKey,
      }),
    [
      baselineResult,
      comparison,
      currentErrorMessage,
      currentHasError,
      currentResult,
      hasExecutedResponse,
      resolvedKey,
    ],
  );

  const pinnedSql = selectedPinnedRun.files[0]?.content ?? "";
  const currentSqlForDiff = showQueryDiff ? getCurrentSql() : (lastExecutedSql ?? "");
  const queryDiff = useMemo(
    () => (showQueryDiff ? computeTextLineDiff(pinnedSql, currentSqlForDiff) : null),
    [currentSqlForDiff, pinnedSql, showQueryDiff],
  );

  const visibleRows = useMemo(() => {
    if (comparison === null) {
      return [];
    }
    const filtered = showUnchangedRows
      ? comparison.rows
      : comparison.rows.filter((r) => r.kind !== "unchanged");
    return filtered.slice(0, MAX_COMPARE_DISPLAY_ROWS);
  }, [comparison, showUnchangedRows]);

  const totalMatchingRows = useMemo(() => {
    if (comparison === null) {
      return 0;
    }
    return showUnchangedRows
      ? comparison.rows.length
      : comparison.rows.filter((r) => r.kind !== "unchanged").length;
  }, [comparison, showUnchangedRows]);

  return (
    <section
      aria-label="SQL-Laufvergleich"
      class="oide-card"
      style={{ display: "flex", flexDirection: "column", gap: "var(--oide-control-gap, 8px)" }}
    >
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: "var(--oide-control-gap, 8px)",
        }}
      >
        <strong style={{ fontSize: "12.5px" }}>
          SQL-Laufvergleich ({selectedPinnedRun.label})
        </strong>

        {pinnedRuns.length > 1 ? (
          <select
            aria-label="Festgehaltenen SQL-Lauf wählen"
            class="oide-select"
            style={SQL_TOUCH_SELECT_STYLE}
            value={selectedPinnedRun.id}
            onChange={(e) => onSelectPinnedRun(e.currentTarget.value)}
          >
            {pinnedRuns.map((snap) => (
              <option key={snap.id} value={snap.id}>
                {snap.label}
              </option>
            ))}
          </select>
        ) : null}

        {commonColumnOptions.length > 0 ? (
          <label
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
              fontSize: "12px",
              color: "var(--oide-fg-muted)",
            }}
          >
            <span>Zuordnung:</span>
            <select
              aria-label="Zuordnungsspalte für SQL-Vergleich"
              class="oide-select"
              style={SQL_TOUCH_SELECT_STYLE}
              value={keyColumnSelection}
              onChange={(e) => setKeyColumnSelection(e.currentTarget.value)}
            >
              <option value="__auto__">
                Automatisch
                {resolvedKey.mode === "auto" && resolvedKey.keyColumn !== undefined
                  ? ` (${resolvedKey.keyColumn})`
                  : " (Position)"}
              </option>
              <option value="__position__">Zeilenposition (#)</option>
              {commonColumnOptions.map((col) => (
                <option key={col} value={col}>
                  Spalte: {col}
                </option>
              ))}
            </select>
          </label>
        ) : null}

        <div
          style={{
            display: "inline-flex",
            flexWrap: "wrap",
            gap: "var(--oide-control-gap, 8px)",
            marginLeft: "auto",
          }}
        >
          <button
            type="button"
            class="oide-btn oide-btn--compact"
            style={SQL_TOUCH_BUTTON_STYLE}
            aria-expanded={showQueryDiff}
            onClick={() => setShowQueryDiff((prev) => !prev)}
          >
            {showQueryDiff ? "Abfrage-Unterschied ausblenden" : "Abfrage-Unterschied anzeigen"}
          </button>
          <button
            type="button"
            class="oide-btn oide-btn--compact"
            style={SQL_TOUCH_BUTTON_STYLE}
            onClick={() => onRemovePinnedRun(selectedPinnedRun.id)}
          >
            Löschen
          </button>
          {pinnedRuns.length > 1 ? (
            <button
              type="button"
              class="oide-btn oide-btn--compact"
              style={SQL_TOUCH_BUTTON_STYLE}
              onClick={onClearPinnedRuns}
            >
              Alle leeren
            </button>
          ) : null}
        </div>
      </div>

      {compareNotices.warningsDe.map((warningText, idx) => (
        <div
          key={`sql-cmp-warn-${idx}`}
          role="status"
          class="oide-card oide-card--warning"
          style={{ padding: "8px 10px", fontSize: "12px" }}
        >
          {warningText}
        </div>
      ))}

      {comparison !== null ? (
        <>
          <div
            role="status"
            style={{
              padding: "8px 10px",
              borderRadius: "6px",
              fontSize: "12.5px",
              border: `1px solid ${comparison.identical ? "var(--oide-success)" : "var(--oide-warning)"}`,
              background: "var(--oide-surface-raised)",
              display: "flex",
              flexDirection: "column",
              gap: "4px",
            }}
          >
            <div>
              {comparison.identical ? (
                <span>
                  <strong>= Identisch:</strong> Spalten und Ergebniszeilen stimmen mit dem
                  festgehaltenen Lauf überein.
                </span>
              ) : comparison.firstDeviationDe !== null ? (
                <span>
                  <strong>≠ Abweichung:</strong> {comparison.firstDeviationDe}
                </span>
              ) : (
                <span>
                  <strong>≠ Abweichung:</strong> Spaltenstruktur hat sich geändert.
                </span>
              )}
            </div>
            <div style={{ fontSize: "12px", color: "var(--oide-fg-muted)" }}>
              {formatSqlComparisonSummaryDe(comparison)} · {compareNotices.mappingLabelDe}
            </div>
          </div>

          {!comparison.columnsMatch ? (
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: "6px",
                fontSize: "12px",
              }}
            >
              {comparison.addedColumns.map((col) => (
                <span
                  key={`add-col-${col}`}
                  class="oide-code"
                  style={{
                    padding: "2px 8px",
                    borderRadius: "999px",
                    background: "var(--oide-accent-soft)",
                    color: "var(--oide-fg)",
                  }}
                >
                  + Spalte: {col}
                </span>
              ))}
              {comparison.removedColumns.map((col) => (
                <span
                  key={`rem-col-${col}`}
                  class="oide-code"
                  style={{
                    padding: "2px 8px",
                    borderRadius: "999px",
                    background: "var(--oide-danger-soft)",
                    color: "var(--oide-fg)",
                  }}
                >
                  − Spalte: {col}
                </span>
              ))}
            </div>
          ) : null}

          {comparison.comparable && comparison.rows.length > 0 ? (
            <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "var(--oide-control-gap, 8px)",
                  fontSize: "12px",
                  color: "var(--oide-fg-muted)",
                }}
              >
                <span>
                  {showUnchangedRows
                    ? `Alle Zeilen (${comparison.rows.length})`
                    : `Abweichende Zeilen (${comparison.changedRowCount + comparison.addedRowCount + comparison.removedRowCount})`}
                  {totalMatchingRows > MAX_COMPARE_DISPLAY_ROWS
                    ? ` — erste ${MAX_COMPARE_DISPLAY_ROWS} angezeigt`
                    : ""}
                </span>
                {comparison.unchangedRowCount > 0 ? (
                  <button
                    type="button"
                    class="oide-btn oide-btn--compact"
                    style={SQL_TOUCH_BUTTON_STYLE}
                    onClick={() => setShowUnchangedRows((prev) => !prev)}
                  >
                    {showUnchangedRows
                      ? "Nur Abweichungen anzeigen"
                      : `Auch ${comparison.unchangedRowCount} unveränderte anzeigen`}
                  </button>
                ) : null}
              </div>

              {visibleRows.length > 0 ? (
                <div class="oide-table-wrap" style={{ maxHeight: "240px", overflow: "auto" }}>
                  <table
                    aria-label="SQL-Vergleichstabelle"
                    class="oide-table oide-code"
                    style={{ fontSize: "12px" }}
                  >
                    <thead>
                      <tr>
                        <th scope="col">
                          {resolvedKey.keyColumn !== undefined ? resolvedKey.keyColumn : "#"}
                        </th>
                        <th scope="col">Status</th>
                        <th scope="col">Unterschied / Werte</th>
                      </tr>
                    </thead>
                    <tbody>
                      {visibleRows.map((entry) => {
                        const statusLabel =
                          entry.kind === "added"
                            ? "+ Neu"
                            : entry.kind === "removed"
                              ? "− Fehlt"
                              : entry.kind === "changed"
                                ? "Δ Geändert"
                                : "= Gleich";
                        const rowBg =
                          entry.kind === "added"
                            ? "var(--oide-accent-soft)"
                            : entry.kind === "removed"
                              ? "var(--oide-danger-soft)"
                              : entry.kind === "changed"
                                ? "var(--oide-warning-soft)"
                                : undefined;
                        return (
                          <tr
                            key={`${entry.kind}-${entry.rowIndex}-${entry.keyValue ?? ""}`}
                            style={rowBg !== undefined ? { background: rowBg } : undefined}
                          >
                            <td style={{ whiteSpace: "nowrap", fontWeight: 600 }}>
                              {entry.keyValue !== undefined ? entry.keyValue : `#${entry.rowIndex}`}
                            </td>
                            <td style={{ whiteSpace: "nowrap" }}>{statusLabel}</td>
                            <td>
                              {entry.kind === "changed" ? (
                                <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                                  {entry.changedCells.map((cell) => (
                                    <div key={cell.column}>
                                      <strong>{cell.column}:</strong>{" "}
                                      {formatSqlCompareCell(cell.baseline)} →{" "}
                                      {formatSqlCompareCell(cell.current)}
                                    </div>
                                  ))}
                                </div>
                              ) : entry.kind === "added" && entry.currentRow !== null ? (
                                <span>
                                  {currentResult?.columns
                                    .map(
                                      (col, idx) =>
                                        `${col}=${formatSqlCompareCell(entry.currentRow?.[idx])}`,
                                    )
                                    .join(" · ")}
                                </span>
                              ) : entry.kind === "removed" && entry.baselineRow !== null ? (
                                <span>
                                  {baselineResult?.columns
                                    .map(
                                      (col, idx) =>
                                        `${col}=${formatSqlCompareCell(entry.baselineRow?.[idx])}`,
                                    )
                                    .join(" · ")}
                                </span>
                              ) : (
                                <span style={{ color: "var(--oide-fg-muted)" }}>
                                  Unverändert
                                </span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : null}
            </div>
          ) : null}
        </>
      ) : null}

      {showQueryDiff && queryDiff !== null ? (
        <div
          aria-label="Nur-Lese-Abfragevergleich"
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "var(--oide-control-gap, 8px)",
            borderTop: "1px solid var(--oide-border)",
            paddingTop: "8px",
          }}
        >
          <div style={{ fontSize: "12px", color: "var(--oide-fg-muted)" }}>
            <strong>Abfrage-Unterschied (Nur-Lese-Ansicht)</strong> — deine aktuelle SQL-Abfrage
            bleibt unverändert{" "}
            {queryDiff.identical
              ? "(identisch)."
              : `(+${queryDiff.addedCount} / −${queryDiff.removedCount} Zeilen).`}
          </div>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 240px), 1fr))",
              gap: "var(--oide-control-gap, 8px)",
            }}
          >
            <div style={{ minWidth: 0 }}>
              <div
                style={{
                  fontSize: "11.5px",
                  fontWeight: 600,
                  color: "var(--oide-fg-muted)",
                  marginBottom: "4px",
                }}
              >
                Festgehaltene Abfrage ({selectedPinnedRun.label})
              </div>
              <pre
                class="oide-code oide-console-pre"
                style={{ margin: 0, maxHeight: "180px", overflow: "auto", fontSize: "12px" }}
              >
                {pinnedSql.length > 0 ? pinnedSql : "(leer)"}
              </pre>
            </div>

            <div style={{ minWidth: 0 }}>
              <div
                style={{
                  fontSize: "11.5px",
                  fontWeight: 600,
                  color: "var(--oide-fg-muted)",
                  marginBottom: "4px",
                }}
              >
                Aktuelle Abfrage (Unterschiede)
              </div>
              <div
                class="oide-code oide-console-pre"
                style={{ maxHeight: "180px", overflow: "auto", fontSize: "12px" }}
              >
                {queryDiff.lines.length === 0 ? (
                  <span style={{ color: "var(--oide-fg-muted)" }}>(leer)</span>
                ) : (
                  queryDiff.lines.map((dl, i) => (
                    <div
                      key={`sql-diff-${i}`}
                      style={{
                        whiteSpace: "pre-wrap",
                        padding: "0 4px",
                        background:
                          dl.kind === "added"
                            ? "var(--oide-accent-soft)"
                            : dl.kind === "removed"
                              ? "var(--oide-danger-soft)"
                              : undefined,
                      }}
                    >
                      {dl.kind === "added" ? "+ " : dl.kind === "removed" ? "− " : "  "}
                      {dl.text}
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}

/**
 * Interactive SQL workspace combining CodeMirror 6 (`<CodeEditorCm6>`), NRW-Abitur /
 * SQLite-Standard profile selector, live didactic German diagnostics (`S001`–`S015`),
 * sticky/mobile-card result table, `<ErDiagram>`, and `<QueryStepperPanel>`.
 */
export function SqlWorkspaceView({
  value,
  theme,
  activeFilePath,
  readOnly = false,
  examMode = false,
  sessionKey,
  fontSizePx,
  wordWrap,
  tabSize,
  collab,
  initialProfile = "abitur-nrw",
  defaultTab = "result",
  autoLoadSchema = false,
  isGuest = false,
  onChange,
  onExecute,
  onRequestLogin,
  onEditorReady,
  onSecondarySlotChange,
  compactEmbed = false,
  externalRunSeq = 0,
}: SqlWorkspaceViewProps) {
  const effectiveIsGuest = isGuest || onExecute === undefined;
  const [profile, setProfile] = useState<SqlProfile>(initialProfile);
  const [activeTab, setActiveTab] = useState<"result" | "er" | "stepper">(defaultTab);
  const [compactPane, setCompactPane] = useState<"editor" | "result">("editor");
  const focusSeqRef = useRef<number>(0);
  const lastExternalRunSeqRef = useRef<number>(externalRunSeq);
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
  const [executionError, setExecutionError] = useState<SqlExecutionErrorInfo | null>(null);
  const [response, setResponse] = useState<SqlExecuteResponse | null>(null);
  const [lastExecutedSql, setLastExecutedSql] = useState<string | null>(null);

  // RAM-only SQL run comparison state (Issue #122 — 0 browser storage, auto-cleared on session/guest switch).
  const [pinnedRuns, setPinnedRuns] = useState<readonly PinnedRunSnapshot[]>([]);
  const [selectedPinnedRunId, setSelectedPinnedRunId] = useState<string | null>(null);
  const pinCounterRef = useRef<number>(0);

  const requestSeqRef = useRef<number>(0);
  const mountedRef = useRef<boolean>(true);
  const editorApiRef = useRef<CodeEditorApi | null>(null);
  const latestValueRef = useRef<string>(value);
  latestValueRef.current = value;
  const getCurrentSql = useCallback(() => latestValueRef.current, []);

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

  // Automatically clear RAM-only run-comparison snapshots on sessionKey switch or guest logout (#122).
  const prevSessionKeyRef = useRef<string | undefined>(sessionKey);
  useEffect(() => {
    const prevKey = prevSessionKeyRef.current;
    prevSessionKeyRef.current = sessionKey;
    const sessionChanged = shouldResetWorkspaceSession({
      prevSessionKey: prevKey,
      nextSessionKey: sessionKey,
    });
    if (sessionChanged || effectiveIsGuest) {
      setPinnedRuns((cur) => (cur.length === 0 ? cur : clearPinnedRunSnapshots()));
      setSelectedPinnedRunId((cur) => (cur === null ? cur : null));
      if (sessionChanged) {
        setLastExecutedSql(null);
      }
    }
  }, [effectiveIsGuest, sessionKey]);

  const liveDiagnostics = useMemo(() => checkSqlProfile(value, profile), [value, profile]);

  const runQuery = useCallback(
    async (sqlToRun: string) => {
      if (effectiveIsGuest || onExecute === undefined) {
        return;
      }
      const reqId = ++requestSeqRef.current;
      setRunning(true);
      setExecutionError(null);
      try {
        const res = await onExecute({ sql: sqlToRun, profile });
        if (!mountedRef.current || reqId !== requestSeqRef.current) {
          return;
        }
        setResponse(res);
        setLastExecutedSql(sqlToRun);
      } catch (err: unknown) {
        if (!mountedRef.current || reqId !== requestSeqRef.current) {
          return;
        }
        setExecutionError(classifySqlExecutionError(err));
      } finally {
        if (mountedRef.current && reqId === requestSeqRef.current) {
          setRunning(false);
        }
      }
    },
    [effectiveIsGuest, onExecute, profile],
  );

  useEffect(() => {
    if (!autoLoadSchema || effectiveIsGuest || response !== null) {
      return;
    }
    void runQuery(value);
  }, [autoLoadSchema, effectiveIsGuest]);

  const schema: ErSchemaModel = response?.schema ?? EMPTY_SCHEMA;
  const steps: readonly QueryStepSnapshot[] = response?.steps ?? EMPTY_STEPS;
  const runTooltip = useMemo(
    () =>
      effectiveIsGuest
        ? "Zum Ausführen von SQL-Abfragen bitte anmelden"
        : formatRunTooltipDe("Ausführen"),
    [effectiveIsGuest],
  );
  const handleBackToCode = useCallback(() => {
    setCompactPane("editor");
    if (typeof requestAnimationFrame !== "undefined") {
      requestAnimationFrame(() => {
        editorApiRef.current?.focus();
      });
    } else {
      editorApiRef.current?.focus();
    }
  }, []);

  const handleOpenStepper = useCallback(() => {
    requestPanelTab("stepper");
    if (compactEmbed) {
      setCompactPane("result");
    }
  }, [compactEmbed, requestPanelTab]);

  const handleShowResult = useCallback(() => {
    requestPanelTab("result");
    if (compactEmbed) {
      setCompactPane("result");
    }
  }, [compactEmbed, requestPanelTab]);

  const handleRunQuery = useCallback(() => {
    if (effectiveIsGuest) {
      requestPanelTab("result");
      if (compactEmbed) {
        setCompactPane("result");
      }
      return;
    }
    if (!running) {
      requestPanelTab("result");
      if (compactEmbed) {
        setCompactPane("result");
      }
      void runQuery(value);
    }
  }, [compactEmbed, effectiveIsGuest, requestPanelTab, runQuery, running, value]);

  useEffect(() => {
    if (externalRunSeq > lastExternalRunSeqRef.current) {
      lastExternalRunSeqRef.current = externalRunSeq;
      handleRunQuery();
    }
  }, [externalRunSeq, handleRunQuery]);

  const currentComparableResult: SqlComparableResult | null = useMemo(() => {
    if (
      response === null ||
      response.result.error !== undefined ||
      response.result.columns.length === 0
    ) {
      return null;
    }
    return toSqlComparableResult(response.result);
  }, [response]);

  const selectedPinnedRun: PinnedRunSnapshot | null = useMemo(() => {
    if (pinnedRuns.length === 0) {
      return null;
    }
    if (selectedPinnedRunId !== null) {
      const found = pinnedRuns.find((s) => s.id === selectedPinnedRunId);
      if (found !== undefined) {
        return found;
      }
    }
    return pinnedRuns[pinnedRuns.length - 1] ?? null;
  }, [pinnedRuns, selectedPinnedRunId]);

  const handlePinCurrentRun = useCallback(() => {
    if (currentComparableResult === null || executionError !== null) {
      return;
    }
    pinCounterRef.current += 1;
    const seq = pinCounterRef.current;
    const sqlText = lastExecutedSql ?? latestValueRef.current;
    const snap = createPinnedRunSnapshot({
      id: `sql-run-${seq}-${Date.now()}`,
      label: `Lauf #${seq} (${currentComparableResult.rows.length} ${
        currentComparableResult.rows.length === 1 ? "Zeile" : "Zeilen"
      })`,
      workspace: "sql",
      exitStatus: "ok",
      files: [{ path: "abfrage.sql", content: sqlText }],
      stdout: "",
      sqlResult: currentComparableResult,
    });
    setPinnedRuns((prev) => pinRunSnapshot(prev, snap));
    setSelectedPinnedRunId(snap.id);
  }, [currentComparableResult, executionError, lastExecutedSql]);

  const handleRemovePinnedRun = useCallback((id: string) => {
    setPinnedRuns((prev) => {
      const next = removePinnedRunSnapshot(prev, id);
      setSelectedPinnedRunId((cur) =>
        cur === id ? (next[next.length - 1]?.id ?? null) : cur,
      );
      return next;
    });
  }, []);

  const handleClearPinnedRuns = useCallback(() => {
    setPinnedRuns(clearPinnedRunSnapshots());
    setSelectedPinnedRunId(null);
  }, []);

  const sqlNotice = useMemo(
    () =>
      response !== null
        ? resolveSqlResultNotice({
            columnsCount: response.result.columns.length,
            rowsCount: response.result.rows.length,
            changes: response.result.changes,
            dml: response.result.dml,
            hasError: response.result.error !== undefined,
            examMode,
          })
        : null,
    [examMode, response],
  );

  const currentHasError =
    executionError !== null || response?.result.error !== undefined;
  const currentErrorMessage =
    executionError !== null
      ? executionError.titleDe
      : response?.result.error ?? null;

  const tables = response?.result.tables;

  const renderResultTab = useCallback(
    () => (
      <div class="oide-stack">
        {effectiveIsGuest && response === null && executionError === null ? (
          <div role="status" class="oide-card" style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            <div style={{ fontWeight: 600 }}>Anmeldung für SQL-Ausführung erforderlich</div>
            <div style={{ fontSize: "13px", color: "var(--oide-fg-muted)" }}>
              Du kannst SQL-Abfragen hier jederzeit lesen und bearbeiten. Um Abfragen gegen die
              Schuldatenbank (Instahub) auszuführen, melde dich bitte in deiner Schulsitzung an.
            </div>
            <div style={{ fontSize: "12px", color: "var(--oide-fg-muted)" }}>
              Hinweis: Bereits getippter Text bleibt im Editor erhalten, solange diese Seite geöffnet
              bleibt (keine lokale Browser-Speicherung auf geteilten Geräten).
            </div>
            {onRequestLogin !== undefined ? (
              <div>
                <button
                  type="button"
                  class="oide-btn oide-btn--primary oide-btn--compact"
                  onClick={onRequestLogin}
                >
                  Anmelden
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        {executionError !== null ? (
          <div
            role="alert"
            class={`oide-card ${
              executionError.kind === "auth_required" || executionError.kind === "session_expired"
                ? "oide-card--warning"
                : "oide-card--error"
            }`}
            style={{ display: "flex", flexDirection: "column", gap: "8px" }}
          >
            <div style={{ fontWeight: 600 }}>{executionError.titleDe}</div>
            <div style={{ fontSize: "13px" }}>{executionError.messageDe}</div>
            {(executionError.kind === "auth_required" ||
              executionError.kind === "session_expired") &&
            onRequestLogin !== undefined ? (
              <div>
                <button
                  type="button"
                  class="oide-btn oide-btn--primary oide-btn--compact"
                  onClick={onRequestLogin}
                >
                  Anmelden
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        {response?.result.error !== undefined ? (
          <div role="alert" class="oide-card oide-card--error oide-code">
            {response.result.errorLine !== undefined
              ? `Anweisung ab Zeile ${response.result.errorLine}: `
              : ""}
            {response.result.error}
          </div>
        ) : null}

        {response === null && !effectiveIsGuest && executionError === null ? (
          <p class="oide-empty-state" style={{ margin: 0, padding: 0 }}>
            Klicke auf „Ausführen“, um deine SQL-Abfrage isoliert gegen die Schuldatenbank (Instahub) auszuführen.
          </p>
        ) : tables !== undefined ? (
          tables.map((table, idx) => {
            const heading = `Abfrage ${idx + 1} (Zeile ${table.line})`;
            // Pinning a run compares the last result, so only that one offers the button.
            const canPin =
              idx === tables.length - 1 && currentComparableResult !== null && executionError === null;
            return (
              <section key={idx} aria-label={heading} class="oide-stack" style={{ padding: 0 }}>
                <strong style={{ fontSize: "13px" }}>{heading}</strong>
                <SqlResultView
                  columns={table.columns}
                  rows={table.rows ?? response?.result.rows ?? []}
                  rowCount={table.rowCount}
                  truncated={table.truncated}
                  sqlNotice={resolveSqlResultNotice({
                    columnsCount: table.columns.length,
                    rowsCount: table.rowCount,
                    changes: undefined,
                    hasError: false,
                    examMode,
                  })}
                  stepsCount={0}
                  {...(canPin
                    ? { onPinRun: handlePinCurrentRun, pinnedCount: pinnedRuns.length }
                    : {})}
                />
              </section>
            );
          })
        ) : response !== null && response.result.columns.length > 0 ? (
          <SqlResultView
            columns={response.result.columns}
            rows={response.result.rows}
            rowCount={response.result.rowCount}
            truncated={response.result.truncated}
            sqlNotice={sqlNotice}
            stepsCount={steps.length}
            onOpenStepper={handleOpenStepper}
            {...(currentComparableResult !== null && executionError === null
              ? { onPinRun: handlePinCurrentRun, pinnedCount: pinnedRuns.length }
              : {})}
          />
        ) : sqlNotice !== null ? (
          <div
            role="status"
            class={`oide-card${sqlNotice.kind === "dml_ok" ? " oide-card--ok" : ""}`}
          >
            {sqlNotice.message}
          </div>
        ) : null}

        {selectedPinnedRun !== null ? (
          <SqlRunComparePanel
            pinnedRuns={pinnedRuns}
            selectedPinnedRun={selectedPinnedRun}
            currentResult={currentComparableResult}
            hasExecutedResponse={response !== null}
            currentHasError={currentHasError}
            currentErrorMessage={currentErrorMessage}
            lastExecutedSql={lastExecutedSql}
            getCurrentSql={getCurrentSql}
            onSelectPinnedRun={setSelectedPinnedRunId}
            onRemovePinnedRun={handleRemovePinnedRun}
            onClearPinnedRuns={handleClearPinnedRuns}
          />
        ) : null}
      </div>
    ),
    [
      currentComparableResult,
      currentErrorMessage,
      currentHasError,
      effectiveIsGuest,
      examMode,
      executionError,
      getCurrentSql,
      handleClearPinnedRuns,
      handleOpenStepper,
      handlePinCurrentRun,
      handleRemovePinnedRun,
      lastExecutedSql,
      onRequestLogin,
      pinnedRuns,
      response,
      selectedPinnedRun,
      sqlNotice,
      steps.length,
      tables,
    ],
  );

  const renderErTab = useCallback(() => <ErDiagram schema={schema} />, [schema]);
  const renderStepperTab = useCallback(
    () => (
      <QueryStepperPanel
        steps={steps}
        onShowResult={handleShowResult}
        onFocusQuery={handleBackToCode}
      />
    ),
    [handleBackToCode, handleShowResult, steps],
  );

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
  const isCompactStandalone = !isSplitSlot && compactEmbed;
  const showEditorSlot = !isCompactStandalone || compactPane === "editor";
  const showOutputSlot = !isSplitSlot && (!isCompactStandalone || compactPane === "result");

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
          disabled={running || effectiveIsGuest}
          title={runTooltip}
          aria-keyshortcuts={RUN_SHORTCUT_ARIA}
          onClick={handleRunQuery}
        >
          <PlayIcon size={13} />
          <span>{running ? "Läuft…" : "Ausführen"}</span>
        </button>

        {isCompactStandalone ? (
          <div
            role="tablist"
            aria-label="Ansicht in kompakter Einbettung"
            style={{ display: "inline-flex", gap: "4px" }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={compactPane === "editor"}
              class={`oide-btn oide-btn--compact${compactPane === "editor" ? " oide-btn--primary" : ""}`}
              onClick={handleBackToCode}
            >
              Editor
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={compactPane === "result"}
              class={`oide-btn oide-btn--compact${compactPane === "result" ? " oide-btn--primary" : ""}`}
              onClick={() => setCompactPane("result")}
            >
              Ergebnis
              {response !== null && response.result.error === undefined
                ? ` (${tables?.reduce((sum, table) => sum + table.rowCount, 0) ?? response.result.rowCount})`
                : response?.result.error !== undefined || executionError !== null
                  ? " (!)"
                  : ""}
            </button>
          </div>
        ) : null}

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

      {/* Calm pre-run guest notice banner so guests immediately see edit vs. run semantics (#107) */}
      {effectiveIsGuest ? (
        <div
          role="status"
          aria-label="Hinweis zum Gastmodus in SQL"
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            gap: "8px",
            padding: "6px 12px",
            borderBottom: "1px solid var(--oide-border)",
            background: "var(--oide-surface-sunken)",
            fontSize: "12.5px",
            color: "var(--oide-fg-muted)",
          }}
        >
          <span style={{ flex: "1 1 200px" }}>
            <strong style={{ color: "var(--oide-fg)" }}>Gastmodus:</strong> Du kannst SQL-Abfragen
            hier lesen und bearbeiten. Zum Ausführen auf der Schuldatenbank ist eine Anmeldung nötig.
          </span>
          {onRequestLogin !== undefined ? (
            <button
              type="button"
              class="oide-btn oide-btn--compact oide-btn--primary"
              onClick={onRequestLogin}
            >
              Anmelden
            </button>
          ) : null}
        </div>
      ) : null}

      {/* Editor area — kept mounted so CM6 preserves exact cursor/selection across compact switches (#130) */}
      <div
        class="oide-workspace-editor-slot"
        style={
          isSplitSlot
            ? undefined
            : isCompactStandalone
              ? {
                  display: showEditorSlot ? "flex" : "none",
                  flex: "1 1 auto",
                  minHeight: 0,
                }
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
          {...(activeFilePath !== undefined ? { filePath: activeFilePath } : {})}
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

      {/* Live didactic diagnostics (shown alongside editor when visible) */}
      {liveDiagnostics.length > 0 && showEditorSlot ? (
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
      {showOutputSlot ? (
        <>
          <div
            class="oide-tabbar-strip"
            style={
              isCompactStandalone
                ? { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px" }
                : undefined
            }
          >
            {isCompactStandalone ? (
              <button
                type="button"
                class="oide-btn oide-btn--compact"
                onClick={handleBackToCode}
              >
                ← Zurück zum Code
              </button>
            ) : null}
            <AdaptiveTabBar
              items={standaloneTabItems}
              activeId={activeTab}
              onSelect={(id) => setActiveTab(id as "result" | "er" | "stepper")}
              ariaLabel="SQL-Ansichten"
              variant="segmented"
            />
          </div>

          <div style={{ flex: "1 1 auto", minHeight: 0, minWidth: 0, maxWidth: "100%", overflow: "auto", padding: isCompactStandalone ? "8px" : undefined }}>
            {activeTab === "result" ? renderResultTab() : null}
            {activeTab === "er" ? renderErTab() : null}
            {activeTab === "stepper" ? renderStepperTab() : null}
          </div>
        </>
      ) : null}
    </div>
  );
}
