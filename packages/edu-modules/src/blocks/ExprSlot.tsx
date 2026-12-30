import { ChevronDownIcon } from "@oide/ui";
import { useId, useRef, useState } from "preact/hooks";
import { AngleDial } from "./AngleDial.js";
import type { BlockProgramMode, ExprNode, SensorKind } from "./ast.js";
import {
  formatExprDe,
  formatNumberDe,
  parseNumberDe,
  stepNumber,
  type BlockPart,
} from "./block-registry.js";
import { ExprBuilder, hasExpressionOptions } from "./ExprBuilder.js";
import { getTypeHintDe, inferExprType, isOperatorAllowed, type ExprType } from "./expr-types.js";
import { SlotPopover } from "./SlotPopover.js";
import { useSlotVisit } from "./use-slot-visit.js";

type SlotPart = Extract<BlockPart, { readonly type: "slot" }>;

interface EditableSlotProps {
  readonly slot: SlotPart;
  readonly mode: BlockProgramMode;
  /** Set if the value does not fit: id of the text that explains it. */
  readonly hintId: string | undefined;
  readonly revision: number;
  readonly variables: readonly string[];
  readonly variableTypes: Readonly<Record<string, ExprType>> | undefined;
  readonly allowVariables: boolean;
  readonly allowedOperators: readonly string[] | undefined;
  readonly onCreateVariable: ((name: string) => string | null) | undefined;
  readonly onChange: (expr: ExprNode) => void;
  readonly onLeft: (() => void) | undefined;
}

/** Hexagon = yes/no question, pill = every other value. */
function ExprText({
  expr,
  shape,
  isTrigger = false,
}: {
  readonly expr: ExprNode;
  readonly shape: "hexagon" | "pill";
  readonly isTrigger?: boolean;
}) {
  return (
    <span class="oide-blk-value" data-shape={shape}>
      <span>
        {formatExprDe(expr)}
        {isTrigger ? <ChevronDownIcon size={16} /> : null}
      </span>
    </span>
  );
}

function RestoreButton({
  expr,
  onRestore,
}: {
  readonly expr: ExprNode | null;
  readonly onRestore: (expr: ExprNode) => void;
}) {
  return expr === null ? null : (
    <button type="button" class="oide-btn oide-blk-popover-wide" onClick={() => onRestore(expr)}>
      Wieder „{formatExprDe(expr)}“ einsetzen
    </button>
  );
}

const DIGIT_KEYS = ["7", "8", "9", "4", "5", "6", "1", "2", "3"] as const;

/** Edits the field like a keyboard would: at the caret, replacing what is selected. */
function pressKey(input: HTMLInputElement, key: string): void {
  const end = input.selectionEnd ?? input.value.length;
  const start = input.selectionStart ?? end;
  if (key === "sign") {
    input.value = /^[-−]/.test(input.value) ? input.value.slice(1) : `−${input.value}`;
  } else if (key === "delete") {
    input.setRangeText("", start === end ? Math.max(0, start - 1) : start, end, "end");
  } else {
    input.setRangeText(key, start, end, "end");
  }
}

function NumberPad({
  canBeNegative,
  canHaveComma,
  onKey,
}: {
  readonly canBeNegative: boolean;
  readonly canHaveComma: boolean;
  readonly onKey: (key: string) => void;
}) {
  const renderKey = (key: string, labelDe: string = key, face: string = key) => (
    <button
      key={key}
      type="button"
      class="oide-btn"
      aria-label={labelDe}
      onClick={() => onKey(key)}
    >
      {face}
    </button>
  );
  return (
    <div class="oide-blk-numpad" role="group" aria-label="Ziffernblock">
      {DIGIT_KEYS.map((digit) => renderKey(digit))}
      {canBeNegative ? renderKey("sign", "Vorzeichen wechseln", "±") : <span />}
      {renderKey("0")}
      {canHaveComma ? renderKey(",", "Komma") : <span />}
    </div>
  );
}

const isNumberLiteral = (expr: ExprNode): boolean => expr.kind === "number";

