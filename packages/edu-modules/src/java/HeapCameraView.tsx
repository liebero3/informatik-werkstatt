import { useMemo } from "preact/hooks";
import type {
  HeapObjectSnapshot,
  HeapSnapshot,
  HeapValue,
  PointerIncident,
} from "@oide/java-engine/inspector";
import {
  DiagramViewport,
  HistoryIcon,
  StepBackIcon,
  StepForwardIcon,
} from "@oide/ui";

export interface HeapCameraViewProps {
  readonly snapshot: HeapSnapshot | null;
  readonly incidents: readonly PointerIncident[];
  readonly onStepBack?: () => void;
  readonly onStepForward?: () => void;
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

interface BoxLayout {
  readonly obj: HeapObjectSnapshot;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface RootLayout {
  readonly key: string;
  readonly label: string;
  readonly valueText: string;
  readonly targetObjId: number | null;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface GraphEdge {
  readonly id: string;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly label: string;
  readonly isIncident: boolean;
  readonly isRoot: boolean;
  readonly isBackEdge: boolean;
}

function formatHeapValueShort(val: HeapValue): string {
  switch (val.kind) {
    case "null":
      return "null";
    case "prim":
      return String(val.value);
    case "string": {
      const clipped = val.value.length > 18 ? `${val.value.slice(0, 17)}…` : val.value;
      return `"${clipped}"`;
    }
    case "ref":
      return `→ #${val.objId}`;
  }
}

function isAdtContainer(kind: HeapObjectSnapshot["kind"]): boolean {
  return (
    kind === "nrw_queue" ||
    kind === "nrw_stack" ||
    kind === "nrw_list" ||
    kind === "nrw_binary_tree" ||
    kind === "nrw_graph"
  );
}

function computeDeterministicLayout(
  snapshot: HeapSnapshot,
  incidents: readonly PointerIncident[],
): {
  readonly roots: readonly RootLayout[];
  readonly boxes: readonly BoxLayout[];
  readonly edges: readonly GraphEdge[];
  readonly svgWidth: number;
  readonly svgHeight: number;
  readonly aliasLabelsByObjId: ReadonlyMap<number, readonly string[]>;
  readonly ghostObjIds: ReadonlySet<number>;
} {
  const byId = new Map<number, HeapObjectSnapshot>();
  for (const o of snapshot.objects) byId.set(o.objId, o);

  // Track aliasing from stack locals
  const aliasMap = new Map<number, string[]>();
  for (const frame of snapshot.stackFrames) {
    for (const local of frame.locals) {
      if (local.value.kind === "ref") {
        const list = aliasMap.get(local.value.objId) ?? [];
        const lbl = snapshot.stackFrames.length > 1 ? `${frame.methodName}.${local.name}` : local.name;
        if (!list.includes(lbl)) list.push(lbl);
        aliasMap.set(local.value.objId, list);
      }
    }
  }

  // Track ghost objects and incident edges
  const ghostObjIds = new Set<number>();
  const incidentEdgeKeys = new Set<string>();
  for (const obj of snapshot.objects) {
    if (!obj.reachable || obj.tombstone) ghostObjIds.add(obj.objId);
  }
  for (const inc of incidents) {
    if (inc.kind === "ORPHANED_SUBCHAIN") {
      for (const id of inc.affectedObjectIds) ghostObjIds.add(id);
    }
    if (inc.affectedEdges) {
      for (const e of inc.affectedEdges) {
        incidentEdgeKeys.add(`${e.fromObjId}:${e.fieldName}:${e.toObjId}`);
      }
    }
  }

  // 1. Left column: Stack root badges
  const roots: RootLayout[] = [];
  const rootWidth = 156;
  const rootHeight = 32;
  let rootY = 24;
  for (const frame of snapshot.stackFrames) {
    for (const local of frame.locals) {
      const label =
        snapshot.stackFrames.length > 1 ? `${frame.methodName}.${local.name}` : local.name;
      roots.push({
        key: `${frame.depth}:${local.reg}:${local.name}`,
        label,
        valueText: formatHeapValueShort(local.value),
        targetObjId: local.value.kind === "ref" ? local.value.objId : null,
        x: 18,
        y: rootY,
        width: rootWidth,
        height: rootHeight,
      });
      rootY += rootHeight + 10;
    }
  }

  // 2. Deterministic placement of Heap Objects
  const placed = new Set<number>();
  const boxes: BoxLayout[] = [];
  const boxById = new Map<number, BoxLayout>();

  const BOX_W = 176;
  const H_GAP = 42;
  const V_GAP = 32;
  const START_X = 230;

  const measureBoxHeight = (obj: HeapObjectSnapshot): number => {
    const rows =
      obj.kind === "array_1d"
        ? 1
        : Math.max(1, Math.min(obj.fields.length, 6));
    const extraAdt = obj.adtSummary ? 18 : 0;
    return 32 + rows * 18 + extraAdt + 8;
  };

  const placeBox = (obj: HeapObjectSnapshot, x: number, y: number): BoxLayout => {
    const height = measureBoxHeight(obj);
    const box: BoxLayout = { obj, x, y, width: BOX_W, height };
    placed.add(obj.objId);
    boxes.push(box);
    boxById.set(obj.objId, box);
    return box;
  };

  let curY = 24;

  // 2a. Place linear ADT containers (Queue, Stack, List) + their linked chains horizontally
  for (const obj of snapshot.objects) {
    if (placed.has(obj.objId)) continue;
    if (obj.kind === "nrw_queue" || obj.kind === "nrw_stack" || obj.kind === "nrw_list") {
      const containerBox = placeBox(obj, START_X, curY);
      let chainX = START_X + BOX_W + H_GAP;
      let maxRowH = containerBox.height;

      const startField = obj.fields.find(
        (f) => (f.name === "head" || f.name === "first") && f.value.kind === "ref",
      );
      let nextId = startField?.value.kind === "ref" ? startField.value.objId : 0;
      let guard = 0;

      while (nextId > 0 && !placed.has(nextId) && guard < 24) {
        const nodeObj = byId.get(nextId);
        if (!nodeObj) break;
        const nb = placeBox(nodeObj, chainX, curY);
        maxRowH = Math.max(maxRowH, nb.height);
        chainX += BOX_W + H_GAP;
        const nf = nodeObj.fields.find(
          (f) => (f.name === "next" || f.name === "nextNode") && f.value.kind === "ref",
        );
        nextId = nf?.value.kind === "ref" ? nf.value.objId : 0;
        guard++;
      }

      curY += maxRowH + V_GAP;
    }
  }

  // 2b. Place BinaryTree / BinarySearchTree hierarchies in a deterministic tree layout
  const treeRoots = snapshot.objects.filter(
    (o) => !placed.has(o.objId) && o.kind === "nrw_binary_tree" && o.reachable,
  );
  if (treeRoots.length > 0) {
    // Only pick top-level trees (not referenced as left/right child of another BTNode)
    const childTreeIds = new Set<number>();
    for (const o of snapshot.objects) {
      for (const f of o.fields) {
        if ((f.name === "left" || f.name === "right") && f.value.kind === "ref") {
          childTreeIds.add(f.value.objId);
        }
      }
    }
    const topTrees = treeRoots.filter((t) => !childTreeIds.has(t.objId));
    for (const rootTree of topTrees) {
      if (placed.has(rootTree.objId)) continue;
      let maxTreeY = curY;
      const placeTreeRec = (treeObj: HeapObjectSnapshot, cx: number, cy: number, span: number, depth: number) => {
        if (placed.has(treeObj.objId) || depth > 5) return;
        const tb = placeBox(treeObj, cx, cy);
        maxTreeY = Math.max(maxTreeY, cy + tb.height);
        const nodeRef = treeObj.fields.find((f) => f.name === "node" && f.value.kind === "ref");
        if (!nodeRef || nodeRef.value.kind !== "ref") return;
        const btNode = byId.get(nodeRef.value.objId);
        if (!btNode || placed.has(btNode.objId)) return;
        const nbY = cy + tb.height + 20;
        const nb = placeBox(btNode, cx, nbY);
        maxTreeY = Math.max(maxTreeY, nbY + nb.height);

        const leftRef = btNode.fields.find((f) => f.name === "left" && f.value.kind === "ref");
        const rightRef = btNode.fields.find((f) => f.name === "right" && f.value.kind === "ref");
        const nextY = nbY + nb.height + 24;
        const halfSpan = Math.max(BOX_W + 20, Math.floor(span / 2));

        if (leftRef && leftRef.value.kind === "ref") {
          const lt = byId.get(leftRef.value.objId);
          if (lt && lt.fields.some((f) => f.name === "node" && f.value.kind === "ref")) {
            placeTreeRec(lt, Math.max(START_X, cx - halfSpan), nextY, halfSpan, depth + 1);
          }
        }
        if (rightRef && rightRef.value.kind === "ref") {
          const rt = byId.get(rightRef.value.objId);
          if (rt && rt.fields.some((f) => f.name === "node" && f.value.kind === "ref")) {
            placeTreeRec(rt, cx + halfSpan, nextY, halfSpan, depth + 1);
          }
        }
      };
      placeTreeRec(rootTree, START_X + 200, curY, 260, 0);
      curY = maxTreeY + V_GAP;
    }
  }

  // 2c. Place remaining linked_node chains horizontally
  for (const obj of snapshot.objects) {
    if (placed.has(obj.objId) || obj.kind !== "linked_node" || !obj.reachable) continue;
    let chainX = START_X;
    let maxRowH = 0;
    let cur: HeapObjectSnapshot | undefined = obj;
    let guard = 0;
    while (cur !== undefined && !placed.has(cur.objId) && guard < 20) {
      const b = placeBox(cur, chainX, curY);
      maxRowH = Math.max(maxRowH, b.height);
      chainX += BOX_W + H_GAP;
      const nf: HeapObjectSnapshot["fields"][number] | undefined = cur.fields.find(
        (f) => (f.name === "next" || f.name === "nextNode") && f.value.kind === "ref",
      );
      cur = nf?.value.kind === "ref" ? byId.get(nf.value.objId) : undefined;
      guard++;
    }
    curY += maxRowH + V_GAP;
  }

  // 2d. Place remaining reachable objects & arrays in a deterministic 3-column grid
  const remainingReachable = snapshot.objects.filter((o) => !placed.has(o.objId) && o.reachable);
  if (remainingReachable.length > 0) {
    const COLS = 3;
    let col = 0;
    let rowMaxH = 0;
    for (const obj of remainingReachable) {
      const b = placeBox(obj, START_X + col * (BOX_W + H_GAP), curY);
      rowMaxH = Math.max(rowMaxH, b.height);
      col++;
      if (col >= COLS) {
        col = 0;
        curY += rowMaxH + V_GAP;
        rowMaxH = 0;
      }
    }
    if (col > 0) curY += rowMaxH + V_GAP;
  }

  // 2e. Place orphaned / ghost objects in a dedicated row at the bottom
  const ghosts = snapshot.objects.filter((o) => !placed.has(o.objId));
  if (ghosts.length > 0) {
    let gx = START_X;
    let rowMaxH = 0;
    for (const obj of ghosts) {
      const b = placeBox(obj, gx, curY);
      rowMaxH = Math.max(rowMaxH, b.height);
      gx += BOX_W + H_GAP;
    }
    curY += rowMaxH + V_GAP;
  }

  // 3. Build edges (Root -> Heap + Heap -> Heap)
  const edges: GraphEdge[] = [];

  for (const r of roots) {
    if (r.targetObjId === null) continue;
    const targetBox = boxById.get(r.targetObjId);
    if (!targetBox) continue;
    edges.push({
      id: `root:${r.key}->${r.targetObjId}`,
      x1: r.x + r.width,
      y1: r.y + r.height / 2,
      x2: targetBox.x,
      y2: targetBox.y + 18,
      label: "",
      isIncident: false,
      isRoot: true,
      isBackEdge: false,
    });
  }

  for (const box of boxes) {
    const obj = box.obj;
    obj.fields.forEach((f, idx) => {
      if (f.value.kind !== "ref") return;
      const targetBox = boxById.get(f.value.objId);
      if (!targetBox) return;
      const edgeKey = `${obj.objId}:${f.name}:${f.value.objId}`;
      const isIncident = incidentEdgeKeys.has(edgeKey);
      const isBackEdge = targetBox.x <= box.x && Math.abs(targetBox.y - box.y) < 60;
      const yOffset = Math.min(box.height - 10, 42 + idx * 18);
      edges.push({
        id: `field:${obj.objId}:${f.name}->${f.value.objId}`,
        x1: box.x + box.width,
        y1: box.y + yOffset,
        x2: targetBox.x,
        y2: targetBox.y + 18,
        label: f.name,
        isIncident,
        isRoot: false,
        isBackEdge,
      });
    });
  }

  let maxW = 640;
  let maxH = Math.max(260, rootY + 24, curY + 24);
  for (const b of boxes) {
    maxW = Math.max(maxW, b.x + b.width + 48);
    maxH = Math.max(maxH, b.y + b.height + 48);
  }

  return {
    roots,
    boxes,
    edges,
    svgWidth: maxW,
    svgHeight: maxH,
    aliasLabelsByObjId: aliasMap,
    ghostObjIds,
  };
}

/**
 * Live-Heap & "Zeiger-Unfall-Kamera" Preact 11 pure SVG renderer inside `<DiagramViewport>`.
 * 0 `innerHTML`, 0 external CDNs, 0 local browser storage, Okabe-Ito colorblind-safe palette.
 */
export function HeapCameraView({
  snapshot,
  incidents,
  onStepBack,
  onStepForward,
  onReset,
  canStepBack = false,
  canStepForward = false,
}: HeapCameraViewProps) {
  const layout = useMemo(
    () => (snapshot ? computeDeterministicLayout(snapshot, incidents) : null),
    [snapshot, incidents],
  );

  const adtObjects = useMemo(
    () => (snapshot ? snapshot.objects.filter((o) => isAdtContainer(o.kind) && o.reachable) : []),
    [snapshot],
  );

  if (snapshot === null || layout === null) {
    return (
      <div style={{ padding: "12px", fontSize: "13px", color: "var(--oide-fg-muted)" }}>
        Klicke oben auf <strong>Debug</strong>, um die{" "}
        <strong>Zeiger-Unfall-Kamera</strong> mit Live-Heap, NRW-ADT-Karten und Rückblende zu starten.
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "10px", height: "100%", minHeight: 0 }}>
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
        }}
      >
        <button
          type="button"
          class="oide-btn oide-btn--compact"
          onClick={onStepBack}
          disabled={!canStepBack || onStepBack === undefined}
        >
          <StepBackIcon size={13} />
          <span>Rückblende</span>
        </button>
        <button
          type="button"
          class="oide-btn oide-btn--compact"
          onClick={onStepForward}
          disabled={!canStepForward || onStepForward === undefined}
        >
          <StepForwardIcon size={13} />
          <span>+1 Step</span>
        </button>
        {onReset !== undefined ? (
          <button type="button" class="oide-btn oide-btn--compact" onClick={onReset}>
            <HistoryIcon size={13} />
            <span>Neu starten</span>
          </button>
        ) : null}
        <span style={{ fontSize: "12px", color: "var(--oide-fg-muted)", marginLeft: "auto", whiteSpace: "nowrap" }}>
          Schritt <strong style={{ color: "var(--oide-fg)" }}>{snapshot.stepIndex.toLocaleString("de-DE")}</strong> ·{" "}
          <code>{snapshot.methodName}</code> · {snapshot.objects.length} Objekt(e)
          {snapshot.truncated ? " (gekürzt)" : ""}
        </span>
      </div>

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
                  <div style={{ fontSize: "12.5px", marginTop: "2px" }}>{inc.messageDe}</div>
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
          {adtObjects.map((adt) => (
            <div
              key={`adt-${adt.objId}`}
              style={{
                padding: "8px 10px",
                borderRadius: "6px",
                border: `1px solid ${COLOR_GREEN}`,
                background: "var(--oide-surface-raised)",
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 700, fontSize: "0.84rem" }}>
                <span style={{ color: COLOR_GREEN }}>{adt.className}</span>
                <span style={{ opacity: 0.7 }}>#{adt.objId}</span>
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
          ))}
        </div>
      ) : null}

      {/* Pure SVG Object & Pointer Graph inside DiagramViewport */}
      <div style={{ flex: 1, minHeight: "220px", border: "1px solid var(--oide-border)", borderRadius: "6px", overflow: "hidden" }}>
        <DiagramViewport ariaLabel="Zeiger-Unfall-Kamera Heap-Diagramm">
          <svg
            width={layout.svgWidth}
            height={layout.svgHeight}
            viewBox={`0 0 ${layout.svgWidth} ${layout.svgHeight}`}
            role="img"
            aria-label="Live-Heap Objekt- und Zeigergraph"
          >
            <defs>
              <marker
                id="oide-arrow-blue"
                viewBox="0 0 10 10"
                refX="9"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" fill={COLOR_BLUE} />
              </marker>
              <marker
                id="oide-arrow-red"
                viewBox="0 0 10 10"
                refX="9"
                refY="5"
                markerWidth="7"
                markerHeight="7"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" fill={COLOR_VERMILION} />
              </marker>
            </defs>

            {/* Section Headers */}
            <text x={18} y={14} fontSize="11" fontWeight="700" fill={COLOR_BLUE}>
              STACK (Variablen)
            </text>
            <text x={230} y={14} fontSize="11" fontWeight="700" fill={COLOR_GREEN}>
              HEAP (Objekte &amp; Zeiger)
            </text>

            {/* Edges */}
            {layout.edges.map((e) => {
              const stroke = e.isIncident ? COLOR_VERMILION : e.isRoot ? COLOR_BLUE : COLOR_SKY;
              const marker = e.isIncident ? "url(#oide-arrow-red)" : "url(#oide-arrow-blue)";
              const strokeWidth = e.isIncident ? 2.5 : 1.6;
              let d: string;
              if (e.isBackEdge) {
                const midX = (e.x1 + e.x2) / 2;
                const arcY = Math.min(e.y1, e.y2) - 38;
                d = `M ${e.x1} ${e.y1} Q ${midX} ${arcY}, ${e.x2} ${e.y2}`;
              } else {
                const cx1 = e.x1 + Math.max(24, (e.x2 - e.x1) * 0.45);
                const cx2 = e.x2 - Math.max(24, (e.x2 - e.x1) * 0.45);
                d = `M ${e.x1} ${e.y1} C ${cx1} ${e.y1}, ${cx2} ${e.y2}, ${e.x2} ${e.y2}`;
              }
              return (
                <g key={e.id}>
                  <path
                    d={d}
                    fill="none"
                    stroke={stroke}
                    strokeWidth={strokeWidth}
                    strokeDasharray={e.isIncident ? "5 3" : undefined}
                    markerEnd={marker}
                  />
                  {e.label ? (
                    <text
                      x={(e.x1 + e.x2) / 2}
                      y={e.isBackEdge ? Math.min(e.y1, e.y2) - 24 : (e.y1 + e.y2) / 2 - 4}
                      fontSize="10"
                      fontWeight={e.isIncident ? "700" : "500"}
                      fill={e.isIncident ? COLOR_VERMILION : "currentColor"}
                      textAnchor="middle"
                    >
                      {e.label}
                    </text>
                  ) : null}
                </g>
              );
            })}

            {/* Stack Root Badges */}
            {layout.roots.map((r) => (
              <g key={r.key} transform={`translate(${r.x}, ${r.y})`}>
                <rect
                  width={r.width}
                  height={r.height}
                  rx="6"
                  fill="var(--oide-surface-raised, #f8fafc)"
                  stroke={COLOR_BLUE}
                  strokeWidth="1.5"
                />
                <text x={8} y={14} fontSize="11" fontWeight="700" fill="currentColor">
                  {r.label}
                </text>
                <text x={8} y={26} fontSize="10" fill={COLOR_BLUE}>
                  {r.valueText}
                </text>
              </g>
            ))}

            {/* Heap Object Boxes */}
            {layout.boxes.map((b) => {
              const isGhost = layout.ghostObjIds.has(b.obj.objId);
              const aliases = layout.aliasLabelsByObjId.get(b.obj.objId);
              const isAliased = aliases !== undefined && aliases.length >= 2;
              const borderColor = isGhost
                ? COLOR_VERMILION
                : isAliased
                  ? COLOR_ORANGE
                  : isAdtContainer(b.obj.kind)
                    ? COLOR_GREEN
                    : COLOR_BLUE;

              return (
                <g key={`obj-${b.obj.objId}`} transform={`translate(${b.x}, ${b.y})`}>
                  <rect
                    width={b.width}
                    height={b.height}
                    rx="7"
                    fill={isGhost ? "rgba(213, 94, 0, 0.08)" : "var(--oide-surface, #ffffff)"}
                    stroke={borderColor}
                    strokeWidth={isGhost || isAliased ? "2" : "1.5"}
                    strokeDasharray={isGhost ? "6 4" : undefined}
                  />
                  {/* Header bar */}
                  <rect
                    width={b.width}
                    height={24}
                    rx="6"
                    fill={borderColor}
                    fillOpacity="0.16"
                  />
                  <text x={8} y={16} fontSize="11" fontWeight="700" fill="currentColor">
                    {b.obj.className} #{b.obj.objId}
                  </text>
                  {isGhost ? (
                    <text x={b.width - 8} y={16} fontSize="10" fontWeight="700" fill={COLOR_VERMILION} textAnchor="end">
                      Verwaist
                    </text>
                  ) : isAliased ? (
                    <text x={b.width - 8} y={16} fontSize="9.5" fontWeight="700" fill={COLOR_PURPLE} textAnchor="end">
                      Alias ({aliases.length})
                    </text>
                  ) : null}

                  {/* ADT Summary row */}
                  {b.obj.adtSummary ? (
                    <text x={8} y={38} fontSize="10" fill={COLOR_GREEN} fontWeight="600">
                      {b.obj.adtSummary.length > 26
                        ? `${b.obj.adtSummary.slice(0, 25)}…`
                        : b.obj.adtSummary}
                    </text>
                  ) : null}

                  {/* Fields or Array Preview */}
                  {b.obj.kind === "array_1d" ? (
                    <text x={8} y={b.obj.adtSummary ? 56 : 42} fontSize="10.5" fill="currentColor">
                      length = {b.obj.arrayLength ?? 0}
                    </text>
                  ) : b.obj.fields.length === 0 ? (
                    <text x={8} y={b.obj.adtSummary ? 56 : 42} fontSize="10" opacity="0.65" fill="currentColor">
                      (keine Felder)
                    </text>
                  ) : (
                    b.obj.fields.slice(0, 6).map((f, idx) => {
                      const rowY = (b.obj.adtSummary ? 56 : 42) + idx * 18;
                      return (
                        <text key={`${b.obj.objId}-${f.name}`} x={8} y={rowY} fontSize="10.5" fill="currentColor">
                          {f.name}: {formatHeapValueShort(f.value)}
                        </text>
                      );
                    })
                  )}
                </g>
              );
            })}
          </svg>
        </DiagramViewport>
      </div>
    </div>
  );
}
