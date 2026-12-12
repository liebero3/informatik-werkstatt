import { describe, expect, it } from "vitest";
import {
  evaluateParsonsSubmission,
  formatParsonsSubmissionCode,
  type ParsonsBlock,
} from "./ParsonsWidget.js";
import {
  PRIMM_PHASES,
  canTransitionPrimmPhase,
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
      expect(result.lineFeedback).toHaveLength(0);
    });
  });

  describe("Tiered Hints & PRIMM state transitions", () => {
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
