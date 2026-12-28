/**
 * Pure deterministic SVG layout, curved edge routing, and label collision solver
 * for the Live-Heap & "Zeiger-Unfall-Kamera" view.
 *
 * Clean-room MIT implementation. Zero DOM APIs, zero Preact imports, zero runtime deps.
 */

import {
  formatPrimitiveValue,
  type HeapObjectSnapshot,
  type HeapSnapshot,
  type HeapValue,
  type PointerIncident,
} from "@oide/java-engine/inspector";

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface HeapLayoutOptions {
  /** Minimum object box width in SVG units. @default 196 */
  readonly minBoxWidth?: number;
  /** Maximum object box width in SVG units. @default 300 */
  readonly maxBoxWidth?: number;
  /** Horizontal gap between adjacent boxes in a row. @default 96 */
  readonly horizontalGap?: number;
  /** Minimum vertical gap between rows. @default 72 */
  readonly verticalGap?: number;
  /** Outer canvas padding. @default 28 */
  readonly padding?: number;
}

export interface HeapFieldRowLayout {
  readonly name: string;
  readonly valueText: string;
  readonly fullText: string;
  readonly displayText: string;
  readonly baselineY: number;
  readonly anchorY: number;
}

export interface HeapBoxLayout {
  readonly obj: HeapObjectSnapshot;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly headerHeight: number;
  readonly headerTitle: string;
  readonly badgeText: string | null;
  readonly adtSummaryText: string | null;
  readonly adtSummaryBaselineY: number | null;
  readonly fieldRows: readonly HeapFieldRowLayout[];
  readonly emptyOrArrayText: string | null;
  readonly emptyOrArrayBaselineY: number | null;
}

export interface HeapRootLayout {
  readonly key: string;
  readonly label: string;
  readonly displayLabel: string;
  readonly valueText: string;
  readonly targetObjId: number | null;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type HeapEdgeKind =
  | "root"
  | "adjacent"
  | "skip"
  | "back"
  | "self"
  | "cross";

export interface HeapEdgeLabelLayout {
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly textX: number;
  readonly textY: number;
}

export interface HeapEdgeLayout {
  readonly id: string;
  readonly fromObjId: number | null;
  readonly toObjId: number;
  readonly fieldName: string;
  readonly kind: HeapEdgeKind;
  readonly startX: number;
  readonly startY: number;
  readonly endX: number;
  readonly endY: number;
  readonly pathD: string;
  readonly label: HeapEdgeLabelLayout | null;
  readonly isIncident: boolean;
  readonly isRoot: boolean;
  readonly isBackEdge: boolean;
  readonly isSelfLoop: boolean;
}

export interface HeapDiagramLayout {
  readonly roots: readonly HeapRootLayout[];
  readonly boxes: readonly HeapBoxLayout[];
  readonly edges: readonly HeapEdgeLayout[];
  readonly svgWidth: number;
  readonly svgHeight: number;
  readonly stackHeaderX: number;
  readonly heapHeaderX: number;
  readonly headerY: number;
  readonly aliasLabelsByObjId: ReadonlyMap<number, readonly string[]>;
  readonly ghostObjIds: ReadonlySet<number>;
}

// ---------------------------------------------------------------------------
// Formatting & Classification Helpers
// ---------------------------------------------------------------------------

export function formatHeapValueShort(val: HeapValue): string {
  switch (val.kind) {
    case "null":
      return "null";
    case "prim":
      return formatPrimitiveValue(val);
    case "string": {
      const clipped = val.value.length > 18 ? `${val.value.slice(0, 17)}…` : val.value;
      return `"${clipped}"`;
    }
    case "ref":
      return val.wrapped === undefined ? `→ #${val.objId}` : `${val.wrapped.text} → #${val.objId}`;
  }
}

export function isAdtContainer(kind: HeapObjectSnapshot["kind"]): boolean {
  return (
    kind === "nrw_queue" ||
    kind === "nrw_stack" ||
    kind === "nrw_list" ||
    kind === "nrw_binary_tree" ||
    kind === "nrw_graph"
  );
}

// ---------------------------------------------------------------------------
// Geometry & Text Measurement Helpers
// ---------------------------------------------------------------------------

const HEADER_HEIGHT = 26;
const FIELD_ROW_HEIGHT = 19;
const ADT_SUMMARY_HEIGHT = 18;
const MAX_VISIBLE_FIELDS = 6;
const LABEL_PILL_HEIGHT = 20;
const LABEL_PILL_PAD_X = 7;
const LABEL_OBSTACLE_MARGIN = 4;
const LANE_SPACING = 28;
const LANE_BASE_OFFSET = 26;

function fmt(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

/**
 * Conservative text width estimation in SVG user units for system sans/mono fonts
 * across macOS, Linux (DejaVu/Liberation), and headless Chromium.
 */
function estimateTextWidth(text: string, charWidth: number): number {
  let wideCount = 0;
  let narrowCount = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "W" || ch === "M" || ch === "m" || ch === "w" || ch === "→" || ch === "…") {
      wideCount += 1;
    } else if (ch === "i" || ch === "l" || ch === "I" || ch === "." || ch === ":" || ch === " " || ch === "1") {
      narrowCount += 1;
    }
  }
  const normalCount = text.length - wideCount - narrowCount;
  return Math.ceil(wideCount * (charWidth * 1.25) + normalCount * charWidth + narrowCount * (charWidth * 0.65));
}

function clipTextToWidth(text: string, maxPx: number, charWidth: number): string {
  if (estimateTextWidth(text, charWidth) <= maxPx) return text;
  let lo = 1;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTextWidth(`${text.slice(0, mid)}…`, charWidth) <= maxPx) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return `${text.slice(0, Math.max(1, lo))}…`;
}

export function rectsOverlap(a: Rect, b: Rect, margin = 0): boolean {
  return (
    a.x < b.x + b.width + margin &&
    a.x + a.width + margin > b.x &&
    a.y < b.y + b.height + margin &&
    a.y + a.height + margin > b.y
  );
}

function inflateRect(r: Rect, m: number): Rect {
  return {
    x: r.x - m,
    y: r.y - m,
    width: r.width + m * 2,
    height: r.height + m * 2,
  };
}

