import { describe, expect, it } from "vitest";
import type { HeapSnapshot, PointerIncident } from "@oide/java-engine/inspector";
import {
  computeHeapLayout,
  rectsOverlap,
  type HeapDiagramLayout,
  type Rect,
} from "./heap-layout.js";

/**
 * Asserts all core geometric invariants on a computed `HeapDiagramLayout`:
 * 1. Zero box-to-box overlaps.
 * 2. Zero root-to-box overlaps.
 * 3. Zero edge-label-to-object-box overlaps.
 * 4. Zero edge-label-to-root-box overlaps.
 * 5. Zero edge-label-to-edge-label overlaps.
 * 6. All boxes, roots, and labels lie strictly within `[0, svgWidth] x [0, svgHeight]`.
 */
function assertGeometryInvariants(layout: HeapDiagramLayout): void {
  const boxRects: Rect[] = layout.boxes.map((b) => ({
    x: b.x,
    y: b.y,
    width: b.width,
    height: b.height,
  }));
  const rootRects: Rect[] = layout.roots.map((r) => ({
    x: r.x,
    y: r.y,
    width: r.width,
    height: r.height,
  }));
  const labelRects: { readonly id: string; readonly rect: Rect }[] = [];
  for (const e of layout.edges) {
    if (e.label !== null) {
      labelRects.push({
        id: e.id,
        rect: {
          x: e.label.x,
          y: e.label.y,
          width: e.label.width,
          height: e.label.height,
        },
      });
    }
  }

  // 1. No two heap object boxes overlap
  for (let i = 0; i < boxRects.length; i += 1) {
    for (let j = i + 1; j < boxRects.length; j += 1) {
      expect(
        rectsOverlap(boxRects[i]!, boxRects[j]!),
        `Heap boxes #${layout.boxes[i]!.obj.objId} and #${layout.boxes[j]!.obj.objId} overlap`,
      ).toBe(false);
    }
  }

  // 2. No stack root overlaps any heap box
  for (let i = 0; i < rootRects.length; i += 1) {
    for (let j = 0; j < boxRects.length; j += 1) {
      expect(
        rectsOverlap(rootRects[i]!, boxRects[j]!),
        `Root ${layout.roots[i]!.label} overlaps box #${layout.boxes[j]!.obj.objId}`,
      ).toBe(false);
    }
  }

  // 3. ZERO edge labels overlap ANY heap object box
  for (const lbl of labelRects) {
    for (let j = 0; j < boxRects.length; j += 1) {
      expect(
        rectsOverlap(lbl.rect, boxRects[j]!),
        `Edge label "${lbl.id}" overlaps heap box #${layout.boxes[j]!.obj.objId}`,
      ).toBe(false);
    }
  }

  // 4. ZERO edge labels overlap ANY stack root box
  for (const lbl of labelRects) {
    for (let j = 0; j < rootRects.length; j += 1) {
      expect(
        rectsOverlap(lbl.rect, rootRects[j]!),
        `Edge label "${lbl.id}" overlaps root "${layout.roots[j]!.label}"`,
      ).toBe(false);
    }
  }

  // 5. ZERO edge labels overlap EACH OTHER
  for (let i = 0; i < labelRects.length; i += 1) {
    for (let j = i + 1; j < labelRects.length; j += 1) {
      expect(
        rectsOverlap(labelRects[i]!.rect, labelRects[j]!.rect),
        `Edge labels "${labelRects[i]!.id}" and "${labelRects[j]!.id}" overlap`,
      ).toBe(false);
    }
  }

  // 6. All boxes, roots, and labels fit inside the computed viewBox
  for (const b of layout.boxes) {
    expect(b.x).toBeGreaterThanOrEqual(0);
    expect(b.y).toBeGreaterThanOrEqual(0);
    expect(b.x + b.width).toBeLessThanOrEqual(layout.svgWidth);
    expect(b.y + b.height).toBeLessThanOrEqual(layout.svgHeight);
  }
  for (const r of layout.roots) {
    expect(r.x).toBeGreaterThanOrEqual(0);
    expect(r.y).toBeGreaterThanOrEqual(0);
    expect(r.x + r.width).toBeLessThanOrEqual(layout.svgWidth);
    expect(r.y + r.height).toBeLessThanOrEqual(layout.svgHeight);
  }
  for (const lbl of labelRects) {
    expect(lbl.rect.x).toBeGreaterThanOrEqual(0);
    expect(lbl.rect.y).toBeGreaterThanOrEqual(0);
    expect(lbl.rect.x + lbl.rect.width).toBeLessThanOrEqual(layout.svgWidth);
    expect(lbl.rect.y + lbl.rect.height).toBeLessThanOrEqual(layout.svgHeight);
  }
}

