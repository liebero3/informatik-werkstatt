import { describe, expect, it } from "vitest";
import { GridWorldEngine, PixelCanvasEngine } from "@oide/stage/core";
import {
  DEFAULT_SPRITE_PALETTE,
  MAX_FRAMES,
  SPRITE_SCHEMA,
  SpriteValidationError,
  addSpriteFrame,
  computeTightHitbox,
  createEmptySprite,
  createStarterRobotSprite,
  deleteSpriteFrame,
  exportSpriteFrameSvg,
  floodFill,
  paintPixel,
  parseSpriteDocument,
  resizeSprite,
  serializeSpriteDocument,
  spriteFrameToRgba,
  updateSpriteHitbox,
  type SpriteDocument,
} from "./sprite-doc.js";
import {
  GRID_EDITOR_MAX_DIM,
  GRID_EDITOR_MIN_DIM,
  createEmptyGridLevel,
  createStarterMazeLevel,
  parseGridLevel,
  resizeGridLevel,
  serializeGridLevel,
  setGridActorDirection,
  setGridCellTool,
  validateGridLevel,
} from "./grid-editor-doc.js";

describe("sprite-doc (oide.sprite.v1)", () => {
  it("creates and round-trips starter 16x16 2-frame robot sprite", () => {
    const robot = createStarterRobotSprite();
    expect(robot.schema).toBe(SPRITE_SCHEMA);
    expect(robot.size).toBe(16);
    expect(robot.frames).toHaveLength(2);
    expect(robot.palette[0]).toBe(DEFAULT_SPRITE_PALETTE[0]);
    expect(robot.hitbox.width).toBeGreaterThan(0);
    expect(robot.hitbox.height).toBeGreaterThan(0);

    const json = serializeSpriteDocument(robot);
    const parsed = parseSpriteDocument(json);
    expect(parsed).toEqual(robot);
  });

  it("supports X-symmetry, Y-symmetry, and 4-way X+Y symmetry in paintPixel", () => {
    const base = createEmptySprite(16);

    const symX = paintPixel(base, 0, 2, 3, 4, { symmetryX: true });
    expect(symX.frames[0]![3 * 16 + 2]).toBe(4);
    expect(symX.frames[0]![3 * 16 + 13]).toBe(4);
    expect(symX.frames[0]![12 * 16 + 2]).toBe(0);
    // Original document remains unchanged (immutable)
    expect(base.frames[0]![3 * 16 + 2]).toBe(0);

    const symY = paintPixel(base, 0, 2, 3, 5, { symmetryY: true });
    expect(symY.frames[0]![3 * 16 + 2]).toBe(5);
    expect(symY.frames[0]![12 * 16 + 2]).toBe(5);
    expect(symY.frames[0]![3 * 16 + 13]).toBe(0);

    const symXY = paintPixel(base, 0, 1, 2, 7, { symmetryX: true, symmetryY: true });
    expect(symXY.frames[0]![2 * 16 + 1]).toBe(7);
    expect(symXY.frames[0]![2 * 16 + 14]).toBe(7);
    expect(symXY.frames[0]![13 * 16 + 1]).toBe(7);
    expect(symXY.frames[0]![13 * 16 + 14]).toBe(7);
  });

  it("performs iterative BFS floodFill with same-color no-op and full 64x64 fill", () => {
    // Enclosed box test on 16x16
    let doc = createEmptySprite(16);
    for (let i = 2; i <= 6; i += 1) {
      doc = paintPixel(doc, 0, i, 2, 1);
      doc = paintPixel(doc, 0, i, 6, 1);
      doc = paintPixel(doc, 0, 2, i, 1);
      doc = paintPixel(doc, 0, 6, i, 1);
    }

    const filled = floodFill(doc, 0, 4, 4, 3);
    expect(filled.frames[0]![4 * 16 + 4]).toBe(3);
    expect(filled.frames[0]![3 * 16 + 3]).toBe(3);
    expect(filled.frames[0]![5 * 16 + 5]).toBe(3);
    // Outside remains untouched
    expect(filled.frames[0]![0]).toBe(0);
    expect(filled.frames[0]![15 * 16 + 15]).toBe(0);

    // Same-color no-op returns exact same reference
    const noop = floodFill(filled, 0, 4, 4, 3);
    expect(noop).toBe(filled);

    // Full 64x64 fill (4,096 pixels) without stack overflow
    const large = createEmptySprite(64);
    const largeFilled = floodFill(large, 0, 0, 0, 5);
    expect(largeFilled.frames[0]!.every((px) => px === 5)).toBe(true);
  });

  it("computes tight hitbox for empty and non-empty sprites (both overloads)", () => {
    const empty = createEmptySprite(16);
    expect(computeTightHitbox(empty, 0)).toEqual({ x: 0, y: 0, width: 0, height: 0 });
    expect(computeTightHitbox(empty.frames[0]!, 16)).toEqual({ x: 0, y: 0, width: 0, height: 0 });

    let doc = paintPixel(empty, 0, 3, 4, 2);
    doc = paintPixel(doc, 0, 10, 12, 6);
    expect(computeTightHitbox(doc, 0)).toEqual({ x: 3, y: 4, width: 8, height: 9 });
    expect(computeTightHitbox(doc.frames[0]!, 16)).toEqual({ x: 3, y: 4, width: 8, height: 9 });
  });

  it("converts sprite frame to RGBA buffer compatible with PixelCanvasEngine", () => {
    let doc = createEmptySprite(16);
    doc = paintPixel(doc, 0, 2, 1, 3); // index 3 = #0072B2 (0, 114, 178, 255)
    const rgba = spriteFrameToRgba(doc, 0);
    expect(rgba).toBeInstanceOf(Uint8ClampedArray);
    expect(rgba.length).toBe(16 * 16 * 4);

    // Transparent pixel at (0, 0)
    expect(Array.from(rgba.slice(0, 4))).toEqual([0, 0, 0, 0]);
    // Painted pixel at (2, 1)
    const off = (1 * 16 + 2) * 4;
    expect(Array.from(rgba.slice(off, off + 4))).toEqual([0, 114, 178, 255]);

    // Directly blitable into PixelCanvasEngine
    const canvas = new PixelCanvasEngine(16, 16);
    canvas.blit({ width: 16, height: 16, data: rgba }, 0, 0);
    expect(canvas.getPixel(2, 1)).toEqual({ r: 0, g: 114, b: 178, a: 255 });
  });

  it("exports lossless XML-escaped SVG preventing attribute and title injection", () => {
    const base = paintPixel(createEmptySprite(16), 0, 1, 2, 3);
    const maliciousDoc: SpriteDocument = {
      ...base,
      palette: base.palette.map((c, idx) => (idx === 3 ? '" onload="alert(1)' : c)),
      meta: { title: `<script>alert("xss")</script> & 'test'` },
    };

    const svg = exportSpriteFrameSvg(maliciousDoc, 0);
    expect(svg).toContain('viewBox="0 0 16 16"');
    expect(svg).not.toContain("<script>");
    expect(svg).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; &amp; &#39;test&#39;");
    expect(svg).not.toContain('" onload="');
    expect(svg).toContain('fill="&quot; onload=&quot;alert(1)"');
  });

  it("strictly rejects prototype pollution, invalid sizes, >8 frames, and invalid palette indices", () => {
    const valid = createEmptySprite(16);

    // Prototype pollution in raw JSON string
    const protoJson = `{"__proto__":{"polluted":true},"schema":"oide.sprite.v1","size":16,"palette":["#00000000","#000000"],"frames":[${JSON.stringify(valid.frames[0])}],"fps":6,"hitbox":{"x":0,"y":0,"width":0,"height":0}}`;
    expect(() => parseSpriteDocument(protoJson)).toThrow(SpriteValidationError);

    const ctorJson = `{"schema":"oide.sprite.v1","size":16,"palette":["#00000000","#000000"],"frames":[${JSON.stringify(valid.frames[0])}],"fps":6,"hitbox":{"x":0,"y":0,"width":0,"height":0},"meta":{"constructor":"bad"}}`;
    expect(() => parseSpriteDocument(ctorJson)).toThrow(SpriteValidationError);

    // Invalid size
    expect(() => parseSpriteDocument({ ...valid, size: 128 })).toThrow(SpriteValidationError);
    expect(() => parseSpriteDocument({ ...valid, size: 8 })).toThrow(SpriteValidationError);

    // Too many frames (> MAX_FRAMES)
    const tooManyFrames = new Array(MAX_FRAMES + 1).fill(valid.frames[0]);
    expect(() => parseSpriteDocument({ ...valid, frames: tooManyFrames })).toThrow(
      SpriteValidationError,
    );

    // Invalid palette index
    const badFrame = valid.frames[0]!.slice();
    badFrame[5] = valid.palette.length;
    expect(() => parseSpriteDocument({ ...valid, frames: [badFrame] })).toThrow(
      SpriteValidationError,
    );

    // Negative palette index
    const negFrame = valid.frames[0]!.slice();
    negFrame[0] = -1;
    expect(() => parseSpriteDocument({ ...valid, frames: [negFrame] })).toThrow(
      SpriteValidationError,
    );
  });

  it("manages frames (add, duplicate, delete, cap at 8) and resizes cleanly", () => {
    let doc = createEmptySprite(16);
    doc = paintPixel(doc, 0, 1, 1, 3);
    for (let i = 0; i < 10; i += 1) {
      doc = addSpriteFrame(doc, 0);
    }
    expect(doc.frames).toHaveLength(MAX_FRAMES);
    expect(doc.frames[1]![1 * 16 + 1]).toBe(3);

    doc = deleteSpriteFrame(doc, 1);
    expect(doc.frames).toHaveLength(MAX_FRAMES - 1);

    const resized = resizeSprite(doc, 32);
    expect(resized.size).toBe(32);
    expect(resized.frames[0]![1 * 32 + 1]).toBe(3);
    expect(resized.hitbox).toEqual({ x: 1, y: 1, width: 1, height: 1 });
  });

  it("rejects non-finite coordinates in updateSpriteHitbox cleanly", () => {
    const doc = createStarterRobotSprite();
    expect(updateSpriteHitbox(doc, { x: Number.NaN, y: 0, width: 4, height: 4 })).toBe(doc);
    expect(updateSpriteHitbox(doc, { x: 0, y: Number.POSITIVE_INFINITY, width: 4, height: 4 })).toBe(doc);
    expect(updateSpriteHitbox(doc, { x: 0, y: 0, width: Number.NEGATIVE_INFINITY, height: 4 })).toBe(doc);
    expect(updateSpriteHitbox(doc, { x: 0, y: 0, width: 4, height: Number.NaN })).toBe(doc);

    const validUpdate = updateSpriteHitbox(doc, { x: 2, y: 3, width: 8, height: 6 });
    expect(validUpdate.hitbox).toEqual({ x: 2, y: 3, width: 8, height: 6 });
  });
});

