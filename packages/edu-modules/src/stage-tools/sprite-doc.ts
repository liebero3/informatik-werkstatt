/**
 * Isomorphic `oide.sprite.v1` data model and pure pixel-editing operations.
 * Zero DOM, zero Preact, zero `node:*` imports — safe for WebWorkers, headless graders, and CLI.
 */

import { OKABE_ITO_PALETTE, parseColor, unpackRgba } from "@oide/stage/core";

export const SPRITE_SCHEMA = "oide.sprite.v1" as const;
export const VALID_SPRITE_SIZES = [16, 32, 64] as const;
export type SpriteSize = (typeof VALID_SPRITE_SIZES)[number];

export const MIN_FRAMES = 1;
export const MAX_FRAMES = 8;
export const MIN_FPS = 1;
export const MAX_FPS = 24;
export const DEFAULT_FPS = 6;
export const MAX_PALETTE_SIZE = 32;
export const MAX_SPRITE_JSON_BYTES = 262_144;
export const MAX_SPRITE_TITLE_LENGTH = 120;

/**
 * Default colorblind-safe Okabe-Ito sprite palette.
 * Index `0` is always transparent (`#00000000`).
 */
export const DEFAULT_SPRITE_PALETTE: readonly string[] = [
  OKABE_ITO_PALETTE.TRANSPARENT,
  OKABE_ITO_PALETTE.BLACK,
  OKABE_ITO_PALETTE.WHITE,
  OKABE_ITO_PALETTE.BLUE,
  OKABE_ITO_PALETTE.SKY_BLUE,
  OKABE_ITO_PALETTE.BLUISH_GREEN,
  OKABE_ITO_PALETTE.YELLOW,
  OKABE_ITO_PALETTE.ORANGE,
  OKABE_ITO_PALETTE.VERMILION,
  OKABE_ITO_PALETTE.REDDISH_PURPLE,
  OKABE_ITO_PALETTE.SLATE,
  OKABE_ITO_PALETTE.LIGHT_GRAY,
] as const;

export interface SpriteHitbox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface SpriteMeta {
  readonly title?: string;
  readonly showcaseOptOut?: boolean;
}

export interface SpriteDocument {
  readonly schema: typeof SPRITE_SCHEMA;
  readonly size: SpriteSize;
  readonly palette: readonly string[];
  readonly frames: readonly (readonly number[])[];
  readonly fps: number;
  readonly hitbox: SpriteHitbox;
  readonly meta?: SpriteMeta;
}

export interface PaintPixelOptions {
  readonly symmetryX?: boolean;
  readonly symmetryY?: boolean;
}

export class SpriteValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SpriteValidationError";
  }
}

const FORBIDDEN_KEYS = new Set<string>(["__proto__", "constructor", "prototype"]);
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

function isSpriteSize(value: unknown): value is SpriteSize {
  return value === 16 || value === 32 || value === 64;
}

function assertNoForbiddenKeys(value: unknown, depth = 0): void {
  if (depth > 32) {
    throw new SpriteValidationError("Sprite document nesting exceeds maximum depth.");
  }
  if (value === null || typeof value !== "object") {
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoForbiddenKeys(value[i], depth + 1);
    }
    return;
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new SpriteValidationError(`Forbidden key '${key}' in sprite document.`);
    }
    assertNoForbiddenKeys(obj[key], depth + 1);
  }
}

function isValidPaletteEntry(entry: unknown, index: number): entry is string {
  if (typeof entry !== "string") {
    return false;
  }
  const trimmed = entry.trim();
  if (index === 0 && trimmed.toLowerCase() === "transparent") {
    return true;
  }
  return HEX_COLOR_RE.test(trimmed);
}

function escapeXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Creates a transparent flat pixel buffer of length `size * size`.
 */
export function createEmptyFrame(size: SpriteSize): number[] {
  return new Array<number>(size * size).fill(0);
}

/**
 * Creates a blank `oide.sprite.v1` document with the Okabe-Ito palette.
 */
export function createEmptySprite(size: SpriteSize = 16): SpriteDocument {
  const validSize: SpriteSize = isSpriteSize(size) ? size : 16;
  return {
    schema: SPRITE_SCHEMA,
    size: validSize,
    palette: [...DEFAULT_SPRITE_PALETTE],
    frames: [createEmptyFrame(validSize)],
    fps: DEFAULT_FPS,
    hitbox: { x: 0, y: 0, width: 0, height: 0 },
    meta: { title: "Neues Sprite" },
  };
}

