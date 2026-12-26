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
  minHeight: "48px",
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

const LEARNER_TITLE_DE = "Diese Aufgabe steht noch nicht bereit";
const SLUG_RULE_DE =
  "Eine gültige Kennung besteht aus Kleinbuchstaben ohne Umlaute, Ziffern und Bindestrichen in mindestens zwei Teilen, getrennt durch einen Schrägstrich, zum Beispiel „q1-java/listen“.";

const PARAGRAPH_STYLE = { margin: 0 } as const;
const BUTTON_ROW_STYLE = { display: "flex", flexWrap: "wrap", gap: "8px" } as const;

function NoticeCard({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ComponentChildren;
}) {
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
        {title}
      </h2>
      {children}
    </section>
  );
}

export interface UnusableLinkPanelProps {
  readonly courseTitle: string;
  readonly canCreate: boolean;
  /** Shortened value from the link, untrusted. */
  readonly shownSlug: string | null;
  readonly onShowCourse: () => void;
}

/** Shown after an LTI launch whose link names an assignment by something that cannot be a slug. */
export function UnusableLinkPanel({
  courseTitle,
  canCreate,
  shownSlug,
  onShowCourse,
}: UnusableLinkPanelProps) {
  return (
    <NoticeCard
      title={canCreate ? "Der Link nennt keine gültige Aufgabe" : LEARNER_TITLE_DE}
    >
      {canCreate ? (
        <>
          <p style={PARAGRAPH_STYLE}>
            Der Link führt in den Kurs „{courseTitle}“, aber zu keiner Aufgabe.
            {shownSlug !== null ? (
              <>
                {" "}
                Als Kennung (Slug) steht dort: <Slug>{shownSlug}</Slug>
              </>
            ) : null}
          </p>
          <p style={PARAGRAPH_STYLE}>
            {SLUG_RULE_DE} Trage die richtige Kennung in den Einstellungen der Moodle-Aktivität beim
            Parameter <Slug>assignment_slug</Slug> ein und öffne den Link dann neu. Lernende sehen
            bis dahin nur, dass die Aufgabe noch nicht bereitsteht.
          </p>
        </>
      ) : (
        <p style={PARAGRAPH_STYLE}>
          Im Kurs „{courseTitle}“ gibt es diese Aufgabe noch nicht. Sag deiner Lehrkraft Bescheid
          und öffne den Link danach noch einmal.
        </p>
      )}
      <div style={BUTTON_ROW_STYLE}>
        <button type="button" class="oide-btn oide-btn--primary" onClick={onShowCourse}>
          Zum Kurs
        </button>
      </div>
    </NoticeCard>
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
    <NoticeCard title={canCreate ? "Diese Aufgabe gibt es noch nicht" : LEARNER_TITLE_DE}>
      {canCreate ? (
        <>
          <p style={PARAGRAPH_STYLE}>
            Im Kurs „{courseTitle}“ fehlt die Aufgabe, auf die der Link verweist.
            {slugLabel !== null ? (
              <>
                {" "}
                Die Kennung (Slug) lautet: <Slug>{slugLabel}</Slug>
              </>
            ) : null}
          </p>
          <p style={PARAGRAPH_STYLE}>
            {slugAllowed
              ? "Stimmt die Kennung, kannst du die Aufgabe hier anlegen. Ist sie falsch geschrieben, korrigiere sie im Link, zum Beispiel in den Einstellungen der Moodle-Aktivität. Lernende sehen bis dahin nur, dass die Aufgabe noch nicht bereitsteht."
              : `Mit dieser Kennung lässt sich keine Aufgabe anlegen. ${SLUG_RULE_DE} Bitte korrigiere sie im Link, zum Beispiel in den Einstellungen der Moodle-Aktivität.`}
          </p>
        </>
      ) : (
        <p style={PARAGRAPH_STYLE}>
          Im Kurs „{courseTitle}“ gibt es diese Aufgabe noch nicht. Sag deiner Lehrkraft Bescheid
          und versuche es danach noch einmal.
        </p>
      )}

      {showForm ? <CreateAssignmentForm suggestions={suggestions} onCreate={onCreate} /> : null}

      <div style={BUTTON_ROW_STYLE}>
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
    </NoticeCard>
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
          Der Link nennt außerdem:{" "}
          {suggestions.templateSlug !== null ? (
            <>
              Vorlage <Slug>{suggestions.templateSlug}</Slug>
            </>
          ) : null}
          {suggestions.templateSlug !== null && suggestions.continueFromSlug !== null ? ", " : null}
          {suggestions.continueFromSlug !== null ? (
            <>
              Fortsetzung von <Slug>{suggestions.continueFromSlug}</Slug>
            </>
          ) : null}
          <br />
          Das wird bei der Aufgabe nur vermerkt. Inhalte daraus werden nicht übernommen.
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
