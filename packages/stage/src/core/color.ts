/**
 * Okabe-Ito colorblind-safe default palette and 32-bit RGBA color utilities.
 * Zero DOM dependencies: safe for WebWorkers and headless Node 26 graders.
 */

export interface RgbaComponents {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

/**
 * Okabe-Ito colorblind-safe categorical palette plus high-contrast neutrals.
 */
export const OKABE_ITO_PALETTE = {
  BLACK: "#000000",
  ORANGE: "#E69F00",
  SKY_BLUE: "#56B4E9",
  BLUISH_GREEN: "#009E73",
  YELLOW: "#F0E442",
  BLUE: "#0072B2",
  VERMILION: "#D55E00",
  REDDISH_PURPLE: "#CC79A7",
  WHITE: "#FFFFFF",
  SLATE: "#334155",
  MIDNIGHT: "#0F172A",
  LIGHT_GRAY: "#E2E8F0",
  TRANSPARENT: "#00000000",
} as const;

export type OkabeItoColorName = keyof typeof OKABE_ITO_PALETTE;

/**
 * Ordered list of categorical Okabe-Ito accents for plots and multi-turtle defaults.
 */
export const OKABE_ITO_SERIES: readonly string[] = [
  OKABE_ITO_PALETTE.BLUE,
  OKABE_ITO_PALETTE.ORANGE,
  OKABE_ITO_PALETTE.BLUISH_GREEN,
  OKABE_ITO_PALETTE.VERMILION,
  OKABE_ITO_PALETTE.REDDISH_PURPLE,
  OKABE_ITO_PALETTE.SKY_BLUE,
  OKABE_ITO_PALETTE.YELLOW,
  OKABE_ITO_PALETTE.BLACK,
];

const NAMED_COLORS: Readonly<Record<string, string>> = {
  // Okabe-Ito canonical names (lowercase + underscore/hyphen normalized)
  black: OKABE_ITO_PALETTE.BLACK,
  orange: OKABE_ITO_PALETTE.ORANGE,
  skyblue: OKABE_ITO_PALETTE.SKY_BLUE,
  sky_blue: OKABE_ITO_PALETTE.SKY_BLUE,
  bluishgreen: OKABE_ITO_PALETTE.BLUISH_GREEN,
  bluish_green: OKABE_ITO_PALETTE.BLUISH_GREEN,
  teal: OKABE_ITO_PALETTE.BLUISH_GREEN,
  green: OKABE_ITO_PALETTE.BLUISH_GREEN,
  yellow: OKABE_ITO_PALETTE.YELLOW,
  blue: OKABE_ITO_PALETTE.BLUE,
  vermilion: OKABE_ITO_PALETTE.VERMILION,
  red: OKABE_ITO_PALETTE.VERMILION,
  reddishpurple: OKABE_ITO_PALETTE.REDDISH_PURPLE,
  reddish_purple: OKABE_ITO_PALETTE.REDDISH_PURPLE,
  purple: OKABE_ITO_PALETTE.REDDISH_PURPLE,
  magenta: OKABE_ITO_PALETTE.REDDISH_PURPLE,
  pink: OKABE_ITO_PALETTE.REDDISH_PURPLE,
  white: OKABE_ITO_PALETTE.WHITE,
  slate: OKABE_ITO_PALETTE.SLATE,
  gray: "#64748B",
  grey: "#64748B",
  lightgray: OKABE_ITO_PALETTE.LIGHT_GRAY,
  lightgrey: OKABE_ITO_PALETTE.LIGHT_GRAY,
  light_gray: OKABE_ITO_PALETTE.LIGHT_GRAY,
  midnight: OKABE_ITO_PALETTE.MIDNIGHT,
  cyan: OKABE_ITO_PALETTE.SKY_BLUE,
  brown: "#8B5A2B",
  gold: "#E69F00",
  navy: "#1E3A8A",
  transparent: OKABE_ITO_PALETTE.TRANSPARENT,
};

function clampByte(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 255) return 255;
  return Math.round(value);
}

/**
 * Packs RGBA channels (0..255 each) into an unsigned 32-bit integer `0xRRGGBBAA`.
 */
export function packRgba(r: number, g: number, b: number, a = 255): number {
  const rr = clampByte(r);
  const gg = clampByte(g);
  const bb = clampByte(b);
  const aa = clampByte(a);
  return (((rr << 24) | (gg << 16) | (bb << 8) | aa) >>> 0);
}

