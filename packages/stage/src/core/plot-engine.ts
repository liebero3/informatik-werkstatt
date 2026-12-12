import {
  StageMode,
  type CommandBatchPacket,
  type SourceAnchor,
} from "@oide/contracts/stage-protocol";
import { OKABE_ITO_PALETTE, OKABE_ITO_SERIES, parseColor, rgbaToHex } from "./color.js";
import { CommandBatchEncoder, StageOriginKind } from "./command-encoder.js";

export type PlotSeriesKind = "line" | "scatter" | "bar" | "function";

export interface PlotPoint {
  readonly x: number;
  readonly y: number | null;
}

export interface PlotSeries {
  readonly kind: PlotSeriesKind;
  readonly label: string;
  readonly color: string;
  readonly lineWidth: number;
  readonly pointRadius: number;
  readonly points: readonly PlotPoint[];
}

export interface PlotAxisScale {
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly ticks: readonly number[];
}

export interface PlotScene {
  readonly schema: "oide.plot-scene.v1";
  readonly width: number;
  readonly height: number;
  readonly title: string;
  readonly xLabel: string;
  readonly yLabel: string;
  readonly grid: boolean;
  readonly legend: boolean;
  readonly xAxis: PlotAxisScale;
  readonly yAxis: PlotAxisScale;
  readonly series: readonly PlotSeries[];
}

export interface PlotEngineOptions {
  readonly runId?: number;
  readonly width?: number;
  readonly height?: number;
  readonly title?: string;
  readonly xLabel?: string;
  readonly yLabel?: string;
  readonly grid?: boolean;
  readonly legend?: boolean;
  readonly background?: string | number;
  readonly onBatch?: (packet: CommandBatchPacket) => void;
}

export interface PlotSeriesStyleOptions {
  readonly label?: string;
  readonly color?: string;
  readonly lineWidth?: number;
  readonly pointRadius?: number;
}

export interface PlotFunctionOptions extends PlotSeriesStyleOptions {
  readonly samples?: number;
}

