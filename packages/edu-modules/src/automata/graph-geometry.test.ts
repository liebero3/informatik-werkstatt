import { describe, expect, it } from "vitest";
import type { AutomatonState } from "./engine.js";
import {
  NODE_RADIUS,
  computeAutomatonViewBox,
  layoutEdges,
  type GraphEdge,
  type Point,
} from "./graph-geometry.js";

const state = (id: string, x: number, y: number): AutomatonState => ({
  id,
  label: id,
  x,
  y,
  isStart: false,
  isAccepting: false,
});

const transition = (from: string, to: string, symbol = "a") => ({
  id: `${from}-${to}-${symbol}`,
  from,
  to,
  symbol,
});

function edgeBetween(edges: readonly GraphEdge[], from: string, to: string): GraphEdge {
  return edges.find((e) => e.from === from && e.to === to)!;
}

/** Points along the drawn path, read from its `d` attribute (M with L, Q or C). */
function samplePath(pathD: string): readonly Point[] {
  const numbers = pathD.match(/-?\d+(\.\d+)?(e-?\d+)?/g)!.map(Number);
  const controls: Point[] = [];
  for (let i = 0; i < numbers.length; i += 2) {
    controls.push({ x: numbers[i]!, y: numbers[i + 1]! });
  }
  return Array.from({ length: 101 }, (_, i) => {
    let points: readonly Point[] = controls;
    while (points.length > 1) {
      points = points.slice(1).map((p, k) => ({
        x: points[k]!.x + ((p.x - points[k]!.x) * i) / 100,
        y: points[k]!.y + ((p.y - points[k]!.y) * i) / 100,
      }));
    }
    return points[0]!;
  });
}

const distanceTo = (points: readonly Point[], x: number, y: number): number =>
  Math.min(...points.map((p) => Math.hypot(p.x - x, p.y - y)));

/** Vertical and horizontal space between the text box of the label and the line. */
function isLabelClearOfLine(edge: GraphEdge): boolean {
  const halfWidth = edge.label.length * 3.9;
  return samplePath(edge.pathD).every(
    (p) => Math.abs(p.x - edge.labelX) > halfWidth + 1 || Math.abs(p.y - edge.labelY) > 7 + 1,
  );
}