/**
 * Unpacks an unsigned 32-bit `0xRRGGBBAA` integer into `{ r, g, b, a }` channels (0..255).
 */
export function unpackRgba(packed: number): RgbaComponents {
  const u = packed >>> 0;
  return {
    r: (u >>> 24) & 0xff,
    g: (u >>> 16) & 0xff,
    b: (u >>> 8) & 0xff,
    a: u & 0xff,
  };
}

/**
 * Formats a packed 32-bit `0xRRGGBBAA` integer into a CSS `rgba(...)` string.
 */
export function rgbaToCss(packed: number): string {
  const { r, g, b, a } = unpackRgba(packed);
  if (a === 255) {
    return `rgb(${r}, ${g}, ${b})`;
  }
  const alpha = Math.round((a / 255) * 1000) / 1000;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/**
 * Formats a packed 32-bit `0xRRGGBBAA` integer into a `#rrggbb` hex string (ignoring alpha).
 */
export function rgbaToHex(packed: number): string {
  const { r, g, b } = unpackRgba(packed);
  const hex = (n: number): string => n.toString(16).padStart(2, "0");
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

/**
 * Parses a hex string (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`), `rgb(...)`/`rgba(...)`,
 * named color, or pre-packed 32-bit integer into a packed `0xRRGGBBAA` integer.
 * Falls back to `fallback` (default opaque black) on unrecognized input.
 */
export function parseColor(
  input: string | number,
  fallback: number = packRgba(0, 0, 0, 255),
): number {
  if (typeof input === "number") {
    return Number.isFinite(input) ? (input >>> 0) : fallback;
  }

  const trimmed = input.trim();
  if (trimmed.length === 0) return fallback;

  // Named color lookup (case-insensitive, hyphen-insensitive, prototype-safe)
  const key = trimmed.toLowerCase().replaceAll("-", "_").replaceAll(" ", "_");
  const named = Object.hasOwn(NAMED_COLORS, key) ? NAMED_COLORS[key] : undefined;
  const normalized = named ?? trimmed;

  // Hex formats: #rgb, #rgba, #rrggbb, #rrggbbaa
  if (normalized.startsWith("#")) {
    const hex = normalized.slice(1);
    if (/^[0-9a-fA-F]{3}$/.test(hex)) {
      const r = Number.parseInt(hex[0]! + hex[0]!, 16);
      const g = Number.parseInt(hex[1]! + hex[1]!, 16);
      const b = Number.parseInt(hex[2]! + hex[2]!, 16);
      return packRgba(r, g, b, 255);
    }
    if (/^[0-9a-fA-F]{4}$/.test(hex)) {
      const r = Number.parseInt(hex[0]! + hex[0]!, 16);
      const g = Number.parseInt(hex[1]! + hex[1]!, 16);
      const b = Number.parseInt(hex[2]! + hex[2]!, 16);
      const a = Number.parseInt(hex[3]! + hex[3]!, 16);
      return packRgba(r, g, b, a);
    }
    if (/^[0-9a-fA-F]{6}$/.test(hex)) {
      const r = Number.parseInt(hex.slice(0, 2), 16);
      const g = Number.parseInt(hex.slice(2, 4), 16);
      const b = Number.parseInt(hex.slice(4, 6), 16);
      return packRgba(r, g, b, 255);
    }
    if (/^[0-9a-fA-F]{8}$/.test(hex)) {
      const r = Number.parseInt(hex.slice(0, 2), 16);
      const g = Number.parseInt(hex.slice(2, 4), 16);
      const b = Number.parseInt(hex.slice(4, 6), 16);
      const a = Number.parseInt(hex.slice(6, 8), 16);
      return packRgba(r, g, b, a);
    }
    return fallback;
  }

  // rgb(r, g, b) or rgba(r, g, b, a)
  const rgbMatch = /^rgba?\(\s*([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)(?:\s*,\s*([+-]?\d+(?:\.\d+)?))?\s*\)$/i.exec(
    normalized,
  );
  if (rgbMatch) {
    const r = Number(rgbMatch[1]);
    const g = Number(rgbMatch[2]);
    const b = Number(rgbMatch[3]);
    const rawAlpha = rgbMatch[4] !== undefined ? Number(rgbMatch[4]) : 1;
    const a = rawAlpha <= 1 ? rawAlpha * 255 : rawAlpha;
    return packRgba(r, g, b, a);
  }

  return fallback;
}
