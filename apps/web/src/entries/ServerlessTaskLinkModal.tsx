import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ModuleKind, ThemeId, UiProfileId } from "@oide/contracts";
import { CloseIcon, DialogBox } from "@oide/ui";
import type { LocalProjectFile } from "./local-file-exchange.js";
import { buildServerlessTaskUrl } from "./task-hash-link.js";

export interface ServerlessTaskLinkModalProps {
  readonly open: boolean;
  readonly theme: ThemeId;
  readonly profileId: UiProfileId;
  readonly moduleKind: ModuleKind;
  readonly staticMode: boolean;
  readonly staticBasePath?: string;
  readonly activeFilePath: string;
  readonly files: readonly LocalProjectFile[];
  readonly initialTitle: string;
  readonly initialInstructions: string;
  readonly initialSeedSql: string;
  readonly initialFocus: boolean;
  readonly onExportJsonBundle: (meta: {
    readonly title: string;
    readonly instructionsMarkdown: string;
    readonly seedSql: string;
  }) => void;
  readonly onClose: () => void;
}

export function ServerlessTaskLinkModal({
  open,
  theme,
  profileId,
  moduleKind,
  staticMode,
  staticBasePath,
  activeFilePath,
  files,
  initialTitle,
  initialInstructions,
  initialSeedSql,
  initialFocus,
  onExportJsonBundle,
  onClose,
}: ServerlessTaskLinkModalProps) {
  const [title, setTitle] = useState(initialTitle);
  const [instructions, setInstructions] = useState(initialInstructions);
  const [seedSql, setSeedSql] = useState(initialSeedSql);
  const [withFocus, setWithFocus] = useState(initialFocus);
  const [copied, setCopied] = useState(false);
  const [copyFeedback, setCopyFeedback] = useState<string | null>(null);
  const titleInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) {
      return;
    }
    setTitle(initialTitle);
    setInstructions(initialInstructions);
    setSeedSql(initialSeedSql);
    setWithFocus(initialFocus);
    setCopied(false);
    setCopyFeedback(null);
  }, [initialFocus, initialInstructions, initialSeedSql, initialTitle, open]);

  const showSeedSqlField = moduleKind === "sql" || moduleKind === "java";

  const linkOutcome = useMemo(() => {
    if (!open) {
      return null;
    }
    const baseHref =
      typeof window !== "undefined"
        ? `${window.location.origin}${window.location.pathname}`
        : "https://example.org/";
    const documentBaseUri =
      typeof document !== "undefined" && typeof document.baseURI === "string"
        ? document.baseURI
        : undefined;
    return buildServerlessTaskUrl({
      baseHref,
      staticMode,
      ...(staticBasePath !== undefined ? { staticBasePath } : {}),
      ...(documentBaseUri !== undefined ? { documentBaseUri } : {}),
      focus: withFocus,
      payload: {
        moduleKind,
        activeFilePath,
        files,
        ...(title.trim().length > 0 ? { title: title.trim() } : {}),
        ...(instructions.trim().length > 0 ? { instructionsMarkdown: instructions } : {}),
        ...(showSeedSqlField && seedSql.trim().length > 0 ? { seedSql } : {}),
      },
    });
  }, [
    activeFilePath,
    files,
    instructions,
    moduleKind,
    open,
    seedSql,
    showSeedSqlField,
    staticBasePath,
    staticMode,
    title,
    withFocus,
  ]);

  if (!open) {
    return null;
  }

  const handleCopy = () => {
    if (linkOutcome === null || !linkOutcome.ok) {
      return;
    }
    if (typeof navigator !== "undefined" && navigator.clipboard !== undefined) {
      void navigator.clipboard
        .writeText(linkOutcome.url)
        .then(() => {
          setCopied(true);
          setCopyFeedback("Aufgaben-Link in die Zwischenablage kopiert.");
        })
        .catch(() => {
          setCopied(false);
          setCopyFeedback("Automatisches Kopieren nicht möglich — bitte Link unten markieren.");
        });
    } else {
      setCopyFeedback("Bitte Link unten markieren und kopieren.");
    }
  };

  return (
    <div
      class="oide-modal-backdrop"
      data-theme={theme}
      data-profile={profileId}
      style={{ zIndex: 95 }}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <DialogBox
        initialFocusRef={titleInputRef}
        onEscape={onClose}
        class="oide-modal"
        role="dialog"
        aria-labelledby="oide-task-link-title"
        style={{ width: "min(620px, 100%)" }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "8px",
            borderBottom: "1px solid var(--oide-border)",
            paddingBottom: "8px",
          }}
        >
          <h2 id="oide-task-link-title" style={{ margin: 0, fontSize: "1.05rem" }}>
            Aufgaben-Link teilen (#s=v1…)
          </h2>
          <button
            type="button"
            class="oide-btn oide-btn--ghost oide-btn--compact oide-btn--icon"
            aria-label="Dialog schließen"
            onClick={onClose}
          >
            <CloseIcon size={16} />
          </button>
        </div>

        <p style={{ margin: 0, fontSize: "0.86rem", color: "var(--oide-fg-muted)" }}>
          Teile deine aktuellen Dateien ({files.length}{" "}
          {files.length === 1 ? "Datei" : "Dateien"}) als serverlosen Link im URL-Fragment{" "}
          <code>#s=v1…</code> — ganz ohne Backend und ohne Anmeldung.
        </p>

        <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
          <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "0.85rem" }}>
            <span style={{ fontWeight: 600 }}>Aufgabentitel (optional)</span>
            <input
              ref={titleInputRef}
              type="text"
              class="oide-toolbar-input"
              maxLength={160}
              placeholder="z. B. Q1 SQL-Übung: Top-Beiträge"
              value={title}
              onInput={(e) => {
                setTitle(e.currentTarget.value);
                setCopied(false);
              }}
              style={{ minHeight: "36px", padding: "0 10px" }}
            />
          </label>

          <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "0.85rem" }}>
            <span style={{ fontWeight: 600 }}>Aufgabenstellung / Markdown (optional)</span>
            <textarea
              class="oide-toolbar-input"
              rows={3}
              placeholder="Kurze Aufgabenstellung für den Tab „Aufgabe“…"
              value={instructions}
              onInput={(e) => {
                setInstructions(e.currentTarget.value);
                setCopied(false);
              }}
              style={{ padding: "8px 10px", resize: "vertical", fontFamily: "inherit" }}
            />
          </label>

          {showSeedSqlField ? (
            <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "0.85rem" }}>
              <span style={{ fontWeight: 600 }}>
                Eigenes SQL-Schema / Seed-SQL (optional, sonst Standard „Instahub“)
              </span>
              <textarea
                class="oide-toolbar-input oide-code"
                rows={3}
                placeholder="CREATE TABLE …; INSERT INTO …;"
                value={seedSql}
                onInput={(e) => {
                  setSeedSql(e.currentTarget.value);
                  setCopied(false);
                }}
                style={{ padding: "8px 10px", resize: "vertical", fontSize: "12px" }}
              />
            </label>
          ) : null}

          <label class="oide-checkbox" style={{ fontSize: "0.86rem" }}>
            <input
              type="checkbox"
              checked={withFocus}
              onChange={(e) => {
                setWithFocus(e.currentTarget.checked);
                setCopied(false);
              }}
            />
            <span>
              Mit Themen-Fokus (<code>?focus=1</code>) öffnen — blendet andere Werkstätten aus
            </span>
          </label>

          {linkOutcome !== null && linkOutcome.ok ? (
            <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "0.82rem" }}>
              <span style={{ color: "var(--oide-fg-muted)" }}>
                Erzeugter Link ({linkOutcome.url.length} Zeichen)
              </span>
              <input
                type="text"
                readOnly
                aria-label="Erzeugter Aufgaben-Link"
                class="oide-toolbar-input oide-code"
                value={linkOutcome.url}
                onFocus={(e) => e.currentTarget.select()}
                style={{ minHeight: "34px", padding: "0 10px", fontSize: "12px" }}
              />
            </label>
          ) : linkOutcome !== null ? (
            <div
              role="alert"
              class="oide-card oide-card--warning"
              style={{ padding: "8px 10px", fontSize: "0.85rem" }}
            >
              {linkOutcome.errorDe}
            </div>
          ) : null}

          {copyFeedback !== null ? (
            <div role="status" style={{ fontSize: "0.84rem", color: "var(--oide-accent)" }}>
              {copyFeedback}
            </div>
          ) : null}
        </div>

        <div class="oide-modal-actions">
          <button
            type="button"
            class="oide-btn"
            onClick={() =>
              onExportJsonBundle({
                title: title.trim(),
                instructionsMarkdown: instructions,
                seedSql: showSeedSqlField ? seedSql : "",
              })
            }
          >
            Als JSON-Aufgabe speichern
          </button>
          <button
            type="button"
            class="oide-btn oide-btn--primary"
            disabled={linkOutcome === null || !linkOutcome.ok}
            onClick={handleCopy}
          >
            {copied ? "Link kopiert" : "Aufgaben-Link kopieren"}
          </button>
          <button type="button" class="oide-btn" onClick={onClose}>
            Schließen
          </button>
        </div>
      </DialogBox>
    </div>
  );
}
