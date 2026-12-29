import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import {
  MAX_TASK_HINTS,
  OIDE_API_PREFIX,
  type AssignmentDetail,
  type AssignmentFileMode,
  type AssignmentStarterFile,
  type ModuleKind,
  type PedagogicalPreset,
  type TaskHint,
} from "@oide/contracts";
import {
  buildAssignmentChanges,
  createAssignmentForm,
  describeConflict,
  describeDeletion,
  describeExamEnd,
  describeFileMode,
  describeHints,
  describeLoadProblem,
  describeRequestProblem,
  describeStarterFiles,
  DISCARD_CHANGES_QUESTION,
  FILE_MODE_OPTIONS,
  isRequestTooLarge,
  listUnlockOptions,
  rebaseAssignmentForm,
  validateAssignmentChanges,
  type AssignmentForm,
} from "./assignment-editor-helpers.js";
import { MODULE_KIND_OPTIONS, PRESET_OPTIONS } from "./cockpit-nav-helpers.js";

export interface AssignmentEditorProps {
  readonly assignmentId: string;
  readonly apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  /** The course list has to be reloaded; `message` tells the teacher what happened. */
  readonly onChanged: (message: string) => void;
  /** Called before `onChanged` once the assignment is gone. */
  readonly onDeleted: () => void;
  readonly onClose: () => void;
  /** Tells whether leaving the editor now would lose input. */
  readonly onDirtyChange: (dirty: boolean) => void;
}

interface Problem {
  readonly message: string;
  readonly offer?: "archive" | "reload";
}

interface ErrorBody {
  readonly code?: string;
  readonly message?: string;
}

async function readErrorBody(res: Response): Promise<ErrorBody | null> {
  return (await res.json().catch(() => null)) as ErrorBody | null;
}

function toProblem(status: number, body: ErrorBody | null): Problem {
  return {
    message: describeRequestProblem(status, body),
    ...(body?.code === "assignment_changed" ? { offer: "reload" as const } : {}),
    ...(body?.code === "assignment_has_work" ? { offer: "archive" as const } : {}),
  };
}

const NETWORK_PROBLEM: Problem = {
  message: "Der Server ist gerade nicht erreichbar. Deine Eingaben stehen noch hier.",
};

/**
 * Edits one assignment: title, instructions, starter files, hints, due date, plus archive and delete.
 * What learners wrote is never changed from here; read-only files and hidden tests are.
 */
