import type { BlockNode, BlockProgramDocument } from "./ast.js";
import { withoutDisabledBlocks } from "./operations.js";
import { MAX_STEPS, type BlocksDiagnosticCode, type BlocksRunResult } from "./vm.js";

/**
 * Didactic Error Detective for Kl. 6 Blocks (#151).
 * 100% isomorphic (runs in plain Node / grader worker): zero DOM, zero CSS, zero Preact.
 */

export type BlocksDiagnosticSeverity = "error" | "warning" | "hint";

export interface BlocksDiagnosticItem {
  readonly id: string;
  readonly code: BlocksDiagnosticCode;
  readonly severity: BlocksDiagnosticSeverity;
  readonly titleDe: string;
  readonly messageDe: string;
  readonly hintDe: string;
  readonly blockId: string;
  readonly stepIndex: number | null;
  readonly occurrences: number;
}

const SEVERITY_ORDER: Readonly<Record<BlocksDiagnosticSeverity, number>> = {
  error: 0,
  warning: 1,
  hint: 2,
};

function collectEmptyLoopBlockIds(blocks: readonly BlockNode[], out: string[]): void {
  for (const block of blocks) {
    if (block.kind === "repeat" || block.kind === "while_do") {
      if (block.body.length === 0) {
        out.push(block.id);
      } else {
        collectEmptyLoopBlockIds(block.body, out);
      }
    } else if (block.kind === "if_else") {
      collectEmptyLoopBlockIds(block.thenBody, out);
      collectEmptyLoopBlockIds(block.elseBody, out);
    } else if (block.kind === "turtle_fill") {
      collectEmptyLoopBlockIds(block.body, out);
    }
  }
}

interface GroupedDiagnostic {
  readonly code: BlocksDiagnosticCode;
  readonly blockId: string;
  readonly firstStepIndex: number | null;
  readonly detail: string | undefined;
  occurrences: number;
}

function buildDiagnosticItem(group: GroupedDiagnostic): BlocksDiagnosticItem {
  const { code, blockId, firstStepIndex, detail, occurrences } = group;
  const suffix = detail ? `:${detail}` : "";
  const id = `${code}:${blockId}${suffix}`;

  switch (code) {
    case "max_steps":
      return {
        id,
        code,
        severity: "error",
        titleDe: "2.000 Schritte erreicht — verändert sich die Bedingung?",
        messageDe:
          "Dein Programm wurde nach 2.000 Schritten sicher angehalten, weil eine Schleife wahrscheinlich endlos läuft.",
        hintDe:
          "Prüfe die Bedingung deiner Schleife: Ändert sich im Schleifenkörper eine Variable oder bewegt sich der Roboter weiter?",
        blockId,
        stepIndex: firstStepIndex,
        occurrences,
      };
    case "wall_collision":
      return {
        id,
        code,
        severity: "warning",
        titleDe: "Roboter stößt an eine Wand",
        messageDe:
          occurrences > 1
            ? `Der Roboter ist ${occurrences}× gegen eine Wand, Wasser oder den Spielfeldrand gelaufen.`
            : "Der Roboter wollte vorrücken, aber vor ihm ist eine Wand, Wasser oder der Spielfeldrand.",
        hintDe: "Prüfe vor „Schritt vor“ mit „Wenn vor mir frei?“, ob das Feld frei ist.",
        blockId,
        stepIndex: firstStepIndex,
        occurrences,
      };
    case "empty_loop_body":
      return {
        id,
        code,
        severity: "warning",
        titleDe: "Leere Schleife ohne Bausteine",
        messageDe:
          "In dieser Schleife liegen noch keine Bausteine — sie führt im Inneren nichts aus.",
        hintDe:
          "Füge mindestens einen Baustein in die Schleife ein oder entferne sie, wenn du sie nicht brauchst.",
        blockId,
        stepIndex: firstStepIndex,
        occurrences,
      };
    case "division_by_zero":
      return {
        id,
        code,
        severity: "warning",
        titleDe: "Division durch 0",
        messageDe:
          occurrences > 1
            ? `An dieser Stelle wurde ${occurrences}× durch 0 geteilt. Die Werkstatt rechnet sicher mit 0 weiter.`
            : "An dieser Stelle wurde durch 0 geteilt. Damit nichts abstürzt, rechnet die Werkstatt mit 0 weiter.",
        hintDe:
          "Prüfe die zweite Zahl oder stelle sicher, dass die Variable nicht 0 ist, bevor du teilst.",
        blockId,
        stepIndex: firstStepIndex,
        occurrences,
      };
    case "uninitialized_var": {
      const varName = detail && detail.length > 0 ? detail : "Variable";
      return {
        id,
        code,
        severity: "warning",
        titleDe: `Variable „${varName}“ vor dem ersten Setzen benutzt`,
        messageDe: `Die Variable „${varName}“ wird gelesen oder geändert, bevor ein „Setze ${varName} auf …“-Baustein sie festgelegt hat. Sie startet deshalb automatisch mit 0.`,
        hintDe: `Setze „${varName}“ am Anfang des Programms mit „Setze ${varName} auf …“ auf einen Startwert.`,
        blockId,
        stepIndex: firstStepIndex,
        occurrences,
      };
    }
  }
}

