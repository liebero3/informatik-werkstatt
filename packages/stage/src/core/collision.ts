/**
 * Zero-DOM broad-phase Spatial Hash Grid and exact narrow-phase 2D collision detection
 * (AABB, Circle, and rotated OBB via Separating Axis Theorem).
 *
 * Normal convention: `normal = (normalX, normalY)` is a unit vector pointing from shape B
 * toward shape A, so translating shape A by `(+normalX * depth, +normalY * depth)` resolves
 * the penetration along the Minimum Translation Vector (MTV).
 */

export interface CollisionInfo {
  readonly collided: boolean;
  readonly normalX: number;
  readonly normalY: number;
  readonly depth: number;
}

export const NO_COLLISION: CollisionInfo = {
  collided: false,
  normalX: 0,
  normalY: 0,
  depth: 0,
};

export interface Aabb {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

export interface AabbShape {
  readonly kind: "aabb";
  readonly cx: number;
  readonly cy: number;
  readonly halfW: number;
  readonly halfH: number;
}

export interface CircleShape {
  readonly kind: "circle";
  readonly cx: number;
  readonly cy: number;
  readonly radius: number;
}

export interface ObbShape {
  readonly kind: "obb";
  readonly cx: number;
  readonly cy: number;
  readonly halfW: number;
  readonly halfH: number;
  readonly rotRad: number;
}

export type CollisionShape = AabbShape | CircleShape | ObbShape;

/** Hard cap on spatial-hash cells touched per insert/query to prevent OOM on giant AABBs. */
export const MAX_CELLS_PER_BODY = 1024;

function isFiniteAabb(aabb: Aabb): boolean {
  return (
    Number.isFinite(aabb.minX) &&
    Number.isFinite(aabb.minY) &&
    Number.isFinite(aabb.maxX) &&
    Number.isFinite(aabb.maxY) &&
    aabb.minX <= aabb.maxX &&
    aabb.minY <= aabb.maxY
  );
}

function clamp(v: number, lo: number, hi: number): number {
  if (v < lo) return lo;
  if (v > hi) return hi;
  return v;
}

function flipCollision(info: CollisionInfo): CollisionInfo {
  if (!info.collided) return NO_COLLISION;
  return {
    collided: true,
    normalX: -info.normalX,
    normalY: -info.normalY,
    depth: info.depth,
  };
}

/**
 * Computes the tight world-space bounding AABB for any `CollisionShape` (used by `SpatialHash`).
 */
export function computeShapeBroadPhaseAabb(shape: CollisionShape): Aabb {
  switch (shape.kind) {
    case "aabb": {
      const hw = Math.max(0, shape.halfW);
      const hh = Math.max(0, shape.halfH);
      return {
        minX: shape.cx - hw,
        minY: shape.cy - hh,
        maxX: shape.cx + hw,
        maxY: shape.cy + hh,
      };
    }
    case "circle": {
      const r = Math.max(0, shape.radius);
      return {
        minX: shape.cx - r,
        minY: shape.cy - r,
        maxX: shape.cx + r,
        maxY: shape.cy + r,
      };
    }
    case "obb": {
      const hw = Math.max(0, shape.halfW);
      const hh = Math.max(0, shape.halfH);
      const c = Math.abs(Math.cos(shape.rotRad));
      const s = Math.abs(Math.sin(shape.rotRad));
      const extX = c * hw + s * hh;
      const extY = s * hw + c * hh;
      return {
        minX: shape.cx - extX,
        minY: shape.cy - extY,
        maxX: shape.cx + extX,
        maxY: shape.cy + extY,
      };
    }
  }
}

/**
 * Narrow-phase AABB vs AABB test.
 */
export function testAabbVsAabb(a: AabbShape, b: AabbShape): CollisionInfo {
  if (
    !Number.isFinite(a.cx) ||
    !Number.isFinite(a.cy) ||
    !Number.isFinite(a.halfW) ||
    !Number.isFinite(a.halfH) ||
    !Number.isFinite(b.cx) ||
    !Number.isFinite(b.cy) ||
    !Number.isFinite(b.halfW) ||
    !Number.isFinite(b.halfH) ||
    a.halfW < 0 ||
    a.halfH < 0 ||
    b.halfW < 0 ||
    b.halfH < 0
  ) {
    return NO_COLLISION;
  }
  const dx = a.cx - b.cx;
  const dy = a.cy - b.cy;
  const overlapX = a.halfW + b.halfW - Math.abs(dx);
  if (overlapX <= 0) return NO_COLLISION;
  const overlapY = a.halfH + b.halfH - Math.abs(dy);
  if (overlapY <= 0) return NO_COLLISION;

  if (overlapX <= overlapY) {
    return {
      collided: true,
      normalX: dx >= 0 ? 1 : -1,
      normalY: 0,
      depth: overlapX,
    };
  }
  return {
    collided: true,
    normalX: 0,
    normalY: dy >= 0 ? 1 : -1,
    depth: overlapY,
  };
}

/**
 * Narrow-phase Circle vs Circle test.
 */
export function testCircleVsCircle(a: CircleShape, b: CircleShape): CollisionInfo {
  if (
    !Number.isFinite(a.cx) ||
    !Number.isFinite(a.cy) ||
    !Number.isFinite(a.radius) ||
    !Number.isFinite(b.cx) ||
    !Number.isFinite(b.cy) ||
    !Number.isFinite(b.radius) ||
    a.radius < 0 ||
    b.radius < 0
  ) {
    return NO_COLLISION;
  }
  const dx = a.cx - b.cx;
  const dy = a.cy - b.cy;
  const rSum = a.radius + b.radius;
  const distSq = dx * dx + dy * dy;
  if (distSq >= rSum * rSum) return NO_COLLISION;

  const dist = Math.sqrt(distSq);
  if (dist < 1e-9) {
    return { collided: true, normalX: 1, normalY: 0, depth: rSum };
  }
  return {
    collided: true,
    normalX: dx / dist,
    normalY: dy / dist,
    depth: rSum - dist,
  };
}

/**
 * Narrow-phase Circle vs AABB test. Normal points from AABB toward Circle.
 */
export function testCircleVsAabb(circle: CircleShape, box: AabbShape): CollisionInfo {
  if (
    !Number.isFinite(circle.cx) ||
    !Number.isFinite(circle.cy) ||
    !Number.isFinite(circle.radius) ||
    !Number.isFinite(box.cx) ||
    !Number.isFinite(box.cy) ||
    !Number.isFinite(box.halfW) ||
    !Number.isFinite(box.halfH) ||
    circle.radius < 0 ||
    box.halfW < 0 ||
    box.halfH < 0
  ) {
    return NO_COLLISION;
  }
  const dx = circle.cx - box.cx;
  const dy = circle.cy - box.cy;
  const clampedX = clamp(dx, -box.halfW, box.halfW);
  const clampedY = clamp(dy, -box.halfH, box.halfH);
  const diffX = dx - clampedX;
  const diffY = dy - clampedY;
  const distSq = diffX * diffX + diffY * diffY;

  if (distSq > 0) {
    if (distSq >= circle.radius * circle.radius) return NO_COLLISION;
    const dist = Math.sqrt(distSq);
    return {
      collided: true,
      normalX: diffX / dist,
      normalY: diffY / dist,
      depth: circle.radius - dist,
    };
  }

  // Circle center lies inside or on the boundary of the box: resolve along shallowest axis
  const penX = box.halfW - Math.abs(dx);
  const penY = box.halfH - Math.abs(dy);
  if (penX <= penY) {
    return {
      collided: true,
      normalX: dx >= 0 ? 1 : -1,
      normalY: 0,
      depth: penX + circle.radius,
    };
  }
  return {
    collided: true,
    normalX: 0,
    normalY: dy >= 0 ? 1 : -1,
    depth: penY + circle.radius,
  };
}

/**
 * Narrow-phase Circle vs rotated OBB test by transforming the circle into OBB-local space.
 */
export function testCircleVsObb(circle: CircleShape, obb: ObbShape): CollisionInfo {
  if (
    !Number.isFinite(circle.cx) ||
    !Number.isFinite(circle.cy) ||
    !Number.isFinite(circle.radius) ||
    !Number.isFinite(obb.cx) ||
    !Number.isFinite(obb.cy) ||
    !Number.isFinite(obb.halfW) ||
    !Number.isFinite(obb.halfH) ||
    !Number.isFinite(obb.rotRad) ||
    circle.radius < 0 ||
    obb.halfW < 0 ||
    obb.halfH < 0
  ) {
    return NO_COLLISION;
  }
  const cos = Math.cos(obb.rotRad);
  const sin = Math.sin(obb.rotRad);
  const relX = circle.cx - obb.cx;
  const relY = circle.cy - obb.cy;

  // Rotate into OBB local frame (-rotRad)
  const localCx = relX * cos + relY * sin;
  const localCy = -relX * sin + relY * cos;

  const localRes = testCircleVsAabb(
    { kind: "circle", cx: localCx, cy: localCy, radius: circle.radius },
    { kind: "aabb", cx: 0, cy: 0, halfW: obb.halfW, halfH: obb.halfH },
  );
  if (!localRes.collided) return NO_COLLISION;

  // Rotate MTV normal back to world space (+rotRad)
  const worldNx = localRes.normalX * cos - localRes.normalY * sin;
  const worldNy = localRes.normalX * sin + localRes.normalY * cos;
  return {
    collided: true,
    normalX: worldNx,
    normalY: worldNy,
    depth: localRes.depth,
  };
}

/**
 * Narrow-phase OBB vs OBB test using the Separating Axis Theorem (SAT) across all 4 face normals.
 */
export function testObbVsObb(a: ObbShape, b: ObbShape): CollisionInfo {
  if (
    !Number.isFinite(a.cx) ||
    !Number.isFinite(a.cy) ||
    !Number.isFinite(a.halfW) ||
    !Number.isFinite(a.halfH) ||
    !Number.isFinite(a.rotRad) ||
    !Number.isFinite(b.cx) ||
    !Number.isFinite(b.cy) ||
    !Number.isFinite(b.halfW) ||
    !Number.isFinite(b.halfH) ||
    !Number.isFinite(b.rotRad) ||
    a.halfW < 0 ||
    a.halfH < 0 ||
    b.halfW < 0 ||
    b.halfH < 0
  ) {
    return NO_COLLISION;
  }
  const cosA = Math.cos(a.rotRad);
  const sinA = Math.sin(a.rotRad);
  const cosB = Math.cos(b.rotRad);
  const sinB = Math.sin(b.rotRad);

  const ax0x = cosA;
  const ax0y = sinA;
  const ax1x = -sinA;
  const ax1y = cosA;

  const bx0x = cosB;
  const bx0y = sinB;
  const bx1x = -sinB;
  const bx1y = cosB;

  const tx = a.cx - b.cx;
  const ty = a.cy - b.cy;

  let minOverlap = Number.POSITIVE_INFINITY;
  let bestNx = 1;
  let bestNy = 0;

  // Inline test of the 4 candidate separating axes without heap allocations
  for (let axisIdx = 0; axisIdx < 4; axisIdx++) {
    let nx: number;
    let ny: number;
    if (axisIdx === 0) {
      nx = ax0x;
      ny = ax0y;
    } else if (axisIdx === 1) {
      nx = ax1x;
      ny = ax1y;
    } else if (axisIdx === 2) {
      nx = bx0x;
      ny = bx0y;
    } else {
      nx = bx1x;
      ny = bx1y;
    }

    const rA =
      a.halfW * Math.abs(ax0x * nx + ax0y * ny) +
      a.halfH * Math.abs(ax1x * nx + ax1y * ny);
    const rB =
      b.halfW * Math.abs(bx0x * nx + bx0y * ny) +
      b.halfH * Math.abs(bx1x * nx + bx1y * ny);
    const proj = tx * nx + ty * ny;
    const overlap = rA + rB - Math.abs(proj);

    if (overlap <= 0) {
      return NO_COLLISION;
    }

    if (overlap < minOverlap) {
      minOverlap = overlap;
      if (proj >= 0) {
        bestNx = nx;
        bestNy = ny;
      } else {
        bestNx = -nx;
        bestNy = -ny;
      }
    }
  }

  return {
    collided: true,
    normalX: bestNx,
    normalY: bestNy,
    depth: minOverlap,
  };
}

/**
 * Unified narrow-phase collision test for any pair of `CollisionShape` values.
 */
export function testShapes(a: CollisionShape, b: CollisionShape): CollisionInfo {
  if (a.kind === "aabb") {
    if (b.kind === "aabb") return testAabbVsAabb(a, b);
    if (b.kind === "circle") return flipCollision(testCircleVsAabb(b, a));
    return testObbVsObb(
      { kind: "obb", cx: a.cx, cy: a.cy, halfW: a.halfW, halfH: a.halfH, rotRad: 0 },
      b,
    );
  }
  if (a.kind === "circle") {
    if (b.kind === "circle") return testCircleVsCircle(a, b);
    if (b.kind === "aabb") return testCircleVsAabb(a, b);
    return testCircleVsObb(a, b);
  }
  // a.kind === "obb"
  if (b.kind === "obb") return testObbVsObb(a, b);
  if (b.kind === "aabb") {
    return testObbVsObb(a, {
      kind: "obb",
      cx: b.cx,
      cy: b.cy,
      halfW: b.halfW,
      halfH: b.halfH,
      rotRad: 0,
    });
  }
  return flipCollision(testCircleVsObb(b, a));
}

/**
 * Uniform-cell Spatial Hash Grid for deterministic O(N) broad-phase pair generation.
 */
export class SpatialHash {
  readonly cellSize: number;
  private readonly invCellSize: number;
  private readonly buckets = new Map<string, number[]>();
  private readonly oversized = new Set<number>();
  private readonly allIds = new Set<number>();

