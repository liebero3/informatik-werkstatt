import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  MAX_FPS,
  MAX_FRAMES,
  MIN_FPS,
  MIN_FRAMES,
  VALID_SPRITE_SIZES,
  addSpriteFrame,
  computeTightHitbox,
  createStarterRobotSprite,
  deleteSpriteFrame,
  exportSpriteFrameSvg,
  floodFill,
  paintPixel,
  resizeSprite,
  serializeSpriteDocument,
  spriteFrameToRgba,
  updateSpriteFps,
  type SpriteDocument,
  type SpriteSize,
} from "./sprite-doc.js";

export type PixelEditorTool = "pencil" | "eraser" | "bucket" | "eyedropper";

export interface PixelSpriteEditorProps {
  /** Initial sprite document. Defaults to the 16x16 2-frame starter robot. */
  readonly initialSprite?: SpriteDocument;
  /** Called whenever the sprite document changes with canonical JSON and the updated document. */
  readonly onChange?: (serializedJson: string, doc: SpriteDocument) => void;
  readonly ariaLabel?: string;
}

const MAX_UNDO_STEPS = 50;
const CANVAS_DISPLAY_PX = 320;
const PREVIEW_DISPLAY_PX = 64;

const TOUCH_BTN_STYLE = {
  minHeight: "44px",
  minWidth: "44px",
  padding: "6px 10px",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  gap: "4px",
  fontSize: "0.85rem",
} as const;

interface HistoryState {
  readonly past: readonly SpriteDocument[];
  readonly present: SpriteDocument;
  readonly future: readonly SpriteDocument[];
}

function pushHistory(state: HistoryState, next: SpriteDocument): HistoryState {
  if (next === state.present) {
    return state;
  }
  const past =
    state.past.length >= MAX_UNDO_STEPS
      ? [...state.past.slice(state.past.length - MAX_UNDO_STEPS + 1), state.present]
      : [...state.past, state.present];
  return { past, present: next, future: [] };
}

function drawFrameToContext(
  ctx: CanvasRenderingContext2D,
  doc: SpriteDocument,
  frameIdx: number,
  displaySize: number,
  alpha = 1,
): void {
  const rgba = spriteFrameToRgba(doc, frameIdx);
  const cellPx = displaySize / doc.size;
  ctx.save();
  ctx.globalAlpha = alpha;
  for (let y = 0; y < doc.size; y += 1) {
    for (let x = 0; x < doc.size; x += 1) {
      const off = (y * doc.size + x) * 4;
      const a = rgba[off + 3]!;
      if (a === 0) {
        continue;
      }
      ctx.fillStyle = `rgba(${rgba[off]!}, ${rgba[off + 1]!}, ${rgba[off + 2]!}, ${a / 255})`;
      ctx.fillRect(
        Math.floor(x * cellPx),
        Math.floor(y * cellPx),
        Math.ceil((x + 1) * cellPx) - Math.floor(x * cellPx),
        Math.ceil((y + 1) * cellPx) - Math.floor(y * cellPx),
      );
    }
  }
  ctx.restore();
}

function drawCheckerboard(
  ctx: CanvasRenderingContext2D,
  gridSize: number,
  displaySize: number,
): void {
  const cellPx = displaySize / gridSize;
  for (let y = 0; y < gridSize; y += 1) {
    for (let x = 0; x < gridSize; x += 1) {
      ctx.fillStyle = (x + y) % 2 === 0 ? "#e2e8f0" : "#cbd5e1";
      ctx.fillRect(
        Math.floor(x * cellPx),
        Math.floor(y * cellPx),
        Math.ceil((x + 1) * cellPx) - Math.floor(x * cellPx),
        Math.ceil((y + 1) * cellPx) - Math.floor(y * cellPx),
      );
    }
  }
}

/**
 * Touch-friendly Preact 11 Pixel & Sprite Editor (`oide.sprite.v1`).
 * Supports 16x16 / 32x32 / 64x64 canvases, pencil/eraser/bucket/eyedropper,
 * X/Y symmetry, onion-skinning, 50-step Undo/Redo, tight-hitbox auto-fit,
 * 1..8 animation frames with live preview, and lossless SVG export.
 */
