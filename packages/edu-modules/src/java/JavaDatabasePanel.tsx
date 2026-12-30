import { useEffect, useMemo, useState } from "preact/hooks";
import {
  CheckIcon,
  CloseIcon,
  HistoryIcon,
  isRunShortcutEvent,
  PlayIcon,
} from "@oide/ui";
import { ErDiagram } from "../sql/ErDiagram.js";
import type {
  JavaDatabaseSnapshot,
  JavaDbQueryResult,
  JavaDbStatementLogEntry,
} from "../workers/protocol.js";
import { formatJavaDatabaseStatusDe } from "./java-sql-helpers.js";

export type JavaDbSubView = "live" | "er" | "schema";

export interface JavaDatabasePanelProps {
  readonly labelDe?: string;
  readonly readOnly?: boolean;
  readonly snapshot: JavaDatabaseSnapshot | null;
  readonly lastJavaStatements: readonly JavaDbStatementLogEntry[];
  readonly testSql: string;
  readonly queryResult: JavaDbQueryResult | null;
  readonly busy: boolean;
  readonly error: string | null;
  readonly onTestSqlChange: (nextSql: string) => void;
  readonly onExecuteTestSql: (sql: string) => void;
  readonly onResetDatabase: () => void;
}

const TOUCH_BTN_STYLE = {
  minHeight: "var(--oide-touch-min, 44px)",
  minWidth: "var(--oide-touch-min, 44px)",
} as const;

function renderCell(value: string | null) {
  if (value === null) {
    return (
      <span
        style={{
          fontStyle: "italic",
          color: "var(--oide-fg-muted)",
          opacity: 0.85,
        }}
        aria-label="NULL"
      >
        NULL
      </span>
    );
  }
  if (value.length === 0) {
    return (
      <span style={{ color: "var(--oide-fg-muted)" }} aria-label="Leere Zeichenkette">
        &quot;&quot;
      </span>
    );
  }
  return <span>{value}</span>;
}

/**
 * Combined Zone-D panel „Datenbank & SQL“ for NRW Q1/Q2 Java + SQL tasks (#163).
 *
 * Displays:
 * - Live table state (updated immediately after every Java run & Test-SQL query),
 * - Interactive Test-SQL console running against the EXACT SAME live database,
 * - Clean-room SVG ER diagram (`<ErDiagram />`),
 * - Relational table schema overview (PK / FK / NOT NULL / column types),
 * - One-click „Datenbank zurücksetzen“ button to restore the initial seed state.
 *
 * Strictly zero browser storage (`localStorage` / `sessionStorage` / `IndexedDB`).
 */
