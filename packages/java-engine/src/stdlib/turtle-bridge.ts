/**
 * Java-to-`@oide/stage` `Turtle` Bridge (`@oide/java-engine/stdlib`).
 *
 * Exposes a clean Pure-Java `Turtle` class whose methods delegate via leaf `CALL_HOST`
 * intrinsics (`OideTurtle.*`) to an injectable `StageTurtlePort`.
 *
 * Zero DOM types, zero `@oide/stage` dependency, zero `'unsafe-eval'`, zero WASM.
 * `@oide/stage`'s `TurtleEngine` satisfies `StageTurtlePort` directly!
 */

import type { StageTurtlePort } from "../compiler/host-runtime.js";
import type { SourceFileInput } from "../semantics/index.js";

export type { StageTurtlePort };

export const TURTLE_JAVA_SOURCE = `public class Turtle {
  public Turtle() {
  }

  public void forward(double dist) {
    OideTurtle.forward(dist);
  }

  public void backward(double dist) {
    OideTurtle.backward(dist);
  }

  public void left(double deg) {
    OideTurtle.left(deg);
  }

  public void right(double deg) {
    OideTurtle.right(deg);
  }

  public void turnTo(double deg) {
    OideTurtle.turnTo(deg);
  }

  public void moveTo(double x, double y) {
    OideTurtle.moveTo(x, y);
  }

  public void jumpTo(double x, double y) {
    OideTurtle.jumpTo(x, y);
  }

  public void home() {
    OideTurtle.home();
  }

  public void penUp() {
    OideTurtle.penUp();
  }

  public void penDown() {
    OideTurtle.penDown();
  }

  public void setColor(String color) {
    OideTurtle.setColor(color);
  }

  public void setWidth(double px) {
    OideTurtle.setWidth(px);
  }

  public void beginFill() {
    OideTurtle.beginFill();
  }

  public void endFill() {
    OideTurtle.endFill();
  }

  public void dot(double radius) {
    OideTurtle.dot(radius);
  }

  public void circle(double radius) {
    OideTurtle.circle(radius);
  }

  public void write(String text) {
    OideTurtle.write(text);
  }

  public double getX() {
    return OideTurtle.getX();
  }

  public double getY() {
    return OideTurtle.getY();
  }

  public double getHeading() {
    return OideTurtle.getHeading();
  }

  public boolean isPenDown() {
    return OideTurtle.isPenDown();
  }
}
`;

export function getTurtleStdlibSource(): SourceFileInput {
  return {
    uri: "stdlib:///stage/Turtle.java",
    source: TURTLE_JAVA_SOURCE,
  };
}
