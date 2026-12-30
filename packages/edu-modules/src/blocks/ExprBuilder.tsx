import { useState } from "preact/hooks";
import type { BinaryOp, BlockProgramMode, ExprNode, SensorKind } from "./ast.js";
import {
  BINARY_OP_ARIA_DE,
  BINARY_OP_BUTTON_DE,
  formatExprDe,
  formatNumberDe,
  parseNumberDe,
  type SlotType,
} from "./block-registry.js";
import {
  ARITHMETIC_OPERATORS,
  COMPARISON_OPERATORS,
  filterAllowedOperators,
  getExprNestingDepth,
  inferExprType,
  isEditableExprDepth,
  isOperatorAllowed,
  LOGIC_OPERATORS,
  MAX_EDITABLE_EXPR_DEPTH,
  validateExprForSlot,
  type ExprType,
} from "./expr-types.js";

const TURTLE_NUMBER_SENSORS: readonly SensorKind[] = ["turtle_x", "turtle_y", "turtle_heading"];
const GRID_BOOLEAN_SENSORS: readonly SensorKind[] = [
  "grid_front_clear",
  "grid_left_clear",
  "grid_right_clear",
  "grid_on_item",
  "grid_on_goal",
  "grid_is_marked",
];

export function getSensorsForSlot(
  mode: BlockProgramMode,
  expected: SlotType,
): readonly SensorKind[] {
  if (mode === "turtle") {
    return expected === "boolean" ? [] : TURTLE_NUMBER_SENSORS;
  }
  return expected === "number" ? [] : GRID_BOOLEAN_SENSORS;
}

/** Whether a slot has at least one expression option beyond a plain literal. */
export function hasExpressionOptions(
  expected: SlotType,
  mode: BlockProgramMode,
  allowVariables: boolean,
  allowedOperators?: readonly string[],
): boolean {
  const arithOps = filterAllowedOperators(ARITHMETIC_OPERATORS, allowedOperators);
  const compOps = filterAllowedOperators(COMPARISON_OPERATORS, allowedOperators);
  const logicOps = filterAllowedOperators(LOGIC_OPERATORS, allowedOperators);
  const sensors = getSensorsForSlot(mode, expected);
  switch (expected) {
    case "number":
      return allowVariables || sensors.length > 0 || arithOps.length > 0;
    case "boolean":
      return allowVariables || compOps.length > 0 || logicOps.length > 0;
    case "string":
      return allowVariables || sensors.length > 0 || isOperatorAllowed("+", allowedOperators);
    case "any":
      return true;
  }
}

function getVarTypeCompatibilityHint(
  varName: string,
  expected: SlotType,
  variableTypes?: Readonly<Record<string, ExprType>>,
): string | null {
  if (variableTypes === undefined || !Object.hasOwn(variableTypes, varName)) {
    return null;
  }
  const inferred = variableTypes[varName];
  if (expected === "number" && inferred === "string") {
    return `„${varName}“ enthält Text (keine Zahl).`;
  }
  if (expected === "number" && inferred === "boolean") {
    return `„${varName}“ enthält einen Wahrheitswert (keine Zahl).`;
  }
  if (expected === "boolean" && inferred === "number") {
    return `„${varName}“ enthält eine Zahl — nutze einen Vergleich (z. B. ${varName} = 0).`;
  }
  if (expected === "boolean" && inferred === "string") {
    return `„${varName}“ enthält Text — nutze einen Vergleich.`;
  }
  return null;
}

const isArithmeticOp = (op: BinaryOp): boolean => ARITHMETIC_OPERATORS.includes(op);
const isComparisonOp = (op: BinaryOp): boolean => COMPARISON_OPERATORS.includes(op);
const isLogicOp = (op: BinaryOp): boolean => LOGIC_OPERATORS.includes(op);

function isStringConcatExpr(
  expr: ExprNode,
  expected: SlotType,
  variableTypes?: Readonly<Record<string, ExprType>>,
): boolean {
  return (
    expr.kind === "binary" &&
    expr.op === "+" &&
    (expected === "string" || inferExprType(expr, { variableTypes }) === "string")
  );
}

function isCompatibleVariable(
  name: string,
  expected: SlotType,
  variableTypes?: Readonly<Record<string, ExprType>>,
): boolean {
  return getVarTypeCompatibilityHint(name, expected, variableTypes) === null;
}

function defaultLeafFor(
  expected: SlotType,
  mode: BlockProgramMode,
  variables: readonly string[],
  allowVariables: boolean,
  variableTypes?: Readonly<Record<string, ExprType>>,
): ExprNode {
  if (expected === "boolean") {
    return mode === "grid"
      ? { kind: "sensor", sensor: "grid_front_clear" }
      : { kind: "boolean", value: true };
  }
  if (expected === "string") {
    return { kind: "string", value: "" };
  }
  if (allowVariables) {
    const firstVar = variables.find((v) => isCompatibleVariable(v, expected, variableTypes));
    if (firstVar !== undefined) {
      return { kind: "var", name: firstVar };
    }
  }
  return { kind: "number", value: 0 };
}

