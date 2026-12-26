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
import { VmTrapKind } from "@oide/java-engine/vm";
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
  resolveJavaRunLimits,
  WORKER_PROTOCOL_VERSION,
  type DedicatedWorkerScopeLike,
  type JavaExecRequest,
  type JavaExecResponse,
  type JavaExecRunPayload,
  type WorkerSourceFile,
} from "./protocol.js";

/** Most memory for everything a program draws or labels, as kept by the stages and as sent on. */
const MAX_STAGE_BYTES = 512 * 1024 * 1024;
const TOO_MUCH_ON_STAGE_MESSAGE =
  "Das Programm hat zu viele Bilder, Diagramme oder Beschriftungen erzeugt. Vielleicht enthält es eine Endlosschleife.";
/** Rough fixed cost of one canvas or plot. */
const STAGE_OBJECT_BYTES = 8 * 1024;
/** Rough cost of one packet or plot series besides its data. */
const RECORD_BYTES = 512;
const PLOT_POINT_BYTES = 32;

function textBytes(...texts: readonly (string | undefined)[]): number {
  return texts.reduce((sum, text) => sum + (text?.length ?? 0) * 2, 0);
}

function packetBytes(packet: CommandBatchPacket): number {
  return (packet.rasters ?? []).reduce(
    (sum, raster) => sum + raster.byteLength,
    RECORD_BYTES +
      packet.ops.byteLength +
      packet.floats.byteLength +
      textBytes(...packet.strings),
  );
}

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
    let stageBytes = 0;
    const requireStageMemory = (bytes: number): void => {
      if (stageBytes + bytes > MAX_STAGE_BYTES) throw new RangeError(TOO_MUCH_ON_STAGE_MESSAGE);
    };
    /** Call before a stage stores something; the number of commands is limited by the stages. */
    const reserveStageMemory = (bytes: number): void => {
      requireStageMemory(bytes);
      stageBytes += bytes;
    };
    const addStagePacket = (packet: CommandBatchPacket): void => {
      reserveStageMemory(packetBytes(packet));
      stagePackets.push(packet);
    };

    const turtlePackets: CommandBatchPacket[] = [];
    const turtleEngine = new (class extends TurtleEngine {
      override write(text: string): this {
        reserveStageMemory(textBytes(text));
        return super.write(text);
      }
    })({
      onBatch: (packet) => {
        reserveStageMemory(packetBytes(packet));
        turtlePackets.push(packet);
      },
    });

    let gridEngine: GridWorldEngine | null = null;
    const ensureGrid = (): GridWorldEngine => {
      if (gridEngine === null) {
        gridEngine = new GridWorldEngine(createDefaultJavaGridDoc(), {
          onBatch: addStagePacket,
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
      setLabel: (x, y, label) => {
        reserveStageMemory(textBytes(label));
        ensureGrid().setLabel(x, y, label);
      },
    };

    const pixelEngines: PixelCanvasEngine[] = [];
    const flushPixels = (canvas: PixelCanvasEngine): void => {
      const changed = canvas.getDirtyRect();
      requireStageMemory(changed ? changed.w * changed.h * 4 : 0);
      canvas.flush();
    };
    const pixelPort: StagePixelPort = {
      create(width, height) {
        reserveStageMemory(STAGE_OBJECT_BYTES + width * height * 4);
        const id = pixelEngines.length;
        pixelEngines.push(new PixelCanvasEngine(width, height, { onBatch: addStagePacket }));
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
        const canvas = pixelEngines[id];
        if (canvas !== undefined) flushPixels(canvas);
      },
    };

    const plotEngines: PlotEngine[] = [];
    /** Memory each plot keeps; every `show()` copies all of it. */
    const plotBytes: number[] = [];
    const addSeries =
      (kind: "line" | "scatter" | "bar"): StagePlotPort["addLine"] =>
      (id, xs, ys, label, color) => {
        const plot = plotEngines[id];
        if (plot === undefined) return;
        const bytes = RECORD_BYTES + xs.length * PLOT_POINT_BYTES + textBytes(label);
        reserveStageMemory(bytes);
        plotBytes[id]! += bytes;
        plot[kind](xs, ys, { label, ...(color !== undefined ? { color } : {}) });
      };
    const plotPort: StagePlotPort = {
      create(title, xLabel, yLabel) {
        const bytes = STAGE_OBJECT_BYTES + textBytes(title, xLabel, yLabel);
        reserveStageMemory(bytes);
        plotBytes.push(bytes);
        return plotEngines.push(new PlotEngine({ title, xLabel, yLabel, onBatch: addStagePacket })) - 1;
      },
      addLine: addSeries("line"),
      addScatter: addSeries("scatter"),
      addBar: addSeries("bar"),
      show: (id) => {
        requireStageMemory(plotBytes[id] ?? 0);
        plotEngines[id]?.commit();
      },
    };

    const res = compileAndRunJavaWithStdlib(sourceInputs, {
      compilationMode,
      debug: false,
      ...resolveJavaRunLimits(req),
      ...(req.stdinLines !== undefined ? { stdinLines: req.stdinLines } : {}),
      ...(req.interactiveInput !== undefined ? { interactiveInput: req.interactiveInput } : {}),
      turtlePort: turtleEngine,
      gridPort,
      pixelPort,
      plotPort,
    });

    const usedGrid = gridEngine !== null;
    let stageIsFull = false;
    try {
      turtleEngine.flush();
      (gridEngine as GridWorldEngine | null)?.flush();
      for (const canvas of pixelEngines) flushPixels(canvas);
    } catch {
      stageIsFull = true;
    }

    const turtleDrew =
      turtleEngine.drawnSegments.length > 0 ||
      turtleEngine.filledPolygons.length > 0 ||
      turtleEngine.dots.length > 0 ||
      turtleEngine.texts.length > 0;

    const allPackets: CommandBatchPacket[] = turtleDrew
      ? [...turtlePackets, ...stagePackets]
      : stagePackets;

    const hasStageOutput =
      turtleDrew || usedGrid || pixelEngines.length > 0 || plotEngines.length > 0;

    // Do not leave out images of a program that otherwise ended normally without saying so.
    const { exitStatus, trap } =
      stageIsFull && res.exitStatus === "ok"
        ? {
            exitStatus: "trap" as const,
            trap: { kind: VmTrapKind.OutOfMemoryError, message: TOO_MUCH_ON_STAGE_MESSAGE, functionId: 0, pc: 0 },
          }
        : res;

    const trapLocation =
      res.trap !== undefined && res.vm !== undefined && res.artifact !== undefined
        ? findInnermostSourceFrame(res.artifact.lineTable, res.vm.getCallStackSnapshot())?.location
        : undefined;

    const payload: JavaExecRunPayload = {
      compiled: res.compiled,
      diagnostics: res.diagnostics,
      stdout: res.stdout,
      stderr: res.stderr,
      exitStatus,
      ...(exitStatus === "awaiting_input" ? { awaitingInput: true } : {}),
      ...(res.inputPrompt !== undefined ? { inputPrompt: res.inputPrompt } : {}),
      ...(trap !== undefined ? { trap } : {}),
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
