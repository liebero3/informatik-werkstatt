import { useCallback, useLayoutEffect, useMemo, useState } from "preact/hooks";
import { ORAL_EXAM_DEFAULT_SECONDS, type OralRubricLevel } from "./oral-exam-helpers.js";
import type { SubmissionItem } from "./SpeedGraderPanel.js";

export interface FeedbackDraft {
  readonly comment: string;
  readonly scoreText: string;
  readonly reviewStatus: "reviewed" | "needs_revision";
}

export interface OralExamDraft {
  readonly rubric: OralRubricLevel;
  readonly checkedQuestionIds: readonly string[];
  readonly notes: string;
  readonly remainingSeconds: number;
}

export const BLANK_FEEDBACK_DRAFT: FeedbackDraft = {
  comment: "",
  scoreText: "",
  reviewStatus: "reviewed",
};

export const BLANK_ORAL_EXAM_DRAFT: OralExamDraft = {
  rubric: "secure",
  checkedQuestionIds: [],
  notes: "",
  remainingSeconds: ORAL_EXAM_DEFAULT_SECONDS,
};

/** What was typed but not saved yet, by workspace id. A blank draft is never kept. */
export type Drafts<D> = Readonly<Record<string, D>>;

export function changeDraft<D extends object>(
  drafts: Drafts<D>,
  blank: D,
  workspaceId: string,
  change: (draft: D) => Partial<D>,
): Drafts<D> {
  const draft = drafts[workspaceId] ?? blank;
  const next = { ...draft, ...change(draft) };
  const { [workspaceId]: _previous, ...others } = drafts;
  return JSON.stringify(next) === JSON.stringify(blank)
    ? others
    : { ...others, [workspaceId]: next };
}

/** Removes a draft after saving, unless one of the saved values was changed since then. */
export function discardSavedDraft<D extends object>(
  drafts: Drafts<D>,
  workspaceId: string,
  saved: Partial<D>,
): Drafts<D> {
  const draft = drafts[workspaceId];
  if (
    draft === undefined ||
    (Object.keys(saved) as (keyof D)[]).some((key) => draft[key] !== saved[key])
  ) {
    return drafts;
  }
  const { [workspaceId]: _saved, ...others } = drafts;
  return others;
}

/** A list of submissions and the address it was loaded from. */
export interface LoadedSubmissions {
  readonly url: string;
  readonly list: readonly SubmissionItem[];
}

/** Selection, drafts and last loaded list of one grading panel. */
export interface GradingDesk<D> {
  readonly selectedWorkspaceId: string;
  readonly select: (workspaceId: string) => void;
  /** Kept here as well, so that the drafts can still be read when nothing can be loaded. */
  readonly loaded: LoadedSubmissions | null;
  readonly setLoaded: (loaded: LoadedSubmissions) => void;
  readonly drafts: Drafts<D>;
  readonly change: (workspaceId: string, change: (draft: D) => Partial<D>) => void;
  readonly discardSaved: (workspaceId: string, saved: Partial<D>) => void;
}

function useGradingDesk<D extends object>(blank: D) {
  const [selectedWorkspaceId, select] = useState<string>("");
  const [loaded, setLoaded] = useState<LoadedSubmissions | null>(null);
  const [drafts, setDrafts] = useState<Drafts<D>>({});
  const change = useCallback<GradingDesk<D>["change"]>(
    (workspaceId, changeOne) =>
      setDrafts((prev) => changeDraft(prev, blank, workspaceId, changeOne)),
    [blank],
  );
  const discardSaved = useCallback<GradingDesk<D>["discardSaved"]>(
    (workspaceId, saved) => setDrafts((prev) => discardSavedDraft(prev, workspaceId, saved)),
    [],
  );
  const clear = useCallback(() => {
    select("");
    setLoaded(null);
    setDrafts({});
  }, []);
  return useMemo(
    () => ({
      selectedWorkspaceId,
      select,
      loaded,
      setLoaded,
      drafts,
      change,
      discardSaved,
      clear,
    }),
    [selectedWorkspaceId, loaded, drafts, change, discardSaved, clear],
  );
}

export interface GradingState {
  readonly feedback: GradingDesk<FeedbackDraft>;
  readonly oralExam: GradingDesk<OralExamDraft>;
  readonly blindMode: boolean;
  readonly setBlindMode: (blindMode: boolean) => void;
  readonly hasDrafts: boolean;
  readonly clear: () => void;
}

/**
 * Lives above the panels, so that switching tabs and signing in again lose nothing. In memory only:
 * the texts are about learners and must not outlive the page. Clear them when the account changes.
 */
export function useGradingState(): GradingState {
  const feedback = useGradingDesk(BLANK_FEEDBACK_DRAFT);
  const oralExam = useGradingDesk(BLANK_ORAL_EXAM_DRAFT);
  const [blindMode, setBlindMode] = useState<boolean>(false);
  const hasDrafts =
    Object.keys(feedback.drafts).length > 0 || Object.keys(oralExam.drafts).length > 0;

  const clear = useCallback(() => {
    feedback.clear();
    oralExam.clear();
    setBlindMode(false);
  }, [feedback.clear, oralExam.clear]);

  useLayoutEffect(() => {
    if (!hasDrafts) {
      return;
    }
    const onBeforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [hasDrafts]);

  return useMemo(
    () => ({ feedback, oralExam, blindMode, setBlindMode, hasDrafts, clear }),
    [feedback, oralExam, blindMode, hasDrafts, clear],
  );
}
