import { useEffect, useRef, useState } from "preact/hooks";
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
  apiFetch,
}: AiDraftsPanelProps) {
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
      {selectedAssignmentId.length === 0 ? (
        <div class="oide-ctrl-empty">Wähle eine Aufgabe, um ihre KI-Entwürfe zu sehen.</div>
      ) : (
        // Another assignment starts afresh: no late answer may show up there.
        <AiDraftsReview
          key={selectedAssignmentId}
          assignmentId={selectedAssignmentId}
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

interface Editing {
  readonly hints: readonly AiHintDraft[];
  readonly title: string;
  readonly body: string;
}

const DECISION_DONE_DE: Readonly<Record<Decision, string>> = {
  release: "freigegeben",
  reject: "verworfen",
  reopen: "wieder als Entwurf",
};

function AiDraftsReview({
  assignmentId,
  apiFetch,
}: {
  readonly assignmentId: string;
  readonly apiFetch: ApiFetch;
}) {
  const [data, setData] = useState<AiDraftsResponse | null>(null);
  const [message, setMessage] = useState<Message | null>(null);
  const [busy, setBusy] = useState<boolean>(false);
  /** Only what differs from `isTickedAtFirst`. */
  const [ticks, setTicks] = useState<Readonly<Record<string, boolean>>>({});
  const [editing, setEditing] = useState<Editing | null>(null);
  const messageRef = useRef<HTMLDivElement | null>(null);
  const url = `${OIDE_API_PREFIX}/assignments/${encodeURIComponent(assignmentId)}/ai-drafts`;

  /** Returns the new state of all hints, or `null` after a failure, which is on display then. */
  const send = async (path: string, init?: RequestInit): Promise<AiDraftsResponse | null> => {
    setBusy(true);
    try {
      const res = await apiFetch(path, init);
      if (!res.ok) {
        const error = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
        if (error.code === "drafts_changed") {
          const fresh = await apiFetch(url);
          if (fresh.ok) {
            setData((await fresh.json()) as AiDraftsResponse);
          }
        }
        setMessage({
          text: error.message ?? `Der Server hat abgelehnt (HTTP ${res.status}).`,
          failed: true,
        });
        return null;
      }
      const next = (await res.json()) as AiDraftsResponse;
      setData(next);
      return next;
    } catch {
      setMessage({ text: "Der Server ist gerade nicht erreichbar.", failed: true });
      return null;
    } finally {
      setBusy(false);
    }
  };

  const load = async () => {
    setMessage(null);
    await send(url);
  };
  useEffect(() => {
    void load();
    // The component is mounted anew for every assignment.
  }, []);

  // The buttons just used are often gone; keyboard and screen reader users go on from here.
  useEffect(() => {
    if (message !== null) {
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
      setTicks((current) =>
        Object.fromEntries(
          Object.entries(current).filter(([id]) => !hints.some(({ issueId }) => issueId === id)),
        ),
      );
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
      setEditing(null); // Undoing an earlier change leaves a text begun since then alone.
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

  const openEditor = (hints: readonly AiHintDraft[]) =>
    setEditing({ hints, title: hints[0]!.title ?? "", body: hints[0]!.body });

  const allHints = data?.groups.flatMap(({ hints }) => hints) ?? [];
  // As they are now: somebody else may have decided or replaced some since the editor was opened.
  const edited =
    editing === null
      ? []
      : allHints.filter((hint) => hint.state === "open" && isSameHint(editing.hints, hint));

  const renderEditor = ({ hints, title, body }: Editing) => (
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
            onChange={(e) =>
              setTicks({ ...ticks, [hint.issueId]: e.currentTarget.checked })
            }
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
              : ""
            : `${countHints(allHints.filter(({ state }) => state === "open").length)} zu prüfen`}
        </p>
        <button
          type="button"
          class="oide-btn oide-ctrl-touch-btn"
          disabled={busy}
          onClick={() => void load()}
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

      {editing !== null && edited.length === 0 ? (
        <section
          class="oide-ctrl-ai-editor"
          aria-label="Nicht gespeicherter Text"
          ref={bringIntoView}
        >
          <p class="oide-ctrl-subtitle">
            Dein Text wurde nicht gespeichert, denn der Hinweis ist kein offener Entwurf mehr. Du
            kannst den Text hier kopieren.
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

function focusOnce(element: HTMLElement | null): void {
  element?.focus();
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