/**
 * Produces deterministic, deduplicated German diagnostic cards for a block program & its VM run.
 * Every item carries a target `blockId` and `stepIndex` for „Zeig mir die Stelle“.
 */
export function analyzeBlocksDiagnostics(
  doc: BlockProgramDocument,
  run: BlocksRunResult,
): readonly BlocksDiagnosticItem[] {
  const groups = new Map<string, GroupedDiagnostic>();

  const addRuntimeEvent = (
    code: BlocksDiagnosticCode,
    blockId: string,
    stepIndex: number | null,
    detail?: string,
  ) => {
    const key = `${code}|${blockId}|${code === "uninitialized_var" ? (detail ?? "") : ""}`;
    const existing = groups.get(key);
    if (existing !== undefined) {
      existing.occurrences += 1;
      return;
    }
    groups.set(key, {
      code,
      blockId,
      firstStepIndex: stepIndex,
      detail,
      occurrences: 1,
    });
  };

  for (const event of run.diagnostics) {
    addRuntimeEvent(event.code, event.blockId, event.stepIndex, event.detail);
  }

  // Fallback for runs terminated at the real MAX_STEPS ceiling without an explicit diagnostic event
  if (
    run.terminatedReason === "max_steps" &&
    run.stepsExecuted >= MAX_STEPS &&
    run.trace.length > 0 &&
    !Array.from(groups.values()).some((g) => g.code === "max_steps")
  ) {
    const lastIdx = run.trace.length - 1;
    const lastFrame = run.trace[lastIdx]!;
    const activeLoopIds = lastFrame.activeLoops ? Object.keys(lastFrame.activeLoops) : [];
    const targetBlockId =
      activeLoopIds.length > 0 ? activeLoopIds[activeLoopIds.length - 1]! : lastFrame.blockId;
    addRuntimeEvent("max_steps", targetBlockId, lastIdx);
  }

  // Static check for enabled empty loops that were never reached during execution
  const enabledDoc = withoutDisabledBlocks(doc);
  const emptyLoopIds: string[] = [];
  for (const fiber of enabledDoc.fibers) {
    collectEmptyLoopBlockIds(fiber.blocks, emptyLoopIds);
  }
  for (const loopId of emptyLoopIds) {
    const key = `empty_loop_body|${loopId}|`;
    if (!groups.has(key)) {
      groups.set(key, {
        code: "empty_loop_body",
        blockId: loopId,
        firstStepIndex: null,
        detail: undefined,
        occurrences: 1,
      });
    }
  }

  return Array.from(groups.values())
    .map(buildDiagnosticItem)
    .sort((a, b) => {
      const sev = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
      if (sev !== 0) return sev;
      const stepA = a.stepIndex ?? Number.MAX_SAFE_INTEGER;
      const stepB = b.stepIndex ?? Number.MAX_SAFE_INTEGER;
      if (stepA !== stepB) return stepA - stepB;
      return a.blockId.localeCompare(b.blockId);
    });
}
