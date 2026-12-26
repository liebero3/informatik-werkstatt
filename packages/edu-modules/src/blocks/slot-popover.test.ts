import { describe, expect, it } from "vitest";
import { getNearestStop } from "./AngleDial.js";
import { placePopover } from "./SlotPopover.js";

const slotAt = (left: number, top: number) => ({ left, top, right: left + 70, bottom: top + 48 });

describe("placePopover", () => {
  const box = { width: 300, height: 320 };
  const covers = (slot: ReturnType<typeof slotAt>, { left, top }: { left: number; top: number }) =>
    left < slot.right && left + box.width > slot.left && top < slot.bottom && top + box.height > slot.top;

  it("prefers the right side, then below, above and the left side", () => {
    expect(placePopover(slotAt(200, 400), box, { width: 1024, height: 768 })).toEqual({
      left: 278,
      top: 264,
    });
    expect(placePopover(slotAt(100, 200), box, { width: 390, height: 844 })).toEqual({
      left: 82,
      top: 256,
    });
    expect(placePopover(slotAt(100, 600), box, { width: 390, height: 844 })).toEqual({
      left: 82,
      top: 272,
    });
    expect(placePopover(slotAt(700, 200), box, { width: 844, height: 390 })).toEqual({
      left: 392,
      top: 62,
    });
  });

  it("never leaves the screen and never covers the slot while there is room for both", () => {
    for (const screen of [
      { width: 1024, height: 768 },
      { width: 768, height: 1024 },
      { width: 844, height: 390 },
      { width: 390, height: 844 },
    ]) {
      for (let x = 0; x <= screen.width - 70; x += 20) {
        for (let y = 0; y <= screen.height - 48; y += 20) {
          const slot = slotAt(x, y);
          const place = placePopover(slot, box, screen);
          expect(place.left).toBeGreaterThanOrEqual(8);
          expect(place.top).toBeGreaterThanOrEqual(8);
          expect(place.left + box.width).toBeLessThanOrEqual(screen.width - 8);
          expect(place.top + box.height).toBeLessThanOrEqual(screen.height - 8);
          const hasRoom =
            screen.width - slot.right >= 316 ||
            slot.left >= 316 ||
            screen.height - slot.bottom >= 336 ||
            slot.top >= 336;
          if (hasRoom) {
            expect(covers(slot, place), `${x},${y} on ${screen.width}x${screen.height}`).toBe(false);
          }
        }
      }
    }
  });

  it("starts at the top left if the box is larger than the screen", () => {
    expect(placePopover(slotAt(50, 100), box, { width: 280, height: 300 })).toEqual({
      left: 8,
      top: 8,
    });
  });
});

describe("getNearestStop", () => {
  it.each([
    [0, 30],
    [37, 30],
    [38, 45],
    [80, 90],
    [106, 120],
    [170, 180],
    [270, 180],
    [350, 30],
  ])("%d° stops at %d°", (degrees, stop) => {
    expect(getNearestStop(degrees)).toBe(stop);
  });
});