export interface PlotSvgExportOptions {
  readonly width?: number;
  readonly height?: number;
  readonly background?: string;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function niceStep(range: number, targetTicks: number): number {
  const safeRange = range > 0 && Number.isFinite(range) ? range : 1;
  const rough = safeRange / Math.max(2, targetTicks);
  const exponent = Math.floor(Math.log10(rough));
  const power = 10 ** exponent;
  const fraction = rough / power;

  let niceFraction: number;
  if (fraction <= 1) niceFraction = 1;
  else if (fraction <= 2) niceFraction = 2;
  else if (fraction <= 5) niceFraction = 5;
  else niceFraction = 10;

  return niceFraction * power;
}

function roundClean(v: number): number {
  const rounded = Math.round(v * 1e10) / 1e10;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * Computes nice axis bounds and ticks using the 1-2-5 Wilkinson-style step rule.
 */
export function computeNiceAxis(
  dataMin: number,
  dataMax: number,
  targetTicks = 6,
): PlotAxisScale {
  let lo = Number.isFinite(dataMin) ? dataMin : 0;
  let hi = Number.isFinite(dataMax) ? dataMax : 1;
  if (lo > hi) {
    const tmp = lo;
    lo = hi;
    hi = tmp;
  }
  if (Math.abs(hi - lo) < 1e-12) {
    const pad = Math.abs(lo) > 1e-6 ? Math.abs(lo) * 0.2 : 1;
    lo -= pad;
    hi += pad;
  }

  const step = niceStep(hi - lo, targetTicks);
  const niceMin = roundClean(Math.floor(lo / step) * step);
  const niceMax = roundClean(Math.ceil(hi / step) * step);

  const ticks: number[] = [];
  const maxSteps = 200;
  for (let i = 0; i <= maxSteps; i++) {
    const t = roundClean(niceMin + i * step);
    if (t > niceMax + step * 1e-6) break;
    ticks.push(t);
  }

  return { min: niceMin, max: niceMax, step, ticks };
}

function formatTickValue(v: number): string {
  if (Math.abs(v) < 1e-12) return "0";
  if (Math.abs(v) >= 1e5 || (Math.abs(v) > 0 && Math.abs(v) < 1e-3)) {
    return v.toExponential(1);
  }
  return String(roundClean(v));
}

/**
 * Zero-MB Matplotlib replacement for Diffkurs & Sek II (Layer D).
 * Supports `line`, `scatter`, `bar`, and `function` series with Okabe-Ito defaults,
 * nice 1-2-5 axis scaling, `PlotCommit` binary emission, and XML-safe SVG export.
 */
export class PlotEngine {
  readonly width: number;
  readonly height: number;
  title: string;
  xLabel: string;
  yLabel: string;
  grid: boolean;
  legend: boolean;

  private readonly encoder: CommandBatchEncoder;
  private readonly packets: CommandBatchPacket[] = [];
  private readonly onBatch: ((packet: CommandBatchPacket) => void) | undefined;
  private readonly seriesList: PlotSeries[] = [];
  private lastScene: PlotScene | null = null;

  constructor(options: PlotEngineOptions = {}) {
    this.width = Math.max(100, options.width ?? 800);
    this.height = Math.max(100, options.height ?? 600);
    this.title = options.title ?? "";
    this.xLabel = options.xLabel ?? "x";
    this.yLabel = options.yLabel ?? "y";
    this.grid = options.grid ?? true;
    this.legend = options.legend ?? true;
    this.onBatch = options.onBatch;

    this.encoder = new CommandBatchEncoder({
      runId: options.runId ?? 1,
      mode: StageMode.Plot,
      onFlush: (packet) => {
        this.packets.push(packet);
        this.onBatch?.(packet);
      },
    });

    const bgRgba = parseColor(options.background ?? OKABE_ITO_PALETTE.WHITE);
    this.encoder.emitInitStage(
      StageMode.Plot,
      this.width,
      this.height,
      StageOriginKind.TopLeftMatrix,
      bgRgba,
    );
  }

  setSourceAnchor(anchor: Omit<SourceAnchor, "sourceId"> | null): void {
    this.encoder.setSourceAnchor(anchor);
  }

  private nextColor(override?: string): string {
    if (override !== undefined && override.trim().length > 0) {
      return rgbaToHex(parseColor(override));
    }
    return OKABE_ITO_SERIES[this.seriesList.length % OKABE_ITO_SERIES.length]!;
  }

  private normalizePairData(xs: readonly number[], ys: readonly number[]): PlotPoint[] {
    const len = Math.min(xs.length, ys.length);
    const pts: PlotPoint[] = [];
    for (let i = 0; i < len; i++) {
      const x = xs[i]!;
      const y = ys[i]!;
      if (!Number.isFinite(x)) continue;
      pts.push({ x, y: Number.isFinite(y) ? y : null });
    }
    return pts;
  }

  line(
    xs: readonly number[],
    ys: readonly number[],
    options: PlotSeriesStyleOptions = {},
  ): this {
    this.seriesList.push({
      kind: "line",
      label: options.label ?? `Series ${this.seriesList.length + 1}`,
      color: this.nextColor(options.color),
      lineWidth: Math.max(0.5, options.lineWidth ?? 2.5),
      pointRadius: Math.max(0, options.pointRadius ?? 0),
      points: this.normalizePairData(xs, ys),
    });
    return this;
  }

  scatter(
    xs: readonly number[],
    ys: readonly number[],
    options: PlotSeriesStyleOptions = {},
  ): this {
    this.seriesList.push({
      kind: "scatter",
      label: options.label ?? `Scatter ${this.seriesList.length + 1}`,
      color: this.nextColor(options.color),
      lineWidth: 0,
      pointRadius: Math.max(1, options.pointRadius ?? 4.5),
      points: this.normalizePairData(xs, ys),
    });
    return this;
  }

  bar(
    xs: readonly number[],
    ys: readonly number[],
    options: PlotSeriesStyleOptions = {},
  ): this {
    this.seriesList.push({
      kind: "bar",
      label: options.label ?? `Bar ${this.seriesList.length + 1}`,
      color: this.nextColor(options.color),
      lineWidth: 1,
      pointRadius: 0,
      points: this.normalizePairData(xs, ys),
    });
    return this;
  }

  /**
   * Samples a mathematical function `fn(x) => y` across `[xMin, xMax]` safely.
   * Non-finite results (`NaN`, `Infinity`, `-Infinity`) or thrown errors become explicit `null` gaps.
   */
  plotFunction(
    fn: (x: number) => number,
    xMin: number,
    xMax: number,
    options: PlotFunctionOptions = {},
  ): this {
    if (!Number.isFinite(xMin) || !Number.isFinite(xMax) || xMin === xMax) {
      throw new RangeError(
        `Invalid function domain [${xMin}, ${xMax}]: bounds must be finite and distinct.`,
      );
    }
    const lo = Math.min(xMin, xMax);
    const hi = Math.max(xMin, xMax);
    const samples = Math.max(2, Math.min(4096, Math.floor(options.samples ?? 200)));
    const step = (hi - lo) / (samples - 1);

    const points: PlotPoint[] = new Array<PlotPoint>(samples);
    for (let i = 0; i < samples; i++) {
      const x = i === samples - 1 ? hi : lo + i * step;
      let y: number | null = null;
      try {
        const val = fn(x);
        if (typeof val === "number" && Number.isFinite(val)) {
          y = val;
        }
      } catch {
        y = null;
      }
      points[i] = { x, y };
    }

    this.seriesList.push({
      kind: "function",
      label: options.label ?? `f${this.seriesList.length + 1}(x)`,
      color: this.nextColor(options.color),
      lineWidth: Math.max(0.5, options.lineWidth ?? 2.5),
      pointRadius: 0,
      points,
    });
    return this;
  }

  clear(): this {
    this.seriesList.length = 0;
    this.lastScene = null;
    return this;
  }

  /**
   * Builds a validated, self-contained `PlotScene` with auto-computed 1-2-5 axes.
   */
  buildScene(): PlotScene {
    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    let hasBar = false;

    for (let i = 0; i < this.seriesList.length; i++) {
      const s = this.seriesList[i]!;
      if (s.kind === "bar") hasBar = true;
      for (let j = 0; j < s.points.length; j++) {
        const p = s.points[j]!;
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y !== null) {
          if (p.y < minY) minY = p.y;
          if (p.y > maxY) maxY = p.y;
        }
      }
    }

    if (!Number.isFinite(minX) || !Number.isFinite(maxX)) {
      minX = 0;
      maxX = 10;
    }
    if (!Number.isFinite(minY) || !Number.isFinite(maxY)) {
      minY = 0;
      maxY = 10;
    }
    if (hasBar) {
      if (minY > 0) minY = 0;
      if (maxY < 0) maxY = 0;
    }

    const xAxis = computeNiceAxis(minX, maxX, 6);
    const yAxis = computeNiceAxis(minY, maxY, 6);

    const scene: PlotScene = {
      schema: "oide.plot-scene.v1",
      width: this.width,
      height: this.height,
      title: this.title,
      xLabel: this.xLabel,
      yLabel: this.yLabel,
      grid: this.grid,
      legend: this.legend && this.seriesList.length > 0,
      xAxis,
      yAxis,
      series: this.seriesList.map((s) => ({
        ...s,
        points: s.points.slice(),
      })),
    };
    this.lastScene = scene;
    return scene;
  }

  /**
   * Commits the current plot as a `PlotCommit` binary command and flushes a `CommandBatchPacket`.
   */
  commit(): { readonly scene: PlotScene; readonly packet: CommandBatchPacket | null } {
    const scene = this.buildScene();
    this.encoder.emitPlotCommit(JSON.stringify(scene));
    const packet = this.encoder.flush();
    if (packet !== null) {
      this.packets.push(packet);
      this.onBatch?.(packet);
    }
    return { scene, packet };
  }

  getLastScene(): PlotScene | null {
    return this.lastScene;
  }

  getPackets(): readonly CommandBatchPacket[] {
    return this.packets;
  }

  toSvg(options?: PlotSvgExportOptions): string {
    return exportPlotSvg(this.lastScene ?? this.buildScene(), options);
  }
}

/**
 * Validates and parses a JSON string produced by `PlotCommit` into a `PlotScene`.
 */
export function parsePlotSceneJson(json: string): PlotScene | null {
  try {
    const raw = JSON.parse(json) as Partial<PlotScene> | null;
    if (
      raw === null ||
      typeof raw !== "object" ||
      raw.schema !== "oide.plot-scene.v1" ||
      !Array.isArray(raw.series) ||
      typeof raw.xAxis !== "object" ||
      raw.xAxis === null ||
      typeof raw.yAxis !== "object" ||
      raw.yAxis === null
    ) {
      return null;
    }
    return raw as PlotScene;
  } catch {
    return null;
  }
}

/**
 * Lossless, XML-escaped standalone SVG exporter for `PlotScene`.
 */
export function exportPlotSvg(
  scene: PlotScene,
  options: PlotSvgExportOptions = {},
): string {
  const width = Math.max(200, options.width ?? scene.width);
  const height = Math.max(150, options.height ?? scene.height);
  const bg = escapeXml(options.background ?? OKABE_ITO_PALETTE.WHITE);

  const marginLeft = 68;
  const marginRight = 24;
  const marginTop = scene.title.length > 0 ? 44 : 24;
  const marginBottom = 52;
  const plotW = Math.max(40, width - marginLeft - marginRight);
  const plotH = Math.max(40, height - marginTop - marginBottom);

  const xSpan = Math.max(1e-12, scene.xAxis.max - scene.xAxis.min);
  const ySpan = Math.max(1e-12, scene.yAxis.max - scene.yAxis.min);

  const mapX = (x: number): number =>
    marginLeft + ((x - scene.xAxis.min) / xSpan) * plotW;
  const mapY = (y: number): number =>
    marginTop + plotH - ((y - scene.yAxis.min) / ySpan) * plotH;

  const fmt = (n: number): string => (Math.round(n * 100) / 100).toString();

  const lines: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">`,
    `  <rect x="0" y="0" width="${width}" height="${height}" fill="${bg}" />`,
    `  <defs><clipPath id="oide-plot-clip"><rect x="${marginLeft}" y="${marginTop}" width="${plotW}" height="${plotH}" /></clipPath></defs>`,
  ];

