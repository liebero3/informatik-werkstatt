import type { ErColumnModel, ErSchemaModel, ErTableModel } from "@oide/sql-engine/schema";

export interface ErLayoutOptions {
  /** Number of table columns per grid row. Defaults to 2 for <=4 tables, 3 otherwise. */
  readonly columnsPerRow?: number;
  /** Width of each table card in SVG user units. @default 240 */
  readonly cardWidth?: number;
  /** Height of each table header bar. @default 34 */
  readonly headerHeight?: number;
  /** Height of each column row. @default 26 */
  readonly rowHeight?: number;
  /** Horizontal gap between grid columns. @default 84 */
  readonly gapX?: number;
  /** Vertical gap between grid rows. @default 64 */
  readonly gapY?: number;
  /** Outer padding around the SVG canvas. @default 36 */
  readonly padding?: number;
}

export interface ErColumnLayout {
  readonly column: ErColumnModel;
  readonly index: number;
  readonly isForeignKey: boolean;
  readonly anchorY: number;
}

export interface ErTableNodeLayout {
  readonly table: ErTableModel;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly headerHeight: number;
  readonly rowHeight: number;
  readonly columns: readonly ErColumnLayout[];
}

export interface ErEdgeLayout {
  readonly id: string;
  readonly fromTable: string;
  readonly fromColumn: string;
  readonly toTable: string;
  readonly toColumn: string;
  readonly startX: number;
  readonly startY: number;
  readonly endX: number;
  readonly endY: number;
  readonly pathD: string;
  readonly isSelfReference: boolean;
}

export interface ErDiagramLayout {
  readonly width: number;
  readonly height: number;
  readonly nodes: readonly ErTableNodeLayout[];
  readonly edges: readonly ErEdgeLayout[];
}

