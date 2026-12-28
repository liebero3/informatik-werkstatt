import { useMemo } from "preact/hooks";
import type {
  HeapSnapshot,
  PointerIncident,
} from "@oide/java-engine/inspector";
import {
  DiagramViewport,
  HistoryIcon,
  PlayIcon,
  StepBackIcon,
  StepForwardIcon,
  StopIcon,
} from "@oide/ui";
import { computeHeapLayout, isAdtContainer } from "./heap-layout.js";
import { formatJavaFileName, type HeapObjectDiff } from "./java-debugger.js";

export interface HeapCameraViewProps {
  readonly snapshot: HeapSnapshot | null;
  readonly incidents: readonly PointerIncident[];
  readonly heapDiffs?: readonly HeapObjectDiff[];
  readonly activeLine?: number | null;
  readonly stepLabelDe?: string;
  readonly onStepBack?: () => void;
  readonly onStepForward?: () => void;
  readonly onContinue?: () => void;
  readonly onStop?: () => void;
  readonly onReset?: () => void;
  readonly canStepBack?: boolean;
  readonly canStepForward?: boolean;
}

// Okabe-Ito colorblind-safe palette
const COLOR_BLUE = "#0072B2";
const COLOR_VERMILION = "#D55E00";
const COLOR_GREEN = "#009E73";
const COLOR_ORANGE = "#E69F00";
const COLOR_SKY = "#56B4E9";
const COLOR_PURPLE = "#CC79A7";

/**
 * Live-Heap & "Zeiger-Unfall-Kamera" Preact 11 pure SVG renderer inside `<DiagramViewport>`.
 * 0 `innerHTML`, 0 external CDNs, 0 local browser storage, Okabe-Ito colorblind-safe palette.
 */