  // Title
  if (scene.title.length > 0) {
    lines.push(
      `  <text x="${fmt(width / 2)}" y="26" text-anchor="middle" font-family="sans-serif" font-size="16" font-weight="600" fill="#0F172A">${escapeXml(scene.title)}</text>`,
    );
  }

  // Gridlines & ticks
  for (const tx of scene.xAxis.ticks) {
    const sx = mapX(tx);
    if (sx < marginLeft - 1 || sx > marginLeft + plotW + 1) continue;
    if (scene.grid) {
      lines.push(
        `  <line x1="${fmt(sx)}" y1="${marginTop}" x2="${fmt(sx)}" y2="${marginTop + plotH}" stroke="#E2E8F0" stroke-width="1" />`,
      );
    }
    lines.push(
      `  <line x1="${fmt(sx)}" y1="${marginTop + plotH}" x2="${fmt(sx)}" y2="${marginTop + plotH + 5}" stroke="#334155" stroke-width="1" />`,
    );
    lines.push(
      `  <text x="${fmt(sx)}" y="${marginTop + plotH + 19}" text-anchor="middle" font-family="sans-serif" font-size="11" fill="#334155">${escapeXml(formatTickValue(tx))}</text>`,
    );
  }

  for (const ty of scene.yAxis.ticks) {
    const sy = mapY(ty);
    if (sy < marginTop - 1 || sy > marginTop + plotH + 1) continue;
    if (scene.grid) {
      lines.push(
        `  <line x1="${marginLeft}" y1="${fmt(sy)}" x2="${marginLeft + plotW}" y2="${fmt(sy)}" stroke="#E2E8F0" stroke-width="1" />`,
      );
    }
    lines.push(
      `  <line x1="${marginLeft - 5}" y1="${fmt(sy)}" x2="${marginLeft}" y2="${fmt(sy)}" stroke="#334155" stroke-width="1" />`,
    );
    lines.push(
      `  <text x="${marginLeft - 9}" y="${fmt(sy + 4)}" text-anchor="end" font-family="sans-serif" font-size="11" fill="#334155">${escapeXml(formatTickValue(ty))}</text>`,
    );
  }