function rasterizeAsciiFrame(rows: readonly string[], legend: Readonly<Record<string, number>>): number[] {
  const size = rows.length;
  const pixels = new Array<number>(size * size).fill(0);
  for (let y = 0; y < size; y += 1) {
    const row = rows[y]!;
    for (let x = 0; x < size; x += 1) {
      const ch = row[x]!;
      pixels[y * size + x] = Object.hasOwn(legend, ch) ? legend[ch]! : 0;
    }
  }
  return pixels;
}

/**
 * Creates a starter 16x16 2-frame animated robot sprite using the Okabe-Ito palette.
 */
export function createStarterRobotSprite(): SpriteDocument {
  const legend: Readonly<Record<string, number>> = {
    ".": 0, // transparent
    "K": 1, // black outline
    "W": 2, // white highlight
    "B": 3, // blue body
    "S": 4, // sky blue visor/eyes
    "G": 5, // bluish green chest lamp
    "Y": 6, // yellow antenna glow
    "O": 7, // orange accents
    "D": 10, // slate limbs
  };

  const frame0Rows = [
    ".......YY.......",
    ".......KK.......",
    "....KKKKKKKK....",
    "...KBBBBBBBBK...",
    "...KBSSSSSSBK...",
    "...KBSKSSKSBK...",
    "...KBSSSSSSBK...",
    "....KKKKKKKK....",
    "..KKKBBBBBBKKK..",
    ".KDDKBBGGBBKDDK.",
    ".KDDKBBGGBBKDDK.",
    "..KKKBBBBBBKKK..",
    "....KKKKKKKK....",
    "....KDDKKDDK....",
    "....KDDKKDDK....",
    "...KKOOKKOOKK...",
  ];

  const frame1Rows = [
    ".......OO.......",
    ".......KK.......",
    "....KKKKKKKK....",
    "...KBBBBBBBBK...",
    "...KBSSSSSSBK...",
    "...KBSWSSWSBK...",
    "...KBSSSSSSBK...",
    "....KKKKKKKK....",
    ".KDDKBBBBBBKDDK.",
    ".KDDKBBYYBBKDDK.",
    "..KKKBBYYBBKKK..",
    "....KBBBBBBK....",
    "....KKKKKKKK....",
    "....KDDKKDDK....",
    "...KKOOKKOOKK...",
    "................",
  ];

  const frame0 = rasterizeAsciiFrame(frame0Rows, legend);
  const frame1 = rasterizeAsciiFrame(frame1Rows, legend);
  const hitbox = computeTightHitbox(frame0, 16);

  return {
    schema: SPRITE_SCHEMA,
    size: 16,
    palette: [...DEFAULT_SPRITE_PALETTE],
    frames: [frame0, frame1],
    fps: DEFAULT_FPS,
    hitbox,
    meta: { title: "Werkstatt-Roboter" },
  };
}

/**
 * Strictly parses and validates an `oide.sprite.v1` JSON string or object.
 * Rejects oversized inputs, forbidden prototype keys, invalid dimensions, >8 frames, and out-of-range palette indices.
 */