  constructor(cellSize = 64) {
    this.cellSize = Number.isFinite(cellSize) && cellSize >= 1 ? cellSize : 64;
    this.invCellSize = 1 / this.cellSize;
  }

  clear(): void {
    this.buckets.clear();
    this.oversized.clear();
    this.allIds.clear();
  }

  insert(id: number, aabb: Aabb): void {
    if (!isFiniteAabb(aabb)) return;
    const minCx = Math.floor(aabb.minX * this.invCellSize);
    const maxCx = Math.floor(aabb.maxX * this.invCellSize);
    const minCy = Math.floor(aabb.minY * this.invCellSize);
    const maxCy = Math.floor(aabb.maxY * this.invCellSize);

    const spanX = maxCx - minCx + 1;
    const spanY = maxCy - minCy + 1;
    this.allIds.add(id);

    if (
      !Number.isFinite(spanX) ||
      !Number.isFinite(spanY) ||
      spanX <= 0 ||
      spanY <= 0 ||
      spanX > MAX_CELLS_PER_BODY ||
      spanY > MAX_CELLS_PER_BODY ||
      spanX * spanY > MAX_CELLS_PER_BODY
    ) {
      this.oversized.add(id);
      return;
    }

    for (let cy = minCy; cy <= maxCy; cy++) {
      for (let cx = minCx; cx <= maxCx; cx++) {
        const key = `${cx},${cy}`;
        let bucket = this.buckets.get(key);
        if (bucket === undefined) {
          bucket = [];
          this.buckets.set(key, bucket);
        }
        bucket.push(id);
      }
    }
  }

