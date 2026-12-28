import {
  formatTransitionSymbol,
  type AutomatonState,
  type AutomatonTransition,
} from "./engine.js";

/**
 * Where the arrows of an automaton run and where their labels stand.
 * 100% isomorphic: zero DOM, zero Preact.
 */

export const NODE_RADIUS = 28;

export interface Point {
  readonly x: number;
  readonly y: number;
}

interface Circle extends Point {
  readonly r: number;
}

/** One drawn arrow: all transitions from one state to another. */
export interface GraphEdge {
  readonly key: string;
  readonly from: string;
  readonly to: string;
  readonly transitions: readonly AutomatonTransition[];
  readonly label: string;
  readonly pathD: string;
  readonly labelX: number;
  readonly labelY: number;
  /** Points along the line and at the ends of the label. */
  readonly outline: readonly Point[];
}

type EdgeCurve = Pick<GraphEdge, "pathD" | "labelX" | "labelY" | "outline">;

/** Space between the line and the middle of its label, on top of half the size of the label. */
const LABEL_GAP = 5;
const LABEL_HALF_HEIGHT = 7;
/** Width of half a character of the monospace label font. */
const LABEL_HALF_CHAR = 4;

const LABEL_STEP = 4;
const MAX_LABEL_STEPS = 50;

/** Lines and labels keep this distance from states and loops they do not belong to. */
const CLEARANCE = 6;
/** Two arrows between the same states bend this far away from each other. */
const PAIR_BEND = 28;
const BEND_STEP = 40;
const MAX_BEND = 320;
const CURVE_SAMPLES = 24;

/** Height of the loop above the state and the circle that covers it. */
const LOOP_HEIGHT = 43;
const LOOP_RADIUS = 24;

function createLoop(state: AutomatonState, label: string): EdgeCurve {
  const { x } = state;
  const top = state.y - NODE_RADIUS;
  const labelHalfWidth = label.length * LABEL_HALF_CHAR;
  const labelY = top - LOOP_HEIGHT - LABEL_HALF_HEIGHT - LABEL_GAP;
  return {
    pathD: `M ${x - 14} ${top + 3} C ${x - 36} ${top - 54}, ${x + 36} ${top - 54}, ${x + 14} ${top + 3}`,
    labelX: x,
    labelY,
    outline: [
      { x: x - LOOP_RADIUS, y: top },
      { x: x + LOOP_RADIUS, y: top - LOOP_HEIGHT },
      { x: x - labelHalfWidth, y: labelY - LABEL_HALF_HEIGHT },
      { x: x + labelHalfWidth, y: labelY - LABEL_HALF_HEIGHT },
    ],
  };
}

/** `bend` moves the control point off the direct line, to the right as seen from `from`. */
function createArrow(from: Point, to: Point, bend: number, label: string): EdgeCurve {
  const distance = Math.hypot(to.x - from.x, to.y - from.y) || 1;
  const nx = -(to.y - from.y) / distance;
  const ny = (to.x - from.x) / distance;
  const middle = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
  const control = { x: middle.x + nx * bend, y: middle.y + ny * bend };

  // The line starts and ends on the circles, in the direction of the control point.
  const reach = Math.hypot(control.x - from.x, control.y - from.y) || 1;
  const pointTowardsControl = (state: Point, radius: number): Point => ({
    x: state.x + ((control.x - state.x) / reach) * radius,
    y: state.y + ((control.y - state.y) / reach) * radius,
  });
  const start = pointTowardsControl(from, NODE_RADIUS);
  const end = pointTowardsControl(to, NODE_RADIUS + 4);

  const pointOnLine = (t: number): Point => {
    const a = (1 - t) * (1 - t);
    const b = 2 * (1 - t) * t;
    const c = t * t;
    return {
      x: a * start.x + b * control.x + c * end.x,
      y: a * start.y + b * control.y + c * end.y,
    };
  };

  // The label stands outside of the bend, next to the middle of the line.
  const side = bend > 0 ? 1 : -1;
  const labelHalfWidth = label.length * LABEL_HALF_CHAR;
  const lineMiddle = pointOnLine(0.5);
  let labelOffset =
    Math.abs(nx) * labelHalfWidth + Math.abs(ny) * LABEL_HALF_HEIGHT + LABEL_GAP;
  let labelX = 0;
  let labelY = 0;
  const isLabelBehind = (state: Point): boolean =>
    Math.hypot(
      Math.max(0, Math.abs(state.x - labelX) - labelHalfWidth),
      Math.max(0, Math.abs(state.y - labelY) - LABEL_HALF_HEIGHT),
    ) <
    NODE_RADIUS + 2;
  // A long label moves further out until it is clear of the two states of the arrow.
  for (let i = 0; i <= MAX_LABEL_STEPS; i += 1) {
    labelX = lineMiddle.x + nx * side * labelOffset;
    labelY = lineMiddle.y + ny * side * labelOffset;
    if (!isLabelBehind(from) && !isLabelBehind(to)) {
      break;
    }
    labelOffset += LABEL_STEP;
  }

  const outline: Point[] = [];
  const labelSegments = Math.max(2, Math.ceil(labelHalfWidth / LABEL_HALF_HEIGHT));
  for (let i = 0; i <= labelSegments; i += 1) {
    outline.push({ x: labelX + labelHalfWidth * ((2 * i) / labelSegments - 1), y: labelY });
  }
  for (let i = 0; i <= CURVE_SAMPLES; i += 1) {
    outline.push(pointOnLine(i / CURVE_SAMPLES));
  }

  return {
    pathD:
      bend === 0
        ? `M ${start.x} ${start.y} L ${end.x} ${end.y}`
        : `M ${start.x} ${start.y} Q ${control.x} ${control.y}, ${end.x} ${end.y}`,
    labelX,
    labelY,
    outline,
  };
}

