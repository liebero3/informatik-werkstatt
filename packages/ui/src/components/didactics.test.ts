import { describe, expect, it } from "vitest";
import {
  evaluateParsonsSubmission,
  formatParsonsSubmissionCode,
  type ParsonsBlock,
} from "./ParsonsWidget.js";
import {
  PRIMM_PHASES,
  canTransitionPrimmPhase,
  clampRevealedCount,
  revealNextHintTier,
} from "./TieredHintsPanel.js";

const SAMPLE_BLOCKS: readonly ParsonsBlock[] = [
  { id: "b1", code: "while (!q.isEmpty()) {", expectedIndent: 0 },
  { id: "b2", code: "Bestellung b = q.front();", expectedIndent: 1 },
  { id: "b3", code: "q.dequeue();", expectedIndent: 1 },
  { id: "b4", code: "hilfe.enqueue(b);", expectedIndent: 1 },
  { id: "b5", code: "}", expectedIndent: 0 },
  {
    id: "d1",
    code: "q.dequeue(); // Distraktor vor front()",
    expectedIndent: 1,
    isDistractor: true,
  },
];

describe("Didactic Widgets (Parsons 2D & Tiered Hints / PRIMM)", () => {
  describe("evaluateParsonsSubmission", () => {
    it("marks exact order and indentation without distractors as solved", () => {
      const result = evaluateParsonsSubmission(SAMPLE_BLOCKS, [
        { blockId: "b1", indent: 0 },
        { blockId: "b2", indent: 1 },
        { blockId: "b3", indent: 1 },
        { blockId: "b4", indent: 1 },
        { blockId: "b5", indent: 0 },
      ]);

      expect(result.solved).toBe(true);
      expect(result.expectedCount).toBe(5);
      expect(result.correctCount).toBe(5);
      expect(result.missingCount).toBe(0);
      expect(result.distractorCount).toBe(0);
      expect(result.lineFeedback.every((f) => f.status === "correct")).toBe(true);

      const formatted = formatParsonsSubmissionCode(SAMPLE_BLOCKS, [
        { blockId: "b1", indent: 0 },
        { blockId: "b2", indent: 1 },
      ]);
      expect(formatted).toBe("while (!q.isEmpty()) {\n    Bestellung b = q.front();");
    });

    it("detects wrong indentation separately from wrong position", () => {
      const result = evaluateParsonsSubmission(SAMPLE_BLOCKS, [
        { blockId: "b1", indent: 0 },
        { blockId: "b2", indent: 0 }, // wrong indent (expected 1)
        { blockId: "b4", indent: 1 }, // wrong position (expected b3)
        { blockId: "b3", indent: 1 }, // wrong position (expected b4)
        { blockId: "b5", indent: 0 },
      ]);

      expect(result.solved).toBe(false);
      expect(result.correctCount).toBe(2);
      expect(result.lineFeedback[0]!.status).toBe("correct");
      expect(result.lineFeedback[1]!.status).toBe("wrong_indent");
      expect(result.lineFeedback[2]!.status).toBe("wrong_position");
      expect(result.lineFeedback[3]!.status).toBe("wrong_position");
      expect(result.lineFeedback[4]!.status).toBe("correct");
    });

    it("detects included distractor blocks", () => {
      const result = evaluateParsonsSubmission(SAMPLE_BLOCKS, [
        { blockId: "b1", indent: 0 },
        { blockId: "d1", indent: 1 },
        { blockId: "b2", indent: 1 },
        { blockId: "b3", indent: 1 },
        { blockId: "b4", indent: 1 },
        { blockId: "b5", indent: 0 },
      ]);

      expect(result.solved).toBe(false);
      expect(result.distractorCount).toBe(1);
      expect(result.lineFeedback[1]!.status).toBe("distractor");
      expect(result.summaryDe).toContain("Ablenker");
    });

    it("handles empty submission gracefully", () => {
      const result = evaluateParsonsSubmission(SAMPLE_BLOCKS, []);

      expect(result.solved).toBe(false);
      expect(result.submittedCount).toBe(0);
      expect(result.missingCount).toBe(5);
      expect(result.duplicateCount).toBe(0);
      expect(result.lineFeedback).toHaveLength(0);
    });

    it("rejects duplicate blockIds without shifting subsequent expected indices", () => {
      const result = evaluateParsonsSubmission(SAMPLE_BLOCKS, [
        { blockId: "b1", indent: 0 },
        { blockId: "b1", indent: 0 }, // duplicate!
        { blockId: "b2", indent: 1 },
        { blockId: "b3", indent: 1 },
        { blockId: "b4", indent: 1 },
        { blockId: "b5", indent: 0 },
      ]);

      expect(result.solved).toBe(false);
      expect(result.duplicateCount).toBe(1);
      expect(result.correctCount).toBe(5);
      expect(result.lineFeedback[0]!.status).toBe("correct");
      expect(result.lineFeedback[1]!.status).toBe("duplicate");
      expect(result.lineFeedback[2]!.status).toBe("correct");
      expect(result.summaryDe).toContain("doppelte");
    });

    it("rejects non-integer, negative, and non-finite indents and never throws in formatParsonsSubmissionCode", () => {
      const evalInvalid = evaluateParsonsSubmission(
        SAMPLE_BLOCKS,
        [
          { blockId: "b1", indent: Number.POSITIVE_INFINITY },
          { blockId: "b2", indent: 1.5 },
          { blockId: "b3", indent: -1 },
          { blockId: "b4", indent: Number.NaN },
          { blockId: "b5", indent: 99 },
        ],
        4,
      );

      expect(evalInvalid.solved).toBe(false);
      expect(evalInvalid.correctCount).toBe(0);
      expect(evalInvalid.lineFeedback.every((f) => f.status === "wrong_indent")).toBe(true);

      // formatParsonsSubmissionCode must clamp safely and never throw RangeError
      const formatted = formatParsonsSubmissionCode(
        SAMPLE_BLOCKS,
        [
          { blockId: "b1", indent: Number.POSITIVE_INFINITY },
          { blockId: "b2", indent: Number.NEGATIVE_INFINITY },
          { blockId: "b3", indent: Number.NaN },
          { blockId: "b4", indent: -3 },
          { blockId: "b5", indent: 1.9 },
        ],
        4,
        4,
      );
      expect(formatted).toContain("while (!q.isEmpty()) {");
      expect(formatted).toContain("    }");
    });

    it("accepts interchangeable non-distractor lines with identical code (e.g. nested else:)", () => {
      const nestedElseBlocks: readonly ParsonsBlock[] = [
        { id: "l1", code: "if bot.is_front_clear():", expectedIndent: 0 },
        { id: "l2", code: "bot.move()", expectedIndent: 1 },
        { id: "l3", code: "else:", expectedIndent: 0 },
        { id: "l4", code: "if bot.is_right_clear():", expectedIndent: 1 },
        { id: "l5", code: "bot.turn_right()", expectedIndent: 2 },
        { id: "l6", code: "else:", expectedIndent: 1 },
        { id: "l7", code: "bot.turn_left()", expectedIndent: 2 },
      ];
      // Swapping l3 and l6 (both "else:") with the right indentation at each slot must pass
      const result = evaluateParsonsSubmission(nestedElseBlocks, [
        { blockId: "l1", indent: 0 },
        { blockId: "l2", indent: 1 },
        { blockId: "l6", indent: 0 },
        { blockId: "l4", indent: 1 },
        { blockId: "l5", indent: 2 },
        { blockId: "l3", indent: 1 },
        { blockId: "l7", indent: 2 },
      ]);

      expect(result.solved).toBe(true);
      expect(result.correctCount).toBe(7);
      expect(result.lineFeedback.every((f) => f.status === "correct")).toBe(true);
    });
  });

  describe("Tiered Hints & PRIMM state transitions", () => {
    it("clamps revealed hint count safely for NaN, Infinity, negatives, floats, and shrinking hint lists", () => {
      expect(clampRevealedCount(Number.NaN, 4)).toBe(0);
      expect(clampRevealedCount(Number.POSITIVE_INFINITY, 4)).toBe(0);
      expect(clampRevealedCount(Number.NEGATIVE_INFINITY, 4)).toBe(0);
      expect(clampRevealedCount(-3, 4)).toBe(0);
      expect(clampRevealedCount(2.9, 4)).toBe(2);
      expect(clampRevealedCount(4, 2)).toBe(2); // shrinking hints list from 4 -> 2
      expect(clampRevealedCount(3, 0)).toBe(0);
      expect(clampRevealedCount(1, Number.NaN)).toBe(0);
    });
    it("reveals hints strictly one tier at a time and clamps at bounds", () => {
      expect(revealNextHintTier(0, 4)).toBe(1);
      expect(revealNextHintTier(1, 4)).toBe(2);
      expect(revealNextHintTier(2, 4)).toBe(3);
      expect(revealNextHintTier(3, 4)).toBe(4);
      expect(revealNextHintTier(4, 4)).toBe(4);
      expect(revealNextHintTier(0, 0)).toBe(0);
    });

    it("enforces Predict-before-Run when enabled and allows full progression once predicted", () => {
      expect(PRIMM_PHASES).toEqual([
        "predict",
        "run",
        "investigate",
        "modify",
        "make",
      ]);

      // Without prediction & predictBeforeRun=true -> cannot leave predict
      expect(
        canTransitionPrimmPhase("predict", "predict", {
          predictBeforeRun: true,
          hasPrediction: false,
        }),
      ).toBe(true);
      expect(
        canTransitionPrimmPhase("predict", "run", {
          predictBeforeRun: true,
          hasPrediction: false,
        }),
      ).toBe(false);
      expect(
        canTransitionPrimmPhase("predict", "modify", {
          predictBeforeRun: true,
          hasPrediction: false,
        }),
      ).toBe(false);

      // Once prediction is provided -> all phases unlocked
      expect(
        canTransitionPrimmPhase("predict", "run", {
          predictBeforeRun: true,
          hasPrediction: true,
        }),
      ).toBe(true);
      expect(
        canTransitionPrimmPhase("run", "investigate", {
          predictBeforeRun: true,
          hasPrediction: true,
        }),
      ).toBe(true);

      // When predictBeforeRun=false -> direct jump allowed
      expect(
        canTransitionPrimmPhase("predict", "run", {
          predictBeforeRun: false,
          hasPrediction: false,
        }),
      ).toBe(true);
    });
  });
});