  /**
   * Returns all unique IDs occupying any cell overlapped by `aabb`, sorted ascending.
   */
  queryAabb(aabb: Aabb): number[] {
    if (!isFiniteAabb(aabb)) return [];
    const minCx = Math.floor(aabb.minX * this.invCellSize);
    const maxCx = Math.floor(aabb.maxX * this.invCellSize);
    const minCy = Math.floor(aabb.minY * this.invCellSize);
    const maxCy = Math.floor(aabb.maxY * this.invCellSize);

    const spanX = maxCx - minCx + 1;
    const spanY = maxCy - minCy + 1;
    if (
      !Number.isFinite(spanX) ||
      !Number.isFinite(spanY) ||
      spanX <= 0 ||
      spanY <= 0 ||
      spanX > MAX_CELLS_PER_BODY ||
      spanY > MAX_CELLS_PER_BODY ||
      spanX * spanY > MAX_CELLS_PER_BODY
    ) {
      return Array.from(this.allIds).sort((a, b) => a - b);
    }

    const found = new Set<number>(this.oversized);
    for (let cy = minCy; cy <= maxCy; cy++) {
      for (let cx = minCx; cx <= maxCx; cx++) {
        const bucket = this.buckets.get(`${cx},${cy}`);
        if (bucket === undefined) continue;
        for (let i = 0; i < bucket.length; i++) {
          found.add(bucket[i]!);
        }
      }
    }
    return Array.from(found).sort((a, b) => a - b);
  }

  /**
   * Generates all unique candidate collision pairs `(minId, maxId)` in deterministic sorted order.
   */
  queryPairs(): Array<readonly [number, number]> {
    const seen = new Set<string>();
    const pairs: Array<readonly [number, number]> = [];

    const addPair = (idA: number, idB: number): void => {
      if (idA === idB) return;
      const lo = idA < idB ? idA : idB;
      const hi = idA < idB ? idB : idA;
      const pairKey = `${lo}:${hi}`;
      if (!seen.has(pairKey)) {
        seen.add(pairKey);
        pairs.push([lo, hi]);
      }
    };

    for (const bucket of this.buckets.values()) {
      const len = bucket.length;
      if (len < 2) continue;
      for (let i = 0; i < len; i++) {
        const idA = bucket[i]!;
        for (let j = i + 1; j < len; j++) {
          addPair(idA, bucket[j]!);
        }
      }
    }

    if (this.oversized.size > 0) {
      for (const bigId of this.oversized) {
        for (const otherId of this.allIds) {
          addPair(bigId, otherId);
        }
      }
    }

    pairs.sort((p1, p2) => (p1[0] !== p2[0] ? p1[0] - p2[0] : p1[1] - p2[1]));
    return pairs;
  }
}
