import { describe, expect, it } from "vitest";
import type { AiHintDraft } from "@oide/contracts";
import {
  BLANK_FEEDBACK_DRAFT,
  BLANK_HINT_REVIEW,
  changeDraft,
  discardSavedDraft,
  hasUnsavedHintText,
} from "./grading-drafts.js";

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

describe("reviews of AI hints", () => {
  const hints = [{ issueId: "7", title: null, body: "Leeres Feld?" } as AiHintDraft];
  const opened = { hints, title: "", body: "Leeres Feld?" };

  it("warns only about a text that was changed, not about ticks or an open editor", () => {
    expect(hasUnsavedHintText({ ticks: { "7": false }, editing: null })).toBe(false);
    expect(hasUnsavedHintText({ ticks: {}, editing: opened })).toBe(false);
    expect(hasUnsavedHintText({ ticks: {}, editing: { ...opened, body: "Länge 0?" } })).toBe(true);
    expect(hasUnsavedHintText({ ticks: {}, editing: { ...opened, title: "Tipp" } })).toBe(true);
  });

  it("keeps ticks and text per assignment and forgets a review that is over", () => {
    let reviews = changeDraft({}, BLANK_HINT_REVIEW, "1", () => ({ editing: opened }));
    reviews = changeDraft(reviews, BLANK_HINT_REVIEW, "2", () => ({ ticks: { "7": false } }));
    expect(reviews["1"]).toEqual({ ticks: {}, editing: opened });
    reviews = changeDraft(reviews, BLANK_HINT_REVIEW, "1", () => ({ editing: null }));
    expect(Object.keys(reviews)).toEqual(["2"]);
  });
});
