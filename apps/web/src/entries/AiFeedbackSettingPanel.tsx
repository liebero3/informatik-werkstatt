import { useEffect, useState } from "preact/hooks";
import { OIDE_API_PREFIX, type AiFeedbackSetting } from "@oide/contracts";

export type ApiFetch = (path: string, init?: RequestInit) => Promise<Response>;

const SETTING_URL = `${OIDE_API_PREFIX}/auth/ai-feedback`;

async function readSetting(response: Response): Promise<boolean> {
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return ((await response.json()) as AiFeedbackSetting).optOut;
}

/** Lets learners object to having their submissions read by an AI agent. */
export function AiFeedbackSettingPanel({ apiFetch }: { readonly apiFetch: ApiFetch }) {
  /** Value on the server; null while it is unknown. */
  const [optOut, setOptOut] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [status, setStatus] = useState<{ readonly text: string; readonly failed: boolean } | null>(
    null,
  );

  useEffect(() => {
    let cancelled = false;
    setStatus(null);
    apiFetch(SETTING_URL)
      .then(readSetting)
      .then(
        (value) => {
          if (!cancelled) setOptOut(value);
        },
        () => {
          if (!cancelled) {
            setStatus({ text: "Die Einstellung konnte nicht geladen werden.", failed: true });
          }
        },
      );
    return () => {
      cancelled = true;
    };
    // `apiFetch` only changes with the login, which remounts this panel.
  }, [loadAttempt]);

  const save = async (next: boolean) => {
    setSaving(true);
    setStatus(null);
    try {
      const saved = await readSetting(
        await apiFetch(SETTING_URL, { method: "PUT", body: JSON.stringify({ optOut: next }) }),
      );
      setOptOut(saved);
      setStatus({
        text: saved
          ? "Gespeichert. Deine Abgaben werden nicht mit KI ausgewertet."
          : "Gespeichert. Deine Abgaben dürfen mit KI ausgewertet werden.",
        failed: false,
      });
    } catch {
      setStatus({ text: "Nicht gespeichert. Bitte versuche es noch einmal.", failed: true });
    } finally {
      setSaving(false);
    }
  };

  return (
    <section
      aria-labelledby="oide-ai-feedback-title"
      style={{
        padding: "16px",
        borderRadius: "var(--oide-radius-md)",
        border: "1px solid var(--oide-border)",
        background: "var(--oide-surface-raised)",
        display: "flex",
        flexDirection: "column",
        gap: "8px",
      }}
    >
      <h2 id="oide-ai-feedback-title" style={{ margin: 0, fontSize: "14.5px", fontWeight: 600 }}>
        KI-Auswertung
      </h2>
      <p
        id="oide-ai-feedback-desc"
        style={{ margin: 0, fontSize: "13px", color: "var(--oide-fg-muted)", maxWidth: "72ch" }}
      >
        Deine Lehrkraft kann Abgaben zu Kursaufgaben mit einer KI auswerten lassen. Namen aus
        deinem Kurs und E-Mail-Adressen werden vorher ersetzt. Schreibe keine Namen anderer Personen
        in deine Abgabe, denn die KI kann sie lesen. Du kannst widersprechen: Dann bekommt die KI
        deine Abgaben nicht, auch keine, an denen du mit anderen arbeitest.
      </p>
      <label class="oide-checkbox" style={{ fontSize: "13.5px" }}>
        <input
          type="checkbox"
          aria-describedby="oide-ai-feedback-desc"
          checked={optOut === true}
          disabled={optOut === null}
          // Not `disabled`: that would take the keyboard focus away.
          aria-disabled={saving}
          onChange={(event) => {
            const next = event.currentTarget.checked;
            // Shows the stored value until the server has confirmed the new one.
            event.currentTarget.checked = optOut === true;
            if (!saving) {
              void save(next);
            }
          }}
        />
        <span>Meine Abgaben nicht mit KI auswerten</span>
      </label>
      <div
        role="status"
        style={{
          minHeight: "1.4em",
          fontSize: "13px",
          color: status?.failed === true ? "var(--oide-danger)" : "var(--oide-fg-muted)",
        }}
      >
        {status?.text}
        {optOut === null && status?.failed === true ? (
          <button
            type="button"
            class="oide-btn oide-btn--compact"
            style={{ marginLeft: "8px" }}
            onClick={() => setLoadAttempt((attempt) => attempt + 1)}
          >
            Erneut versuchen
          </button>
        ) : null}
      </div>
    </section>
  );
}
