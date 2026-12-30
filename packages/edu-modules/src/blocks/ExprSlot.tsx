import { ChevronDownIcon } from "@oide/ui";
import { useId, useRef } from "preact/hooks";
import { AngleDial } from "./AngleDial.js";
import type { BlockProgramMode, ExprNode, ProcedureParam, SensorKind } from "./ast.js";
import {
  buildScopedParamLookup,
  formatExprDe,
  formatNumberDe,
  parseNumberDe,
  stepNumber,
  type BlockPart,
} from "./block-registry.js";
import { getTypeHintDe, inferExprType } from "./expr-types.js";
import { SlotPopover } from "./SlotPopover.js";
import { useSlotVisit } from "./use-slot-visit.js";

type SlotPart = Extract<BlockPart, { readonly type: "slot" }>;

interface EditableSlotProps {
  readonly slot: SlotPart;
  /** Set if the value does not fit: id of the text that explains it. */
  readonly hintId: string | undefined;
  readonly revision: number;
  readonly matchingParams: readonly ProcedureParam[];
  readonly allParamsById: ReadonlyMap<string, ProcedureParam> | undefined;
  readonly onChange: (expr: ExprNode) => void;
  readonly onLeft: (() => void) | undefined;
}

/** Hexagon = yes/no question, pill = every other value. */
function ExprText({
  expr,
  shape,
  allParamsById,
  isTrigger = false,
}: {
  readonly expr: ExprNode;
  readonly shape: "hexagon" | "pill";
  readonly allParamsById?: ReadonlyMap<string, ProcedureParam> | undefined;
  readonly isTrigger?: boolean;
}) {
  return (
    <span class="oide-blk-value" data-shape={shape} data-expr-kind={expr.kind}>
      <span>
        {formatExprDe(expr, allParamsById)}
        {isTrigger ? <ChevronDownIcon size={16} /> : null}
      </span>
    </span>
  );
}

function RestoreButton({
  expr,
  allParamsById,
  onRestore,
}: {
  readonly expr: ExprNode | null;
  readonly allParamsById?: ReadonlyMap<string, ProcedureParam> | undefined;
  readonly onRestore: (expr: ExprNode) => void;
}) {
  return expr === null ? null : (
    <button type="button" class="oide-btn oide-blk-popover-wide" onClick={() => onRestore(expr)}>
      Wieder „{formatExprDe(expr, allParamsById)}“ einsetzen
    </button>
  );
}

/** Parameter pills offered inside the slot popover when editing inside a parameterized procedure. */
function ParamPills({
  params,
  selectedParamId,
  shape,
  onSelect,
}: {
  readonly params: readonly ProcedureParam[];
  readonly selectedParamId: string | null;
  readonly shape: "hexagon" | "pill";
  readonly onSelect: (param: ProcedureParam) => void;
}) {
  if (params.length === 0) {
    return null;
  }
  return (
    <div class="oide-blk-param-picker" role="group" aria-label="Parameter einsetzen">
      <p class="oide-blk-param-picker-label">Parameter:</p>
      <div class="oide-blk-param-pills">
        {params.map((param) => (
          <button
            key={param.id}
            type="button"
            class="oide-blk-slot-btn"
            aria-pressed={selectedParamId === param.id}
            onClick={() => onSelect(param)}
          >
            <span class="oide-blk-value" data-shape={shape} data-expr-kind="param_ref">
              <span>{param.name}</span>
            </span>
          </button>
        ))}
      </div>
    </div>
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

const isNumberOrParam = (matchingParams: readonly ProcedureParam[]) => (expr: ExprNode): boolean =>
  expr.kind === "number" ||
  (expr.kind === "param_ref" && matchingParams.some((p) => p.id === expr.paramId));

/**
 * Shows exactly what is typed until the slot is left. Saving waits while the text is no number or
 * too small ("0" on the way to "0,5"); the block itself decides how to round the value.
 */
function NumberSlot({
  slot,
  hintId,
  revision,
  matchingParams,
  allParamsById,
  onChange,
  onLeft,
}: EditableSlotProps) {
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
    isSimple: isNumberOrParam(matchingParams),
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
  const selectedParamId = expr.kind === "param_ref" ? expr.paramId : null;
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
          aria-label={`${labelDe}: ${formatExprDe(expr, allParamsById)}`}
          aria-haspopup="dialog"
          aria-expanded={visit.isOpen}
          aria-describedby={hintId}
          onClick={() => (visit.isOpen ? visit.close() : visit.open())}
        >
          <ExprText expr={expr} shape="pill" allParamsById={allParamsById} isTrigger />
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
              <ParamPills
                params={matchingParams}
                selectedParamId={selectedParamId}
                shape="pill"
                onSelect={(param) => visit.close({ kind: "param_ref", paramId: param.id })}
              />
              {slot.expected === "any" ? (
                <button
                  type="button"
                  class="oide-btn oide-blk-popover-wide"
                  onClick={() => visit.close({ kind: "string", value: "" })}
                >
                  Stattdessen einen Text eingeben
                </button>
              ) : null}
              <RestoreButton
                expr={visit.restorable}
                allParamsById={allParamsById}
                onRestore={visit.close}
              />
            </>
          ) : (
            <>
              <p class="oide-blk-popover-title">
                Hier steht „{formatExprDe(expr, allParamsById)}“.
              </p>
              <ParamPills
                params={matchingParams}
                selectedParamId={selectedParamId}
                shape="pill"
                onSelect={(param) => visit.close({ kind: "param_ref", paramId: param.id })}
              />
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
              {slot.expected === "any" ? (
                <button
                  type="button"
                  class="oide-btn oide-blk-popover-wide"
                  onClick={() => visit.close({ kind: "string", value: "" })}
                >
                  Stattdessen einen Text eingeben
                </button>
              ) : null}
              <RestoreButton
                expr={visit.restorable}
                allParamsById={allParamsById}
                onRestore={visit.close}
              />
            </>
          )}
        </SlotPopover>
      ) : null}
    </span>
  );
}

