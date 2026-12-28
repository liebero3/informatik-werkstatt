import { describe, expect, it } from "vitest";
import { BLANK_FEEDBACK_DRAFT, changeDraft, discardSavedDraft } from "./grading-drafts.js";

const blank = BLANK_FEEDBACK_DRAFT;

describe("grading drafts", () => {
  it("keeps one draft per workspace and none that is blank", () => {
    let drafts = changeDraft({}, blank, "1", () => ({ comment: "Anna", scoreText: "7" }));
    drafts = changeDraft(drafts, blank, "2", () => ({ reviewStatus: "needs_revision" }));
    expect(drafts).toEqual({
      "1": { comment: "Anna", scoreText: "7", reviewStatus: "reviewed" },
      "2": { comment: "", scoreText: "", reviewStatus: "needs_revision" },
    });

    drafts = changeDraft(drafts, blank, "1", () => ({ comment: "", scoreText: "" }));
    expect(Object.keys(drafts)).toEqual(["2"]);
  });

  it("removes a saved draft, but not what was typed while saving", () => {
    const saved = { ...blank, comment: "Gut" };
    const drafts = { "1": saved, "2": { ...blank, comment: "Ben" } };
    expect(discardSavedDraft(drafts, "1", saved)).toEqual({ "2": drafts["2"] });

    const typedOn = { ...drafts, "1": { ...saved, comment: "Gut gelöst" } };
    expect(discardSavedDraft(typedOn, "1", saved)).toBe(typedOn);
    expect(discardSavedDraft(drafts, "3", saved)).toBe(drafts);
  });
});