/**
 * Shows exactly what is typed until the slot is left. Saving waits while the text is no number or
 * too small ("0" on the way to "0,5"); the block itself decides how to round the value.
 */
function NumberSlot({
  slot,
  mode,
  hintId,
  revision,
  variables,
  variableTypes,
  allowVariables,
  allowedOperators,
  onCreateVariable,
  onChange,
  onLeft,
}: EditableSlotProps) {
  const { expr, labelDe, expected } = slot;
  const { min, whole = false, turn } = slot.number ?? {};
  const canBeNegative = min === undefined || min < 0;
  const helpId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [showBuilder, setShowBuilder] = useState(false);
  const value = expr.kind === "number" ? expr.value : null;
  const canBuildExpr = hasExpressionOptions(expected, mode, allowVariables, allowedOperators);

  /** "6,5" times is no number here. Saving 6 would show one number and use another. */
  const parse = (text: string): number | null => {
    const typed = parseNumberDe(text);
    return typed !== null && whole && !Number.isInteger(typed) ? null : typed;
  };
  const visit = useSlotVisit({
    expr,
    revision,
    isRightKind: hintId === undefined,
    isSimple: isNumberLiteral,
    isSaved: (text) => value !== null && parse(text) === value,
    complete: (text) => {
      const typed = parse(text);
      return typed !== null && min !== undefined && typed < min && min !== value
        ? { kind: "number", value: min }
        : null;
    },
    onChange,
    onLeft: () => {
      setShowBuilder(false);
      onLeft?.();
    },
  });
  /** An empty draft over an expression asks for a number; the expression stays until there is one. */
  const { draft } = visit;
  const isBuilderOpen = visit.isOpen && showBuilder;

  const change = (next: number) => {
    if (next !== value) {
      visit.change({ kind: "number", value: next });
    }
  };
  const typeDraft = (raw: string) => {
    visit.setDraft(raw);
    const typed = parse(raw);
    if (typed !== null && (min === undefined || typed >= min)) {
      change(typed);
    }
  };
  const setNumber = (next: number) => {
    visit.setDraft(null);
    change(next);
  };
  const step = (delta: 1 | -1) => {
    const current = (draft === null ? null : parse(draft)) ?? value ?? 0;
    const next = stepNumber(current, delta);
    setNumber(min === undefined ? next : Math.max(min, next));
  };
  const pressPadKey = (key: string) => {
    if (inputRef.current !== null) {
      pressKey(inputRef.current, key);
      typeDraft(inputRef.current.value);
    }
  };

  const isField = value !== null || draft !== null;
  const shown = draft ?? (value === null ? "" : formatNumberDe(value));
  return (
    <span {...visit.slotProps}>
      {isField ? (
        <input
          ref={inputRef}
          data-slot-trigger
          type="text"
          role="spinbutton"
          // The number pad opens with the same tap; the screen keyboard must not cover it.
          inputMode="none"
          autocomplete="off"
          class="oide-blk-field oide-blk-field--number"
          style={{ width: `max(4.2em, calc(${shown.length}ch + 1.6em))` }}
          aria-label={labelDe}
          aria-describedby={hintId === undefined ? helpId : `${hintId} ${helpId}`}
          aria-valuetext={shown}
          {...(value !== null ? { "aria-valuenow": value } : {})}
          {...(min !== undefined ? { "aria-valuemin": min } : {})}
          value={shown}
          // The same characters as on the number pad, for keys and for pasted text.
          onBeforeInput={(e) => {
            const usable = `\\d\\s${whole ? "" : ".,"}${canBeNegative ? "−-" : ""}`;
            if (new RegExp(`[^${usable}]`).test(e.data ?? "")) {
              e.preventDefault();
            }
          }}
          onInput={(e) => typeDraft(e.currentTarget.value)}
          onClick={(e) => {
            if (!visit.isOpen) {
              setShowBuilder(false);
              visit.open();
              e.currentTarget.select();
            }
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowUp" || e.key === "ArrowDown") {
              e.preventDefault();
              step(e.key === "ArrowUp" ? 1 : -1);
            } else if (e.key === "Enter") {
              if (visit.isOpen) {
                visit.close();
              } else {
                setShowBuilder(false);
                visit.open();
                e.currentTarget.select();
              }
            }
          }}
        />
      ) : (
        <button
          type="button"
          data-slot-trigger
          class="oide-blk-slot-btn"
          aria-label={`${labelDe}: ${formatExprDe(expr)}`}
          aria-haspopup="dialog"
          aria-expanded={visit.isOpen}
          aria-describedby={hintId}
          onClick={() => {
            setShowBuilder(false);
            if (visit.isOpen) {
              visit.close();
            } else {
              visit.open();
            }
          }}
        >
          <ExprText
            expr={expr}
            shape={
              inferExprType(expr, variableTypes !== undefined ? { variableTypes } : undefined) ===
              "boolean"
                ? "hexagon"
                : "pill"
            }
            isTrigger
          />
        </button>
      )}
      {isField ? (
        <span id={helpId} class="oide-sr-only">
          Eingabetaste öffnet den Ziffernblock.
        </span>
      ) : null}
      {visit.isOpen ? (
        <SlotPopover labelDe={labelDe} slotRef={visit.slotRef}>
          {isField && !isBuilderOpen ? (
            <>
              {/* Repeats the field, in case a small screen leaves no room beside it. */}
              <p class="oide-blk-popover-title" aria-hidden="true">
                {labelDe}: <strong>{shown}</strong>
              </p>
              <div class="oide-blk-popover-row">
                {turn !== undefined ? (
                  <AngleDial value={value ?? 0} turn={turn} labelDe={labelDe} onChange={setNumber} />
                ) : null}
                <NumberPad
                  canBeNegative={canBeNegative}
                  canHaveComma={!whole}
                  onKey={pressPadKey}
                />
              </div>
              <div class="oide-blk-numpad-footer">
                <button
                  type="button"
                  class="oide-btn oide-blk-numpad-del"
                  aria-label="Löschen"
                  onClick={() => pressPadKey("delete")}
                >
                  ⌫
                </button>
                {canBuildExpr ? (
                  <button
                    type="button"
                    class="oide-btn oide-blk-expr-toggle"
                    aria-label="Variable, Sensor oder Rechnung wählen"
                    onClick={() => {
                      visit.focusPopover();
                      setShowBuilder(true);
                    }}
                  >
                    Rechnen / x
                  </button>
                ) : null}
                <button
                  type="button"
                  class="oide-btn oide-btn--primary"
                  onClick={() => visit.close()}
                >
                  Fertig
                </button>
              </div>
              <RestoreButton expr={visit.restorable} onRestore={visit.close} />
            </>
          ) : isField && isBuilderOpen ? (
            <>
              <p class="oide-blk-popover-title">
                {labelDe}: <strong>{formatExprDe(expr)}</strong>
              </p>
              <button
                type="button"
                class="oide-btn oide-blk-popover-wide"
                onClick={() => setShowBuilder(false)}
              >
                ← Zurück zur Zahl
              </button>
              <ExprBuilder
                key="builder"
                expr={expr}
                expected={expected}
                slotLabelDe={labelDe}
                mode={mode}
                variables={variables}
                variableTypes={variableTypes}
                allowVariables={allowVariables}
                allowedOperators={allowedOperators}
                onChange={(next) => {
                  if (next.kind !== "number") {
                    visit.focusPopover();
                  }
                  visit.setDraft(null);
                  visit.change(next);
                }}
                onCreateVariable={onCreateVariable}
                onDone={() => visit.close()}
              />
              <button
                type="button"
                class="oide-btn oide-btn--primary oide-blk-popover-wide"
                onClick={() => visit.close()}
              >
                Fertig
              </button>
            </>
          ) : (
            <>
              <p class="oide-blk-popover-title">
                Hier steht „{formatExprDe(expr)}“.
              </p>
              <button
                type="button"
                autofocus
                class="oide-btn oide-blk-popover-wide"
                onClick={() => {
                  setShowBuilder(false);
                  visit.focusSlot();
                  visit.setDraft("");
                }}
              >
                Stattdessen eine Zahl eingeben
              </button>
              {canBuildExpr ? (
                <ExprBuilder
                  key="builder"
                  expr={expr}
                  expected={expected}
                  slotLabelDe={labelDe}
                  mode={mode}
                  variables={variables}
                  variableTypes={variableTypes}
                  allowVariables={allowVariables}
                  allowedOperators={allowedOperators}
                  onChange={visit.change}
                  onCreateVariable={onCreateVariable}
                  onDone={() => visit.close()}
                />
              ) : null}
              <button
                type="button"
                class="oide-btn oide-btn--primary oide-blk-popover-wide"
                onClick={() => visit.close()}
              >
                Fertig
              </button>
            </>
          )}
        </SlotPopover>
      ) : null}
    </span>
  );
}