/** Text slot with parameter pill support when editing inside a parameterized procedure. */
function StringSlot({
  slot,
  hintId,
  revision,
  matchingParams,
  allParamsById,
  onChange,
  onLeft,
}: EditableSlotProps) {
  const { expr, labelDe } = slot;
  const isLiteral = expr.kind === "string";
  const selectedParamId = expr.kind === "param_ref" ? expr.paramId : null;
  const visit = useSlotVisit({
    expr,
    revision,
    isRightKind: hintId === undefined,
    isSimple: (candidate) =>
      candidate.kind === "string" ||
      (candidate.kind === "param_ref" && matchingParams.some((p) => p.id === candidate.paramId)),
    onChange,
    onLeft,
  });

  // When no parameters are in scope, no type switch is offered, and nothing can be restored, keep a bare inline input.
  if (
    isLiteral &&
    matchingParams.length === 0 &&
    visit.restorable === null &&
    slot.expected !== "any"
  ) {
    return (
      <input
        type="text"
        class="oide-blk-field oide-blk-field--text"
        aria-label={labelDe}
        maxLength={512}
        value={expr.value}
        onInput={(e) => onChange({ kind: "string", value: e.currentTarget.value })}
        onBlur={onLeft}
      />
    );
  }

  return (
    <span {...visit.slotProps}>
      {isLiteral ? (
        <input
          data-slot-trigger
          type="text"
          class="oide-blk-field oide-blk-field--text"
          aria-label={labelDe}
          aria-describedby={hintId}
          maxLength={512}
          value={expr.value}
          onInput={(e) => {
            visit.touch();
            visit.change({ kind: "string", value: e.currentTarget.value });
          }}
          onClick={() => {
            if (!visit.isOpen) {
              visit.open();
            }
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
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
          aria-label={`${labelDe}: ${formatExprDe(expr, allParamsById)}`}
          aria-haspopup="dialog"
          aria-expanded={visit.isOpen}
          aria-describedby={hintId}
          onClick={() => (visit.isOpen ? visit.close() : visit.open())}
        >
          <ExprText expr={expr} shape="pill" allParamsById={allParamsById} isTrigger />
        </button>
      )}
      {visit.isOpen ? (
        <SlotPopover labelDe={labelDe} slotRef={visit.slotRef}>
          <p class="oide-blk-popover-title">
            {labelDe}: <strong>{formatExprDe(expr, allParamsById)}</strong>
          </p>
          <ParamPills
            params={matchingParams}
            selectedParamId={selectedParamId}
            shape="pill"
            onSelect={(param) => visit.close({ kind: "param_ref", paramId: param.id })}
          />
          {!isLiteral ? (
            <button
              type="button"
              class="oide-btn oide-blk-popover-wide"
              onClick={() => visit.close({ kind: "string", value: "" })}
            >
              Stattdessen einen Text eingeben
            </button>
          ) : null}
          {slot.expected === "any" ? (
            <button
              type="button"
              class="oide-btn oide-blk-popover-wide"
              onClick={() => visit.close({ kind: "number", value: 0 })}
            >
              Stattdessen eine Zahl eingeben
            </button>
          ) : null}
          <RestoreButton
            expr={visit.restorable}
            allParamsById={allParamsById}
            onRestore={visit.close}
          />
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
  if (a.kind === "sensor") {
    return b.kind === "sensor" && a.sensor === b.sensor;
  }
  if (a.kind === "param_ref") {
    return b.kind === "param_ref" && a.paramId === b.paramId;
  }
  return a.kind === "boolean" && b.kind === "boolean" && a.value === b.value;
}

function ConditionSlot({
  slot,
  hintId,
  mode,
  revision,
  matchingParams,
  allParamsById,
  onChange,
  onLeft,
}: EditableSlotProps & { readonly mode: BlockProgramMode }) {
  const { expr, labelDe } = slot;
  const { isNegated, question } = splitNegation(expr);
  // Only boolean parameters are valid conditions; non-boolean params in `expected === "any"` are
  // offered separately so they can never be negated into an invalid condition.
  const booleanParams = matchingParams.filter((param) => param.type === "boolean");
  const otherParams =
    slot.expected === "any" ? matchingParams.filter((param) => param.type !== "boolean") : [];
  const conditions: readonly ExprNode[] = [
    ...booleanParams.map((param): ExprNode => ({ kind: "param_ref", paramId: param.id })),
    ...getConditions(mode),
  ];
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
        aria-label={`${labelDe}: ${formatExprDe(expr, allParamsById)}`}
        aria-haspopup="dialog"
        aria-expanded={visit.isOpen}
        aria-describedby={hintId}
        onClick={() => (visit.isOpen ? visit.close() : visit.open())}
      >
        <ExprText expr={expr} shape="hexagon" allParamsById={allParamsById} isTrigger />
      </button>
      {visit.isOpen ? (
        <SlotPopover labelDe={labelDe} slotRef={visit.slotRef}>
          <p class="oide-blk-popover-title">
            {labelDe}: <strong>{formatExprDe(expr, allParamsById)}</strong>
          </p>
          <button
            type="button"
            class="oide-btn oide-blk-popover-wide"
            aria-pressed={isNegated}
            disabled={hintId !== undefined}
            onClick={() => visit.change(isNegated ? question : negate(expr))}
          >
            nicht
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
                <ExprText expr={condition} shape="hexagon" allParamsById={allParamsById} />
              </button>
            ))}
          </div>
          {otherParams.length > 0 ? (
            <ParamPills
              params={otherParams}
              selectedParamId={null}
              shape="pill"
              onSelect={(param) => visit.close({ kind: "param_ref", paramId: param.id })}
            />
          ) : null}
          {slot.expected === "any" ? (
            <>
              <button
                type="button"
                class="oide-btn oide-blk-popover-wide"
                onClick={() => visit.close({ kind: "number", value: 0 })}
              >
                Stattdessen eine Zahl eingeben
              </button>
              <button
                type="button"
                class="oide-btn oide-blk-popover-wide"
                onClick={() => visit.close({ kind: "string", value: "" })}
              >
                Stattdessen einen Text eingeben
              </button>
            </>
          ) : null}
          <RestoreButton
            expr={visit.restorable}
            allParamsById={allParamsById}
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
  /** Typed parameters in scope for this block (empty when outside a procedure). */
  readonly availableParams?: readonly ProcedureParam[];
  /** Lookup table of all procedure parameters in the document for formatting `param_ref`. */
  readonly allParamsById?: ReadonlyMap<string, ProcedureParam> | undefined;
  /** Typed text and an open box only last as long as this stays the same. */
  readonly revision: number;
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
  availableParams = [],
  allParamsById,
  revision,
  onChange,
  onLeft,
}: ExprSlotProps) {
  const { expr, expected } = slot;
  const id = useId();
  const hint = getTypeHintDe(expr, expected, availableParams);
  const hintId = hint === null ? undefined : id;
  const scopeParamTypes =
    availableParams.length > 0
      ? new Map(availableParams.map((param) => [param.id, param.type]))
      : undefined;
  // Prefer enclosing procedure's parameters over document-wide fallback when param ids match.
  const paramLookup = buildScopedParamLookup(availableParams, allParamsById);
  const exprType = inferExprType(expr, scopeParamTypes);
  const isCondition =
    expected === "boolean" || (expected === "any" && exprType === "boolean");
  const isText =
    expected === "string" ||
    (expected === "any" && (expr.kind === "string" || exprType === "string"));
  const matchingParams = availableParams.filter(
    (param) => expected === "any" || param.type === expected,
  );
  const editable: EditableSlotProps = {
    slot,
    hintId,
    revision,
    matchingParams,
    allParamsById: paramLookup,
    onChange,
    onLeft,
  };
  return (
    <>
      {!readOnly && isCondition ? (
        <ConditionSlot {...editable} mode={mode} />
      ) : !readOnly && isText ? (
        <StringSlot {...editable} />
      ) : !readOnly && (expr.kind === "number" || expected !== "string") ? (
        <NumberSlot {...editable} />
      ) : (
        <ExprText expr={expr} shape={isCondition ? "hexagon" : "pill"} allParamsById={paramLookup} />
      )}
      {hint !== null ? (
        <span id={hintId} class="oide-blk-hint">
          {hint}
        </span>
      ) : null}
    </>
  );
}
