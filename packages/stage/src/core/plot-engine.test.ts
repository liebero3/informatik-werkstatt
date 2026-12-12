import { describe, expect, it } from "vitest";
import { OKABE_ITO_SERIES } from "./color.js";
import {
  PlotEngine,
  computeNiceAxis,
  exportPlotSvg,
} from "./plot-engine.js";
import { HeadlessStage } from "../headless/headless-stage.js";

describe("PlotEngine & exportPlotSvg (Layer D)", () => {
  it("computes clean 1-2-5 nice axis ticks and assigns Okabe-Ito defaults", () => {
    const axis = computeNiceAxis(3, 97, 5);
    expect(axis.min).toBe(0);
    expect(axis.max).toBe(100);
    expect(axis.step).toBe(20);
    expect(axis.ticks).toEqual([0, 20, 40, 60, 80, 100]);

    const plot = new PlotEngine({ title: "Growth", xLabel: "n", yLabel: "ms" });
    plot.line([1, 2, 3], [2, 4, 6], { label: "O(n)" });
    plot.scatter([1, 2, 3], [1, 4, 9], { label: "O(n^2)" });
    plot.bar([1, 2, 3], [3, 5, 2], { label: "Samples" });

    const { scene, packet } = plot.commit();
    expect(packet).not.toBeNull();
    expect(scene.series).toHaveLength(3);
    expect(scene.series[0]!.color).toBe(OKABE_ITO_SERIES[0]);
    expect(scene.series[1]!.color).toBe(OKABE_ITO_SERIES[1]);
    expect(scene.series[2]!.color).toBe(OKABE_ITO_SERIES[2]);
    // Bar series forces yAxis to include 0
    expect(scene.yAxis.min).toBeLessThanOrEqual(0);
  });

  it("samples mathematical functions safely with NaN/Infinity discontinuity gaps", () => {
    const report = HeadlessStage.runPlotScenario(
      (plot) => {
        plot.plotFunction((x) => 1 / x, -2, 2, { samples: 5, label: "1/x" });
        plot.plotFunction((x) => Math.sqrt(x), -4, 4, { samples: 9, label: "sqrt(x)" });
      },
      { title: "Discontinuities" },
    );

    expect(report.seriesStats).toHaveLength(2);
    // 1/x at x = [-2, -1, 0, 1, 2] has 1 Infinity gap at x = 0
    expect(report.seriesStats[0]!.gapCount).toBe(1);
    expect(report.seriesStats[0]!.finitePoints).toBe(4);
    // sqrt(x) on [-4..4] with 9 samples has 4 NaN gaps for x < 0
    expect(report.seriesStats[1]!.gapCount).toBe(4);
    expect(report.seriesStats[1]!.finitePoints).toBe(5);
    expect(report.seriesStats[1]!.minY).toBe(0);
    expect(report.seriesStats[1]!.maxY).toBeCloseTo(2, 6);

    // SVG path splits into multiple M segments around the gap
    const svg = exportPlotSvg(report.scene);
    const pathMatches = svg.match(/<path d="([^"]+)"/g) ?? [];
    expect(pathMatches.length).toBe(2);
    // First path (1/x) must have two "M " commands due to gap at x=0
    const firstPath = pathMatches[0]!;
    expect((firstPath.match(/M /g) ?? []).length).toBe(2);
  });

  it("strictly XML-escapes title, axis labels, and series labels in exportPlotSvg", () => {
    const plot = new PlotEngine({
      title: `Temp <script>alert("xss")</script> & 'demo'`,
      xLabel: `x < 10 & "t"`,
      yLabel: `f(x) > 0`,
    });
    plot.line([0, 1, 2], [0, 1, 4], { label: `A & <B> "C"` });
    const svg = plot.toSvg();

    expect(svg).toContain("<svg ");
    expect(svg).toContain("</svg>");
    expect(svg).not.toContain("<script>");
    expect(svg).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; &amp; &apos;demo&apos;");
    expect(svg).toContain("x &lt; 10 &amp; &quot;t&quot;");
    expect(svg).toContain("A &amp; &lt;B&gt; &quot;C&quot;");
  });

  it("handles samples: NaN gracefully in plotFunction without throwing RangeError", () => {
    const plot = new PlotEngine({ title: "Safe Samples" });
    plot.plotFunction((x) => x * x, -2, 2, { samples: Number.NaN, label: "x^2" });
    const scene = plot.buildScene();
    expect(scene.series).toHaveLength(1);
    expect(scene.series[0]!.points).toHaveLength(200);
  });
});
