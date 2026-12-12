import { describe, expect, it } from "vitest";
import { JavaLanguageService } from "../lsp/index.js";
import { VmTrapKind } from "../vm/index.js";
import {
  compileAndRunJavaWithStdlib,
  runJUnitTests,
  type StageGridPort,
  type StagePixelPort,
  type StagePlotPort,
} from "./index.js";

describe("Java-to-@oide/stage Bridges: GridWorld, PixelCanvas & Plot (@oide/java-engine/stdlib)", () => {
  describe("GridWorld & GridRobot bridge", () => {
    it("delegates all GridWorld and GridRobot methods to an injected StageGridPort", () => {
      const log: string[] = [];
      let x = 0;
      let y = 0;
      let heading = 1; // east
      let onItem = true;
      let onGoal = false;

      const mockGridPort: StageGridPort = {
        move() {
          log.push("move");
          x += 1;
          onItem = false;
          onGoal = x === 2;
        },
        turnLeft() {
          log.push("turnLeft");
          heading = (heading + 3) % 4;
        },
        turnRight() {
          log.push("turnRight");
          heading = (heading + 1) % 4;
        },
        pickUp() {
          log.push("pickUp");
          onItem = false;
        },
        putDown() {
          log.push("putDown");
          onItem = true;
        },
        setMarker() {
          log.push("setMarker");
        },
        clearMarker() {
          log.push("clearMarker");
        },
        isFrontClear: () => x < 2,
        isLeftClear: () => false,
        isRightClear: () => true,
        isOnItem: () => onItem,
        isOnGoal: () => onGoal,
        getX: () => x,
        getY: () => y,
        getHeading: () => heading,
        setTile(tx, ty, kind) {
          log.push(`setTile(${tx},${ty},${kind})`);
        },
        setLabel(tx, ty, label) {
          log.push(`setLabel(${tx},${ty},${label})`);
        },
      };

      const source = `
        public class Main {
          public static void main(String[] args) {
            GridWorld.setTile(1, 1, "wall");
            GridWorld.setLabel(0, 0, "S");
            GridRobot r = GridWorld.robot();
            if (r.isOnItem()) {
              r.pickUp();
            }
            r.setMarker();
            r.clearMarker();
            r.putDown();
            r.pickUp();
            while (r.isFrontClear()) {
              r.move();
            }
            r.turnRight();
            r.turnLeft();
            System.out.println(
              r.getX() + "," + r.getY() + "," + r.getHeading() + ","
              + r.isLeftClear() + "," + r.isRightClear() + "," + r.isOnGoal()
            );
          }
        }
      `;

      const res = compileAndRunJavaWithStdlib(source, { gridPort: mockGridPort });
      expect(res.compiled, JSON.stringify(res.diagnostics)).toBe(true);
      expect(res.exitStatus, res.trap?.message).toBe("ok");
      expect(res.stdout).toBe("2,0,1,false,true,true\n");
      expect(log).toEqual([
        "setTile(1,1,wall)",
        "setLabel(0,0,S)",
        "pickUp",
        "setMarker",
        "clearMarker",
        "putDown",
        "pickUp",
        "move",
        "move",
        "turnRight",
        "turnLeft",
      ]);
    });

    it("handles null arguments and missing gridPort safely without crashing", () => {
      const log: string[] = [];
      const mockGridPort: StageGridPort = {
        move() {},
        turnLeft() {},
        turnRight() {},
        pickUp() {},
        putDown() {},
        setMarker() {},
        clearMarker() {},
        isFrontClear: () => false,
        isLeftClear: () => false,
        isRightClear: () => false,
        isOnItem: () => false,
        isOnGoal: () => false,
        getX: () => 0,
        getY: () => 0,
        getHeading: () => 0,
        setTile(tx, ty, kind) {
          log.push(`tile:${tx},${ty},${kind}`);
        },
        setLabel(tx, ty, label) {
          log.push(`label:${tx},${ty},${label}`);
        },
      };

      const source = `
        public class Main {
          public static void main(String[] args) {
            GridWorld.setTile(0, 0, null);
            GridWorld.setLabel(0, 0, null);
            GridRobot r = GridWorld.robot();
            r.move();
            System.out.println(r.getX() + "," + r.getY() + "," + r.isFrontClear() + "," + r.isOnGoal());
          }
        }
      `;

      const withPort = compileAndRunJavaWithStdlib(source, { gridPort: mockGridPort });
      expect(withPort.compiled, JSON.stringify(withPort.diagnostics)).toBe(true);
      expect(withPort.exitStatus, withPort.trap?.message).toBe("ok");
      expect(log).toEqual(["label:0,0,"]);

      // No port injected at all: graceful no-op
      const noPort = compileAndRunJavaWithStdlib(source);
      expect(noPort.compiled, JSON.stringify(noPort.diagnostics)).toBe(true);
      expect(noPort.exitStatus, noPort.trap?.message).toBe("ok");
      expect(noPort.stdout).toBe("0,0,false,false\n");
    });

    it("opts out atomically when user declares GridWorld or GridRobot (and ignores comments/strings)", () => {
      const customGrid = `
        public class GridRobot {
          public int customStep() {
            return 42;
          }
        }
        public class Main {
          public static void main(String[] args) {
            GridRobot r = new GridRobot();
            System.out.println(r.customStep());
          }
        }
      `;
      const resCustom = compileAndRunJavaWithStdlib(customGrid);
      expect(resCustom.compiled, JSON.stringify(resCustom.diagnostics)).toBe(true);
      expect(resCustom.exitStatus, resCustom.trap?.message).toBe("ok");
      expect(resCustom.stdout).toBe("42\n");

      const commentOnly = `
        // class GridWorld { }
        public class Main {
          public static void main(String[] args) {
            String hint = "class GridRobot {}";
            GridRobot r = GridWorld.robot();
            System.out.println(r.getX() + ":" + hint.length());
          }
        }
      `;
      const resComment = compileAndRunJavaWithStdlib(commentOnly);
      expect(resComment.compiled, JSON.stringify(resComment.diagnostics)).toBe(true);
      expect(resComment.exitStatus, resComment.trap?.message).toBe("ok");
      expect(resComment.stdout).toBe("0:18\n");
    });
  });

  describe("PixelCanvas bridge", () => {
    it("delegates all PixelCanvas operations to an injected StagePixelPort", () => {
      interface CanvasBuf {
        w: number;
        h: number;
        rgb: Uint8Array;
        flushed: number;
        ops: string[];
      }
      const canvases = new Map<number, CanvasBuf>();
      let nextId = 1;

      const mockPixelPort: StagePixelPort = {
        create(w, h) {
          const id = nextId++;
          canvases.set(id, { w, h, rgb: new Uint8Array(w * h * 3), flushed: 0, ops: [] });
          return id;
        },
        getWidth: (id) => canvases.get(id)?.w ?? 0,
        getHeight: (id) => canvases.get(id)?.h ?? 0,
        getRed: (id, x, y) => {
          const c = canvases.get(id)!;
          return c.rgb[(y * c.w + x) * 3] ?? 0;
        },
        getGreen: (id, x, y) => {
          const c = canvases.get(id)!;
          return c.rgb[(y * c.w + x) * 3 + 1] ?? 0;
        },
        getBlue: (id, x, y) => {
          const c = canvases.get(id)!;
          return c.rgb[(y * c.w + x) * 3 + 2] ?? 0;
        },
        setPixel(id, x, y, r, g, b) {
          const c = canvases.get(id)!;
          const idx = (y * c.w + x) * 3;
          c.rgb[idx] = r;
          c.rgb[idx + 1] = g;
          c.rgb[idx + 2] = b;
        },
        fill(id, r, g, b) {
          const c = canvases.get(id)!;
          c.ops.push(`fill(${r},${g},${b})`);
          for (let i = 0; i < c.rgb.length; i += 3) {
            c.rgb[i] = r;
            c.rgb[i + 1] = g;
            c.rgb[i + 2] = b;
          }
        },
        fillRect(id, x, y, w, h, r, g, b) {
          canvases.get(id)!.ops.push(`fillRect(${x},${y},${w},${h},${r},${g},${b})`);
        },
        drawLine(id, x0, y0, x1, y1, r, g, b) {
          canvases.get(id)!.ops.push(`drawLine(${x0},${y0},${x1},${y1},${r},${g},${b})`);
        },
        flush(id) {
          canvases.get(id)!.flushed++;
        },
      };

      const source = `
        public class Main {
          public static void main(String[] args) {
            PixelCanvas img = new PixelCanvas(4, 3);
            img.fill(10, 20, 30);
            img.setPixel(2, 1, 100, 150, 200);
            img.fillRect(0, 0, 2, 2, 255, 0, 0);
            img.drawLine(0, 0, 3, 2, 0, 255, 0);
            img.flush();
            System.out.println(
              img.getWidth() + "x" + img.getHeight() + ":"
              + img.getRed(2, 1) + "," + img.getGreen(2, 1) + "," + img.getBlue(2, 1)
            );
          }
        }
      `;

      const res = compileAndRunJavaWithStdlib(source, { pixelPort: mockPixelPort });
      expect(res.compiled, JSON.stringify(res.diagnostics)).toBe(true);
      expect(res.exitStatus, res.trap?.message).toBe("ok");
      expect(res.stdout).toBe("4x3:100,150,200\n");

      const canvas = canvases.get(1)!;
      expect(canvas.flushed).toBe(1);
      expect(canvas.ops).toEqual([
        "fill(10,20,30)",
        "fillRect(0,0,2,2,255,0,0)",
        "drawLine(0,0,3,2,0,255,0)",
      ]);
    });

    it("traps cleanly on invalid PixelCanvas dimensions (< 1 or > 1024) and is safe with no pixelPort", () => {
      const invalidLow = compileAndRunJavaWithStdlib(`
        public class Main {
          public static void main(String[] args) {
            PixelCanvas img = new PixelCanvas(0, 16);
          }
        }
      `);
      expect(invalidLow.compiled).toBe(true);
      expect(invalidLow.exitStatus).toBe("trap");
      expect(invalidLow.trap?.kind).toBe(VmTrapKind.IllegalArgumentException);

      const invalidHigh = compileAndRunJavaWithStdlib(`
        public class Main {
          public static void main(String[] args) {
            PixelCanvas img = new PixelCanvas(16, 1025);
          }
        }
      `);
      expect(invalidHigh.compiled).toBe(true);
      expect(invalidHigh.exitStatus).toBe("trap");
      expect(invalidHigh.trap?.kind).toBe(VmTrapKind.IllegalArgumentException);

      const noPort = compileAndRunJavaWithStdlib(`
        public class Main {
          public static void main(String[] args) {
            PixelCanvas img = new PixelCanvas(8, 6);
            img.fill(255, 255, 255);
            img.setPixel(1, 1, 10, 20, 30);
            img.flush();
            System.out.println(img.getWidth() + "x" + img.getHeight() + ":" + img.getRed(1, 1));
          }
        }
      `);
      expect(noPort.compiled, JSON.stringify(noPort.diagnostics)).toBe(true);
      expect(noPort.exitStatus, noPort.trap?.message).toBe("ok");
      expect(noPort.stdout).toBe("8x6:0\n");
    });

    it("opts out when user declares their own PixelCanvas class", () => {
      const res = compileAndRunJavaWithStdlib(`
        public class PixelCanvas {
          public int custom() { return 99; }
        }
        public class Main {
          public static void main(String[] args) {
            PixelCanvas p = new PixelCanvas();
            System.out.println(p.custom());
          }
        }
      `);
      expect(res.compiled, JSON.stringify(res.diagnostics)).toBe(true);
      expect(res.exitStatus, res.trap?.message).toBe("ok");
      expect(res.stdout).toBe("99\n");
    });
  });

  describe("Plot bridge", () => {
    it("delegates constructors, line, scatter, bar, and show to an injected StagePlotPort", () => {
      const events: string[] = [];
      let nextId = 1;
      const mockPlotPort: StagePlotPort = {
        create(title, xLabel, yLabel) {
          const id = nextId++;
          events.push(`create(${id}:${title},${xLabel},${yLabel})`);
          return id;
        },
        addLine(id, xs, ys, label, color) {
          events.push(`line(${id}:${label},${color ?? "auto"},${xs.join("/")},${ys.join("/")})`);
        },
        addScatter(id, xs, ys, label, color) {
          events.push(`scatter(${id}:${label},${color ?? "auto"},${xs.length},${ys.length})`);
        },
        addBar(id, xs, ys, label, color) {
          events.push(`bar(${id}:${label},${color ?? "auto"},${xs.length},${ys.length})`);
        },
        show(id) {
          events.push(`show(${id})`);
        },
      };

      const source = `
        public class Main {
          public static void main(String[] args) {
            double[] xs = { 0.0, 1.0, 2.0 };
            double[] ys = { 0.0, 1.0, 4.0 };
            Plot p1 = new Plot("Quadrat");
            p1.line(xs, ys, "x^2");
            p1.line(xs, ys, "x^2 orange", "#E69F00");
            p1.scatter(xs, ys, "Messpunkte");
            p1.bar(xs, ys, "Balken");
            p1.show();

            Plot p2 = new Plot("Custom", "t (s)", "v (m/s)");
            p2.line(null, ys, null);
            p2.show();
          }
        }
      `;

      const res = compileAndRunJavaWithStdlib(source, { plotPort: mockPlotPort });
      expect(res.compiled, JSON.stringify(res.diagnostics)).toBe(true);
      expect(res.exitStatus, res.trap?.message).toBe("ok");
      expect(events).toEqual([
        "create(1:Quadrat,x,y)",
        "line(1:x^2,auto,0/1/2,0/1/4)",
        "line(1:x^2 orange,#E69F00,0/1/2,0/1/4)",
        "scatter(1:Messpunkte,auto,3,3)",
        "bar(1:Balken,auto,3,3)",
        "show(1)",
        "create(2:Custom,t (s),v (m/s))",
        "show(2)",
      ]);

      // Safe no-op when no plotPort is injected
      const noPort = compileAndRunJavaWithStdlib(source);
      expect(noPort.compiled, JSON.stringify(noPort.diagnostics)).toBe(true);
      expect(noPort.exitStatus, noPort.trap?.message).toBe("ok");
    });

    it("opts out when user declares their own Plot class", () => {
      const res = compileAndRunJavaWithStdlib(`
        public class Plot {
          public String tag() { return "user-plot"; }
        }
        public class Main {
          public static void main(String[] args) {
            Plot p = new Plot();
            System.out.println(p.tag());
          }
        }
      `);
      expect(res.compiled, JSON.stringify(res.diagnostics)).toBe(true);
      expect(res.exitStatus, res.trap?.message).toBe("ok");
      expect(res.stdout).toBe("user-plot\n");
    });
  });

  describe("JUnit 5 port forwarding", () => {
    it("forwards gridPort, pixelPort, and plotPort through runJUnitTests", () => {
      let moved = false;
      let flushed = false;
      let shown = false;

      const report = runJUnitTests(
        `
          public class StagePortTests {
            @Test
            public void testPorts() {
              GridRobot r = GridWorld.robot();
              r.move();
              PixelCanvas img = new PixelCanvas(4, 4);
              img.flush();
              Plot p = new Plot("JUnit");
              p.show();
              Assertions.assertEquals(4, img.getWidth());
            }
          }
        `,
        {
          gridPort: {
            move() { moved = true; },
            turnLeft() {},
            turnRight() {},
            pickUp() {},
            putDown() {},
            setMarker() {},
            clearMarker() {},
            isFrontClear: () => true,
            isLeftClear: () => false,
            isRightClear: () => false,
            isOnItem: () => false,
            isOnGoal: () => false,
            getX: () => 1,
            getY: () => 0,
            getHeading: () => 1,
            setTile() {},
            setLabel() {},
          },
          pixelPort: {
            create: () => 1,
            getWidth: () => 4,
            getHeight: () => 4,
            getRed: () => 0,
            getGreen: () => 0,
            getBlue: () => 0,
            setPixel() {},
            fill() {},
            fillRect() {},
            drawLine() {},
            flush() { flushed = true; },
          },
          plotPort: {
            create: () => 1,
            addLine() {},
            addScatter() {},
            addBar() {},
            show() { shown = true; },
          },
        },
      );

      expect(report.compiled, JSON.stringify(report.diagnostics)).toBe(true);
      expect(report.total).toBe(1);
      expect(report.passed).toBe(1);
      expect(moved).toBe(true);
      expect(flushed).toBe(true);
      expect(shown).toBe(true);
    });
  });

  describe("JavaLanguageService LSP completions & German docs", () => {
    const ls = new JavaLanguageService();

    it("completes GridRobot methods on `GridRobot r = GridWorld.robot(); r.`", () => {
      const code = `public class Main {
  public static void main(String[] args) {
    GridRobot r = GridWorld.robot();
    r.
  }
}`;
      const offset = code.indexOf("r.") + 2;
      const items = ls.getCompletions("ws:///Main.java", code, offset);
      const labels = items.map((i) => i.label);
      expect(labels).toContain("move");
      expect(labels).toContain("turnLeft");
      expect(labels).toContain("turnRight");
      expect(labels).toContain("isFrontClear");
      expect(labels).toContain("isOnGoal");
      expect(labels).toContain("getX");
      expect(labels).toContain("getY");
      const moveItem = items.find((i) => i.label === "move");
      expect(moveItem?.documentationDe).toContain("Roboter");
    });

    it("completes PixelCanvas methods on `PixelCanvas img = new PixelCanvas(16, 16); img.`", () => {
      const code = `public class Main {
  public static void main(String[] args) {
    PixelCanvas img = new PixelCanvas(16, 16);
    img.
  }
}`;
      const offset = code.indexOf("img.") + 4;
      const items = ls.getCompletions("ws:///Main.java", code, offset);
      const labels = items.map((i) => i.label);
      expect(labels).toContain("getWidth");
      expect(labels).toContain("getHeight");
      expect(labels).toContain("getRed");
      expect(labels).toContain("getGreen");
      expect(labels).toContain("getBlue");
      expect(labels).toContain("setPixel");
      expect(labels).toContain("fill");
      expect(labels).toContain("fillRect");
      expect(labels).toContain("drawLine");
      expect(labels).toContain("flush");
      const flushItem = items.find((i) => i.label === "flush");
      expect(flushItem?.documentationDe).toContain("@oide/stage");
    });

    it("completes Plot methods on `Plot p = new Plot(\"Test\"); p.`", () => {
      const code = `public class Main {
  public static void main(String[] args) {
    Plot p = new Plot("Test");
    p.
  }
}`;
      const offset = code.indexOf("p.") + 2;
      const items = ls.getCompletions("ws:///Main.java", code, offset);
      const labels = items.map((i) => i.label);
      expect(labels).toContain("line");
      expect(labels).toContain("scatter");
      expect(labels).toContain("bar");
      expect(labels).toContain("show");
      const showItem = items.find((i) => i.label === "show");
      expect(showItem?.documentationDe).toContain("Diagramm");
    });

    it("does NOT suggest internal OideGrid, OidePixel, or OidePlot host bridge classes", () => {
      const code = `public class Main {
  public static void main(String[] args) {
    Oide
  }
}`;
      const offset = code.indexOf("Oide") + 4;
      const items = ls.getCompletions("ws:///Main.java", code, offset);
      const labels = items.map((i) => i.label);
      expect(labels).not.toContain("OideGrid");
      expect(labels).not.toContain("OidePixel");
      expect(labels).not.toContain("OidePlot");
      expect(labels).not.toContain("OideTurtle");
      expect(labels).not.toContain("OideDb");
    });
  });

  describe("DoS bounds & throwing port safety", () => {
    it("traps cleanly with IllegalArgumentException when Plot series exceeds 16_384 points (with and without plotPort)", () => {
      const bigPlotSource = `
        public class Main {
          public static void main(String[] args) {
            double[] xs = new double[20000];
            double[] ys = new double[20000];
            Plot p = new Plot("TooBig");
            p.line(xs, ys, "big");
          }
        }
      `;

      let portAddCalled = false;
      const withPort = compileAndRunJavaWithStdlib(bigPlotSource, {
        plotPort: {
          create: () => 1,
          addLine() {
            portAddCalled = true;
          },
          addScatter() {},
          addBar() {},
          show() {},
        },
      });
      expect(withPort.compiled).toBe(true);
      expect(withPort.exitStatus).toBe("trap");
      expect(withPort.trap?.kind).toBe(VmTrapKind.IllegalArgumentException);
      expect(withPort.trap?.message).toContain("16384");
      expect(portAddCalled).toBe(false);

      const withoutPort = compileAndRunJavaWithStdlib(bigPlotSource);
      expect(withoutPort.compiled).toBe(true);
      expect(withoutPort.exitStatus).toBe("trap");
      expect(withoutPort.trap?.kind).toBe(VmTrapKind.IllegalArgumentException);
    });

    it("caps fallback PixelCanvas allocations at 64 when running without pixelPort", () => {
      const res = compileAndRunJavaWithStdlib(`
        public class Main {
          public static void main(String[] args) {
            for (int i = 0; i < 65; i++) {
              PixelCanvas img = new PixelCanvas(16, 16);
            }
          }
        }
      `);
      expect(res.compiled).toBe(true);
      expect(res.exitStatus).toBe("trap");
      expect(res.trap?.kind).toBe(VmTrapKind.IllegalArgumentException);
      expect(res.trap?.message).toContain("64");
    });

    it("converts throwing gridPort, pixelPort, and plotPort callbacks into clean VM traps", () => {
      const gridTrap = compileAndRunJavaWithStdlib(
        `
          public class Main {
            public static void main(String[] args) {
              GridWorld.robot().move();
            }
          }
        `,
        {
          gridPort: {
            move() {
              throw new Error("grid exploded");
            },
            turnLeft() {},
            turnRight() {},
            pickUp() {},
            putDown() {},
            setMarker() {},
            clearMarker() {},
            isFrontClear: () => false,
            isLeftClear: () => false,
            isRightClear: () => false,
            isOnItem: () => false,
            isOnGoal: () => false,
            getX: () => 0,
            getY: () => 0,
            getHeading: () => 0,
            setTile() {},
            setLabel() {},
          },
        },
      );
      expect(gridTrap.exitStatus).toBe("trap");
      expect(gridTrap.trap?.kind).toBe(VmTrapKind.IllegalArgumentException);
      expect(gridTrap.trap?.message).toContain("grid exploded");

      const pixelTrap = compileAndRunJavaWithStdlib(
        `
          public class Main {
            public static void main(String[] args) {
              PixelCanvas c = new PixelCanvas(4, 4);
              c.flush();
            }
          }
        `,
        {
          pixelPort: {
            create: () => 1,
            getWidth: () => 4,
            getHeight: () => 4,
            getRed: () => 0,
            getGreen: () => 0,
            getBlue: () => 0,
            setPixel() {},
            fill() {},
            fillRect() {},
            drawLine() {},
            flush() {
              throw new Error("pixel flush failed");
            },
          },
        },
      );
      expect(pixelTrap.exitStatus).toBe("trap");
      expect(pixelTrap.trap?.kind).toBe(VmTrapKind.IllegalArgumentException);
      expect(pixelTrap.trap?.message).toContain("pixel flush failed");

      const plotTrap = compileAndRunJavaWithStdlib(
        `
          public class Main {
            public static void main(String[] args) {
              Plot p = new Plot("Err");
              p.show();
            }
          }
        `,
        {
          plotPort: {
            create: () => 1,
            addLine() {},
            addScatter() {},
            addBar() {},
            show() {
              throw new Error("plot show failed");
            },
          },
        },
      );
      expect(plotTrap.exitStatus).toBe("trap");
      expect(plotTrap.trap?.kind).toBe(VmTrapKind.IllegalArgumentException);
      expect(plotTrap.trap?.message).toContain("plot show failed");
    });
  });
});
