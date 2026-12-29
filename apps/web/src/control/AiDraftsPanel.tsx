import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import {
  OIDE_API_PREFIX,
  type AiDraftsDecisionRequest,
  type AiDraftsEditRequest,
  type AiDraftsResponse,
  type AiHintDraft,
  type AiHintGroup,
  type AiHintState,
  type AssignmentSummary,
  type CourseSummary,
} from "@oide/contracts";
import { CheckIcon, HistoryIcon, SafeMarkdown, TrashIcon } from "@oide/ui";
import {
  BLANK_HINT_REVIEW,
  hasUnsavedHintText,
  type HintDesk,
  type HintTextDraft,
} from "./grading-drafts.js";
import { useLoaded } from "./use-loaded.js";
import {
  countHints,
  describePlace,
  HINT_CATEGORY_LABELS_DE,
  isTickedAtFirst,
} from "../ai-hint-helpers.js";
import { getAssignmentOptionLabel } from "./assignment-editor-helpers.js";

type ApiFetch = (path: string, init?: RequestInit) => Promise<Response>;
type Decision = AiDraftsDecisionRequest["action"];

export interface AiDraftsPanelProps {
  readonly courses: readonly CourseSummary[];
  readonly selectedCourseId: string;
  readonly onSelectCourse: (courseId: string) => void;
  readonly assignments: readonly AssignmentSummary[];
  readonly selectedAssignmentId: string;
  readonly onSelectAssignment: (assignmentId: string) => void;
  /** Kept above, so that nothing begun gets lost here. */
  readonly desk: HintDesk;
  readonly sessionExpired: boolean;
  readonly apiFetch: ApiFetch;
}

/** Where teachers review what an AI wrote about the submissions of an assignment. */
export function AiDraftsPanel({
  courses,
  selectedCourseId,
  onSelectCourse,
  assignments,
  selectedAssignmentId,
  onSelectAssignment,
  desk,
  sessionExpired,
  apiFetch,
}: AiDraftsPanelProps) {
  const unsavedElsewhere = Object.keys(desk.drafts).filter(
    (id) => id !== selectedAssignmentId && hasUnsavedHintText(desk.drafts[id]!),
  );
  const unsavedHere = assignments.filter(({ id }) => unsavedElsewhere.includes(id));
  const otherCount = unsavedElsewhere.length - unsavedHere.length;
  return (
    <section class="oide-ctrl-section" aria-label="KI-Entwürfe">
      <div class="oide-ctrl-section-header">
        <div>
          <h2 class="oide-ctrl-heading">KI-Entwürfe</h2>
          <p class="oide-ctrl-subtitle">
            Lernende sehen einen Hinweis erst, wenn du ihn freigibst. Er ist dann als KI-Hinweis
            gekennzeichnet.
          </p>
        </div>
        <div class="oide-ctrl-toolbar">
          <select
            aria-label="Kurs für KI-Entwürfe"
            class="oide-select oide-ctrl-select oide-ctrl-touch-select"
            value={selectedCourseId}
            onChange={(e) => onSelectCourse(e.currentTarget.value)}
          >
            {courses.map((c) => (
              <option key={c.id} value={c.id}>
                {c.title}
              </option>
            ))}
          </select>
          <select
            aria-label="Aufgabe für KI-Entwürfe"
            class="oide-select oide-ctrl-select oide-ctrl-touch-select"
            value={selectedAssignmentId}
            disabled={assignments.length === 0}
            onChange={(e) => onSelectAssignment(e.currentTarget.value)}
          >
            {selectedAssignmentId.length === 0 ? <option value="">Aufgabe wählen…</option> : null}
            {assignments.map((a) => (
              <option key={a.id} value={a.id}>
                {getAssignmentOptionLabel(a)}
              </option>
            ))}
          </select>
        </div>
      </div>
      {unsavedElsewhere.length > 0 ? (
        <div role="group" aria-label="Nicht gespeicherte Texte" class="oide-ctrl-row">
          <span class="oide-ctrl-subtitle">Nicht gespeichert:</span>
          {unsavedHere.map((a) => (
            <button
              key={a.id}
              type="button"
              class="oide-btn oide-ctrl-touch-btn"
              onClick={() => onSelectAssignment(a.id)}
            >
              {a.title}
            </button>
          ))}
          {otherCount > 0 ? (
            <span class="oide-ctrl-subtitle">{otherCount} in anderen Kursen</span>
          ) : null}
        </div>
      ) : null}
      {selectedAssignmentId.length === 0 ? (
        <div class="oide-ctrl-empty">Wähle eine Aufgabe, um ihre KI-Entwürfe zu sehen.</div>
      ) : (
        // Another assignment starts afresh: no late answer may show up there.
        <AiDraftsReview
          key={selectedAssignmentId}
          assignmentId={selectedAssignmentId}
          desk={desk}
          sessionExpired={sessionExpired}
          apiFetch={apiFetch}
        />
      )}
    </section>
  );
}

