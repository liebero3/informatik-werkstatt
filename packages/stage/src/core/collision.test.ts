import { describe, expect, it } from "vitest";
import {
  SpatialHash,
  computeShapeBroadPhaseAabb,
  testAabbVsAabb,
  testCircleVsAabb,
  testCircleVsCircle,
  testCircleVsObb,
  testObbVsObb,
  testShapes,
  type CollisionShape,
} from "./collision.js";
import { StagePrng } from "./prng.js";

describe("Narrow-phase collision detection (AABB, Circle, SAT OBB)", () => {
  it("computes exact MTV for AABB vs AABB", () => {
    const a = { kind: "aabb" as const, cx: 10, cy: 10, halfW: 10, halfH: 10 };
    const b = { kind: "aabb" as const, cx: 25, cy: 12, halfW: 10, halfH: 10 };
    const hit = testAabbVsAabb(a, b);
    expect(hit.collided).toBe(true);
    expect(hit.normalX).toBe(-1);
    expect(hit.normalY).toBe(0);
    expect(hit.depth).toBeCloseTo(5, 6);

    // Separating A by (+normalX * depth, +normalY * depth) resolves penetration
    const resolved = testAabbVsAabb(
      { ...a, cx: a.cx + hit.normalX * hit.depth, cy: a.cy + hit.normalY * hit.depth },
      b,
    );
    expect(resolved.collided).toBe(false);
  });

  it("computes exact MTV for Circle vs Circle including concentric edge case", () => {
    const c1 = { kind: "circle" as const, cx: 0, cy: 0, radius: 10 };
    const c2 = { kind: "circle" as const, cx: 15, cy: 0, radius: 10 };
    const hit = testCircleVsCircle(c1, c2);
    expect(hit.collided).toBe(true);
    expect(hit.normalX).toBeCloseTo(-1, 6);
    expect(hit.normalY).toBeCloseTo(0, 6);
    expect(hit.depth).toBeCloseTo(5, 6);

    // Separated
    expect(testCircleVsCircle(c1, { ...c2, cx: 21 }).collided).toBe(false);

    // Concentric circles still produce a valid unit normal and depth = rSum
    const conc = testCircleVsCircle(c1, { kind: "circle", cx: 0, cy: 0, radius: 5 });
    expect(conc.collided).toBe(true);
    expect(Math.hypot(conc.normalX, conc.normalY)).toBeCloseTo(1, 6);
    expect(conc.depth).toBeCloseTo(15, 6);
  });

  it("computes exact MTV for Circle vs AABB (corner, edge, and interior center)", () => {
    const box = { kind: "aabb" as const, cx: 0, cy: 0, halfW: 20, halfH: 10 };

    // Corner overlap
    const cornerCircle = { kind: "circle" as const, cx: 23, cy: 14, radius: 6 };
    const cornerHit = testCircleVsAabb(cornerCircle, box);
    expect(cornerHit.collided).toBe(true);
    expect(cornerHit.depth).toBeCloseTo(1, 6); // dist to (20,10) is 5, radius 6 => depth 1
    expect(cornerHit.normalX).toBeCloseTo(0.6, 6);
    expect(cornerHit.normalY).toBeCloseTo(0.8, 6);

    // Circle center inside box
    const insideCircle = { kind: "circle" as const, cx: 2, cy: 8, radius: 5 };
    const insideHit = testCircleVsAabb(insideCircle, box);
    expect(insideHit.collided).toBe(true);
    expect(insideHit.normalX).toBe(0);
    expect(insideHit.normalY).toBe(1);
    expect(insideHit.depth).toBeCloseTo(7, 6);
  });

  it("handles rotated OBB vs OBB via SAT accurately (no AABB false positives)", () => {
    // Two 45-degree rotated thin bars whose broad-phase AABBs overlap, but OBBs do NOT touch
    const rad45 = Math.PI / 4;
    const obbA = { kind: "obb" as const, cx: 0, cy: 0, halfW: 40, halfH: 4, rotRad: rad45 };
    const obbB = { kind: "obb" as const, cx: 0, cy: 20, halfW: 40, halfH: 4, rotRad: rad45 };

    // Broad-phase AABBs overlap
    const aabbA = computeShapeBroadPhaseAabb(obbA);
    const aabbB = computeShapeBroadPhaseAabb(obbB);
    expect(aabbA.maxY > aabbB.minY && aabbB.maxY > aabbA.minY).toBe(true);

    // SAT proves they are separated!
    expect(testObbVsObb(obbA, obbB).collided).toBe(false);

    // Move obbB closer so they intersect
    const obbC = { kind: "obb" as const, cx: 0, cy: 8, halfW: 40, halfH: 4, rotRad: rad45 };
    const hit = testObbVsObb(obbA, obbC);
    expect(hit.collided).toBe(true);
    expect(hit.depth).toBeGreaterThan(0);

    // Applying MTV separates them cleanly
    const separated = testObbVsObb(
      {
        ...obbA,
        cx: obbA.cx + hit.normalX * (hit.depth + 1e-4),
        cy: obbA.cy + hit.normalY * (hit.depth + 1e-4),
      },
      obbC,
    );
    expect(separated.collided).toBe(false);
  });

  it("handles Circle vs rotated OBB and symmetric testShapes dispatch", () => {
    const obb = { kind: "obb" as const, cx: 100, cy: 100, halfW: 30, halfH: 10, rotRad: Math.PI / 4 };
    const circle = { kind: "circle" as const, cx: 112, cy: 112, radius: 5 };
    const hit1 = testCircleVsObb(circle, obb);
    const hit2 = testShapes(obb, circle);
    expect(hit1.collided).toBe(true);
    expect(hit2.collided).toBe(true);
    expect(hit1.depth).toBeCloseTo(hit2.depth, 6);
    expect(hit1.normalX).toBeCloseTo(-hit2.normalX, 6);
    expect(hit1.normalY).toBeCloseTo(-hit2.normalY, 6);
  });
});

