/**
 * Dedicated Zone-1 Module Web Worker for Java 21 execution & JUnit 5 test runs.
 *
 * Runs `compileAndRunJavaWithStdlib` (with Turtle, GridWorld, PixelCanvas, and Plot
 * stage bridges) and `runJUnitTests` off the main thread.
 * Zero `SharedArrayBuffer`, zero `'unsafe-eval'`, zero DOM dependencies.
 */

import type { CommandBatchPacket } from "@oide/contracts/stage-protocol";
import { findInnermostSourceFrame } from "@oide/java-engine/bytecode";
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
  isDedicatedWorkerGlobalScope,
  WORKER_PROTOCOL_VERSION,
  type DedicatedWorkerScopeLike,
  type JavaExecRequest,
  type JavaExecResponse,
  type JavaExecRunPayload,
  type WorkerSourceFile,
} from "./protocol.js";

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
      flush: (id) => pixelEngines[id]?.flush(),
    };

    const plotEngines: PlotEngine[] = [];
    const plotPort: StagePlotPort = {
      create(title, xLabel, yLabel) {
        const id = plotEngines.length;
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
      addLine: (id, xs, ys, label, color) =>
        plotEngines[id]?.line(xs, ys, {
          label,
          ...(color !== undefined ? { color } : {}),
        }),
      addScatter: (id, xs, ys, label, color) =>
        plotEngines[id]?.scatter(xs, ys, {
          label,
          ...(color !== undefined ? { color } : {}),
        }),
      addBar: (id, xs, ys, label, color) =>
        plotEngines[id]?.bar(xs, ys, {
          label,
          ...(color !== undefined ? { color } : {}),
        }),
      show: (id) => plotEngines[id]?.commit(),
    };

    const res = compileAndRunJavaWithStdlib(sourceInputs, {
      compilationMode,
      debug: false,
      ...(req.stepBudget !== undefined ? { stepBudget: req.stepBudget } : {}),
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

    const trapLocation =
      res.trap !== undefined && res.vm !== undefined && res.artifact !== undefined
        ? findInnermostSourceFrame(res.artifact.lineTable, res.vm.getCallStackSnapshot())?.location
        : undefined;

    const payload: JavaExecRunPayload = {
      compiled: res.compiled,
      diagnostics: res.diagnostics,
      stdout: res.stdout,
      stderr: res.stderr,
      exitStatus: res.exitStatus,
      ...(res.exitStatus === "awaiting_input" ? { awaitingInput: true } : {}),
      ...(res.inputPrompt !== undefined ? { inputPrompt: res.inputPrompt } : {}),
      ...(res.trap !== undefined ? { trap: res.trap } : {}),
      ...(trapLocation !== undefined ? { trapLocation } : {}),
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
