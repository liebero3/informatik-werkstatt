import { useMemo } from "preact/hooks";
import type { ErSchemaModel } from "@oide/sql-engine/schema";
import { DiagramViewport } from "@oide/ui";
import { computeErDiagramLayout } from "./er-layout.js";

export interface ErDiagramProps {
  readonly schema: ErSchemaModel;
  readonly ariaLabel?: string;
}

/**
 * Clean-room SVG Entity-Relationship diagram rendered inside `@oide/ui`'s `<DiagramViewport>`.
 * Uses deterministic grid layout from `computeErDiagramLayout` with PK/FK/NOT NULL markers
 * and directed FK connector paths (zero `innerHTML`).
 */
export function ErDiagram({
  schema,
  ariaLabel = "ER-Diagramm des Datenbankschemas",
}: ErDiagramProps) {
  const layout = useMemo(() => computeErDiagramLayout(schema), [schema]);

  if (layout.nodes.length === 0) {
    return (
      <div
        style={{
          padding: "16px",
          color: "var(--oide-fg-muted)",
          fontSize: "0.9rem",
        }}
      >
        Noch keine Tabellen im Datenbankschema. Führe eine SQL-Abfrage aus, um das Schema zu laden.
      </div>
    );
  }

  return (
    <DiagramViewport ariaLabel={ariaLabel}>
      <svg
        width={layout.width}
        height={layout.height}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        role="img"
        aria-label={ariaLabel}
        style={{ display: "block", userSelect: "none" }}
      >
        <defs>
          <marker
            id="oide-er-arrow"
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="7"
            markerHeight="7"
            orient="auto-start-reverse"
          >
            <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--oide-accent, #2563eb)" />
          </marker>
        </defs>

        {/* Foreign Key connector paths */}
        <g aria-label="Fremdschlüssel-Beziehungen">
          {layout.edges.map((edge) => (
            <g key={edge.id}>
              <path
                d={edge.pathD}
                fill="none"
                stroke="var(--oide-accent, #2563eb)"
                stroke-width="2"
                stroke-opacity="0.82"
                marker-end="url(#oide-er-arrow)"
              >
                <title>{`${edge.fromTable}.${edge.fromColumn} → ${edge.toTable}.${edge.toColumn}`}</title>
              </path>
              <circle
                cx={edge.startX}
                cy={edge.startY}
                r="3.5"
                fill="var(--oide-accent, #2563eb)"
              />
            </g>
          ))}
        </g>

        {/* Table cards */}
        <g aria-label="Tabellen">
          {layout.nodes.map((node) => (
            <g key={node.table.name} transform={`translate(${node.x}, ${node.y})`}>
              {/* Card background */}
              <rect
                x="0"
                y="0"
                width={node.width}
                height={node.height}
                rx="8"
                ry="8"
                fill="var(--oide-surface, #ffffff)"
                stroke="var(--oide-border-strong, #94a3b8)"
                stroke-width="1.5"
              />

              {/* Header bar */}
              <rect
                x="0"
                y="0"
                width={node.width}
                height={node.headerHeight}
                rx="8"
                ry="8"
                fill="var(--oide-accent-soft, #dbeafe)"
              />
              <rect
                x="0"
                y={node.headerHeight - 8}
                width={node.width}
                height="8"
                fill="var(--oide-accent-soft, #dbeafe)"
              />
              <line
                x1="0"
                y1={node.headerHeight}
                x2={node.width}
                y2={node.headerHeight}
                stroke="var(--oide-border, #cbd5e1)"
                stroke-width="1"
              />

              <text
                x="12"
                y={node.headerHeight * 0.5 + 5}
                fill="var(--oide-fg, #0f172a)"
                font-size="13"
                font-weight="700"
                font-family="var(--oide-font-mono, monospace)"
              >
                {node.table.name}
              </text>

              {/* Column rows */}
              {node.columns.map((colLayout) => {
                const rowTop = node.headerHeight + colLayout.index * node.rowHeight + 4;
                const textY = rowTop + node.rowHeight * 0.5 + 4;
                const { column, isForeignKey } = colLayout;
                const nameX = column.primaryKey && isForeignKey ? 66 : column.primaryKey || isForeignKey ? 40 : 12;

                return (
                  <g key={column.name}>
                    {colLayout.index > 0 ? (
                      <line
                        x1="8"
                        y1={rowTop}
                        x2={node.width - 8}
                        y2={rowTop}
                        stroke="var(--oide-border, #e2e8f0)"
                        stroke-width="0.75"
                        stroke-opacity="0.6"
                      />
                    ) : null}

                    {column.primaryKey ? (
                      <g>
                        <rect
                          x="10"
                          y={rowTop + 4}
                          width="24"
                          height="16"
                          rx="4"
                          fill="var(--oide-warning-soft, #fef3c7)"
                          stroke="var(--oide-warning, #d97706)"
                          stroke-width="0.9"
                        />
                        <text
                          x="22"
                          y={rowTop + 15.5}
                          text-anchor="middle"
                          fill="var(--oide-fg, #0f172a)"
                          font-size="9.5"
                          font-weight="700"
                          font-family="var(--oide-font-mono, monospace)"
                        >
                          PK
                        </text>
                      </g>
                    ) : null}

                    {isForeignKey ? (
                      <g>
                        <rect
                          x={column.primaryKey ? 38 : 10}
                          y={rowTop + 4}
                          width="24"
                          height="16"
                          rx="4"
                          fill="var(--oide-accent-soft, #dbeafe)"
                          stroke="var(--oide-accent, #2563eb)"
                          stroke-width="0.9"
                        />
                        <text
                          x={column.primaryKey ? 50 : 22}
                          y={rowTop + 15.5}
                          text-anchor="middle"
                          fill="var(--oide-fg, #0f172a)"
                          font-size="9.5"
                          font-weight="700"
                          font-family="var(--oide-font-mono, monospace)"
                        >
                          FK
                        </text>
                      </g>
                    ) : null}

                    <text
                      x={nameX}
                      y={textY}
                      fill="var(--oide-fg, #0f172a)"
                      font-size="12"
                      font-weight={column.primaryKey ? "600" : "400"}
                      font-family="var(--oide-font-mono, monospace)"
                    >
                      {column.name}
                      {column.notNull ? " *" : ""}
                    </text>

                    <text
                      x={node.width - 10}
                      y={textY}
                      text-anchor="end"
                      fill="var(--oide-fg-muted, #64748b)"
                      font-size="10.5"
                      font-family="var(--oide-font-mono, monospace)"
                    >
                      {column.type || "ANY"}
                    </text>
                  </g>
                );
              })}
            </g>
          ))}
        </g>
      </svg>
    </DiagramViewport>
  );
}
