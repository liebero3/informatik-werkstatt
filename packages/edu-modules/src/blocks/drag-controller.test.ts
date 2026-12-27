import { describe, expect, it } from "vitest";
import {
  findDropTarget,
  getScrollSpeed,
  isDragStart,
  type DropPlace,
  type DropZones,
} from "./drag-controller.js";

const seam = (index: number, top: number, height = 0): DropPlace => ({
  point: { fiberId: "main", branch: "blocks", index },
  box: { left: 210, right: 480, top, bottom: top + height },
  isMagnetic: true,
});
const addElse: DropPlace = {
  point: { fiberId: "main", containerBlockId: "if", branch: "elseBody", index: 0 },
  box: { left: 260, right: 340, top: 206, bottom: 254 },
  isMagnetic: false,
};

/** Palette on the left, program on the right, bin above the program. */
const zones: DropZones = {
  program: { left: 200, top: 100, right: 500, bottom: 600 },
  palette: { left: 0, top: 100, right: 200, bottom: 600 },
  binButton: { left: 450, top: 48, right: 498, bottom: 96 },
  places: [seam(0, 150), seam(1, 200), seam(2, 260), addElse, seam(3, 300, 60)],
};
const indexAt = (x: number, y: number): number | string | null => {
  const target = findDropTarget({ x, y }, zones);
  return target === null ? null : target.kind === "bin" ? target.bin : target.point.index;
};

describe("findDropTarget", () => {
  it("snaps to the nearest seam and switches in the middle of a block", () => {
    expect(indexAt(230, 152)).toBe(0);
    expect(indexAt(230, 174)).toBe(0);
    expect(indexAt(230, 176)).toBe(1);
    expect(indexAt(490, 176)).toBe(1);
    expect(indexAt(230, 281)).toBe(3);
    expect(indexAt(230, 330)).toBe(3);
  });

  it("takes an unopened else branch only when it is hit exactly", () => {
    expect(findDropTarget({ x: 300, y: 230 }, zones)).toEqual({ kind: "place", point: addElse.point });
    expect(indexAt(230, 229)).toBe(1);
  });

  it("takes the free space below the last block as the end of the program", () => {
    expect(indexAt(230, 590)).toBe(3);
  });

  it("puts the block back outside of everything", () => {
    expect(indexAt(230, 660)).toBeNull();
    expect(indexAt(700, 176)).toBeNull();
    expect(indexAt(230, 20)).toBeNull();
  });

  it("deletes over the bin and well inside the palette, but not next to the grips", () => {
    expect(indexAt(470, 70)).toBe("button");
    expect(indexAt(100, 300)).toBe("palette");
    expect(indexAt(170, 176)).toBe(1);
    expect(findDropTarget({ x: 100, y: 300 }, { ...zones, palette: null })).toBeNull();
    expect(findDropTarget({ x: 100, y: 300 }, { ...zones, places: [] })).toEqual({
      kind: "bin",
      bin: "palette",
    });
  });

  it("deletes on the whole palette when it lies below the program, however flat it is", () => {
    const upright = { ...zones, palette: { left: 200, top: 600, right: 500, bottom: 665 } };
    for (const y of [602, 632, 660]) {
      expect(findDropTarget({ x: 300, y }, upright)).toEqual({ kind: "bin", bin: "palette" });
    }
    expect(findDropTarget({ x: 300, y: 598 }, upright)).toMatchObject({ kind: "place" });
  });

  it("only hits what is visible: nothing that is scrolled out of the program", () => {
    const scrolled: DropZones = {
      ...zones,
      places: [
        seam(0, 40),
        { ...addElse, box: { left: 260, right: 340, top: 62, bottom: 110 } },
        seam(1, 130),
        seam(2, 590),
        seam(3, 604),
      ],
    };
    const at = (y: number) => findDropTarget({ x: 300, y }, scrolled);
    // Behind the tool row, still close enough to the program to count
    expect(at(80)).toEqual({ kind: "place", point: seam(1, 130).point });
    expect(at(62)).toEqual({ kind: "place", point: seam(1, 130).point });
    expect(at(104)).toEqual({ kind: "place", point: addElse.point });
    expect(at(620)).toEqual({ kind: "place", point: seam(2, 590).point });
  });
});

describe("getScrollSpeed", () => {
  const speed = (startY: number, y: number, x = 300) =>
    getScrollSpeed({ x: 300, y: startY }, { x, y }, zones.program);

  it("scrolls near the edges, faster the closer the pointer is", () => {
    expect(speed(300, 350)).toBe(0);
    expect(speed(300, 560)).toBeGreaterThan(0);
    expect(speed(300, 595)).toBeGreaterThan(speed(300, 560));
    expect(speed(300, 105)).toBeLessThan(speed(300, 140));
    expect(speed(300, 140)).toBeLessThan(0);
  });

  it("rests until a block picked up at the edge moves towards it, and outside the program", () => {
    expect(speed(580, 575)).toBe(0);
    expect(speed(580, 590)).toBeGreaterThan(0);
    expect(speed(110, 120)).toBe(0);
    expect(speed(300, 595, 100)).toBe(0);
  });
});

describe("isDragStart", () => {
  it("tells a tap on the grip from a drag", () => {
    expect(isDragStart({ x: 10, y: 10 }, { x: 13, y: 14 })).toBe(false);
    expect(isDragStart({ x: 10, y: 10 }, { x: 10, y: 4 })).toBe(true);
  });
});