// ---------------------------------------------------------------------------
// Cubic Bezier Evaluation
// ---------------------------------------------------------------------------

interface CubicCurve {
  readonly p0: Point;
  readonly p1: Point;
  readonly p2: Point;
  readonly p3: Point;
}

function evalCubic(c: CubicCurve, t: number): Point {
  const u = 1 - t;
  const tt = t * t;
  const uu = u * u;
  const uuu = uu * u;
  const ttt = tt * t;
  return {
    x: uuu * c.p0.x + 3 * uu * t * c.p1.x + 3 * u * tt * c.p2.x + ttt * c.p3.x,
    y: uuu * c.p0.y + 3 * uu * t * c.p1.y + 3 * u * tt * c.p2.y + ttt * c.p3.y,
  };
}

function evalCubicTangent(c: CubicCurve, t: number): Point {
  const u = 1 - t;
  const dx =
    3 * u * u * (c.p1.x - c.p0.x) +
    6 * u * t * (c.p2.x - c.p1.x) +
    3 * t * t * (c.p3.x - c.p2.x);
  const dy =
    3 * u * u * (c.p1.y - c.p0.y) +
    6 * u * t * (c.p2.y - c.p1.y) +
    3 * t * t * (c.p3.y - c.p2.y);
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return { x: 1, y: 0 };
  return { x: dx / len, y: dy / len };
}

function cubicToSvgPath(c: CubicCurve): string {
  return `M ${fmt(c.p0.x)} ${fmt(c.p0.y)} C ${fmt(c.p1.x)} ${fmt(c.p1.y)}, ${fmt(c.p2.x)} ${fmt(c.p2.y)}, ${fmt(c.p3.x)} ${fmt(c.p3.y)}`;
}

// ---------------------------------------------------------------------------
// Internal Placement Structures
// ---------------------------------------------------------------------------

interface MeasuredBox {
  readonly obj: HeapObjectSnapshot;
  readonly width: number;
  readonly height: number;
  readonly headerTitle: string;
  readonly badgeText: string | null;
  readonly adtSummaryText: string | null;
  readonly fieldTexts: readonly { readonly name: string; readonly valueText: string; readonly fullText: string; readonly displayText: string }[];
  readonly emptyOrArrayText: string | null;
}

interface PlacedRowItem {
  readonly objId: number;
  readonly measured: MeasuredBox;
  x: number;
  rowIndex: number;
}

interface LayoutRow {
  readonly index: number;
  readonly items: PlacedRowItem[];
  maxHeight: number;
  y: number;
  topLaneCount: number;
  bottomLaneCount: number;
}

type BoxSide = "left" | "right" | "top" | "bottom";

interface PendingEdge {
  readonly id: string;
  readonly fromObjId: number | null;
  readonly toObjId: number;
  readonly fieldName: string;
  readonly fieldIndex: number;
  readonly kind: HeapEdgeKind;
  readonly isIncident: boolean;
  readonly isRoot: boolean;
  readonly isBackEdge: boolean;
  readonly isSelfLoop: boolean;
  readonly rootIndex: number;
  readonly laneIndex: number;
  readonly parallelIndex: number;
  readonly parallelTotal: number;
  readonly fromSide: BoxSide;
  readonly toSide: BoxSide;
}

// ---------------------------------------------------------------------------
// Label Collision Solver
// ---------------------------------------------------------------------------

const CANDIDATE_T_VALUES = [0.5, 0.42, 0.58, 0.34, 0.66, 0.25, 0.75, 0.18, 0.82] as const;

function placeEdgeLabel(
  text: string,
  curve: CubicCurve,
  kind: HeapEdgeKind,
  obstacles: readonly Rect[],
  placedLabels: Rect[],
): HeapEdgeLabelLayout {
  const width = Math.max(36, estimateTextWidth(text, 6.8) + LABEL_PILL_PAD_X * 2);
  const height = LABEL_PILL_HEIGHT;

  const isCollisionFree = (candidate: Rect): boolean => {
    if (candidate.x < 4 || candidate.y < 4) {
      return false;
    }
    for (const obs of obstacles) {
      if (rectsOverlap(candidate, obs, LABEL_OBSTACLE_MARGIN)) {
        return false;
      }
    }
    for (const placed of placedLabels) {
      if (rectsOverlap(candidate, placed, LABEL_OBSTACLE_MARGIN)) {
        return false;
      }
    }
    return true;
  };

  // Preferred normal offsets depend on edge kind
  const normalOffsets =
    kind === "skip"
      ? [0, -14, 14, -26, 26, -38]
      : kind === "back"
        ? [0, 14, -14, 26, -26, 38]
        : kind === "self"
          ? [14, 0, -14, 26, -26]
          : [0, -14, 14, -26, 26, -38, 38];

  for (const offset of normalOffsets) {
    for (const t of CANDIDATE_T_VALUES) {
      const pt = evalCubic(curve, t);
      const tan = evalCubicTangent(curve, t);
      // Perpendicular normal (pointing roughly "up" for left-to-right curves)
      const nx = -tan.y;
      const ny = tan.x;
      const cx = pt.x + nx * offset;
      const cy = pt.y + ny * offset;
      const rect: Rect = {
        x: Math.round(cx - width / 2),
        y: Math.round(cy - height / 2),
        width,
        height,
      };
      if (isCollisionFree(rect)) {
        placedLabels.push(rect);
        return {
          text,
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
          textX: rect.x + rect.width / 2,
          textY: rect.y + rect.height / 2,
        };
      }
    }
  }

  // Deterministic expanding ring fallback around curve midpoint — guarantees 0 overlaps
  const mid = evalCubic(curve, 0.5);
  const stepX = Math.max(24, Math.round(width * 0.55));
  const stepY = height + LABEL_OBSTACLE_MARGIN * 2;
  for (let ring = 1; ring <= 24; ring += 1) {
    for (let dy = -ring; dy <= ring; dy += 1) {
      for (let dx = -ring; dx <= ring; dx += 1) {
        if (Math.abs(dx) !== ring && Math.abs(dy) !== ring) continue;
        const rect: Rect = {
          x: Math.round(mid.x + dx * stepX - width / 2),
          y: Math.round(mid.y + dy * stepY - height / 2),
          width,
          height,
        };
        if (isCollisionFree(rect)) {
          placedLabels.push(rect);
          return {
            text,
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height,
            textX: rect.x + rect.width / 2,
            textY: rect.y + rect.height / 2,
          };
        }
      }
    }
  }

  // Should never be reached, but keep deterministic fallback
  const fallback: Rect = {
    x: Math.round(mid.x - width / 2),
    y: Math.round(mid.y - height / 2),
    width,
    height,
  };
  placedLabels.push(fallback);
  return {
    text,
    x: fallback.x,
    y: fallback.y,
    width: fallback.width,
    height: fallback.height,
    textX: fallback.x + fallback.width / 2,
    textY: fallback.y + fallback.height / 2,
  };
}

