import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  StageMode,
  type CommandBatchPacket,
  type SourceAnchor,
} from "@oide/contracts/stage-protocol";
import {
  GridWorldEngine,
  OKABE_ITO_PALETTE,
  PlotEngine,
  SpriteWorldEngine,
  exportPlotSvg,
  exportTurtleSvg,
  type GridWorldDocument,
} from "@oide/stage/core";
import {
  StageCanvas2DRenderer,
  clampDpr,
  type CanvasLike,
} from "@oide/stage/renderer";
import {
  DownloadIcon,
  PlayIcon,
  StepBackIcon,
  StepForwardIcon,
  StopIcon,
} from "@oide/ui";
import { BUILTIN_STAGE_DEMOS, type StageDemoId } from "./demos.js";
import { PixelSpriteEditor } from "../stage-tools/PixelSpriteEditor.js";
import { GridLevelEditor } from "../stage-tools/GridLevelEditor.js";

export type ExtendedStageDemoId = StageDemoId | "sprite-2d" | "plot-demo";

export interface StageViewportProps {
  /** External binary command packets to render. When omitted, built-in interactive demos are available. */
  readonly packets?: readonly CommandBatchPacket[];
  /** Show the built-in interactive demo picker (Turtle, GridWorld, SpriteWorld, Plot). @default true when `packets` is omitted */
  readonly showDemoPicker?: boolean;
  /** Initial built-in demo when `packets` is not provided. @default "koch" */
  readonly initialDemo?: ExtendedStageDemoId;
  /** Optional external timeline sequence number to sync with a parent Time-Travel scrubber. */
  readonly seekSeq?: number;
  /** Called when the user clicks a drawn Turtle segment with a `SourceAnchor`. */
  readonly onSelectSourceAnchor?: (anchor: SourceAnchor) => void;
  readonly ariaLabel?: string;
}

function runSprite2dDemo(showHitboxes: boolean): readonly CommandBatchPacket[] {
  const packets: CommandBatchPacket[] = [];
  const world = new SpriteWorldEngine({
    width: 800,
    height: 600,
    originKind: "bottom-left",
    background: "#0f172a",
    seed: 42,
    debugHitboxes: showHitboxes,
    onBatch: (packet) => packets.push(packet),
  });

  const planet = world.spawnSprite({
    tag: "planet",
    assetKey: "planet",
    x: 400,
    y: 300,
    width: 64,
    height: 64,
    solid: true,
    hitbox: { kind: "circle", radius: 32 },
  });

  const orbiter = world.spawnSprite({
    tag: "orbiter",
    assetKey: "satellite",
    x: 560,
    y: 300,
    width: 34,
    height: 34,
    hitbox: { kind: "circle", radius: 17 },
  });

  const bouncer = world.spawnSprite({
    tag: "bouncer",
    assetKey: "comet",
    x: 140,
    y: 160,
    vx: 220,
    vy: 165,
    width: 40,
    height: 28,
    hitbox: { kind: "aabb", width: 40, height: 28 },
  });

  world.hud.text(1, 18, 22, "Layer C · SpriteWorld 60 Hz", OKABE_ITO_PALETTE.WHITE);
  world.hud.bar(2, 18, 44, 0, 90, OKABE_ITO_PALETTE.BLUISH_GREEN);
  world.say(planet.id, "Orbit aktiv!", 3);

  const totalTicks = 90;
  for (let tick = 1; tick <= totalTicks; tick += 1) {
    world.stepTick((dt, t) => {
      const angle = (t / totalTicks) * Math.PI * 2;
      orbiter.x = 400 + Math.cos(angle) * 160;
      orbiter.y = 300 + Math.sin(angle) * 120;
      orbiter.rotDeg = (angle * 180) / Math.PI;

      bouncer.x += bouncer.vx * dt;
      bouncer.y += bouncer.vy * dt;
      if (bouncer.x < 30 || bouncer.x > 770) {
        bouncer.vx = -bouncer.vx;
        bouncer.x = Math.max(30, Math.min(770, bouncer.x));
        world.particles.burst(bouncer.x, bouncer.y, "spark", OKABE_ITO_PALETTE.ORANGE, 10);
      }
      if (bouncer.y < 30 || bouncer.y > 570) {
        bouncer.vy = -bouncer.vy;
        bouncer.y = Math.max(30, Math.min(570, bouncer.y));
        world.particles.burst(bouncer.x, bouncer.y, "stars", OKABE_ITO_PALETTE.SKY_BLUE, 10);
      }

      if (t % 3 === 0) {
        world.hud.bar(2, 18, 44, t, totalTicks, OKABE_ITO_PALETTE.BLUISH_GREEN);
      }
    });
    if (tick % 2 === 0 || tick === totalTicks) {
      world.flush();
    }
  }

  return packets;
}

