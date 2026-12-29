import { useCallback, useLayoutEffect, useState, type StateUpdater, type Dispatch } from "preact/hooks";
import type { AiDraftsResponse, AiHintDraft } from "@oide/contracts";
import { ORAL_EXAM_DEFAULT_SECONDS, type OralRubricLevel } from "./oral-exam-helpers.js";
import type { SubmissionItem } from "./SpeedGraderPanel.js";
import type { Loaded } from "./use-loaded.js";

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

/** A new text for one or several AI hints. */
export interface HintTextDraft {
  /** As they were when the editor was opened. */
  readonly hints: readonly AiHintDraft[];
  readonly title: string;
  readonly body: string;
}

/** What a teacher has begun with the AI hints of one assignment. */
export interface HintReview {
  /** By hint id: only what differs from `isTickedAtFirst`. */
  readonly ticks: Readonly<Record<string, boolean>>;
  readonly editing: HintTextDraft | null;
}

export const BLANK_HINT_REVIEW: HintReview = { ticks: {}, editing: null };

/** An editor that was only opened has nothing to lose, and ticks are no text. */
export function hasUnsavedHintText({ editing }: HintReview): boolean {
  return (
    editing !== null &&
    (editing.title !== (editing.hints[0]!.title ?? "") || editing.body !== editing.hints[0]!.body)
  );
}

/** What was begun but not saved yet, by workspace or assignment id. A blank draft is never kept. */
export type Drafts<D> = Readonly<Record<string, D>>;

export function changeDraft<D extends object>(
  drafts: Drafts<D>,
  blank: D,
  id: string,
  change: (draft: D) => Partial<D>,
): Drafts<D> {
  const draft = drafts[id] ?? blank;
  const next = { ...draft, ...change(draft) };
  const { [id]: _previous, ...others } = drafts;
  return JSON.stringify(next) === JSON.stringify(blank) ? others : { ...others, [id]: next };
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

export interface DraftBox<D> {
  readonly drafts: Drafts<D>;
  readonly change: (id: string, change: (draft: D) => Partial<D>) => void;
}

function useDrafts<D extends object>(blank: D) {
  const [drafts, setDrafts] = useState<Drafts<D>>({});
  const change = useCallback<DraftBox<D>["change"]>(
    (id, changeOne) => setDrafts((prev) => changeDraft(prev, blank, id, changeOne)),
    [blank],
  );
  return { drafts, setDrafts, change };
}

export type LoadedSubmissions = Loaded<readonly SubmissionItem[]>;

/** Selection, drafts and last loaded list of one grading panel. */
export interface GradingDesk<D> extends DraftBox<D> {
  readonly selectedWorkspaceId: string;
  readonly select: (workspaceId: string) => void;
  /** Kept here as well, so that the drafts can still be read when nothing can be loaded. */
  readonly loaded: LoadedSubmissions | null;
  readonly setLoaded: (loaded: LoadedSubmissions) => void;
  readonly discardSaved: (workspaceId: string, saved: Partial<D>) => void;
}

function useGradingDesk<D extends object>(blank: D): GradingDesk<D> {
  const [selectedWorkspaceId, select] = useState<string>("");
  const [loaded, setLoaded] = useState<LoadedSubmissions | null>(null);
  const { drafts, setDrafts, change } = useDrafts(blank);
  const discardSaved = useCallback<GradingDesk<D>["discardSaved"]>(
    (workspaceId, saved) => setDrafts((prev) => discardSavedDraft(prev, workspaceId, saved)),
    [setDrafts],
  );
  return { selectedWorkspaceId, select, loaded, setLoaded, drafts, change, discardSaved };
}

/** Reviews of AI hints by assignment id, and the last loaded hints of one assignment. */
export interface HintDesk extends DraftBox<HintReview> {
  readonly loaded: Loaded<AiDraftsResponse> | null;
  readonly setLoaded: Dispatch<StateUpdater<Loaded<AiDraftsResponse> | null>>;
}

export interface GradingState {
  readonly feedback: GradingDesk<FeedbackDraft>;
  readonly oralExam: GradingDesk<OralExamDraft>;
  readonly aiHints: HintDesk;
  readonly blindMode: boolean;
  readonly setBlindMode: (blindMode: boolean) => void;
  readonly hasDrafts: boolean;
}

/**
 * Lives above the panels, so that switching tabs and signing in again lose nothing. In memory only:
 * the texts are about learners and must not outlive the page or pass to another account.
 */
export function useGradingState(): GradingState {
  const feedback = useGradingDesk(BLANK_FEEDBACK_DRAFT);
  const oralExam = useGradingDesk(BLANK_ORAL_EXAM_DRAFT);
  const { drafts: hintReviews, change: changeHintReview } = useDrafts(BLANK_HINT_REVIEW);
  const [loadedHints, setLoadedHints] = useState<Loaded<AiDraftsResponse> | null>(null);
  const [blindMode, setBlindMode] = useState<boolean>(false);
  const hasDrafts =
    Object.keys(feedback.drafts).length > 0 ||
    Object.keys(oralExam.drafts).length > 0 ||
    Object.values(hintReviews).some(hasUnsavedHintText);

  useLayoutEffect(() => {
    if (!hasDrafts) {
      return;
    }
    const onBeforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [hasDrafts]);

  const aiHints: HintDesk = {
    drafts: hintReviews,
    change: changeHintReview,
    loaded: loadedHints,
    setLoaded: setLoadedHints,
  };
  return { feedback, oralExam, aiHints, blindMode, setBlindMode, hasDrafts };
}