export function HeapCameraView({
  snapshot,
  incidents,
  heapDiffs = [],
  activeLine = null,
  stepLabelDe,
  onStepBack,
  onStepForward,
  onContinue,
  onStop,
  onReset,
  canStepBack = false,
  canStepForward = false,
}: HeapCameraViewProps) {
  const layout = useMemo(
    () => (snapshot ? computeHeapLayout(snapshot, incidents) : null),
    [snapshot, incidents],
  );

  const adtObjects = useMemo(
    () => (snapshot ? snapshot.objects.filter((o) => isAdtContainer(o.kind) && o.reachable) : []),
    [snapshot],
  );

  const affectedMap = useMemo(() => {
    const map = new Map<number, HeapObjectDiff>();
    for (const diff of heapDiffs) {
      map.set(diff.objId, diff);
    }
    return map;
  }, [heapDiffs]);

  if (snapshot === null || layout === null) {
    return (
      <div style={{ padding: "12px", fontSize: "13px", color: "var(--oide-fg-muted)" }}>
        Klicke oben auf <strong>Schrittweise starten</strong>, um die{" "}
        <strong>Zeiger-Unfall-Kamera</strong> mit Live-Heap, NRW-ADT-Karten und Rückblende am ersten Quellschritt zu starten.
      </div>
    );
  }

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "10px",
        height: "100%",
        minHeight: 0,
        minWidth: 0,
        maxWidth: "100%",
      }}
    >
      {/* Camera Stepping Bar */}
      <div
        style={{
          display: "flex",
          flexWrap: "nowrap",
          gap: "6px",
          alignItems: "center",
          padding: "6px 8px",
          borderRadius: "8px",
          background: "var(--oide-surface-raised)",
          border: "1px solid var(--oide-border)",
          overflowX: "auto",
          maxWidth: "100%",
        }}
      >
        <button
          type="button"
          class="oide-btn oide-btn--compact"
          onClick={onStepBack}
          disabled={!canStepBack || onStepBack === undefined}
        >
          <StepBackIcon size={13} />
          <span>Zurück</span>
        </button>
        <button
          type="button"
          class="oide-btn oide-btn--compact oide-btn--primary"
          onClick={onStepForward}
          disabled={!canStepForward || onStepForward === undefined}
        >
          <StepForwardIcon size={13} />
          <span>Weiter</span>
        </button>
        {onContinue !== undefined ? (
          <button
            type="button"
            class="oide-btn oide-btn--compact"
            onClick={onContinue}
            disabled={!canStepForward}
          >
            <PlayIcon size={13} />
            <span>Bis Haltepunkt / Ende</span>
          </button>
        ) : null}
        {onStop !== undefined ? (
          <button type="button" class="oide-btn oide-btn--compact" onClick={onStop}>
            <StopIcon size={13} />
            <span>Stopp</span>
          </button>
        ) : onReset !== undefined ? (
          <button type="button" class="oide-btn oide-btn--compact" onClick={onReset}>
            <HistoryIcon size={13} />
            <span>Neu starten</span>
          </button>
        ) : null}
        <span style={{ fontSize: "12px", color: "var(--oide-fg-muted)", marginLeft: "auto", whiteSpace: "nowrap" }}>
          {stepLabelDe ?? (
            <>
              Schritt <strong style={{ color: "var(--oide-fg)" }}>{snapshot.stepIndex.toLocaleString("de-DE")}</strong>
              {activeLine !== null ? <> · Zeile <strong style={{ color: "var(--oide-fg)" }}>{activeLine}</strong></> : null}
            </>
          )}{" "}
          · {snapshot.objects.length} Objekt(e)
          {snapshot.truncated ? " (gekürzt)" : ""}
        </span>
      </div>

      {/* Synchronized Heap Object Changes Banner (Color-independent) */}
      {heapDiffs.length > 0 ? (
        <div
          role="status"
          aria-live="polite"
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: "6px",
            alignItems: "center",
            padding: "6px 10px",
            borderRadius: "8px",
            border: "1px solid var(--oide-accent)",
            borderLeft: "3px solid var(--oide-accent)",
            background: "var(--oide-accent-soft)",
            fontSize: "12px",
          }}
        >
          <strong>Δ Betroffene Objekte:</strong>
          {heapDiffs.slice(0, 6).map((diff) => (
            <span
              key={`hdiff-${diff.objId}-${diff.kind}`}
              class="oide-code"
              style={{
                padding: "1px 6px",
                borderRadius: "4px",
                border: "1px solid var(--oide-border-strong)",
                background: "var(--oide-surface)",
              }}
            >
              {diff.kind === "created" ? "NEU" : diff.kind === "orphaned" ? "VERWAIST" : "Δ"}{" "}
              {diff.summaryDe}
            </span>
          ))}
        </div>
      ) : null}

      {/* Incident Alert Banners */}
      {incidents.length > 0 ? (
        <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
          {incidents.map((inc, idx) => {
            const accent =
              inc.severity === "error"
                ? COLOR_VERMILION
                : inc.severity === "warning"
                  ? COLOR_ORANGE
                  : COLOR_BLUE;
            const badgeText =
              inc.severity === "error" ? "Fehler" : inc.severity === "warning" ? "Warnung" : "Hinweis";
            return (
              <div
                key={`${inc.kind}-${idx}`}
                role="alert"
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "8px",
                  padding: "8px 10px",
                  borderRadius: "8px",
                  border: `1px solid ${accent}`,
                  borderLeft: `3px solid ${accent}`,
                  background: "var(--oide-surface-raised)",
                }}
              >
                <div style={{ flex: "1 1 240px" }}>
                  <div style={{ fontWeight: 600, fontSize: "13px", color: accent }}>
                    [{badgeText}] {inc.titleDe}
                  </div>
                  <div style={{ fontSize: "12.5px", marginTop: "2px" }}>
                    {inc.line !== undefined ? (
                      <strong>
                        {inc.uri !== undefined ? `${formatJavaFileName(inc.uri)}, ` : ""}Zeile {inc.line}:{" "}
                      </strong>
                    ) : null}
                    {inc.messageDe}
                  </div>
                  <div style={{ fontSize: "12px", color: "var(--oide-fg-muted)", marginTop: "2px" }}>
                    Tipp: {inc.suggestionDe}
                  </div>
                </div>
                {onStepBack !== undefined && canStepBack ? (
                  <button
                    type="button"
                    class="oide-btn oide-btn--primary oide-btn--compact"
                    onClick={onStepBack}
                  >
                    <StepBackIcon size={13} />
                    <span>−1 Step</span>
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {/* Dual-View NRW ADT Cards */}
      {adtObjects.length > 0 ? (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))",
            gap: "8px",
          }}
        >
          {adtObjects.map((adt) => {
            const adtDiff = affectedMap.get(adt.objId);
            return (
            <div
              key={`adt-${adt.objId}`}
              style={{
                padding: "8px 10px",
                borderRadius: "6px",
                border: `${adtDiff ? "2px" : "1px"} solid ${adtDiff ? COLOR_ORANGE : COLOR_GREEN}`,
                background: "var(--oide-surface-raised)",
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 700, fontSize: "0.84rem", gap: "6px" }}>
                <span style={{ color: COLOR_GREEN }}>{adt.className}</span>
                <span style={{ opacity: 0.85 }}>
                  {adtDiff ? `Δ ${adtDiff.kind === "created" ? "NEU" : "GEÄNDERT"} · ` : ""}#{adt.objId}
                </span>
              </div>
              {adt.adtSummary ? (
                <div class="oide-code" style={{ fontSize: "0.82rem", marginTop: "4px" }}>
                  {adt.adtSummary}
                </div>
              ) : null}
              {adt.adtElements && adt.adtElements.length > 0 ? (
                <div style={{ display: "flex", flexWrap: "wrap", gap: "4px", marginTop: "6px" }}>
                  {adt.adtElements.map((el, i) => {
                    const isCurrent = adt.adtCurrentIndex === i;
                    return (
                      <span
                        key={`${adt.objId}-el-${i}`}
                        style={{
                          padding: "2px 6px",
                          borderRadius: "4px",
                          fontSize: "0.78rem",
                          border: `1px solid ${isCurrent ? COLOR_ORANGE : COLOR_BLUE}`,
                          background: isCurrent ? "rgba(230, 159, 0, 0.2)" : "transparent",
                          fontWeight: isCurrent ? 700 : 400,
                        }}
                      >
                        {isCurrent ? `→ ${el}` : el}
                      </span>
                    );
                  })}
                </div>
              ) : null}
            </div>
            );
          })}
        </div>
      ) : null}

      {/* Pure SVG Object & Pointer Graph inside DiagramViewport */}
      <div
        style={{
          flex: 1,
          minHeight: "220px",
          minWidth: 0,
          maxWidth: "100%",
          border: "1px solid var(--oide-border)",
          borderRadius: "6px",
          overflow: "hidden",
        }}
      >
        <DiagramViewport ariaLabel="Zeiger-Unfall-Kamera Heap-Diagramm">
          <svg
            width={layout.svgWidth}
            height={layout.svgHeight}
            viewBox={`0 0 ${layout.svgWidth} ${layout.svgHeight}`}
            role="img"
            aria-label="Live-Heap Objekt- und Zeigergraph"
            style={{ display: "block" }}
          >
            <title>Live-Heap Objekt- und Zeigergraph</title>
            <desc>
              Visualisierung von {layout.roots.length} Stack-Variable(n), {layout.boxes.length}{" "}
              Heap-Objekt(en) und {layout.edges.length} Zeiger-Referenz(en)
              {snapshot.methodName !== "" ? ` in Methode ${snapshot.methodName}` : ""}.
            </desc>

            <defs>
              <marker
                id="oide-arrow-blue"
                viewBox="0 0 10 10"
                refX="9"
                refY="5"
                markerWidth="6.5"
                markerHeight="6.5"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" fill={COLOR_BLUE} />
              </marker>
              <marker
                id="oide-arrow-sky"
                viewBox="0 0 10 10"
                refX="9"
                refY="5"
                markerWidth="6.5"
                markerHeight="6.5"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" fill={COLOR_SKY} />
              </marker>
              <marker
                id="oide-arrow-orange"
                viewBox="0 0 10 10"
                refX="9"
                refY="5"
                markerWidth="6.5"
                markerHeight="6.5"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" fill={COLOR_ORANGE} />
              </marker>
              <marker
                id="oide-arrow-red"
                viewBox="0 0 10 10"
                refX="9"
                refY="5"
                markerWidth="7.5"
                markerHeight="7.5"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" fill={COLOR_VERMILION} />
              </marker>
            </defs>

            {/* Section Headers */}
            {layout.roots.length > 0 ? (
              <text
                x={layout.stackHeaderX}
                y={layout.headerY}
                fontSize="11"
                fontWeight="700"
                fill={COLOR_BLUE}
              >
                STACK (Variablen)
              </text>
            ) : null}
            <text
              x={layout.heapHeaderX}
              y={layout.headerY}
              fontSize="11"
              fontWeight="700"
              fill={COLOR_GREEN}
            >
              HEAP (Objekte &amp; Zeiger)
            </text>

            {/* Layer 1: Edge Paths */}
            <g data-layer="edges">
              {layout.edges.map((e) => {
                const stroke = e.isIncident
                  ? COLOR_VERMILION
                  : e.isRoot
                    ? COLOR_BLUE
                    : e.isBackEdge
                      ? COLOR_ORANGE
                      : COLOR_SKY;
                const marker = e.isIncident
                  ? "url(#oide-arrow-red)"
                  : e.isRoot
                    ? "url(#oide-arrow-blue)"
                    : e.isBackEdge
                      ? "url(#oide-arrow-orange)"
                      : "url(#oide-arrow-sky)";
                const strokeWidth = e.isIncident ? 2.5 : 1.75;
                return (
                  <path
                    key={e.id}
                    d={e.pathD}
                    fill="none"
                    stroke={stroke}
                    strokeWidth={strokeWidth}
                    strokeLinecap="round"
                    strokeDasharray={e.isIncident ? "6 3" : undefined}
                    markerEnd={marker}
                  />
                );
              })}
            </g>

            {/* Layer 2: Stack Root Badges & Heap Object Boxes */}
            <g data-layer="nodes">
              {layout.roots.map((r) => (
                <g key={r.key} transform={`translate(${r.x}, ${r.y})`}>
                  <title>
                    {r.label}: {r.valueText}
                  </title>
                  <rect
                    width={r.width}
                    height={r.height}
                    rx="6"
                    fill="var(--oide-surface-raised, #f8fafc)"
                    stroke={COLOR_BLUE}
                    strokeWidth="1.5"
                  />
                  <text x={8} y={15} fontSize="11" fontWeight="700" fill="currentColor">
                    {r.displayLabel}
                  </text>
                  <text x={8} y={29} fontSize="10" fill={COLOR_BLUE}>
                    {r.valueText}
                  </text>
                </g>
              ))}

              {layout.boxes.map((b) => {
                const isGhost = layout.ghostObjIds.has(b.obj.objId);
                const aliases = layout.aliasLabelsByObjId.get(b.obj.objId);
                const isAliased = aliases !== undefined && aliases.length >= 2;
                const diffInfo = affectedMap.get(b.obj.objId);
                const isChangedObj = diffInfo !== undefined;
                const borderColor = isGhost
                  ? COLOR_VERMILION
                  : isChangedObj
                    ? COLOR_ORANGE
                    : isAliased
                      ? COLOR_ORANGE
                      : isAdtContainer(b.obj.kind)
                        ? COLOR_GREEN
                        : COLOR_BLUE;
                const effectiveBadge =
                  b.badgeText !== null
                    ? b.badgeText
                    : diffInfo !== undefined
                      ? diffInfo.kind === "created"
                        ? "Δ NEU"
                        : diffInfo.kind === "orphaned"
                          ? "Δ VERWAIST"
                          : "Δ GEÄNDERT"
                      : null;

                return (
                  <g key={`obj-${b.obj.objId}`} transform={`translate(${b.x}, ${b.y})`}>
                    <title>
                      {b.headerTitle}
                      {effectiveBadge ? ` (${effectiveBadge})` : ""}
                    </title>
                    {/* Opaque base fill so underlying edges never bleed through ghost boxes */}
                    <rect
                      width={b.width}
                      height={b.height}
                      rx="7"
                      fill="var(--oide-surface, #ffffff)"
                      stroke={borderColor}
                      strokeWidth={isGhost || isAliased || isChangedObj ? "2.5" : "1.5"}
                      strokeDasharray={isGhost ? "6 4" : undefined}
                    />
                    {isChangedObj && !isGhost ? (
                      <rect
                        width={b.width}
                        height={b.height}
                        rx="7"
                        fill="rgba(230, 159, 0, 0.08)"
                        pointerEvents="none"
                      />
                    ) : null}
                    {isGhost ? (
                      <rect
                        width={b.width}
                        height={b.height}
                        rx="7"
                        fill="rgba(213, 94, 0, 0.08)"
                        pointerEvents="none"
                      />
                    ) : null}
                    {/* Header bar */}
                    <rect
                      width={b.width}
                      height={b.headerHeight}
                      rx="6"
                      fill={borderColor}
                      fillOpacity="0.16"
                    />
                    <text x={8} y={17} fontSize="11" fontWeight="700" fill="currentColor">
                      {b.headerTitle}
                    </text>
                    {effectiveBadge !== null ? (
                      <text
                        x={b.width - 8}
                        y={17}
                        fontSize="10"
                        fontWeight="700"
                        fill={isGhost ? COLOR_VERMILION : isChangedObj ? COLOR_ORANGE : COLOR_PURPLE}
                        textAnchor="end"
                      >
                        {effectiveBadge}
                      </text>
                    ) : null}

                    {/* ADT Summary row */}
                    {b.adtSummaryText !== null && b.adtSummaryBaselineY !== null ? (
                      <text x={8} y={b.adtSummaryBaselineY} fontSize="10" fill={COLOR_GREEN} fontWeight="600">
                        <title>{b.obj.adtSummary}</title>
                        {b.adtSummaryText}
                      </text>
                    ) : null}

                    {/* Fields or Array / Empty Preview */}
                    {b.emptyOrArrayText !== null && b.emptyOrArrayBaselineY !== null ? (
                      <text
                        x={8}
                        y={b.emptyOrArrayBaselineY}
                        fontSize="10.5"
                        opacity={b.obj.kind === "array_1d" ? 1 : 0.65}
                        fill="currentColor"
                      >
                        {b.emptyOrArrayText}
                      </text>
                    ) : (
                      b.fieldRows.map((row) => (
                        <text
                          key={`${b.obj.objId}-${row.name}`}
                          x={8}
                          y={row.baselineY}
                          fontSize="10.5"
                          fill="currentColor"
                        >
                          <title>{row.fullText}</title>
                          {row.displayText}
                        </text>
                      ))
                    )}
                  </g>
                );
              })}
            </g>

            {/* Layer 3: Collision-Free Edge Label Pills on Top */}
            <g data-layer="edge-labels">
              {layout.edges.map((e) => {
                if (e.label === null) return null;
                const pillStroke = e.isIncident
                  ? COLOR_VERMILION
                  : e.isBackEdge
                    ? COLOR_ORANGE
                    : "var(--oide-border, #cbd5e1)";
                return (
                  <g key={`lbl-${e.id}`}>
                    <rect
                      x={e.label.x}
                      y={e.label.y}
                      width={e.label.width}
                      height={e.label.height}
                      rx="5"
                      fill="var(--oide-surface, #ffffff)"
                      stroke={pillStroke}
                      strokeWidth={e.isIncident ? "1.5" : "1"}
                    />
                    <text
                      x={e.label.textX}
                      y={e.label.textY}
                      fontSize="10"
                      fontWeight={e.isIncident ? "700" : "600"}
                      fill={e.isIncident ? COLOR_VERMILION : "var(--oide-fg, currentColor)"}
                      textAnchor="middle"
                      dominantBaseline="central"
                    >
                      {e.label.text}
                    </text>
                  </g>
                );
              })}
            </g>
          </svg>
        </DiagramViewport>
      </div>
    </div>
  );
}