// ---------------------------------------------------------------------------
// Main Layout Engine
// ---------------------------------------------------------------------------

/**
 * Computes a deterministic, collision-free SVG layout for a `HeapSnapshot`
 * and optional `PointerIncident[]`.
 */
export function computeHeapLayout(
  snapshot: HeapSnapshot,
  incidents: readonly PointerIncident[] = [],
  options: HeapLayoutOptions = {},
): HeapDiagramLayout {
  const minBoxWidth = options.minBoxWidth ?? 196;
  const maxBoxWidth = options.maxBoxWidth ?? 300;
  const hGap = options.horizontalGap ?? 96;
  const vGap = options.verticalGap ?? 72;
  const padding = options.padding ?? 28;

  const byId = new Map<number, HeapObjectSnapshot>();
  for (const o of snapshot.objects) {
    byId.set(o.objId, o);
  }

  // 1. Track aliasing from stack locals & ghost/incident state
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

  const ghostObjIds = new Set<number>();
  const incidentEdgeKeys = new Set<string>();
  for (const obj of snapshot.objects) {
    if (!obj.reachable || obj.tombstone) {
      ghostObjIds.add(obj.objId);
    }
  }
  for (const inc of incidents) {
    if (inc.kind === "ORPHANED_SUBCHAIN") {
      for (const id of inc.affectedObjectIds) {
        ghostObjIds.add(id);
      }
    }
    if (inc.affectedEdges) {
      for (const e of inc.affectedEdges) {
        incidentEdgeKeys.add(`${e.fromObjId}:${e.fieldName}:${e.toObjId}`);
      }
    }
  }

  // 2. Measure stack roots
  const rawRoots: {
    readonly key: string;
    readonly label: string;
    readonly valueText: string;
    readonly targetObjId: number | null;
  }[] = [];

  for (const frame of snapshot.stackFrames) {
    for (const local of frame.locals) {
      const label = snapshot.stackFrames.length > 1 ? `${frame.methodName}.${local.name}` : local.name;
      rawRoots.push({
        key: `${frame.depth}:${local.reg}:${local.name}`,
        label,
        valueText: formatHeapValueShort(local.value),
        targetObjId: local.value.kind === "ref" ? local.value.objId : null,
      });
    }
  }

  let rootWidth = 164;
  for (const r of rawRoots) {
    const wLabel = estimateTextWidth(r.label, 7.2) + 20;
    const wVal = estimateTextWidth(r.valueText, 6.6) + 20;
    rootWidth = Math.max(rootWidth, Math.min(230, Math.max(wLabel, wVal)));
  }

  const rootHeight = 36;
  const rootGapY = 12;
  const stackHeaderX = padding;
  const hasRoots = rawRoots.length > 0;
  const heapStartX = hasRoots ? padding + rootWidth + 84 : padding;
  const headerY = padding + 6;
  const contentStartY = headerY + 24;

  const roots: HeapRootLayout[] = rawRoots.map((r, idx) => ({
    key: r.key,
    label: r.label,
    displayLabel: clipTextToWidth(r.label, rootWidth - 16, 7.2),
    valueText: r.valueText,
    targetObjId: r.targetObjId,
    x: stackHeaderX,
    y: contentStartY + idx * (rootHeight + rootGapY),
    width: rootWidth,
    height: rootHeight,
  }));

  // Handle empty heap quickly
  if (snapshot.objects.length === 0) {
    const emptyHeight = Math.max(
      200,
      roots.length > 0 ? contentStartY + roots.length * (rootHeight + rootGapY) + padding : 200,
    );
    const emptyWidth = Math.max(520, heapStartX + 240);
    return {
      roots,
      boxes: [],
      edges: [],
      svgWidth: emptyWidth,
      svgHeight: emptyHeight,
      stackHeaderX,
      heapHeaderX: heapStartX,
      headerY,
      aliasLabelsByObjId: aliasMap,
      ghostObjIds,
    };
  }

  // 3. Measure every heap object box dynamically so no header, badge, or field clips
  const measuredById = new Map<number, MeasuredBox>();
  for (const obj of snapshot.objects) {
    const isGhost = ghostObjIds.has(obj.objId);
    const aliases = aliasMap.get(obj.objId);
    const isAliased = aliases !== undefined && aliases.length >= 2;
    const badgeText = isGhost ? "Verwaist" : isAliased ? `Alias (${aliases.length})` : null;
    const headerTitle = `${obj.className} #${obj.objId}`;

    const titleW = estimateTextWidth(headerTitle, 7.4);
    const badgeW = badgeText ? estimateTextWidth(badgeText, 7.0) + 18 : 0;
    let neededWidth = titleW + badgeW + 22;

    const adtSummaryText = obj.adtSummary
      ? clipTextToWidth(obj.adtSummary, maxBoxWidth - 18, 6.6)
      : null;
    if (adtSummaryText) {
      neededWidth = Math.max(neededWidth, estimateTextWidth(adtSummaryText, 6.6) + 20);
    }

    const visibleFields = obj.kind === "array_1d" ? [] : obj.fields.slice(0, MAX_VISIBLE_FIELDS);
    const rawFieldTexts = visibleFields.map((f) => {
      const valueText = formatHeapValueShort(f.value);
      const fullText = `${f.name}: ${valueText}`;
      return { name: f.name, valueText, fullText };
    });

    for (const ft of rawFieldTexts) {
      neededWidth = Math.max(neededWidth, estimateTextWidth(ft.fullText, 6.8) + 20);
    }

    const emptyOrArrayText =
      obj.kind === "array_1d"
        ? `length = ${obj.arrayLength ?? 0}`
        : obj.fields.length === 0
          ? "(keine Felder)"
          : null;
    if (emptyOrArrayText) {
      neededWidth = Math.max(neededWidth, estimateTextWidth(emptyOrArrayText, 6.8) + 20);
    }

    const width = Math.max(minBoxWidth, Math.min(maxBoxWidth, Math.ceil(neededWidth)));
    const innerTextMaxW = width - 18;
    const fieldTexts = rawFieldTexts.map((ft) => ({
      ...ft,
      displayText: clipTextToWidth(ft.fullText, innerTextMaxW, 6.8),
    }));

    const rowsCount = obj.kind === "array_1d" ? 1 : Math.max(1, visibleFields.length);
    const extraAdt = adtSummaryText ? ADT_SUMMARY_HEIGHT : 0;
    const height = HEADER_HEIGHT + extraAdt + rowsCount * FIELD_ROW_HEIGHT + 12;

    measuredById.set(obj.objId, {
      obj,
      width,
      height,
      headerTitle,
      badgeText,
      adtSummaryText,
      fieldTexts,
      emptyOrArrayText,
    });
  }

  // 4. Pass 1: Assign objects to logical rows and horizontal X coordinates
  const placed = new Set<number>();
  const rows: LayoutRow[] = [];
  const itemByObjId = new Map<number, PlacedRowItem>();

  const createRow = (): LayoutRow => {
    const row: LayoutRow = {
      index: rows.length,
      items: [],
      maxHeight: 0,
      y: 0,
      topLaneCount: 0,
      bottomLaneCount: 0,
    };
    rows.push(row);
    return row;
  };

  const addItemToRow = (row: LayoutRow, objId: number, x: number): PlacedRowItem | null => {
    const measured = measuredById.get(objId);
    if (!measured || placed.has(objId)) return null;
    placed.add(objId);
    const item: PlacedRowItem = {
      objId,
      measured,
      x,
      rowIndex: row.index,
    };
    row.items.push(item);
    row.maxHeight = Math.max(row.maxHeight, measured.height);
    itemByObjId.set(objId, item);
    return item;
  };

  // 4a. Linear ADT containers (Queue, Stack, List) + their linked chains horizontally
  for (const obj of snapshot.objects) {
    if (placed.has(obj.objId)) continue;
    if (obj.kind === "nrw_queue" || obj.kind === "nrw_stack" || obj.kind === "nrw_list") {
      const row = createRow();
      const containerItem = addItemToRow(row, obj.objId, heapStartX);
      if (!containerItem) continue;

      let chainX = containerItem.x + containerItem.measured.width + hGap;
      const startField = obj.fields.find(
        (f) => (f.name === "head" || f.name === "first" || f.name === "front") && f.value.kind === "ref",
      );
      let nextId = startField?.value.kind === "ref" ? startField.value.objId : 0;
      let guard = 0;

      while (nextId > 0 && !placed.has(nextId) && guard < 32) {
        const nodeObj = byId.get(nextId);
        if (!nodeObj) break;
        const nb = addItemToRow(row, nodeObj.objId, chainX);
        if (!nb) break;
        chainX += nb.measured.width + hGap;
        const nf = nodeObj.fields.find(
          (f) => (f.name === "next" || f.name === "nextNode") && f.value.kind === "ref",
        );
        nextId = nf?.value.kind === "ref" ? nf.value.objId : 0;
        guard += 1;
      }
    }
  }

  // 4b. BinaryTree / BinarySearchTree hierarchies with guaranteed non-overlapping subtree widths
  const treeRoots = snapshot.objects.filter(
    (o) => !placed.has(o.objId) && o.kind === "nrw_binary_tree" && o.reachable,
  );
  if (treeRoots.length > 0) {
    const childTreeIds = new Set<number>();
    for (const o of snapshot.objects) {
      for (const f of o.fields) {
        if ((f.name === "left" || f.name === "right") && f.value.kind === "ref") {
          childTreeIds.add(f.value.objId);
        }
      }
    }
    const topTrees = treeRoots.filter((t) => !childTreeIds.has(t.objId));

    interface TreeLayoutNode {
      readonly treeObj: HeapObjectSnapshot;
      readonly btNode: HeapObjectSnapshot | null;
      readonly left: TreeLayoutNode | null;
      readonly right: TreeLayoutNode | null;
      readonly selfWidth: number;
      readonly subtreeWidth: number;
    }

    const visitedTree = new Set<number>();
    const buildTreeModel = (treeObj: HeapObjectSnapshot, depth: number): TreeLayoutNode | null => {
      if (placed.has(treeObj.objId) || visitedTree.has(treeObj.objId) || depth > 6) return null;
      visitedTree.add(treeObj.objId);
      const tm = measuredById.get(treeObj.objId)!;

      const nodeRef = treeObj.fields.find((f) => f.name === "node" && f.value.kind === "ref");
      const btNode =
        nodeRef && nodeRef.value.kind === "ref"
          ? byId.get(nodeRef.value.objId) ?? null
          : null;
      const bm = btNode && !placed.has(btNode.objId) ? measuredById.get(btNode.objId) ?? null : null;
      const validBtNode = bm ? btNode : null;

      let leftChild: TreeLayoutNode | null = null;
      let rightChild: TreeLayoutNode | null = null;

      if (validBtNode) {
        const leftRef = validBtNode.fields.find((f) => f.name === "left" && f.value.kind === "ref");
        const rightRef = validBtNode.fields.find((f) => f.name === "right" && f.value.kind === "ref");
        if (leftRef && leftRef.value.kind === "ref") {
          const lt = byId.get(leftRef.value.objId);
          if (lt && lt.fields.some((f) => f.name === "node" && f.value.kind === "ref")) {
            leftChild = buildTreeModel(lt, depth + 1);
          }
        }
        if (rightRef && rightRef.value.kind === "ref") {
          const rt = byId.get(rightRef.value.objId);
          if (rt && rt.fields.some((f) => f.name === "node" && f.value.kind === "ref")) {
            rightChild = buildTreeModel(rt, depth + 1);
          }
        }
      }

      const selfWidth = Math.max(tm.width, bm?.width ?? 0);
      const childrenWidth =
        leftChild && rightChild
          ? leftChild.subtreeWidth + hGap + rightChild.subtreeWidth
          : leftChild
            ? leftChild.subtreeWidth
            : rightChild
              ? rightChild.subtreeWidth
              : 0;
      const subtreeWidth = Math.max(selfWidth, childrenWidth);

      return {
        treeObj,
        btNode: validBtNode,
        left: leftChild,
        right: rightChild,
        selfWidth,
        subtreeWidth,
      };
    };

    for (const rootTree of topTrees) {
      const model = buildTreeModel(rootTree, 0);
      if (!model) continue;

      const levelRows = new Map<number, LayoutRow>();
      const getLevelRow = (level: number): LayoutRow => {
        let r = levelRows.get(level);
        if (!r) {
          r = createRow();
          levelRows.set(level, r);
        }
        return r;
      };

      const placeTreeModel = (node: TreeLayoutNode, leftX: number, depth: number): void => {
        const centerX = leftX + node.subtreeWidth / 2;
        const treeRow = getLevelRow(depth * 2);
        const tm = measuredById.get(node.treeObj.objId)!;
        addItemToRow(treeRow, node.treeObj.objId, Math.round(centerX - tm.width / 2));

        if (node.btNode) {
          const btRow = getLevelRow(depth * 2 + 1);
          const bm = measuredById.get(node.btNode.objId)!;
          addItemToRow(btRow, node.btNode.objId, Math.round(centerX - bm.width / 2));
        }

        if (node.left && node.right) {
          const totalChildrenW = node.left.subtreeWidth + hGap + node.right.subtreeWidth;
          const startX = centerX - totalChildrenW / 2;
          placeTreeModel(node.left, startX, depth + 1);
          placeTreeModel(node.right, startX + node.left.subtreeWidth + hGap, depth + 1);
        } else if (node.left) {
          placeTreeModel(node.left, leftX, depth + 1);
        } else if (node.right) {
          placeTreeModel(node.right, leftX + node.subtreeWidth - node.right.subtreeWidth, depth + 1);
        }
      };

      placeTreeModel(model, heapStartX, 0);
    }
  }

  // 4c. Remaining reachable linked_node chains horizontally
  for (const obj of snapshot.objects) {
    if (placed.has(obj.objId) || obj.kind !== "linked_node" || !obj.reachable) continue;
    const row = createRow();
    let chainX = heapStartX;
    let cur: HeapObjectSnapshot | undefined = obj;
    let guard = 0;
    while (cur !== undefined && !placed.has(cur.objId) && guard < 24) {
      const nb = addItemToRow(row, cur.objId, chainX);
      if (!nb) break;
      chainX += nb.measured.width + hGap;
      const nf: HeapObjectSnapshot["fields"][number] | undefined = cur.fields.find(
        (f) => (f.name === "next" || f.name === "nextNode") && f.value.kind === "ref",
      );
      cur = nf?.value.kind === "ref" ? byId.get(nf.value.objId) : undefined;
      guard += 1;
    }
  }

  // 4d. Remaining reachable objects & arrays in a deterministic 3-column grid
  const remainingReachable = snapshot.objects.filter((o) => !placed.has(o.objId) && o.reachable);
  if (remainingReachable.length > 0) {
    const COLS = 3;
    let row: LayoutRow | null = null;
    let col = 0;
    let cursorX = heapStartX;
    for (const obj of remainingReachable) {
      if (row === null || col >= COLS) {
        row = createRow();
        col = 0;
        cursorX = heapStartX;
      }
      const item = addItemToRow(row, obj.objId, cursorX);
      if (item) {
        cursorX += item.measured.width + hGap;
        col += 1;
      }
    }
  }

  // 4e. Orphaned / ghost objects in dedicated row(s) at the bottom (max 4 per row)
  const ghosts = snapshot.objects.filter((o) => !placed.has(o.objId));
  if (ghosts.length > 0) {
    const GHOST_COLS = 4;
    let row: LayoutRow | null = null;
    let col = 0;
    let cursorX = heapStartX;
    for (const obj of ghosts) {
      if (row === null || col >= GHOST_COLS) {
        row = createRow();
        col = 0;
        cursorX = heapStartX;
      }
      const item = addItemToRow(row, obj.objId, cursorX);
      if (item) {
        cursorX += item.measured.width + hGap;
        col += 1;
      }
    }
  }

  // Sort items within each row by x for deterministic neighbor checks
  for (const row of rows) {
    row.items.sort((a, b) => a.x - b.x);
  }

  // 5. Classify edges and allocate per-row routing lanes BEFORE finalizing row Ys
  const pendingEdges: PendingEdge[] = [];

  // Count parallel edges per directed pair (fromObjId -> toObjId)
  const directedPairTotals = new Map<string, number>();
  const directedPairSeen = new Map<string, number>();
  for (const item of itemByObjId.values()) {
    const obj = item.measured.obj;
    obj.fields.forEach((f) => {
      if (f.value.kind !== "ref" || !itemByObjId.has(f.value.objId)) return;
      const key = `${obj.objId}->${f.value.objId}`;
      directedPairTotals.set(key, (directedPairTotals.get(key) ?? 0) + 1);
    });
  }

  // Root -> Heap edges
  roots.forEach((r, rootIdx) => {
    if (r.targetObjId === null) return;
    const targetItem = itemByObjId.get(r.targetObjId);
    if (!targetItem) return;
    const targetRow = rows[targetItem.rowIndex]!;
    const isFirstInRow = targetRow.items[0]?.objId === targetItem.objId;
    const laneIndex = isFirstInRow ? 0 : targetRow.topLaneCount++;
    pendingEdges.push({
      id: `root:${r.key}->${r.targetObjId}`,
      fromObjId: null,
      toObjId: r.targetObjId,
      fieldName: "",
      fieldIndex: -1,
      kind: isFirstInRow ? "root" : "skip",
      isIncident: false,
      isRoot: true,
      isBackEdge: false,
      isSelfLoop: false,
      rootIndex: rootIdx,
      laneIndex,
      parallelIndex: 0,
      parallelTotal: 1,
      fromSide: "right",
      toSide: isFirstInRow ? "left" : "top",
    });
  });

  // Heap -> Heap field edges
  for (const row of rows) {
    for (const item of row.items) {
      const obj = item.measured.obj;
      const visibleFields = obj.kind === "array_1d" ? [] : obj.fields.slice(0, MAX_VISIBLE_FIELDS);
      visibleFields.forEach((f, idx) => {
        if (f.value.kind !== "ref") return;
        const targetItem = itemByObjId.get(f.value.objId);
        if (!targetItem) return;

        const edgeKey = `${obj.objId}:${f.name}:${f.value.objId}`;
        const isIncident = incidentEdgeKeys.has(edgeKey);
        const pairKey = `${obj.objId}->${f.value.objId}`;
        const parallelIdx = directedPairSeen.get(pairKey) ?? 0;
        directedPairSeen.set(pairKey, parallelIdx + 1);
        const parallelTotal = directedPairTotals.get(pairKey) ?? 1;

        if (obj.objId === targetItem.objId) {
          // Self-loop — reserve top clearance on this row so the arc never clips or hits the row above
          row.topLaneCount = Math.max(row.topLaneCount, parallelIdx + 1);
          pendingEdges.push({
            id: `field:${obj.objId}:${f.name}->${f.value.objId}`,
            fromObjId: obj.objId,
            toObjId: f.value.objId,
            fieldName: f.name,
            fieldIndex: idx,
            kind: "self",
            isIncident,
            isRoot: false,
            isBackEdge: true,
            isSelfLoop: true,
            rootIndex: -1,
            laneIndex: parallelIdx,
            parallelIndex: parallelIdx,
            parallelTotal,
            fromSide: "right",
            toSide: "top",
          });
          return;
        }

        if (item.rowIndex === targetItem.rowIndex) {
          const fromPos = row.items.findIndex((it) => it.objId === item.objId);
          const toPos = row.items.findIndex((it) => it.objId === targetItem.objId);

          if (toPos === fromPos + 1) {
            // Immediate right neighbor on same row
            pendingEdges.push({
              id: `field:${obj.objId}:${f.name}->${f.value.objId}`,
              fromObjId: obj.objId,
              toObjId: f.value.objId,
              fieldName: f.name,
              fieldIndex: idx,
              kind: "adjacent",
              isIncident,
              isRoot: false,
              isBackEdge: false,
              isSelfLoop: false,
              rootIndex: -1,
              laneIndex: 0,
              parallelIndex: parallelIdx,
              parallelTotal,
              fromSide: "right",
              toSide: "left",
            });
          } else if (toPos > fromPos + 1) {
            // Forward skip-edge over intermediate boxes -> dedicated top lane
            const laneIndex = row.topLaneCount;
            row.topLaneCount += 1;
            pendingEdges.push({
              id: `field:${obj.objId}:${f.name}->${f.value.objId}`,
              fromObjId: obj.objId,
              toObjId: f.value.objId,
              fieldName: f.name,
              fieldIndex: idx,
              kind: "skip",
              isIncident,
              isRoot: false,
              isBackEdge: false,
              isSelfLoop: false,
              rootIndex: -1,
              laneIndex,
              parallelIndex: parallelIdx,
              parallelTotal,
              fromSide: "top",
              toSide: "top",
            });
          } else {
            // Backward edge (toPos < fromPos, e.g., ListNode.prev or cycle) -> dedicated bottom lane
            const laneIndex = row.bottomLaneCount;
            row.bottomLaneCount += 1;
            pendingEdges.push({
              id: `field:${obj.objId}:${f.name}->${f.value.objId}`,
              fromObjId: obj.objId,
              toObjId: f.value.objId,
              fieldName: f.name,
              fieldIndex: idx,
              kind: "back",
              isIncident,
              isRoot: false,
              isBackEdge: true,
              isSelfLoop: false,
              rootIndex: -1,
              laneIndex,
              parallelIndex: parallelIdx,
              parallelTotal,
              fromSide: "bottom",
              toSide: "bottom",
            });
          }
          return;
        }

        // Cross-row edge
        const goingDown = targetItem.rowIndex > item.rowIndex;
        pendingEdges.push({
          id: `field:${obj.objId}:${f.name}->${f.value.objId}`,
          fromObjId: obj.objId,
          toObjId: f.value.objId,
          fieldName: f.name,
          fieldIndex: idx,
          kind: "cross",
          isIncident,
          isRoot: false,
          isBackEdge: !goingDown,
          isSelfLoop: false,
          rootIndex: -1,
          laneIndex: 0,
          parallelIndex: parallelIdx,
          parallelTotal,
          fromSide: goingDown ? "bottom" : "top",
          toSide: goingDown ? "top" : "bottom",
        });
      });
    }
  }

  // 6. Pass 2: Finalize row Y coordinates with dynamic top/bottom lane clearance
  let cursorY = contentStartY;
  for (let r = 0; r < rows.length; r += 1) {
    const row = rows[r]!;
    const topClearance =
      row.topLaneCount > 0 ? LANE_BASE_OFFSET + row.topLaneCount * LANE_SPACING : 0;
    const bottomClearance =
      row.bottomLaneCount > 0 ? LANE_BASE_OFFSET + row.bottomLaneCount * LANE_SPACING : 0;

    if (r === 0) {
      row.y = cursorY + topClearance;
    } else {
      const prevRow = rows[r - 1]!;
      const prevBottomClearance =
        prevRow.bottomLaneCount > 0
          ? LANE_BASE_OFFSET + prevRow.bottomLaneCount * LANE_SPACING
          : 0;
      const requiredGap = Math.max(vGap, prevBottomClearance + topClearance + 22);
      row.y = prevRow.y + prevRow.maxHeight + requiredGap;
    }

    cursorY = row.y + row.maxHeight + bottomClearance;
  }

  // 7. Materialize final HeapBoxLayout records with exact field baselines & anchor Ys
  const boxes: HeapBoxLayout[] = [];
  const boxById = new Map<number, HeapBoxLayout>();
  for (const row of rows) {
    for (const item of row.items) {
      const m = item.measured;
      const adtSummaryBaselineY = m.adtSummaryText ? HEADER_HEIGHT + 14 : null;
      const firstFieldBaselineY = m.adtSummaryText ? HEADER_HEIGHT + ADT_SUMMARY_HEIGHT + 16 : HEADER_HEIGHT + 16;

      const fieldRows: HeapFieldRowLayout[] = m.fieldTexts.map((ft, idx) => {
        const baselineY = firstFieldBaselineY + idx * FIELD_ROW_HEIGHT;
        return {
          name: ft.name,
          valueText: ft.valueText,
          fullText: ft.fullText,
          displayText: ft.displayText,
          baselineY,
          anchorY: item.rowIndex >= 0 ? row.y + baselineY - 4 : baselineY - 4,
        };
      });

      const box: HeapBoxLayout = {
        obj: m.obj,
        x: item.x,
        y: row.y,
        width: m.width,
        height: m.height,
        headerHeight: HEADER_HEIGHT,
        headerTitle: m.headerTitle,
        badgeText: m.badgeText,
        adtSummaryText: m.adtSummaryText,
        adtSummaryBaselineY,
        fieldRows,
        emptyOrArrayText: m.emptyOrArrayText,
        emptyOrArrayBaselineY: m.emptyOrArrayText ? firstFieldBaselineY : null,
      };
      boxes.push(box);
      boxById.set(m.obj.objId, box);
    }
  }

  // 8. Distribute incoming & outgoing port slots per box side so edges never pile onto one pixel
  const incomingSideCounts = new Map<string, number>();
  const incomingSideCursor = new Map<string, number>();
  const outgoingSideCounts = new Map<string, number>();
  const outgoingSideCursor = new Map<string, number>();

  for (const pe of pendingEdges) {
    const inKey = `${pe.toObjId}:${pe.toSide}`;
    incomingSideCounts.set(inKey, (incomingSideCounts.get(inKey) ?? 0) + 1);
    if (pe.fromObjId !== null && (pe.fromSide === "top" || pe.fromSide === "bottom")) {
      const outKey = `${pe.fromObjId}:${pe.fromSide}`;
      outgoingSideCounts.set(outKey, (outgoingSideCounts.get(outKey) ?? 0) + 1);
    }
  }

  const nextPortFraction = (
    counts: Map<string, number>,
    cursors: Map<string, number>,
    key: string,
  ): number => {
    const total = counts.get(key) ?? 1;
    const idx = cursors.get(key) ?? 0;
    cursors.set(key, idx + 1);
    return (idx + 1) / (total + 1);
  };

  // Build obstacle rectangles for the label collision solver:
  // all heap boxes, all stack roots, and section headers.
  const obstacles: Rect[] = [];
  for (const b of boxes) {
    obstacles.push({ x: b.x, y: b.y, width: b.width, height: b.height });
  }
  for (const r of roots) {
    obstacles.push({ x: r.x, y: r.y, width: r.width, height: r.height });
  }
  // Protect section header text regions
  if (hasRoots) {
    obstacles.push({ x: stackHeaderX, y: headerY - 12, width: 140, height: 18 });
  }
  obstacles.push({ x: heapStartX, y: headerY - 12, width: 190, height: 18 });

  const placedLabels: Rect[] = [];
  const edges: HeapEdgeLayout[] = [];
  const curveBoundsPoints: Point[] = [];

  for (const pe of pendingEdges) {
    const targetBox = boxById.get(pe.toObjId);
    if (!targetBox) continue;

    const inKey = `${pe.toObjId}:${pe.toSide}`;
    const inFrac = nextPortFraction(incomingSideCounts, incomingSideCursor, inKey);

    // Compute target port
    let endX: number;
    let endY: number;
    if (pe.toSide === "left") {
      endX = targetBox.x;
      const usableH = Math.max(12, targetBox.height - targetBox.headerHeight - 10);
      endY = targetBox.y + targetBox.headerHeight + 4 + usableH * inFrac;
    } else if (pe.toSide === "top") {
      const marginX = 24;
      const usableW = Math.max(20, targetBox.width - marginX * 2);
      endX = targetBox.x + marginX + usableW * inFrac;
      endY = targetBox.y;
    } else if (pe.toSide === "bottom") {
      const marginX = 24;
      const usableW = Math.max(20, targetBox.width - marginX * 2);
      endX = targetBox.x + marginX + usableW * inFrac;
      endY = targetBox.y + targetBox.height;
    } else {
      endX = targetBox.x + targetBox.width;
      endY = targetBox.y + targetBox.height * inFrac;
    }

    // Compute source port & cubic Bezier curve
    let startX: number;
    let startY: number;
    let curve: CubicCurve;

    if (pe.isRoot) {
      const r = roots[pe.rootIndex]!;
      startX = r.x + r.width;
      startY = r.y + r.height / 2;

      if (pe.kind === "skip") {
        const targetItem = itemByObjId.get(pe.toObjId)!;
        const targetRow = rows[targetItem.rowIndex]!;
        const laneY = targetRow.y - (LANE_BASE_OFFSET + pe.laneIndex * LANE_SPACING);
        const gutterX = startX + 32;
        curve = {
          p0: { x: startX, y: startY },
          p1: { x: gutterX, y: laneY },
          p2: { x: endX, y: laneY },
          p3: { x: endX, y: endY },
        };
      } else {
        const dx = Math.max(28, (endX - startX) * 0.45);
        curve = {
          p0: { x: startX, y: startY },
          p1: { x: startX + dx, y: startY },
          p2: { x: endX - dx, y: endY },
          p3: { x: endX, y: endY },
        };
      }
    } else {
      const sourceBox = boxById.get(pe.fromObjId!);
      if (!sourceBox) continue;
      const fieldRow = sourceBox.fieldRows[pe.fieldIndex];
      const fieldY = fieldRow ? fieldRow.anchorY : sourceBox.y + sourceBox.headerHeight + 14;

      if (pe.kind === "self") {
        startX = sourceBox.x + sourceBox.width;
        startY = fieldY;
        const loopOut = 44 + pe.laneIndex * 26;
        const loopTop = sourceBox.y - (26 + pe.laneIndex * 20);
        endX = sourceBox.x + sourceBox.width - Math.min(34, 18 + pe.laneIndex * 14);
        endY = sourceBox.y;
        curve = {
          p0: { x: startX, y: startY },
          p1: { x: startX + loopOut, y: startY - 6 },
          p2: { x: startX + loopOut, y: loopTop },
          p3: { x: endX, y: endY },
        };
      } else if (pe.kind === "adjacent") {
        startX = sourceBox.x + sourceBox.width;
        startY = fieldY;
        const fanOffset =
          pe.parallelTotal > 1 ? (pe.parallelIndex - (pe.parallelTotal - 1) / 2) * 18 : 0;
        const dx = Math.max(26, (endX - startX) * 0.44);
        curve = {
          p0: { x: startX, y: startY },
          p1: { x: startX + dx, y: startY + fanOffset },
          p2: { x: endX - dx, y: endY + fanOffset },
          p3: { x: endX, y: endY },
        };
      } else if (pe.kind === "skip") {
        const outKey = `${sourceBox.obj.objId}:top`;
        const outFrac = nextPortFraction(outgoingSideCounts, outgoingSideCursor, outKey);
        const marginX = 24;
        const usableW = Math.max(20, sourceBox.width - marginX * 2);
        startX = sourceBox.x + marginX + usableW * outFrac;
        startY = sourceBox.y;

        const sourceItem = itemByObjId.get(sourceBox.obj.objId)!;
        const row = rows[sourceItem.rowIndex]!;
        const laneY = row.y - (LANE_BASE_OFFSET + pe.laneIndex * LANE_SPACING);
        curve = {
          p0: { x: startX, y: startY },
          p1: { x: startX, y: laneY },
          p2: { x: endX, y: laneY },
          p3: { x: endX, y: endY },
        };
      } else if (pe.kind === "back") {
        const outKey = `${sourceBox.obj.objId}:bottom`;
        const outFrac = nextPortFraction(outgoingSideCounts, outgoingSideCursor, outKey);
        const marginX = 24;
        const usableW = Math.max(20, sourceBox.width - marginX * 2);
        startX = sourceBox.x + marginX + usableW * outFrac;
        startY = sourceBox.y + sourceBox.height;

        const sourceItem = itemByObjId.get(sourceBox.obj.objId)!;
        const row = rows[sourceItem.rowIndex]!;
        const laneY = row.y + row.maxHeight + (LANE_BASE_OFFSET + pe.laneIndex * LANE_SPACING);
        curve = {
          p0: { x: startX, y: startY },
          p1: { x: startX, y: laneY },
          p2: { x: endX, y: laneY },
          p3: { x: endX, y: endY },
        };
      } else {
        // Cross-row edge (e.g. BinaryTree left/right, or general vertical reference)
        const outKey = `${sourceBox.obj.objId}:${pe.fromSide}`;
        const outFrac = nextPortFraction(outgoingSideCounts, outgoingSideCursor, outKey);
        const marginX = 24;
        const usableW = Math.max(20, sourceBox.width - marginX * 2);
        startX = sourceBox.x + marginX + usableW * outFrac;
        startY = pe.fromSide === "bottom" ? sourceBox.y + sourceBox.height : sourceBox.y;

        const fanX =
          pe.parallelTotal > 1 ? (pe.parallelIndex - (pe.parallelTotal - 1) / 2) * 24 : 0;
        const dy = Math.max(28, Math.abs(endY - startY) * 0.45);
        const dirY = pe.fromSide === "bottom" ? 1 : -1;
        curve = {
          p0: { x: startX, y: startY },
          p1: { x: startX + fanX, y: startY + dirY * dy },
          p2: { x: endX + fanX, y: endY - dirY * dy },
          p3: { x: endX, y: endY },
        };
      }
    }

    // Record sample points along curve for tight viewBox calculation
    for (let s = 0; s <= 8; s += 1) {
      curveBoundsPoints.push(evalCubic(curve, s / 8));
    }

    const label = pe.fieldName
      ? placeEdgeLabel(pe.fieldName, curve, pe.kind, obstacles, placedLabels)
      : null;

    edges.push({
      id: pe.id,
      fromObjId: pe.fromObjId,
      toObjId: pe.toObjId,
      fieldName: pe.fieldName,
      kind: pe.kind,
      startX,
      startY,
      endX,
      endY,
      pathD: cubicToSvgPath(curve),
      label,
      isIncident: pe.isIncident,
      isRoot: pe.isRoot,
      isBackEdge: pe.isBackEdge,
      isSelfLoop: pe.isSelfLoop,
    });
  }

  // 9. Compute tight, padded viewBox dimensions so nothing is clipped
  let maxX = 560;
  let maxY = Math.max(240, contentStartY + roots.length * (rootHeight + rootGapY) + padding);

  for (const b of boxes) {
    maxX = Math.max(maxX, b.x + b.width + padding + 28);
    maxY = Math.max(maxY, b.y + b.height + padding + 16);
  }
  for (const pt of curveBoundsPoints) {
    maxX = Math.max(maxX, Math.ceil(pt.x + padding + 24));
    maxY = Math.max(maxY, Math.ceil(pt.y + padding + 16));
  }
  for (const lbl of placedLabels) {
    const padded = inflateRect(lbl, 16);
    maxX = Math.max(maxX, Math.ceil(padded.x + padded.width + padding));
    maxY = Math.max(maxY, Math.ceil(padded.y + padded.height + padding));
  }

  return {
    roots,
    boxes,
    edges,
    svgWidth: Math.ceil(maxX),
    svgHeight: Math.ceil(maxY),
    stackHeaderX,
    heapHeaderX: heapStartX,
    headerY,
    aliasLabelsByObjId: aliasMap,
    ghostObjIds,
  };
}
