/**
 * Dedicated Zone-1 Module Web Worker for Java 21 execution & JUnit 5 test runs.
 *
 * Runs `compileAndRunJavaWithStdlib` (with Turtle, GridWorld, PixelCanvas, and Plot
 * stage bridges) and `runJUnitTests` off the main thread.
 * Zero `SharedArrayBuffer`, zero `'unsafe-eval'`, zero DOM dependencies.
 */

import type { CommandBatchPacket } from "@oide/contracts/stage-protocol";
import type {
  StageGridPort,
  StagePixelPort,
  StagePlotPort,
} from "@oide/java-engine/compiler";
import type { SourceFileInput } from "@oide/java-engine/semantics";
import {
  compileAndRunJavaWithStdlib,
  detectJavaCompilationMode,
  runJUnitTests,
} from "@oide/java-engine/stdlib";
import {
  directionNameToCode,
  GridWorldEngine,
  PixelCanvasEngine,
  PlotEngine,
  TurtleEngine,
  type GridTileName,
  type GridWorldDocument,
} from "@oide/stage/core";
import {
  collectStagePacketTransferables,
  DEFAULT_JAVA_TIME_LIMIT_MS,
  isDedicatedWorkerGlobalScope,
  WORKER_PROTOCOL_VERSION,
  type DedicatedWorkerScopeLike,
  type JavaExecRequest,
  type JavaExecResponse,
  type JavaExecRunPayload,
  type WorkerSourceFile,
} from "./protocol.js";

const MAX_IMAGE_BYTES = 512 * 1024 * 1024;
/** Rough fixed cost of one canvas, plot or `show()`. */
const IMAGE_BASE_BYTES = 8 * 1024;
const PLOT_POINT_BYTES = 32;

function buildJavaSourceInputs(
  source: string,
  uri?: string,
  extraFiles?: readonly WorkerSourceFile[],
): string | readonly SourceFileInput[] {
  const activeUri = uri ?? "ws:///Main.java";
  if (extraFiles !== undefined && extraFiles.length > 0) {
    const deduped: SourceFileInput[] = [{ uri: activeUri, source }];
    for (const extra of extraFiles) {
      if (extra.uri !== activeUri) {
        deduped.push({ uri: extra.uri, source: extra.source });
      }
    }
    return deduped;
  }
  if (uri !== undefined && uri !== "ws:///Main.java") {
    return [{ uri, source }];
  }
  return source;
}

function createDefaultJavaGridDoc(cols = 8, rows = 6): GridWorldDocument {
  const cells: { tile: GridTileName }[] = [];
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      if (x === 0 && y === 0) {
        cells.push({ tile: "start" });
      } else if (x === cols - 1 && y === rows - 1) {
        cells.push({ tile: "goal" });
      } else {
        cells.push({ tile: "floor" });
      }
    }
  }
  return {
    schema: "oide.gridworld.v1",
    title: "Java GridWorld",
    cols,
    rows,
    theme: "clean",
    cells,
    actors: [{ id: "bot", x: 0, y: 0, dir: "east", skin: "robot" }],
  };
}

/**
 * Pure synchronous handler for Java execution & JUnit requests.
 * Shared between the Web Worker event loop and Node/Vitest fallback mode.
 */
