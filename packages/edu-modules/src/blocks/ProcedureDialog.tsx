import { useLayoutEffect, useRef, useState } from "preact/hooks";
import {
  MAX_PROCEDURE_PARAMS,
  isValidParamName,
  isValidProcedureName,
  type ProcedureDefinition,
  type ProcedureParam,
  type ProcedureParamType,
} from "./ast.js";

export type ProcedureMode = "none" | "simple" | "params";

interface ParamDraft {
  readonly id: string;
  readonly name: string;
  readonly type: ProcedureParamType;
}

const PARAM_TYPES: readonly { readonly value: ProcedureParamType; readonly labelDe: string }[] = [
  { value: "number", labelDe: "Zahl" },
  { value: "string", labelDe: "Text" },
  { value: "boolean", labelDe: "Wahrheitswert" },
];

export interface ProcedureDialogProps {
  readonly mode: Exclude<ProcedureMode, "none">;
  /** Missing when creating a new procedure; set when editing an existing one. */
  readonly initial?: ProcedureDefinition;
  /** Existing procedure names (excluding `initial` when editing) to warn on duplicates. */
  readonly existingNames: readonly string[];
  /** Supplies a fresh stable id for a newly added parameter row. */
  readonly createParamId: (extraUsed: ReadonlySet<string>) => string;
  readonly onCancel: () => void;
  readonly onSave: (result: {
    readonly name: string;
    readonly params: readonly ProcedureParam[];
  }) => void;
}

/**
 * Native modal dialog to create or edit a custom block ("Eigener Baustein").
 * In `simple` mode (Kl. 6), only the name is shown; in `params` mode (Kl. 7/8), typed parameters
 * (`number | string | boolean`) can be added, renamed, retyped, or removed.
 */
