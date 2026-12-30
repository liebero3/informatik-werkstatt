import { ChevronDownIcon } from "@oide/ui";
import { useId, useRef } from "preact/hooks";
import { AngleDial } from "./AngleDial.js";
import type { BlockProgramMode, ExprNode, SensorKind } from "./ast.js";
import {
  formatExprDe,
  formatNumberDe,
  parseNumberDe,
  stepNumber,
  type BlockPart,
} from "./block-registry.js";
import { getTypeHintDe, inferExprType } from "./expr-types.js";
import { SlotPopover } from "./SlotPopover.js";
import { formatExprForSyntaxMode, type BlockSyntaxMode } from "./syntax-labels.js";
import { useSlotVisit } from "./use-slot-visit.js";

type SlotPart = Extract<BlockPart, { readonly type: "slot" }>;

interface EditableSlotProps {
  readonly slot: SlotPart;
  /** Set if the value does not fit: id of the text that explains it. */
  readonly hintId: string | undefined;
  readonly revision: number;
  readonly syntaxMode: BlockSyntaxMode;
  readonly onChange: (expr: ExprNode) => void;
  readonly onLeft: (() => void) | undefined;
}

/** Hexagon = yes/no question, pill = every other value. */
function ExprText({
  expr,
  shape,
  syntaxMode = "de",
  isTrigger = false,
}: {
  readonly expr: ExprNode;
  readonly shape: "hexagon" | "pill";
  readonly syntaxMode?: BlockSyntaxMode;
  readonly isTrigger?: boolean;
}) {
  return (
    <span class="oide-blk-value" data-shape={shape}>
      <span>
        {formatExprForSyntaxMode(expr, syntaxMode)}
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
  onDone,
}: {
  readonly canBeNegative: boolean;
  readonly canHaveComma: boolean;
  readonly onKey: (key: string) => void;
  readonly onDone: () => void;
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
      {renderKey("delete", "Löschen", "⌫")}
      <button type="button" class="oide-btn oide-btn--primary" onClick={onDone}>
        Fertig
      </button>
    </div>
  );
}

const isNumberLiteral = (expr: ExprNode): boolean => expr.kind === "number";

/**
 * Shows exactly what is typed until the slot is left. Saving waits while the text is no number or
 * too small ("0" on the way to "0,5"); the block itself decides how to round the value.
 */
function NumberSlot({ slot, hintId, revision, syntaxMode, onChange, onLeft }: EditableSlotProps) {
  const { expr, labelDe } = slot;
  const { min, whole = false, turn } = slot.number ?? {};
  const canBeNegative = min === undefined || min < 0;
  const helpId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const value = expr.kind === "number" ? expr.value : null;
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
    onLeft,
  });
  /** An empty draft over an expression asks for a number; the expression stays until there is one. */
  const { draft } = visit;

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
          aria-label={`${labelDe}: ${formatExprForSyntaxMode(expr, syntaxMode)}`}
          aria-haspopup="dialog"
          aria-expanded={visit.isOpen}
          aria-describedby={hintId}
          onClick={() => (visit.isOpen ? visit.close() : visit.open())}
        >
          <ExprText expr={expr} shape="pill" syntaxMode={syntaxMode} isTrigger />
        </button>
      )}
      {isField ? (
        <span id={helpId} class="oide-sr-only">
          Eingabetaste öffnet den Ziffernblock.
        </span>
      ) : null}
      {visit.isOpen ? (
        <SlotPopover labelDe={labelDe} slotRef={visit.slotRef}>
          {isField ? (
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
                  onKey={(key) => {
                    if (inputRef.current !== null) {
                      pressKey(inputRef.current, key);
                      typeDraft(inputRef.current.value);
                    }
                  }}
                  onDone={() => visit.close()}
                />
              </div>
              <RestoreButton
                expr={visit.restorable}
                onRestore={visit.close}
              />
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
                  visit.focusSlot();
                  visit.setDraft("");
                }}
              >
                Stattdessen eine Zahl eingeben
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
  hintId,
  mode,
  revision,
  syntaxMode,
  onChange,
  onLeft,
}: EditableSlotProps & { readonly mode: BlockProgramMode }) {
  const { expr, labelDe } = slot;
  const { isNegated, question } = splitNegation(expr);
  const conditions = getConditions(mode);
  const findCondition = (wanted: ExprNode) =>
    conditions.findIndex((condition) => isSameCondition(condition, wanted));
  const current = findCondition(question);
  const visit = useSlotVisit({
    expr,
    revision,
    isRightKind: hintId === undefined,
    isSimple: (candidate) => findCondition(splitNegation(candidate).question) >= 0,
    onChange,
    onLeft,
  });
  return (
    <span {...visit.slotProps}>
      <button
        type="button"
        data-slot-trigger
        class="oide-blk-slot-btn"
        aria-label={`${labelDe}: ${formatExprForSyntaxMode(expr, syntaxMode)}`}
        aria-haspopup="dialog"
        aria-expanded={visit.isOpen}
        aria-describedby={hintId}
        onClick={() => (visit.isOpen ? visit.close() : visit.open())}
      >
        <ExprText expr={expr} shape="hexagon" syntaxMode={syntaxMode} isTrigger />
      </button>
      {visit.isOpen ? (
        <SlotPopover labelDe={labelDe} slotRef={visit.slotRef}>
          <p class="oide-blk-popover-title">
            {labelDe}: <strong>{formatExprForSyntaxMode(expr, syntaxMode)}</strong>
          </p>
          <button
            type="button"
            class="oide-btn oide-blk-popover-wide"
            aria-pressed={isNegated}
            disabled={hintId !== undefined}
            onClick={() => visit.change(isNegated ? question : negate(expr))}
          >
            {syntaxMode === "python" ? "not" : "nicht"}
          </button>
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
                <ExprText expr={condition} shape="hexagon" syntaxMode={syntaxMode} />
              </button>
            ))}
          </div>
          <RestoreButton
            expr={visit.restorable}
            onRestore={visit.close}
          />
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
  readonly syntaxMode?: BlockSyntaxMode;
  readonly onChange: (expr: ExprNode) => void;
  /** This value is done: whatever comes next is a step of its own. */
  readonly onLeft?: (() => void) | undefined;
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
  syntaxMode = "de",
  onChange,
  onLeft,
}: ExprSlotProps) {
  const { expr, expected, labelDe } = slot;
  const id = useId();
  const hint = getTypeHintDe(expr, expected);
  const hintId = hint === null ? undefined : id;
  const isCondition =
    expected === "boolean" || (expected !== "number" && inferExprType(expr) === "boolean");
  const editable = { slot, hintId, revision, syntaxMode, onChange, onLeft };
  return (
    <>
      {!readOnly && isCondition ? (
        <ConditionSlot {...editable} mode={mode} />
      ) : !readOnly && expr.kind === "string" && expected !== "number" ? (
        <input
          type="text"
          class="oide-blk-field oide-blk-field--text"
          aria-label={labelDe}
          maxLength={512}
          value={expr.value}
          onInput={(e) => onChange({ kind: "string", value: e.currentTarget.value })}
          onBlur={onLeft}
        />
      ) : !readOnly && (expr.kind === "number" || expected !== "string") ? (
        <NumberSlot {...editable} />
      ) : (
        <ExprText expr={expr} shape={isCondition ? "hexagon" : "pill"} syntaxMode={syntaxMode} />
      )}
      {hint !== null ? (
        <span id={hintId} class="oide-blk-hint">
          {hint}
        </span>
      ) : null}
    </>
  );
}