const GRID_QUESTIONS: readonly SensorKind[] = [
  "grid_front_clear",
  "grid_left_clear",
  "grid_right_clear",
  "grid_on_item",
  "grid_on_goal",
  "grid_is_marked",
];

/** Only the robot can ask about its surroundings; in turtle programs these sensors do nothing. */
function getConditions(mode: BlockProgramMode): readonly ExprNode[] {
  return [
    ...(mode === "grid"
      ? GRID_QUESTIONS.map((sensor): ExprNode => ({ kind: "sensor", sensor }))
      : []),
    { kind: "boolean", value: true },
    { kind: "boolean", value: false },
  ];
}

const negate = (arg: ExprNode): ExprNode => ({ kind: "unary", op: "not", arg });

function splitNegation(expr: ExprNode): { readonly isNegated: boolean; readonly question: ExprNode } {
  return expr.kind === "unary" && expr.op === "not"
    ? { isNegated: true, question: expr.arg }
    : { isNegated: false, question: expr };
}

function isSameCondition(a: ExprNode, b: ExprNode): boolean {
  return a.kind === "sensor"
    ? b.kind === "sensor" && a.sensor === b.sensor
    : a.kind === "boolean" && b.kind === "boolean" && a.value === b.value;
}

function ConditionSlot({
  slot,
  mode,
  hintId,
  revision,
  variables,
  variableTypes,
  allowVariables,
  allowedOperators,
  onCreateVariable,
  onChange,
  onLeft,
}: EditableSlotProps) {
  const { expr, labelDe, expected } = slot;
  const { isNegated, question } = splitNegation(expr);
  const conditions = getConditions(mode);
  const findCondition = (wanted: ExprNode) =>
    conditions.findIndex((condition) => isSameCondition(condition, wanted));
  const current = findCondition(question);
  const allowNot = isOperatorAllowed("not", allowedOperators);
  const canBuildExpr = hasExpressionOptions(expected, mode, allowVariables, allowedOperators);
  const [showBuilder, setShowBuilder] = useState(false);

  const visit = useSlotVisit({
    expr,
    revision,
    isRightKind: hintId === undefined,
    isSimple: (candidate) => findCondition(splitNegation(candidate).question) >= 0,
    onChange,
    onLeft: () => {
      setShowBuilder(false);
      onLeft?.();
    },
  });
  const isBuilderOpen = visit.isOpen && showBuilder;

  return (
    <span {...visit.slotProps}>
      <button
        type="button"
        data-slot-trigger
        class="oide-blk-slot-btn"
        aria-label={`${labelDe}: ${formatExprDe(expr)}`}
        aria-haspopup="dialog"
        aria-expanded={visit.isOpen}
        aria-describedby={hintId}
        onClick={() => {
          setShowBuilder(false);
          if (visit.isOpen) {
            visit.close();
          } else {
            visit.open();
          }
        }}
      >
        <ExprText expr={expr} shape="hexagon" isTrigger />
      </button>
      {visit.isOpen ? (
        <SlotPopover labelDe={labelDe} slotRef={visit.slotRef}>
          <p class="oide-blk-popover-title">
            {labelDe}: <strong>{formatExprDe(expr)}</strong>
          </p>
          {isBuilderOpen ? (
            <>
              <button
                type="button"
                class="oide-btn oide-blk-popover-wide"
                onClick={() => setShowBuilder(false)}
              >
                ← Ja/Nein-Fragen
              </button>
              <ExprBuilder
                expr={expr}
                expected={expected}
                slotLabelDe={labelDe}
                mode={mode}
                variables={variables}
                variableTypes={variableTypes}
                allowVariables={allowVariables}
                allowedOperators={allowedOperators}
                onChange={visit.change}
                onCreateVariable={onCreateVariable}
                onDone={() => visit.close()}
              />
              <RestoreButton expr={visit.restorable} onRestore={visit.close} />
              <button
                type="button"
                class="oide-btn oide-btn--primary oide-blk-popover-wide"
                onClick={() => visit.close()}
              >
                Fertig
              </button>
            </>
          ) : (
            <>
              <div class="oide-blk-cond-actions">
                <button
                  type="button"
                  class="oide-btn"
                  aria-pressed={isNegated}
                  disabled={hintId !== undefined || (!allowNot && !isNegated)}
                  onClick={() => visit.change(isNegated ? question : negate(expr))}
                >
                  nicht
                </button>
                {canBuildExpr ? (
                  <button
                    type="button"
                    class="oide-btn"
                    onClick={() => setShowBuilder(true)}
                  >
                    {current < 0 && hintId === undefined
                      ? "Ausdruck bearbeiten"
                      : "Vergleich / und / oder"}
                  </button>
                ) : null}
              </div>
              <div class="oide-blk-conditions" role="group" aria-label="Ja/Nein-Fragen">
                {conditions.map((condition, index) => (
                  <button
                    key={index}
                    type="button"
                    class="oide-blk-slot-btn"
                    autofocus={index === Math.max(0, current)}
                    aria-pressed={index === current}
                    onClick={() =>
                      visit.close(
                        index === current ? null : isNegated ? negate(condition) : condition,
                      )
                    }
                  >
                    <ExprText expr={condition} shape="hexagon" />
                  </button>
                ))}
              </div>
              <RestoreButton expr={visit.restorable} onRestore={visit.close} />
            </>
          )}
        </SlotPopover>
      ) : null}
    </span>
  );
}