  // Plot frame border
  lines.push(
    `  <rect x="${marginLeft}" y="${marginTop}" width="${plotW}" height="${plotH}" fill="none" stroke="#334155" stroke-width="1.25" />`,
  );

  // Axis labels
  if (scene.xLabel.length > 0) {
    lines.push(
      `  <text x="${fmt(marginLeft + plotW / 2)}" y="${height - 12}" text-anchor="middle" font-family="sans-serif" font-size="12" fill="#0F172A">${escapeXml(scene.xLabel)}</text>`,
    );
  }
  if (scene.yLabel.length > 0) {
    const ly = marginTop + plotH / 2;
    lines.push(
      `  <text x="18" y="${fmt(ly)}" text-anchor="middle" transform="rotate(-90 18 ${fmt(ly)})" font-family="sans-serif" font-size="12" fill="#0F172A">${escapeXml(scene.yLabel)}</text>`,
    );
  }

  // Series inside clip path
  lines.push(`  <g clip-path="url(#oide-plot-clip)">`);
  for (let sIdx = 0; sIdx < scene.series.length; sIdx++) {
    const s = scene.series[sIdx]!;
    const color = escapeXml(s.color);

    if (s.kind === "line" || s.kind === "function") {
      // Split into contiguous finite segments around null gaps
      const dParts: string[] = [];
      let inSegment = false;
      for (let i = 0; i < s.points.length; i++) {
        const p = s.points[i]!;
        if (p.y === null || !Number.isFinite(p.y)) {
          inSegment = false;
          continue;
        }
        const sx = fmt(mapX(p.x));
        const sy = fmt(mapY(p.y));
        dParts.push(inSegment ? `L ${sx} ${sy}` : `M ${sx} ${sy}`);
        inSegment = true;
      }
      if (dParts.length > 0) {
        lines.push(
          `    <path d="${dParts.join(" ")}" fill="none" stroke="${color}" stroke-width="${fmt(s.lineWidth)}" stroke-linecap="round" stroke-linejoin="round" />`,
        );
      }
    } else if (s.kind === "scatter") {
      const r = fmt(Math.max(1, s.pointRadius));
      for (let i = 0; i < s.points.length; i++) {
        const p = s.points[i]!;
        if (p.y === null || !Number.isFinite(p.y)) continue;
        lines.push(
          `    <circle cx="${fmt(mapX(p.x))}" cy="${fmt(mapY(p.y))}" r="${r}" fill="${color}" />`,
        );
      }
    } else if (s.kind === "bar") {
      const zeroY = mapY(Math.max(scene.yAxis.min, Math.min(scene.yAxis.max, 0)));
      const barCount = Math.max(1, s.points.length);
      const barW = Math.max(4, Math.min(36, (plotW / barCount) * 0.65));
      for (let i = 0; i < s.points.length; i++) {
        const p = s.points[i]!;
        if (p.y === null || !Number.isFinite(p.y)) continue;
        const cx = mapX(p.x);
        const py = mapY(p.y);
        const top = Math.min(zeroY, py);
        const barH = Math.max(1, Math.abs(zeroY - py));
        lines.push(
          `    <rect x="${fmt(cx - barW / 2)}" y="${fmt(top)}" width="${fmt(barW)}" height="${fmt(barH)}" fill="${color}" />`,
        );
      }
    }
  }
  lines.push(`  </g>`);

  // Legend
  if (scene.legend && scene.series.length > 0) {
    const legX = marginLeft + 12;
    const legY = marginTop + 12;
    const rowH = 18;
    const legH = scene.series.length * rowH + 10;
    const legW = 150;
    lines.push(
      `  <rect x="${legX}" y="${legY}" width="${legW}" height="${legH}" rx="4" fill="#FFFFFF" fill-opacity="0.9" stroke="#CBD5E1" stroke-width="1" />`,
    );
    for (let i = 0; i < scene.series.length; i++) {
      const s = scene.series[i]!;
      const ry = legY + 14 + i * rowH;
      lines.push(
        `  <rect x="${legX + 8}" y="${ry - 6}" width="12" height="8" rx="1" fill="${escapeXml(s.color)}" />`,
      );
      lines.push(
        `  <text x="${legX + 26}" y="${ry + 2}" font-family="sans-serif" font-size="11" fill="#0F172A">${escapeXml(s.label)}</text>`,
      );
    }
  }

  lines.push(`</svg>`);
  return lines.join("\n");
}