interface Message {
  readonly text: string;
  readonly failed: boolean;
  readonly undo?: () => void;
}

const DECISION_DONE_DE: Readonly<Record<Decision, string>> = {
  release: "freigegeben",
  reject: "verworfen",
  reopen: "wieder als Entwurf",
};

function AiDraftsReview({
  assignmentId,
  desk: { drafts, change, loaded, setLoaded },
  sessionExpired,
  apiFetch,
}: {
  readonly assignmentId: string;
  readonly desk: HintDesk;
  readonly sessionExpired: boolean;
  readonly apiFetch: ApiFetch;
}) {
  const { ticks, editing } = drafts[assignmentId] ?? BLANK_HINT_REVIEW;
  const [message, setMessage] = useState<Message | null>(null);
  const [saving, setSaving] = useState<boolean>(false);
  const messageRef = useRef<HTMLDivElement | null>(null);
  /** Only a button moves the focus into the editor, not coming back to an open one. */
  const editorWantsFocusRef = useRef<boolean>(false);
  const url = `${OIDE_API_PREFIX}/assignments/${encodeURIComponent(assignmentId)}/ai-drafts`;
  const setEditing = (next: HintTextDraft | null) => change(assignmentId, () => ({ editing: next }));

  const showError = useCallback(
    (text: string | null) => setMessage(text !== null ? { text, failed: true } : null),
    [],
  );
  const { data, loading, reload, refresh } = useLoaded({
    loaded,
    setLoaded,
    apiFetch,
    url,
    sessionExpired,
    failureDe: "KI-Entwürfe konnten nicht geladen werden",
    onError: showError,
  });
  const busy = saving || loading;

  /** Returns the new state of all hints, or `null` after a failure, which is on display then. */
  const send = async (path: string, init: RequestInit): Promise<AiDraftsResponse | null> => {
    setSaving(true);
    try {
      const res = await apiFetch(path, init);
      if (!res.ok) {
        const error = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
        if (error.code === "drafts_changed") {
          await refresh();
        }
        setMessage({
          text:
            res.status === 401
              ? "Nicht gespeichert, weil deine Anmeldung abgelaufen ist."
              : (error.message ?? `Der Server hat abgelehnt (HTTP ${res.status}).`),
          failed: true,
        });
        return null;
      }
      const next = (await res.json()) as AiDraftsResponse;
      // The answer may come when another assignment is open. Its hints stay on display.
      setLoaded((current) =>
        current === null || current.url === url ? { url, data: next } : current,
      );
      return next;
    } catch {
      setMessage({ text: "Der Server ist gerade nicht erreichbar.", failed: true });
      return null;
    } finally {
      setSaving(false);
    }
  };

  // The buttons just used are often gone; keyboard and screen reader users go on from here. Whoever
  // goes on typing meanwhile only hears the message.
  useEffect(() => {
    const isTyping =
      document.activeElement?.matches(".oide-ctrl-ai-editor :is(input, textarea)") === true;
    if (message !== null && !isTyping) {
      messageRef.current?.focus({ preventScroll: true });
    }
  }, [message]);

  const decide = async (action: Decision, hints: readonly AiHintDraft[]) => {
    const next = await send(`${url}/decisions`, {
      method: "POST",
      body: JSON.stringify({
        action,
        hints: hints.map(({ issueId, updatedAt }) => ({ issueId, updatedAt })),
      } satisfies AiDraftsDecisionRequest),
    });
    if (next !== null) {
      // Taken back, a hint has to be ticked anew: it may have been released by mistake.
      change(assignmentId, (current) => ({
        ticks: Object.fromEntries(
          Object.entries(current.ticks).filter(
            ([id]) => !hints.some(({ issueId }) => issueId === id),
          ),
        ),
      }));
      setMessage({
        text: `${countHints(hints.length)} ${DECISION_DONE_DE[action]}.`,
        failed: false,
        ...(action !== "reopen"
          ? { undo: () => void decide("reopen", findAgain(next, hints)) }
          : {}),
      });
    }
  };

  const saveTexts = async (changed: AiDraftsEditRequest["hints"], before?: readonly AiHintDraft[]) => {
    const next = await send(url, {
      method: "PATCH",
      body: JSON.stringify({ hints: changed } satisfies AiDraftsEditRequest),
    });
    if (next === null) {
      return;
    }
    if (before !== undefined) {
      // Undoing an earlier change leaves a text begun since then alone, and so does saving with
      // what was typed meanwhile.
      const saved = changed[0]!;
      change(assignmentId, ({ editing: now }) =>
        now !== null && now.title === saved.title && now.body === saved.body
          ? { editing: null }
          : {},
      );
    }
    setMessage({
      text:
        before !== undefined
          ? `Text von ${countHints(changed.length)} geändert.`
          : "Der frühere Text ist wieder da.",
      failed: false,
      ...(before !== undefined
        ? {
            undo: () => {
              const versions = new Map(
                findAgain(next, before).map(({ issueId, updatedAt }) => [issueId, updatedAt]),
              );
              void saveTexts(
                before.map(({ issueId, updatedAt, title, body }) => ({
                  issueId,
                  updatedAt: versions.get(issueId) ?? updatedAt,
                  title: title ?? "",
                  body,
                })),
              );
            },
          }
        : {}),
    });
  };

  const isTicked = (hint: AiHintDraft) => ticks[hint.issueId] ?? isTickedAtFirst(hint);

  const openEditor = (hints: readonly AiHintDraft[]) => {
    editorWantsFocusRef.current = true;
    setEditing({ hints, title: hints[0]!.title ?? "", body: hints[0]!.body });
  };
  const focusOnce = useCallback((element: HTMLElement | null) => {
    if (element !== null && editorWantsFocusRef.current) {
      editorWantsFocusRef.current = false;
      element.focus();
    }
  }, []);

  const allHints = data?.groups.flatMap(({ hints }) => hints) ?? [];
  // As they are now: somebody else may have decided or replaced some since the editor was opened.
  const edited =
    editing === null
      ? []
      : allHints.filter((hint) => hint.state === "open" && isSameHint(editing.hints, hint));

  const renderEditor = ({ hints, title, body }: HintTextDraft) => (
    <form
      class="oide-ctrl-ai-editor"
      aria-label="Text ändern"
      onSubmit={(event) => {
        event.preventDefault();
        void saveTexts(
          edited.map(({ issueId, updatedAt }) => ({ issueId, updatedAt, title, body })),
          edited,
        );
      }}
    >
      {hints.length > 1 ? (
        <p class="oide-ctrl-subtitle">Der Text gilt für {countHints(edited.length)}.</p>
      ) : null}
      <label class="oide-ctrl-field">
        <span class="oide-ctrl-field-label">Überschrift (optional)</span>
        <input
          type="text"
          class="oide-ctrl-input"
          maxLength={200}
          value={title}
          ref={focusOnce}
          onInput={(e) => setEditing({ hints, title: e.currentTarget.value, body })}
        />
      </label>
      <label class="oide-ctrl-field">
        <span class="oide-ctrl-field-label">Hinweis</span>
        <textarea
          rows={5}
          class="oide-ctrl-textarea"
          maxLength={8000}
          value={body}
          onInput={(e) => setEditing({ hints, title, body: e.currentTarget.value })}
        />
      </label>
      <div class="oide-ctrl-action-row">
        <button
          type="submit"
          class="oide-btn oide-btn--primary oide-ctrl-touch-btn"
          disabled={busy || body.trim().length === 0}
        >
          Text speichern
        </button>
        <button type="button" class="oide-btn oide-ctrl-touch-btn" onClick={() => setEditing(null)}>
          Abbrechen
        </button>
      </div>
    </form>
  );

  const renderDraft = (hint: AiHintDraft, isGroupEdited: boolean) => (
    <li key={hint.issueId} class="oide-ctrl-ai-hint">
      <div class="oide-ctrl-row">
        <label class="oide-checkbox oide-ctrl-ai-tick">
          <input
            type="checkbox"
            checked={isTicked(hint)}
            disabled={isGroupEdited}
            onChange={(e) => {
              const { checked } = e.currentTarget;
              change(assignmentId, (now) => ({ ticks: { ...now.ticks, [hint.issueId]: checked } }));
            }}
          />
          <span>{hint.studentLabel}</span>
        </label>
        <span class="oide-ctrl-badge">{HINT_CATEGORY_LABELS_DE[hint.category]}</span>
        {hint.teacherOnly ? (
          <span class="oide-ctrl-badge oide-ctrl-badge--accent">Notiz für dich</span>
        ) : null}
        {hint.stale === true ? (
          <span class="oide-ctrl-badge oide-ctrl-badge--warning">Datei inzwischen geändert</span>
        ) : null}
      </div>
      <p class="oide-ctrl-subtitle">{describePlace(hint)}</p>
      {hint.code !== null ? <HintCode hint={hint} code={hint.code} /> : null}
      <div>
        {hint.title !== null ? <strong>{hint.title}</strong> : null}
        <SafeMarkdown markdown={hint.body} />
      </div>
      {editing?.hints.length === 1 && editing.hints[0]!.issueId === hint.issueId ? (
        renderEditor(editing)
      ) : (
        <div>
          <button
            type="button"
            class="oide-btn oide-ctrl-touch-btn"
            aria-label={`Text für ${hint.studentLabel} ändern`}
            disabled={busy || editing !== null}
            onClick={() => openEditor([hint])}
          >
            Text ändern
          </button>
        </div>
      )}
    </li>
  );

  const renderGroup = (group: AiHintGroup) => {
    const drafts = group.hints.filter(({ state }) => state === "open");
    if (drafts.length === 0) {
      return null;
    }
    const ticked = drafts.filter(isTicked);
    const label = group.label ?? "Einzelne Hinweise";
    const isEdited = drafts.some((draft) => isSameHint(edited, draft));
    return (
      <section key={group.clusterKey ?? ""} class="oide-ctrl-card" aria-label={label}>
        <div class="oide-ctrl-row" style={{ justifyContent: "space-between" }}>
          <h3 class="oide-ctrl-subheading">{label}</h3>
          <span class="oide-ctrl-badge">{countHints(drafts.length)}</span>
        </div>
        <ul class="oide-ctrl-list">{drafts.map((hint) => renderDraft(hint, isEdited))}</ul>
        {/* An agent may have moved some of the hints to another group: still one editor. */}
        {editing !== null && editing.hints.length > 1 && drafts.includes(edited[0]!)
          ? renderEditor(editing)
          : null}
        {isEdited ? (
          <p class="oide-ctrl-subtitle">
            Speichere den geänderten Text oder brich ab, bevor du Hinweise freigibst oder verwirfst.
          </p>
        ) : null}
        <div class="oide-ctrl-action-row">
          <button
            type="button"
            class="oide-btn oide-btn--primary oide-ctrl-touch-btn"
            disabled={busy || isEdited || ticked.length === 0 || data?.examLocked === true}
            onClick={() => void decide("release", ticked)}
          >
            <CheckIcon size={15} />
            <span>{countHints(ticked.length)} freigeben</span>
          </button>
          <button
            type="button"
            class="oide-btn oide-ctrl-touch-btn"
            disabled={busy || isEdited || ticked.length === 0}
            onClick={() => void decide("reject", ticked)}
          >
            <TrashIcon size={15} />
            <span>{countHints(ticked.length)} verwerfen</span>
          </button>
          {ticked.length > 1 ? (
            <button
              type="button"
              class="oide-btn oide-ctrl-touch-btn"
              disabled={busy || editing !== null}
              onClick={() => openEditor(ticked)}
            >
              Gemeinsamen Text schreiben
            </button>
          ) : null}
        </div>
      </section>
    );
  };

  const renderHandled = (state: Exclude<AiHintState, "open">, title: string, action: string) => {
    const hints = allHints.filter((hint) => hint.state === state);
    return hints.length === 0 ? null : (
      <details class="oide-ctrl-details">
        <summary class="oide-ctrl-details-summary">
          {title} ({hints.length})
        </summary>
        <ul class="oide-ctrl-list" style={{ marginTop: "10px" }}>
          {hints.map((hint) => (
            <li key={hint.issueId} class="oide-ctrl-list-item">
              <div style={{ flex: "1 1 260px", minWidth: 0 }}>
                <strong>{hint.studentLabel}</strong>
                <p class="oide-ctrl-subtitle">{describePlace(hint)}</p>
                {hint.title !== null ? <strong>{hint.title}</strong> : null}
                <SafeMarkdown markdown={hint.body} />
              </div>
              <button
                type="button"
                class="oide-btn oide-ctrl-touch-btn"
                aria-label={`Hinweis für ${hint.studentLabel} ${action.toLowerCase()}`}
                disabled={busy}
                onClick={() => void decide("reopen", [hint])}
              >
                {action}
              </button>
            </li>
          ))}
        </ul>
      </details>
    );
  };

  return (
    <>
      <div class="oide-ctrl-row" style={{ justifyContent: "space-between" }}>
        <p class="oide-ctrl-subtitle">
          {data === null
            ? busy
              ? "KI-Entwürfe werden geladen…"
              : sessionExpired
                ? "Die KI-Entwürfe erscheinen wieder, sobald du angemeldet bist."
                : ""
            : `${countHints(allHints.filter(({ state }) => state === "open").length)} zu prüfen`}
        </p>
        <button
          type="button"
          class="oide-btn oide-ctrl-touch-btn"
          disabled={busy}
          onClick={() => void reload()}
        >
          <HistoryIcon size={14} />
          <span>Aktualisieren</span>
        </button>
      </div>

      {message !== null ? (
        <div
          ref={messageRef}
          tabIndex={-1}
          role={message.failed ? "alert" : "status"}
          class={`oide-ctrl-banner oide-ctrl-ai-message oide-ctrl-banner--${message.failed ? "error" : "success"}`}
        >
          <span>{message.text}</span>
          {message.undo !== undefined ? (
            <button
              type="button"
              class="oide-btn oide-ctrl-touch-btn"
              disabled={busy}
              onClick={message.undo}
            >
              Rückgängig
            </button>
          ) : null}
        </div>
      ) : null}

      {editing !== null && edited.length === 0 &&
      // Not while the hints are still on their way.
      (data !== null || sessionExpired || message?.failed === true) ? (
        <section
          class="oide-ctrl-ai-editor"
          aria-label="Nicht gespeicherter Text"
          ref={bringIntoView}
        >
          <p class="oide-ctrl-subtitle">
            {data !== null
              ? "Dein Text wurde nicht gespeichert, denn der Hinweis ist kein offener Entwurf mehr."
              : "Dein Text ist noch nicht gespeichert, und die KI-Entwürfe sind gerade nicht geladen."}{" "}
            Du kannst den Text hier kopieren.
          </p>
          {editing.title.length > 0 ? (
            <label class="oide-ctrl-field">
              <span class="oide-ctrl-field-label">Überschrift</span>
              <input type="text" class="oide-ctrl-input" readOnly value={editing.title} />
            </label>
          ) : null}
          <label class="oide-ctrl-field">
            <span class="oide-ctrl-field-label">Hinweis</span>
            <textarea rows={5} class="oide-ctrl-textarea" readOnly value={editing.body} />
          </label>
          <div class="oide-ctrl-action-row">
            <button
              type="button"
              class="oide-btn oide-ctrl-touch-btn"
              onClick={() => setEditing(null)}
            >
              Text verwerfen
            </button>
          </div>
        </section>
      ) : null}

      {data?.examLocked === true ? (
        <div class="oide-ctrl-banner oide-ctrl-banner--warning">
          Die Aufgabe gehört zu einer Prüfung, die noch nicht abgeschlossen ist. Bis dahin lässt sich
          nichts freigeben, und Lernende sehen auch schon freigegebene Hinweise nicht.
        </div>
      ) : null}

      {data !== null && allHints.length === 0 ? (
        <div class="oide-ctrl-empty">Zu dieser Aufgabe gibt es keine KI-Entwürfe.</div>
      ) : null}
      {data?.groups.map(renderGroup)}
      {renderHandled("released", "Freigegeben", "Zurückziehen")}
      {renderHandled("rejected", "Verworfen", "Wiederherstellen")}
    </>
  );
}

