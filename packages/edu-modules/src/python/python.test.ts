import { describe, expect, it } from "vitest";
import { StageMode, StageOpCode } from "@oide/contracts/stage-protocol";
import {
  StagePrng,
  decodeCommandBatch,
  exportTurtleSvg,
  parseColor,
  turtleItemsInDrawOrder,
} from "@oide/stage/core";
import { HeadlessStage } from "@oide/stage/headless";
import { TimelineHistory } from "@oide/stage/renderer";
import { DEFAULT_PYTHON_SOURCE } from "../meta/index.js";
import { STAGE_API_SPEC_V1 } from "@oide/stage/spec";
import {
  PYTHON_STARTER_EXAMPLES,
  hasPythonOptOut,
  setPythonOptOut,
} from "./examples.js";
import { DEFAULT_RANDOM_SEED, MAX_STEPS, MAX_TRACE_FRAMES, runPython } from "./vm.js";

describe("Clean-Room Python 3 Engine (lexer + parser + VM)", () => {
  it("evaluates arithmetic, operator precedence, and Python floor division accurately", () => {
    const res = runPython(`
a = 2 ** 3 ** 2
b = 7 // 2
c = -7 // 2
d = -7 % 2
e = -2 ** 2
f = 2 ** -1
g = 1 + 2 * 3 - 4 / 2
print(a, b, c, d, e, f, g)
`);
    expect(res.exitStatus).toBe("ok");
    expect(res.stdout.trim()).toBe("512 3 -4 1 -4 0.5 5.0");
  });

  it("supports strings, triple quotes, f-strings, lists, dicts, tuples, and slicing", () => {
    const res = runPython(`
x = 42
pi = 3.14159
msg = f"x={x}, pi={pi:.2f}, esc={{ok}}"
xs = [10, 20, 30, 40, 50]
sub = xs[1:4]
rev = xs[::-1]
d = {"a": 1, "b": 2}
d["c"] = d.get("a") + d["b"]
squares = [n * n for n in range(5) if n % 2 == 1]
print(msg)
print(sub, rev, d["c"], squares)
`);
    expect(res.exitStatus).toBe("ok");
    expect(res.stdout).toContain("x=42, pi=3.14, esc={ok}");
    expect(res.stdout).toContain("[20, 30, 40] [50, 40, 30, 20, 10] 3 [1, 9]");
  });

  it("supports functions with default args, recursion (factorial & fibonacci), and lambdas", () => {
    const res = runPython(`
def fact(n):
    if n <= 1:
        return 1
    return n * fact(n - 1)

def fib(n):
    if n <= 1:
        return n
    return fib(n - 1) + fib(n - 2)

def greet(name, prefix="Hallo"):
    return f"{prefix}, {name}!"

sq = lambda v: v * v
print(fact(6), fib(8), greet("Ada"), sq(7))
`);
    expect(res.exitStatus).toBe("ok");
    expect(res.stdout.trim()).toBe("720 21 Hallo, Ada! 49");
  });

  it("supports classes with __init__, self attributes, methods, and for/enumerate/zip unpacking", () => {
    const res = runPython(`
class Point:
    def __init__(self, x, y):
        self.x = x
        self.y = y

    def move(self, dx, dy):
        self.x += dx
        self.y += dy
        return (self.x, self.y)

p = Point(2, 3)
p.move(5, -1)

pairs = []
for i, val in enumerate(["a", "b", "c"]):
    pairs.append(f"{i}:{val}")

zipped = [k + v for k, v in zip([1, 2, 3], [10, 20, 30])]
print(p.x, p.y, ",".join(pairs), zipped)
`);
    expect(res.exitStatus).toBe("ok");
    expect(res.stdout.trim()).toBe("7 2 0:a,1:b,2:c [11, 22, 33]");
  });

  it("bridges werkstatt.Turtle (and oide.turtle alias) to HeadlessStage with closed hexagon & source anchors", () => {
    const res = runPython(`
from werkstatt import Turtle, Color

t = Turtle()
t.set_color(Color.BLUE)
for _ in range(6):
    t.forward(80)
    t.left(60)
print(round(t.x), round(t.y), round(t.heading), t.is_pen_down)
`);
    expect(res.exitStatus).toBe("ok");
    expect(res.stdout.trim()).toBe("0 0 0 True");
    expect(res.stagePackets.length).toBeGreaterThan(0);

    const stage = new HeadlessStage();
    for (const pkt of res.stagePackets) {
      stage.applyBatch(pkt);
    }
    expect(stage.mode).toBe(StageMode.Turtle);
    expect(stage.drawnSegments).toHaveLength(6);
    expect(stage.isClosedPolygon(1e-2)).toBe(true);
    expect(stage.drawnSegments[0]?.anchor?.file).toBe("main.py");
    expect(stage.drawnSegments[0]?.anchor?.line).toBe(7);

    // Compatibility alias `from oide.turtle import Turtle`
    const aliasRes = runPython(`
from oide.turtle import Turtle
t = Turtle()
t.forward(50)
print(t.get_x(), t.get_y(), t.get_heading())
`);
    expect(aliasRes.exitStatus).toBe("ok");
    expect(aliasRes.stdout.trim()).toBe("50.0 0.0 0.0");
  });

  describe("with several turtles", () => {
    const BLUE = parseColor("#0000FF");
    const YELLOW = parseColor("#FFFF00");
    const BLACK = parseColor("#000000");

    function paintedColors(packets: Parameters<typeof exportTurtleSvg>[0]): string[] {
      return [...exportTurtleSvg(packets).matchAll(/^ {2}<(?!rect)(\w+).* (?:fill|stroke)="(#\w+)"/gm)].map(
        (m) => `${m[1]} ${m[2]!.toUpperCase()}`,
      );
    }

    it("keeps a line of the first turtle on top of a later created turtle's fill", () => {
      const res = runPython(`
from werkstatt import Turtle
stift = Turtle()
hintergrund = Turtle()
hintergrund.set_color("#FFFF00")
hintergrund.begin_fill()
hintergrund.move_to(200, 0)
hintergrund.move_to(200, 150)
hintergrund.end_fill()
stift.move_to(100, 100)
hintergrund.dot(5)
stift.set_color("#000000")
stift.dot(5)
`);
      expect(res.exitStatus).toBe("ok");
      expect(paintedColors(res.stagePackets)).toEqual([
        "polygon #FFFF00",
        "polyline #FFFF00",
        "line #0072B2",
        "circle #FFFF00",
        "circle #000000",
      ]);
    });

    it("does not mix up two fills that are open at the same time", () => {
      const res = runPython(`
from werkstatt import Turtle
a = Turtle()
b = Turtle()
c = Turtle()
a.set_color("#0000FF")
b.set_color("#FFFF00")
c.set_color("#000000")
a.begin_fill()
c.forward(100)
b.begin_fill()
for t in [a, b]:
    t.pen_up()
    t.move_to(100, 0)
    t.move_to(100, 100)
b.end_fill()
a.end_fill()
`);
      expect(res.exitStatus).toBe("ok");
      const history = new TimelineHistory(1);
      for (const pkt of res.stagePackets) history.appendBatch(pkt);
      const order = turtleItemsInDrawOrder(history.currentLatestState).map((item) => item.rgba);
      expect(order).toEqual([BLUE, BLACK, YELLOW]);
    });

    it("scrubs through alternating turtles step by step, with the right source lines", () => {
      const res = runPython(`
from werkstatt import Turtle
a = Turtle()
b = Turtle()
b.left(90)
for i in range(1500):
    a.forward(1)
    b.forward(1)
`);
      expect(res.exitStatus).toBe("ok");
      expect(res.stagePackets.length).toBeGreaterThan(1);

      const history = new TimelineHistory(7);
      for (const pkt of res.stagePackets) history.appendBatch(pkt);
      expect(history.maxSeq).toBe(history.commandCount);
      const total = history.currentLatestState.segments.length;
      expect(total).toBe(3000);
      for (const missing of [0, 1, 2, 999, 2999]) {
        const state = history.seekToSeq(history.maxSeq - missing);
        expect(state.segments).toHaveLength(total - missing);
        expect(state.segments.at(-1)?.anchor?.line).toBe(missing % 2 === 0 ? 8 : 7);
        expect(state.turtles.get(0)).toMatchObject({ x: 1500 - Math.floor(missing / 2), y: 0 });
        expect(state.turtles.get(1)?.y).toBeCloseTo(1500 - Math.ceil(missing / 2));
      }
    });

    it("shows the stage that was created last when turtles and pixels are mixed", () => {
      const lastMode = (code: string) => runPython(code).stagePackets.at(-1)?.mode;
      const head = "from werkstatt import Turtle, PixelCanvas\nt = Turtle()\nt.forward(5)\nimg = PixelCanvas(4, 4)\n";
      expect(lastMode(head)).toBe(StageMode.PixelCanvas);
      expect(lastMode(`${head}u = Turtle()\nu.forward(5)\n`)).toBe(StageMode.Turtle);
    });
  });

  it("bridges werkstatt.PixelCanvas with img[x, y] = (r, g, b), grayscale loop, and PixelBlitRect batch", () => {
    const res = runPython(`
from werkstatt import PixelCanvas

img = PixelCanvas(4, 2)
img[0, 0] = (100, 150, 200)
img[1, 0] = (200, 100, 50)
for y in range(img.height):
    for x in range(img.width):
        r, g, b, a = img[x, y]
        lum = int(0.299 * r + 0.587 * g + 0.114 * b)
        img[x, y] = (lum, lum, lum)
img.flush()
print(img[0, 0], img[1, 0])
`);
    expect(res.exitStatus).toBe("ok");
    // 0.299*100 + 0.587*150 + 0.114*200 = 29.9 + 88.05 + 22.8 = 140.75 -> 140
    // 0.299*200 + 0.587*100 + 0.114*50 = 59.8 + 58.7 + 5.7 = 124.2 -> 124
    expect(res.stdout.trim()).toBe("(140, 140, 140, 255) (124, 124, 124, 255)");
    expect(res.stagePackets.length).toBeGreaterThan(0);

    const decoded = res.stagePackets.flatMap((pkt) => Array.from(decodeCommandBatch(pkt)));
    const blitCmd = decoded.find((cmd) => cmd.op === StageOpCode.PixelBlitRect);
    expect(blitCmd).toBeDefined();
    const packetWithRaster = res.stagePackets.find(
      (pkt) => pkt.rasters !== undefined && pkt.rasters.length > 0,
    );
    expect(packetWithRaster).toBeDefined();
    const rgba = new Uint8ClampedArray(packetWithRaster!.rasters![0]!);
    expect(rgba[0]).toBe(140);
    expect(rgba[1]).toBe(140);
    expect(rgba[2]).toBe(140);
    expect(rgba[3]).toBe(255);
    expect(rgba[4]).toBe(124);
  });

  it("bridges werkstatt.Plot (and Plotter alias) with lambda function plotting, PlotCommit, and XML-safe SVG", () => {
    const res = runPython(`
from werkstatt import Plot

p = Plot(title="Parabel <x^2>", x_label="x", y_label="y")
p.function(lambda x: x * x, -3, 3, samples=60, label="f(x)=x^2")
svg = p.show()
print(len(svg) > 100)
`);
    expect(res.exitStatus).toBe("ok");
    expect(res.stdout.trim()).toBe("True");
    expect(res.plotSvg).not.toBeNull();
    expect(res.plotSvg!).toContain("<svg");
    expect(res.plotSvg!).toContain("&lt;x^2&gt;");

    const stage = new HeadlessStage();
    for (const pkt of res.stagePackets) {
      stage.applyBatch(pkt);
    }
    expect(stage.mode).toBe(StageMode.Plot);
    expect(stage.lastPlotScene).not.toBeNull();
    expect(stage.lastPlotScene!.series).toHaveLength(1);
    expect(stage.lastPlotScene!.series[0]!.points).toHaveLength(60);
  });

  it("bridges werkstatt.GridWorld robot movement and sensors", () => {
    const res = runPython(`
from werkstatt import GridWorld

w = GridWorld(4, 3)
bot = w.robot()
steps = 0
while bot.is_front_clear():
    bot.move()
    steps += 1
bot.turn_right()
while bot.is_front_clear():
    bot.move()
    steps += 1
print(steps, bot.x, bot.y, bot.is_on_goal())
`);
    expect(res.exitStatus).toBe("ok");
    expect(res.stdout.trim()).toBe("5 3 2 True");
    expect(res.stagePackets.length).toBeGreaterThan(0);
  });

  it("captures Time-Travel trace frames with line numbers, locals, stdoutLen, and stageSeq", () => {
    const res = runPython(
      `from werkstatt import Turtle
t = Turtle()
total = 0
for i in range(3):
    total += i + 1
    t.forward(20)
    print(total)
`,
      { trace: true },
    );
    expect(res.exitStatus).toBe("ok");
    expect(res.trace.length).toBeGreaterThan(5);
    const last = res.trace[res.trace.length - 1]!;
    expect(last.line).toBeGreaterThanOrEqual(4);
    expect(last.locals["total"]).toBe("6");
    expect(last.stdoutLen).toBeGreaterThan(0);
    expect(typeof last.stageSeq).toBe("number");
  });

  it("runs all 3 Diffkurs starter examples cleanly to ok in BOTH normal and Debug-Trace mode", () => {
    for (const ex of PYTHON_STARTER_EXAMPLES) {
      const fastRes = runPython(ex.source, { trace: false });
      expect(fastRes.exitStatus, `Fast '${ex.id}' failed: ${fastRes.diagnostics[0]?.messageDe ?? ""}`).toBe("ok");
      expect(fastRes.diagnostics).toHaveLength(0);
      expect(fastRes.stagePackets.length).toBeGreaterThan(0);
      expect(fastRes.stdout.length).toBeGreaterThan(0);

      const traceRes = runPython(ex.source, { trace: true });
      expect(traceRes.exitStatus, `Trace '${ex.id}' failed: ${traceRes.diagnostics[0]?.messageDe ?? ""}`).toBe("ok");
      expect(traceRes.diagnostics).toHaveLength(0);
      expect(traceRes.trace.length).toBeGreaterThan(0);
      expect(traceRes.stagePackets.length).toBeGreaterThan(0);
    }
  });

  it("prints the turtle flower's end position without a negative zero", () => {
    const rosette = PYTHON_STARTER_EXAMPLES.find((ex) => ex.id === "turtle-rosette");
    expect(rosette?.source).toBe(DEFAULT_PYTHON_SOURCE);
    expect(runPython(DEFAULT_PYTHON_SOURCE).stdout.trim()).toBe(
      "Fertig! Position: (0, 0), Richtung: 0°",
    );
  });

  it("detects and toggles # nicht zeigen Beamer-Opt-Out in lines 1–3", () => {
    expect(hasPythonOptOut("x = 1\n# nicht zeigen\ny = 2")).toBe(true);
    expect(hasPythonOptOut("a = 1\nb = 2\nc = 3\n# nicht zeigen\n")).toBe(false);
    const added = setPythonOptOut("print(1)", true);
    expect(hasPythonOptOut(added)).toBe(true);
    const removed = setPythonOptOut(added, false);
    expect(hasPythonOptOut(removed)).toBe(false);
  });
});

