import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import { CloseIcon, HandIcon } from "@oide/ui";
import { usePolling } from "../use-polling.js";
import {
  HelpHand,
  LOWERED_HAND,
  type HelpDraft,
  type HelpHandOptions,
  type HelpHandStatus,
  type HelpTopicTag,
} from "./help-hand.js";

const HELP_TOPICS: readonly { readonly id: HelpTopicTag; readonly label: string }[] = [
  { id: "syntax", label: "Syntax" },
  { id: "logic", label: "Logik" },
  { id: "pointers", label: "Zeiger" },
  { id: "sql", label: "SQL" },
  { id: "understanding", label: "Verständnis" },
  { id: "other", label: "Sonstiges" },
];

export const HELP_HAND_LABELS_DE: Readonly<Record<HelpHandStatus, string>> = {
  lowered: "Hand heben",
  unsent: "Nicht gesendet",
  open: "Hand gehoben",
  claimed: "Hilfe kommt",
};

export interface UseHelpHandOptions {
  readonly apiFetch: HelpHandOptions["apiFetch"];
  /** Null while nobody is signed in. */
  readonly userId: string | null;
  /** Null without a course: nobody would see the hand. */
  readonly courseId: string | null;
  /** The open workspace, if it belongs to the course. */
  readonly workspaceId: string | null;
}

export function useHelpHand({ apiFetch, userId, courseId, workspaceId }: UseHelpHandOptions) {
  // By course: a request keeps going to its own one while another is open. Another account starts
  // with new hands, so that nobody finds the text of the person before.
  const hands = useMemo(() => new Map<string, HelpHand>(), [userId]);
  useEffect(() => () => hands.forEach((hand) => hand.dispose()), [hands]);
  const [, setChangeCount] = useState<number>(0);
  const [isBusy, setBusy] = useState<boolean>(false);

  const hand = useMemo(() => {
    if (userId === null || courseId === null) {
      return null;
    }
    const known = hands.get(courseId);
    if (known !== undefined) {
      return known;
    }
    const created = new HelpHand({
      courseId,
      apiFetch,
      onChange: () => setChangeCount((count) => count + 1),
    });
    hands.set(courseId, created);
    return created;
  }, [apiFetch, courseId, hands, userId]);
  const { status, messageDe, draft } = hand?.state ?? LOWERED_HAND;

  const sync = useCallback(async () => hand?.sync(), [hand]);
  useEffect(() => void sync(), [sync]);

  const syncAll = useCallback(async () => {
    await Promise.all(
      [...hands.values()].filter((item) => item.needsSync).map((item) => item.sync()),
    );
  }, [hands]);
  usePolling(syncAll, [...hands.values()].some((item) => item.needsSync));

  const act = async (action: (hand: HelpHand) => Promise<void>) => {
    if (hand === null) {
      return;
    }
    setBusy(true);
    await action(hand).finally(() => setBusy(false));
  };
  const trimmedNote = draft.note.trim();
  return {
    status,
    messageDe:
      userId === null
        ? "Melde dich an, damit deine Lehrkraft deine Meldung sieht."
        : courseId === null
          ? "Du bist noch in keinem Kurs. Deshalb kann niemand deine Meldung sehen."
          : messageDe,
    hasHand: hand !== null,
    isBusy,
    draft,
    setDraft: (change: Partial<HelpDraft>) => hand?.setDraft(change),
    sync,
    raise: () =>
      act((item) =>
        item.raise({
          topicTag: draft.topicTag,
          ...(trimmedNote.length > 0 ? { note: trimmedNote } : {}),
          ...(workspaceId !== null ? { workspaceId } : {}),
        }),
      ),
    lower: () => act((item) => item.lower()),
  };
}

export interface HelpHandPanelProps {
  readonly help: ReturnType<typeof useHelpHand>;
  readonly onClose: () => void;
}

export function HelpHandPanel({ help, onClose }: HelpHandPanelProps) {
  const { sync } = help;
  // The hand may have been raised or lowered in another tab.
  useEffect(() => void sync(), [sync]);
  const isRaised = help.status !== "lowered";
  return (
    <div
      role="region"
      aria-label="Ruhig Hand heben"
      style={{
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        gap: "8px",
        padding: "8px 12px",
        borderBottom: "1px solid var(--oide-border)",
        background: isRaised ? "var(--oide-warning-soft)" : "var(--oide-surface-raised)",
      }}
    >
      <strong
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: "6px",
          fontSize: "13px",
        }}
      >
        <HandIcon size={15} />
        <span>Ruhige Live-Hilfe</span>
      </strong>
      <label style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
        <span class="oide-sr-only">Thema der Frage</span>
        <select
          aria-label="Thema der Frage"
          class="oide-select"
          value={help.draft.topicTag}
          disabled={!help.hasHand}
          onChange={(e) => help.setDraft({ topicTag: e.currentTarget.value as HelpTopicTag })}
        >
          {HELP_TOPICS.map((t) => (
            <option key={t.id} value={t.id}>
              {t.label}
            </option>
          ))}
        </select>
      </label>
      <input
        type="text"
        maxLength={200}
        aria-label="Kurze Notiz (optional)"
        placeholder="Optional: kurze Stichworte (max. 200 Zeichen)"
        value={help.draft.note}
        disabled={!help.hasHand}
        onInput={(e) => help.setDraft({ note: e.currentTarget.value })}
        style={{
          flex: "1 1 180px",
          height: "32px",
          padding: "0 10px",
          borderRadius: "8px",
          border: "1px solid var(--oide-border)",
          background: "var(--oide-surface)",
          color: "var(--oide-fg)",
          fontSize: "13px",
        }}
      />
      <button
        type="button"
        class="oide-btn oide-btn--primary oide-btn--compact"
        disabled={!help.hasHand || help.isBusy}
        onClick={() => void help.raise()}
      >
        {isRaised ? "Aktualisieren" : "Hand heben"}
      </button>
      {isRaised ? (
        <button
          type="button"
          class="oide-btn oide-btn--compact"
          disabled={help.isBusy}
          onClick={() => void help.lower()}
        >
          Erledigt
        </button>
      ) : null}
      <button
        type="button"
        class="oide-btn oide-btn--ghost oide-btn--compact oide-btn--icon"
        aria-label="Hilfeleiste schließen"
        onClick={onClose}
      >
        <CloseIcon size={14} />
      </button>
      {help.messageDe !== null ? (
        <span role="status" style={{ fontSize: "12.5px", fontWeight: 500 }}>
          {help.messageDe}
        </span>
      ) : null}
    </div>
  );
}
