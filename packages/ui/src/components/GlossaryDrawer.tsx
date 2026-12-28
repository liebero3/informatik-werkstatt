import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  GLOSSARY_CATEGORIES,
  GLOSSARY_CATEGORY_LABELS_DE,
  GLOSSARY_LEVEL_LABELS_DE,
  INFORMATIK_GLOSSARY_DE,
  searchGlossaryEntries,
  type GlossaryCategory,
  type GlossaryEntry,
} from "./glossary-data.js";

export interface GlossaryDrawerProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly initialQuery?: string;
  readonly initialCategory?: GlossaryCategory | "all";
  readonly entries?: readonly GlossaryEntry[];
}

/**
 * Offline DaZ-friendly German CS glossary drawer (0 network calls, 0 innerHTML, 0 browser storage).
 * Closes cleanly on Escape key or backdrop click.
 */
export function GlossaryDrawer({
  open,
  onClose,
  initialQuery = "",
  initialCategory = "all",
  entries = INFORMATIK_GLOSSARY_DE,
}: GlossaryDrawerProps) {
  const [query, setQuery] = useState<string>(initialQuery);
  const [category, setCategory] = useState<GlossaryCategory | "all">(
    initialCategory,
  );
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setQuery(initialQuery);
  }, [initialQuery]);

  useEffect(() => {
    setCategory(initialCategory);
  }, [initialCategory]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    searchInputRef.current?.focus();
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onClose]);

  const results = useMemo(
    () => searchGlossaryEntries(query, category, entries),
    [query, category, entries],
  );

  if (!open) {
    return null;
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Informatik-Glossar (DaZ, Offline)"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1000,
        background: "rgba(15, 23, 42, 0.45)",
        display: "flex",
        justifyContent: "flex-end",
      }}
    >
      <aside
        style={{
          width: "min(520px, 100vw)",
          height: "100%",
          background: "var(--oide-bg, #ffffff)",
          color: "var(--oide-fg, #0f172a)",
          borderLeft: "1px solid var(--oide-border, #cbd5e1)",
          display: "flex",
          flexDirection: "column",
          boxShadow: "-8px 0 24px rgba(15, 23, 42, 0.2)",
        }}
      >
        <header
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "8px",
            padding: "14px 16px",
            borderBottom: "1px solid var(--oide-border, #cbd5e1)",
          }}
        >
          <div>
            <h2 style={{ margin: 0, fontSize: "1.1rem" }}>
              Informatik-Glossar (DaZ)
            </h2>
            <div style={{ fontSize: "0.8rem", opacity: 0.75 }}>
              {results.length} von {entries.length} Fachbegriffen · 100 % offline
            </div>
          </div>
          <button
            type="button"
            class="oide-btn"
            aria-label="Glossar schließen"
            style={{ minHeight: "44px", minWidth: "44px" }}
            onClick={onClose}
          >
            ✕ Schließen
          </button>
        </header>

        <div
          style={{
            padding: "12px 16px",
            borderBottom: "1px solid var(--oide-border, #cbd5e1)",
            display: "flex",
            flexDirection: "column",
            gap: "10px",
          }}
        >
          <div style={{ display: "flex", gap: "8px" }}>
            <input
              ref={searchInputRef}
              type="search"
              aria-label="Fachbegriff suchen"
              placeholder="Begriff suchen (z. B. Queue, Rekursion, JOIN, DEA)…"
              value={query}
              onInput={(event) => setQuery(event.currentTarget.value)}
              style={{
                flex: "1 1 auto",
                minHeight: "44px",
                padding: "0 12px",
                borderRadius: "6px",
                border: "1px solid var(--oide-border, #cbd5e1)",
                background: "var(--oide-surface, #ffffff)",
                color: "inherit",
              }}
            />
            {query.length > 0 ? (
              <button
                type="button"
                class="oide-btn"
                style={{ minHeight: "44px" }}
                onClick={() => setQuery("")}
              >
                Leeren
              </button>
            ) : null}
          </div>

          <div
            role="group"
            aria-label="Kategorien filtern"
            style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}
          >
            <button
              type="button"
              class={`oide-btn oide-btn--compact${category === "all" ? " oide-btn--primary" : ""}`}
              aria-pressed={category === "all"}
              onClick={() => setCategory("all")}
            >
              Alle
            </button>
            {GLOSSARY_CATEGORIES.map((cat) => (
              <button
                key={cat}
                type="button"
                class={`oide-btn oide-btn--compact${category === cat ? " oide-btn--primary" : ""}`}
                aria-pressed={category === cat}
                onClick={() => setCategory(cat)}
              >
                {GLOSSARY_CATEGORY_LABELS_DE[cat]}
              </button>
            ))}
          </div>
        </div>

        <div
          style={{
            flex: "1 1 auto",
            minHeight: 0,
            overflowY: "auto",
            padding: "12px 16px",
          }}
        >
          {results.length === 0 ? (
            <p style={{ margin: "16px 0", opacity: 0.8 }}>
              Kein Fachbegriff für „{query.trim()}“ gefunden. Prüfe die Schreibweise oder wähle
              „Alle“ Kategorien.
            </p>
          ) : (
            <ul
              style={{
                listStyle: "none",
                padding: 0,
                margin: 0,
                display: "flex",
                flexDirection: "column",
                gap: "10px",
              }}
            >
              {results.map((entry) => (
                <li
                  key={entry.id}
                  style={{
                    padding: "12px",
                    borderRadius: "8px",
                    border: "1px solid var(--oide-border, #cbd5e1)",
                    background: "var(--oide-surface, #f8fafc)",
                    display: "flex",
                    flexDirection: "column",
                    gap: "6px",
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "baseline",
                      gap: "8px",
                      flexWrap: "wrap",
                    }}
                  >
                    <strong style={{ fontSize: "1rem" }}>{entry.term}</strong>
                    <div
                      style={{
                        display: "flex",
                        gap: "6px",
                        fontSize: "0.75rem",
                        opacity: 0.8,
                      }}
                    >
                      <span>{GLOSSARY_CATEGORY_LABELS_DE[entry.category]}</span>
                      <span>·</span>
                      <span>{GLOSSARY_LEVEL_LABELS_DE[entry.level]}</span>
                    </div>
                  </div>

                  {entry.aliases !== undefined && entry.aliases.length > 0 ? (
                    <div style={{ fontSize: "0.8rem", opacity: 0.75 }}>
                      Auch bekannt als: {entry.aliases.join(", ")}
                    </div>
                  ) : null}

                  <p style={{ margin: 0, fontSize: "0.92rem", lineHeight: 1.45 }}>
                    {entry.shortDe}
                  </p>

                  {entry.exampleDe !== undefined ? (
                    <div
                      style={{
                        marginTop: "2px",
                        padding: "6px 8px",
                        borderRadius: "4px",
                        borderLeft: "3px solid #0072B2",
                        background: "var(--oide-bg, #ffffff)",
                        fontSize: "0.84rem",
                        fontFamily: "var(--oide-font-mono, monospace)",
                      }}
                    >
                      {entry.exampleDe}
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </div>
      </aside>
    </div>
  );
}