const isStringLiteral = (expr: ExprNode): boolean => expr.kind === "string";

function TextSlot({
  slot,
  mode,
  hintId,
  revision,
  variables,
  variableTypes,
  allowVariables,
  allowedOperators,
  onCreateVariable,
  onChange,
  onLeft,
}: EditableSlotProps) {
  const { expr, labelDe, expected } = slot;
  const canBuildExpr = hasExpressionOptions(expected, mode, allowVariables, allowedOperators);
  const visit = useSlotVisit({
    expr,
    revision,
    isRightKind: hintId === undefined,
    isSimple: isStringLiteral,
    onChange,
    onLeft,
  });
  const isField = expr.kind === "string";

  return (
    <span {...visit.slotProps}>
      {isField ? (
        <input
          data-slot-trigger
          type="text"
          class="oide-blk-field oide-blk-field--text"
          aria-label={labelDe}
          aria-describedby={hintId}
          maxLength={512}
          value={expr.value}
          onInput={(e) => visit.change({ kind: "string", value: e.currentTarget.value })}
          onClick={() => {
            if (!visit.isOpen && canBuildExpr) {
              visit.open();
            }
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && canBuildExpr) {
              if (visit.isOpen) {
                visit.close();
              } else {
                visit.open();
              }
            }
          }}
        />
      ) : (
        <button
          type="button"
          data-slot-trigger
          class="oide-blk-slot-btn"
          aria-label={`${labelDe}: ${formatExprDe(expr)}`}
          aria-haspopup="dialog"
          aria-expanded={visit.isOpen}
          aria-describedby={hintId}
          onClick={() => (visit.isOpen ? visit.close() : visit.open())}
        >
          <ExprText
            expr={expr}
            shape={
              inferExprType(expr, variableTypes !== undefined ? { variableTypes } : undefined) ===
              "boolean"
                ? "hexagon"
                : "pill"
            }
            isTrigger
          />
        </button>
      )}
      {visit.isOpen && canBuildExpr ? (
        <SlotPopover labelDe={labelDe} slotRef={visit.slotRef}>
          <p class="oide-blk-popover-title">
            {labelDe}: <strong>{formatExprDe(expr)}</strong>
          </p>
          {!isField ? (
            <button
              type="button"
              autofocus
              class="oide-btn oide-blk-popover-wide"
              onClick={() => {
                visit.focusSlot();
                visit.change({ kind: "string", value: "" });
              }}
            >
              Stattdessen Text eingeben
            </button>
          ) : null}
          <ExprBuilder
            expr={expr}
            expected={expected}
            slotLabelDe={labelDe}
            mode={mode}
            variables={variables}
            variableTypes={variableTypes}
            allowVariables={allowVariables}
            allowedOperators={allowedOperators}
            onChange={(next) => {
              if (isField && next.kind !== "string") {
                visit.focusPopover();
              }
              visit.change(next);
            }}
            onCreateVariable={onCreateVariable}
            onDone={() => visit.close()}
          />
          <RestoreButton expr={visit.restorable} onRestore={visit.close} />
          <button
            type="button"
            class="oide-btn oide-btn--primary oide-blk-popover-wide"
            onClick={() => visit.close()}
          >
            Fertig
          </button>
        </SlotPopover>
      ) : null}
    </span>
  );
}

