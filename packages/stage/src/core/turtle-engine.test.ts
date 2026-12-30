import { describe, expect, it } from "vitest";
import {
  StageMode,
  StageOpCode,
  type CommandBatchPacket,
} from "@oide/contracts/stage-protocol";
import { HeadlessStage } from "../headless/headless-stage.js";
import { CommandBatchEncoder, decodeCommandBatch } from "./command-encoder.js";
import {
  TurtleEngine,
  exportTurtleSvg,
  findSegmentAtPoint,
} from "./turtle-engine.js";

describe("TurtleEngine & SVG export", () => {
  it("draws a regular hexagon verified as a closed polygon by HeadlessStage", () => {
    const { stage, turtle } = HeadlessStage.recordTurtle((t) => {
      for (let i = 0; i < 6; i++) {
        t.forward(100);
        t.left(60);
      }
    });

    expect(turtle.drawnSegments).toHaveLength(6);
    expect(stage.drawnSegments).toHaveLength(6);
    expect(stage.isClosedPolygon(1e-2)).toBe(true);
    expect(stage.vertexCount).toBe(6);
    expect(stage.totalPathLength).toBeCloseTo(600, 1);
    expect(stage.hasSegmentNear(0, 0, 100, 0, 0.5)).toBe(true);
    expect(turtle.x).toBeCloseTo(0, 4);
    expect(turtle.y).toBeCloseTo(0, 4);
  });

  it("handles 10,000+ segment Koch snowflake stress test rapidly and accurately", () => {
    // 3 sides * 4^6 = 12,288 segments (> 10,000 segments!)
    const depth = 6;
    const expectedSegments = 3 * 4 ** depth;

    function koch(t: TurtleEngine, length: number, level: number): void {
      if (level === 0) {
        t.forward(length);
        return;
      }
      const third = length / 3;
      koch(t, third, level - 1);
      t.left(60);
      koch(t, third, level - 1);
      t.right(120);
      koch(t, third, level - 1);
      t.left(60);
      koch(t, third, level - 1);
    }

    const start = performance.now();
    const { stage, turtle } = HeadlessStage.recordTurtle(
      (t) => {
        t.instant(true);
        for (let side = 0; side < 3; side++) {
          koch(t, 240, depth);
          t.right(120);
        }
      },
      { maxTotalCommands: 100_000 },
    );
    const elapsedMs = performance.now() - start;

    expect(turtle.drawnSegments).toHaveLength(expectedSegments);
    expect(stage.drawnSegments).toHaveLength(expectedSegments);
    expect(stage.isClosedPolygon(0.5)).toBe(true);
    // Must execute well under 500ms even in CI
    expect(elapsedMs).toBeLessThan(500);
    // Log benchmark timing for PR verification summary
    console.info(
      `[bench] Koch snowflake (${expectedSegments} segments): ${elapsedMs.toFixed(2)} ms`,
    );
  });

  it("supports beginFill/endFill and distinguishes math vs compass heading modes", () => {
    const mathTurtle = new TurtleEngine({ headingMode: "math" });
    mathTurtle.beginFill();
    mathTurtle.forward(50); // +x (50, 0)
    mathTurtle.left(90); // North
    mathTurtle.forward(50); // (50, 50)
    mathTurtle.home();
    mathTurtle.endFill();

    expect(mathTurtle.filledPolygons).toHaveLength(1);
    expect(mathTurtle.filledPolygons[0]!.vertices).toHaveLength(4);

    // Compass mode: 0° is North (+y), right(90) is East (+x)
    const compassTurtle = new TurtleEngine({ headingMode: "compass" });
    compassTurtle.forward(40);
    expect(compassTurtle.x).toBeCloseTo(0, 5);
    expect(compassTurtle.y).toBeCloseTo(40, 5);
    compassTurtle.right(90);
    compassTurtle.forward(30);
    expect(compassTurtle.x).toBeCloseTo(30, 5);
    expect(compassTurtle.y).toBeCloseTo(40, 5);
    expect(compassTurtle.heading).toBe(90);
  });

  it("keeps the source line of each turtle when two share an encoder", () => {
    const packets: CommandBatchPacket[] = [];
    // Small batches, so that anchors also have to survive a flush in between
    const encoder = new CommandBatchEncoder({
      mode: StageMode.Turtle,
      maxBatchCommands: 3,
      onFlush: (packet) => packets.push(packet),
    });
    const a = new TurtleEngine({ turtleId: 0, encoder });
    const b = new TurtleEngine({ turtleId: 1, encoder });
    a.setSourceAnchor({ file: "main.py", line: 10 });
    b.setSourceAnchor({ file: "main.py", line: 20 });
    // Created while another turtle's anchor is active
    const c = new TurtleEngine({ turtleId: 2, encoder });
    for (let i = 0; i < 3; i++) {
      a.forward(50).dot(5);
      b.forward(50).write("b");
      c.forward(50);
    }
    a.beginFill().forward(10).left(90).forward(10);
    b.setSourceAnchor(null).forward(50);
    a.endFill();
    const rest = encoder.flush();
    if (rest !== null) packets.push(rest);

    const lines = [new Set<unknown>(), new Set<unknown>(), new Set<unknown>()];
    for (const cmd of packets.flatMap((packet) => [...decodeCommandBatch(packet)])) {
      if (cmd.op === StageOpCode.InitStage || cmd.op === StageOpCode.TurtleSpawn) {
        expect(cmd.anchor).toBeUndefined();
      } else if ("turtleId" in cmd) {
        lines[cmd.turtleId]!.add(cmd.anchor?.line);
      }
    }
    expect(lines).toEqual([new Set([10]), new Set([20, undefined]), new Set([undefined])]);
    expect(a.drawnSegments.every((s) => s.anchor?.line === 10)).toBe(true);
  });

  it("maps clicked segments back to exact SourceAnchor (Reverse Source-Mapping)", () => {
    const t = new TurtleEngine();
    t.setSourceAnchor({ file: "quadrat.py", line: 4, blockId: "blk_edge_1" });
    t.forward(100);
    t.left(90);
    t.setSourceAnchor({ file: "quadrat.py", line: 7, blockId: "blk_edge_2" });
    t.forward(100);

    const hit1 = findSegmentAtPoint(t.drawnSegments, 50, 2, 5);
    expect(hit1).toMatchObject({ file: "quadrat.py", line: 4, blockId: "blk_edge_1" });

    const hit2 = findSegmentAtPoint(t.drawnSegments, 99, 55, 5);
    expect(hit2).toMatchObject({ file: "quadrat.py", line: 7, blockId: "blk_edge_2" });

    const miss = findSegmentAtPoint(t.drawnSegments, -50, -50, 5);
    expect(miss).toBeNull();

    // Thick-stroke hit-test: width 20 -> halfWidth 10 + tolerance 2 = 12, click at y=9 must hit
    const thick = new TurtleEngine();
    thick.setWidth(20).setSourceAnchor({ file: "thick.py", line: 3, blockId: "blk_thick" });
    thick.forward(100);
    expect(findSegmentAtPoint(thick.drawnSegments, 50, 9, 2)).toMatchObject({
      file: "thick.py",
      line: 3,
      blockId: "blk_thick",
    });

    // Non-finite inputs or negative tolerance must safely return null
    expect(findSegmentAtPoint(thick.drawnSegments, Number.NaN, 0, 5)).toBeNull();
    expect(findSegmentAtPoint(thick.drawnSegments, 50, 0, -1)).toBeNull();
  });

  it("exports clean self-contained SVG with strict XML escaping against script injection", () => {
    const t = new TurtleEngine({ width: 400, height: 300 });
    t.setColor("#0072B2").setWidth(3);
    t.beginFill();
    t.forward(60).left(90).forward(60).left(90).forward(60).left(90).forward(60);
    t.endFill();
    t.dot(5);
    t.write('Hello </text><script>alert("xss")</script> & <tag>');

    const svg = exportTurtleSvg(t);
    expect(svg.startsWith("<svg ")).toBe(true);
    expect(svg.endsWith("</svg>")).toBe(true);
    expect(svg).toContain('viewBox="-200 -150 400 300"');
    expect(svg).toContain("<polygon ");
    expect(svg).toContain("<polyline ");
    expect(svg).toContain("<circle ");
    expect(svg).toContain("<text ");
    // Must NEVER contain raw unescaped script tags
    expect(svg).not.toContain("<script>");
    expect(svg).not.toContain("</script>");
    expect(svg).toContain("&lt;/text&gt;&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; &amp; &lt;tag&gt;");

    // Also verify exporting directly from CommandBatchPacket matches
    const svgFromPackets = exportTurtleSvg(t.getPackets());
    expect(svgFromPackets).toContain("&lt;script&gt;");
    expect(svgFromPackets).toContain("<polygon ");
  });

  it("clamps precision and skips non-finite geometry in exportTurtleSvg", () => {
    const svg = exportTurtleSvg(
      {
        width: Number.NaN,
        height: -100,
        bgRgba: 0xffffffff,
        segments: [
          { seq: 1, x1: 0, y1: 0, x2: Number.POSITIVE_INFINITY, y2: 10, rgba: 0x000000ff, width: 2, opacity: 1 },
          { seq: 2, x1: 0, y1: 0, x2: 50, y2: 0, rgba: 0x0072b2ff, width: 2, opacity: 2.5 },
        ],
        polygons: [
          {
            seq: 3,
            vertices: [
              { x: 0, y: 0 },
              { x: Number.NaN, y: 10 },
              { x: 10, y: 10 },
            ],
            rgba: 0x0072b2ff,
            opacity: 1,
          },
        ],
        dots: [{ seq: 4, x: 10, y: 10, radius: Number.NaN, rgba: 0x0072b2ff, opacity: 1 }],
        texts: [{ seq: 5, x: 0, y: Number.POSITIVE_INFINITY, text: "bad", fontSize: 12, rgba: 0x0072b2ff, opacity: 1 }],
      },
      { precision: 99 },
    );

    expect(svg).not.toContain("NaN");
    expect(svg).not.toContain("Infinity");
    expect(svg).toContain('width="800" height="600"');
    expect(svg).toContain("<line ");
    expect(svg).not.toContain("<polygon ");
    expect(svg).not.toContain("<circle ");
    expect(svg).not.toContain("<text ");
  });

  it("exposes exact currentSeq matching CommandBatchEncoder.lastSeq across drawing commands", () => {
    const t = new TurtleEngine();
    // InitStage (1) + TurtleSpawn (2)
    expect(t.currentSeq).toBe(2);

    t.setColor("#0072B2").setWidth(4).penUp(); // local pen state only -> no stage command
    expect(t.currentSeq).toBe(2);

    t.penDown().forward(50); // TurtleMove (3)
    expect(t.currentSeq).toBe(3);

    t.left(90); // TurtleTurn (4)
    expect(t.currentSeq).toBe(4);

    t.beginFill().forward(50).left(90).forward(50).endFill(); // FillBegin(5), Move(6), Turn(7), Move(8), FillEnd(9)
    expect(t.currentSeq).toBe(9);

    const decoded = t.getPackets().flatMap((p) => [...decodeCommandBatch(p)]);
    expect(decoded[decoded.length - 1]!.seq).toBe(t.currentSeq);
  });
});