function runPlotLayerDemo(): readonly CommandBatchPacket[] {
  const packets: CommandBatchPacket[] = [];
  const plot = new PlotEngine({
    width: 800,
    height: 520,
    title: "Layer D · Okabe-Ito Multi-Series Plot",
    xLabel: "x (rad)",
    yLabel: "f(x)",
    grid: true,
    legend: true,
    onBatch: (packet) => packets.push(packet),
  });

  plot.plotFunction((x) => Math.sin(x), -Math.PI * 2, Math.PI * 2, {
    samples: 140,
    label: "sin(x)",
    color: OKABE_ITO_PALETTE.BLUE,
  });
  plot.plotFunction((x) => 0.6 * Math.cos(2 * x), -Math.PI * 2, Math.PI * 2, {
    samples: 140,
    label: "0.6·cos(2x)",
    color: OKABE_ITO_PALETTE.ORANGE,
  });
  const sampleXs = [-5, -3, -1, 0, 1, 3, 5];
  plot.scatter(
    sampleXs,
    sampleXs.map((x) => Math.sin(x)),
    {
      label: "Messpunkte",
      color: OKABE_ITO_PALETTE.BLUISH_GREEN,
    },
  );
  plot.commit();
  return packets;
}

/**
 * Interactive Preact `<StageViewport>` wrapping `@oide/stage/renderer`'s `StageCanvas2DRenderer`
 * and `TimelineHistory` across all 4 `@oide/stage` layers (Turtle, GridWorld, SpriteStage, PixelCanvas & Plot):
 * - HiDPI Canvas2D with `ResizeObserver` and `dpr <= 3`
 * - 1-click toggles for Koordinatengitter, Geodreieck, Geisterpfad, and Sprite Hitboxes
 * - Time-Travel Scrubber (Play/Pause, Step-Back, Step-Forward, Range Slider)
 * - Client-side SVG-Export (`exportTurtleSvg` & `exportPlotSvg` -> `Blob` download, 0 server round-trip)
 * - Reverse Source-Mapping click handler (`hitTest`)
 */
