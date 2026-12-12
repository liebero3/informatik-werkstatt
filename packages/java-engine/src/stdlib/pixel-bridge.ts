/**
 * Java-to-`@oide/stage` `PixelCanvas` Bridge (`@oide/java-engine/stdlib`).
 *
 * Exposes a clean Pure-Java `PixelCanvas` class whose methods delegate via leaf
 * `CALL_HOST` intrinsics (`OidePixel.*`) to an injectable `StagePixelPort`.
 *
 * Zero DOM types, zero `@oide/stage` dependency, zero `'unsafe-eval'`, zero WASM.
 */

import type { StagePixelPort } from "../compiler/host-runtime.js";
import type { SourceFileInput } from "../semantics/index.js";

export type { StagePixelPort };

export const PIXEL_JAVA_SOURCE = `public class PixelCanvas {
  private int id;

  public PixelCanvas(int width, int height) {
    this.id = OidePixel.create(width, height);
  }

  public int getWidth() {
    return OidePixel.getWidth(this.id);
  }

  public int getHeight() {
    return OidePixel.getHeight(this.id);
  }

  public int getRed(int x, int y) {
    return OidePixel.getRed(this.id, x, y);
  }

  public int getGreen(int x, int y) {
    return OidePixel.getGreen(this.id, x, y);
  }

  public int getBlue(int x, int y) {
    return OidePixel.getBlue(this.id, x, y);
  }

  public void setPixel(int x, int y, int r, int g, int b) {
    OidePixel.setPixel(this.id, x, y, r, g, b);
  }

  public void fill(int r, int g, int b) {
    OidePixel.fill(this.id, r, g, b);
  }

  public void fillRect(int x, int y, int w, int h, int r, int g, int b) {
    OidePixel.fillRect(this.id, x, y, w, h, r, g, b);
  }

  public void drawLine(int x0, int y0, int x1, int y1, int r, int g, int b) {
    OidePixel.drawLine(this.id, x0, y0, x1, y1, r, g, b);
  }

  public void flush() {
    OidePixel.flush(this.id);
  }
}
`;

export function getPixelStdlibSource(): SourceFileInput {
  return {
    uri: "stdlib:///stage/PixelCanvas.java",
    source: PIXEL_JAVA_SOURCE,
  };
}
