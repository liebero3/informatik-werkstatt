import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import type { ModuleKind } from "@oide/contracts";
import { MODULE_LABELS_DE } from "./home-start-helpers.js";
import { isWorkshopModuleKind, WORKSHOP_MODULE_KINDS } from "./ide-router.js";
import {
  displayableSlug,
  isCanonicalSlug,
  MAX_ASSIGNMENT_TITLE_LENGTH,
  type AssignmentSuggestions,
} from "./missing-assignment-helpers.js";

export interface NewAssignmentInput {
  readonly title: string;
  readonly moduleKind: ModuleKind;
  readonly instructionsMarkdown: string;
}

export interface MissingAssignmentPanelProps {
  readonly courseTitle: string;
  readonly assignmentSlug: string;
  readonly canCreate: boolean;
  readonly suggestions: AssignmentSuggestions;
  readonly checking: boolean;
  /** Outcome of the latest re-check, e.g. "still missing". */
  readonly checkMessage: string | null;
  readonly onRetry: () => void;
  readonly onShowCourse: () => void;
  /** Creates the assignment and returns a German error message, or `null` on success. */
  readonly onCreate: (input: NewAssignmentInput) => Promise<string | null>;
}

const FIELD_STYLE = {
  width: "100%",
  minHeight: "40px",
  padding: "8px 10px",
  borderRadius: "var(--oide-radius-sm)",
  border: "1px solid var(--oide-border-strong)",
  background: "var(--oide-surface)",
  color: "var(--oide-fg)",
  // Below 16px iPadOS zooms into the page when the field gets focus.
  fontSize: "16px",
  fontWeight: 400,
} as const;

const LABEL_STYLE = {
  display: "flex",
  flexDirection: "column",
  gap: "4px",
  fontSize: "13.5px",
  fontWeight: 600,
} as const;

const HINT_STYLE = {
  fontSize: "12.5px",
  fontWeight: 400,
  color: "var(--oide-fg-muted)",
} as const;

function Slug({ children }: { readonly children: ComponentChildren }) {
  return (
    <code style={{
        display: "inline-block",
        maxWidth: "100%",
        fontFamily: "var(--oide-font-mono)",
        overflowWrap: "anywhere",
      }}>
      {children}
    </code>
  );
}

/**
 * Shown at an assignment address that has no assignment (yet), typically after an LTI launch.
 * Learners get a plain notice; course teachers see the missing slug and can create the assignment.
 */
export function MissingAssignmentPanel({
  courseTitle,
  assignmentSlug,
  canCreate,
  suggestions,
  checking,
  checkMessage,
  onRetry,
  onShowCourse,
  onCreate,
}: MissingAssignmentPanelProps) {
  const slugLabel = displayableSlug(assignmentSlug);
  const slugAllowed = isCanonicalSlug(assignmentSlug);
  const showForm = canCreate && slugAllowed;

  return (
    <section
      aria-labelledby="oide-missing-assignment-title"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "14px",
        padding: "18px",
        borderRadius: "var(--oide-radius-lg)",
        border: "1px solid var(--oide-border-strong)",
        background: "var(--oide-surface-raised)",
        color: "var(--oide-fg)",
        fontSize: "14.5px",
        lineHeight: 1.5,
        minWidth: 0,
      }}
    >
      <h2 id="oide-missing-assignment-title" style={{ margin: 0, fontSize: "18px" }}>
        {canCreate ? "Diese Aufgabe gibt es noch nicht" : "Diese Aufgabe steht noch nicht bereit"}
      </h2>

      {canCreate ? (
        <>
          <p style={{ margin: 0 }}>
            Im Kurs „{courseTitle}“ fehlt die Aufgabe, auf die der Link verweist.
            {slugLabel !== null ? (
              <>
                {" "}
                Ihre Kennung (Slug) lautet <Slug>{slugLabel}</Slug>.
              </>
            ) : null}
          </p>
          <p style={{ margin: 0 }}>
            {slugAllowed
              ? "Stimmt die Kennung, kannst du die Aufgabe hier anlegen. Ist sie falsch geschrieben, korrigiere sie im Link, zum Beispiel in den Einstellungen der Moodle-Aktivität. Lernende sehen bis dahin nur, dass die Aufgabe noch nicht bereitsteht."
              : "Mit dieser Kennung lässt sich keine Aufgabe anlegen. Erlaubt sind Kleinbuchstaben ohne Umlaute, Ziffern und Bindestriche in mindestens zwei Teilen, getrennt durch einen Schrägstrich, zum Beispiel „q1-java/listen“. Bitte korrigiere sie im Link, zum Beispiel in den Einstellungen der Moodle-Aktivität."}
          </p>
        </>
      ) : (
        <p style={{ margin: 0 }}>
          Im Kurs „{courseTitle}“ gibt es diese Aufgabe noch nicht. Sag deiner Lehrkraft Bescheid
          und versuche es danach noch einmal.
        </p>
      )}

      {showForm ? <CreateAssignmentForm suggestions={suggestions} onCreate={onCreate} /> : null}

      <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
        <button
          type="button"
          class={showForm ? "oide-btn" : "oide-btn oide-btn--primary"}
          disabled={checking}
          onClick={onRetry}
        >
          {checking ? "Wird geprüft…" : "Erneut versuchen"}
        </button>
        <button type="button" class="oide-btn" onClick={onShowCourse}>
          Zum Kurs
        </button>
      </div>
      <div role="status" style={{ fontSize: "13.5px", color: "var(--oide-fg-muted)" }}>
        {checkMessage}
      </div>
    </section>
  );
}