export function executeJavaRequest(req: JavaExecRequest): JavaExecResponse {
  try {
    const hasExtraFiles = req.extraFiles !== undefined && req.extraFiles.length > 0;
    const compilationMode =
      req.compilationMode ?? (hasExtraFiles ? "standard" : detectJavaCompilationMode(req.source));
    const sourceInputs = buildJavaSourceInputs(req.source, req.uri, req.extraFiles);

    if (req.kind === "java:junit") {
      const report = runJUnitTests(sourceInputs, { compilationMode });
      return {
        version: WORKER_PROTOCOL_VERSION,
        kind: "java:junit:result",
        requestId: req.requestId,
        report,
      };
    }

    const stagePackets: CommandBatchPacket[] = [];
    let imageBytes = 0;
    /** Bounds the memory for images and plots; the other stages limit their commands themselves. */
    const reserveImageMemory = (bytes: number): void => {
      imageBytes += bytes;
      if (imageBytes > MAX_IMAGE_BYTES) {
        throw new RangeError(
          "Das Programm hat zu viele Bilder oder Diagramme erzeugt. Vielleicht enthält es eine Endlosschleife.",
        );
      }
    };
    const turtleEngine = new TurtleEngine();

    let gridEngine: GridWorldEngine | null = null;
    const ensureGrid = (): GridWorldEngine => {
      if (gridEngine === null) {
        gridEngine = new GridWorldEngine(createDefaultJavaGridDoc(), {
          onBatch: (pkt) => stagePackets.push(pkt),
        });
      }
      return gridEngine;
    };

    const gridPort: StageGridPort = {
      move: () => ensureGrid().robot().move(),
      turnLeft: () => ensureGrid().robot().turnLeft(),
      turnRight: () => ensureGrid().robot().turnRight(),
      pickUp: () => ensureGrid().robot().pickUp(),
      putDown: () => ensureGrid().robot().putDown(),
      setMarker: () => ensureGrid().robot().mark(),
      clearMarker: () => ensureGrid().robot().unmark(),
      isFrontClear: () => ensureGrid().robot().isFrontClear(),
      isLeftClear: () => ensureGrid().robot().isLeftClear(),
      isRightClear: () => ensureGrid().robot().isRightClear(),
      isOnItem: () => ensureGrid().robot().isOnItem(),
      isOnGoal: () => ensureGrid().robot().isOnGoal(),
      getX: () => ensureGrid().robot().x,
      getY: () => ensureGrid().robot().y,
      getHeading: () => directionNameToCode(ensureGrid().robot().dir),
      setTile: (x, y, kind) => ensureGrid().setTile(x, y, kind as GridTileName),
      setLabel: (x, y, label) => ensureGrid().setLabel(x, y, label),
    };

    const pixelEngines: PixelCanvasEngine[] = [];
    const pixelPort: StagePixelPort = {
      create(width, height) {
        const id = pixelEngines.length;
        pixelEngines.push(
          new PixelCanvasEngine(width, height, {
            onBatch: (pkt) => stagePackets.push(pkt),
          }),
        );
        reserveImageMemory(IMAGE_BASE_BYTES + pixelEngines[id]!.data.byteLength);
        return id;
      },
      getWidth: (id) => pixelEngines[id]?.width ?? 0,
      getHeight: (id) => pixelEngines[id]?.height ?? 0,
      getRed: (id, x, y) => pixelEngines[id]?.getPixel(x, y).r ?? 0,
      getGreen: (id, x, y) => pixelEngines[id]?.getPixel(x, y).g ?? 0,
      getBlue: (id, x, y) => pixelEngines[id]?.getPixel(x, y).b ?? 0,
      setPixel: (id, x, y, r, g, b) => pixelEngines[id]?.setPixel(x, y, r, g, b),
      fill: (id, r, g, b) => pixelEngines[id]?.fill(r, g, b),
      fillRect: (id, x, y, w, h, r, g, b) =>
        pixelEngines[id]?.fillRect(x, y, w, h, r, g, b),
      drawLine: (id, x0, y0, x1, y1, r, g, b) =>
        pixelEngines[id]?.drawLine(x0, y0, x1, y1, r, g, b),
      flush: (id) => {
        const changed = pixelEngines[id]?.getDirtyRect();
        reserveImageMemory(changed ? changed.w * changed.h * 4 : 0);
        return pixelEngines[id]?.flush();
      },
    };

    const plotEngines: PlotEngine[] = [];
    /** Points per plot; every `show()` copies all of them. */
    const plotPoints: number[] = [];
    const addPlotPoints = (id: number, count: number): void => {
      reserveImageMemory(count * PLOT_POINT_BYTES);
      if (id in plotPoints) plotPoints[id]! += count;
    };
    const plotPort: StagePlotPort = {
      create(title, xLabel, yLabel) {
        reserveImageMemory(IMAGE_BASE_BYTES);
        const id = plotEngines.length;
        plotPoints.push(0);
        plotEngines.push(
          new PlotEngine({
            title,
            xLabel,
            yLabel,
            onBatch: (pkt) => stagePackets.push(pkt),
          }),
        );
        return id;
      },
      addLine: (id, xs, ys, label, color) => {
        addPlotPoints(id, xs.length);
        return plotEngines[id]?.line(xs, ys, {
          label,
          ...(color !== undefined ? { color } : {}),
        });
      },
      addScatter: (id, xs, ys, label, color) => {
        addPlotPoints(id, xs.length);
        return plotEngines[id]?.scatter(xs, ys, {
          label,
          ...(color !== undefined ? { color } : {}),
        });
      },
      addBar: (id, xs, ys, label, color) => {
        addPlotPoints(id, xs.length);
        return plotEngines[id]?.bar(xs, ys, {
          label,
          ...(color !== undefined ? { color } : {}),
        });
      },
      show: (id) => {
        reserveImageMemory(IMAGE_BASE_BYTES + (plotPoints[id] ?? 0) * PLOT_POINT_BYTES);
        return plotEngines[id]?.commit();
      },
    };

    const res = compileAndRunJavaWithStdlib(sourceInputs, {
      compilationMode,
      debug: false,
      timeLimitMs: req.timeLimitMs ?? DEFAULT_JAVA_TIME_LIMIT_MS,
      stepBudget: req.stepBudget ?? Number.MAX_SAFE_INTEGER,
      ...(req.stdinLines !== undefined ? { stdinLines: req.stdinLines } : {}),
      ...(req.interactiveInput !== undefined ? { interactiveInput: req.interactiveInput } : {}),
      turtlePort: turtleEngine,
      gridPort,
      pixelPort,
      plotPort,
    });

    const usedGrid = gridEngine !== null;
    if (gridEngine !== null) {
      (gridEngine as GridWorldEngine).flush();
    }
    for (const px of pixelEngines) {
      px.flush();
    }

    const turtleDrew =
      turtleEngine.drawnSegments.length > 0 ||
      turtleEngine.filledPolygons.length > 0 ||
      turtleEngine.dots.length > 0 ||
      turtleEngine.texts.length > 0;

    const allPackets: CommandBatchPacket[] = turtleDrew
      ? [...turtleEngine.getPackets(), ...stagePackets]
      : stagePackets;

    const hasStageOutput =
      turtleDrew || usedGrid || pixelEngines.length > 0 || plotEngines.length > 0;

    const payload: JavaExecRunPayload = {
      compiled: res.compiled,
      diagnostics: res.diagnostics,
      stdout: res.stdout,
      stderr: res.stderr,
      exitStatus: res.exitStatus,
      ...(res.exitStatus === "awaiting_input" ? { awaitingInput: true } : {}),
      ...(res.inputPrompt !== undefined ? { inputPrompt: res.inputPrompt } : {}),
      ...(res.trap !== undefined ? { trap: res.trap } : {}),
      stepsExecuted: res.stepsExecuted,
      stagePackets: allPackets,
      hasStageOutput,
    };

    return {
      version: WORKER_PROTOCOL_VERSION,
      kind: "java:run:result",
      requestId: req.requestId,
      result: payload,
    };
  } catch (err: unknown) {
    return {
      version: WORKER_PROTOCOL_VERSION,
      kind: "error",
      requestId: req.requestId,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

if (isDedicatedWorkerGlobalScope()) {
  const scope = globalThis as unknown as DedicatedWorkerScopeLike;
  scope.addEventListener("message", (event: MessageEvent<unknown>) => {
    const req = event.data as JavaExecRequest | null;
    if (
      req === null ||
      typeof req !== "object" ||
      req.version !== WORKER_PROTOCOL_VERSION
    ) {
      return;
    }
    const response = executeJavaRequest(req);
    if (response.kind === "java:run:result" && response.result.stagePackets.length > 0) {
      const transfer = collectStagePacketTransferables(response.result.stagePackets);
      scope.postMessage(response, transfer);
    } else {
      scope.postMessage(response);
    }
  });
}