/** Not to the top: the message stays there. */
function bringIntoView(element: HTMLElement | null): void {
  element?.scrollIntoView({ block: "center" });
}

function isSameHint(hints: readonly AiHintDraft[], { issueId }: AiHintDraft): boolean {
  return hints.some((hint) => hint.issueId === issueId);
}

/** The same hints with the versions they have now; those that are gone are left out. */
function findAgain(data: AiDraftsResponse, hints: readonly AiHintDraft[]): readonly AiHintDraft[] {
  return data.groups
    .flatMap((group) => group.hints)
    .filter((candidate) => isSameHint(hints, candidate));
}

function HintCode({
  hint,
  code,
}: {
  readonly hint: AiHintDraft;
  readonly code: NonNullable<AiHintDraft["code"]>;
}) {
  return (
    <pre class="oide-ctrl-code" aria-label={`Code von ${hint.studentLabel}`} tabIndex={0}>
      {code.lines.map((line, index) => {
        const lineNumber = code.firstLine + index;
        const isMeant = lineNumber >= hint.startLine! && lineNumber <= hint.endLine!;
        return (
          <div
            key={lineNumber}
            class={`oide-ctrl-code-line${isMeant ? " oide-ctrl-code-line--meant" : ""}`}
          >
            <span class="oide-ctrl-code-ln">{lineNumber}</span>
            <span>{line}</span>
          </div>
        );
      })}
    </pre>
  );
}
