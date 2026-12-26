import type { InsertionPoint } from "./selection.js";

/**
 * Geometry of dragging blocks by their grip: where a block would land and when the program scrolls.
 * All positions are viewport pixels. Pure: zero DOM, zero Preact, zero `node:*` imports.
 */

export interface Box {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

export interface Pointer {
  readonly x: number;
  readonly y: number;
}

/** A place on screen where the dragged block could go. */
export interface DropPlace {
  readonly point: InsertionPoint;
  readonly box: Box;
  /** Seams attract from anywhere in the program; "+ Sonst" and folded scripts have to be hit. */
  readonly isMagnetic: boolean;
}

export type DropTarget =
  | { readonly kind: "place"; readonly point: InsertionPoint }
  | { readonly kind: "bin"; readonly bin: "button" | "palette" };

export interface DropZones {
  /** Visible part of the program. */
  readonly program: Box;
  readonly places: readonly DropPlace[];
  /** Small bin button; wins over everything else. */
  readonly binButton: Box | null;
  /** Open palette, which takes blocks back while one is dragged. */
  readonly palette: Box | null;
}

/** Moving less than this is a tap on the grip. */
const DRAG_START_PX = 6;
/** How far a finger may stray. The grips sit right next to a palette on the left. */
const PROGRAM_MARGIN_PX = 40;
const SCROLL_EDGE_PX = 56;
const SCROLL_SPEED_PX_PER_S = { min: 120, max: 900 } as const;

export function isDragStart(start: Pointer, now: Pointer): boolean {
  return Math.hypot(now.x - start.x, now.y - start.y) >= DRAG_START_PX;
}

function contains(box: Box | null, { x, y }: Pointer, margin = 0): boolean {
  return (
    box !== null &&
    x >= box.left - margin &&
    x <= box.right + margin &&
    y >= box.top - margin &&
    y <= box.bottom + margin
  );
}

/** Only what can be seen takes blocks, not what is scrolled out of the program. */
function isVisible({ box }: DropPlace, program: Box): boolean {
  const middle = (box.top + box.bottom) / 2;
  return middle >= program.top && middle <= program.bottom;
}

/**
 * Finds out what happens if the block is released here; `null` puts it back where it was.
 * No two seams share a height, so the nearest one switches exactly in the middle of the row
 * between them, as in the Parsons widget (`computeTargetIndexFromPointerY`).
 */
export function findDropTarget(pointer: Pointer, zones: DropZones): DropTarget | null {
  if (contains(zones.binButton, pointer)) {
    return { kind: "bin", bin: "button" };
  }
  const { program } = zones;
  const isNearProgram = contains(program, pointer, PROGRAM_MARGIN_PX);
  const isBesideProgram = isNearProgram && pointer.y >= program.top && pointer.y < program.bottom;
  if (contains(zones.palette, pointer) && !isBesideProgram) {
    return { kind: "bin", bin: "palette" };
  }
  if (!isNearProgram) {
    return null;
  }
  const hit = contains(program, pointer)
    ? zones.places.find((place) => !place.isMagnetic && contains(place.box, pointer))
    : undefined;
  if (hit !== undefined) {
    return { kind: "place", point: hit.point };
  }
  let nearest: DropPlace | null = null;
  let shortest = Infinity;
  for (const place of zones.places) {
    const distance = Math.max(place.box.top - pointer.y, pointer.y - place.box.bottom, 0);
    if (place.isMagnetic && isVisible(place, program) && distance < shortest) {
      nearest = place;
      shortest = distance;
    }
  }
  return nearest === null ? null : { kind: "place", point: nearest.point };
}

/**
 * Scroll speed in pixels per second while the pointer is near the upper (negative) or lower edge
 * of the program. Picking up a block that already lies there does not scroll by itself: the
 * pointer has to move towards the edge.
 */
export function getScrollSpeed(start: Pointer, pointer: Pointer, program: Box): number {
  if (!contains(program, pointer, PROGRAM_MARGIN_PX)) {
    return 0;
  }
  const speedAt = (depth: number): number => {
    const { min, max } = SCROLL_SPEED_PX_PER_S;
    return min + (max - min) * Math.min(1, depth / SCROLL_EDGE_PX);
  };
  const above = program.top + SCROLL_EDGE_PX - pointer.y;
  const below = pointer.y - (program.bottom - SCROLL_EDGE_PX);
  if (above > 0 && pointer.y < start.y) {
    return -speedAt(above);
  }
  return below > 0 && pointer.y > start.y ? speedAt(below) : 0;
}