describe("SpatialHash broad-phase equivalence", () => {
  it("matches brute-force O(N^2) collision pairs 100% across 200 random mixed-shape sprites", () => {
    const prng = new StagePrng(987654);
    const shapes: Array<{ id: number; shape: CollisionShape }> = [];

    for (let id = 1; id <= 200; id++) {
      const kindRoll = prng.nextInt(0, 2);
      const cx = prng.nextRange(0, 800);
      const cy = prng.nextRange(0, 600);
      if (kindRoll === 0) {
        shapes.push({
          id,
          shape: {
            kind: "aabb",
            cx,
            cy,
            halfW: prng.nextRange(8, 28),
            halfH: prng.nextRange(8, 28),
          },
        });
      } else if (kindRoll === 1) {
        shapes.push({
          id,
          shape: {
            kind: "circle",
            cx,
            cy,
            radius: prng.nextRange(8, 26),
          },
        });
      } else {
        shapes.push({
          id,
          shape: {
            kind: "obb",
            cx,
            cy,
            halfW: prng.nextRange(10, 30),
            halfH: prng.nextRange(6, 20),
            rotRad: prng.nextRange(0, Math.PI * 2),
          },
        });
      }
    }

    // Brute-force O(N^2) ground truth
    const brutePairs: string[] = [];
    for (let i = 0; i < shapes.length; i++) {
      for (let j = i + 1; j < shapes.length; j++) {
        const a = shapes[i]!;
        const b = shapes[j]!;
        if (testShapes(a.shape, b.shape).collided) {
          brutePairs.push(`${a.id}:${b.id}`);
        }
      }
    }

    // SpatialHash broad-phase + narrow-phase
    const hash = new SpatialHash(64);
    const byId = new Map<number, CollisionShape>();
    for (const item of shapes) {
      byId.set(item.id, item.shape);
      hash.insert(item.id, computeShapeBroadPhaseAabb(item.shape));
    }

    const hashPairs: string[] = [];
    const candidatePairs = hash.queryPairs();
    for (const [idA, idB] of candidatePairs) {
      expect(idA).toBeLessThan(idB);
      if (testShapes(byId.get(idA)!, byId.get(idB)!).collided) {
        hashPairs.push(`${idA}:${idB}`);
      }
    }

    expect(brutePairs.length).toBeGreaterThan(20);
    expect(hashPairs).toEqual(brutePairs);
  });

  it("handles NaN/Infinity coordinates and giant AABBs safely without hanging or OOM", () => {
    const hash = new SpatialHash(64);
    // Non-finite AABBs must be ignored safely
    hash.insert(1, { minX: Number.NaN, minY: 0, maxX: 10, maxY: 10 });
    hash.insert(2, { minX: Number.NEGATIVE_INFINITY, minY: 0, maxX: Number.POSITIVE_INFINITY, maxY: 10 });
    expect(hash.queryAabb({ minX: Number.NaN, minY: 0, maxX: 10, maxY: 10 })).toEqual([]);
    expect(hash.queryPairs()).toEqual([]);

    // Giant AABB exceeding MAX_CELLS_PER_BODY falls back to oversized set without OOM
    hash.insert(10, { minX: 0, minY: 0, maxX: 10, maxY: 10 });
    hash.insert(20, { minX: -1e9, minY: -1e9, maxX: 1e9, maxY: 1e9 });
    expect(hash.queryAabb({ minX: 0, minY: 0, maxX: 5, maxY: 5 })).toEqual([10, 20]);
    expect(hash.queryPairs()).toEqual([[10, 20]]);

    // All narrow-phase tests return NO_COLLISION on NaN or Infinity inputs
    const validBox = { kind: "aabb" as const, cx: 0, cy: 0, halfW: 10, halfH: 10 };
    const validCircle = { kind: "circle" as const, cx: 0, cy: 0, radius: 10 };
    const validObb = { kind: "obb" as const, cx: 0, cy: 0, halfW: 10, halfH: 10, rotRad: 0.5 };

    expect(testAabbVsAabb({ ...validBox, cx: Number.NaN }, validBox).collided).toBe(false);
    expect(testCircleVsCircle({ ...validCircle, radius: Number.POSITIVE_INFINITY }, validCircle).collided).toBe(false);
    expect(testCircleVsAabb({ ...validCircle, cy: Number.NaN }, validBox).collided).toBe(false);
    expect(testCircleVsObb(validCircle, { ...validObb, rotRad: Number.NaN }).collided).toBe(false);
    expect(testObbVsObb({ ...validObb, halfW: Number.POSITIVE_INFINITY }, validObb).collided).toBe(false);
  });
});