/**
 * Distance between the outline and the closest obstacle; negative if they overlap.
 * Distances of `enough` or more need no exact value, which skips most of the obstacles.
 */
function measureClearance(
  outline: readonly Point[],
  obstacles: readonly Circle[],
  enough: number,
): number {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const { x, y } of outline) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  let clearance = enough;
  for (const { x, y, r } of obstacles) {
    const reach = r + clearance;
    if (x < minX - reach || x > maxX + reach || y < minY - reach || y > maxY + reach) {
      continue;
    }
    for (const point of outline) {
      const dx = point.x - x;
      const dy = point.y - y;
      clearance = Math.min(clearance, Math.sqrt(dx * dx + dy * dy) - r); // hypot is far slower
    }
  }
  return clearance;
}

/** Bends to try, the flattest first. Arrows of a pair stay on their own side. */
function listBends(isPair: boolean): readonly number[] {
  const bends = [isPair ? PAIR_BEND : 0];
  for (let bend = BEND_STEP; bend <= MAX_BEND; bend += BEND_STEP) {
    bends.push(bend);
    if (!isPair) {
      bends.push(-bend);
    }
  }
  return bends;
}

/** Takes the flattest arrow that is clear of all obstacles, or else the one with the most space. */
function routeArrow(
  from: Point,
  to: Point,
  isPair: boolean,
  label: string,
  obstacles: readonly Circle[],
): EdgeCurve {
  let best: EdgeCurve | null = null;
  let bestClearance = Number.NEGATIVE_INFINITY;
  for (const bend of listBends(isPair)) {
    const curve = createArrow(from, to, bend, label);
    const clearance = measureClearance(curve.outline, obstacles, CLEARANCE);
    if (clearance >= CLEARANCE) {
      return curve;
    }
    if (best === null || clearance > bestClearance) {
      best = curve;
      bestClearance = clearance;
    }
  }
  return best!;
}

/** Combines the transitions between the same states and finds a readable way for each arrow. */
export function layoutEdges(
  states: readonly AutomatonState[],
  transitions: readonly AutomatonTransition[],
): readonly GraphEdge[] {
  const stateById = new Map(states.map((s) => [s.id, s]));
  const byPair = new Map<string, AutomatonTransition[]>();
  for (const t of transitions) {
    if (!stateById.has(t.from) || !stateById.has(t.to)) {
      continue;
    }
    const key = `${t.from}\0${t.to}`;
    const list = byPair.get(key);
    if (list === undefined) {
      byPair.set(key, [t]);
    } else {
      list.push(t);
    }
  }

  const loops: Circle[] = states
    .filter((s) => byPair.has(`${s.id}\0${s.id}`))
    .map((s) => ({ x: s.x, y: s.y - NODE_RADIUS - LOOP_HEIGHT / 2, r: LOOP_RADIUS }));

  return [...byPair].map(([key, list]) => {
    const { from, to } = list[0]!;
    const fromState = stateById.get(from)!;
    const toState = stateById.get(to)!;
    const label = [...new Set(list.map((t) => formatTransitionSymbol(t.symbol)))].sort().join(", ");
    const obstacles = [
      ...states.filter((s) => s.id !== from && s.id !== to).map((s) => ({ x: s.x, y: s.y, r: NODE_RADIUS })),
      ...loops,
    ];
    const curve =
      from === to
        ? createLoop(fromState, label)
        : routeArrow(fromState, toState, byPair.has(`${to}\0${from}`), label, obstacles);
    return { key, from, to, transitions: list, label, ...curve };
  });
}

export interface AutomatonViewBox {
  readonly minX: number;
  readonly minY: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Computes a tight padded SVG viewBox covering all states, start arrows, edges and
 * edge labels so the entire automaton fits cleanly inside any viewport size or
 * aspect ratio (Issue #105).
 */
export function computeAutomatonViewBox(
  states: readonly AutomatonState[],
  transitions: readonly AutomatonTransition[],
  padding = 24,
): AutomatonViewBox {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  const includePoint = (x: number, y: number, margin: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return;
    }
    minX = Math.min(minX, x - margin);
    minY = Math.min(minY, y - margin);
    maxX = Math.max(maxX, x + margin);
    maxY = Math.max(maxY, y + margin);
  };

  for (const s of states) {
    includePoint(s.x, s.y, NODE_RADIUS + 6);
    if (s.isStart) {
      includePoint(s.x - NODE_RADIUS - 36, s.y, 6);
    }
  }
  for (const edge of layoutEdges(states, transitions)) {
    for (const point of edge.outline) {
      includePoint(point.x, point.y, 6);
    }
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
    return { minX: 0, minY: 0, width: 320, height: 200 };
  }

  const rawWidth = maxX - minX + padding * 2;
  const rawHeight = maxY - minY + padding * 2;
  const width = Math.max(200, rawWidth);
  const height = Math.max(140, rawHeight);
  return {
    minX: Math.floor(minX - padding - (width - rawWidth) / 2),
    minY: Math.floor(minY - padding - (height - rawHeight) / 2),
    width: Math.ceil(width),
    height: Math.ceil(height),
  };
}