describe("Adversarial DoS & Prototype-Safety Defenses", () => {
  it("terminates infinite while True loop cleanly with exitStatus === 'step_limit'", () => {
    const res = runPython(`
while True:
    pass
`);
    expect(res.exitStatus).toBe("step_limit");
    expect(res.diagnostics.length).toBe(1);
    expect(res.stepsExecuted).toBe(MAX_STEPS + 1);
    expect(res.diagnostics[0]!.messageDe).toBe(
      "Das Programm wurde nach 5.000.000 Schritten angehalten. Vielleicht enthält es eine Endlosschleife.",
    );
  });

  it("terminates infinite recursion cleanly with exitStatus === 'call_depth_exceeded'", () => {
    const res = runPython(`
def boom(n):
    return boom(n + 1)

boom(0)
`);
    expect(res.exitStatus).toBe("call_depth_exceeded");
    expect(res.diagnostics.length).toBe(1);
  });

  it.each([
    [
      "sum of a loop",
      `
s = 0
for i in range(60000):
    s += i
print(s)
`,
      "1799970000",
    ],
    [
      "prime numbers",
      `
count = 0
for n in range(2, 1001):
    prime = True
    for t in range(2, n):
        if n % t == 0:
            prime = False
            break
    if prime:
        count += 1
print(count)
`,
      "168",
    ],
    [
      "bubble sort",
      `
xs = [(i * 7919) % 1000 for i in range(200)]
for i in range(len(xs)):
    for j in range(len(xs) - 1 - i):
        if xs[j] > xs[j + 1]:
            h = xs[j]
            xs[j] = xs[j + 1]
            xs[j + 1] = h
print(xs == sorted(xs))
`,
      "True",
    ],
    [
      "towers of Hanoi",
      `
def hanoi(n):
    if n == 0:
        return 0
    return hanoi(n - 1) + 1 + hanoi(n - 1)
print(hanoi(14))
`,
      "16383",
    ],
    [
      "recursive sum",
      `
def summe(n):
    if n == 0:
        return 0
    else:
        return n + summe(n - 1)
print(summe(100))
`,
      "5050",
    ],
  ])("runs ordinary lesson programs to the end: %s", (_name, source, expected) => {
    for (const trace of [false, true]) {
      const res = runPython(source, { trace });
      expect(res.diagnostics).toEqual([]);
      expect(res.exitStatus).toBe("ok");
      expect(res.stdout.trim()).toBe(expected);
      expect(res.trace.length).toBeLessThanOrEqual(MAX_TRACE_FRAMES);
    }
  });

  it("reports a full JavaScript stack like a recursion that is too deep", () => {
    // Every Python call needs so many nested expressions that the stack is full before the limit.
    const res = runPython(`
def f(n):
    return ${"max(0, ".repeat(40)}f(n + 1)${")".repeat(40)}

f(0)
`);
    expect(res.exitStatus).toBe("call_depth_exceeded");
    expect(res.diagnostics).toEqual([
      {
        severity: "error",
        line: 3,
        col: 1,
        messageDe:
          "Zu viele Funktionsaufrufe stecken ineinander. Vielleicht endet eine Rekursion nicht.",
      },
    ]);
  });

  it("does not hide endless recursion or missing input inside a plotted function", () => {
    const plot = (body: string): string => `
from werkstatt import Plot
def f(x):
    return ${body}
Plot().function(f, 0, 1)
`;
    expect(runPython(plot("f(x)")).exitStatus).toBe("call_depth_exceeded");
    expect(runPython(plot("float(input())"), { interactiveInput: true }).terminatedReason).toBe(
      "awaiting_input",
    );
  });

  it("names too much output as the reason", () => {
    const res = runPython(`
while True:
    print("Hallo")
`);
    expect(res.exitStatus).toBe("output_limit");
    expect(res.stdout.length).toBeGreaterThan(65_000);
    expect(res.diagnostics[0]).toMatchObject({
      line: 3,
      messageDe:
        "Das Programm hat mehr als 65.536 Zeichen ausgegeben. Vielleicht enthält es eine Endlosschleife.",
    });
  });

  it("names too many stage commands as the reason and keeps what was drawn", () => {
    const res = runPython(`
from werkstatt import Turtle
t = Turtle()
while True:
    t.forward(1)
`);
    expect(res.exitStatus).toBe("stage_limit");
    expect(res.stagePackets.at(-1)?.endSeq).toBe(250_000);
    expect(res.diagnostics[0]).toMatchObject({
      line: 5,
      messageDe:
        "Das Programm hat mehr als 250.000 Befehle für die Bühne ausgeführt. Vielleicht enthält es eine Endlosschleife.",
    });
  });

  it.each([
    ["new canvases", "PixelCanvas(1000, 1000)"],
    ["images of one canvas", "c.fill(1, 2, 3)\n    c.flush()"],
    ["grid worlds", "GridWorld(32, 32)"],
    ["points of plots", "Plot().line(xs, xs)"],
    ["labels of plots", "Plot(big, big, big).line([], [], label=big)"],
    ["pictures of a plot", "p.show()"],
    ["SVG texts of a plot", "p.to_svg()"],
    ["labels of many grid worlds", "w = GridWorld(2, 2)\n    for i in range(2000):\n        w.set_label(0, 0, big + str(i))"],
  ])("stops a program before the stages fill the memory: %s", (_name, body) => {
    const res = runPython(`
from werkstatt import GridWorld, PixelCanvas, Plot
c = PixelCanvas(1000, 1000)
xs = list(range(5000))
big = "x" * 16000
p = Plot(big)
while True:
    ${body}
`);
    expect(res.exitStatus).toBe("stage_limit");
    expect(res.diagnostics[0]!.messageDe).toContain("zu viele Bilder, Diagramme");
    // The size counts, not only the number of things.
    expect(res.stepsExecuted).toBeLessThan(50_000);
  }, 30_000);

  it.each([
    ["labels", { tile: "floor", label: "x".repeat(2_000) }],
    ["items", { tile: "floor", items: 20 }],
  ])("counts the contents of a loaded grid world: %s", (_name, cell) => {
    const res = runPython(
      `from werkstatt import GridWorld\nwhile True:\n    GridWorld.load("level.grid.json")\n`,
      {
        files: {
          "level.grid.json": JSON.stringify({
            schema: "oide.gridworld.v1",
            cols: 10,
            rows: 10,
            cells: Array(100).fill(cell),
            actors: [],
          }),
        },
      },
    );
    expect(res.exitStatus).toBe("stage_limit");
    expect(res.stepsExecuted).toBeLessThan(5_000);
  }, 30_000);

  it("does not copy the images of a stopped program beyond the limit and keeps the small drawings", () => {
    const imageBytes = (source: string): number => {
      const res = runPython(source);
      expect(res.exitStatus).toBe("stage_limit");
      expect(res.stagePackets.some((packet) => packet.mode === StageMode.Turtle)).toBe(true);
      return res.stagePackets
        .flatMap((packet) => packet.rasters ?? [])
        .reduce((sum, raster) => sum + raster.byteLength, 0);
    };
    const endless = `
from werkstatt import PixelCanvas, Turtle
while True:
    PixelCanvas(1000, 1000)
    Turtle().forward(10)
`;
    expect(imageBytes(endless)).toBeLessThan(8 * 1024 * 1024);
    expect(imageBytes(endless.replace("while True", "for i in range(100)"))).toBeLessThan(
      150 * 1024 * 1024,
    );
  }, 30_000);

  it.each(["Plot(svg)", "Plot(y_label=svg)", "Plot().line([], [], label=svg)", "Plot().function(abs, 0, 1, label=svg)"])(
    "does not take the long SVG text of a plot as text of another one: %s",
    (plot) => {
      const res = runPython(`
from werkstatt import Plot
p = Plot()
for i in range(3):
    p.line([], [], label="x" * 16000)
svg = p.to_svg()
${plot}
`);
      expect(res.exitStatus).toBe("memory_limit");
      expect(res.diagnostics[0]).toMatchObject({
        line: 7,
        messageDe: "Zeichenkettenlimit (16384 Zeichen) überschritten.",
      });
    },
  );

  it("rejects more series than the stage can show in one plot", () => {
    const plot = (series: number): string => `
from werkstatt import Plot
p = Plot()
for i in range(${series}):
    p.bar([1, 2], [i, i])
p.show()
`;
    const full = runPython(plot(64));
    expect(full.exitStatus).toBe("ok");
    expect(() => new HeadlessStage().applyBatch(full.stagePackets[0]!)).not.toThrow();

    const res = runPython(plot(65));
    expect(res.exitStatus).toBe("stage_limit");
    expect(res.stagePackets).toEqual([]);
    expect(res.diagnostics[0]).toMatchObject({
      line: 5,
      messageDe:
        "Ein Diagramm kann höchstens 64 Datenreihen zeigen. Vielleicht enthält das Programm eine Endlosschleife.",
    });
  });

  it("rejects break, continue and return in the wrong place", () => {
    expect(runPython("print(1)\nreturn 2").diagnostics[0]!.messageDe).toBe(
      "'return' ist nur in einer Funktion erlaubt.",
    );
    const res = runPython(`
def f():
    break
for i in range(3):
    f()
`);
    expect(res.exitStatus).toBe("runtime_error");
    expect(res.diagnostics[0]).toMatchObject({
      line: 3,
      messageDe: "'break' ist nur in einer Schleife erlaubt.",
    });
  });

  it("leaves loops, with blocks and functions through return, break and continue", () => {
    const res = runPython(`
class Kontext:
    def __enter__(self):
        return self
    def __exit__(self, a, b, c):
        print("zu")
def suche(xs, ziel):
    for i in range(len(xs)):
        while True:
            with Kontext():
                if xs[i] == ziel:
                    return i
                break
        continue
    return -1
print(suche([4, 5, 6], 5), suche([4], 9))
`);
    expect(res.diagnostics).toEqual([]);
    expect(res.stdout).toBe("zu\nzu\nzu\n1 -1\n");
  });

  it("caps string doubling cleanly at MAX_STRING_LENGTH without OOM", () => {
    const res = runPython(`
s = "A"
for _ in range(30):
    s = s + s
`);
    expect(res.exitStatus).toBe("memory_limit");
    expect(res.diagnostics[0]!.messageDe).toContain("Zeichenkettenlimit");
  });

  it("rejects huge list(range(10**9)) and [0] * 10**9 cleanly without OOM", () => {
    const r1 = runPython(`xs = list(range(10 ** 9))`);
    expect(r1.exitStatus).toBe("memory_limit");

    const r2 = runPython(`ys = [0] * (10 ** 9)`);
    expect(r2.exitStatus).toBe("memory_limit");
  });

  it("prevents prototype pollution via __proto__, constructor, and toString keys", () => {
    const res = runPython(`
d = {}
d["__proto__"] = {"polluted": True}
d["constructor"] = "evil"
d["toString"] = "override"
__proto__ = 123
print(d["constructor"], d["toString"], __proto__)
`);
    expect(res.exitStatus).toBe("ok");
    expect(res.stdout.trim()).toBe("evil override 123");
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });

  it("blocks pre-check OOM amplification in formatPyValue/snapshotEnv, str.replace, and str.join", () => {
    const snapRes = runPython(
      `
a = ["x" * 100] * 24
b = [a] * 24
c = [b] * 24
d = [c] * 24
`,
      { trace: true },
    );
    expect(snapRes.exitStatus).toBe("ok");
    expect((snapRes.finalLocals["d"] ?? "").length).toBeLessThanOrEqual(260);

    const repRes = runPython(`s = ("a" * 10000).replace("a", "b" * 10000)`);
    expect(repRes.exitStatus).toBe("memory_limit");

    const joinRes = runPython(`s = ("x" * 1000).join(["y" * 1000] * 100)`);
    expect(joinRes.exitStatus).toBe("memory_limit");
  });

  it("rejects recursive parser depth bombs cleanly with syntax_error instead of RangeError", () => {
    const bombs = [
      `for ${"(".repeat(9000)}x${")".repeat(9000)} in []: pass`,
      `${"not ".repeat(500)}True`,
      `${"-".repeat(500)}1`,
      `${"2**".repeat(500)}1`,
    ];
    for (const src of bombs) {
      const res = runPython(src);
      expect(res.exitStatus).toBe("syntax_error");
      expect(res.diagnostics.length).toBeGreaterThan(0);
    }
  });

  it("guards cycles and deep nesting in pyEquals, pyCompareOrder, dictKeyString, and formatPyValue", () => {
    const eqCycle = runPython(`
a = []
a.append(a)
b = []
b.append(b)
x = (a == b)
`);
    expect(eqCycle.exitStatus).toBe("runtime_error");
    expect(eqCycle.diagnostics[0]?.messageDe).toContain("Verschachtelungstiefe");

    const cmpCycle = runPython(`
a = []
a.append(a)
b = []
b.append(b)
x = (a < b)
`);
    expect(cmpCycle.exitStatus).toBe("runtime_error");
    expect(cmpCycle.diagnostics[0]?.messageDe).toContain("Verschachtelungstiefe");

    const deepKey = runPython(`
k = (1,)
for _ in range(40):
    k = (k,)
d = {}
d[k] = 1
`);
    expect(deepKey.exitStatus).toBe("runtime_error");
    expect(deepKey.diagnostics[0]?.messageDe).toContain("Verschachtelungstiefe");

    const fmtCycle = runPython(`
a = []
a.append(a)
print(a)
`);
    expect(fmtCycle.exitStatus).toBe("ok");
    expect(fmtCycle.stdout.trim()).toBe("[[...]]");
  });

  describe("input() builtin & zero-SAB stdin modes", () => {
    it("reads lines via stdinLines for input(), input(prompt), and int(input())", () => {
      const res = runPython(
        `
name = input("Name: ")
a = int(input())
b = float(input("Faktor: "))
print(f"Hallo {name}: {a * b}")
`,
        { stdinLines: ["Ada", "10", "2.5"] },
      );
      expect(res.exitStatus).toBe("ok");
      expect(res.stdout).toBe("Name: Faktor: Hallo Ada: 25.0\n");
    });

    it("strips trailing \\n and \\r\\n from raw stdin matching CPython 3", () => {
      const res = runPython(
        `
l1 = input()
l2 = input()
l3 = input()
print(len(l1), l1, "|", len(l2), l2, "|", len(l3), l3)
`,
        { stdin: "alpha\r\nbeta\ngamma" },
      );
      expect(res.exitStatus).toBe("ok");
      expect(res.stdout).toBe("5 alpha | 4 beta | 5 gamma\n");
    });

    it("raises EOFError when stdin is exhausted in batch/grader mode", () => {
      const empty = runPython(`x = input("Eingabe: ")`);
      expect(empty.exitStatus).toBe("runtime_error");
      expect(empty.stdout).toBe("Eingabe: ");
      expect(empty.diagnostics[0]?.messageDe).toContain("EOFError");

      const exhausted = runPython(
        `
a = input()
b = input()
`,
        { stdin: "only-one\n" },
      );
      expect(exhausted.exitStatus).toBe("runtime_error");
      expect(exhausted.diagnostics[0]?.messageDe).toContain("EOFError");
    });

    it("returns awaiting_input with inputPrompt when interactiveInput is true", () => {
      const source = `
name = input("Name: ")
age = int(input("Alter: "))
print(name, age + 1)
`;
      const step1 = runPython(source, { interactiveInput: true });
      expect(step1.terminatedReason).toBe("awaiting_input");
      expect(step1.inputPrompt).toBe("Name: ");
      expect(step1.stdout).toBe("Name: ");

      const step2 = runPython(source, {
        interactiveInput: true,
        stdinLines: ["Grace"],
      });
      expect(step2.terminatedReason).toBe("awaiting_input");
      expect(step2.inputPrompt).toBe("Alter: ");
      expect(step2.stdout).toBe("Name: Alter: ");

      const step3 = runPython(source, {
        interactiveInput: true,
        stdinLines: ["Grace", "41"],
      });
      expect(step3.exitStatus).toBe("ok");
      expect(step3.stdout).toBe("Name: Alter: Grace 42\n");
    });

    it("supports synchronous onReadLine callback and EOF on null", () => {
      const prompts: string[] = [];
      const answers: (string | null)[] = ["42", null];
      const res = runPython(
        `
x = int(input("Zahl: "))
print("ok", x)
y = input("Mehr: ")
`,
        {
          onReadLine: (prompt) => {
            prompts.push(prompt);
            return answers.shift() ?? null;
          },
        },
      );
      expect(prompts).toEqual(["Zahl: ", "Mehr: "]);
      expect(res.exitStatus).toBe("runtime_error");
      expect(res.stdout).toBe("Zahl: ok 42\nMehr: ");
      expect(res.diagnostics[0]?.messageDe).toContain("EOFError");
    });
  });

  describe("GridWorld.load & GridRobot", () => {
    const level = JSON.stringify({
      schema: "oide.gridworld.v1",
      cols: 3,
      rows: 2,
      cells: ["S.G", "#*#"],
      actors: [{ id: "bot", x: 1, y: 0, dir: "east" }],
    });
    const load = (files: Readonly<Record<string, string>> | undefined, name = '"level.grid.json"') =>
      runPython(`from werkstatt import GridWorld\nworld = GridWorld.load(${name})\nprint(world.cols, world.rows)`, {
        ...(files !== undefined ? { files } : {}),
      });

    it("loads a level from the in-memory project files", () => {
      const res = load({ "level.grid.json": level });
      expect(res.diagnostics).toEqual([]);
      expect(res.stdout).toBe("3 2\n");
      expect(res.stagePackets.length).toBeGreaterThan(0);
    });

    it("explains missing and invalid level files in German", () => {
      const messageOf = (res: ReturnType<typeof runPython>) => {
        expect(res.exitStatus).toBe("runtime_error");
        expect(res.diagnostics[0]?.line).toBe(2);
        return res.diagnostics[0]?.messageDe;
      };
      expect(messageOf(load(undefined))).toBe(
        "Die Datei „level.grid.json“ wurde nicht gefunden. Zu diesem Programm gehören keine weiteren Dateien.",
      );
      expect(messageOf(load({ "welt.grid.json": level }))).toBe(
        "Die Datei „level.grid.json“ wurde nicht gefunden. Vorhanden: welt.grid.json.",
      );
      // Names from Object.prototype are not files, and nothing is read from disk.
      expect(messageOf(load({}, '"constructor"'))).toContain("wurde nicht gefunden");
      expect(messageOf(load({}, '"/etc/hostname"'))).toContain("wurde nicht gefunden");
      for (const broken of ["{", "[]", level.replace("S.G", "S.")]) {
        expect(messageOf(load({ "level.grid.json": broken }))).toBe(
          "Die Datei „level.grid.json“ enthält keine gültige Gitterwelt. Prüfe Größe, Felder und Startposition des Roboters.",
        );
      }
      expect(messageOf(load({}, ""))).toContain("erwartet einen Dateinamen");
    });

    it("explains a level without a robot", () => {
      const res = runPython(
        'from werkstatt import GridWorld\nbot = GridWorld.load("a.json").robot()',
        { files: { "a.json": level.replace(/"actors".*/, '"actors":[]}') } },
      );
      expect(res.diagnostics[0]?.messageDe).toBe("In dieser Gitterwelt steht kein Roboter.");
    });

    it("offers every robot method of the stage API spec with the specified return type", () => {
      for (const method of STAGE_API_SPEC_V1.layers.gridWorld.actorMethods) {
        const res = runPython(
          `from werkstatt import GridWorld\nbot = GridWorld(3, 3).robot()\nprint(bot.${method.pythonName}() in [True, False])`,
        );
        expect(res.diagnostics, method.pythonName).toEqual([]);
        expect(res.stdout, method.pythonName).toBe(method.returns === "boolean" ? "True\n" : "False\n");
      }
    });

    it("senses walls on both sides and sets and clears markers", () => {
      const res = runPython(
        `
from werkstatt import GridWorld
bot = GridWorld.load("level.grid.json").robot()
print(bot.is_left_clear(), bot.is_right_clear(), bot.is_marked())
bot.mark()
print(bot.is_marked())
bot.unmark()
print(bot.is_marked())
`,
        { files: { "level.grid.json": level } },
      );
      expect(res.diagnostics).toEqual([]);
      expect(res.stdout).toBe("False True False\nTrue\nFalse\n");
    });
  });

  it("fills in a given colour and restores the pen colour, also with t.fill() unchanged", () => {
    const res = runPython(`
from werkstatt import Turtle
t = Turtle()
t.set_color("#D55E00")
with t.fill("#56B4E9"):
    t.forward(10)
    t.left(90)
    t.forward(10)
t.forward(10)
with t.fill():
    t.set_color("#009E73")
    t.forward(10)
t.forward(10)
`);
    expect(res.diagnostics).toEqual([]);
    const stage = new HeadlessStage();
    for (const packet of res.stagePackets) stage.applyBatch(packet);
    const colors = stage.drawnSegments.map((segment) => (segment.rgba >>> 8).toString(16).padStart(6, "0"));
    expect(colors).toEqual(["56b4e9", "56b4e9", "d55e00", "009e73", "009e73"]);

    const colorOf = (call: string) => {
      const run = runPython(`from werkstatt import Turtle\nt = Turtle()\nwith ${call}:\n    t.forward(10)`);
      expect(run.diagnostics).toEqual([]);
      const single = new HeadlessStage();
      for (const packet of run.stagePackets) single.applyBatch(packet);
      return single.drawnSegments[0]!.rgba;
    };
    expect(colorOf('t.fill(color="#56B4E9")')).toBe(colorOf('t.fill("#56B4E9")'));
  });

  it("explains a wrong use of t.fill()", () => {
    const failureOf = (code: string) => {
      const res = runPython(`from werkstatt import Turtle\nt = Turtle()\n${code}\n`);
      expect(res.exitStatus, code).toBe("runtime_error");
      expect(res.diagnostics[0]?.line).toBe(3);
      return res.diagnostics[0]?.messageDe;
    };
    expect(failureOf("t.fill(3)")).toBe("fill() erwartet einen Farbnamen oder Hex-Wert.");
    expect(failureOf("with t.fill(color=3):\n    pass")).toBe("fill() erwartet einen Farbnamen oder Hex-Wert.");
    expect(failureOf('with t.fill(farbe="blue"):\n    pass')).toBe(
      "fill() kennt das Argument 'farbe' nicht. Erlaubt ist nur 'color'.",
    );
    for (const call of ['t.fill("blue", "red")', 't.fill("blue", color="red")']) {
      expect(failureOf(`with ${call}:\n    pass`)).toBe("fill() erwartet höchstens eine Farbe.");
    }
    for (const call of ['t.fill("blue")', "t.fill()"]) {
      expect(failureOf(call)).toBe(
        "fill() füllt nur zusammen mit 'with': with t.fill(\"blue\"): und darunter eingerückt die Fläche zeichnen.",
      );
    }
  });

  it("lets functions change module variables with global", () => {
    const res = runPython(`
punkte = 1
def plus():
    global punkte, neu
    punkte += 1
    neu = "da"
def lokal():
    punkte = 99
    return punkte
def aussen():
    punkte = 50
    def innen():
        global punkte
        punkte += 1
    innen()
    return punkte
plus()
print(punkte, neu, lokal(), aussen(), punkte)
`);
    expect(res.diagnostics).toEqual([]);
    expect(res.stdout).toBe("2 da 99 50 3\n");

    // A class body has its own `global`; it does not extend to the function around it.
    expect(runPython("x = 1\nclass C:\n    global x\n    x = 2\nprint(x)").stdout).toBe("2\n");
    expect(
      runPython("x = 1\ndef f():\n    class C:\n        global x\n        x = 2\n    x = 3\nf()\nprint(x)").stdout,
    ).toBe("2\n");
    expect(
      runPython("x = 1\ndef f():\n    global x\n    class C:\n        x = 2\n    x = x + 2\nf()\nprint(x)").stdout,
    ).toBe("3\n");
    expect(runPython("global x\nx = 1\nclass C:\n    def f(self):\n        global x\n        x = 2\nC().f()\nprint(x)").stdout).toBe("2\n");

    const clash = runPython("def f(a):\n    global a\n    a = 1\n");
    expect(clash.exitStatus).toBe("syntax_error");
    expect(clash.diagnostics[0]?.messageDe).toBe("'a' kann nicht zugleich Parameter und 'global' sein.");
  });

  it("reads Unicode escapes like CPython", () => {
    const res = runPython('print("\\u00e4\\x41\\U0001F422|")');
    expect(res.diagnostics).toEqual([]);
    expect(res.stdout).toBe("äA🐢|\n");
  });

  // CPython reports a syntax error here; the learner sees the typo in the output instead.
  it("keeps an incomplete Unicode escape as it was typed", () => {
    expect(runPython('print("\\u12|", f"\\u12|")').stdout).toBe("\\u12| \\u12|\n");
  });

  it("resolves escapes in f-strings only after finding the {expressions}", () => {
    const outputOf = (source: string): string => {
      const res = runPython(source);
      expect(res.diagnostics, source).toEqual([]);
      return res.stdout;
    };
    // Expected values from CPython 3.14.
    expect(outputOf(String.raw`print(f'\x7b1+1\x7d')`)).toBe("{1+1}\n");
    expect(outputOf(String.raw`print(f"\u007b{1+1}\u007d\t{{\x41}}")`)).toBe("{2}\t{A}\n");
    expect(outputOf(String.raw`print(f"{'\n'.join(['a', 'b'])}\\{1}\"{2}\"")`)).toBe('a\nb\\1"2"\n');
    expect(outputOf(String.raw`print(rf"\x41{'\x41'}\n", f"{7:\x2e2f}")`)).toBe("\\x41A\\n 7.00\n");
    expect(outputOf('print(f"""a\\\nb\n{1}\\x41""")\nprint(2)')).toBe("ab\n1A\n2\n");
    // Not allowed in CPython, but it always worked here.
    expect(outputOf(String.raw`d = {"k": 3}
print(f"{d[\"k\"]}")`)).toBe("3\n");
  });

  it("computes // and % from the same remainder, like CPython", () => {
    const cases: readonly (readonly [string, string])[] = [
      ["1 // 0.1", "9.0"],
      ["1 % 0.1", "0.09999999999999995"],
      ["5.5 // 0.1", "54.0"],
      ["5.5 % 0.1", "0.0999999999999997"],
      ["-1 // 0.1", "-10.0"],
      ["0.3 // -0.1", "-3.0"],
      ["-7 // 2", "-4"],
      ["-7 % 3", "2"],
      ["7 // -3", "-3"],
      ["7 % -3", "-2"],
      ["-7.5 // 2", "-4.0"],
      ["-7.5 % 2", "0.5"],
      ["-6 // 3", "-2"],
      ["-6 % 3", "0"],
      ["5 // (1e308 * 10)", "0.0"],
      ["-5 // (1e308 * 10)", "-1.0"],
      ["0.0 % (1e308 * 10)", "0.0"],
      ["9007199254740991 // 2", "4503599627370495"],
      ["1e16 // 3", "3333333333333333.0"],
      ["-1e16 // 3", "-3333333333333335.0"],
      // The sign of a zero shows in the direction it points to.
      ["round(math.atan2(-0.0 // 2, -1), 3)", "-3.142"],
      ["round(math.atan2(-5.0 // -7, -1), 3)", "3.142"],
      ["round(math.atan2(6.0 % -3, -1), 3)", "-3.142"],
      ["round(math.atan2(6 % -3, -1), 3)", "3.142"],
    ];
    for (const [expression, expected] of cases) {
      expect(runPython(`import math\nprint(${expression})`).stdout, expression).toBe(`${expected}\n`);
    }
    expect(runPython("x = 1\nx //= 0.1\ny = 5.5\ny %= 0.1\nprint(x, y)").stdout).toBe(
      "9.0 0.0999999999999997\n",
    );
  });

  it("offers the conversions of the plus, arithmetic and condition blocks", () => {
    const res = runPython(`
from werkstatt import add, to_number, is_true
print(add(1, 2), add("1", 2), add(1.5, "a"), add(True, " x"))
print(to_number(" 5 "), to_number("-2.5"), to_number("abc"), to_number(""), to_number("Infinity"), to_number(3.5), to_number(True))
print(is_true("0"), is_true("false"), is_true(""), is_true("nein"), is_true(0), is_true(2))
`);
    expect(res.diagnostics).toEqual([]);
    expect(res.stdout).toBe("3 12 1.5a True x\n5 -2.5 0 0 0 3.5 1\nFalse False False True False True\n");

    const messageOf = (code: string) =>
      runPython(`from werkstatt import add, to_number\n${code}`).diagnostics[0]?.messageDe;
    expect(messageOf("add(1)")).toBe("add() erwartet 2 Argumente, aber 1 erhalten.");
    expect(messageOf("to_number([1])")).toBe("to_number() kann den Typ 'list' nicht in eine Zahl umwandeln.");
  });

  it("names the end of the line in syntax errors instead of printing a line break", () => {
    const messageOf = (source: string) => runPython(source).diagnostics[0]?.messageDe;
    expect(messageOf("def f():\n    global\n    x = 1\n")).toBe(
      "Erwartet: Variablenname nach 'global', gefunden: Zeilenende.",
    );
    expect(messageOf("x =\n")).toBe("Unerwartetes Zeilenende im Ausdruck.");
    expect(messageOf("x = )\n")).toBe("Unerwartetes Token ')' im Ausdruck.");
  });

  it("names the class or function when an attribute does not exist", () => {
    const messageOf = (code: string) =>
      runPython(`from werkstatt import GridWorld, Turtle\n${code}`).diagnostics[0]?.messageDe;
    expect(messageOf("GridWorld.lade('x')")).toBe("'GridWorld' hat kein Attribut 'lade'. Vorhanden: load.");
    expect(messageOf("Turtle.forward(10)")).toBe("'Turtle' hat kein Attribut 'forward'.");
    expect(messageOf("print.laut")).toBe("'print' hat kein Attribut 'laut'.");
  });
});