function fmt(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

/**
 * Computes a deterministic, overlap-free SVG grid layout for an `ErSchemaModel`,
 * including per-column anchor Y coordinates and smooth cubic Bezier FK connector paths.
 */
export function computeErDiagramLayout(
  schema: ErSchemaModel,
  options: ErLayoutOptions = {},
): ErDiagramLayout {
  const tables = schema.tables;
  const padding = options.padding ?? 36;
  const cardWidth = options.cardWidth ?? 240;
  const headerHeight = options.headerHeight ?? 34;
  const rowHeight = options.rowHeight ?? 26;
  const gapX = options.gapX ?? 84;
  const gapY = options.gapY ?? 64;

  if (tables.length === 0) {
    return {
      width: 360,
      height: 160,
      nodes: [],
      edges: [],
    };
  }

  const columnsPerRow = Math.max(
    1,
    options.columnsPerRow ?? (tables.length <= 2 ? tables.length : tables.length <= 4 ? 2 : 3),
  );

  // Measure row heights first so every grid row accommodates its tallest table card
  const rowCount = Math.ceil(tables.length / columnsPerRow);
  const rowHeights: number[] = new Array<number>(rowCount).fill(0);
  const cardHeights: number[] = tables.map((t) => headerHeight + Math.max(1, t.columns.length) * rowHeight + 8);

  for (let i = 0; i < tables.length; i += 1) {
    const row = Math.floor(i / columnsPerRow);
    const h = cardHeights[i]!;
    if (h > rowHeights[row]!) {
      rowHeights[row] = h;
    }
  }

  const rowYOffsets: number[] = [];
  let cursorY = padding;
  for (let r = 0; r < rowCount; r += 1) {
    rowYOffsets.push(cursorY);
    cursorY += rowHeights[r]! + gapY;
  }

  const nodes: ErTableNodeLayout[] = [];
  const nodeByNameLower = new Map<string, ErTableNodeLayout>();

  for (let i = 0; i < tables.length; i += 1) {
    const table = tables[i]!;
    const colIdx = i % columnsPerRow;
    const rowIdx = Math.floor(i / columnsPerRow);
    const x = padding + colIdx * (cardWidth + gapX);
    const y = rowYOffsets[rowIdx]!;
    const height = cardHeights[i]!;

    const fkCols = new Set(table.foreignKeys.map((fk) => fk.fromColumn.toLowerCase()));
    const columns: ErColumnLayout[] = table.columns.map((column, idx) => ({
      column,
      index: idx,
      isForeignKey: fkCols.has(column.name.toLowerCase()),
      anchorY: y + headerHeight + idx * rowHeight + rowHeight * 0.5 + 4,
    }));

    const node: ErTableNodeLayout = {
      table,
      x,
      y,
      width: cardWidth,
      height,
      headerHeight,
      rowHeight,
      columns,
    };
    nodes.push(node);
    nodeByNameLower.set(table.name.toLowerCase(), node);
  }

  const edges: ErEdgeLayout[] = [];
  // Track parallel edges between the same pair of tables to offset control points cleanly
  const pairCounts = new Map<string, number>();

  for (const fromNode of nodes) {
    for (const fk of fromNode.table.foreignKeys) {
      const toNode = nodeByNameLower.get(fk.toTable.toLowerCase());
      if (toNode === undefined) {
        continue;
      }

      const fromColLayout = fromNode.columns.find(
        (c) => c.column.name.toLowerCase() === fk.fromColumn.toLowerCase(),
      );
      const toColLayout =
        toNode.columns.find((c) => c.column.name.toLowerCase() === fk.toColumn.toLowerCase()) ??
        toNode.columns.find((c) => c.column.primaryKey) ??
        toNode.columns[0];

      const startY = fromColLayout?.anchorY ?? fromNode.y + fromNode.headerHeight * 0.5;
      const endY = toColLayout?.anchorY ?? toNode.y + toNode.headerHeight * 0.5;

      const pairKey = `${fromNode.table.name.toLowerCase()}->${toNode.table.name.toLowerCase()}`;
      const parallelIdx = pairCounts.get(pairKey) ?? 0;
      pairCounts.set(pairKey, parallelIdx + 1);

      const isSelfReference = fromNode.table.name.toLowerCase() === toNode.table.name.toLowerCase();
      let startX: number;
      let endX: number;
      let pathD: string;

      if (isSelfReference) {
        startX = fromNode.x + fromNode.width;
        endX = toNode.x + toNode.width;
        const loopOut = 34 + parallelIdx * 18;
        pathD = `M ${fmt(startX)} ${fmt(startY)} C ${fmt(startX + loopOut)} ${fmt(startY - 14)}, ${fmt(endX + loopOut)} ${fmt(endY + 14)}, ${fmt(endX)} ${fmt(endY)}`;
      } else {
        const fromCenterX = fromNode.x + fromNode.width * 0.5;
        const toCenterX = toNode.x + toNode.width * 0.5;
        const curveSpread = 44 + parallelIdx * 18;

        if (fromCenterX < toCenterX) {
          startX = fromNode.x + fromNode.width;
          endX = toNode.x;
          const midX = (startX + endX) * 0.5 + parallelIdx * 10;
          pathD = `M ${fmt(startX)} ${fmt(startY)} C ${fmt(midX)} ${fmt(startY)}, ${fmt(midX)} ${fmt(endY)}, ${fmt(endX)} ${fmt(endY)}`;
        } else if (fromCenterX > toCenterX) {
          startX = fromNode.x;
          endX = toNode.x + toNode.width;
          const midX = (startX + endX) * 0.5 - parallelIdx * 10;
          pathD = `M ${fmt(startX)} ${fmt(startY)} C ${fmt(midX)} ${fmt(startY)}, ${fmt(midX)} ${fmt(endY)}, ${fmt(endX)} ${fmt(endY)}`;
        } else {
          // Same grid column: route cleanly along the right gutter
          startX = fromNode.x + fromNode.width;
          endX = toNode.x + toNode.width;
          const ctrlX = Math.max(startX, endX) + curveSpread;
          pathD = `M ${fmt(startX)} ${fmt(startY)} C ${fmt(ctrlX)} ${fmt(startY)}, ${fmt(ctrlX)} ${fmt(endY)}, ${fmt(endX)} ${fmt(endY)}`;
        }
      }

      edges.push({
        id: `${fromNode.table.name}.${fk.fromColumn}->${toNode.table.name}.${fk.toColumn || toColLayout?.column.name || ""}:${fk.id}:${fk.seq}`,
        fromTable: fromNode.table.name,
        fromColumn: fk.fromColumn,
        toTable: toNode.table.name,
        toColumn: fk.toColumn || toColLayout?.column.name || "",
        startX,
        startY,
        endX,
        endY,
        pathD,
        isSelfReference,
      });
    }
  }

  const usedCols = Math.min(tables.length, columnsPerRow);
  const rightGutterExtra = edges.some((e) => e.isSelfReference || e.startX === e.endX) ? 64 : 0;
  const width = padding * 2 + usedCols * cardWidth + Math.max(0, usedCols - 1) * gapX + rightGutterExtra;
  const height = Math.max(160, cursorY - gapY + padding);

  return {
    width,
    height,
    nodes,
    edges,
  };
}
