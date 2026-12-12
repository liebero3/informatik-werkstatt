/**
 * Java-to-`@oide/stage` `GridWorld` & `GridRobot` Bridge (`@oide/java-engine/stdlib`).
 *
 * Exposes clean Pure-Java `GridWorld` and `GridRobot` classes whose methods delegate
 * via leaf `CALL_HOST` intrinsics (`OideGrid.*`) to an injectable `StageGridPort`.
 *
 * Zero DOM types, zero `@oide/stage` dependency, zero `'unsafe-eval'`, zero WASM.
 */

import type { StageGridPort } from "../compiler/host-runtime.js";
import type { SourceFileInput } from "../semantics/index.js";
import { extractDeclaredTypeNames } from "./source-scan.js";

export type { StageGridPort };

export const GRID_ROBOT_JAVA_SOURCE = `public class GridRobot {
  public GridRobot() {
  }

  public void move() {
    OideGrid.move();
  }

  public void turnLeft() {
    OideGrid.turnLeft();
  }

  public void turnRight() {
    OideGrid.turnRight();
  }

  public void pickUp() {
    OideGrid.pickUp();
  }

  public void putDown() {
    OideGrid.putDown();
  }

  public void setMarker() {
    OideGrid.setMarker();
  }

  public void clearMarker() {
    OideGrid.clearMarker();
  }

  public boolean isFrontClear() {
    return OideGrid.isFrontClear();
  }

  public boolean isLeftClear() {
    return OideGrid.isLeftClear();
  }

  public boolean isRightClear() {
    return OideGrid.isRightClear();
  }

  public boolean isOnItem() {
    return OideGrid.isOnItem();
  }

  public boolean isOnGoal() {
    return OideGrid.isOnGoal();
  }

  public int getX() {
    return OideGrid.getX();
  }

  public int getY() {
    return OideGrid.getY();
  }

  public int getHeading() {
    return OideGrid.getHeading();
  }
}
`;

export const GRID_WORLD_JAVA_SOURCE = `public class GridWorld {
  public static GridRobot robot() {
    return new GridRobot();
  }

  public static void setTile(int x, int y, String kind) {
    OideGrid.setTile(x, y, kind);
  }

  public static void setLabel(int x, int y, String label) {
    OideGrid.setLabel(x, y, label);
  }
}
`;

export const GRID_JAVA_SOURCE = `${GRID_ROBOT_JAVA_SOURCE}\n${GRID_WORLD_JAVA_SOURCE}`;

/**
 * Returns `SourceFileInput[]` for `GridRobot` and `GridWorld`, omitting the entire
 * coupled bundle if the user declares either `GridWorld` or `GridRobot`.
 */
export function getGridStdlibSources(
  userFiles: readonly SourceFileInput[] = [],
): readonly SourceFileInput[] {
  const userDeclared = extractDeclaredTypeNames(userFiles);
  if (userDeclared.has("GridWorld") || userDeclared.has("GridRobot")) {
    return [];
  }
  return [
    { uri: "stdlib:///stage/GridRobot.java", source: GRID_ROBOT_JAVA_SOURCE },
    { uri: "stdlib:///stage/GridWorld.java", source: GRID_WORLD_JAVA_SOURCE },
  ];
}