export function PixelSpriteEditor({
  initialSprite,
  onChange,
  ariaLabel = "Pixel- und Sprite-Editor",
}: PixelSpriteEditorProps) {
  const [history, setHistory] = useState<HistoryState>(() => ({
    past: [],
    present: initialSprite ?? createStarterRobotSprite(),
    future: [],
  }));
  const doc = history.present;

  const [activeFrameIdx, setActiveFrameIdx] = useState<number>(0);
  const [tool, setTool] = useState<PixelEditorTool>("pencil");
  const [activeColorIdx, setActiveColorIdx] = useState<number>(3); // Okabe-Ito Blue
  const [symmetryX, setSymmetryX] = useState<boolean>(false);
  const [symmetryY, setSymmetryY] = useState<boolean>(false);
  const [onionSkin, setOnionSkin] = useState<boolean>(false);
  const [autoFitHitbox, setAutoFitHitbox] = useState<boolean>(true);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [playFrameIdx, setPlayFrameIdx] = useState<number>(0);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const isDrawingRef = useRef<boolean>(false);
  const strokeBaselineRef = useRef<SpriteDocument | null>(null);
  const lastPaintedCellRef = useRef<string | null>(null);

  const safeFrameIdx = Math.min(activeFrameIdx, Math.max(0, doc.frames.length - 1));

  // Notify parent on document updates
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const isFirstRenderRef = useRef(true);
  useEffect(() => {
    if (isFirstRenderRef.current) {
      isFirstRenderRef.current = false;
      return;
    }
    onChangeRef.current?.(serializeSpriteDocument(doc), doc);
  }, [doc]);

  // Live animation preview loop with clean teardown on unmount
  useEffect(() => {
    if (!isPlaying || doc.frames.length <= 1) {
      setPlayFrameIdx(safeFrameIdx);
      return;
    }
    const intervalMs = Math.max(40, Math.round(1000 / doc.fps));
    const timer = window.setInterval(() => {
      setPlayFrameIdx((prev) => (prev + 1) % doc.frames.length);
    }, intervalMs);
    return () => {
      window.clearInterval(timer);
    };
  }, [isPlaying, doc.fps, doc.frames.length, safeFrameIdx]);

  // Render main editing canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null) {
      return;
    }
    const ctx = canvas.getContext("2d");
    if (ctx === null) {
      return;
    }

    ctx.clearRect(0, 0, CANVAS_DISPLAY_PX, CANVAS_DISPLAY_PX);
    drawCheckerboard(ctx, doc.size, CANVAS_DISPLAY_PX);

    // Onion-skin previous frame
    if (onionSkin && doc.frames.length > 1) {
      const prevIdx = (safeFrameIdx - 1 + doc.frames.length) % doc.frames.length;
      drawFrameToContext(ctx, doc, prevIdx, CANVAS_DISPLAY_PX, 0.28);
    }

    // Active frame
    drawFrameToContext(ctx, doc, safeFrameIdx, CANVAS_DISPLAY_PX, 1);

    // Pixel grid lines
    const cellPx = CANVAS_DISPLAY_PX / doc.size;
    ctx.save();
    ctx.strokeStyle = doc.size === 64 ? "rgba(15, 23, 42, 0.12)" : "rgba(15, 23, 42, 0.22)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 1; i < doc.size; i += 1) {
      const pos = Math.floor(i * cellPx) + 0.5;
      ctx.moveTo(pos, 0);
      ctx.lineTo(pos, CANVAS_DISPLAY_PX);
      ctx.moveTo(0, pos);
      ctx.lineTo(CANVAS_DISPLAY_PX, pos);
    }
    ctx.stroke();
    ctx.restore();

    // Symmetry guides
    if (symmetryX || symmetryY) {
      ctx.save();
      ctx.strokeStyle = "#0072B2";
      ctx.lineWidth = 2;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      if (symmetryX) {
        const midX = CANVAS_DISPLAY_PX / 2;
        ctx.moveTo(midX, 0);
        ctx.lineTo(midX, CANVAS_DISPLAY_PX);
      }
      if (symmetryY) {
        const midY = CANVAS_DISPLAY_PX / 2;
        ctx.moveTo(0, midY);
        ctx.lineTo(CANVAS_DISPLAY_PX, midY);
      }
      ctx.stroke();
      ctx.restore();
    }

    // Tight-hitbox dashed overlay
    if (autoFitHitbox && doc.hitbox.width > 0 && doc.hitbox.height > 0) {
      ctx.save();
      ctx.strokeStyle = "#D55E00";
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 4]);
      ctx.strokeRect(
        doc.hitbox.x * cellPx + 1,
        doc.hitbox.y * cellPx + 1,
        doc.hitbox.width * cellPx - 2,
        doc.hitbox.height * cellPx - 2,
      );
      ctx.restore();
    }
  }, [doc, safeFrameIdx, onionSkin, symmetryX, symmetryY, autoFitHitbox]);

  // Render live animation preview thumbnail
  useEffect(() => {
    const canvas = previewCanvasRef.current;
    if (canvas === null) {
      return;
    }
    const ctx = canvas.getContext("2d");
    if (ctx === null) {
      return;
    }
    const idx = isPlaying ? playFrameIdx % doc.frames.length : safeFrameIdx;
    ctx.clearRect(0, 0, PREVIEW_DISPLAY_PX, PREVIEW_DISPLAY_PX);
    drawCheckerboard(ctx, Math.min(16, doc.size), PREVIEW_DISPLAY_PX);
    drawFrameToContext(ctx, doc, idx, PREVIEW_DISPLAY_PX, 1);
  }, [doc, isPlaying, playFrameIdx, safeFrameIdx]);

  const applyHitboxIfAuto = useCallback(
    (nextDoc: SpriteDocument, frameIdx: number): SpriteDocument => {
      if (!autoFitHitbox) {
        return nextDoc;
      }
      const nextBox = computeTightHitbox(nextDoc, frameIdx);
      if (
        nextBox.x === nextDoc.hitbox.x &&
        nextBox.y === nextDoc.hitbox.y &&
        nextBox.width === nextDoc.hitbox.width &&
        nextBox.height === nextDoc.hitbox.height
      ) {
        return nextDoc;
      }
      return { ...nextDoc, hitbox: nextBox };
    },
    [autoFitHitbox],
  );

  const commitDiscreteChange = useCallback(
    (updater: (current: SpriteDocument) => SpriteDocument) => {
      setHistory((prev) => pushHistory(prev, updater(prev.present)));
    },
    [],
  );

  const handleUndo = useCallback(() => {
    setHistory((prev) => {
      if (prev.past.length === 0) {
        return prev;
      }
      const previous = prev.past[prev.past.length - 1]!;
      return {
        past: prev.past.slice(0, -1),
        present: previous,
        future: [prev.present, ...prev.future].slice(0, MAX_UNDO_STEPS),
      };
    });
  }, []);

  const handleRedo = useCallback(() => {
    setHistory((prev) => {
      if (prev.future.length === 0) {
        return prev;
      }
      const next = prev.future[0]!;
      return {
        past: [...prev.past, prev.present].slice(-MAX_UNDO_STEPS),
        present: next,
        future: prev.future.slice(1),
      };
    });
  }, []);

  const getPixelCoordsFromEvent = useCallback(
    (event: PointerEvent): readonly [number, number] | null => {
      const canvas = canvasRef.current;
      if (canvas === null) {
        return null;
      }
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        return null;
      }
      const x = Math.floor(((event.clientX - rect.left) / rect.width) * doc.size);
      const y = Math.floor(((event.clientY - rect.top) / rect.height) * doc.size);
      if (x < 0 || x >= doc.size || y < 0 || y >= doc.size) {
        return null;
      }
      return [x, y];
    },
    [doc.size],
  );

  const applyToolAt = useCallback(
    (x: number, y: number, isDrag: boolean) => {
      const cellKey = `${x},${y}`;
      if (isDrag && lastPaintedCellRef.current === cellKey) {
        return;
      }
      lastPaintedCellRef.current = cellKey;

      if (tool === "eyedropper") {
        const picked = doc.frames[safeFrameIdx]?.[y * doc.size + x] ?? 0;
        setActiveColorIdx(picked);
        setTool("pencil");
        return;
      }

      if (tool === "bucket") {
        if (isDrag) {
          return;
        }
        commitDiscreteChange((current) =>
          applyHitboxIfAuto(
            floodFill(current, safeFrameIdx, x, y, activeColorIdx),
            safeFrameIdx,
          ),
        );
        return;
      }

      const paintColor = tool === "eraser" ? 0 : activeColorIdx;
      setHistory((prev) => {
        const updated = applyHitboxIfAuto(
          paintPixel(prev.present, safeFrameIdx, x, y, paintColor, {
            symmetryX,
            symmetryY,
          }),
          safeFrameIdx,
        );
        if (updated === prev.present) {
          return prev;
        }
        return { ...prev, present: updated, future: [] };
      });
    },
    [
      tool,
      doc.frames,
      doc.size,
      safeFrameIdx,
      activeColorIdx,
      symmetryX,
      symmetryY,
      commitDiscreteChange,
      applyHitboxIfAuto,
    ],
  );

  const finishStroke = useCallback(() => {
    if (!isDrawingRef.current) {
      return;
    }
    isDrawingRef.current = false;
    lastPaintedCellRef.current = null;
    const baseline = strokeBaselineRef.current;
    strokeBaselineRef.current = null;

    if (baseline !== null) {
      setHistory((prev) => {
        if (prev.present === baseline) {
          return prev;
        }
        const past =
          prev.past.length >= MAX_UNDO_STEPS
            ? [...prev.past.slice(prev.past.length - MAX_UNDO_STEPS + 1), baseline]
            : [...prev.past, baseline];
        return { ...prev, past };
      });
    }
  }, []);

  const handlePointerDown = useCallback(
    (event: PointerEvent) => {
      event.preventDefault();
      const coords = getPixelCoordsFromEvent(event);
      if (coords === null) {
        return;
      }
      if (tool === "pencil" || tool === "eraser") {
        isDrawingRef.current = true;
        strokeBaselineRef.current = doc;
        lastPaintedCellRef.current = null;
        try {
          (event.currentTarget as HTMLCanvasElement).setPointerCapture(event.pointerId);
        } catch {
          // Ignore pointer capture errors in synthetic test environments
        }
      }
      applyToolAt(coords[0], coords[1], false);
    },
    [getPixelCoordsFromEvent, tool, doc, applyToolAt],
  );

  const handlePointerMove = useCallback(
    (event: PointerEvent) => {
      if (!isDrawingRef.current) {
        return;
      }
      const coords = getPixelCoordsFromEvent(event);
      if (coords !== null) {
        applyToolAt(coords[0], coords[1], true);
      }
    },
    [getPixelCoordsFromEvent, applyToolAt],
  );

  const handlePointerUp = useCallback(
    (event: PointerEvent) => {
      try {
        (event.currentTarget as HTMLCanvasElement).releasePointerCapture(event.pointerId);
      } catch {
        // Ignore if not captured
      }
      finishStroke();
    },
    [finishStroke],
  );

  const handleExportSvg = useCallback(() => {
    const svg = exportSpriteFrameSvg(doc, safeFrameIdx);
    const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `sprite-frame-${safeFrameIdx + 1}.svg`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }, [doc, safeFrameIdx]);

  const handleSizeChange = useCallback(
    (nextSize: SpriteSize) => {
      commitDiscreteChange((current) => resizeSprite(current, nextSize));
    },
    [commitDiscreteChange],
  );

  const handleAddFrame = useCallback(() => {
    if (doc.frames.length >= MAX_FRAMES) {
      return;
    }
    const nextIdx = doc.frames.length;
    commitDiscreteChange((current) => addSpriteFrame(current));
    setActiveFrameIdx(nextIdx);
  }, [doc.frames.length, commitDiscreteChange]);

  const handleDuplicateFrame = useCallback(() => {
    if (doc.frames.length >= MAX_FRAMES) {
      return;
    }
    const nextIdx = doc.frames.length;
    commitDiscreteChange((current) => addSpriteFrame(current, safeFrameIdx));
    setActiveFrameIdx(nextIdx);
  }, [doc.frames.length, safeFrameIdx, commitDiscreteChange]);

  const handleDeleteFrame = useCallback(() => {
    if (doc.frames.length <= MIN_FRAMES) {
      return;
    }
    commitDiscreteChange((current) => deleteSpriteFrame(current, safeFrameIdx));
    setActiveFrameIdx((prev) => Math.max(0, prev - 1));
  }, [doc.frames.length, safeFrameIdx, commitDiscreteChange]);

  const hitboxSummary = useMemo(
    () => `Hitbox: (${doc.hitbox.x}, ${doc.hitbox.y}) ${doc.hitbox.width}×${doc.hitbox.height}`,
    [doc.hitbox],
  );

  return (
    <div
      aria-label={ariaLabel}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "10px",
        padding: "10px",
        height: "100%",
        overflow: "auto",
        background: "var(--oide-surface)",
        color: "var(--oide-fg)",
      }}
    >
      {/* Primary Toolbar */}
      <div
        role="toolbar"
        aria-label="Pixel-Editor Werkzeuge"
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: "6px",
        }}
      >
        {/* Size picker */}
        {VALID_SPRITE_SIZES.map((sz) => (
          <button
            key={sz}
            type="button"
            class={`oide-btn${doc.size === sz ? " oide-btn--primary" : ""}`}
            aria-pressed={doc.size === sz}
            style={TOUCH_BTN_STYLE}
            onClick={() => handleSizeChange(sz)}
          >
            {sz}×{sz}
          </button>
        ))}

        {/* Drawing tools */}
        {(
          [
            ["pencil", "Stift"],
            ["eraser", "Radierer"],
            ["bucket", "Farbeimer"],
            ["eyedropper", "Pipette"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            class={`oide-btn${tool === id ? " oide-btn--primary" : ""}`}
            aria-pressed={tool === id}
            style={TOUCH_BTN_STYLE}
            onClick={() => setTool(id)}
          >
            {label}
          </button>
        ))}

        {/* Symmetry & Overlays */}
        <button
          type="button"
          class={`oide-btn${symmetryX ? " oide-btn--primary" : ""}`}
          aria-pressed={symmetryX}
          style={TOUCH_BTN_STYLE}
          onClick={() => setSymmetryX((prev) => !prev)}
        >
          X-Symmetrie
        </button>
        <button
          type="button"
          class={`oide-btn${symmetryY ? " oide-btn--primary" : ""}`}
          aria-pressed={symmetryY}
          style={TOUCH_BTN_STYLE}
          onClick={() => setSymmetryY((prev) => !prev)}
        >
          Y-Symmetrie
        </button>
        <button
          type="button"
          class={`oide-btn${onionSkin ? " oide-btn--primary" : ""}`}
          aria-pressed={onionSkin}
          style={TOUCH_BTN_STYLE}
          onClick={() => setOnionSkin((prev) => !prev)}
        >
          Onion-Skin
        </button>
        <button
          type="button"
          class={`oide-btn${autoFitHitbox ? " oide-btn--primary" : ""}`}
          aria-pressed={autoFitHitbox}
          style={TOUCH_BTN_STYLE}
          onClick={() => {
            const nextAuto = !autoFitHitbox;
            setAutoFitHitbox(nextAuto);
            if (nextAuto) {
              commitDiscreteChange((current) => ({
                ...current,
                hitbox: computeTightHitbox(current, safeFrameIdx),
              }));
            }
          }}
        >
          Hitbox Auto-Fit
        </button>

        {/* Undo / Redo / SVG Export */}
        <button
          type="button"
          class="oide-btn"
          disabled={history.past.length === 0}
          style={TOUCH_BTN_STYLE}
          onClick={handleUndo}
        >
          ↶ Rückgängig
        </button>
        <button
          type="button"
          class="oide-btn"
          disabled={history.future.length === 0}
          style={TOUCH_BTN_STYLE}
          onClick={handleRedo}
        >
          ↷ Wiederholen
        </button>
        <button
          type="button"
          class="oide-btn"
          style={{ ...TOUCH_BTN_STYLE, marginLeft: "auto" }}
          onClick={handleExportSvg}
        >
          ⬇ SVG-Export
        </button>
      </div>

      {/* Okabe-Ito Color Swatches */}
      <div
        role="group"
        aria-label="Okabe-Ito Farbpalette"
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: "6px",
        }}
      >
        {doc.palette.map((hex, idx) => {
          const isSelected = idx === activeColorIdx;
          const isTransparent = idx === 0;
          return (
            <button
              key={`${idx}-${hex}`}
              type="button"
              aria-label={isTransparent ? "Transparent" : `Farbe ${idx}: ${hex}`}
              aria-pressed={isSelected}
              onClick={() => {
                setActiveColorIdx(idx);
                if (tool === "eraser" && idx !== 0) {
                  setTool("pencil");
                }
              }}
              style={{
                width: "44px",
                height: "44px",
                borderRadius: "6px",
                cursor: "pointer",
                border: isSelected ? "3px solid var(--oide-accent, #0072B2)" : "1px solid var(--oide-border)",
                background: isTransparent
                  ? "repeating-conic-gradient(#cbd5e1 0% 25%, #f8fafc 0% 50%) 50% / 12px 12px"
                  : hex,
                boxShadow: isSelected ? "0 0 0 2px #ffffff inset" : "none",
              }}
            />
          );
        })}
      </div>

      {/* Main Canvas + Live Preview */}
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "flex-start",
          gap: "16px",
        }}
      >
        <canvas
          ref={canvasRef}
          width={CANVAS_DISPLAY_PX}
          height={CANVAS_DISPLAY_PX}
          aria-label={`Pixel-Zeichenfläche ${doc.size} mal ${doc.size}`}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={finishStroke}
          onLostPointerCapture={finishStroke}
          style={{
            width: `${CANVAS_DISPLAY_PX}px`,
            height: `${CANVAS_DISPLAY_PX}px`,
            maxWidth: "100%",
            aspectRatio: "1 / 1",
            touchAction: "none",
            imageRendering: "pixelated",
            border: "2px solid var(--oide-border)",
            borderRadius: "6px",
            cursor: tool === "eyedropper" ? "copy" : "crosshair",
          }}
        />

        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "8px",
            minWidth: "180px",
          }}
        >
          <div style={{ fontWeight: 600, fontSize: "0.88rem" }}>Live-Vorschau</div>
          <canvas
            ref={previewCanvasRef}
            width={PREVIEW_DISPLAY_PX}
            height={PREVIEW_DISPLAY_PX}
            aria-label="Sprite-Animationsvorschau"
            style={{
              width: `${PREVIEW_DISPLAY_PX}px`,
              height: `${PREVIEW_DISPLAY_PX}px`,
              imageRendering: "pixelated",
              border: "1px solid var(--oide-border)",
              borderRadius: "6px",
            }}
          />
          <button
            type="button"
            class={`oide-btn${isPlaying ? " oide-btn--primary" : ""}`}
            style={TOUCH_BTN_STYLE}
            disabled={doc.frames.length <= 1}
            onClick={() => setIsPlaying((prev) => !prev)}
          >
            {isPlaying ? "⏸ Stopp" : "▶ Live-Play"}
          </button>
          <label
            style={{
              display: "flex",
              alignItems: "center",
              gap: "8px",
              fontSize: "0.84rem",
            }}
          >
            <span>FPS: {doc.fps}</span>
            <input
              type="range"
              aria-label="Bilder pro Sekunde"
              min={MIN_FPS}
              max={MAX_FPS}
              value={doc.fps}
              onInput={(e) => {
                const nextFps = Number(e.currentTarget.value);
                setHistory((prev) => ({
                  ...prev,
                  present: updateSpriteFps(prev.present, nextFps),
                }));
              }}
            />
          </label>
          <div class="oide-code" style={{ fontSize: "0.8rem", opacity: 0.85 }}>
            {hitboxSummary}
          </div>
        </div>
      </div>

      {/* Frame Strip (1..8 Frames) */}
      <div
        role="toolbar"
        aria-label="Animations-Frames"
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: "6px",
          paddingTop: "6px",
          borderTop: "1px solid var(--oide-border)",
        }}
      >
        {doc.frames.map((_, idx) => (
          <button
            key={idx}
            type="button"
            class={`oide-btn${idx === safeFrameIdx ? " oide-btn--primary" : ""}`}
            aria-pressed={idx === safeFrameIdx}
            style={TOUCH_BTN_STYLE}
            onClick={() => setActiveFrameIdx(idx)}
          >
            Frame {idx + 1}
          </button>
        ))}

        <button
          type="button"
          class="oide-btn"
          disabled={doc.frames.length >= MAX_FRAMES}
          style={TOUCH_BTN_STYLE}
          onClick={handleAddFrame}
        >
          + Frame
        </button>
        <button
          type="button"
          class="oide-btn"
          disabled={doc.frames.length >= MAX_FRAMES}
          style={TOUCH_BTN_STYLE}
          onClick={handleDuplicateFrame}
        >
          Duplizieren
        </button>
        <button
          type="button"
          class="oide-btn"
          disabled={doc.frames.length <= MIN_FRAMES}
          style={TOUCH_BTN_STYLE}
          onClick={handleDeleteFrame}
        >
          Löschen
        </button>
      </div>
    </div>
  );
}
