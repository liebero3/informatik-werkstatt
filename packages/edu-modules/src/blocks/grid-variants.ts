import {
  parseGridWorldV1,
  type GridWorldDocument,
  type GridWorldVariantSpec,
} from "@oide/stage/core";
import { parseBlockProgram, type BlockProgramDocument } from "./ast.js";
import { DEFAULT_GRID_MAP, runBlocksProgram, type BlocksRunResult } from "./vm.js";

/**
 * Isomorphic multi-map GridWorld evaluation for Kl. 6 Blocks (#153).
 * Runs a block program sequentially against the primary map and all `gridMap.variants`.
 * 100% serverless-compatible (#164): zero DOM, zero Preact, zero `node:*` imports.
 */

export const PRIMARY_GRID_MAP_ID = "__primary__" as const;

export interface GridMapEntry {
  readonly id: string;
  readonly title: string;
  readonly isPrimary: boolean;
  readonly hidden: boolean;
  readonly gridMap: GridWorldDocument;
}

export interface ListGridMapsOptions {
  /** Include `hidden: true` variants (server-side grading only). @default false */
  readonly includeHidden?: boolean;
  /** Canonical server-side map overriding `doc.gridMap`. */
  readonly gridMapOverride?: GridWorldDocument;
}

export interface EvaluateGridVariantsOptions extends ListGridMapsOptions {
  /** Require the robot to end on a `goal` tile on every map. @default true */
  readonly requireGoal?: boolean;
  /** Fail maps on which the robot collides with a wall or boundary. @default true */
  readonly forbidCollisions?: boolean;
  readonly maxSteps?: number;
  readonly pressedKeys?: readonly string[];
  readonly sourceFile?: string;
}

export interface GridVariantRunOutcome {
  readonly id: string;
  readonly title: string;
  readonly isPrimary: boolean;
  readonly hidden: boolean;
  readonly passed: boolean;
  readonly isOnGoal: boolean;
  readonly collisions: number;
  readonly stepsExecuted: number;
  readonly terminatedReason: BlocksRunResult["terminatedReason"];
  readonly reasonDe?: string;
  readonly run: BlocksRunResult;
  readonly gridMap: GridWorldDocument;
}

export interface GridVariantsEvaluationResult {
  readonly passed: boolean;
  readonly totalMaps: number;
  readonly passedMaps: number;
  readonly failedMaps: number;
  readonly maps: readonly GridVariantRunOutcome[];
}

/** Converts a `GridWorldVariantSpec` into a standalone `GridWorldDocument` inheriting defaults from `baseMap`. */
export function materializeGridVariant(
  baseMap: GridWorldDocument,
  variant: GridWorldVariantSpec,
): GridWorldDocument {
  return parseGridWorldV1({
    schema: "oide.gridworld.v1",
    title: variant.title ?? variant.id,
    cols: variant.cols ?? baseMap.cols,
    rows: variant.rows ?? baseMap.rows,
    theme: baseMap.theme,
    cells: variant.cells,
    actors: variant.actors,
  });
}

function stripVariants(map: GridWorldDocument): GridWorldDocument {
  const { variants: _variants, ...withoutVariants } = map;
  return withoutVariants;
}

/** Lists the primary map followed by all matching variants (`hidden !== true` unless `includeHidden`). */
export function listGridMaps(
  doc: BlockProgramDocument,
  options: ListGridMapsOptions = {},
): readonly GridMapEntry[] {
  const baseMap = options.gridMapOverride ?? doc.gridMap ?? DEFAULT_GRID_MAP;
  const includeHidden = options.includeHidden === true;
  const entries: GridMapEntry[] = [
    {
      id: PRIMARY_GRID_MAP_ID,
      title: baseMap.title?.trim() || "Hauptkarte",
      isPrimary: true,
      hidden: false,
      gridMap: stripVariants(baseMap),
    },
  ];

  for (const variant of baseMap.variants ?? []) {
    const isHidden = variant.hidden === true;
    if (isHidden && !includeHidden) {
      continue;
    }
    entries.push({
      id: variant.id,
      title: variant.title?.trim() || variant.id,
      isPrimary: false,
      hidden: isHidden,
      gridMap: materializeGridVariant(baseMap, variant),
    });
  }

  return entries;
}

/**
 * Evaluates a block program sequentially against the primary map and its variants.
 * Reports pass/fail status and clear German failure reasons (e.g. `Wand berührt`, `Ziel nicht erreicht`).
 */
export function evaluateGridVariants(
  input: BlockProgramDocument | string,
  options: EvaluateGridVariantsOptions = {},
): GridVariantsEvaluationResult {
  const parsed = typeof input === "string" ? parseBlockProgram(input) : input;
  const requireGoal = options.requireGoal !== false;
  const forbidCollisions = options.forbidCollisions !== false;
  const entries = listGridMaps(parsed, options);

  const maps: GridVariantRunOutcome[] = [];
  for (const entry of entries) {
    const runDoc: BlockProgramDocument = {
      ...parsed,
      gridMap: entry.gridMap,
    };
    const run = runBlocksProgram(runDoc, {
      ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
      ...(options.pressedKeys !== undefined ? { pressedKeys: options.pressedKeys } : {}),
      ...(options.sourceFile !== undefined ? { sourceFile: options.sourceFile } : {}),
    });

    const isGridMode = parsed.mode === "grid" && run.gridState !== undefined;
    const isOnGoal = isGridMode && run.gridState.isOnGoal === true;
    const collisions = isGridMode ? run.gridState.collisions : 0;

    let reasonDe: string | undefined;
    if (!isGridMode) {
      reasonDe = "Das Programm ist kein Gitterwelt-Programm (Gitterwelt-Modus erforderlich).";
    } else if (run.terminatedReason === "error" || run.error !== undefined) {
      reasonDe = run.error ?? "Laufzeitfehler";
    } else if (run.terminatedReason === "max_steps") {
      reasonDe = "Maximale Schrittzahl erreicht (Endlosschleife?)";
    } else if (forbidCollisions && collisions > 0) {
      reasonDe = collisions === 1 ? "Wand berührt" : `Wand berührt (${collisions}×)`;
    } else if (requireGoal && !isOnGoal) {
      reasonDe = "Ziel nicht erreicht";
    }

    maps.push({
      id: entry.id,
      title: entry.title,
      isPrimary: entry.isPrimary,
      hidden: entry.hidden,
      passed: reasonDe === undefined,
      isOnGoal,
      collisions,
      stepsExecuted: run.stepsExecuted,
      terminatedReason: run.terminatedReason,
      ...(reasonDe !== undefined ? { reasonDe } : {}),
      run,
      gridMap: entry.gridMap,
    });
  }

  const passedMaps = maps.filter((m) => m.passed).length;
  const failedMaps = maps.length - passedMaps;
  return {
    passed: maps.length > 0 && failedMaps === 0,
    totalMaps: maps.length,
    passedMaps,
    failedMaps,
    maps,
  };
}
