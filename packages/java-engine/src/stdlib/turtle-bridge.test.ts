import { describe, expect, it } from "vitest";
import { HeadlessStage, TurtleEngine } from "@oide/stage";
import { compileAndRunJavaWithStdlib } from "./index.js";

describe("Java-to-@oide/stage Turtle Bridge (@oide/java-engine/stdlib)", () => {
  it("draws a closed regular hexagon in Java onto TurtleEngine / HeadlessStage", () => {
    const stage = new HeadlessStage();
    const engine = new TurtleEngine({
      onBatch: (packet) => stage.applyBatch(packet),
    });

    const source = `
      public class Main {
        public static void main(String[] args) {
          Turtle t = new Turtle();
          t.setColor("#0072B2");
          t.setWidth(2.5);
          t.beginFill();
          for (int i = 0; i < 6; i++) {
            t.forward(80.0);
            t.left(60.0);
          }
          t.endFill();
          System.out.println("penDown=" + t.isPenDown());
          System.out.println("heading=" + Math.round(t.getHeading()));
        }
      }
    `;

    const res = compileAndRunJavaWithStdlib(source, { turtlePort: engine });
    engine.flush();

    expect(res.compiled, JSON.stringify(res.diagnostics)).toBe(true);
    expect(res.exitStatus, res.trap?.message).toBe("ok");
    expect(res.stdout).toBe("penDown=true\nheading=0\n");

    expect(stage.drawnSegments.length).toBe(6);
    expect(stage.filledPolygons.length).toBe(1);
    expect(stage.isClosedPolygon(1e-3)).toBe(true);
  });

  it("draws a recursive order-2 Koch snowflake in Java with exact 48 segments and closed polygon", () => {
    const stage = new HeadlessStage();
    const engine = new TurtleEngine({
      onBatch: (packet) => stage.applyBatch(packet),
    });

    const source = `
      public class Main {
        static void koch(Turtle t, int depth, double length) {
          if (depth == 0) {
            t.forward(length);
            return;
          }
          double third = length / 3.0;
          koch(t, depth - 1, third);
          t.left(60.0);
          koch(t, depth - 1, third);
          t.right(120.0);
          koch(t, depth - 1, third);
          t.left(60.0);
          koch(t, depth - 1, third);
        }

        public static void main(String[] args) {
          Turtle t = new Turtle();
          t.penUp();
          t.jumpTo(-90.0, 52.0);
          t.turnTo(0.0);
          t.penDown();
          t.setColor("#D55E00");
          for (int side = 0; side < 3; side++) {
            koch(t, 2, 180.0);
            t.right(120.0);
          }
          t.dot(3.0);
          t.write("Koch");
        }
      }
    `;

    const res = compileAndRunJavaWithStdlib(source, { turtlePort: engine });
    engine.flush();

    expect(res.compiled, JSON.stringify(res.diagnostics)).toBe(true);
    expect(res.exitStatus, res.trap?.message).toBe("ok");

    // 3 sides * 4^2 = 48 segments
    expect(stage.drawnSegments.length).toBe(48);
    expect(stage.isClosedPolygon(1e-2)).toBe(true);
    expect(stage.dots.length).toBe(1);
    expect(stage.texts.length).toBe(1);
    expect(stage.texts[0]?.text).toBe("Koch");
  });
});