describe("computeHeapLayout", () => {
  it("returns a safe empty layout when snapshot has no objects", () => {
    const emptySnapshot: HeapSnapshot = {
      stepIndex: 0,
      line: 1,
      methodName: "main",
      stackFrames: [],
      objects: [],
      truncated: false,
      totalLiveObjects: 0,
    };

    const layout = computeHeapLayout(emptySnapshot);
    expect(layout.boxes).toHaveLength(0);
    expect(layout.roots).toHaveLength(0);
    expect(layout.edges).toHaveLength(0);
    expect(layout.svgWidth).toBeGreaterThan(0);
    expect(layout.svgHeight).toBeGreaterThan(0);
  });

  it("lays out NRW Queue (front/rear + 3 nodes + aliasing + ghost node) with zero overlaps", () => {
    const queueSnapshot: HeapSnapshot = {
      stepIndex: 42,
      line: 20,
      methodName: "main",
      stackFrames: [
        {
          depth: 0,
          functionId: 0,
          methodName: "main",
          pc: 42,
          locals: [
            { name: "warte", reg: 0, value: { kind: "ref", objId: 1 } },
            { name: "alias", reg: 1, value: { kind: "ref", objId: 1 } },
          ],
        },
      ],
      objects: [
        {
          objId: 1,
          className: "Queue",
          kind: "nrw_queue",
          reachable: true,
          tombstone: false,
          adtSummary: 'Queue ["Kim", "Lea", "Max"]',
          adtElements: ["Kim", "Lea", "Max"],
          fields: [
            { name: "front", value: { kind: "ref", objId: 2 } },
            { name: "rear", value: { kind: "ref", objId: 4 } },
          ],
        },
        {
          objId: 2,
          className: "QueueNode",
          kind: "linked_node",
          reachable: true,
          tombstone: false,
          fields: [
            { name: "content", value: { kind: "string", objId: 10, value: "Kim" } },
            { name: "next", value: { kind: "ref", objId: 3 } },
          ],
        },
        {
          objId: 3,
          className: "QueueNode",
          kind: "linked_node",
          reachable: true,
          tombstone: false,
          fields: [
            { name: "content", value: { kind: "string", objId: 11, value: "Lea" } },
            { name: "next", value: { kind: "ref", objId: 4 } },
          ],
        },
        {
          objId: 4,
          className: "QueueNode",
          kind: "linked_node",
          reachable: true,
          tombstone: false,
          fields: [
            { name: "content", value: { kind: "string", objId: 12, value: "Max" } },
            { name: "next", value: { kind: "null" } },
          ],
        },
        {
          objId: 5,
          className: "QueueNode",
          kind: "linked_node",
          reachable: false,
          tombstone: false,
          fields: [
            { name: "content", value: { kind: "string", objId: 9, value: "Jan" } },
            { name: "next", value: { kind: "ref", objId: 2 } },
          ],
        },
      ],
      truncated: false,
      totalLiveObjects: 5,
    };

    const incidents: PointerIncident[] = [
      {
        kind: "ORPHANED_SUBCHAIN",
        severity: "warning",
        titleDe: "Verwaister Knoten",
        messageDe: "QueueNode #5 wurde abgehängt.",
        suggestionDe: "Prüfe dequeue().",
        affectedObjectIds: [5],
        affectedEdges: [{ fromObjId: 5, fieldName: "next", toObjId: 2 }],
      },
    ];

    const layout = computeHeapLayout(queueSnapshot, incidents);
    expect(layout.boxes).toHaveLength(5);
    expect(layout.roots).toHaveLength(2);
    expect(layout.aliasLabelsByObjId.get(1)).toEqual(["warte", "alias"]);
    expect(layout.ghostObjIds.has(5)).toBe(true);

    // Queue.rear is a forward skip-edge routed on an upper lane
    const rearEdge = layout.edges.find((e) => e.fromObjId === 1 && e.fieldName === "rear");
    expect(rearEdge).toBeDefined();
    expect(rearEdge?.kind).toBe("skip");
    expect(rearEdge?.label?.text).toBe("rear");

    // Incident edge is flagged
    const ghostEdge = layout.edges.find((e) => e.fromObjId === 5 && e.fieldName === "next");
    expect(ghostEdge?.isIncident).toBe(true);

    // Ghost box width must comfortably fit "QueueNode #5" + "Verwaist" badge without clipping
    const ghostBox = layout.boxes.find((b) => b.obj.objId === 5);
    expect(ghostBox?.badgeText).toBe("Verwaist");
    expect(ghostBox!.width).toBeGreaterThanOrEqual(196);

    assertGeometryInvariants(layout);
  });

  it("lays out doubly-linked NRW List (bidirectional next/prev + first/last/current) with zero overlaps", () => {
    const listSnapshot: HeapSnapshot = {
      stepIndex: 88,
      line: 18,
      methodName: "main",
      stackFrames: [
        {
          depth: 0,
          functionId: 0,
          methodName: "main",
          pc: 88,
          locals: [{ name: "namen", reg: 0, value: { kind: "ref", objId: 10 } }],
        },
      ],
      objects: [
        {
          objId: 10,
          className: "List",
          kind: "nrw_list",
          reachable: true,
          tombstone: false,
          adtSummary: 'List ["A", →"B", "C"]',
          adtElements: ["A", "B", "C"],
          adtCurrentIndex: 1,
          fields: [
            { name: "first", value: { kind: "ref", objId: 11 } },
            { name: "last", value: { kind: "ref", objId: 13 } },
            { name: "current", value: { kind: "ref", objId: 12 } },
          ],
        },
        {
          objId: 11,
          className: "ListNode",
          kind: "linked_node",
          reachable: true,
          tombstone: false,
          fields: [
            { name: "content", value: { kind: "string", objId: 21, value: "A" } },
            { name: "next", value: { kind: "ref", objId: 12 } },
            { name: "prev", value: { kind: "null" } },
          ],
        },
        {
          objId: 12,
          className: "ListNode",
          kind: "linked_node",
          reachable: true,
          tombstone: false,
          fields: [
            { name: "content", value: { kind: "string", objId: 22, value: "B" } },
            { name: "next", value: { kind: "ref", objId: 13 } },
            { name: "prev", value: { kind: "ref", objId: 11 } },
          ],
        },
        {
          objId: 13,
          className: "ListNode",
          kind: "linked_node",
          reachable: true,
          tombstone: false,
          fields: [
            { name: "content", value: { kind: "string", objId: 23, value: "C" } },
            { name: "next", value: { kind: "null" } },
            { name: "prev", value: { kind: "ref", objId: 12 } },
          ],
        },
      ],
      truncated: false,
      totalLiveObjects: 4,
    };

    const layout = computeHeapLayout(listSnapshot);
    expect(layout.boxes).toHaveLength(4);

    // Forward next edges are adjacent; backward prev edges use bottom back-edge lanes
    const nextEdge = layout.edges.find((e) => e.fromObjId === 11 && e.fieldName === "next");
    const prevEdge = layout.edges.find((e) => e.fromObjId === 12 && e.fieldName === "prev");
    expect(nextEdge?.kind).toBe("adjacent");
    expect(prevEdge?.kind).toBe("back");
    expect(prevEdge?.isBackEdge).toBe(true);
    expect(nextEdge?.pathD).not.toBe(prevEdge?.pathD);

    // List.last and List.current are skip edges on distinct upper lanes
    const lastEdge = layout.edges.find((e) => e.fromObjId === 10 && e.fieldName === "last");
    const currentEdge = layout.edges.find((e) => e.fromObjId === 10 && e.fieldName === "current");
    expect(lastEdge?.kind).toBe("skip");
    expect(currentEdge?.kind).toBe("skip");
    expect(lastEdge?.pathD).not.toBe(currentEdge?.pathD);

    assertGeometryInvariants(layout);
  });

  it("lays out NRW BinaryTree with left/right subtrees without box or label overlaps", () => {
    const treeSnapshot: HeapSnapshot = {
      stepIndex: 55,
      line: 30,
      methodName: "main",
      stackFrames: [
        {
          depth: 0,
          functionId: 0,
          methodName: "main",
          pc: 55,
          locals: [{ name: "baum", reg: 0, value: { kind: "ref", objId: 1 } }],
        },
      ],
      objects: [
        {
          objId: 1,
          className: "BinaryTree",
          kind: "nrw_binary_tree",
          reachable: true,
          tombstone: false,
          fields: [{ name: "node", value: { kind: "ref", objId: 2 } }],
        },
        {
          objId: 2,
          className: "BTNode",
          kind: "object_graph",
          reachable: true,
          tombstone: false,
          fields: [
            { name: "content", value: { kind: "prim", type: "int", value: 50 } },
            { name: "left", value: { kind: "ref", objId: 3 } },
            { name: "right", value: { kind: "ref", objId: 5 } },
          ],
        },
        {
          objId: 3,
          className: "BinaryTree",
          kind: "nrw_binary_tree",
          reachable: true,
          tombstone: false,
          fields: [{ name: "node", value: { kind: "ref", objId: 4 } }],
        },
        {
          objId: 4,
          className: "BTNode",
          kind: "object_graph",
          reachable: true,
          tombstone: false,
          fields: [
            { name: "content", value: { kind: "prim", type: "int", value: 20 } },
            { name: "left", value: { kind: "null" } },
            { name: "right", value: { kind: "null" } },
          ],
        },
        {
          objId: 5,
          className: "BinaryTree",
          kind: "nrw_binary_tree",
          reachable: true,
          tombstone: false,
          fields: [{ name: "node", value: { kind: "ref", objId: 6 } }],
        },
        {
          objId: 6,
          className: "BTNode",
          kind: "object_graph",
          reachable: true,
          tombstone: false,
          fields: [
            { name: "content", value: { kind: "prim", type: "int", value: 80 } },
            { name: "left", value: { kind: "null" } },
            { name: "right", value: { kind: "null" } },
          ],
        },
      ],
      truncated: false,
      totalLiveObjects: 6,
    };

    const layout = computeHeapLayout(treeSnapshot);
    expect(layout.boxes).toHaveLength(6);

    const leftTreeBox = layout.boxes.find((b) => b.obj.objId === 3)!;
    const rightTreeBox = layout.boxes.find((b) => b.obj.objId === 5)!;
    expect(leftTreeBox.x + leftTreeBox.width).toBeLessThan(rightTreeBox.x);

    assertGeometryInvariants(layout);
  });

  it("handles self-loops and parallel edges cleanly with zero label or box overlaps", () => {
    const cycleSnapshot: HeapSnapshot = {
      stepIndex: 12,
      line: 9,
      methodName: "testCycle",
      stackFrames: [
        {
          depth: 0,
          functionId: 0,
          methodName: "testCycle",
          pc: 12,
          locals: [{ name: "selfNode", reg: 0, value: { kind: "ref", objId: 1 } }],
        },
      ],
      objects: [
        {
          objId: 1,
          className: "Node",
          kind: "linked_node",
          reachable: true,
          tombstone: false,
          fields: [
            { name: "next", value: { kind: "ref", objId: 1 } },
            { name: "backup", value: { kind: "ref", objId: 1 } },
            { name: "partner", value: { kind: "ref", objId: 2 } },
            { name: "altPartner", value: { kind: "ref", objId: 2 } },
          ],
        },
        {
          objId: 2,
          className: "Node",
          kind: "linked_node",
          reachable: true,
          tombstone: false,
          fields: [{ name: "back", value: { kind: "ref", objId: 1 } }],
        },
      ],
      truncated: false,
      totalLiveObjects: 2,
    };

    const layout = computeHeapLayout(cycleSnapshot);
    const selfEdges = layout.edges.filter((e) => e.isSelfLoop);
    expect(selfEdges).toHaveLength(2);
    expect(selfEdges[0]!.pathD).not.toBe(selfEdges[1]!.pathD);

    const parallelEdges = layout.edges.filter((e) => e.fromObjId === 1 && e.toObjId === 2);
    expect(parallelEdges).toHaveLength(2);
    expect(parallelEdges[0]!.pathD).not.toBe(parallelEdges[1]!.pathD);

    assertGeometryInvariants(layout);
  });

  it("stays deterministic and collision-free on a large mixed graph (Queue + List + Grid + Ghosts)", () => {
    const objects: HeapSnapshot["objects"][number][] = [
      // Queue with 4 nodes
      {
        objId: 1,
        className: "Queue",
        kind: "nrw_queue",
        reachable: true,
        tombstone: false,
        fields: [
          { name: "head", value: { kind: "ref", objId: 2 } },
          { name: "tail", value: { kind: "ref", objId: 5 } },
        ],
      },
      {
        objId: 2,
        className: "QueueNode",
        kind: "linked_node",
        reachable: true,
        tombstone: false,
        fields: [{ name: "next", value: { kind: "ref", objId: 3 } }],
      },
      {
        objId: 3,
        className: "QueueNode",
        kind: "linked_node",
        reachable: true,
        tombstone: false,
        fields: [{ name: "next", value: { kind: "ref", objId: 4 } }],
      },
      {
        objId: 4,
        className: "QueueNode",
        kind: "linked_node",
        reachable: true,
        tombstone: false,
        fields: [{ name: "next", value: { kind: "ref", objId: 5 } }],
      },
      {
        objId: 5,
        className: "QueueNode",
        kind: "linked_node",
        reachable: true,
        tombstone: false,
        fields: [{ name: "next", value: { kind: "ref", objId: 2 } }], // cycle back to head!
      },
      // Stack with 3 nodes
      {
        objId: 6,
        className: "Stack",
        kind: "nrw_stack",
        reachable: true,
        tombstone: false,
        fields: [{ name: "head", value: { kind: "ref", objId: 7 } }],
      },
      {
        objId: 7,
        className: "StackNode",
        kind: "linked_node",
        reachable: true,
        tombstone: false,
        fields: [{ name: "next", value: { kind: "ref", objId: 8 } }],
      },
      {
        objId: 8,
        className: "StackNode",
        kind: "linked_node",
        reachable: true,
        tombstone: false,
        fields: [{ name: "next", value: { kind: "ref", objId: 9 } }],
      },
      {
        objId: 9,
        className: "StackNode",
        kind: "linked_node",
        reachable: true,
        tombstone: false,
        fields: [{ name: "next", value: { kind: "null" } }],
      },
    ];

    // Add 4 grid objects with cross references + 3 ghosts
    for (let id = 10; id <= 13; id += 1) {
      objects.push({
        objId: id,
        className: `Record${id}`,
        kind: "object_graph",
        reachable: true,
        tombstone: false,
        fields: [
          { name: "val", value: { kind: "prim", type: "int", value: id * 10 } },
          { name: "refA", value: { kind: "ref", objId: id < 13 ? id + 1 : 10 } },
        ],
      });
    }
    for (let id = 14; id <= 16; id += 1) {
      objects.push({
        objId: id,
        className: "ListNode",
        kind: "linked_node",
        reachable: false,
        tombstone: false,
        fields: [
          { name: "content", value: { kind: "string", objId: 100 + id, value: `ghost-${id}` } },
          { name: "next", value: id < 16 ? { kind: "ref", objId: id + 1 } : { kind: "null" } },
        ],
      });
    }

    const largeSnapshot: HeapSnapshot = {
      stepIndex: 250,
      line: 64,
      methodName: "main",
      stackFrames: [
        {
          depth: 0,
          functionId: 0,
          methodName: "main",
          pc: 250,
          locals: [
            { name: "q", reg: 0, value: { kind: "ref", objId: 1 } },
            { name: "s", reg: 1, value: { kind: "ref", objId: 6 } },
            { name: "r", reg: 2, value: { kind: "ref", objId: 10 } },
          ],
        },
      ],
      objects,
      truncated: false,
      totalLiveObjects: objects.length,
    };

    const layout1 = computeHeapLayout(largeSnapshot);
    const layout2 = computeHeapLayout(largeSnapshot);

    // 100% deterministic output
    expect(layout1.boxes).toEqual(layout2.boxes);
    expect(layout1.edges).toEqual(layout2.edges);
    expect(layout1.svgWidth).toBe(layout2.svgWidth);
    expect(layout1.svgHeight).toBe(layout2.svgHeight);

    assertGeometryInvariants(layout1);
  });
});
