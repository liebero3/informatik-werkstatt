import { useEffect, useMemo, useState } from "preact/hooks";
import type { QueryStepSnapshot } from "@oide/sql-engine/stepper";
import { classifySqlCell, computeQueryStepDeltas } from "./sql-result-helpers.js";

export interface QueryStepperPanelProps {
  readonly steps: readonly QueryStepSnapshot[];
  /** Optional jump callback back to the SQL result table (#124). */
  readonly onShowResult?: () => void;
  /** Optional jump callback back to the SQL query editor (#124). */
  readonly onFocusQuery?: () => void;
}

/**
 * Interactive clause-by-clause SQL QueryStepper (`FROM/JOIN` -> `WHERE` -> `GROUP BY`
 * -> `HAVING` -> `SELECT` -> `ORDER BY / LIMIT`) with Prev/Next controls, range scrubber,
 * active SQL fragment highlight, row-count deltas, affected column highlights, and accessible
 * sticky-header table preview.
 */
export function QueryStepperPanel({
  steps,
  onShowResult,
  onFocusQuery,
}: QueryStepperPanelProps) {
  const [stepIndex, setStepIndex] = useState<number>(0);

  useEffect(() => {
    setStepIndex(0);
  }, [steps]);

  const deltas = useMemo(() => computeQueryStepDeltas(steps), [steps]);

  if (steps.length === 0) {
    return (
      <div
        style={{
          padding: "16px",
          color: "var(--oide-fg-muted)",
          fontSize: "0.9rem",
          display: "flex",
          flexDirection: "column",
          gap: "8px",
        }}
      >
        <div>
          Führe eine einzelne <code>SELECT</code>-Abfrage aus, um die schrittweise Auswertung
          (FROM → WHERE → GROUP BY → HAVING → SELECT → ORDER BY) zu erkunden.
        </div>
        {(onFocusQuery !== undefined || onShowResult !== undefined) ? (
          <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
            {onFocusQuery !== undefined ? (
              <button type="button" class="oide-btn oide-btn--compact" onClick={onFocusQuery}>
                Zur Abfrage
              </button>
            ) : null}
            {onShowResult !== undefined ? (
              <button type="button" class="oide-btn oide-btn--compact" onClick={onShowResult}>
                Zur Ergebnistabelle
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }

  const safeIndex = Math.min(Math.max(0, stepIndex), steps.length - 1);
  const current = steps[safeIndex]!;
  const currentDelta = deltas[safeIndex]!;
  const affectedColSet = new Set(currentDelta.affectedColumns);

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "10px",
        padding: "12px",
        height: "100%",
        overflow: "auto",
      }}
    >
      {/* Controls bar */}
      <div
        role="toolbar"
        aria-label="Query-Stepper-Steuerung"
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: "8px",
        }}
      >
        <button
          type="button"
          class="oide-btn oide-btn--compact"
          disabled={safeIndex <= 0}
          onClick={() => setStepIndex((prev) => Math.max(0, prev - 1))}
        >
          ◀ Zurück
        </button>
        <button
          type="button"
          class="oide-btn oide-btn--compact"
          disabled={safeIndex >= steps.length - 1}
          onClick={() => setStepIndex((prev) => Math.min(steps.length - 1, prev + 1))}
        >
          Weiter ▶
        </button>

        <label
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: "8px",
            flex: "1 1 160px",
            fontSize: "0.85rem",
          }}
        >
          <span>
            Schritt {safeIndex + 1} / {steps.length}
          </span>
          <input
            type="range"
            aria-label="Auswertungsschritt auswählen"
            min={0}
            max={Math.max(0, steps.length - 1)}
            value={safeIndex}
            onInput={(e) => setStepIndex(Number(e.currentTarget.value))}
            style={{ flex: "1 1 auto" }}
          />
        </label>

        <span
          style={{
            padding: "2px 8px",
            borderRadius: "999px",
            fontSize: "0.8rem",
            fontWeight: 600,
            background: "var(--oide-accent-soft)",
            color: "var(--oide-fg)",
          }}
        >
          {currentDelta.rowDeltaLabelDe}
          {current.truncated ? " (gekürzt)" : ""}
        </span>

        {onShowResult !== undefined ? (
          <button type="button" class="oide-btn oide-btn--compact" onClick={onShowResult}>
            Ergebnistabelle
          </button>
        ) : null}
        {onFocusQuery !== undefined ? (
          <button type="button" class="oide-btn oide-btn--compact" onClick={onFocusQuery}>
            Zur Abfrage
          </button>
        ) : null}
      </div>

      {/* Active stage label + SQL fragment + affected columns */}
      <div
        style={{
          padding: "8px 10px",
          borderRadius: "var(--oide-radius-sm, 6px)",
          border: "1px solid var(--oide-border)",
          background: "var(--oide-surface-raised)",
          display: "flex",
          flexDirection: "column",
          gap: "6px",
        }}
      >
        <div style={{ fontWeight: 600, fontSize: "0.9rem" }}>{current.labelDe}</div>
        <pre
          class="oide-code"
          style={{
            margin: 0,
            padding: "6px 8px",
            borderRadius: "4px",
            background: "var(--oide-accent-soft)",
            whiteSpace: "pre-wrap",
            fontSize: "0.85rem",
          }}
        >
          {current.sqlFragment}
        </pre>

        {(currentDelta.affectedColumns.length > 0 || currentDelta.removedColumns.length > 0) ? (
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: "6px",
              fontSize: "0.78rem",
              color: "var(--oide-fg-muted)",
            }}
          >
            {currentDelta.affectedColumns.length > 0 ? (
              <span>
                Betroffene Spalten:{" "}
                <strong class="oide-code" style={{ color: "var(--oide-fg)" }}>
                  {currentDelta.affectedColumns.join(", ")}
                </strong>
              </span>
            ) : null}
            {currentDelta.removedColumns.length > 0 ? (
              <span>
                Entfernte Spalten:{" "}
                <span class="oide-code">{currentDelta.removedColumns.join(", ")}</span>
              </span>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Step result table with sticky header and affected-column highlights */}
      {current.columns.length > 0 ? (
        <div class="oide-sql-table-wrap" style={{ flex: "1 1 auto", maxHeight: "none" }}>
          <table
            aria-label={`Zwischenergebnis: ${current.labelDe}`}
            class="oide-table oide-sql-table oide-code"
          >
            <thead>
              <tr>
                <th scope="col" class="oide-sql-col-index" aria-label="Zeilennummer">
                  #
                </th>
                {current.columns.map((col) => {
                  const isAffected = affectedColSet.has(col);
                  return (
                    <th
                      key={col}
                      scope="col"
                      class={isAffected ? "oide-sql-step-col-affected" : undefined}
                      title={isAffected ? "In diesem Schritt betroffene Spalte" : undefined}
                    >
                      {col}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {current.rows.map((row, rIdx) => (
                <tr key={rIdx}>
                  <td class="oide-sql-col-index">#{rIdx + 1}</td>
                  {current.columns.map((col) => {
                    const cell = classifySqlCell(row[col]);
                    return (
                      <td key={col} style={{ whiteSpace: "nowrap" }}>
                        {cell.kind === "null" ? (
                          <span class="oide-sql-cell-null" aria-label={cell.ariaLabel}>
                            NULL
                          </span>
                        ) : cell.kind === "empty" ? (
                          <span class="oide-sql-cell-empty" aria-label={cell.ariaLabel}>
                            <span>&quot;&quot;</span>
                            <span class="oide-sql-cell-empty-tag">(leer)</span>
                          </span>
                        ) : (
                          <span title={cell.isTruncated ? cell.fullText : undefined}>
                            {cell.previewText}
                          </span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div style={{ fontSize: "0.85rem", color: "var(--oide-fg-muted)" }}>
          Keine Zeilen in diesem Zwischenschritt.
        </div>
      )}
    </div>
  );
}