function buildConcatExpr(
  seed: ExprNode,
  maxSeedDepth: number,
  mode: BlockProgramMode,
  variables: readonly string[],
  allowVariables: boolean,
  variableTypes?: Readonly<Record<string, ExprType>>,
): ExprNode {
  const seedDepth = getExprNestingDepth(seed);
  const seedType = inferExprType(seed, { variableTypes });
  // Guarantee at least one string operand so `expected="any"` keeps this classified as `"concat"`.
  if (seedDepth <= maxSeedDepth && seedType === "string") {
    return {
      kind: "binary",
      op: "+",
      left: seed,
      right: defaultLeafFor("number", mode, variables, allowVariables, variableTypes),
    };
  }
  return {
    kind: "binary",
    op: "+",
    left: { kind: "string", value: "" },
    right:
      seedDepth <= maxSeedDepth
        ? seed
        : defaultLeafFor("number", mode, variables, allowVariables, variableTypes),
  };
}

function NumberOperandInput({
  labelDe,
  value,
  onChange,
}: {
  readonly labelDe: string;
  readonly value: number;
  readonly onChange: (next: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? formatNumberDe(value);
  return (
    <input
      type="text"
      inputMode="decimal"
      autocomplete="off"
      class="oide-blk-expr-input oide-blk-expr-input--number"
      aria-label={labelDe}
      value={shown}
      onInput={(e) => {
        const raw = e.currentTarget.value;
        setDraft(raw);
        const parsed = parseNumberDe(raw);
        if (parsed !== null) {
          onChange(parsed);
        }
      }}
      onBlur={() => setDraft(null)}
    />
  );
}

function OperatorButtons({
  labelDe,
  operators,
  current,
  onSelect,
}: {
  readonly labelDe: string;
  readonly operators: readonly BinaryOp[];
  readonly current: BinaryOp;
  readonly onSelect: (op: BinaryOp) => void;
}) {
  return (
    <div class="oide-blk-expr-ops" role="group" aria-label={labelDe}>
      {operators.map((op) => (
        <button
          key={op}
          type="button"
          class="oide-btn"
          aria-label={BINARY_OP_ARIA_DE[op]}
          aria-pressed={current === op}
          onClick={() => onSelect(op)}
        >
          {BINARY_OP_BUTTON_DE[op]}
        </button>
      ))}
    </div>
  );
}

type OperandKind =
  | "number"
  | "string"
  | "boolean"
  | "var"
  | "sensor"
  | "arith"
  | "compare"
  | "logic"
  | "not"
  | "concat"
  | "custom";

interface OperatorCapabilities {
  readonly arithOps: readonly BinaryOp[];
  readonly compOps: readonly BinaryOp[];
  readonly logicOps: readonly BinaryOp[];
  readonly allowNot: boolean;
  readonly allowConcat: boolean;
}

function getOperatorCapabilities(allowedOperators?: readonly string[]): OperatorCapabilities {
  return {
    arithOps: filterAllowedOperators(ARITHMETIC_OPERATORS, allowedOperators),
    compOps: filterAllowedOperators(COMPARISON_OPERATORS, allowedOperators),
    logicOps: filterAllowedOperators(LOGIC_OPERATORS, allowedOperators),
    allowNot: isOperatorAllowed("not", allowedOperators),
    allowConcat: isOperatorAllowed("+", allowedOperators),
  };
}

function classifyOperand(
  expr: ExprNode,
  expected: SlotType,
  canNest: boolean,
  caps: OperatorCapabilities,
  variableTypes?: Readonly<Record<string, ExprType>>,
): OperandKind {
  switch (expr.kind) {
    case "number":
      return expected === "boolean" ? "custom" : "number";
    case "string":
      return expected === "number" || expected === "boolean" ? "custom" : "string";
    case "boolean":
      return expected === "number" ? "custom" : "boolean";
    case "var":
      return "var";
    case "sensor":
      return "sensor";
    case "unary":
      return canNest &&
        caps.allowNot &&
        expr.op === "not" &&
        (expected === "boolean" || expected === "any")
        ? "not"
        : "custom";
    case "binary":
      if (!canNest) {
        return "custom";
      }
      if (
        (expected === "string" || expected === "any") &&
        caps.allowConcat &&
        isStringConcatExpr(expr, expected, variableTypes)
      ) {
        return "concat";
      }
      if (
        isArithmeticOp(expr.op) &&
        (expected === "number" || expected === "any") &&
        caps.arithOps.length > 0
      ) {
        return "arith";
      }
      if (
        isComparisonOp(expr.op) &&
        (expected === "boolean" || expected === "any") &&
        caps.compOps.length > 0
      ) {
        return "compare";
      }
      if (
        isLogicOp(expr.op) &&
        (expected === "boolean" || expected === "any") &&
        caps.logicOps.length > 0
      ) {
        return "logic";
      }
      return "custom";
  }
}

interface OperandSharedProps {
  readonly mode: BlockProgramMode;
  readonly variables: readonly string[];
  readonly variableTypes?: Readonly<Record<string, ExprType>> | undefined;
  readonly allowVariables: boolean;
  readonly allowedOperators?: readonly string[] | undefined;
}

interface BinaryOperandsProps extends OperandSharedProps {
  readonly expr: Extract<ExprNode, { readonly kind: "binary" }>;
  readonly operators?: readonly BinaryOp[];
  readonly operatorLabelDe?: string;
  readonly operandExpected: SlotType;
  readonly canNest: boolean;
  readonly onChange: (next: ExprNode) => void;
}

function BinaryOperands({
  expr,
  operators,
  operatorLabelDe,
  operandExpected,
  mode,
  variables,
  variableTypes,
  allowVariables,
  allowedOperators,
  canNest,
  onChange,
}: BinaryOperandsProps) {
  return (
    <>
      {operators !== undefined && operatorLabelDe !== undefined ? (
        <OperatorButtons
          labelDe={operatorLabelDe}
          operators={operators}
          current={expr.op}
          onSelect={(op) => onChange({ ...expr, op })}
        />
      ) : null}
      <OperandEditor
        labelDe="Links"
        expr={expr.left}
        expected={operandExpected}
        mode={mode}
        variables={variables}
        variableTypes={variableTypes}
        allowVariables={allowVariables}
        allowedOperators={allowedOperators}
        canNest={canNest}
        onChange={(left) => onChange({ ...expr, left })}
      />
      <OperandEditor
        labelDe="Rechts"
        expr={expr.right}
        expected={operandExpected}
        mode={mode}
        variables={variables}
        variableTypes={variableTypes}
        allowVariables={allowVariables}
        allowedOperators={allowedOperators}
        canNest={canNest}
        onChange={(right) => onChange({ ...expr, right })}
      />
    </>
  );
}

interface OperandEditorProps extends OperandSharedProps {
  readonly labelDe: string;
  readonly expr: ExprNode;
  readonly expected: SlotType;
  /** `true` at level 1 (allows one more level); `false` at level 2 (atomic leaves only). */
  readonly canNest: boolean;
  readonly onChange: (next: ExprNode) => void;
}

function OperandEditor({
  labelDe,
  expr,
  expected,
  mode,
  variables,
  variableTypes,
  allowVariables,
  allowedOperators,
  canNest,
  onChange,
}: OperandEditorProps) {
  const sensors = getSensorsForSlot(mode, expected);
  const caps = getOperatorCapabilities(allowedOperators);
  const { arithOps, compOps, logicOps, allowNot, allowConcat } = caps;
  const compatibleVariables = variables.filter((v) =>
    isCompatibleVariable(v, expected, variableTypes),
  );
  const kind = classifyOperand(expr, expected, canNest, caps, variableTypes);
  const shared: OperandSharedProps = {
    mode,
    variables,
    variableTypes,
    allowVariables,
    allowedOperators,
  };

  const kindOptions: { readonly value: OperandKind; readonly labelDe: string }[] = [];
  if (kind === "custom") {
    kindOptions.push({ value: "custom", labelDe: `Aktuell: ${formatExprDe(expr)}` });
  }
  if (expected !== "boolean") {
    kindOptions.push({ value: "number", labelDe: "Zahl" });
  }
  if (expected === "string" || expected === "any") {
    kindOptions.push({ value: "string", labelDe: "Text" });
  }
  if (expected === "boolean" || expected === "any") {
    kindOptions.push({ value: "boolean", labelDe: "Ja / Nein" });
  }
  if ((allowVariables && compatibleVariables.length > 0) || kind === "var") {
    kindOptions.push({ value: "var", labelDe: "Variable" });
  }
  if (sensors.length > 0 || kind === "sensor") {
    kindOptions.push({ value: "sensor", labelDe: "Sensor" });
  }
  if (canNest && (expected === "number" || expected === "any") && arithOps.length > 0) {
    kindOptions.push({ value: "arith", labelDe: "Rechnung (Ebene 2)" });
  }
  if (canNest && (expected === "string" || expected === "any") && allowConcat) {
    kindOptions.push({ value: "concat", labelDe: "Text + Wert (Ebene 2)" });
  }
  if (canNest && (expected === "boolean" || expected === "any") && compOps.length > 0) {
    kindOptions.push({ value: "compare", labelDe: "Vergleich (Ebene 2)" });
  }
  if (canNest && (expected === "boolean" || expected === "any") && logicOps.length > 0) {
    kindOptions.push({ value: "logic", labelDe: "und / oder (Ebene 2)" });
  }
  if (canNest && (expected === "boolean" || expected === "any") && allowNot) {
    kindOptions.push({ value: "not", labelDe: "nicht …" });
  }

  const switchKind = (nextKind: OperandKind) => {
    if (nextKind === kind || nextKind === "custom") {
      return;
    }
    switch (nextKind) {
      case "number":
        onChange({ kind: "number", value: 0 });
        return;
      case "string":
        onChange({ kind: "string", value: "" });
        return;
      case "boolean":
        onChange({ kind: "boolean", value: true });
        return;
      case "var": {
        const picked = compatibleVariables[0];
        if (picked !== undefined) {
          onChange({ kind: "var", name: picked });
        }
        return;
      }
      case "sensor": {
        const firstSensor = sensors[0];
        if (firstSensor !== undefined) {
          onChange({ kind: "sensor", sensor: firstSensor });
        }
        return;
      }
      case "arith": {
        const op = arithOps[0];
        if (op === undefined) {
          return;
        }
        const exprType = inferExprType(expr, { variableTypes });
        const left: ExprNode =
          getExprNestingDepth(expr) === 0 && (exprType === "number" || exprType === "unknown")
            ? expr
            : defaultLeafFor("number", mode, variables, allowVariables, variableTypes);
        onChange({ kind: "binary", op, left, right: { kind: "number", value: 1 } });
        return;
      }
      case "concat":
        onChange(buildConcatExpr(expr, 0, mode, variables, allowVariables, variableTypes));
        return;
      case "compare": {
        const op = compOps[0];
        if (op === undefined) {
          return;
        }
        onChange({
          kind: "binary",
          op,
          left: defaultLeafFor("number", mode, variables, allowVariables, variableTypes),
          right: { kind: "number", value: 0 },
        });
        return;
      }
      case "logic": {
        const op = logicOps[0];
        if (op === undefined) {
          return;
        }
        const exprType = inferExprType(expr, { variableTypes });
        const left: ExprNode =
          getExprNestingDepth(expr) === 0 && (exprType === "boolean" || exprType === "unknown")
            ? expr
            : defaultLeafFor("boolean", mode, variables, allowVariables, variableTypes);
        const right = defaultLeafFor("boolean", mode, variables, allowVariables, variableTypes);
        onChange({ kind: "binary", op, left, right });
        return;
      }
      case "not": {
        const exprType = inferExprType(expr, { variableTypes });
        const inner: ExprNode =
          getExprNestingDepth(expr) === 0 && (exprType === "boolean" || exprType === "unknown")
            ? expr
            : defaultLeafFor("boolean", mode, variables, allowVariables, variableTypes);
        onChange({ kind: "unary", op: "not", arg: inner });
        return;
      }
    }
  };

  const varOptions =
    expr.kind === "var" && !variables.includes(expr.name) ? [expr.name, ...variables] : variables;
  const sensorOptions =
    expr.kind === "sensor" && !sensors.includes(expr.sensor) ? [expr.sensor, ...sensors] : sensors;

  return (
    <div class={canNest ? "oide-blk-operand" : "oide-blk-operand oide-blk-operand--leaf"}>
      <div class="oide-blk-operand-head">
        <span class="oide-blk-operand-label">{labelDe}</span>
        <select
          class="oide-select oide-blk-expr-select"
          aria-label={`${labelDe}: Art`}
          value={kind}
          onChange={(e) => switchKind(e.currentTarget.value as OperandKind)}
        >
          {kindOptions.map((option) => (
            <option key={option.value} value={option.value}>
              {option.labelDe}
            </option>
          ))}
        </select>
      </div>

      {kind === "number" && expr.kind === "number" ? (
        <NumberOperandInput
          labelDe={`${labelDe}: Zahl`}
          value={expr.value}
          onChange={(value) => onChange({ kind: "number", value })}
        />
      ) : kind === "string" && expr.kind === "string" ? (
        <input
          type="text"
          class="oide-blk-expr-input"
          aria-label={`${labelDe}: Text`}
          maxLength={512}
          value={expr.value}
          onInput={(e) => onChange({ kind: "string", value: e.currentTarget.value })}
        />
      ) : kind === "boolean" && expr.kind === "boolean" ? (
        <select
          class="oide-select oide-blk-expr-select"
          aria-label={`${labelDe}: Wahrheitswert`}
          value={expr.value ? "true" : "false"}
          onChange={(e) => onChange({ kind: "boolean", value: e.currentTarget.value === "true" })}
        >
          <option value="true">wahr</option>
          <option value="false">falsch</option>
        </select>
      ) : kind === "var" && expr.kind === "var" ? (
        <select
          class="oide-select oide-blk-expr-select"
          aria-label={`${labelDe}: Variable`}
          value={expr.name}
          disabled={!allowVariables}
          onChange={(e) => onChange({ kind: "var", name: e.currentTarget.value })}
        >
          {varOptions.map((name) => {
            const incompat = getVarTypeCompatibilityHint(name, expected, variableTypes);
            return (
              <option key={name} value={name} disabled={incompat !== null && name !== expr.name}>
                {incompat !== null ? `${name} (passt nicht)` : name}
              </option>
            );
          })}
        </select>
      ) : kind === "sensor" && expr.kind === "sensor" ? (
        <select
          class="oide-select oide-blk-expr-select"
          aria-label={`${labelDe}: Sensor`}
          value={expr.sensor}
          onChange={(e) => onChange({ kind: "sensor", sensor: e.currentTarget.value as SensorKind })}
        >
          {sensorOptions.map((sensor) => (
            <option key={sensor} value={sensor}>
              {formatExprDe({ kind: "sensor", sensor })}
            </option>
          ))}
        </select>
      ) : kind === "arith" && expr.kind === "binary" ? (
        <div class="oide-blk-operand--nested">
          <BinaryOperands
            {...shared}
            expr={expr}
            operators={arithOps}
            operatorLabelDe={`${labelDe}: Rechenzeichen`}
            operandExpected="number"
            canNest={false}
            onChange={onChange}
          />
        </div>
      ) : kind === "concat" && expr.kind === "binary" ? (
        <div class="oide-blk-operand--nested">
          <BinaryOperands
            {...shared}
            expr={expr}
            operandExpected="any"
            canNest={false}
            onChange={onChange}
          />
        </div>
      ) : kind === "compare" && expr.kind === "binary" ? (
        <div class="oide-blk-operand--nested">
          <BinaryOperands
            {...shared}
            expr={expr}
            operators={compOps}
            operatorLabelDe={`${labelDe}: Vergleichszeichen`}
            operandExpected={expr.op === "==" || expr.op === "!=" ? "any" : "number"}
            canNest={false}
            onChange={onChange}
          />
        </div>
      ) : kind === "logic" && expr.kind === "binary" ? (
        <div class="oide-blk-operand--nested">
          <BinaryOperands
            {...shared}
            expr={expr}
            operators={logicOps}
            operatorLabelDe={`${labelDe}: Verknüpfung`}
            operandExpected="boolean"
            canNest={false}
            onChange={onChange}
          />
        </div>
      ) : kind === "not" && expr.kind === "unary" ? (
        <div class="oide-blk-operand--nested">
          <OperandEditor
            {...shared}
            labelDe="nicht"
            expr={expr.arg}
            expected="boolean"
            canNest={false}
            onChange={(arg) => onChange({ kind: "unary", op: "not", arg })}
          />
        </div>
      ) : null}
    </div>
  );
}

type BuilderMode = "var" | "sensor" | "arith" | "compare" | "logic" | "concat" | "literal";

interface ModeOption {
  readonly id: BuilderMode;
  readonly labelDe: string;
}

function getAvailableModes(
  expected: SlotType,
  mode: BlockProgramMode,
  allowVariables: boolean,
  allowedOperators?: readonly string[],
): readonly ModeOption[] {
  const { arithOps, compOps, logicOps, allowConcat } = getOperatorCapabilities(allowedOperators);
  const sensors = getSensorsForSlot(mode, expected);
  const modes: ModeOption[] = [];

  if (expected === "boolean") {
    if (compOps.length > 0) modes.push({ id: "compare", labelDe: "Vergleich" });
    if (logicOps.length > 0) modes.push({ id: "logic", labelDe: "und / oder" });
    if (allowVariables) modes.push({ id: "var", labelDe: "Variable" });
    return modes;
  }
  if (expected === "any") modes.push({ id: "literal", labelDe: "Wert" });
  if (allowVariables) modes.push({ id: "var", labelDe: "Variable" });
  if (sensors.length > 0) modes.push({ id: "sensor", labelDe: "Sensor" });
  if ((expected === "number" || expected === "any") && arithOps.length > 0) {
    modes.push({ id: "arith", labelDe: "Rechnung" });
  }
  if ((expected === "string" || expected === "any") && allowConcat) {
    modes.push({ id: "concat", labelDe: "Text + Wert" });
  }
  if (expected === "any" && compOps.length > 0) modes.push({ id: "compare", labelDe: "Vergleich" });
  if (expected === "any" && logicOps.length > 0) modes.push({ id: "logic", labelDe: "und / oder" });
  return modes;
}

function detectInitialMode(
  expr: ExprNode,
  expected: SlotType,
  modes: readonly ModeOption[],
  variableTypes?: Readonly<Record<string, ExprType>>,
): BuilderMode | null {
  const has = (id: BuilderMode) => modes.some((m) => m.id === id);
  const inner =
    (expected === "boolean" || expected === "any") && expr.kind === "unary" && expr.op === "not"
      ? expr.arg
      : expr;
  if (inner.kind === "binary") {
    if (
      (expected === "string" || expected === "any") &&
      isStringConcatExpr(inner, expected, variableTypes) &&
      has("concat")
    ) {
      return "concat";
    }
    if (isArithmeticOp(inner.op) && has("arith")) return "arith";
    if (isComparisonOp(inner.op) && has("compare")) return "compare";
    if (isLogicOp(inner.op) && has("logic")) return "logic";
  }
  if (inner.kind === "var" && has("var")) return "var";
  if (inner.kind === "sensor" && has("sensor")) return "sensor";
  if (
    expected === "any" &&
    (inner.kind === "number" || inner.kind === "string" || inner.kind === "boolean") &&
    has("literal")
  ) {
    return "literal";
  }
  return modes[0]?.id ?? null;
}

export interface ExprBuilderProps {
  readonly expr: ExprNode;
  readonly expected: SlotType;
  readonly slotLabelDe?: string;
  readonly mode: BlockProgramMode;
  readonly variables: readonly string[];
  readonly variableTypes?: Readonly<Record<string, ExprType>> | undefined;
  readonly allowVariables: boolean;
  readonly allowedOperators?: readonly string[] | undefined;
  readonly onChange: (next: ExprNode) => void;
  /** Called before replacing a >=3-level expression so focus stays inside the popover. */
  readonly onBeforeReplace?: (() => void) | undefined;
  readonly onCreateVariable?: ((name: string) => string | null) | undefined;
  readonly onDone?: (() => void) | undefined;
}

/**
 * Structured 2-level expression editor rendered inside `SlotPopover` (#168).
 * Supports variables, mode sensors, arithmetic (`+`, `−`, `×`, `÷`, `%`), comparisons,
 * `und`/`oder`, and `nicht`. Preserves depth >= 3 expressions read-only until explicitly replaced.
 */
export function ExprBuilder({
  expr,
  expected,
  slotLabelDe,
  mode,
  variables,
  variableTypes,
  allowVariables,
  allowedOperators,
  onChange,
  onBeforeReplace,
  onCreateVariable,
  onDone,
}: ExprBuilderProps) {
  const modes = getAvailableModes(expected, mode, allowVariables, allowedOperators);
  const [activeMode, setActiveMode] = useState<BuilderMode | null>(() =>
    detectInitialMode(expr, expected, modes, variableTypes),
  );
  const [newVarName, setNewVarName] = useState("");
  const [newVarError, setNewVarError] = useState<string | null>(null);

  const { arithOps, compOps, logicOps, allowNot, allowConcat } =
    getOperatorCapabilities(allowedOperators);
  const sensors = getSensorsForSlot(mode, expected);
  const shared: OperandSharedProps = {
    mode,
    variables,
    variableTypes,
    allowVariables,
    allowedOperators,
  };

  const canUnwrapNot = expected === "boolean" || expected === "any";
  const isNegated = canUnwrapNot && expr.kind === "unary" && expr.op === "not";
  const effective = isNegated ? expr.arg : expr;
  const wrapNegation = (next: ExprNode): ExprNode =>
    isNegated ? { kind: "unary", op: "not", arg: next } : next;
  const inferred = inferExprType(expr, { variableTypes });
  const showNotToggle =
    (allowNot || isNegated) &&
    (expected === "boolean" || (expected === "any" && (isNegated || inferred === "boolean")));

  const validation = validateExprForSlot(expr, expected, {
    ...(variableTypes !== undefined ? { variableTypes } : {}),
    ...(slotLabelDe !== undefined ? { slotLabelDe } : {}),
  });

  if (!isEditableExprDepth(expr, expected)) {
    const depth = getExprNestingDepth(effective);
    const buildReplacement = (): ExprNode => {
      if (expected === "boolean") {
        if (compOps.length > 0) {
          return {
            kind: "binary",
            op: compOps[0]!,
            left: defaultLeafFor("number", mode, variables, allowVariables, variableTypes),
            right: { kind: "number", value: 0 },
          };
        }
        if (logicOps.length > 0) {
          return {
            kind: "binary",
            op: logicOps[0]!,
            left: defaultLeafFor("boolean", mode, variables, allowVariables, variableTypes),
            right: defaultLeafFor("boolean", mode, variables, allowVariables, variableTypes),
          };
        }
      }
      if (expected === "number" && arithOps.length > 0) {
        return {
          kind: "binary",
          op: arithOps[0]!,
          left: defaultLeafFor("number", mode, variables, allowVariables, variableTypes),
          right: { kind: "number", value: 1 },
        };
      }
      if (expected === "string" && allowConcat) {
        return buildConcatExpr(
          { kind: "string", value: "" },
          0,
          mode,
          variables,
          allowVariables,
          variableTypes,
        );
      }
      return defaultLeafFor(expected, mode, variables, allowVariables, variableTypes);
    };
    return (
      <div class="oide-blk-expr-builder oide-blk-expr-deep">
        <p class="oide-blk-expr-note">
          Dieser Ausdruck ist {depth} Ebenen tief verschachtelt (bearbeitbar bis{" "}
          {MAX_EDITABLE_EXPR_DEPTH} Ebenen) und bleibt unverändert.
        </p>
        {modes.length > 0 ? (
          <button
            type="button"
            class="oide-btn oide-blk-popover-wide"
            onClick={() => {
              const next = buildReplacement();
              onBeforeReplace?.();
              setActiveMode(detectInitialMode(next, expected, modes, variableTypes));
              onChange(next);
            }}
          >
            Neuen Ausdruck erstellen
          </button>
        ) : null}
      </div>
    );
  }

  if (modes.length === 0) {
    return null;
  }

  const currentMode =
    activeMode !== null && modes.some((m) => m.id === activeMode) ? activeMode : modes[0]!.id;

  const handleSelectMode = (nextMode: BuilderMode) => {
    setActiveMode(nextMode);
    const effectiveType = inferExprType(effective, { variableTypes });
    if (nextMode === "arith" && arithOps.length > 0) {
      if (!(effective.kind === "binary" && isArithmeticOp(effective.op) && !isStringConcatExpr(effective, expected, variableTypes))) {
        const left: ExprNode =
          getExprNestingDepth(effective) <= 1 &&
          (effectiveType === "number" || effectiveType === "unknown")
            ? effective
            : defaultLeafFor("number", mode, variables, allowVariables, variableTypes);
        onChange({ kind: "binary", op: arithOps[0]!, left, right: { kind: "number", value: 1 } });
      }
    } else if (nextMode === "concat" && allowConcat) {
      if (!(effective.kind === "binary" && effective.op === "+")) {
        onChange(buildConcatExpr(effective, 1, mode, variables, allowVariables, variableTypes));
      }
    } else if (nextMode === "compare" && compOps.length > 0) {
      if (!(effective.kind === "binary" && isComparisonOp(effective.op))) {
        const left = defaultLeafFor("number", mode, variables, allowVariables, variableTypes);
        onChange(
          wrapNegation({ kind: "binary", op: compOps[0]!, left, right: { kind: "number", value: 0 } }),
        );
      }
    } else if (nextMode === "logic" && logicOps.length > 0) {
      if (!(effective.kind === "binary" && isLogicOp(effective.op))) {
        const left: ExprNode =
          getExprNestingDepth(effective) <= 1 &&
          (effectiveType === "boolean" || effectiveType === "unknown")
            ? effective
            : defaultLeafFor("boolean", mode, variables, allowVariables, variableTypes);
        const right = defaultLeafFor("boolean", mode, variables, allowVariables, variableTypes);
        onChange(wrapNegation({ kind: "binary", op: logicOps[0]!, left, right }));
      }
    }
  };

  const handleQuickCreateVar = (event: Event) => {
    event.preventDefault();
    if (onCreateVariable === undefined) {
      return;
    }
    const err = onCreateVariable(newVarName);
    if (err !== null) {
      setNewVarError(err);
      return;
    }
    const created = newVarName.trim();
    setNewVarName("");
    setNewVarError(null);
    onChange(
      expected === "boolean"
        ? wrapNegation({ kind: "var", name: created })
        : { kind: "var", name: created },
    );
  };

  return (
    <div class="oide-blk-expr-builder">
      {modes.length > 1 ? (
        <div class="oide-blk-expr-modes" role="group" aria-label="Ausdrucksart">
          {modes.map((item) => (
            <button
              key={item.id}
              type="button"
              class="oide-btn"
              aria-pressed={currentMode === item.id}
              onClick={() => handleSelectMode(item.id)}
            >
              {item.labelDe}
            </button>
          ))}
        </div>
      ) : null}

      {showNotToggle ? (
        <button
          type="button"
          class="oide-btn oide-blk-popover-wide"
          aria-pressed={isNegated}
          disabled={!allowNot && !isNegated}
          onClick={() =>
            onChange(isNegated ? effective : { kind: "unary", op: "not", arg: expr })
          }
        >
          nicht (umkehren)
        </button>
      ) : null}

      {currentMode === "literal" ? (
        <div class="oide-blk-expr-section">
          <div class="oide-blk-expr-chips" role="group" aria-label="Werttyp">
            <button
              type="button"
              class="oide-btn"
              aria-pressed={effective.kind === "number"}
              onClick={() => onChange({ kind: "number", value: 0 })}
            >
              Zahl
            </button>
            <button
              type="button"
              class="oide-btn"
              aria-pressed={effective.kind === "string"}
              onClick={() => onChange({ kind: "string", value: "" })}
            >
              Text
            </button>
            <button
              type="button"
              class="oide-btn"
              aria-pressed={effective.kind === "boolean"}
              onClick={() => onChange({ kind: "boolean", value: true })}
            >
              Ja / Nein
            </button>
          </div>
          {effective.kind === "number" ? (
            <NumberOperandInput
              labelDe="Zahlenwert"
              value={effective.value}
              onChange={(value) => onChange({ kind: "number", value })}
            />
          ) : effective.kind === "string" ? (
            <input
              type="text"
              class="oide-blk-expr-input"
              aria-label="Textwert"
              maxLength={512}
              value={effective.value}
              onInput={(e) => onChange({ kind: "string", value: e.currentTarget.value })}
            />
          ) : effective.kind === "boolean" ? (
            <div class="oide-blk-expr-chips" role="group" aria-label="Wahrheitswert">
              <button
                type="button"
                class="oide-btn"
                aria-pressed={effective.value === true}
                onClick={() => onChange(wrapNegation({ kind: "boolean", value: true }))}
              >
                wahr
              </button>
              <button
                type="button"
                class="oide-btn"
                aria-pressed={effective.value === false}
                onClick={() => onChange(wrapNegation({ kind: "boolean", value: false }))}
              >
                falsch
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {currentMode === "var" && allowVariables ? (
        <div class="oide-blk-expr-section">
          {variables.length === 0 ? (
            <p class="oide-blk-expr-note">
              Noch keine Variablen vorhanden. Lege unten oder im Variablen-Manager eine an.
            </p>
          ) : (
            <div class="oide-blk-expr-chips" role="group" aria-label="Variablen">
              {variables.map((name) => {
                const incompat = getVarTypeCompatibilityHint(name, expected, variableTypes);
                const isSelected = effective.kind === "var" && effective.name === name;
                return (
                  <button
                    key={name}
                    type="button"
                    class="oide-btn"
                    aria-pressed={isSelected}
                    disabled={incompat !== null}
                    title={incompat ?? undefined}
                    onClick={() => {
                      onChange(
                        expected === "boolean"
                          ? wrapNegation({ kind: "var", name })
                          : { kind: "var", name },
                      );
                      onDone?.();
                    }}
                  >
                    {name}
                  </button>
                );
              })}
            </div>
          )}
          {variables.some((v) => getVarTypeCompatibilityHint(v, expected, variableTypes) !== null) ? (
            <p class="oide-blk-expr-note">
              {expected === "boolean"
                ? "Zahlen- oder Text-Variablen lassen sich über „Vergleich“ prüfen (z. B. x = 0)."
                : "Variablen mit unpassendem Typ (Text oder Wahrheitswert) sind hier gesperrt."}
            </p>
          ) : null}
          {onCreateVariable !== undefined ? (
            <form class="oide-blk-var-create" onSubmit={handleQuickCreateVar} noValidate>
              <input
                type="text"
                class="oide-blk-var-input"
                aria-label="Neue Variable anlegen"
                placeholder="Neue Variable…"
                maxLength={64}
                autocomplete="off"
                value={newVarName}
                onInput={(e) => {
                  setNewVarName(e.currentTarget.value);
                  if (newVarError !== null) setNewVarError(null);
                }}
              />
              <button type="submit" class="oide-btn">
                + Anlegen
              </button>
              {newVarError !== null ? (
                <p role="alert" class="oide-blk-var-error">
                  {newVarError}
                </p>
              ) : null}
            </form>
          ) : null}
        </div>
      ) : null}

      {currentMode === "sensor" && sensors.length > 0 ? (
        <div class="oide-blk-expr-chips" role="group" aria-label="Sensoren">
          {sensors.map((sensor) => (
            <button
              key={sensor}
              type="button"
              class="oide-btn"
              aria-pressed={effective.kind === "sensor" && effective.sensor === sensor}
              onClick={() => {
                onChange({ kind: "sensor", sensor });
                onDone?.();
              }}
            >
              {formatExprDe({ kind: "sensor", sensor })}
            </button>
          ))}
        </div>
      ) : null}

      {currentMode === "arith" && arithOps.length > 0 ? (
        <div class="oide-blk-expr-section">
          {effective.kind === "binary" && isArithmeticOp(effective.op) ? (
            <BinaryOperands
              {...shared}
              expr={effective}
              operators={arithOps}
              operatorLabelDe="Rechenzeichen"
              operandExpected="number"
              canNest
              onChange={onChange}
            />
          ) : (
            <OperatorButtons
              labelDe="Rechenzeichen wählen"
              operators={arithOps}
              current={arithOps[0]!}
              onSelect={(op) => {
                const effectiveType = inferExprType(effective, { variableTypes });
                const left: ExprNode =
                  getExprNestingDepth(effective) <= 1 &&
                  (effectiveType === "number" || effectiveType === "unknown")
                    ? effective
                    : defaultLeafFor("number", mode, variables, allowVariables, variableTypes);
                onChange({ kind: "binary", op, left, right: { kind: "number", value: 1 } });
              }}
            />
          )}
        </div>
      ) : null}

      {currentMode === "concat" && allowConcat ? (
        <div class="oide-blk-expr-section">
          {effective.kind === "binary" && effective.op === "+" ? (
            <BinaryOperands
              {...shared}
              expr={effective}
              operandExpected="any"
              canNest
              onChange={onChange}
            />
          ) : (
            <button
              type="button"
              class="oide-btn oide-blk-popover-wide"
              onClick={() => handleSelectMode("concat")}
            >
              Text und Wert verbinden (+)
            </button>
          )}
        </div>
      ) : null}

      {currentMode === "compare" && compOps.length > 0 ? (
        <div class="oide-blk-expr-section">
          {effective.kind === "binary" && isComparisonOp(effective.op) ? (
            <BinaryOperands
              {...shared}
              expr={effective}
              operators={compOps}
              operatorLabelDe="Vergleichszeichen"
              operandExpected={effective.op === "==" || effective.op === "!=" ? "any" : "number"}
              canNest
              onChange={(next) => onChange(wrapNegation(next))}
            />
          ) : (
            <OperatorButtons
              labelDe="Vergleich wählen"
              operators={compOps}
              current={compOps[0]!}
              onSelect={(op) =>
                onChange(
                  wrapNegation({
                    kind: "binary",
                    op,
                    left: defaultLeafFor("number", mode, variables, allowVariables, variableTypes),
                    right: { kind: "number", value: 0 },
                  }),
                )
              }
            />
          )}
        </div>
      ) : null}

      {currentMode === "logic" && logicOps.length > 0 ? (
        <div class="oide-blk-expr-section">
          {effective.kind === "binary" && isLogicOp(effective.op) ? (
            <BinaryOperands
              {...shared}
              expr={effective}
              operators={logicOps}
              operatorLabelDe="Verknüpfung"
              operandExpected="boolean"
              canNest
              onChange={(next) => onChange(wrapNegation(next))}
            />
          ) : (
            <OperatorButtons
              labelDe="Verknüpfung wählen"
              operators={logicOps}
              current={logicOps[0]!}
              onSelect={(op) =>
                onChange(
                  wrapNegation({
                    kind: "binary",
                    op,
                    left: defaultLeafFor("boolean", mode, variables, allowVariables, variableTypes),
                    right: defaultLeafFor("boolean", mode, variables, allowVariables, variableTypes),
                  }),
                )
              }
            />
          )}
        </div>
      ) : null}

      {validation.hintDe !== null ? (
        <p role="status" class="oide-blk-hint">
          {validation.hintDe}
        </p>
      ) : null}
    </div>
  );
}