const isAnyLiteral = (expr: ExprNode): boolean =>
  expr.kind === "number" || expr.kind === "string" || expr.kind === "boolean";

/**
 * Stable slot host for `expected === "any"` (e.g. `set_var`). Keeps a single `useSlotVisit` and
 * `<SlotPopover>` mounted across type switches (Zahl -> Text -> Rechnung -> Vergleich -> wahr ->
 * nicht wahr) so the popover stays open, focus stays inside, and `onLeft` fires only on close.
 */
function AnySlot({
  slot,
  mode,
  hintId,
  revision,
  variables,
  variableTypes,
  allowVariables,
  allowedOperators,
  onCreateVariable,
  onChange,
  onLeft,
}: EditableSlotProps) {
  const { expr, labelDe } = slot;
  const helpId = useId();
  const numInputRef = useRef<HTMLInputElement | null>(null);
  const [showBuilder, setShowBuilder] = useState(false);
  const typeContext = variableTypes !== undefined ? { variableTypes } : undefined;
  const value = expr.kind === "number" ? expr.value : null;

  const visit = useSlotVisit({
    expr,
    revision,
    isRightKind: hintId === undefined,
    isSimple: isAnyLiteral,
    isSaved: (text) => value !== null && parseNumberDe(text) === value,
    onChange,
    onLeft: () => {
      setShowBuilder(false);
      onLeft?.();
    },
  });
  const { draft } = visit;
  const isBuilderOpen = visit.isOpen && showBuilder;
  const isNumberField = value !== null || draft !== null;
  const isTextField = !isNumberField && expr.kind === "string";
  const isBooleanShape =
    expr.kind === "boolean" ||
    (expr.kind === "unary" && expr.op === "not") ||
    inferExprType(expr, typeContext) === "boolean";

  const changeNumber = (next: number) => {
    if (next !== value) {
      visit.change({ kind: "number", value: next });
    }
  };
  const typeDraft = (raw: string) => {
    visit.setDraft(raw);
    const typed = parseNumberDe(raw);
    if (typed !== null) {
      changeNumber(typed);
    }
  };
  const step = (delta: 1 | -1) => {
    const current = (draft === null ? null : parseNumberDe(draft)) ?? value ?? 0;
    visit.setDraft(null);
    changeNumber(stepNumber(current, delta));
  };
  const pressPadKey = (key: string) => {
    if (numInputRef.current !== null) {
      pressKey(numInputRef.current, key);
      typeDraft(numInputRef.current.value);
    }
  };
  const shown = draft ?? (value === null ? "" : formatNumberDe(value));

  return (
    <span {...visit.slotProps}>
      {isNumberField ? (
        <input
          ref={numInputRef}
          data-slot-trigger
          type="text"
          role="spinbutton"
          inputMode="none"
          autocomplete="off"
          class="oide-blk-field oide-blk-field--number"
          style={{ width: `max(4.2em, calc(${shown.length}ch + 1.6em))` }}
          aria-label={labelDe}
          aria-describedby={hintId === undefined ? helpId : `${hintId} ${helpId}`}
          aria-valuetext={shown}
          {...(value !== null ? { "aria-valuenow": value } : {})}
          value={shown}
          onBeforeInput={(e) => {
            if (/[^\d\s.,−-]/.test(e.data ?? "")) {
              e.preventDefault();
            }
          }}
          onInput={(e) => typeDraft(e.currentTarget.value)}
          onClick={(e) => {
            if (!visit.isOpen) {
              setShowBuilder(false);
              visit.open();
              e.currentTarget.select();
            }
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowUp" || e.key === "ArrowDown") {
              e.preventDefault();
              step(e.key === "ArrowUp" ? 1 : -1);
            } else if (e.key === "Enter") {
              if (visit.isOpen) {
                visit.close();
              } else {
                setShowBuilder(false);
                visit.open();
                e.currentTarget.select();
              }
            }
          }}
        />
      ) : isTextField ? (
        <input
          data-slot-trigger
          type="text"
          class="oide-blk-field oide-blk-field--text"
          aria-label={labelDe}
          aria-describedby={hintId}
          maxLength={512}
          value={expr.value}
          onInput={(e) => visit.change({ kind: "string", value: e.currentTarget.value })}
          onClick={() => {
            if (!visit.isOpen) {
              setShowBuilder(true);
              visit.open();
            }
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              if (visit.isOpen) {
                visit.close();
              } else {
                setShowBuilder(true);
                visit.open();
              }
            }
          }}
        />
      ) : (
        <button
          type="button"
          data-slot-trigger
          class="oide-blk-slot-btn"
          aria-label={`${labelDe}: ${formatExprDe(expr)}`}
          aria-haspopup="dialog"
          aria-expanded={visit.isOpen}
          aria-describedby={hintId}
          onClick={() => {
            if (visit.isOpen) {
              visit.close();
            } else {
              setShowBuilder(true);
              visit.open();
            }
          }}
        >
          <ExprText expr={expr} shape={isBooleanShape ? "hexagon" : "pill"} isTrigger />
        </button>
      )}
      {isNumberField ? (
        <span id={helpId} class="oide-sr-only">
          Eingabetaste öffnet den Ziffernblock.
        </span>
      ) : null}
      {visit.isOpen ? (
        <SlotPopover labelDe={labelDe} slotRef={visit.slotRef}>
          {isNumberField && !isBuilderOpen ? (
            <>
              <p class="oide-blk-popover-title" aria-hidden="true">
                {labelDe}: <strong>{shown}</strong>
              </p>
              <div class="oide-blk-popover-row">
                <NumberPad canBeNegative canHaveComma onKey={pressPadKey} />
              </div>
              <div class="oide-blk-numpad-footer">
                <button
                  type="button"
                  class="oide-btn oide-blk-numpad-del"
                  aria-label="Löschen"
                  onClick={() => pressPadKey("delete")}
                >
                  ⌫
                </button>
                <button
                  type="button"
                  class="oide-btn oide-blk-expr-toggle"
                  aria-label="Variable, Text, Sensor oder Rechnung wählen"
                  onClick={() => {
                    visit.focusPopover();
                    setShowBuilder(true);
                  }}
                >
                  Rechnen / x
                </button>
                <button
                  type="button"
                  class="oide-btn oide-btn--primary"
                  onClick={() => visit.close()}
                >
                  Fertig
                </button>
              </div>
              <RestoreButton expr={visit.restorable} onRestore={visit.close} />
            </>
          ) : (
            <>
              <p class="oide-blk-popover-title">
                {labelDe}: <strong>{formatExprDe(expr)}</strong>
              </p>
              {isNumberField ? (
                <button
                  type="button"
                  class="oide-btn oide-blk-popover-wide"
                  onClick={() => setShowBuilder(false)}
                >
                  ← Zurück zum Ziffernblock
                </button>
              ) : (
                <button
                  type="button"
                  class="oide-btn oide-blk-popover-wide"
                  onClick={() => {
                    setShowBuilder(false);
                    visit.focusSlot();
                    visit.setDraft("");
                  }}
                >
                  Stattdessen eine Zahl eingeben
                </button>
              )}
              <ExprBuilder
                key="any-builder"
                expr={expr}
                expected="any"
                slotLabelDe={labelDe}
                mode={mode}
                variables={variables}
                variableTypes={variableTypes}
                allowVariables={allowVariables}
                allowedOperators={allowedOperators}
                onChange={(next) => {
                  if (next.kind !== expr.kind) {
                    visit.focusPopover();
                  }
                  if (draft !== null) {
                    visit.setDraft(null);
                  }
                  visit.change(next);
                }}
                onCreateVariable={onCreateVariable}
                onDone={() => visit.close()}
              />
              <RestoreButton expr={visit.restorable} onRestore={visit.close} />
              <button
                type="button"
                class="oide-btn oide-btn--primary oide-blk-popover-wide"
                onClick={() => visit.close()}
              >
                Fertig
              </button>
            </>
          )}
        </SlotPopover>
      ) : null}
    </span>
  );
}