export function JavaDatabasePanel({
  labelDe,
  readOnly = false,
  snapshot,
  lastJavaStatements,
  testSql,
  queryResult,
  busy,
  error,
  onTestSqlChange,
  onExecuteTestSql,
  onResetDatabase,
}: JavaDatabasePanelProps) {
  const [subView, setSubView] = useState<JavaDbSubView>("live");
  const [selectedTableName, setSelectedTableName] = useState<string>("");

  const tables = snapshot?.tables ?? [];
  const schemaTables = snapshot?.schema.tables ?? [];

  useEffect(() => {
    if (tables.length === 0) {
      setSelectedTableName("");
      return;
    }
    if (!tables.some((t) => t.name === selectedTableName)) {
      setSelectedTableName(tables[0]!.name);
    }
  }, [selectedTableName, tables]);

  const activeTable = useMemo(
    () => tables.find((t) => t.name === selectedTableName) ?? tables[0] ?? null,
    [selectedTableName, tables],
  );
  const activeSchemaTable = useMemo(
    () =>
      activeTable !== null
        ? (schemaTables.find((t) => t.name === activeTable.name) ?? null)
        : null,
    [activeTable, schemaTables],
  );

  const statusDe = useMemo(
    () => formatJavaDatabaseStatusDe(snapshot, readOnly),
    [readOnly, snapshot],
  );

  const canRunTestSql = !busy && testSql.trim().length > 0 && snapshot?.seedError === undefined;

  return (
    <div class="oide-stack" aria-label="Datenbank und SQL">
      {/* Header bar: status pill, sub-view switcher & Reset */}
      <div
        role="toolbar"
        aria-label="Datenbank-Steuerung"
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: "var(--oide-control-gap, 8px)",
        }}
      >
        <span
          role="status"
          aria-live="polite"
          class={`oide-status-pill ${
            snapshot?.seedError !== undefined
              ? "oide-status-pill--error"
              : snapshot?.mutated === true
                ? "oide-status-pill--accent"
                : "oide-status-pill--ok"
          }`}
        >
          {statusDe}
        </span>

        {labelDe !== undefined && labelDe.length > 0 ? (
          <span
            class="oide-code"
            style={{ fontSize: "12px", color: "var(--oide-fg-muted)" }}
          >
            {labelDe}
          </span>
        ) : null}

        <div
          role="group"
          aria-label="Datenbank-Ansicht wählen"
          style={{ display: "inline-flex", flexWrap: "wrap", gap: "4px" }}
        >
          <button
            type="button"
            class={`oide-btn oide-btn--compact${subView === "live" ? " oide-btn--primary" : ""}`}
            style={TOUCH_BTN_STYLE}
            aria-pressed={subView === "live"}
            onClick={() => setSubView("live")}
          >
            Tabellen &amp; Test-SQL
          </button>
          <button
            type="button"
            class={`oide-btn oide-btn--compact${subView === "er" ? " oide-btn--primary" : ""}`}
            style={TOUCH_BTN_STYLE}
            aria-pressed={subView === "er"}
            onClick={() => setSubView("er")}
          >
            ER-Diagramm
          </button>
          <button
            type="button"
            class={`oide-btn oide-btn--compact${subView === "schema" ? " oide-btn--primary" : ""}`}
            style={TOUCH_BTN_STYLE}
            aria-pressed={subView === "schema"}
            onClick={() => setSubView("schema")}
          >
            Schema
          </button>
        </div>

        <button
          type="button"
          class="oide-btn oide-btn--compact"
          style={{ ...TOUCH_BTN_STYLE, marginLeft: "auto", fontSize: "12px" }}
          disabled={busy}
          title="Stellt den ursprünglichen Datenbankstand (Seed) wieder her"
          onClick={onResetDatabase}
        >
          <HistoryIcon size={13} />
          <span>Datenbank zurücksetzen</span>
        </button>
      </div>

      {error !== null ? (
        <div role="alert" class="oide-card oide-card--error">
          <strong>Datenbankfehler:</strong> {error}
        </div>
      ) : null}

      {snapshot?.seedError !== undefined ? (
        <div role="alert" class="oide-card oide-card--error">
          <strong>{snapshot.seedError}</strong>
        </div>
      ) : null}

      {/* Sub-View 1: ER-Diagramm */}
      {subView === "er" ? (
        <div
          class="oide-card"
          style={{
            padding: 0,
            minHeight: "260px",
            display: "flex",
            flexDirection: "column",
            overflow: "hidden",
          }}
        >
          <ErDiagram
            schema={snapshot?.schema ?? { tables: [] }}
            ariaLabel="ER-Diagramm der aktuellen Java-Datenbank"
          />
        </div>
      ) : null}

      {/* Sub-View 2: Schema */}
      {subView === "schema" ? (
        schemaTables.length === 0 ? (
          <div class="oide-empty-state">
            Keine Tabellen im Datenbankschema vorhanden.
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            {schemaTables.map((table) => {
              const fkColumns = new Set(table.foreignKeys.map((fk) => fk.fromColumn));
              return (
                <section
                  key={table.name}
                  class="oide-card"
                  aria-label={`Schema der Tabelle ${table.name}`}
                  style={{ display: "flex", flexDirection: "column", gap: "6px" }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: "8px",
                    }}
                  >
                    <strong class="oide-code" style={{ fontSize: "13px" }}>
                      {table.name}
                    </strong>
                    <span style={{ fontSize: "12px", color: "var(--oide-fg-muted)" }}>
                      {table.columns.length} Spalten
                    </span>
                  </div>
                  <div class="oide-table-wrap">
                    <table class="oide-table oide-code" style={{ fontSize: "12px" }}>
                      <thead>
                        <tr>
                          <th>Spalte</th>
                          <th>Typ</th>
                          <th>Eigenschaften</th>
                        </tr>
                      </thead>
                      <tbody>
                        {table.columns.map((col) => {
                          const flags: string[] = [];
                          if (col.primaryKey) flags.push("PK");
                          if (fkColumns.has(col.name)) flags.push("FK");
                          if (col.notNull) flags.push("NOT NULL");
                          if (col.defaultValue !== null) flags.push(`DEFAULT ${col.defaultValue}`);
                          return (
                            <tr key={`${table.name}.${col.name}`}>
                              <td style={{ fontWeight: col.primaryKey ? 600 : 400 }}>{col.name}</td>
                              <td>{col.type || "ANY"}</td>
                              <td>{flags.length > 0 ? flags.join(" · ") : "–"}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                  {table.foreignKeys.length > 0 ? (
                    <div style={{ fontSize: "12px", color: "var(--oide-fg-muted)" }}>
                      <strong>Fremdschlüssel:</strong>{" "}
                      {table.foreignKeys
                        .map((fk) => `${fk.fromColumn} → ${fk.toTable}.${fk.toColumn}`)
                        .join(" · ")}
                    </div>
                  ) : null}
                </section>
              );
            })}
          </div>
        )
      ) : null}

      {/* Sub-View 3 (Default): Live Tables + Interactive Test-SQL Console */}
      {subView === "live" ? (
        <>
          {/* Live Table Browser */}
          <section
            aria-label="Aktueller Tabellenstand"
            class="oide-card"
            style={{ display: "flex", flexDirection: "column", gap: "8px" }}
          >
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                gap: "6px",
              }}
            >
              <strong style={{ fontSize: "12.5px" }}>Aktueller Tabellenstand</strong>
              {tables.length > 0 ? (
                <div
                  role="tablist"
                  aria-label="Tabellen auswählen"
                  style={{ display: "inline-flex", flexWrap: "wrap", gap: "4px" }}
                >
                  {tables.map((tbl) => {
                    const isActive = activeTable?.name === tbl.name;
                    return (
                      <button
                        key={tbl.name}
                        type="button"
                        role="tab"
                        aria-selected={isActive}
                        class={`oide-btn oide-btn--compact oide-code${isActive ? " oide-btn--primary" : ""}`}
                        style={{ ...TOUCH_BTN_STYLE, fontSize: "12px" }}
                        onClick={() => setSelectedTableName(tbl.name)}
                      >
                        {tbl.name} ({tbl.totalRowCount})
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </div>

            {activeTable === null ? (
              <div style={{ fontSize: "12.5px", color: "var(--oide-fg-muted)" }}>
                Noch keine Tabellen geladen.
              </div>
            ) : (
              <>
                {activeSchemaTable !== null ? (
                  <div
                    class="oide-code"
                    style={{ fontSize: "11.5px", color: "var(--oide-fg-muted)" }}
                  >
                    {activeSchemaTable.columns
                      .map((c) => {
                        const isFk = activeSchemaTable.foreignKeys.some(
                          (fk) => fk.fromColumn === c.name,
                        );
                        const tags = [
                          ...(c.primaryKey ? ["PK"] : []),
                          ...(isFk ? ["FK"] : []),
                        ];
                        return `${c.name}${tags.length > 0 ? `[${tags.join(",")}]` : ""}: ${c.type || "ANY"}`;
                      })
                      .join(" · ")}
                  </div>
                ) : null}

                {activeTable.rows.length === 0 ? (
                  <div style={{ fontSize: "12.5px", color: "var(--oide-fg-muted)" }}>
                    Tabelle <code>{activeTable.name}</code> enthält derzeit 0 Zeilen.
                  </div>
                ) : (
                  <div class="oide-table-wrap" style={{ maxHeight: "220px", overflow: "auto" }}>
                    <table
                      aria-label={`Tabelleninhalt von ${activeTable.name}`}
                      class="oide-table oide-code"
                      style={{ fontSize: "12px" }}
                    >
                      <thead>
                        <tr>
                          {activeTable.columns.map((col) => (
                            <th key={col} scope="col">
                              {col}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {activeTable.rows.map((row, rowIdx) => (
                          <tr key={`${activeTable.name}-r-${rowIdx}`}>
                            {row.map((cell, colIdx) => (
                              <td
                                key={`${activeTable.name}-r-${rowIdx}-c-${colIdx}`}
                                style={{ whiteSpace: "nowrap" }}
                              >
                                {renderCell(cell)}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {activeTable.truncated ? (
                  <div style={{ fontSize: "11.5px", color: "var(--oide-fg-muted)" }}>
                    Zeigt die ersten {activeTable.rows.length} von {activeTable.totalRowCount} Zeilen.
                  </div>
                ) : null}
              </>
            )}
          </section>

          {/* Interactive Test-SQL Console against the SAME Live DB */}
          <section
            aria-label="Interaktive Test-SQL-Konsole"
            class="oide-card"
            style={{ display: "flex", flexDirection: "column", gap: "8px" }}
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
              <label
                for="oide-java-test-sql-input"
                style={{ fontSize: "12.5px", fontWeight: 600 }}
              >
                Interaktive Test-SQL-Konsole (auf aktuellem Live-Stand)
              </label>
              <button
                type="button"
                class="oide-btn oide-btn--compact oide-btn--primary"
                style={TOUCH_BTN_STYLE}
                disabled={!canRunTestSql}
                onClick={() => onExecuteTestSql(testSql)}
              >
                <PlayIcon size={13} />
                <span>SQL ausführen</span>
              </button>
            </div>

            <textarea
              id="oide-java-test-sql-input"
              aria-label="Test-SQL-Abfrage eingeben"
              class="oide-code"
              rows={3}
              value={testSql}
              placeholder="SELECT * FROM buecher;"
              onInput={(e) => onTestSqlChange(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (isRunShortcutEvent(e)) {
                  e.preventDefault();
                  e.stopPropagation();
                  if (!e.repeat && canRunTestSql) {
                    onExecuteTestSql(e.currentTarget.value);
                  }
                }
              }}
              style={{
                width: "100%",
                padding: "8px 10px",
                borderRadius: "6px",
                border: "1px solid var(--oide-border-strong)",
                background: "var(--oide-surface)",
                color: "var(--oide-fg)",
                fontSize: "12.5px",
                resize: "vertical",
              }}
            />

            {queryResult !== null ? (
              queryResult.error !== undefined ? (
                <div role="alert" class="oide-card oide-card--error" style={{ padding: "8px 10px" }}>
                  <strong>
                    SQL-Fehler
                    {queryResult.errorLine !== undefined
                      ? ` (Zeile ${queryResult.errorLine})`
                      : ""}
                    :
                  </strong>{" "}
                  {queryResult.error}
                </div>
              ) : queryResult.columns.length > 0 ? (
                <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                  <div style={{ fontSize: "12px", color: "var(--oide-fg-muted)" }}>
                    {queryResult.truncated
                      ? `Mindestens ${queryResult.rows.length + 1} Zeilen (erste ${queryResult.rows.length} angezeigt)`
                      : `${queryResult.rowCount} ${queryResult.rowCount === 1 ? "Zeile" : "Zeilen"}`}
                    {queryResult.changes !== undefined && queryResult.dml === true
                      ? ` · ${queryResult.changes} ${
                          queryResult.changes === 1 ? "Zeile" : "Zeilen"
                        } geändert`
                      : ""}
                  </div>
                  {queryResult.rows.length === 0 ? (
                    <div
                      role="status"
                      class="oide-card oide-card--ok"
                      style={{ padding: "8px 10px", fontSize: "12.5px" }}
                    >
                      Abfrage erfolgreich — keine passenden Zeilen gefunden.
                    </div>
                  ) : (
                    <div class="oide-table-wrap" style={{ maxHeight: "220px", overflow: "auto" }}>
                      <table
                        aria-label="Test-SQL-Ergebnistabelle"
                        class="oide-table oide-code"
                        style={{ fontSize: "12px" }}
                      >
                        <thead>
                          <tr>
                            {queryResult.columns.map((col, idx) => (
                              <th key={`${col}-${idx}`} scope="col">
                                {col}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {queryResult.rows.map((row, rIdx) => (
                            <tr key={`qres-r-${rIdx}`}>
                              {row.map((cell, cIdx) => (
                                <td
                                  key={`qres-r-${rIdx}-c-${cIdx}`}
                                  style={{ whiteSpace: "nowrap" }}
                                >
                                  {renderCell(cell)}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              ) : queryResult.changes !== undefined ? (
                <div
                  role="status"
                  class="oide-card oide-card--ok"
                  style={{ padding: "8px 10px", fontSize: "12.5px" }}
                >
                  {queryResult.dml === false
                    ? "SQL-Anweisung erfolgreich ausgeführt."
                    : `SQL-Anweisung erfolgreich ausgeführt (${queryResult.changes} ${
                        queryResult.changes === 1 ? "Zeile" : "Zeilen"
                      } geändert).`}
                </div>
              ) : null
            ) : null}
          </section>

          {/* Executed Java DatabaseConnector statements log */}
          {lastJavaStatements.length > 0 ? (
            <section
              aria-label="Ausgeführte SQL-Anweisungen aus Java"
              class="oide-card"
              style={{ display: "flex", flexDirection: "column", gap: "6px" }}
            >
              <strong style={{ fontSize: "12.5px" }}>
                Letzter Java-Lauf ({lastJavaStatements.length}{" "}
                {lastJavaStatements.length === 1 ? "SQL-Anweisung" : "SQL-Anweisungen"})
              </strong>
              <ul
                style={{
                  listStyle: "none",
                  padding: 0,
                  margin: 0,
                  display: "flex",
                  flexDirection: "column",
                  gap: "4px",
                }}
              >
                {lastJavaStatements.map((entry, idx) => (
                  <li
                    key={`jdb-stmt-${idx}`}
                    class={`oide-code ${entry.ok ? "" : "oide-card--error"}`}
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: "2px",
                      padding: "6px 8px",
                      borderRadius: "6px",
                      border: "1px solid var(--oide-border)",
                      fontSize: "12px",
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                      <span
                        style={{
                          color: entry.ok ? "var(--oide-success)" : "var(--oide-danger)",
                          display: "inline-flex",
                          flexShrink: 0,
                        }}
                      >
                        {entry.ok ? <CheckIcon size={12} /> : <CloseIcon size={12} />}
                      </span>
                      <span style={{ wordBreak: "break-word" }}>{entry.sql}</span>
                      {entry.ok && entry.rowCount !== undefined ? (
                        <span
                          style={{
                            marginLeft: "auto",
                            color: "var(--oide-fg-muted)",
                            fontSize: "11px",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {entry.rowCount} {entry.rowCount === 1 ? "Zeile" : "Zeilen"}
                        </span>
                      ) : null}
                    </div>
                    {entry.errorMessage !== undefined ? (
                      <div style={{ color: "var(--oide-danger)", fontSize: "11.5px" }}>
                        {entry.errorMessage}
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
