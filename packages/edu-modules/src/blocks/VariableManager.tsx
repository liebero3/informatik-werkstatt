import { useId, useState } from "preact/hooks";

export interface VariableManagerProps {
  /** Combined sorted list of variables (program + newly declared in RAM). */
  readonly variables: readonly string[];
  /** Prototype-safe map of reference counts per variable name in the current program. */
  readonly referenceCounts: Readonly<Record<string, number>>;
  readonly readOnly?: boolean;
  /** Policy toggle (#152): hides creation/renaming when `false`; existing variables remain readable. */
  readonly allowVariables?: boolean;
  /** Returns `null` on success or a German validation message on error. */
  readonly onCreateVariable: (name: string) => string | null;
  /** Returns `null` on success or a German validation message on error. */
  readonly onRenameVariable: (oldName: string, newName: string) => string | null;
  readonly onRemoveUnusedVariable?: (name: string) => void;
  readonly onInsertSetVar?: (name: string) => void;
  readonly onInsertChangeVar?: (name: string) => void;
  /** Compact variant for embedding inside the palette's "Variablen" category. */
  readonly compact?: boolean;
}

function formatUseCountDe(count: number): string {
  return count === 1 ? "1 Verwendung" : `${count} Verwendungen`;
}

/**
 * In-DOM variable manager for Kl. 7/8 blocks (#168): create, list with reference counts,
 * rename across the entire program (via undo history), and insert `set_var` / `change_var` blocks.
 * Zero `window.prompt()`/`window.confirm()`, zero browser storage, >= 48 px touch targets.
 */
export function VariableManager({
  variables,
  referenceCounts,
  readOnly = false,
  allowVariables = true,
  onCreateVariable,
  onRenameVariable,
  onRemoveUnusedVariable,
  onInsertSetVar,
  onInsertChangeVar,
  compact = false,
}: VariableManagerProps) {
  const [newName, setNewName] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [renameError, setRenameError] = useState<string | null>(null);
  const createErrorId = useId();
  const renameErrorId = useId();

  const canEdit = !readOnly && allowVariables;
  const activeRenaming = renaming !== null && variables.includes(renaming) ? renaming : null;

  if (!allowVariables && variables.length === 0) {
    return null;
  }

  const handleCreate = (event: Event) => {
    event.preventDefault();
    if (!canEdit) {
      return;
    }
    const err = onCreateVariable(newName);
    if (err !== null) {
      setCreateError(err);
      return;
    }
    setNewName("");
    setCreateError(null);
  };

  const startRename = (name: string) => {
    setRenaming(name);
    setRenameDraft(name);
    setRenameError(null);
  };

  const cancelRename = () => {
    setRenaming(null);
    setRenameDraft("");
    setRenameError(null);
  };

  const handleRenameSubmit = (event: Event, oldName: string) => {
    event.preventDefault();
    if (!canEdit) {
      return;
    }
    const err = onRenameVariable(oldName, renameDraft);
    if (err !== null) {
      setRenameError(err);
      return;
    }
    cancelRename();
  };

  return (
    <section
      class="oide-blk-var-manager"
      data-compact={compact}
      aria-label="Variablen-Manager"
    >
      <div class="oide-blk-var-header">
        <h4>Variablen verwalten</h4>
      </div>

      {!allowVariables ? (
        <p class="oide-blk-var-locked">
          In dieser Aufgabe können keine Variablen angelegt oder umbenannt werden. Vorhandene
          Variablen bleiben lesbar.
        </p>
      ) : null}

      {canEdit ? (
        <form class="oide-blk-var-create" onSubmit={handleCreate} noValidate>
          <input
            type="text"
            class="oide-blk-var-input"
            aria-label="Name für neue Variable"
            aria-invalid={createError !== null}
            aria-describedby={createError !== null ? createErrorId : undefined}
            placeholder="Neue Variable, z. B. punkte"
            maxLength={64}
            autocomplete="off"
            value={newName}
            onInput={(e) => {
              setNewName(e.currentTarget.value);
              if (createError !== null) {
                setCreateError(null);
              }
            }}
          />
          <button type="submit" class="oide-btn oide-btn--primary">
            Anlegen
          </button>
          {createError !== null ? (
            <p id={createErrorId} role="alert" class="oide-blk-var-error">
              {createError}
            </p>
          ) : null}
        </form>
      ) : null}

      {variables.length === 0 ? (
        <p class="oide-blk-var-empty">
          Noch keine Variablen angelegt. Erstelle oben eine Variable, um sie in Blöcken und
          Rechnungen zu nutzen.
        </p>
      ) : (
        <ul class="oide-blk-var-list">
          {variables.map((name) => {
            const count = Object.hasOwn(referenceCounts, name)
              ? (referenceCounts[name] ?? 0)
              : 0;
            const isRenamingThis = canEdit && activeRenaming === name;
            return (
              <li key={name} class="oide-blk-var-row">
                {isRenamingThis ? (
                  <form
                    class="oide-blk-var-rename"
                    onSubmit={(e) => handleRenameSubmit(e, name)}
                    noValidate
                  >
                    <input
                      type="text"
                      class="oide-blk-var-input"
                      aria-label={`Neuer Name für ${name}`}
                      aria-invalid={renameError !== null}
                      aria-describedby={renameError !== null ? renameErrorId : undefined}
                      maxLength={64}
                      autocomplete="off"
                      autofocus
                      value={renameDraft}
                      onInput={(e) => {
                        setRenameDraft(e.currentTarget.value);
                        if (renameError !== null) {
                          setRenameError(null);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") {
                          e.preventDefault();
                          e.stopPropagation();
                          cancelRename();
                        }
                      }}
                    />
                    <div class="oide-blk-var-actions">
                      <button type="submit" class="oide-btn oide-btn--primary">
                        Speichern
                      </button>
                      <button type="button" class="oide-btn" onClick={cancelRename}>
                        Abbrechen
                      </button>
                    </div>
                    {renameError !== null ? (
                      <p id={renameErrorId} role="alert" class="oide-blk-var-error">
                        {renameError}
                      </p>
                    ) : null}
                  </form>
                ) : (
                  <>
                    <div class="oide-blk-var-info">
                      <code class="oide-blk-var-name">{name}</code>
                      <span class="oide-blk-var-count">{formatUseCountDe(count)}</span>
                    </div>
                    {canEdit ? (
                      <div class="oide-blk-var-actions">
                        {onInsertSetVar !== undefined ? (
                          <button
                            type="button"
                            class="oide-btn"
                            aria-label={`Block „Setze ${name} auf …“ einfügen`}
                            onClick={() => onInsertSetVar(name)}
                          >
                            Setze
                          </button>
                        ) : null}
                        {onInsertChangeVar !== undefined ? (
                          <button
                            type="button"
                            class="oide-btn"
                            aria-label={`Block „Ändere ${name} um …“ einfügen`}
                            onClick={() => onInsertChangeVar(name)}
                          >
                            Ändere
                          </button>
                        ) : null}
                        <button
                          type="button"
                          class="oide-btn"
                          aria-label={`Variable „${name}“ umbenennen`}
                          onClick={() => startRename(name)}
                        >
                          Umbenennen
                        </button>
                        {count === 0 && onRemoveUnusedVariable !== undefined ? (
                          <button
                            type="button"
                            class="oide-btn"
                            aria-label={`Unbenutzte Variable „${name}“ entfernen`}
                            onClick={() => onRemoveUnusedVariable(name)}
                          >
                            Entfernen
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