describe("grid-editor-doc (oide.gridworld.v1)", () => {
  it("creates a valid solvable starter maze compatible with GridWorldEngine", () => {
    const maze = createStarterMazeLevel();
    const validation = validateGridLevel(maze);
    expect(validation.valid).toBe(true);
    expect(validation.totalGoals).toBe(1);
    expect(validation.reachableGoals).toBe(1);
    expect(validation.issues).toHaveLength(0);

    // Round-trips cleanly and initializes GridWorldEngine without error
    const roundTripped = parseGridLevel(serializeGridLevel(maze));
    const engine = new GridWorldEngine(roundTripped);
    expect(engine.cols).toBe(8);
    expect(engine.rows).toBe(6);
    expect(engine.robot().x).toBe(0);
    expect(engine.robot().y).toBe(0);
  });

  it("enforces single-start invariant and actor direction updates", () => {
    let level = createEmptyGridLevel(6, 5);
    expect(level.cells.filter((c) => c.tile === "start")).toHaveLength(1);

    level = setGridCellTool(level, 3, 2, "start", "south");
    expect(level.cells.filter((c) => c.tile === "start")).toHaveLength(1);
    expect(level.cells[0]!.tile).toBe("floor");
    expect(level.cells[2 * 6 + 3]!.tile).toBe("start");
    expect(level.actors[0]).toMatchObject({ x: 3, y: 2, dir: "south" });

    level = setGridActorDirection(level, "west");
    expect(level.actors[0]!.dir).toBe("west");
  });

  it("clamps start position and dimensions safely on resizeGridLevel", () => {
    let level = createEmptyGridLevel(10, 8);
    level = setGridCellTool(level, 9, 7, "start", "north");

    const shrunk = resizeGridLevel(level, 4, 4);
    expect(shrunk.cols).toBe(4);
    expect(shrunk.rows).toBe(4);
    expect(shrunk.actors[0]).toMatchObject({ x: 3, y: 3, dir: "north" });
    expect(shrunk.cells[3 * 4 + 3]!.tile).toBe("start");
    expect(shrunk.cells.filter((c) => c.tile === "start")).toHaveLength(1);

    // Enforces hard editor bounds 2..32
    const minClamped = resizeGridLevel(shrunk, 0, -5);
    expect(minClamped.cols).toBe(GRID_EDITOR_MIN_DIM);
    expect(minClamped.rows).toBe(GRID_EDITOR_MIN_DIM);

    const maxClamped = resizeGridLevel(shrunk, 999, 100);
    expect(maxClamped.cols).toBe(GRID_EDITOR_MAX_DIM);
    expect(maxClamped.rows).toBe(GRID_EDITOR_MAX_DIM);
  });

  it("detects reachable vs wall-blocked unreachable goals and blocked start via BFS", () => {
    let level = createEmptyGridLevel(5, 3);
    expect(validateGridLevel(level).valid).toBe(true);
    expect(validateGridLevel(level).reachableGoals).toBe(1);

    // Build a vertical wall across column 2 blocking (0,0) from goal (4,2)
    level = setGridCellTool(level, 2, 0, "wall");
    level = setGridCellTool(level, 2, 1, "wall");
    level = setGridCellTool(level, 2, 2, "wall");

    const blocked = validateGridLevel(level);
    expect(blocked.valid).toBe(false);
    expect(blocked.reachableGoals).toBe(0);
    expect(blocked.totalGoals).toBe(1);
    expect(blocked.issues.some((i) => i.code === "unreachable-goal")).toBe(true);

    // Open a single gap at (2, 1) -> goal becomes reachable again
    const reopened = setGridCellTool(level, 2, 1, "floor");
    const ok = validateGridLevel(reopened);
    expect(ok.valid).toBe(true);
    expect(ok.reachableGoals).toBe(1);

    // Place wall directly on start cell (0, 0) -> start-blocked error
    const startBlocked = setGridCellTool(reopened, 0, 0, "wall");
    const startErr = validateGridLevel(startBlocked);
    expect(startErr.valid).toBe(false);
    expect(startErr.issues.some((i) => i.code === "start-blocked")).toBe(true);

    // Remove goal -> missing-goal warning
    const noGoal = setGridCellTool(reopened, 4, 2, "floor");
    const noGoalRes = validateGridLevel(noGoal);
    expect(noGoalRes.totalGoals).toBe(0);
    expect(noGoalRes.issues.some((i) => i.code === "missing-goal")).toBe(true);
  });

  it("rejects non-integer start coordinates and out-of-bounds secondary actors in validateGridLevel", () => {
    const base = createEmptyGridLevel(5, 4);

    const fractionalStart = {
      ...base,
      actors: [{ ...base.actors[0]!, x: 1.5, y: 0 }],
    };
    const fracRes = validateGridLevel(fractionalStart);
    expect(fracRes.valid).toBe(false);
    expect(fracRes.issues.some((i) => i.code === "start-out-of-bounds")).toBe(true);

    const outOfBoundsSecondary = {
      ...base,
      actors: [
        base.actors[0]!,
        { id: "bot-2", x: 9, y: 1, dir: "west" as const, skin: "robot" as const },
      ],
    };
    const secondaryRes = validateGridLevel(outOfBoundsSecondary);
    expect(secondaryRes.valid).toBe(false);
    expect(secondaryRes.issues.some((i) => i.code === "start-out-of-bounds")).toBe(true);
  });
});
