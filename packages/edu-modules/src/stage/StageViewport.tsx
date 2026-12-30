import type { ComponentChildren } from "preact";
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
  type StageHitTestResult,
} from "@oide/stage/renderer";
import {
  DownloadIcon,
  PlayIcon,
  StepBackIcon,
  StepForwardIcon,
  StopIcon,
} from "@oide/ui";
import { BUILTIN_STAGE_DEMOS, type StageDemoId } from "./demos.js";
import { isCompactStageWidth } from "./stage-viewport-helpers.js";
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
  /** Hides the built-in timeline footer when an external scrubber drives `seekSeq` (#151). @default false */
  readonly hideTimeline?: boolean;
  /** Controlled override for the ghost path overlay (e.g. `false` in PRIMM inspect start state). */
  readonly showGhostPath?: boolean;
  /** Called when the user toggles the ghost path overlay button. */
  readonly onShowGhostPathChange?: (next: boolean) => void;
  /** Controlled override for the Geodreieck / protractor overlay. */
  readonly showProtractor?: boolean;
  /** Called when the user toggles the Geodreieck / protractor button. */
  readonly onShowProtractorChange?: (next: boolean) => void;
  /** Optional floating HUD overlay pinned over the canvas (e.g. live variable chips). */
  readonly hudOverlay?: ComponentChildren;
  /** Called when the user clicks a drawn Turtle segment or visited GridWorld cell with a `SourceAnchor`. */
  readonly onSelectSourceAnchor?: (anchor: SourceAnchor, detail?: StageHitTestResult) => void;
  /** Force compact collapsible tools menu for tight embeds such as 360x320 (#130). */
  readonly compactControls?: boolean;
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
  hideTimeline = false,
  showGhostPath: showGhostPathProp,
  onShowGhostPathChange,
  showProtractor: showProtractorProp,
  onShowProtractorChange,
  hudOverlay,
  onSelectSourceAnchor,
  compactControls = false,
  ariaLabel = "Interaktive Grafik-Bühne",
}: StageViewportProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<StageCanvas2DRenderer | null>(null);

  const [demoId, setDemoId] = useState<ExtendedStageDemoId>(initialDemo);
  const [isNarrowContainer, setIsNarrowContainer] = useState<boolean>(false);
  const [toolsMenuOpen, setToolsMenuOpen] = useState<boolean>(false);
  const [showGrid, setShowGrid] = useState<boolean>(true);
  const [internalShowProtractor, setInternalShowProtractor] = useState<boolean>(
    showProtractorProp ?? false,
  );
  const [internalShowGhostPath, setInternalShowGhostPath] = useState<boolean>(
    showGhostPathProp ?? true,
  );
  const showProtractor = showProtractorProp ?? internalShowProtractor;
  const showGhostPath = showGhostPathProp ?? internalShowGhostPath;
  const [showSpriteHitboxes, setShowSpriteHitboxes] = useState<boolean>(true);
  const [currentSeq, setCurrentSeq] = useState<number>(0);
  const currentSeqRef = useRef<number>(0);
  currentSeqRef.current = currentSeq;
  const seekSeqRef = useRef<number | undefined>(seekSeq);
  seekSeqRef.current = seekSeq;
  const lastLoadedRef = useRef<{
    packets: readonly CommandBatchPacket[] | null;
    appliedSeq: number | undefined;
  }>({ packets: null, appliedSeq: undefined });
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

  // Mount Canvas2D renderer + ResizeObserver (rootRef tracks compact width even when canvas is hidden)
  useEffect(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    const root = rootRef.current;
    if (canvas === null || container === null) {
      return;
    }

    const rect = container.getBoundingClientRect();
    const rootRect = root?.getBoundingClientRect();
    const cssWidth = Math.max(200, Math.floor(rect.width || rootRect?.width || 600));
    const cssHeight = Math.max(120, Math.floor(rect.height || 360));
    const dpr = clampDpr(typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1);
    const initialMeasuredWidth = rootRect?.width || rect.width;
    if (initialMeasuredWidth > 0) {
      setIsNarrowContainer(isCompactStageWidth(initialMeasuredWidth));
    }

    const renderer = new StageCanvas2DRenderer(canvas as unknown as CanvasLike, {
      cssWidth,
      cssHeight,
      dpr,
      showGrid,
      showProtractor,
      showGhostPath,
      createCanvas: () => document.createElement("canvas") as unknown as CanvasLike,
    });
    rendererRef.current = renderer;

    let canvasRafId: number | null = null;
    let rootRafId: number | null = null;

    const canvasResizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver((entries) => {
            const entry = entries[0];
            if (entry === undefined) {
              return;
            }
            if (entry.contentRect.width <= 0 || entry.contentRect.height <= 0) {
              return;
            }
            const nextW = Math.max(120, Math.floor(entry.contentRect.width));
            const nextH = Math.max(100, Math.floor(entry.contentRect.height));
            const applyResize = () => {
              canvasRafId = null;
              const nextDpr = clampDpr(
                typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1,
              );
              renderer.resize(nextW, nextH, nextDpr);
            };
            if (typeof requestAnimationFrame === "function") {
              if (canvasRafId !== null) {
                cancelAnimationFrame(canvasRafId);
              }
              canvasRafId = requestAnimationFrame(applyResize);
            } else {
              applyResize();
            }
          })
        : null;

    const rootResizeObserver =
      typeof ResizeObserver !== "undefined" && root !== null
        ? new ResizeObserver((entries) => {
            const entry = entries[0];
            if (entry === undefined || entry.contentRect.width <= 0) {
              return;
            }
            const nextNarrow = isCompactStageWidth(entry.contentRect.width);
            const applyNarrow = () => {
              rootRafId = null;
              setIsNarrowContainer((prev) => (prev === nextNarrow ? prev : nextNarrow));
            };
            if (typeof requestAnimationFrame === "function") {
              if (rootRafId !== null) {
                cancelAnimationFrame(rootRafId);
              }
              rootRafId = requestAnimationFrame(applyNarrow);
            } else {
              applyNarrow();
            }
          })
        : null;

    canvasResizeObserver?.observe(container);
    if (root !== null) {
      rootResizeObserver?.observe(root);
    }

    return () => {
      if (canvasRafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(canvasRafId);
      }
      if (rootRafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rootRafId);
      }
      canvasResizeObserver?.disconnect();
      rootResizeObserver?.disconnect();
      rendererRef.current = null;
    };
  }, []);

  // Sync overlay flags (before the packets, so mounting does not paint a finished drawing twice)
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

  // Apply packets whenever they change (loads directly at `seekSeq` when controlled to avoid PRIMM spoilers)
  useEffect(() => {
    const renderer = rendererRef.current;
    if (renderer === null) {
      return;
    }
    setIsPlaying(false);
    setSelectedAnchor(null);
    renderer.reset();
    const initialTarget =
      seekSeqRef.current !== undefined ? Math.max(0, Math.floor(seekSeqRef.current)) : undefined;
    renderer.applyBatches(activePackets, initialTarget);
    const total = renderer.history.maxSeq;
    const applied = initialTarget !== undefined ? Math.min(total, initialTarget) : total;
    lastLoadedRef.current = { packets: activePackets, appliedSeq: applied };
    setMaxSeq(total);
    setCurrentSeq(applied);
    setStageMode(renderer.history.currentLatestState.mode);
  }, [activePackets]);

  // Sync external seekSeq when controlled by parent Time-Travel scrubber (O(1) seek, 0 packet reloads)
  useEffect(() => {
    if (seekSeq === undefined) {
      return;
    }
    const renderer = rendererRef.current;
    if (renderer === null) {
      return;
    }
    const clamped = Math.max(0, Math.min(renderer.history.maxSeq, Math.floor(seekSeq)));
    if (
      lastLoadedRef.current.packets === activePackets &&
      lastLoadedRef.current.appliedSeq === clamped
    ) {
      return;
    }
    lastLoadedRef.current = { packets: activePackets, appliedSeq: clamped };
    renderer.seekToSeq(clamped);
    setCurrentSeq(clamped);
  }, [activePackets, seekSeq]);

  const seekTo = useCallback((seq: number) => {
    const renderer = rendererRef.current;
    if (renderer === null) {
      return;
    }
    const clamped = Math.max(0, Math.min(renderer.history.maxSeq, Math.floor(seq)));
    lastLoadedRef.current = { packets: lastLoadedRef.current.packets, appliedSeq: clamped };
    renderer.seekToSeq(clamped);
    setCurrentSeq(clamped);
  }, []);

  // Playback loop for Timeline-Scrubber (disabled when parent drives timeline via `hideTimeline`)
  useEffect(() => {
    if (!isPlaying || hideTimeline) {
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
      lastLoadedRef.current = { packets: lastLoadedRef.current.packets, appliedSeq: next };
      renderer.seekToSeq(next);
      setCurrentSeq(next);
      if (next >= renderer.history.maxSeq) {
        setIsPlaying(false);
      }
    }, 35);

    return () => {
      window.clearInterval(timer);
    };
  }, [hideTimeline, isPlaying, maxSeq]);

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
      const hit = renderer.hitTestDetail(screenX, screenY, 10);
      setSelectedAnchor(hit?.anchor ?? null);
      if (hit !== null) {
        onSelectSourceAnchor?.(hit.anchor, hit);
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
  const isGridMode = stageMode === StageMode.GridWorld;
  const isPlotMode = stageMode === StageMode.Plot;
  const isSpriteMode = stageMode === StageMode.SpriteStage;
  const canExportSvg = isTurtleMode || isPlotMode;
  const hasToolbarContent = useDemoMode || isTurtleMode || canExportSvg;
  const useCompactToolbar = compactControls || isNarrowContainer;
  const compactTouchStyle = useCompactToolbar ? { minHeight: "44px" } : undefined;

  const handleToggleProtractor = useCallback(() => {
    const next = !showProtractor;
    if (showProtractorProp === undefined) {
      setInternalShowProtractor(next);
    }
    onShowProtractorChange?.(next);
  }, [onShowProtractorChange, showProtractor, showProtractorProp]);

  const handleToggleGhostPath = useCallback(() => {
    const next = !showGhostPath;
    if (showGhostPathProp === undefined) {
      setInternalShowGhostPath(next);
    }
    onShowGhostPathChange?.(next);
  }, [onShowGhostPathChange, showGhostPath, showGhostPathProp]);

  const renderToolButtons = () => (
    <>
      {useDemoMode ? (
        <>
          <button
            type="button"
            class={`oide-btn oide-btn--compact${activeToolView === "stage" && customGridPackets === null && demoId === "sprite-2d" ? " oide-btn--primary" : ""}`}
            style={compactTouchStyle}
            onClick={() => {
              setCustomGridPackets(null);
              setActiveToolView("stage");
              setDemoId("sprite-2d");
              setToolsMenuOpen(false);
            }}
          >
            2D-Sprite-Demo
          </button>
          <button
            type="button"
            class={`oide-btn oide-btn--compact${activeToolView === "stage" && customGridPackets === null && demoId === "plot-demo" ? " oide-btn--primary" : ""}`}
            style={compactTouchStyle}
            onClick={() => {
              setCustomGridPackets(null);
              setActiveToolView("stage");
              setDemoId("plot-demo");
              setToolsMenuOpen(false);
            }}
          >
            Plot-Demo
          </button>
          <button
            type="button"
            class={`oide-btn oide-btn--compact${activeToolView === "pixel" ? " oide-btn--primary" : ""}`}
            aria-pressed={activeToolView === "pixel"}
            style={compactTouchStyle}
            onClick={() => {
              setActiveToolView((prev) => (prev === "pixel" ? "stage" : "pixel"));
              setToolsMenuOpen(false);
            }}
          >
            Pixel-Editor
          </button>
          <button
            type="button"
            class={`oide-btn oide-btn--compact${activeToolView === "grid-level" ? " oide-btn--primary" : ""}`}
            aria-pressed={activeToolView === "grid-level"}
            style={compactTouchStyle}
            onClick={() => {
              setActiveToolView((prev) => (prev === "grid-level" ? "stage" : "grid-level"));
              setToolsMenuOpen(false);
            }}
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
            style={compactTouchStyle}
            onClick={() => setShowGrid((prev) => !prev)}
          >
            Gitter
          </button>
          <button
            type="button"
            class={`oide-btn oide-btn--compact${showProtractor ? " oide-btn--primary" : ""}`}
            aria-pressed={showProtractor}
            style={compactTouchStyle}
            onClick={handleToggleProtractor}
          >
            Geodreieck
          </button>
          <button
            type="button"
            class={`oide-btn oide-btn--compact${showGhostPath ? " oide-btn--primary" : ""}`}
            aria-pressed={showGhostPath}
            style={compactTouchStyle}
            onClick={handleToggleGhostPath}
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
          style={compactTouchStyle}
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
          style={useCompactToolbar ? compactTouchStyle : { marginLeft: "auto" }}
        >
          <DownloadIcon size={13} />
          <span>SVG</span>
        </button>
      ) : null}
    </>
  );

  return (
    <div
      ref={rootRef}
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        minHeight: 0,
        minWidth: 0,
        maxWidth: "100%",
        background: "var(--oide-surface)",
        color: "var(--oide-fg)",
      }}
    >
      {/* Stage Toolbar — collapses tools into a touch-friendly menu on narrow/compact embeds (#130) */}
      {hasToolbarContent ? (
      <div
        role="toolbar"
        aria-label="Bühnen-Werkzeugleiste"
        style={{
          display: "flex",
          flexShrink: 0,
          flexWrap: useCompactToolbar ? "nowrap" : "nowrap",
          alignItems: "center",
          gap: "6px",
          padding: "6px 8px",
          borderBottom: "1px solid var(--oide-border)",
          background: "var(--oide-surface-raised)",
          overflowX: useCompactToolbar ? "hidden" : "auto",
          minWidth: 0,
        }}
      >
        {useDemoMode ? (
          <select
            aria-label="Bühnen-Demo auswählen"
            class="oide-select"
            style={
              useCompactToolbar
                ? { flex: "1 1 0", minWidth: 0, minHeight: "44px", fontSize: "13px" }
                : { height: "28px", fontSize: "12px", maxWidth: "180px" }
            }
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
        ) : null}

        {useCompactToolbar ? (
          <button
            type="button"
            class={`oide-btn oide-btn--compact${toolsMenuOpen ? " oide-btn--primary" : ""}`}
            aria-expanded={toolsMenuOpen}
            aria-controls="oide-stage-tools-menu"
            style={{ minHeight: "44px", flexShrink: 0 }}
            onClick={() => setToolsMenuOpen((prev) => !prev)}
          >
            {toolsMenuOpen ? "Werkzeuge ▲" : "Werkzeuge ▼"}
          </button>
        ) : (
          renderToolButtons()
        )}
      </div>
      ) : null}

      {hasToolbarContent && useCompactToolbar && toolsMenuOpen ? (
        <div
          id="oide-stage-tools-menu"
          role="region"
          aria-label="Bühnen-Werkzeuge"
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            gap: "6px",
            padding: "8px",
            borderBottom: "1px solid var(--oide-border)",
            background: "var(--oide-surface-raised)",
          }}
        >
          {renderToolButtons()}
        </div>
      ) : null}

      {/* Integrated Stage Tools (Pixel/Sprite Editor & GridWorld Level Editor) */}
      {useDemoMode && activeToolView === "pixel" ? (
        <div style={{ flex: "1 1 auto", minHeight: 0, overflow: "auto" }}>
          <PixelSpriteEditor />
        </div>
      ) : null}

      {useDemoMode && activeToolView === "grid-level" ? (
        <div style={{ flex: "1 1 auto", minHeight: 0, overflow: "auto" }}>
          <GridLevelEditor
            {...(customGridLevel !== null ? { initialLevel: customGridLevel } : {})}
            onChange={setCustomGridLevel}
            onApplyToStage={handleApplyGridLevel}
          />
        </div>
      ) : null}

      {/* Responsive HiDPI Canvas Container (kept mounted for 0 DOM-reparenting; pan-y preserves outer page scroll #130) */}
      <div
        ref={containerRef}
        style={{
          display: activeToolView === "stage" ? "block" : "none",
          // Basis 0, not auto: otherwise the pixel height of the canvas counts as content, squeezes
          // the toolbars and needs several resizes, each with a full repaint, to settle
          flex: "1 1 0",
          minHeight: "100px",
          position: "relative",
          overflow: "hidden",
          background: "var(--oide-surface-sunken)",
          touchAction: "pan-y",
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
            cursor: isTurtleMode
              ? "crosshair"
              : isGridMode && onSelectSourceAnchor !== undefined
                ? "pointer"
                : "default",
            touchAction: "pan-y",
          }}
        />
        {hudOverlay !== undefined && hudOverlay !== null && activeToolView === "stage" ? (
          <div
            style={{
              position: "absolute",
              top: "8px",
              right: "8px",
              maxWidth: "min(280px, calc(100% - 16px))",
              pointerEvents: "none",
              zIndex: 2,
            }}
          >
            {hudOverlay}
          </div>
        ) : null}
      </div>

      {/* Time-Travel Scrubber Footer — omitted when driven externally via `hideTimeline` (#151) */}
      {!hideTimeline ? (
      <div
        role="toolbar"
        aria-label="Zeitachsen-Steuerung"
        style={{
          display: activeToolView === "stage" ? "flex" : "none",
          flexShrink: 0,
          flexWrap: useCompactToolbar ? "wrap" : "nowrap",
          alignItems: "center",
          gap: "6px",
          padding: "6px 8px",
          borderTop: "1px solid var(--oide-border)",
          background: "var(--oide-surface-raised)",
          fontSize: "12px",
          overflowX: useCompactToolbar ? "hidden" : "auto",
          minWidth: 0,
        }}
      >
        <button
          type="button"
          class="oide-btn oide-btn--compact oide-btn--primary"
          disabled={maxSeq === 0}
          style={compactTouchStyle}
          onClick={handleTogglePlay}
        >
          {isPlaying ? <StopIcon size={12} /> : <PlayIcon size={12} />}
          <span>{isPlaying ? "Pause" : useCompactToolbar ? "Start" : "Abspielen"}</span>
        </button>
        <button
          type="button"
          class="oide-btn oide-btn--compact oide-btn--icon"
          aria-label="Ein Schritt zurück"
          disabled={currentSeq <= 0}
          style={useCompactToolbar ? { minHeight: "44px", minWidth: "44px" } : undefined}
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
          style={useCompactToolbar ? { minHeight: "44px", minWidth: "44px" } : undefined}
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
          style={{ flex: "1 1 72px", minWidth: "60px" }}
        />

        <span
          class="oide-code"
          style={{
            whiteSpace: "nowrap",
            color: "var(--oide-fg-muted)",
            fontVariantNumeric: "tabular-nums",
          }}
        >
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
      ) : null}
    </div>
  );
}
