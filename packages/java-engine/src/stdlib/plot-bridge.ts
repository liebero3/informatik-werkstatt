/**
 * Java-to-`@oide/stage` `Plot` Bridge (`@oide/java-engine/stdlib`).
 *
 * Exposes a clean Pure-Java `Plot` class whose methods delegate via leaf
 * `CALL_HOST` intrinsics (`OidePlot.*`) to an injectable `StagePlotPort`.
 *
 * Zero DOM types, zero `@oide/stage` dependency, zero `'unsafe-eval'`, zero WASM.
 */

import type { StagePlotPort } from "../compiler/host-runtime.js";
import type { SourceFileInput } from "../semantics/index.js";

export type { StagePlotPort };

export const PLOT_JAVA_SOURCE = `public class Plot {
  private int id;

  public Plot(String title) {
    this.id = OidePlot.create(title, "x", "y");
  }

  public Plot(String title, String xLabel, String yLabel) {
    this.id = OidePlot.create(title, xLabel, yLabel);
  }

  public void line(double[] xs, double[] ys, String label) {
    OidePlot.addLine(this.id, xs, ys, label, null);
  }

  public void line(double[] xs, double[] ys, String label, String color) {
    OidePlot.addLine(this.id, xs, ys, label, color);
  }

  public void scatter(double[] xs, double[] ys, String label) {
    OidePlot.addScatter(this.id, xs, ys, label, null);
  }

  public void scatter(double[] xs, double[] ys, String label, String color) {
    OidePlot.addScatter(this.id, xs, ys, label, color);
  }

  public void bar(double[] xs, double[] ys, String label) {
    OidePlot.addBar(this.id, xs, ys, label, null);
  }

  public void bar(double[] xs, double[] ys, String label, String color) {
    OidePlot.addBar(this.id, xs, ys, label, color);
  }

  public void show() {
    OidePlot.show(this.id);
  }
}
`;

export function getPlotStdlibSource(): SourceFileInput {
  return {
    uri: "stdlib:///stage/Plot.java",
    source: PLOT_JAVA_SOURCE,
  };
}