function CreateAssignmentForm({
  suggestions,
  onCreate,
}: Pick<MissingAssignmentPanelProps, "suggestions" | "onCreate">) {
  const [title, setTitle] = useState(suggestions.title);
  const [moduleKind, setModuleKind] = useState<ModuleKind | null>(suggestions.moduleKind);
  const [instructions, setInstructions] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (event: Event) => {
    event.preventDefault();
    const trimmedTitle = title.trim();
    if (saving) {
      return;
    }
    if (trimmedTitle.length === 0 || moduleKind === null) {
      setError("Bitte gib einen Titel ein und wähle eine Werkstatt.");
      return;
    }
    setSaving(true);
    setError(null);
    setError(
      await onCreate({
        title: trimmedTitle,
        moduleKind,
        instructionsMarkdown: instructions.trim(),
      }),
    );
    setSaving(false);
  };

  return (
    <form
      aria-label="Aufgabe anlegen"
      onSubmit={(event) => void handleSubmit(event)}
      style={{ display: "flex", flexDirection: "column", gap: "12px", maxWidth: "640px" }}
    >
      <label style={LABEL_STYLE}>
        Titel
        <input
          type="text"
          required
          maxLength={MAX_ASSIGNMENT_TITLE_LENGTH}
          value={title}
          onInput={(event) => setTitle(event.currentTarget.value)}
          style={FIELD_STYLE}
        />
      </label>
      <label style={LABEL_STYLE}>
        Werkstatt
        <select
          required
          value={moduleKind ?? ""}
          onChange={(event) => {
            const { value } = event.currentTarget;
            setModuleKind(isWorkshopModuleKind(value) ? value : null);
          }}
          style={FIELD_STYLE}
        >
          <option value="">Bitte wählen</option>
          {WORKSHOP_MODULE_KINDS.map((kind) => (
            <option key={kind} value={kind}>
              {MODULE_LABELS_DE[kind]}
            </option>
          ))}
        </select>
      </label>
      <label style={LABEL_STYLE}>
        Arbeitsauftrag
        <textarea
          rows={4}
          aria-describedby="oide-new-assignment-hint"
          maxLength={100_000}
          value={instructions}
          onInput={(event) => setInstructions(event.currentTarget.value)}
          style={{ ...FIELD_STYLE, resize: "vertical" }}
        />
      </label>
      <span id="oide-new-assignment-hint" style={{ ...HINT_STYLE, marginTop: "-8px" }}>
        Ohne Arbeitsauftrag öffnen Lernende eine leere Aufgabe.
      </span>
      {suggestions.templateSlug !== null || suggestions.continueFromSlug !== null ? (
        <p style={{ ...HINT_STYLE, margin: 0 }}>
          Aus dem Link übernommen:
          {suggestions.templateSlug !== null ? (
            <>
              {" "}
              Vorlage <Slug>{suggestions.templateSlug}</Slug>
            </>
          ) : null}
          {suggestions.continueFromSlug !== null ? (
            <>
              {" "}
              Fortsetzung von <Slug>{suggestions.continueFromSlug}</Slug>
            </>
          ) : null}
        </p>
      ) : null}
      {error !== null ? (
        <div role="alert" style={{ color: "var(--oide-danger)", fontWeight: 500 }}>
          {error}
        </div>
      ) : null}
      <div>
        <button type="submit" class="oide-btn oide-btn--primary" disabled={saving}>
          {saving ? "Wird angelegt…" : "Aufgabe anlegen"}
        </button>
      </div>
    </form>
  );
}