describe("Automata graph geometry", () => {
  it("draws a straight line between neighbours", () => {
    const [edge] = layoutEdges([state("q0", 0, 0), state("q1", 160, 0)], [transition("q0", "q1")]);
    expect(edge!.pathD).toBe(`M ${NODE_RADIUS} 0 L ${160 - NODE_RADIUS - 4} 0`);
  });

  it("leads an arrow around a state that is in the way", () => {
    const states = [state("q0", 0, 0), state("q1", 160, 0), state("q2", 320, 0)];
    const transitions = [
      transition("q0", "q0"),
      transition("q0", "q1"),
      transition("q1", "q2"),
      transition("q0", "q2", "b"),
    ];
    const edge = edgeBetween(layoutEdges(states, transitions), "q0", "q2");
    expect(distanceTo(samplePath(edge.pathD), 160, 0)).toBeGreaterThan(NODE_RADIUS + 5);
    expect(Math.hypot(edge.labelX - 160, edge.labelY)).toBeGreaterThan(NODE_RADIUS + 7);
  });

  it("leads both arrows of a pair around the state between them, on different sides", () => {
    const states = [state("q0", 0, 0), state("q1", 160, 0), state("q2", 320, 0)];
    const edges = layoutEdges(states, [transition("q0", "q2"), transition("q2", "q0")]);
    const there = edgeBetween(edges, "q0", "q2");
    const back = edgeBetween(edges, "q2", "q0");
    for (const edge of [there, back]) {
      expect(distanceTo(samplePath(edge.pathD), 160, 0)).toBeGreaterThan(NODE_RADIUS + 5);
    }
    expect(Math.sign(there.labelY)).toBe(-Math.sign(back.labelY));
  });

  it("does not lead an arrow through the loop of the state it points to", () => {
    const states = [state("q0", 0, 0), state("q1", 0, 200)];
    const edges = layoutEdges(states, [transition("q0", "q1"), transition("q1", "q1")]);
    const loop = samplePath(edgeBetween(edges, "q1", "q1").pathD);
    const arrow = samplePath(edgeBetween(edges, "q0", "q1").pathD);
    expect(Math.min(...arrow.map((p) => distanceTo(loop, p.x, p.y)))).toBeGreaterThan(5);
  });

  it("keeps the label of loops, bent and straight arrows clear of the line", () => {
    const bent = [state("q0", 0, 0), state("q1", 160, 0), state("q2", 320, 0)];
    const layouts = [
      layoutEdges(bent, [
        transition("q0", "q0", "0"),
        transition("q0", "q1", "0"),
        transition("q0", "q2", "b"),
        transition("q0", "q2", "a"),
      ]),
      layoutEdges(
        [state("q0", 0, 0), state("q1", 130, 170)],
        [transition("q0", "q1", "0"), transition("q1", "q0", "0"), transition("q1", "q0", "1")],
      ),
      layoutEdges(
        [state("q0", 0, 0), state("q1", 0, 170)],
        [transition("q0", "q1", "0"), transition("q0", "q1", "1")],
      ),
    ];
    for (const edge of layouts.flat()) {
      expect(isLabelClearOfLine(edge), `${edge.from} → ${edge.to}: ${edge.pathD}`).toBe(true);
    }
  });

  it("keeps a long label clear of the states of its arrow and of their loops", () => {
    const digits = [..."0123456789"];
    const layouts = [
      { distance: 120, symbols: digits.slice(0, 4), isPair: false },
      { distance: 160, symbols: digits, isPair: false },
      { distance: 160, symbols: digits, isPair: true },
    ];
    for (const { distance, symbols, isPair } of layouts) {
      const states = [state("q0", 0, 0), state("q1", distance, 0)];
      const transitions = [
        transition("q0", "q0"),
        ...symbols.map((s) => transition("q0", "q1", s)),
        ...(isPair ? symbols.map((s) => transition("q1", "q0", s)) : []),
      ];
      const edges = layoutEdges(states, transitions);
      const loop = samplePath(edgeBetween(edges, "q0", "q0").pathD);
      for (const edge of edges.filter((e) => e.from !== e.to)) {
        const halfWidth = edge.label.length * 3.9;
        const distanceToLabel = ({ x, y }: Point): number =>
          Math.hypot(
            Math.max(0, Math.abs(x - edge.labelX) - halfWidth),
            Math.max(0, Math.abs(y - edge.labelY) - 7),
          );
        const message = `${edge.from} → ${edge.to} (${distance}): ${edge.label}`;
        for (const s of states) {
          expect(distanceToLabel(s), message).toBeGreaterThan(NODE_RADIUS);
        }
        expect(Math.min(...loop.map(distanceToLabel)), message).toBeGreaterThan(0);
        expect(isLabelClearOfLine(edge), message).toBe(true);
      }
    }
  });

  it("always finds some way, even if states lie on top of each other", () => {
    const states = Array.from({ length: 12 }, (_, i) => state(`q${i}`, (i % 4) * 30, i > 7 ? 40 : 0));
    const transitions = states.flatMap((a) => states.map((b) => transition(a.id, b.id)));
    const edges = layoutEdges(states, transitions);
    expect(edges).toHaveLength(144);
    for (const edge of edges) {
      expect(edge.pathD).not.toMatch(/NaN|Infinity/);
    }
  });

  it("ignores transitions to missing states and combines those between the same ones", () => {
    const edges = layoutEdges(
      [state("q0", 0, 0), state("q1", 160, 0)],
      [transition("q0", "q1", "b"), transition("q0", "q1", "a"), transition("q0", "gone")],
    );
    expect(edges.map((e) => e.label)).toEqual(["a, b"]);
  });

  it("includes bends and loops with their labels in the viewBox", () => {
    const states = [state("q0", 0, 0), state("q1", 160, 0), state("q2", 320, 0)];
    const transitions = [transition("q0", "q2"), transition("q2", "q0"), transition("q1", "q1")];
    const box = computeAutomatonViewBox(states, transitions, 0);
    for (const edge of layoutEdges(states, transitions)) {
      const points = [...samplePath(edge.pathD), { x: edge.labelX, y: edge.labelY }];
      for (const { x, y } of points) {
        expect(x).toBeGreaterThanOrEqual(box.minX);
        expect(y).toBeGreaterThanOrEqual(box.minY);
        expect(x).toBeLessThanOrEqual(box.minX + box.width);
        expect(y).toBeLessThanOrEqual(box.minY + box.height);
      }
    }
  });
});