export function StageViewport({
  packets,
  showDemoPicker,
  initialDemo = "koch",
  seekSeq,
  onSelectSourceAnchor,
  ariaLabel = "Interaktive Grafik-Bühne",
}: StageViewportProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<StageCanvas2DRenderer | null>(null);

  const [demoId, setDemoId] = useState<ExtendedStageDemoId>(initialDemo);
  const [showGrid, setShowGrid] = useState<boolean>(true);
  const [showProtractor, setShowProtractor] = useState<boolean>(false);
  const [showGhostPath, setShowGhostPath] = useState<boolean>(true);
  const [showSpriteHitboxes, setShowSpriteHitboxes] = useState<boolean>(true);
  const [currentSeq, setCurrentSeq] = useState<number>(0);
  const currentSeqRef = useRef<number>(0);
  currentSeqRef.current = currentSeq;
  const [maxSeq, setMaxSeq] = useState<number>(0);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [stageMode, setStageMode] = useState<number>(StageMode.Turtle);
  const [selectedAnchor, setSelectedAnchor] = useState<SourceAnchor | null>(null);
  const [activeToolView, setActiveToolView] = useState<"stage" | "pixel" | "grid-level">("stage");
  const [customGridLevel, setCustomGridLevel] = useState<GridWorldDocument | null>(null);
  const [customGridPackets, setCustomGridPackets] = useState<readonly CommandBatchPacket[] | null>(
    null,
  );

  const useDemoMode = showDemoPicker ?? packets === undefined;

  const activePackets = useMemo<readonly CommandBatchPacket[]>(() => {
    if (packets !== undefined) {
      return packets;
    }
    if (customGridPackets !== null) {
      return customGridPackets;
    }
    if (demoId === "sprite-2d") {
      return runSprite2dDemo(showSpriteHitboxes);
    }
    if (demoId === "plot-demo") {
      return runPlotLayerDemo();
    }
    const demo = BUILTIN_STAGE_DEMOS.find((d) => d.id === demoId) ?? BUILTIN_STAGE_DEMOS[0]!;
    return demo.run();
  }, [customGridPackets, demoId, packets, showSpriteHitboxes]);

  const handleApplyGridLevel = useCallback((spec: GridWorldDocument) => {
    const outPackets: CommandBatchPacket[] = [];
    const engine = new GridWorldEngine(spec, {
      onBatch: (packet) => outPackets.push(packet),
    });
    engine.flush();
    setCustomGridLevel(spec);
    setCustomGridPackets(outPackets);
    setActiveToolView("stage");
  }, []);

  // Mount Canvas2D renderer + ResizeObserver
  useEffect(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (canvas === null || container === null) {
      return;
    }

    const rect = container.getBoundingClientRect();
    const cssWidth = Math.max(200, Math.floor(rect.width || 600));
    const cssHeight = Math.max(180, Math.floor(rect.height || 360));
    const dpr = clampDpr(typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1);

    const renderer = new StageCanvas2DRenderer(canvas as unknown as CanvasLike, {
      cssWidth,
      cssHeight,
      dpr,
      showGrid,
      showProtractor,
      showGhostPath,
    });
    rendererRef.current = renderer;

    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver((entries) => {
            const entry = entries[0];
            if (entry === undefined) {
              return;
            }
            const nextW = Math.max(120, Math.floor(entry.contentRect.width));
            const nextH = Math.max(120, Math.floor(entry.contentRect.height));
            const nextDpr = clampDpr(typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1);
            renderer.resize(nextW, nextH, nextDpr);
          })
        : null;

    resizeObserver?.observe(container);

    return () => {
      resizeObserver?.disconnect();
      rendererRef.current = null;
    };
  }, []);

  // Apply packets whenever they change
  useEffect(() => {
    const renderer = rendererRef.current;
    if (renderer === null) {
      return;
    }
    setIsPlaying(false);
    setSelectedAnchor(null);
    renderer.reset();
    for (const pkt of activePackets) {
      renderer.applyBatch(pkt);
    }
    const total = renderer.history.maxSeq;
    setMaxSeq(total);
    setCurrentSeq(total);
    setStageMode(renderer.currentState.mode);
  }, [activePackets]);

  // Sync external seekSeq when controlled by parent Time-Travel scrubber
  useEffect(() => {
    if (seekSeq === undefined) {
      return;
    }
    const renderer = rendererRef.current;
    if (renderer === null) {
      return;
    }
    const clamped = Math.max(0, Math.min(renderer.history.maxSeq, Math.floor(seekSeq)));
    renderer.seekToSeq(clamped);
    setCurrentSeq(clamped);
  }, [activePackets, seekSeq]);

  // Sync overlay flags
  useEffect(() => {
    const renderer = rendererRef.current;
    if (renderer === null) {
      return;
    }
    renderer.showGrid = showGrid;
    renderer.showProtractor = showProtractor;
    renderer.showGhostPath = showGhostPath;
    renderer.render();
  }, [showGhostPath, showGrid, showProtractor]);

  const seekTo = useCallback((seq: number) => {
    const renderer = rendererRef.current;
    if (renderer === null) {
      return;
    }
    const clamped = Math.max(0, Math.min(renderer.history.maxSeq, Math.floor(seq)));
    renderer.seekToSeq(clamped);
    setCurrentSeq(clamped);
  }, []);

  // Playback loop for Timeline-Scrubber (keep renderer side effects outside React/Preact state updaters)
  useEffect(() => {
    if (!isPlaying) {
      return;
    }
    const stepSize = Math.max(1, Math.ceil(maxSeq / 120));
    const timer = window.setInterval(() => {
      const renderer = rendererRef.current;
      if (renderer === null) {
        setIsPlaying(false);
        return;
      }
      const next = Math.min(renderer.history.maxSeq, currentSeqRef.current + stepSize);
      currentSeqRef.current = next;
      renderer.seekToSeq(next);
      setCurrentSeq(next);
      if (next >= renderer.history.maxSeq) {
        setIsPlaying(false);
      }
    }, 35);

    return () => {
      window.clearInterval(timer);
    };
  }, [isPlaying, maxSeq]);

  const handleTogglePlay = useCallback(() => {
    if (isPlaying) {
      setIsPlaying(false);
      return;
    }
    if (currentSeq >= maxSeq && maxSeq > 0) {
      seekTo(0);
    }
    setIsPlaying(true);
  }, [currentSeq, isPlaying, maxSeq, seekTo]);

  const handleCanvasClick = useCallback(
    (event: MouseEvent) => {
      const canvas = canvasRef.current;
      const renderer = rendererRef.current;
      if (canvas === null || renderer === null) {
        return;
      }
      const rect = canvas.getBoundingClientRect();
      const screenX = event.clientX - rect.left;
      const screenY = event.clientY - rect.top;
      const anchor = renderer.hitTest(screenX, screenY, 10);
      setSelectedAnchor(anchor);
      if (anchor !== null) {
        onSelectSourceAnchor?.(anchor);
      }
    },
    [onSelectSourceAnchor],
  );

  const handleExportSvg = useCallback(() => {
    const renderer = rendererRef.current;
    if (renderer === null) {
      return;
    }
    const state = renderer.currentState;
    let svgText: string | null = null;
    if (state.mode === StageMode.Turtle) {
      svgText = exportTurtleSvg(
        {
          width: state.worldWidth,
          height: state.worldHeight,
          bgRgba: state.bgRgba,
          segments: state.segments,
          polygons: state.polygons,
          dots: state.dots,
          texts: state.texts,
        },
        {
          width: state.worldWidth,
          height: state.worldHeight,
        },
      );
    } else if (state.mode === StageMode.Plot && state.plotScene !== null) {
      svgText = exportPlotSvg(state.plotScene, {
        width: state.plotScene.width,
        height: state.plotScene.height,
      });
    }

    if (svgText === null) {
      return;
    }
    const blob = new Blob([svgText], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `buehne-${state.mode === StageMode.Plot ? "plot" : demoId}.svg`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }, [demoId]);

  const isTurtleMode = stageMode === StageMode.Turtle;
  const isPlotMode = stageMode === StageMode.Plot;
  const isSpriteMode = stageMode === StageMode.SpriteStage;
  const canExportSvg = isTurtleMode || isPlotMode;

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        minHeight: "260px",
        background: "var(--oide-surface)",
        color: "var(--oide-fg)",
      }}
    >
      {/* Stage Toolbar — Clean Horizontal-Scrollable Single Row */}
      <div
        role="toolbar"
        aria-label="Bühnen-Werkzeugleiste"
        style={{
          display: "flex",
          flexWrap: "nowrap",
          alignItems: "center",
          gap: "6px",
          padding: "6px 10px",
          borderBottom: "1px solid var(--oide-border)",
          background: "var(--oide-surface-raised)",
          overflowX: "auto",
          minWidth: 0,
        }}
      >
        {useDemoMode ? (
          <>
            <select
              aria-label="Bühnen-Demo auswählen"
              class="oide-select"
              style={{ height: "28px", fontSize: "12px", maxWidth: "180px" }}
              value={demoId}
              onChange={(e) => {
                setCustomGridPackets(null);
                setActiveToolView("stage");
                setDemoId(e.currentTarget.value as ExtendedStageDemoId);
              }}
            >
              {BUILTIN_STAGE_DEMOS.map((demo) => (
                <option key={demo.id} value={demo.id}>
                  {demo.labelDe}
                </option>
              ))}
              <option value="sprite-2d">SpriteWorld: 2D-Orbit &amp; Kollision (Layer C)</option>
              <option value="plot-demo">Plot: Okabe-Ito Multi-Series (Layer D)</option>
            </select>
            <button
              type="button"
              class={`oide-btn oide-btn--compact${activeToolView === "stage" && customGridPackets === null && demoId === "sprite-2d" ? " oide-btn--primary" : ""}`}
              onClick={() => {
                setCustomGridPackets(null);
                setActiveToolView("stage");
                setDemoId("sprite-2d");
              }}
            >
              2D-Sprite-Demo
            </button>
            <button
              type="button"
              class={`oide-btn oide-btn--compact${activeToolView === "stage" && customGridPackets === null && demoId === "plot-demo" ? " oide-btn--primary" : ""}`}
              onClick={() => {
                setCustomGridPackets(null);
                setActiveToolView("stage");
                setDemoId("plot-demo");
              }}
            >
              Plot-Demo
            </button>
            <button
              type="button"
              class={`oide-btn oide-btn--compact${activeToolView === "pixel" ? " oide-btn--primary" : ""}`}
              aria-pressed={activeToolView === "pixel"}
              onClick={() =>
                setActiveToolView((prev) => (prev === "pixel" ? "stage" : "pixel"))
              }
            >
              Pixel-Editor
            </button>
            <button
              type="button"
              class={`oide-btn oide-btn--compact${activeToolView === "grid-level" ? " oide-btn--primary" : ""}`}
              aria-pressed={activeToolView === "grid-level"}
              onClick={() =>
                setActiveToolView((prev) => (prev === "grid-level" ? "stage" : "grid-level"))
              }
            >
              Level-Editor
            </button>
          </>
        ) : null}

        {isTurtleMode ? (
          <>
            <button
              type="button"
              class={`oide-btn oide-btn--compact${showGrid ? " oide-btn--primary" : ""}`}
              aria-pressed={showGrid}
              onClick={() => setShowGrid((prev) => !prev)}
            >
              Gitter
            </button>
            <button
              type="button"
              class={`oide-btn oide-btn--compact${showProtractor ? " oide-btn--primary" : ""}`}
              aria-pressed={showProtractor}
              onClick={() => setShowProtractor((prev) => !prev)}
            >
              Geodreieck
            </button>
            <button
              type="button"
              class={`oide-btn oide-btn--compact${showGhostPath ? " oide-btn--primary" : ""}`}
              aria-pressed={showGhostPath}
              onClick={() => setShowGhostPath((prev) => !prev)}
            >
              Geisterpfad
            </button>
          </>
        ) : null}

        {useDemoMode && isSpriteMode && demoId === "sprite-2d" ? (
          <button
            type="button"
            class={`oide-btn oide-btn--compact${showSpriteHitboxes ? " oide-btn--primary" : ""}`}
            aria-pressed={showSpriteHitboxes}
            onClick={() => setShowSpriteHitboxes((prev) => !prev)}
          >
            Hitboxes
          </button>
        ) : null}

        {canExportSvg ? (
          <button
            type="button"
            class="oide-btn oide-btn--compact"
            onClick={handleExportSvg}
            style={{ marginLeft: "auto" }}
          >
            <DownloadIcon size={13} />
            <span>SVG</span>
          </button>
        ) : null}
      </div>

      {/* Integrated Stage Tools (Pixel/Sprite Editor & GridWorld Level Editor) */}
      {useDemoMode && activeToolView === "pixel" ? (
        <div style={{ flex: "1 1 auto", minHeight: "240px", overflow: "auto" }}>
          <PixelSpriteEditor />
        </div>
      ) : null}

      {useDemoMode && activeToolView === "grid-level" ? (
        <div style={{ flex: "1 1 auto", minHeight: "240px", overflow: "auto" }}>
          <GridLevelEditor
            {...(customGridLevel !== null ? { initialLevel: customGridLevel } : {})}
            onChange={setCustomGridLevel}
            onApplyToStage={handleApplyGridLevel}
          />
        </div>
      ) : null}

      {/* Responsive HiDPI Canvas Container (kept mounted for 0 DOM-reparenting) */}
      <div
        ref={containerRef}
        style={{
          display: activeToolView === "stage" ? "block" : "none",
          flex: "1 1 auto",
          minHeight: "180px",
          position: "relative",
          overflow: "hidden",
          background: "#0f172a",
        }}
      >
        <canvas
          ref={canvasRef}
          aria-label={ariaLabel}
          onClick={handleCanvasClick}
          style={{
            display: "block",
            width: "100%",
            height: "100%",
            cursor: isTurtleMode ? "crosshair" : "default",
          }}
        />
      </div>

      {/* Time-Travel Scrubber Footer */}
      <div
        role="toolbar"
        aria-label="Zeitachsen-Steuerung"
        style={{
          display: activeToolView === "stage" ? "flex" : "none",
          flexWrap: "nowrap",
          alignItems: "center",
          gap: "6px",
          padding: "6px 10px",
          borderTop: "1px solid var(--oide-border)",
          background: "var(--oide-surface-raised)",
          fontSize: "12px",
          overflowX: "auto",
        }}
      >
        <button
          type="button"
          class="oide-btn oide-btn--compact oide-btn--primary"
          disabled={maxSeq === 0}
          onClick={handleTogglePlay}
        >
          {isPlaying ? <StopIcon size={12} /> : <PlayIcon size={12} />}
          <span>{isPlaying ? "Pause" : "Abspielen"}</span>
        </button>
        <button
          type="button"
          class="oide-btn oide-btn--compact oide-btn--icon"
          aria-label="Ein Schritt zurück"
          disabled={currentSeq <= 0}
          onClick={() => {
            setIsPlaying(false);
            seekTo(currentSeq - 1);
          }}
        >
          <StepBackIcon size={13} />
        </button>
        <button
          type="button"
          class="oide-btn oide-btn--compact oide-btn--icon"
          aria-label="Ein Schritt vor"
          disabled={currentSeq >= maxSeq}
          onClick={() => {
            setIsPlaying(false);
            seekTo(currentSeq + 1);
          }}
        >
          <StepForwardIcon size={13} />
        </button>

        <input
          type="range"
          aria-label="Zeitachse"
          min={0}
          max={maxSeq}
          value={currentSeq}
          disabled={maxSeq === 0}
          onInput={(e) => {
            setIsPlaying(false);
            seekTo(Number(e.currentTarget.value));
          }}
          style={{ flex: "1 1 100px", minWidth: "80px" }}
        />

        <span class="oide-code" style={{ whiteSpace: "nowrap", color: "var(--oide-fg-muted)" }}>
          {currentSeq} / {maxSeq}
        </span>

        {selectedAnchor !== null ? (
          <span
            style={{
              padding: "2px 8px",
              borderRadius: "999px",
              background: "var(--oide-accent-soft)",
              color: "var(--oide-accent)",
              fontWeight: 600,
              whiteSpace: "nowrap",
            }}
          >
            {selectedAnchor.file}:{selectedAnchor.line}
          </span>
        ) : null}
      </div>
    </div>
  );
}
