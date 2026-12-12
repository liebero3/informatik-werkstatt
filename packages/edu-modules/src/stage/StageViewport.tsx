import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  StageMode,
  type CommandBatchPacket,
  type SourceAnchor,
} from "@oide/contracts/stage-protocol";
import { exportTurtleSvg } from "@oide/stage/core";
import {
  StageCanvas2DRenderer,
  clampDpr,
  type CanvasLike,
} from "@oide/stage/renderer";
import { BUILTIN_STAGE_DEMOS, type StageDemoId } from "./demos.js";

export interface StageViewportProps {
  /** External binary command packets to render. When omitted, built-in interactive demos are available. */
  readonly packets?: readonly CommandBatchPacket[];
  /** Show the built-in interactive demo picker (Koch snowflake, polygon, GridWorld maze). @default true when `packets` is omitted */
  readonly showDemoPicker?: boolean;
  /** Initial built-in demo when `packets` is not provided. @default "koch" */
  readonly initialDemo?: StageDemoId;
  /** Called when the user clicks a drawn Turtle segment with a `SourceAnchor`. */
  readonly onSelectSourceAnchor?: (anchor: SourceAnchor) => void;
  readonly ariaLabel?: string;
}

/**
 * Interactive Preact `<StageViewport>` wrapping `@oide/stage/renderer`'s `StageCanvas2DRenderer`
 * and `TimelineHistory`:
 * - HiDPI Canvas2D with `ResizeObserver` and `dpr <= 3`
 * - 1-click toggles for Koordinatengitter, Geodreieck, Geisterpfad
 * - Time-Travel Scrubber (Play/Pause, Step-Back, Step-Forward, Range Slider)
 * - Client-side SVG-Export (`exportTurtleSvg` -> `Blob` download, 0 server round-trip)
 * - Reverse Source-Mapping click handler (`hitTest`)
 */
export function StageViewport({
  packets,
  showDemoPicker,
  initialDemo = "koch",
  onSelectSourceAnchor,
  ariaLabel = "Interaktive Grafik-Bühne",
}: StageViewportProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<StageCanvas2DRenderer | null>(null);

  const [demoId, setDemoId] = useState<StageDemoId>(initialDemo);
  const [showGrid, setShowGrid] = useState<boolean>(true);
  const [showProtractor, setShowProtractor] = useState<boolean>(false);
  const [showGhostPath, setShowGhostPath] = useState<boolean>(true);
  const [currentSeq, setCurrentSeq] = useState<number>(0);
  const currentSeqRef = useRef<number>(0);
  currentSeqRef.current = currentSeq;
  const [maxSeq, setMaxSeq] = useState<number>(0);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [stageMode, setStageMode] = useState<number>(StageMode.Turtle);
  const [selectedAnchor, setSelectedAnchor] = useState<SourceAnchor | null>(null);

  const useDemoMode = showDemoPicker ?? packets === undefined;

  const activePackets = useMemo<readonly CommandBatchPacket[]>(() => {
    if (packets !== undefined) {
      return packets;
    }
    const demo = BUILTIN_STAGE_DEMOS.find((d) => d.id === demoId) ?? BUILTIN_STAGE_DEMOS[0]!;
    return demo.run();
  }, [demoId, packets]);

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
    if (state.mode !== StageMode.Turtle) {
      return;
    }
    const svgText = exportTurtleSvg(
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
    const blob = new Blob([svgText], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `buehne-${demoId}.svg`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }, [demoId]);

  const isTurtleMode = stageMode === StageMode.Turtle;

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
      {/* Stage Toolbar */}
      <div
        role="toolbar"
        aria-label="Bühnen-Werkzeugleiste"
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: "6px",
          padding: "8px 10px",
          borderBottom: "1px solid var(--oide-border)",
          background: "var(--oide-surface-raised)",
        }}
      >
        {useDemoMode ? (
          <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "0.85rem" }}>
            <span>Demo:</span>
            <select
              aria-label="Bühnen-Demo auswählen"
              value={demoId}
              onChange={(e) => setDemoId(e.currentTarget.value as StageDemoId)}
            >
              {BUILTIN_STAGE_DEMOS.map((demo) => (
                <option key={demo.id} value={demo.id}>
                  {demo.labelDe}
                </option>
              ))}
            </select>
          </label>
        ) : null}

        {isTurtleMode ? (
          <>
            <button
              type="button"
              class={`oide-btn oide-btn--compact${showGrid ? " oide-btn--primary" : ""}`}
              aria-pressed={showGrid}
              onClick={() => setShowGrid((prev) => !prev)}
            >
              Koordinatengitter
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
            <button
              type="button"
              class="oide-btn oide-btn--compact"
              onClick={handleExportSvg}
              style={{ marginLeft: "auto" }}
            >
              ⬇ SVG-Export
            </button>
          </>
        ) : null}
      </div>

      {/* Responsive HiDPI Canvas Container */}
      <div
        ref={containerRef}
        style={{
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
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: "8px",
          padding: "8px 10px",
          borderTop: "1px solid var(--oide-border)",
          background: "var(--oide-surface-raised)",
          fontSize: "0.82rem",
        }}
      >
        <button
          type="button"
          class="oide-btn oide-btn--compact oide-btn--primary"
          disabled={maxSeq === 0}
          onClick={handleTogglePlay}
        >
          {isPlaying ? "⏸ Pause" : "▶ Abspielen"}
        </button>
        <button
          type="button"
          class="oide-btn oide-btn--compact"
          aria-label="Ein Schritt zurück"
          disabled={currentSeq <= 0}
          onClick={() => {
            setIsPlaying(false);
            seekTo(currentSeq - 1);
          }}
        >
          ◀
        </button>
        <button
          type="button"
          class="oide-btn oide-btn--compact"
          aria-label="Ein Schritt vor"
          disabled={currentSeq >= maxSeq}
          onClick={() => {
            setIsPlaying(false);
            seekTo(currentSeq + 1);
          }}
        >
          ▶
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
          style={{ flex: "1 1 140px" }}
        />

        <span class="oide-code" style={{ whiteSpace: "nowrap" }}>
          {currentSeq} / {maxSeq}
        </span>

        {selectedAnchor !== null ? (
          <span
            style={{
              padding: "2px 8px",
              borderRadius: "999px",
              background: "var(--oide-accent-soft)",
              color: "var(--oide-fg)",
              fontWeight: 600,
              whiteSpace: "nowrap",
            }}
          >
            Quellcode: {selectedAnchor.file}:{selectedAnchor.line}
          </span>
        ) : null}
      </div>
    </div>
  );
}
