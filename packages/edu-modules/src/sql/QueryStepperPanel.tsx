import { useEffect, useState } from "preact/hooks";
import type { QueryStepSnapshot } from "@oide/sql-engine/stepper";

export interface QueryStepperPanelProps {
  readonly steps: readonly QueryStepSnapshot[];
}

function formatCellValue(value: unknown): string {
  if (value === null || value === undefined) {
    return "NULL";
  }
  if (typeof value === "object") {
    return JSON.stringify(value);
  }
  return String(value);
}

/**
 * Interactive clause-by-clause SQL QueryStepper (`FROM/JOIN` -> `WHERE` -> `GROUP BY`
 * -> `HAVING` -> `SELECT` -> `ORDER BY / LIMIT`) with Prev/Next controls, range scrubber,
 * active SQL fragment highlight, row count badge, and accessible table preview.
 */
export function QueryStepperPanel({ steps }: QueryStepperPanelProps) {
  const [stepIndex, setStepIndex] = useState<number>(0);

  useEffect(() => {
    setStepIndex(0);
  }, [steps]);

  if (steps.length === 0) {
    return (
      <div
        style={{
          padding: "16px",
          color: "var(--oide-fg-muted)",
          fontSize: "0.9rem",
        }}
      >
        Führe eine einzelne <code>SELECT</code>-Abfrage aus, um die schrittweise Auswertung (FROM → WHERE → GROUP BY → HAVING → SELECT → ORDER BY) zu erkunden.
      </div>
    );
  }

  const safeIndex = Math.min(Math.max(0, stepIndex), steps.length - 1);
  const current = steps[safeIndex]!;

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
          {current.rowCount} {current.rowCount === 1 ? "Zeile" : "Zeilen"}
          {current.truncated ? " (gekürzt)" : ""}
        </span>
      </div>

      {/* Active stage label + SQL fragment */}
      <div
        style={{
          padding: "8px 10px",
          borderRadius: "var(--oide-radius-sm, 6px)",
          border: "1px solid var(--oide-border)",
          background: "var(--oide-surface-raised)",
        }}
      >
        <div style={{ fontWeight: 600, fontSize: "0.9rem", marginBottom: "4px" }}>
          {current.labelDe}
        </div>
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
      </div>

      {/* Step result table */}
      {current.columns.length > 0 ? (
        <div style={{ overflow: "auto", flex: "1 1 auto" }}>
          <table
            aria-label={`Zwischenergebnis: ${current.labelDe}`}
            style={{
              width: "100%",
              borderCollapse: "collapse",
              fontSize: "0.85rem",
              fontFamily: "var(--oide-font-mono, monospace)",
            }}
          >
            <thead>
              <tr>
                {current.columns.map((col) => (
                  <th
                    key={col}
                    scope="col"
                    style={{
                      textAlign: "left",
                      padding: "6px 8px",
                      borderBottom: "2px solid var(--oide-border-strong)",
                      background: "var(--oide-surface-raised)",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {col}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {current.rows.map((row, rIdx) => (
                <tr key={rIdx}>
                  {current.columns.map((col) => {
                    const val = row[col];
                    const isNull = val === null || val === undefined;
                    return (
                      <td
                        key={col}
                        style={{
                          padding: "5px 8px",
                          borderBottom: "1px solid var(--oide-border)",
                          color: isNull ? "var(--oide-fg-muted)" : "var(--oide-fg)",
                          fontStyle: isNull ? "italic" : "normal",
                        }}
                      >
                        {formatCellValue(val)}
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