export function ProcedureDialog({
  mode,
  initial,
  existingNames,
  createParamId,
  onCancel,
  onSave,
}: ProcedureDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const [name, setName] = useState(initial?.name ?? "");
  const [params, setParams] = useState<readonly ParamDraft[]>(() =>
    (initial?.params ?? []).map((p) => ({ id: p.id, name: p.name, type: p.type })),
  );
  const [errorDe, setErrorDe] = useState<string | null>(null);
  const closedBySaveRef = useRef(false);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (dialog !== null && !dialog.open) {
      dialog.showModal();
    }
  }, []);

  const isEdit = initial !== undefined;
  const normalizedExisting = new Set(existingNames.map((entry) => entry.trim().toLowerCase()));

  const addParam = () => {
    if (params.length >= MAX_PROCEDURE_PARAMS) {
      return;
    }
    const extraUsed = new Set(params.map((p) => p.id));
    const id = createParamId(extraUsed);
    const usedNames = new Set(params.map((p) => p.name.trim().toLowerCase()));
    let n = 1;
    while (usedNames.has(`wert${n}`)) {
      n += 1;
    }
    setParams([...params, { id, name: `wert${n}`, type: "number" }]);
    setErrorDe(null);
  };

  const updateParam = (id: string, patch: Partial<Omit<ParamDraft, "id">>) => {
    setParams((current) => current.map((p) => (p.id === id ? { ...p, ...patch } : p)));
    setErrorDe(null);
  };

  const removeParam = (id: string) => {
    setParams((current) => current.filter((p) => p.id !== id));
    setErrorDe(null);
  };

  const handleSubmit = (event: Event) => {
    event.preventDefault();
    const trimmedName = name.trim();
    if (!isValidProcedureName(trimmedName)) {
      setErrorDe("Bitte gib einen gültigen Namen für den eigenen Baustein ein.");
      return;
    }
    if (normalizedExisting.has(trimmedName.toLowerCase())) {
      setErrorDe(`Ein Baustein mit dem Namen „${trimmedName}“ existiert bereits.`);
      return;
    }
    // In `simple` mode, keep existing params untouched if a Kl. 7/8 program was opened.
    const effectiveParams: readonly ProcedureParam[] =
      mode === "simple"
        ? (initial?.params ?? [])
        : params.map((p) => ({ id: p.id, name: p.name.trim(), type: p.type }));

    if (mode === "params") {
      const seenParamNames = new Set<string>();
      for (const param of effectiveParams) {
        if (!isValidParamName(param.name)) {
          setErrorDe("Jeder Parameter braucht einen gültigen Namen.");
          return;
        }
        const lower = param.name.toLowerCase();
        if (seenParamNames.has(lower)) {
          setErrorDe(`Der Parametername „${param.name}“ kommt doppelt vor.`);
          return;
        }
        seenParamNames.add(lower);
      }
    }

    closedBySaveRef.current = true;
    dialogRef.current?.close();
    onSave({ name: trimmedName, params: effectiveParams });
  };

  const previewName = name.trim() || "MeinBaustein";
  const previewParams = mode === "params" ? params : (initial?.params ?? []);

  return (
    <dialog
      ref={dialogRef}
      class="oide-modal oide-blk-dialog oide-blk-proc-dialog"
      aria-labelledby="oide-blk-proc-title"
      onClose={() => {
        if (!closedBySaveRef.current) {
          onCancel();
        }
      }}
    >
      <form onSubmit={handleSubmit} class="oide-blk-proc-form">
        <h2 id="oide-blk-proc-title">
          {isEdit ? "Eigenen Baustein bearbeiten" : "Neuen Baustein erstellen"}
        </h2>

        <div class="oide-blk-proc-preview" data-category="procedures" aria-hidden="true">
          <div class="oide-blk-hat oide-blk-hat--procedure">
            <span>Definiere</span>
            <strong>{previewName}</strong>
            {previewParams.map((param) => (
              <span
                key={param.id}
                class="oide-blk-value oide-blk-param-chip"
                data-shape={param.type === "boolean" ? "hexagon" : "pill"}
              >
                <span>{param.name.trim() || "…"}</span>
              </span>
            ))}
          </div>
        </div>

        <label class="oide-blk-proc-field">
          <span>Name des Bausteins</span>
          <input
            type="text"
            class="oide-input"
            aria-label="Name des Bausteins"
            placeholder={mode === "simple" ? "z. B. Haus" : "z. B. Vieleck"}
            maxLength={64}
            autofocus
            value={name}
            onInput={(e) => {
              setName(e.currentTarget.value);
              setErrorDe(null);
            }}
          />
        </label>

        {mode === "params" ? (
          <fieldset class="oide-blk-proc-params">
            <legend>Parameter (optional)</legend>
            {params.length === 0 ? (
              <p class="oide-blk-proc-hint">
                Ohne Parameter verhält sich der Baustein wie ein einfacher Unterbefehl (z. B.
                „Haus“). Mit Parametern kannst du Werte übergeben (z. B. „seiten“, „laenge“).
              </p>
            ) : (
              <div class="oide-blk-proc-param-list">
                {params.map((param, index) => (
                  <div key={param.id} class="oide-blk-proc-param-row">
                    <input
                      type="text"
                      class="oide-input"
                      aria-label={`Name für Parameter ${index + 1}`}
                      placeholder="Parametername"
                      maxLength={64}
                      value={param.name}
                      onInput={(e) => updateParam(param.id, { name: e.currentTarget.value })}
                    />
                    <select
                      class="oide-select"
                      aria-label={`Typ für Parameter ${index + 1}`}
                      value={param.type}
                      onChange={(e) =>
                        updateParam(param.id, {
                          type: e.currentTarget.value as ProcedureParamType,
                        })
                      }
                    >
                      {PARAM_TYPES.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.labelDe}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      class="oide-btn oide-btn--danger"
                      aria-label={`Parameter ${param.name.trim() || index + 1} entfernen`}
                      onClick={() => removeParam(param.id)}
                    >
                      Entfernen
                    </button>
                  </div>
                ))}
              </div>
            )}
            <button
              type="button"
              class="oide-btn"
              disabled={params.length >= MAX_PROCEDURE_PARAMS}
              onClick={addParam}
            >
              + Parameter hinzufügen
            </button>
          </fieldset>
        ) : null}

        {errorDe !== null ? (
          <p role="alert" class="oide-card oide-card--error" style={{ margin: 0 }}>
            {errorDe}
          </p>
        ) : null}

        <div class="oide-modal-actions">
          <button
            type="button"
            class="oide-btn"
            onClick={() => dialogRef.current?.close()}
          >
            Abbrechen
          </button>
          <button type="submit" class="oide-btn oide-btn--primary">
            {isEdit ? "Speichern" : "Erstellen"}
          </button>
        </div>
      </form>
    </dialog>
  );
}

export interface DeleteProcedureDialogProps {
  readonly procedureName: string;
  readonly callCount: number;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}

/** Confirms deleting a procedure that is still called in the program. */
export function DeleteProcedureDialog({
  procedureName,
  callCount,
  onCancel,
  onConfirm,
}: DeleteProcedureDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const closedByConfirmRef = useRef(false);
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (dialog !== null && !dialog.open) {
      dialog.showModal();
    }
  }, []);

  const countText = callCount === 1 ? "1-mal" : `${callCount}-mal`;
  return (
    <dialog
      ref={dialogRef}
      class="oide-modal oide-blk-dialog"
      role="alertdialog"
      aria-labelledby="oide-blk-del-proc-title"
      aria-describedby="oide-blk-del-proc-desc"
      onClose={() => {
        if (!closedByConfirmRef.current) {
          onCancel();
        }
      }}
    >
      <h2 id="oide-blk-del-proc-title">Baustein „{procedureName}“ wirklich löschen?</h2>
      <p id="oide-blk-del-proc-desc">
        Dieser Baustein wird im Programm noch {countText} aufgerufen. Beim Löschen werden auch alle
        Aufrufe entfernt. Du kannst das Löschen anschließend rückgängig machen.
      </p>
      <div class="oide-modal-actions">
        <button type="button" class="oide-btn" onClick={() => dialogRef.current?.close()}>
          Abbrechen
        </button>
        <button
          type="button"
          class="oide-btn oide-btn--danger"
          onClick={() => {
            closedByConfirmRef.current = true;
            dialogRef.current?.close();
            onConfirm();
          }}
        >
          Baustein löschen
        </button>
      </div>
    </dialog>
  );
}