export interface ExprSlotProps {
  readonly slot: SlotPart;
  readonly mode: BlockProgramMode;
  readonly readOnly: boolean;
  /** Typed text and an open box only last as long as this stays the same. */
  readonly revision: number;
  readonly onChange: (expr: ExprNode) => void;
  /** This value is done: whatever comes next is a step of its own. */
  readonly onLeft?: (() => void) | undefined;
  /** Known variables in the workspace (program + newly created in RAM). */
  readonly variables?: readonly string[];
  /** Static variable type map for German type hints and mismatched-variable guards. */
  readonly variableTypes?: Readonly<Record<string, ExprType>>;
  /** Policy toggle (#152): hides variable selection when `false`. @default true */
  readonly allowVariables?: boolean;
  /** Policy operator allowlist (#152); `undefined` allows all operators. */
  readonly allowedOperators?: readonly string[];
  readonly onCreateVariable?: (name: string) => string | null;
}

/**
 * A value inside a block. Its shape tells what belongs there, and the box that opens on a tap only
 * offers what fits. Values that do not fit can only come from a file; they get an explanation.
 */
export function ExprSlot({
  slot,
  mode,
  readOnly,
  revision,
  onChange,
  onLeft,
  variables = [],
  variableTypes,
  allowVariables = true,
  allowedOperators,
  onCreateVariable,
}: ExprSlotProps) {
  const { expr, expected } = slot;
  const id = useId();
  const typeContext = variableTypes !== undefined ? { variableTypes } : undefined;
  const hint = getTypeHintDe(expr, expected, typeContext);
  const hintId = hint === null ? undefined : id;
  const editable: EditableSlotProps = {
    slot,
    mode,
    hintId,
    revision,
    variables,
    variableTypes,
    allowVariables,
    allowedOperators,
    onCreateVariable,
    onChange,
    onLeft,
  };
  return (
    <>
      {!readOnly && expected === "boolean" ? (
        <ConditionSlot {...editable} />
      ) : !readOnly && expected === "string" ? (
        <TextSlot {...editable} />
      ) : !readOnly && expected === "any" ? (
        <AnySlot {...editable} />
      ) : !readOnly ? (
        <NumberSlot {...editable} />
      ) : (
        <ExprText
          expr={expr}
          shape={
            expected === "boolean" ||
            (expected !== "number" && inferExprType(expr, typeContext) === "boolean")
              ? "hexagon"
              : "pill"
          }
        />
      )}
      {hint !== null ? (
        <span id={hintId} class="oide-blk-hint">
          {hint}
        </span>
      ) : null}
    </>
  );
}