export function parseSpriteDocument(raw: string | unknown): SpriteDocument {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    if (raw.length > MAX_SPRITE_JSON_BYTES) {
      throw new SpriteValidationError(
        `Sprite JSON exceeds maximum size of ${MAX_SPRITE_JSON_BYTES} bytes.`,
      );
    }
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch (err) {
      throw new SpriteValidationError(
        `Invalid sprite JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SpriteValidationError("Sprite document must be a JSON object.");
  }

  assertNoForbiddenKeys(parsed);

  const obj = parsed as Record<string, unknown>;
  if (obj["schema"] !== SPRITE_SCHEMA) {
    throw new SpriteValidationError(
      `Unsupported sprite schema '${String(obj["schema"])}'; expected '${SPRITE_SCHEMA}'.`,
    );
  }

  const size = obj["size"];
  if (!isSpriteSize(size)) {
    throw new SpriteValidationError(
      `Invalid sprite size '${String(size)}'; expected 16, 32, or 64.`,
    );
  }

  const rawPalette = obj["palette"];
  if (
    !Array.isArray(rawPalette) ||
    rawPalette.length < 2 ||
    rawPalette.length > MAX_PALETTE_SIZE
  ) {
    throw new SpriteValidationError(
      `Sprite palette must contain between 2 and ${MAX_PALETTE_SIZE} colors.`,
    );
  }
  const palette: string[] = [];
  for (let i = 0; i < rawPalette.length; i += 1) {
    const entry = rawPalette[i];
    if (!isValidPaletteEntry(entry, i)) {
      throw new SpriteValidationError(
        `Invalid palette color at index ${i}: '${String(entry)}'.`,
      );
    }
    palette.push(entry.trim());
  }

  const rawFrames = obj["frames"];
  if (
    !Array.isArray(rawFrames) ||
    rawFrames.length < MIN_FRAMES ||
    rawFrames.length > MAX_FRAMES
  ) {
    throw new SpriteValidationError(
      `Sprite must contain between ${MIN_FRAMES} and ${MAX_FRAMES} frames.`,
    );
  }

  const expectedPixels = size * size;
  const frames: number[][] = [];
  for (let f = 0; f < rawFrames.length; f += 1) {
    const rawFrame = rawFrames[f];
    if (!Array.isArray(rawFrame) || rawFrame.length !== expectedPixels) {
      throw new SpriteValidationError(
        `Frame ${f} must have exactly ${expectedPixels} pixels (got ${Array.isArray(rawFrame) ? rawFrame.length : typeof rawFrame}).`,
      );
    }
    const frame = new Array<number>(expectedPixels);
    for (let p = 0; p < expectedPixels; p += 1) {
      const idx = rawFrame[p];
      if (
        typeof idx !== "number" ||
        !Number.isInteger(idx) ||
        idx < 0 ||
        idx >= palette.length
      ) {
        throw new SpriteValidationError(
          `Invalid palette index '${String(idx)}' at frame ${f}, pixel ${p} (valid: 0..${palette.length - 1}).`,
        );
      }
      frame[p] = idx;
    }
    frames.push(frame);
  }

  const rawFps = obj["fps"];
  if (
    typeof rawFps !== "number" ||
    !Number.isInteger(rawFps) ||
    rawFps < MIN_FPS ||
    rawFps > MAX_FPS
  ) {
    throw new SpriteValidationError(
      `Invalid fps '${String(rawFps)}'; expected integer in ${MIN_FPS}..${MAX_FPS}.`,
    );
  }

  const rawHitbox = obj["hitbox"];
  if (rawHitbox === null || typeof rawHitbox !== "object" || Array.isArray(rawHitbox)) {
    throw new SpriteValidationError("Sprite hitbox must be an object.");
  }
  const hb = rawHitbox as Record<string, unknown>;
  const hx = hb["x"];
  const hy = hb["y"];
  const hw = hb["width"];
  const hh = hb["height"];
  if (
    typeof hx !== "number" ||
    !Number.isInteger(hx) ||
    typeof hy !== "number" ||
    !Number.isInteger(hy) ||
    typeof hw !== "number" ||
    !Number.isInteger(hw) ||
    typeof hh !== "number" ||
    !Number.isInteger(hh) ||
    hx < 0 ||
    hy < 0 ||
    hw < 0 ||
    hh < 0 ||
    hx + hw > size ||
    hy + hh > size
  ) {
    throw new SpriteValidationError(
      `Sprite hitbox (${String(hx)}, ${String(hy)}, ${String(hw)}, ${String(hh)}) is out of bounds for ${size}x${size}.`,
    );
  }
  const hitbox: SpriteHitbox = { x: hx, y: hy, width: hw, height: hh };

  let meta: SpriteMeta | undefined;
  if (obj["meta"] !== undefined) {
    if (obj["meta"] === null || typeof obj["meta"] !== "object" || Array.isArray(obj["meta"])) {
      throw new SpriteValidationError("Sprite meta must be an object.");
    }
    const rawMeta = obj["meta"] as Record<string, unknown>;
    const title = rawMeta["title"];
    if (title !== undefined && (typeof title !== "string" || title.length > MAX_SPRITE_TITLE_LENGTH)) {
      throw new SpriteValidationError(
        `Sprite meta.title must be a string of at most ${MAX_SPRITE_TITLE_LENGTH} characters.`,
      );
    }
    const showcaseOptOut = rawMeta["showcaseOptOut"];
    if (showcaseOptOut !== undefined && typeof showcaseOptOut !== "boolean") {
      throw new SpriteValidationError("Sprite meta.showcaseOptOut must be a boolean.");
    }
    meta = {
      ...(title !== undefined ? { title } : {}),
      ...(showcaseOptOut !== undefined ? { showcaseOptOut } : {}),
    };
  }

  return {
    schema: SPRITE_SCHEMA,
    size,
    palette,
    frames,
    fps: rawFps,
    hitbox,
    ...(meta !== undefined ? { meta } : {}),
  };
}

/**
 * Serializes a `SpriteDocument` to canonical JSON.
 */
export function serializeSpriteDocument(doc: SpriteDocument): string {
  return JSON.stringify(doc, null, 2);
}

/**
 * Pure immutable pixel paint operation with optional X, Y, or 4-way X+Y symmetry.
 */
export function paintPixel(
  doc: SpriteDocument,
  frameIdx: number,
  x: number,
  y: number,
  colorIdx: number,
  options: PaintPixelOptions = {},
): SpriteDocument {
  if (
    !Number.isInteger(frameIdx) ||
    frameIdx < 0 ||
    frameIdx >= doc.frames.length ||
    !Number.isInteger(x) ||
    !Number.isInteger(y) ||
    x < 0 ||
    x >= doc.size ||
    y < 0 ||
    y >= doc.size ||
    !Number.isInteger(colorIdx) ||
    colorIdx < 0 ||
    colorIdx >= doc.palette.length
  ) {
    return doc;
  }

  const size = doc.size;
  const sourceFrame = doc.frames[frameIdx]!;
  const targets: Array<readonly [number, number]> = [[x, y]];
  const mx = size - 1 - x;
  const my = size - 1 - y;

  if (options.symmetryX) {
    targets.push([mx, y]);
  }
  if (options.symmetryY) {
    targets.push([x, my]);
  }
  if (options.symmetryX && options.symmetryY) {
    targets.push([mx, my]);
  }

  let changed = false;
  for (const [tx, ty] of targets) {
    if (sourceFrame[ty * size + tx] !== colorIdx) {
      changed = true;
      break;
    }
  }
  if (!changed) {
    return doc;
  }

  const nextFrame = sourceFrame.slice();
  for (const [tx, ty] of targets) {
    nextFrame[ty * size + tx] = colorIdx;
  }

  const nextFrames = doc.frames.map((frame, idx) => (idx === frameIdx ? nextFrame : frame));
  return {
    ...doc,
    frames: nextFrames,
  };
}

/**
 * Pure immutable 4-connected iterative BFS flood fill.
 * Never recursive — guaranteed zero stack overflow even on full 64x64 sprites.
 */
export function floodFill(
  doc: SpriteDocument,
  frameIdx: number,
  startX: number,
  startY: number,
  targetColorIdx: number,
): SpriteDocument {
  if (
    !Number.isInteger(frameIdx) ||
    frameIdx < 0 ||
    frameIdx >= doc.frames.length ||
    !Number.isInteger(startX) ||
    !Number.isInteger(startY) ||
    startX < 0 ||
    startX >= doc.size ||
    startY < 0 ||
    startY >= doc.size ||
    !Number.isInteger(targetColorIdx) ||
    targetColorIdx < 0 ||
    targetColorIdx >= doc.palette.length
  ) {
    return doc;
  }

  const size = doc.size;
  const sourceFrame = doc.frames[frameIdx]!;
  const startOffset = startY * size + startX;
  const sourceColor = sourceFrame[startOffset]!;

  if (sourceColor === targetColorIdx) {
    return doc;
  }

  const nextFrame = sourceFrame.slice();
  const queue = new Int32Array(size * size);
  let head = 0;
  let tail = 0;

  nextFrame[startOffset] = targetColorIdx;
  queue[tail++] = startOffset;

  while (head < tail) {
    const offset = queue[head++]!;
    const cx = offset % size;
    const cy = (offset - cx) / size;

    if (cx > 0) {
      const left = offset - 1;
      if (nextFrame[left] === sourceColor) {
        nextFrame[left] = targetColorIdx;
        queue[tail++] = left;
      }
    }
    if (cx + 1 < size) {
      const right = offset + 1;
      if (nextFrame[right] === sourceColor) {
        nextFrame[right] = targetColorIdx;
        queue[tail++] = right;
      }
    }
    if (cy > 0) {
      const up = offset - size;
      if (nextFrame[up] === sourceColor) {
        nextFrame[up] = targetColorIdx;
        queue[tail++] = up;
      }
    }
    if (cy + 1 < size) {
      const down = offset + size;
      if (nextFrame[down] === sourceColor) {
        nextFrame[down] = targetColorIdx;
        queue[tail++] = down;
      }
    }
  }

  const nextFrames = doc.frames.map((frame, idx) => (idx === frameIdx ? nextFrame : frame));
  return {
    ...doc,
    frames: nextFrames,
  };
}

/**
 * Computes the tight bounding box of all non-transparent pixels (`paletteIndex !== 0`).
 * Returns `{ x: 0, y: 0, width: 0, height: 0 }` when the frame is completely transparent.
 */
export function computeTightHitbox(doc: SpriteDocument, frameIdx?: number): SpriteHitbox;
export function computeTightHitbox(frame: readonly number[], size: SpriteSize): SpriteHitbox;
export function computeTightHitbox(
  docOrFrame: SpriteDocument | readonly number[],
  frameIdxOrSize = 0,
): SpriteHitbox {
  let frame: readonly number[];
  let size: number;

  if (Array.isArray(docOrFrame)) {
    frame = docOrFrame;
    size = frameIdxOrSize;
  } else {
    const doc = docOrFrame as SpriteDocument;
    size = doc.size;
    const idx =
      Number.isInteger(frameIdxOrSize) &&
      frameIdxOrSize >= 0 &&
      frameIdxOrSize < doc.frames.length
        ? frameIdxOrSize
        : 0;
    frame = doc.frames[idx] ?? [];
  }

  if (size <= 0 || frame.length < size * size) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }

  let minX = size;
  let minY = size;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < size; y += 1) {
    const rowOffset = y * size;
    for (let x = 0; x < size; x += 1) {
      if (frame[rowOffset + x] !== 0) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX < minX || maxY < minY) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }

  return {
    x: minX,
    y: minY,
    width: maxX - minX + 1,
    height: maxY - minY + 1,
  };
}

/**
 * Converts a sprite frame into a flat RGBA `Uint8ClampedArray` ready for `@oide/stage`'s `PixelCanvasEngine`.
 */
export function spriteFrameToRgba(doc: SpriteDocument, frameIdx = 0): Uint8ClampedArray {
  const size = doc.size;
  const rgba = new Uint8ClampedArray(size * size * 4);
  if (!Number.isInteger(frameIdx) || frameIdx < 0 || frameIdx >= doc.frames.length) {
    return rgba;
  }

  const frame = doc.frames[frameIdx]!;
  const packedPalette = doc.palette.map((color, idx) =>
    idx === 0 ? 0 : parseColor(color, 0x000000ff),
  );

  for (let i = 0; i < frame.length; i += 1) {
    const colorIdx = frame[i]!;
    if (colorIdx === 0 || colorIdx >= packedPalette.length) {
      continue;
    }
    const { r, g, b, a } = unpackRgba(packedPalette[colorIdx]!);
    const out = i * 4;
    rgba[out] = r;
    rgba[out + 1] = g;
    rgba[out + 2] = b;
    rgba[out + 3] = a;
  }

  return rgba;
}

/**
 * Exports a single sprite frame as a lossless, XML-escaped `<svg>` document.
 * Merges consecutive horizontal pixels of the same color into single `<rect>` elements.
 */
export function exportSpriteFrameSvg(doc: SpriteDocument, frameIdx = 0): string {
  const size = doc.size;
  const safeIdx =
    Number.isInteger(frameIdx) && frameIdx >= 0 && frameIdx < doc.frames.length
      ? frameIdx
      : 0;
  const frame = doc.frames[safeIdx]!;
  const lines: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" shape-rendering="crispEdges">`,
  ];

  if (doc.meta?.title && doc.meta.title.length > 0) {
    lines.push(`  <title>${escapeXml(doc.meta.title)}</title>`);
  }

  for (let y = 0; y < size; y += 1) {
    const rowOffset = y * size;
    let x = 0;
    while (x < size) {
      const colorIdx = frame[rowOffset + x]!;
      if (colorIdx === 0 || colorIdx >= doc.palette.length) {
        x += 1;
        continue;
      }
      let runLen = 1;
      while (x + runLen < size && frame[rowOffset + x + runLen] === colorIdx) {
        runLen += 1;
      }
      const rawColor = doc.palette[colorIdx]!;
      const fill = escapeXml(rawColor);
      lines.push(`  <rect x="${x}" y="${y}" width="${runLen}" height="1" fill="${fill}" />`);
      x += runLen;
    }
  }

  lines.push("</svg>");
  return lines.join("\n");
}

/**
 * Immutably resizes all frames of a sprite to `newSize`, preserving top-left pixels and updating the hitbox.
 */
export function resizeSprite(doc: SpriteDocument, newSize: SpriteSize): SpriteDocument {
  if (!isSpriteSize(newSize) || newSize === doc.size) {
    return doc;
  }
  const copyDim = Math.min(doc.size, newSize);
  const nextFrames = doc.frames.map((oldFrame) => {
    const nextFrame = createEmptyFrame(newSize);
    for (let y = 0; y < copyDim; y += 1) {
      for (let x = 0; x < copyDim; x += 1) {
        nextFrame[y * newSize + x] = oldFrame[y * doc.size + x]!;
      }
    }
    return nextFrame;
  });

  const nextDoc: SpriteDocument = {
    ...doc,
    size: newSize,
    frames: nextFrames,
  };
  return {
    ...nextDoc,
    hitbox: computeTightHitbox(nextDoc, 0),
  };
}

/**
 * Adds a new blank or duplicated frame to the sprite (capped at `MAX_FRAMES = 8`).
 */
export function addSpriteFrame(
  doc: SpriteDocument,
  duplicateFromIdx?: number,
): SpriteDocument {
  if (doc.frames.length >= MAX_FRAMES) {
    return doc;
  }
  const newFrame =
    duplicateFromIdx !== undefined &&
    Number.isInteger(duplicateFromIdx) &&
    duplicateFromIdx >= 0 &&
    duplicateFromIdx < doc.frames.length
      ? doc.frames[duplicateFromIdx]!.slice()
      : createEmptyFrame(doc.size);
  return {
    ...doc,
    frames: [...doc.frames, newFrame],
  };
}

/**
 * Deletes a frame from the sprite, always retaining at least `MIN_FRAMES = 1`.
 */
export function deleteSpriteFrame(doc: SpriteDocument, frameIdx: number): SpriteDocument {
  if (
    doc.frames.length <= MIN_FRAMES ||
    !Number.isInteger(frameIdx) ||
    frameIdx < 0 ||
    frameIdx >= doc.frames.length
  ) {
    return doc;
  }
  return {
    ...doc,
    frames: doc.frames.filter((_, idx) => idx !== frameIdx),
  };
}

/**
 * Immutably updates the sprite animation FPS, clamped to `MIN_FPS..MAX_FPS`.
 */
export function updateSpriteFps(doc: SpriteDocument, fps: number): SpriteDocument {
  if (!Number.isFinite(fps)) {
    return doc;
  }
  const clamped = Math.max(MIN_FPS, Math.min(MAX_FPS, Math.round(fps)));
  if (clamped === doc.fps) {
    return doc;
  }
  return { ...doc, fps: clamped };
}

/**
 * Immutably sets the sprite hitbox (clamped to sprite bounds).
 */
export function updateSpriteHitbox(doc: SpriteDocument, hitbox: SpriteHitbox): SpriteDocument {
  if (
    !Number.isFinite(hitbox.x) ||
    !Number.isFinite(hitbox.y) ||
    !Number.isFinite(hitbox.width) ||
    !Number.isFinite(hitbox.height)
  ) {
    return doc;
  }
  const x = Math.max(0, Math.min(doc.size, Math.floor(hitbox.x)));
  const y = Math.max(0, Math.min(doc.size, Math.floor(hitbox.y)));
  const width = Math.max(0, Math.min(doc.size - x, Math.floor(hitbox.width)));
  const height = Math.max(0, Math.min(doc.size - y, Math.floor(hitbox.height)));
  return {
    ...doc,
    hitbox: { x, y, width, height },
  };
}