export function AssignmentEditor({
  assignmentId,
  apiFetch,
  onChanged,
  onDeleted,
  onClose,
  onDirtyChange,
}: AssignmentEditorProps) {
  const [detail, setDetail] = useState<AssignmentDetail | null>(null);
  const [form, setForm] = useState<AssignmentForm | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  /** Latest state on the server after somebody else changed the assignment meanwhile. */
  const [latest, setLatest] = useState<AssignmentDetail | null>(null);
  /** While loading, the form is not shown: the reply would replace whatever is typed meanwhile. */
  const [loading, setLoading] = useState<boolean>(true);
  const [busy, setBusy] = useState<boolean>(false);
  const headingRef = useRef<HTMLHeadingElement | null>(null);

  const url = `${OIDE_API_PREFIX}/assignments/${encodeURIComponent(assignmentId)}`;

  const load = useCallback(async () => {
    setLoading(true);
    setProblem(null);
    try {
      const res = await apiFetch(url);
      if (!res.ok) {
        const failure = describeLoadProblem(res.status, await readErrorBody(res));
        setProblem({
          message: failure.message,
          ...(failure.canRetry ? { offer: "reload" as const } : {}),
        });
        if (!failure.canRetry) {
          setLatest(null);
        }
        return;
      }
      const loaded = (await res.json()) as AssignmentDetail;
      setDetail(loaded);
      setForm(createAssignmentForm(loaded));
      setLatest(null);
    } catch {
      setProblem({
        message: "Die Aufgabe konnte nicht geladen werden.",
        offer: "reload",
      });
    } finally {
      setLoading(false);
    }
  }, [apiFetch, url]);

  useEffect(() => {
    void load();
  }, [load]);

  // The editor replaces the list, so keyboard and screen reader users have to land in it. This has
  // to happen before the form is painted: a later focus change would swallow what is typed by then.
  const isLoaded = detail !== null && !loading;
  useLayoutEffect(() => {
    if (isLoaded) {
      headingRef.current?.focus();
    }
  }, [isLoaded]);

  const changes =
    detail === null || form === null ? {} : buildAssignmentChanges(detail, form);
  const isDirty = Object.keys(changes).length > 0;
  // Without delay, so leaving right after typing asks and leaving right after closing does not.
  useLayoutEffect(() => {
    if (!isDirty) {
      return;
    }
    onDirtyChange(true);
    const onBeforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      onDirtyChange(false);
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, [isDirty, onDirtyChange]);

  const update = (changes: Partial<AssignmentForm>) =>
    setForm((prev) => (prev === null ? prev : { ...prev, ...changes }));

  const updateFile = (index: number, changes: Partial<AssignmentStarterFile>) =>
    setForm((prev) =>
      prev === null
        ? prev
        : {
            ...prev,
            files: prev.files.map((f, i) => (i === index ? { ...f, ...changes } : f)),
          },
    );

  const updateHint = (index: number, changes: Partial<TaskHint>) =>
    setForm((prev) =>
      prev === null
        ? prev
        : {
            ...prev,
            hints: prev.hints.map((h, i) => (i === index ? { ...h, ...changes } : h)),
          },
    );

  /** Runs one request; returns the response only when the server accepted it. */
  const send = async (path: string, init: RequestInit): Promise<Response | null> => {
    setLatest(null);
    if (typeof init.body === "string" && isRequestTooLarge(init.body)) {
      setProblem(toProblem(413, null));
      return null;
    }
    setBusy(true);
    setProblem(null);
    try {
      const res = await apiFetch(path, init);
      if (!res.ok) {
        const body = await readErrorBody(res);
        if (body?.code === "assignment_changed") {
          const latestRes = await apiFetch(url).catch(() => null);
          if (latestRes?.ok === true) {
            setLatest((await latestRes.json()) as AssignmentDetail);
          }
        }
        setProblem(toProblem(res.status, body));
        return null;
      }
      return res;
    } catch {
      setProblem(NETWORK_PROBLEM);
      return null;
    } finally {
      setBusy(false);
    }
  };

  if (loading || detail === null || form === null) {
    return (
      <section class="oide-ctrl-card" aria-label="Aufgabe bearbeiten">
        {problem === null ? (
          <p class="oide-ctrl-subtitle">Aufgabe wird geladen…</p>
        ) : (
          <div role="alert" class="oide-ctrl-banner oide-ctrl-banner--error">
            {problem.message}
          </div>
        )}
        <div class="oide-ctrl-row">
          {problem?.offer === "reload" ? (
            <button
              type="button"
              class="oide-btn oide-ctrl-touch-btn"
              onClick={() => void load()}
            >
              Erneut versuchen
            </button>
          ) : null}
          <button type="button" class="oide-btn oide-ctrl-touch-btn" onClick={onClose}>
            Zurück zur Liste
          </button>
        </div>
      </section>
    );
  }

  const isArchived = detail.visibility === "archived";
  const hasWork = detail.workspaceCount > 0;

  const handleSave = async (event: Event) => {
    event.preventDefault();
    if (!isDirty) {
      onClose();
      return;
    }
    const invalid = validateAssignmentChanges(changes, form);
    if (invalid !== null) {
      setProblem({ message: invalid });
      return;
    }
    const examEnd = describeExamEnd(detail, changes, Date.now());
    if (examEnd !== null && !window.confirm(examEnd)) {
      return;
    }
    const res = await send(url, {
      method: "PATCH",
      body: JSON.stringify({ expectedUpdatedAt: detail.updatedAt, ...changes }),
    });
    if (res !== null) {
      onChanged(`Aufgabe „${((await res.json()) as AssignmentDetail).title}“ gespeichert.`);
      onClose();
    }
  };

  const handleArchive = async (archive: boolean) => {
    const examEnd = archive
      ? describeExamEnd(detail, { visibility: "archived" }, Date.now())
      : null;
    if (examEnd !== null && !window.confirm(examEnd)) {
      return;
    }
    const res = await send(url, {
      method: "PATCH",
      body: JSON.stringify({
        expectedUpdatedAt: detail.updatedAt,
        visibility: archive ? "archived" : "visible",
      }),
    });
    if (res !== null) {
      // The editor stays open and keeps everything typed so far.
      setDetail((await res.json()) as AssignmentDetail);
      onChanged(
        archive
          ? `Aufgabe „${detail.title}“ archiviert. Neue Starts sind nicht mehr möglich, alle Arbeitsstände bleiben erhalten.`
          : `Aufgabe „${detail.title}“ ist wieder für alle im Kurs sichtbar.`,
      );
    }
  };

  const handleDelete = async () => {
    if (!hasWork && !window.confirm(describeDeletion(detail))) {
      return;
    }
    // With existing work the server refuses and explains why; the reply offers archiving.
    const res = await send(
      `${url}?expectedUpdatedAt=${encodeURIComponent(detail.updatedAt)}`,
      { method: "DELETE" },
    );
    if (res !== null) {
      onDeleted();
      onChanged(`Aufgabe „${detail.title}“ gelöscht.`);
      onClose();
    }
  };

  const handleCancel = () => {
    if (!isDirty || window.confirm(DISCARD_CHANGES_QUESTION)) {
      onClose();
    }
  };

  const conflictFields = latest === null ? [] : describeConflict(detail, latest, form);

  /** Continues on the latest state; the next save then replaces only the own changes. */
  const keepOwnInput = (current: AssignmentDetail) => {
    setForm(rebaseAssignmentForm(detail, current, form));
    setDetail(current);
    setLatest(null);
    setProblem(null);
  };

  return (
    <section class="oide-ctrl-card" aria-label="Aufgabe bearbeiten">
      <div class="oide-ctrl-row" style={{ justifyContent: "space-between" }}>
        <h2
          ref={headingRef}
          tabIndex={-1}
          class="oide-ctrl-heading oide-ctrl-editor-heading"
        >
          Aufgabe bearbeiten
        </h2>
        {isArchived ? <span class="oide-ctrl-badge">Archiviert</span> : null}
      </div>

      <form class="oide-ctrl-editor" onSubmit={(e) => void handleSave(e)}>
        {detail.examLocked ? (
          <div role="note" class="oide-ctrl-banner oide-ctrl-banner--warning">
            Lernende bearbeiten diese Klausur gerade. Titel, Auftrag, Hilfen, Modus und
            Startdateien lassen sich erst wieder ändern, wenn der Abgabetermin vorbei ist oder du die Aufgabe
            archivierst.
          </div>
        ) : null}

        <label class="oide-ctrl-field">
          <span class="oide-ctrl-field-label">Titel</span>
          <input
            type="text"
            class="oide-ctrl-input"
            maxLength={200}
            value={form.title}
            onInput={(e) => update({ title: e.currentTarget.value })}
          />
        </label>

        <label class="oide-ctrl-field">
          <span class="oide-ctrl-field-label">Auftrag</span>
          <textarea
            class="oide-ctrl-textarea"
            rows={8}
            maxLength={100_000}
            placeholder="Was sollen die Lernenden tun? Überschriften mit ##, Listen mit -"
            value={form.instructions}
            onInput={(e) => update({ instructions: e.currentTarget.value })}
          />
        </label>

        <div class="oide-ctrl-form-grid">
          <label class="oide-ctrl-field oide-ctrl-form-full">
            <span class="oide-ctrl-field-label">Abgabe bis (leer: kein Termin)</span>
            <input
              type="datetime-local"
              class="oide-ctrl-input"
              value={form.dueLocal}
              onInput={(e) => update({ dueLocal: e.currentTarget.value })}
            />
          </label>
          <label class="oide-ctrl-field">
            <span class="oide-ctrl-field-label">Modus</span>
            <select
              class="oide-select oide-ctrl-select"
              value={form.preset}
              onChange={(e) =>
                update({ preset: e.currentTarget.value as PedagogicalPreset })
              }
            >
              {PRESET_OPTIONS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          </label>
          <label class="oide-ctrl-field">
            <span class="oide-ctrl-field-label">
              {hasWork ? "Modul (fest, weil schon geöffnet)" : "Modul"}
            </span>
            <select
              class="oide-select oide-ctrl-select"
              value={form.moduleKind}
              disabled={hasWork}
              onChange={(e) =>
                update({ moduleKind: e.currentTarget.value as ModuleKind })
              }
            >
              {MODULE_KIND_OPTIONS.map((k) => (
                <option key={k.id} value={k.id}>
                  {k.label}
                </option>
              ))}
            </select>
          </label>
        </div>

        {form.moduleKind === "java" ? (
          <fieldset class="oide-ctrl-editor-files">
            <legend class="oide-ctrl-field-label">
              Laufzeitgrenzen für „Ausführen“ (Java im Browser)
            </legend>
            <p class="oide-ctrl-subtitle">
              Gilt nur für „Ausführen“ im Browser (Standard: 10 Sekunden, kein Schrittlimit). Die
              Grenzen des serverseitigen Graders („Prüfen“) bleiben davon unberührt.
            </p>
            <div class="oide-ctrl-form-grid">
              <label class="oide-ctrl-field">
                <span class="oide-ctrl-field-label">
                  Zeitlimit in Sekunden (0,1–120; leer: 10 s)
                </span>
                <input
                  type="text"
                  inputMode="decimal"
                  class="oide-ctrl-input"
                  placeholder="10"
                  maxLength={16}
                  value={form.javaTimeLimitSeconds}
                  onInput={(e) => update({ javaTimeLimitSeconds: e.currentTarget.value })}
                />
              </label>
              <label class="oide-ctrl-field">
                <span class="oide-ctrl-field-label">
                  Schrittlimit (leer: kein Schrittlimit)
                </span>
                <input
                  type="text"
                  inputMode="numeric"
                  class="oide-ctrl-input"
                  placeholder="Kein Schrittlimit"
                  maxLength={16}
                  value={form.javaStepBudget}
                  onInput={(e) => update({ javaStepBudget: e.currentTarget.value })}
                />
              </label>
            </div>
          </fieldset>
        ) : null}

        <fieldset class="oide-ctrl-editor-files">
          <legend class="oide-ctrl-field-label">Startdateien</legend>
          <p class="oide-ctrl-subtitle">
            {describeStarterFiles(detail, form.moduleKind, form.files)}
          </p>
          {form.files.map((file, index) => (
            <div key={index} class="oide-ctrl-editor-file">
              <div class="oide-ctrl-row-nowrap">
                <input
                  type="text"
                  class="oide-ctrl-input"
                  aria-label={`Name der Startdatei ${index + 1}`}
                  placeholder="Dateiname, z. B. Main.java"
                  autocapitalize="off"
                  autocorrect="off"
                  spellcheck={false}
                  maxLength={120}
                  value={file.path}
                  onInput={(e) => updateFile(index, { path: e.currentTarget.value })}
                />
                <button
                  type="button"
                  class="oide-btn oide-ctrl-touch-btn"
                  aria-label={`Startdatei ${file.path || index + 1} entfernen`}
                  onClick={() =>
                    update({ files: form.files.filter((_, i) => i !== index) })
                  }
                >
                  Entfernen
                </button>
              </div>
              <div class="oide-ctrl-editor-mode">
                <select
                  class="oide-select oide-ctrl-select"
                  aria-label={`Zugriff auf Startdatei ${index + 1}`}
                  aria-describedby={`oide-file-mode-${index}`}
                  value={file.mode ?? "editable"}
                  onChange={(e) =>
                    updateFile(index, { mode: e.currentTarget.value as AssignmentFileMode })
                  }
                >
                  {FILE_MODE_OPTIONS.map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.label}
                    </option>
                  ))}
                </select>
                <span id={`oide-file-mode-${index}`} class="oide-ctrl-subtitle">
                  {describeFileMode(file.mode ?? "editable", form.moduleKind)}
                </span>
              </div>
              <textarea
                class="oide-ctrl-textarea oide-ctrl-editor-code"
                rows={8}
                aria-label={`Inhalt der Startdatei ${index + 1}`}
                autocapitalize="off"
                autocorrect="off"
                spellcheck={false}
                value={file.content}
                onInput={(e) => updateFile(index, { content: e.currentTarget.value })}
              />
            </div>
          ))}
          <div>
            <button
              type="button"
              class="oide-btn oide-ctrl-touch-btn"
              disabled={form.files.length >= 30}
              onClick={() => update({ files: [...form.files, { path: "", content: "" }] })}
            >
              Datei hinzufügen
            </button>
          </div>
        </fieldset>

        <fieldset class="oide-ctrl-editor-files">
          <legend class="oide-ctrl-field-label">Gestufte Hilfen</legend>
          <p class="oide-ctrl-subtitle">{describeHints(form)}</p>
          {form.hints.map((hint, index) => (
            <div key={index} class="oide-ctrl-editor-file">
              <div class="oide-ctrl-row-nowrap">
                <input
                  type="text"
                  class="oide-ctrl-input"
                  aria-label={`Titel der Hilfe ${index + 1}`}
                  placeholder={`Titel der Hilfe ${index + 1}, z. B. Denkanstoß`}
                  maxLength={200}
                  value={hint.title}
                  onInput={(e) => updateHint(index, { title: e.currentTarget.value })}
                />
                <button
                  type="button"
                  class="oide-btn oide-ctrl-touch-btn"
                  aria-label={`Hilfe ${index + 1} entfernen`}
                  onClick={() =>
                    update({ hints: form.hints.filter((_, i) => i !== index) })
                  }
                >
                  Entfernen
                </button>
              </div>
              <select
                class="oide-select oide-ctrl-select"
                aria-label={`Hilfe ${index + 1} freigeben`}
                value={hint.unlockAfterFailedRuns ?? 0}
                onChange={(e) =>
                  updateHint(index, { unlockAfterFailedRuns: Number(e.currentTarget.value) })
                }
              >
                {listUnlockOptions(hint.unlockAfterFailedRuns ?? 0).map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
              <textarea
                class="oide-ctrl-textarea"
                rows={3}
                maxLength={20_000}
                aria-label={`Text der Hilfe ${index + 1}`}
                placeholder="Was hilft an dieser Stelle weiter?"
                value={hint.body}
                onInput={(e) => updateHint(index, { body: e.currentTarget.value })}
              />
            </div>
          ))}
          <div>
            <button
              type="button"
              class="oide-btn oide-ctrl-touch-btn"
              disabled={form.hints.length >= MAX_TASK_HINTS}
              onClick={() =>
                update({
                  hints: [
                    ...form.hints,
                    { level: form.hints.length + 1, title: "", body: "" },
                  ],
                })
              }
            >
              Hilfe hinzufügen
            </button>
          </div>
        </fieldset>

        {problem !== null ? (
          <div role="alert" class="oide-ctrl-banner oide-ctrl-banner--error">
            <span>{problem.message}</span>
            {conflictFields.length > 0 ? (
              <div class="oide-ctrl-editor-conflict">
                {conflictFields.map((field) => (
                  <div key={field.label} class="oide-ctrl-form-grid">
                    <label class="oide-ctrl-field">
                      <span class="oide-ctrl-field-label">{field.label} – aktueller Stand</span>
                      <textarea
                        class="oide-ctrl-textarea"
                        readOnly
                        rows={Math.min(8, field.current.split("\n").length)}
                        placeholder="(leer)"
                        value={field.current}
                      />
                    </label>
                    {field.own !== null ? (
                      <label class="oide-ctrl-field">
                        <span class="oide-ctrl-field-label">{field.label} – deine Eingabe</span>
                        <textarea
                          class="oide-ctrl-textarea"
                          readOnly
                          rows={Math.min(8, field.own.split("\n").length)}
                          placeholder="(leer)"
                          value={field.own}
                        />
                      </label>
                    ) : null}
                  </div>
                ))}
              </div>
            ) : null}
            {problem.offer === "reload" ? (
              <div class="oide-ctrl-row">
                {latest !== null && isDirty ? (
                  <button
                    type="button"
                    class="oide-btn oide-ctrl-touch-btn"
                    disabled={busy}
                    onClick={() => keepOwnInput(latest)}
                  >
                    Mit meinen Eingaben weiterarbeiten
                  </button>
                ) : null}
                <button
                  type="button"
                  class="oide-btn oide-ctrl-touch-btn"
                  disabled={busy}
                  onClick={() => void load()}
                >
                  {isDirty
                    ? "Eingaben verwerfen und aktuellen Stand laden"
                    : "Aktuellen Stand laden"}
                </button>
              </div>
            ) : null}
            {problem.offer === "archive" && !isArchived ? (
              <div>
                <button
                  type="button"
                  class="oide-btn oide-ctrl-touch-btn"
                  disabled={busy}
                  onClick={() => void handleArchive(true)}
                >
                  Stattdessen archivieren
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        <div class="oide-ctrl-action-row">
          <button
            type="submit"
            class="oide-btn oide-btn--primary oide-ctrl-touch-btn"
            disabled={busy}
          >
            Speichern
          </button>
          <button
            type="button"
            class="oide-btn oide-ctrl-touch-btn"
            disabled={busy}
            onClick={handleCancel}
          >
            Abbrechen
          </button>
          <span class="oide-ctrl-editor-spacer" />
          <button
            type="button"
            class="oide-btn oide-btn--ghost oide-ctrl-touch-btn"
            disabled={busy}
            onClick={() => void handleArchive(!isArchived)}
          >
            {isArchived ? "Wieder sichtbar machen" : "Archivieren"}
          </button>
          <button
            type="button"
            class="oide-btn oide-btn--ghost oide-ctrl-touch-btn"
            disabled={busy}
            onClick={() => void handleDelete()}
          >
            Löschen
          </button>
        </div>
      </form>
    </section>
  );
}