describe("deterministic random module (#167)", () => {
  it("supports import random, import random as r, from random import ..., and from random import *", () => {
    const res = runPython(`
import random
import random as r
from random import randint, randrange, uniform, choice, shuffle, seed, random as rand_float

seed(42)
a = [random.randint(1, 100), r.randrange(10), rand_float(), uniform(1, 2), choice(["x", "y"])]
seed(42)
b = [randint(1, 100), randrange(10), random.random(), r.uniform(1, 2), r.choice(["x", "y"])]

def draw_inside():
    import random
    return random.randint(1, 1000)

seed(99)
d1 = draw_inside()
d2 = draw_inside()
seed(99)
e1 = randint(1, 1000)
e2 = randint(1, 1000)

print(a == b, (d1, d2) == (e1, e2), str(random))
`);
    expect(res.diagnostics).toEqual([]);
    expect(res.exitStatus).toBe("ok");
    expect(res.stdout.trim()).toBe("True True <module 'random'>");

    const starRes = runPython(`
from random import *
seed(42)
xs = [1, 2, 3, 4]
shuffle(xs)
print(randint(1, 6), randrange(5), round(random(), 4), round(uniform(1, 2), 4), choice("ab"), xs)
`);
    expect(starRes.diagnostics).toEqual([]);
    expect(starRes.exitStatus).toBe("ok");
    expect(starRes.stdout.trim().length).toBeGreaterThan(0);

    const unknownSymbol = runPython("from random import gauss");
    expect(unknownSymbol.exitStatus).toBe("runtime_error");
    expect(unknownSymbol.diagnostics[0]?.messageDe).toContain("gauss");

    const unknownMod = runPython("import nonexistent_mod");
    expect(unknownMod.exitStatus).toBe("runtime_error");
    expect(unknownMod.diagnostics[0]?.messageDe).toContain("random");
  });

  it("backs random(), randint(), uniform(), and choice() bit-for-bit with StagePrng (Mulberry32)", () => {
    const defaultPrng = new StagePrng(DEFAULT_RANDOM_SEED);
    const expectedDefault = Array.from({ length: 5 }, () => defaultPrng.nextFloat());
    const defaultRes = runPython(`
import random
for _ in range(5):
    print(random.random())
`);
    expect(defaultRes.exitStatus).toBe("ok");
    expect(defaultRes.stdout.trim().split("\n").map(Number)).toEqual(expectedDefault);

    const seededPrng = new StagePrng(42);
    const expectedSeeded = [
      seededPrng.nextFloat(),
      seededPrng.nextInt(1, 6),
      seededPrng.nextRange(2.5, 7.5),
      seededPrng.pick(["rot", "gruen", "blau"]),
    ];
    const byOption = runPython(
      `
import random
print(random.random())
print(random.randint(1, 6))
print(random.uniform(2.5, 7.5))
print(random.choice(["rot", "gruen", "blau"]))
`,
      { randomSeed: 42 },
    );
    const bySeedCall = runPython(`
import random
random.seed(42)
print(random.random())
print(random.randint(1, 6))
print(random.uniform(2.5, 7.5))
print(random.choice(["rot", "gruen", "blau"]))
`);
    expect(byOption.exitStatus).toBe("ok");
    expect(bySeedCall.exitStatus).toBe("ok");
    expect(byOption.stdout).toBe(bySeedCall.stdout);
    const lines = byOption.stdout.trim().split("\n");
    expect(Number(lines[0])).toBe(expectedSeeded[0]);
    expect(Number(lines[1])).toBe(expectedSeeded[1]);
    expect(Number(lines[2])).toBe(expectedSeeded[2]);
    expect(lines[3]).toBe(expectedSeeded[3]);
  });

  it("proves determinism across runs, trace mode, and seed types (int, bool, float, str, None/no-arg)", () => {
    const sample = (prefix: string, options: { randomSeed?: number; trace?: boolean } = {}) => {
      const res = runPython(
        `import random
${prefix}
out = [random.random(), random.randint(1, 100000), random.randrange(0, 100, 3)]
print(out)
`,
        options,
      );
      expect(res.diagnostics, prefix).toEqual([]);
      expect(res.exitStatus, prefix).toBe("ok");
      return res.stdout.trim();
    };

    // Same default seed -> identical across repeated runs and debug trace mode
    const def1 = sample("");
    const def2 = sample("");
    const defTrace = sample("", { trace: true });
    expect(def2).toBe(def1);
    expect(defTrace).toBe(def1);

    // Different options.randomSeed -> different sequence
    expect(sample("", { randomSeed: 7 })).not.toBe(def1);
    expect(sample("", { randomSeed: 42 })).toBe(sample("", { randomSeed: 42 }));

    // seed() and seed(None) deterministically reset to the initial VM seed
    const resetRes = runPython(
      `
import random
first = [random.random(), random.randint(1, 100)]
r_none = random.seed(None)
after_none = [random.random(), random.randint(1, 100)]
random.seed(999)
other = [random.random(), random.randint(1, 100)]
r_noarg = random.seed()
after_noarg = [random.random(), random.randint(1, 100)]
print(r_none is None, r_noarg is None, first == after_none, first == after_noarg, first != other)
`,
      { randomSeed: 77 },
    );
    expect(resetRes.exitStatus).toBe("ok");
    expect(resetRes.stdout.trim()).toBe("True True True True True");

    // Integer, boolean, float, and string seed equivalences & distinctness
    expect(sample("random.seed(0)")).not.toBe(sample("random.seed(1)"));
    expect(sample("random.seed(0)")).toBe(sample("", { randomSeed: 0 }));
    expect(sample("random.seed(0)")).toBe(sample("random.seed(False)"));
    expect(sample("random.seed(0)")).toBe(sample("random.seed(0.0)"));
    expect(sample("random.seed(0)")).toBe(sample("random.seed(-0.0)"));
    expect(sample("random.seed(1)")).toBe(sample("random.seed(True)"));
    expect(sample("random.seed(1)")).toBe(sample("random.seed(1.0)"));
    expect(sample("random.seed(a=42)")).toBe(sample("random.seed(42)"));

    expect(sample("random.seed(-42)")).toBe(sample("random.seed(-42)"));
    expect(sample("random.seed(-42)")).not.toBe(sample("random.seed(42)"));
    expect(sample("random.seed(-1)")).not.toBe(sample("random.seed(4294967295)"));
    expect(sample("random.seed(10 ** 12)")).toBe(sample("random.seed(10 ** 12)"));
    expect(sample("random.seed(10 ** 12)")).not.toBe(sample("random.seed(10 ** 12 + 1)"));

    expect(sample("random.seed(3.14)")).toBe(sample("random.seed(3.14)"));
    expect(sample("random.seed(3.14)")).not.toBe(sample("random.seed(3.15)"));
    expect(sample("random.seed(1.5)")).not.toBe(sample("random.seed(1)"));
    expect(sample("random.seed(1e308 * 10)")).toBe(sample("random.seed(1e308 * 10)"));
    expect(sample("random.seed(1e308 * 10)")).not.toBe(sample("random.seed(-1e308 * 10)"));
    expect(sample("random.seed((1e308 * 10) - (1e308 * 10))")).toBe(
      sample("random.seed((1e308 * 10) - (1e308 * 10))"),
    );

    expect(sample('random.seed("informatik")')).toBe(sample('random.seed("informatik")'));
    expect(sample('random.seed("informatik")')).not.toBe(sample('random.seed("werkstatt")'));
    expect(sample('random.seed("1")')).not.toBe(sample("random.seed(1)"));
    expect(sample('random.seed("")')).not.toBe(sample("random.seed(0)"));
    expect(sample('random.seed("🎲")')).toBe(sample('random.seed("🎲")'));

    // Invalid seed types & arity
    for (const bad of ["random.seed([1])", "random.seed((1,))", "random.seed({})", "random.seed(len)"]) {
      const res = runPython(`import random\n${bad}`);
      expect(res.exitStatus, bad).toBe("runtime_error");
      expect(res.diagnostics[0]?.messageDe, bad).toContain("TypeError");
    }
    expect(runPython("import random\nrandom.seed(1, 2)").exitStatus).toBe("runtime_error");
    expect(runPython("import random\nrandom.seed(x=1)").exitStatus).toBe("runtime_error");
  });

  it("implements randint(a, b) inclusively with strict integer and range validation", () => {
    const res = runPython(`
import random
random.seed(123)
dice = [random.randint(1, 6) for _ in range(200)]
neg = [random.randint(-4, -1) for _ in range(100)]
same = [random.randint(5, 5) for _ in range(5)]
zero = random.randint(0, 0)
bool_range = [random.randint(False, True) for _ in range(40)]
kw = random.randint(b=6, a=1)
big = [random.randint(0, 10 ** 12) for _ in range(50)]
print(
    min(dice) == 1 and max(dice) == 6,
    min(neg) == -4 and max(neg) == -1,
    same == [5, 5, 5, 5, 5],
    zero == 0 and type(zero) == "<class 'int'>",
    min(bool_range) == 0 and max(bool_range) == 1,
    1 <= kw <= 6,
    min(big) >= 0 and max(big) <= 10 ** 12 and max(big) > 10 ** 10,
)
`);
    expect(res.diagnostics).toEqual([]);
    expect(res.stdout.trim()).toBe("True True True True True True True");

    for (const expr of [
      "random.randint(6, 1)",
      "random.randint(-1, -6)",
      "random.randint(0, int(1e308 * 10))",
      "random.randint(int(-1e308 * 10), 0)",
      "random.randint(int((1e308 * 10) - (1e308 * 10)), 5)",
    ]) {
      const err = runPython(`import random\n${expr}`);
      expect(err.exitStatus, expr).toBe("runtime_error");
      expect(err.diagnostics[0]?.messageDe, expr).toContain("ValueError");
    }
    const bigSpan = runPython(`
import random
random.seed(17)
xs = [random.randint(-4503599627370498, 4503599627370497) for _ in range(100)]
print(min(xs) >= -4503599627370498 and max(xs) <= 4503599627370497 and min(xs) < 0 and max(xs) > 0)
`);
    expect(bigSpan.diagnostics).toEqual([]);
    expect(bigSpan.stdout.trim()).toBe("True");
    for (const expr of [
      "random.randint(1.0, 6)",
      "random.randint(1, 6.0)",
      "random.randint(1.5, 6)",
      'random.randint("1", 6)',
      "random.randint(1, None)",
    ]) {
      const err = runPython(`import random\n${expr}`);
      expect(err.exitStatus, expr).toBe("runtime_error");
      expect(err.diagnostics[0]?.messageDe, expr).toContain("TypeError");
    }
    expect(runPython("import random\nrandom.randint(1)").exitStatus).toBe("runtime_error");
    expect(runPython("import random\nrandom.randint(1, 2, 3)").exitStatus).toBe("runtime_error");
  });

  it("implements randrange(stop) and randrange(start, stop[, step]) with Python semantics", () => {
    const res = runPython(`
import random
random.seed(7)
r1 = [random.randrange(5) for _ in range(120)]
r_one = [random.randrange(1) for _ in range(5)]
r2 = [random.randrange(3, 8) for _ in range(120)]
r_even = [random.randrange(0, 10, 2) for _ in range(120)]
r_odd_stop = [random.randrange(0, 11, 2) for _ in range(120)]
r_neg_step = [random.randrange(10, 0, -2) for _ in range(120)]
r_neg_bounds = [random.randrange(-2, -10, -3) for _ in range(120)]
r_none_stop = random.randrange(10, None)
r_none_step1 = random.randrange(10, None, 1)
r_step_true_with_stop = random.randrange(1, 5, True)
r_kw = random.randrange(start=2, stop=10, step=2)
r_big = [random.randrange(0, 2 ** 53 + 2, 2) for _ in range(40)]

print(
    min(r1) == 0 and max(r1) == 4,
    r_one == [0, 0, 0, 0, 0],
    min(r2) == 3 and max(r2) == 7,
    min(r_even) == 0 and max(r_even) == 8 and len([x for x in r_even if x not in [0, 2, 4, 6, 8]]) == 0,
    min(r_odd_stop) == 0 and max(r_odd_stop) == 10 and len([x for x in r_odd_stop if x not in [0, 2, 4, 6, 8, 10]]) == 0,
    min(r_neg_step) == 2 and max(r_neg_step) == 10 and len([x for x in r_neg_step if x not in [10, 8, 6, 4, 2]]) == 0,
    min(r_neg_bounds) == -8 and max(r_neg_bounds) == -2 and len([x for x in r_neg_bounds if x not in [-2, -5, -8]]) == 0,
    0 <= r_none_stop < 10 and 0 <= r_none_step1 < 10 and 1 <= r_step_true_with_stop < 5,
    r_kw in [2, 4, 6, 8],
    min(r_big) >= 0 and max(r_big) < 2 ** 53 + 2 and len([x for x in r_big if x % 2 != 0]) == 0,
)
`);
    expect(res.diagnostics).toEqual([]);
    expect(res.stdout.trim()).toBe("True True True True True True True True True True");

    // Exact BigInt regression checks for safe-integer ranges whose span exceeds MAX_SAFE_INTEGER
    const largeGrid = runPython(`
import random
random.seed(42)

grid1_expected = [-4503599627370498, -2702159776422299, -900719925474100, 900719925474099, 2702159776422298]
g1 = [random.randrange(-4503599627370498, 4503599627370497, 1801439850948199) for _ in range(150)]

grid2_expected = [-4503599627370498, -2702159776422299, -900719925474100, 900719925474099, 2702159776422298, 4503599627370497]
g2 = [random.randrange(-4503599627370498, 4503599627370498, 1801439850948199) for _ in range(200)]

grid3_expected = [-4503599627370498, -1501199875790167, 1501199875790164, 4503599627370495]
g3 = [random.randrange(-4503599627370498, 4503599627370498, 3002399751580331) for _ in range(150)]

grid4_expected = [4503599627370498, 2702159776422299, 900719925474100, -900719925474099, -2702159776422298, -4503599627370497]
g4 = [random.randrange(4503599627370498, -4503599627370498, -1801439850948199) for _ in range(200)]

print(
    len([x for x in g1 if x not in grid1_expected]) == 0 and max(g1) == 2702159776422298,
    len([x for x in g2 if x not in grid2_expected]) == 0 and max(g2) == 4503599627370497 and (4503599627370498 not in g2),
    len([x for x in g3 if x not in grid3_expected]) == 0 and max(g3) == 4503599627370495,
    len([x for x in g4 if x not in grid4_expected]) == 0 and min(g4) == -4503599627370497 and (-4503599627370498 not in g4),
)
`);
    expect(largeGrid.diagnostics).toEqual([]);
    expect(largeGrid.stdout.trim()).toBe("True True True True");

    for (const expr of [
      "random.randrange(0)",
      "random.randrange(-5)",
      "random.randrange(5, 5)",
      "random.randrange(5, 1)",
      "random.randrange(0, 10, 0)",
      "random.randrange(0, 10, -1)",
      "random.randrange(10, 0, 1)",
      "random.randrange(1, 5, False)",
      "random.randrange(int(1e308 * 10))",
      "random.randrange(0, int(1e308 * 10))",
      "random.randrange(int(-1e308 * 10), 10)",
      "random.randrange(0, 10, int(1e308 * 10))",
      "random.randrange(0, 10, int((1e308 * 10) - (1e308 * 10)))",
    ]) {
      const err = runPython(`import random\n${expr}`);
      expect(err.exitStatus, expr).toBe("runtime_error");
      expect(err.diagnostics[0]?.messageDe, expr).toContain("ValueError");
    }
    for (const expr of [
      "random.randrange(5.0)",
      "random.randrange(1, 5.0)",
      "random.randrange(1, 5, 1.0)",
      "random.randrange(10, None, 2)",
      "random.randrange(10, step=2)",
      "random.randrange(10, None, 1.0)",
      "random.randrange(10, None, True)",
      "random.randrange(10, step=True)",
      "random.randrange(10, None, None)",
      "random.randrange(1, 5, None)",
      'random.randrange("5")',
    ]) {
      const err = runPython(`import random\n${expr}`);
      expect(err.exitStatus, expr).toBe("runtime_error");
      expect(err.diagnostics[0]?.messageDe, expr).toContain("TypeError");
    }
    expect(runPython("import random\nrandom.randrange()").exitStatus).toBe("runtime_error");
    expect(runPython("import random\nrandom.randrange(1, 2, 3, 4)").exitStatus).toBe("runtime_error");
  });

  it("implements random() and uniform(a, b) including a > b and a == b", () => {
    const res = runPython(`
import random
random.seed(2025)
fs = [random.random() for _ in range(200)]
u_asc = [random.uniform(2, 5) for _ in range(100)]
u_desc = [random.uniform(5, 2) for _ in range(100)]
u_neg = [random.uniform(-3.5, -1.25) for _ in range(100)]
u_eq = random.uniform(3, 3)
u_bool = random.uniform(False, True)
u_kw = random.uniform(b=10, a=20)
print(
    min(fs) >= 0.0 and max(fs) < 1.0 and type(fs[0]) == "<class 'float'>",
    min(u_asc) >= 2.0 and max(u_asc) <= 5.0 and min(u_asc) < 3.0 and max(u_asc) > 4.0,
    min(u_desc) >= 2.0 and max(u_desc) <= 5.0 and min(u_desc) < 3.0 and max(u_desc) > 4.0,
    min(u_neg) >= -3.5 and max(u_neg) <= -1.25,
    u_eq == 3.0 and type(u_eq) == "<class 'float'>",
    0.0 <= u_bool <= 1.0 and type(u_bool) == "<class 'float'>",
    10.0 <= u_kw <= 20.0,
)
`);
    expect(res.diagnostics).toEqual([]);
    expect(res.stdout.trim()).toBe("True True True True True True True");

    expect(runPython("import random\nrandom.random(1)").exitStatus).toBe("runtime_error");
    for (const expr of ['random.uniform("1", 2)', "random.uniform(1, None)", "random.uniform([1], 2)"]) {
      const err = runPython(`import random\n${expr}`);
      expect(err.exitStatus, expr).toBe("runtime_error");
      expect(err.diagnostics[0]?.messageDe, expr).toContain("TypeError");
    }
    expect(runPython("import random\nrandom.uniform(1)").exitStatus).toBe("runtime_error");
    expect(runPython("import random\nrandom.uniform(1, 2, 3)").exitStatus).toBe("runtime_error");
  });

  it("implements choice(seq) on lists, tuples, strings (incl. Unicode), and ranges, raising IndexError on empty", () => {
    const res = runPython(`
import random
random.seed(11)
from_list = [random.choice([10, 20, 30]) for _ in range(60)]
from_tuple = [random.choice(("a", "b", "c")) for _ in range(60)]
from_str = [random.choice("xyz") for _ in range(60)]
from_emoji = [random.choice("🎲🎯🎪") for _ in range(60)]
from_range = [random.choice(range(10, 20, 2)) for _ in range(60)]
singles = [random.choice([99]), random.choice((99,)), random.choice("q"), random.choice(range(5, 6))]
kw = random.choice(seq=[7, 8, 9])
print(
    10 in from_list and 20 in from_list and 30 in from_list,
    "a" in from_tuple and "b" in from_tuple and "c" in from_tuple,
    "x" in from_str and "y" in from_str and "z" in from_str,
    "🎲" in from_emoji and "🎯" in from_emoji and "🎪" in from_emoji and ord(from_emoji[0]) > 0x10000,
    min(from_range) == 10 and max(from_range) == 18 and len([v for v in from_range if v % 2 != 0]) == 0,
    singles == [99, 99, "q", 5],
    kw in [7, 8, 9],
)
`);
    expect(res.diagnostics).toEqual([]);
    expect(res.stdout.trim()).toBe("True True True True True True True");

    for (const expr of [
      "random.choice([])",
      "random.choice(())",
      'random.choice("")',
      "random.choice(range(0))",
    ]) {
      const err = runPython(`import random\n${expr}`);
      expect(err.exitStatus, expr).toBe("runtime_error");
      expect(err.diagnostics[0]?.messageDe, expr).toContain("IndexError");
    }
    for (const expr of ["random.choice(42)", "random.choice(None)", 'random.choice({"a": 1})']) {
      const err = runPython(`import random\n${expr}`);
      expect(err.exitStatus, expr).toBe("runtime_error");
      expect(err.diagnostics[0]?.messageDe, expr).toContain("TypeError");
    }
    expect(runPython("import random\nrandom.choice()").exitStatus).toBe("runtime_error");
    expect(runPython("import random\nrandom.choice([1], [2])").exitStatus).toBe("runtime_error");
  });

  it("implements shuffle(x) in-place via Fisher-Yates, returning None and rejecting immutable sequences", () => {
    const res = runPython(`
import random
random.seed(42)
cards = [1, 2, 3, 4, 5, 6, 7, 8]
alias = cards
ret = random.shuffle(cards)

empty = []
ret_empty = random.shuffle(empty)
single = [99]
ret_single = random.shuffle(x=single)

random.seed(42)
cards_same_seed = [1, 2, 3, 4, 5, 6, 7, 8]
random.shuffle(cards_same_seed)

random.seed(99)
cards_diff_seed = [1, 2, 3, 4, 5, 6, 7, 8]
random.shuffle(cards_diff_seed)

print(
    ret is None and ret_empty is None and ret_single is None,
    alias is cards and alias == cards,
    sorted(cards) == [1, 2, 3, 4, 5, 6, 7, 8],
    cards != [1, 2, 3, 4, 5, 6, 7, 8],
    cards == cards_same_seed,
    cards != cards_diff_seed,
    empty == [] and single == [99],
)
`);
    expect(res.diagnostics).toEqual([]);
    expect(res.stdout.trim()).toBe("True True True True True True True");

    for (const expr of [
      "random.shuffle((1, 2, 3))",
      'random.shuffle("abc")',
      "random.shuffle(range(5))",
      'random.shuffle({"a": 1})',
      "random.shuffle(42)",
      "random.shuffle(None)",
    ]) {
      const err = runPython(`import random\n${expr}`);
      expect(err.exitStatus, expr).toBe("runtime_error");
      expect(err.diagnostics[0]?.messageDe, expr).toContain("TypeError");
    }
    expect(runPython("import random\nrandom.shuffle()").exitStatus).toBe("runtime_error");
    expect(runPython("import random\nrandom.shuffle([1], [2])").exitStatus).toBe("runtime_error");
  });

  it("supports Kl. 8-Q2 dice statistics with werkstatt.Plot deterministically in fast and trace mode", () => {
    const source = `
import random
from werkstatt import Plot

random.seed(42)
counts = [0, 0, 0, 0, 0, 0]
for _ in range(600):
    roll = random.randint(1, 6)
    counts[roll - 1] += 1

p = Plot(title="Wuerfelstatistik", x_label="Augenzahl", y_label="Haeufigkeit")
p.bar([1, 2, 3, 4, 5, 6], counts, label="600 Wuerfe")
p.show()
print(sum(counts), counts)
`;
    const fast = runPython(source);
    const traced = runPython(source, { trace: true });
    expect(fast.exitStatus).toBe("ok");
    expect(traced.exitStatus).toBe("ok");
    expect(fast.stdout).toBe(traced.stdout);
    expect(fast.plotSvg).toBe(traced.plotSvg);
    expect(fast.stdout.startsWith("600 [")).toBe(true);
    expect(fast.plotSvg).toContain("<svg");
  });
});
