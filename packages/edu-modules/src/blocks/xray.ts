import {
  defaultExprForParamType,
  type BinaryOp,
  type BlockFiber,
  type BlockNode,
  type BlockProgramDocument,
  type ExprNode,
  type ProcedureDefinition,
  type ProcedureParam,
  type ProcedureParamType,
  type SensorKind,
} from "./ast.js";
import { getBlockTextDe } from "./block-registry.js";
import { inferExprType } from "./expr-types.js";
import {
  analyzePythonScope,
  assignedVariables,
  isForeignBlock,
  type PythonScope,
} from "./python-scope.js";
import { getBlockBranches } from "./selection.js";
import { BLOCKS_TURTLE_START, DEFAULT_GRID_MAP } from "./vm.js";

/**
 * 1:1 X-Ray Code Emitters (Blocks AST -> Diffkurs Python & Sek II Java).
 * 100% isomorphic: zero DOM, zero Preact, zero `node:*`.
 */

export interface XRayEmissionResult {
  readonly language: "python" | "java";
  readonly code: string;
  /** 1-based line number -> originating `BlockNode.id`. */
  readonly lineToBlockId: Readonly<Record<number, string>>;
}

/** File name under which generated programs load their grid level. */
export const LEVEL_FILE_NAME = "level.grid.json";

/** In-memory files the generated program needs next to it (`PythonRunOptions.files`). */
export function createLevelFiles(doc: BlockProgramDocument): Readonly<Record<string, string>> {
  return doc.mode === "grid"
    ? { [LEVEL_FILE_NAME]: JSON.stringify(doc.gridMap ?? DEFAULT_GRID_MAP) }
    : {};
}

const PYTHON_KEYWORDS = new Set<string>([
  "False",
  "None",
  "True",
  "and",
  "as",
  "assert",
  "async",
  "await",
  "break",
  "class",
  "continue",
  "def",
  "del",
  "elif",
  "else",
  "except",
  "finally",
  "for",
  "from",
  "global",
  "if",
  "import",
  "in",
  "is",
  "lambda",
  "nonlocal",
  "not",
  "or",
  "pass",
  "raise",
  "return",
  "try",
  "while",
  "with",
  "yield",
]);

const JAVA_KEYWORDS = new Set<string>([
  "abstract",
  "assert",
  "boolean",
  "break",
  "byte",
  "case",
  "catch",
  "char",
  "class",
  "const",
  "continue",
  "default",
  "do",
  "double",
  "else",
  "enum",
  "extends",
  "final",
  "finally",
  "float",
  "for",
  "goto",
  "if",
  "implements",
  "import",
  "instanceof",
  "int",
  "interface",
  "long",
  "native",
  "new",
  "package",
  "private",
  "protected",
  "public",
  "return",
  "short",
  "static",
  "strictfp",
  "super",
  "switch",
  "synchronized",
  "this",
  "throw",
  "throws",
  "transient",
  "try",
  "void",
  "volatile",
  "while",
  "true",
  "false",
  "null",
  "var",
  "_",
]);

function transliterateGerman(raw: string): string {
  return raw
    .replaceAll("ä", "ae")
    .replaceAll("ö", "oe")
    .replaceAll("ü", "ue")
    .replaceAll("Ä", "Ae")
    .replaceAll("Ö", "Oe")
    .replaceAll("Ü", "Ue")
    .replaceAll("ß", "ss");
}

export function sanitizePythonIdentifier(raw: string): string {
  let id = transliterateGerman(raw.trim()).replace(/[^A-Za-z0-9_]/g, "_");
  if (id.length === 0) {
    id = "wert";
  }
  if (/^[0-9]/.test(id)) {
    id = `_${id}`;
  }
  if (PYTHON_KEYWORDS.has(id)) {
    id = `${id}_var`;
  }
  return id;
}

export function sanitizeJavaIdentifier(raw: string): string {
  let id = transliterateGerman(raw.trim()).replace(/[^A-Za-z0-9_$]/g, "_");
  if (id.length === 0) {
    id = "wert";
  }
  if (/^[0-9]/.test(id)) {
    id = `_${id}`;
  }
  if (JAVA_KEYWORDS.has(id)) {
    id = id === "_" ? "var_" : `${id}Var`;
  }
  return id;
}

function sanitizeSingleLineComment(raw: string): string {
  return raw.replace(/[\r\n\u2028\u2029\u0000-\u001f\u007f]+/g, " ").trim();
}

/** A paused block and everything inside it, one comment text per line. */
function describeDisabledBlock(
  block: BlockNode,
  doc: BlockProgramDocument,
  indent = "",
): readonly { readonly comment: string; readonly blockId: string }[] {
  // Doubled, because Java reads `\u000a` as a line break even in a comment.
  const text = sanitizeSingleLineComment(getBlockTextDe(block, doc)).replaceAll("\\", "\\\\");
  return [
    { comment: indent === "" ? `(deaktiviert) ${text}` : `${indent}${text}`, blockId: block.id },
    ...getBlockBranches(block).flatMap(({ branch, blocks }) => [
      ...(branch === "elseBody" && blocks.length > 0
        ? [{ comment: `${indent}Sonst`, blockId: block.id }]
        : []),
      ...blocks.flatMap((child) => describeDisabledBlock(child, doc, `${indent}    `)),
    ]),
  ];
}

function escapeQuotedString(raw: string): string {
  return raw
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r")
    .replaceAll("\t", "\\t")
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, (ch) =>
      `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
}

function emitPythonSensor(sensor: SensorKind, mode: BlockProgramDocument["mode"]): string {
  if (sensor.startsWith("grid_") && mode === "turtle") return "False";
  if (sensor.startsWith("turtle_") && mode === "grid") return "0";
  switch (sensor) {
    case "grid_front_clear":
      return "bot.is_front_clear()";
    case "grid_left_clear":
      return "bot.is_left_clear()";
    case "grid_right_clear":
      return "bot.is_right_clear()";
    case "grid_on_item":
      return "bot.is_on_item()";
    case "grid_on_goal":
      return "bot.is_on_goal()";
    case "grid_is_marked":
      return "bot.is_marked()";
    // Blocks reads positions to 3 decimals, so that "x = 0" holds after a full round.
    case "turtle_x":
      return "round(t.x, 3)";
    case "turtle_y":
      return "round(t.y, 3)";
    case "turtle_heading":
      return "round(t.heading, 3)";
  }
}

const COMPARISON_PRECEDENCE = 4;

const PYTHON_BINARY_PRECEDENCE: Readonly<Record<BinaryOp, number>> = {
  or: 1,
  and: 2,
  "==": COMPARISON_PRECEDENCE,
  "!=": COMPARISON_PRECEDENCE,
  "<": COMPARISON_PRECEDENCE,
  "<=": COMPARISON_PRECEDENCE,
  ">": COMPARISON_PRECEDENCE,
  ">=": COMPARISON_PRECEDENCE,
  "+": 5,
  "-": 5,
  "*": 6,
  "/": 6,
  "%": 6,
};

const NOT_PRECEDENCE = 3;
const SIGN_PRECEDENCE = 7;

/** Precedence: how tightly Python binds the code (Python reference, section 6.17); absent = names, calls, ... */
interface PythonCode {
  readonly code: string;
  readonly precedence?: number;
}

/** Functions of `werkstatt` that treat texts, numbers and truth values as the blocks do. */
const PYTHON_CONVERSIONS = ["add", "is_true", "to_number"] as const;

/** Names the generated program uses itself; a variable called `t` must not replace the turtle. */
const PYTHON_RESERVED_NAMES: Readonly<Record<BlockProgramDocument["mode"], readonly string[]>> = {
  turtle: ["Turtle", "t", "_", "print", "range", "int", "str", "round", ...PYTHON_CONVERSIONS],
  grid: ["GridWorld", "world", "bot", "_", "print", "range", "int", "str", ...PYTHON_CONVERSIONS],
};

/** True if the program picks a pen width itself before anything could be drawn. */
function startsWithPenWidth(fibers: readonly BlockFiber[]): boolean {
  for (const block of fibers[0]?.blocks ?? []) {
    if (block.disabled === true) continue;
    if (block.kind === "turtle_width") return block.width.kind === "number" && block.width.value > 0;
    if (block.kind !== "turtle_color" && block.kind !== "turtle_pen") return false;
  }
  return false;
}

/**
 * Emits idiomatic Diffkurs Python (`from werkstatt import Turtle` / `GridWorld`)
 * with 4-space indentation and an accurate 1-based `lineToBlockId` source map.
 *
 * Equivalence contract, enforced by `stage/cross-language-stage.conformance.test.ts`: running the
 * code with `runPython(code, { files: createLevelFiles(doc) })` gives the same stage commands,
 * output lines and variable values as `runBlocksProgram(doc)`.
 *
 * Made equal by the generated code:
 * - Stage size and pen width are set explicitly, because the Python defaults differ.
 * - Text + number: the number is wrapped in `str(...)`.
 * - A value that can be a text, but is used as a number or condition, goes through `to_number(...)`
 *   or `is_true(...)`. `add(a, b)` stands for `a + b` if only the running program can tell whether
 *   it joins texts or adds numbers. `python-scope.ts` finds out where this is needed, so ordinary
 *   programs contain none of them.
 * - A variable that may be read before it is set starts at 0.
 * - `turtle_fill` becomes `with t.fill(color):`, which restores the pen colour afterwards.
 * - A broadcast calls the functions of all receivers in order; without receivers it does nothing.
 *   Functions declare the variables they change as `global`.
 * - Custom procedures (`oide.blocks.v2`) emit `def <name>(<params>):` before event handlers and
 *   start scripts, with `pass` for empty/disabled bodies, collision-free identifiers, and `global`
 *   for any global variables mutated inside a procedure body. When a procedure parameter shares a
 *   sanitized name with a global variable or function used in the same procedure, the parameter is
 *   disambiguated (`<name>_param`) so local and global scopes never clash or shadow each other.
 * - Blocks that belong to the other stage do nothing.
 * - Paused blocks (`disabled`) become comments, together with everything inside them.
 *
 * Deliberately different, because matching them would need code no teacher would write:
 * - Number format: Blocks prints `2` and `3.333`, Python `2.0` and `3.3333333333333335`.
 *   Truth values print as `true` in Blocks and `True` in Python. Texts joined from such values
 *   keep the difference, also if they are compared or used as a number later.
 * - Division and remainder by 0 give 0 in Blocks; Python stops with an error in that line.
 * - Remainder of negative numbers: the sign follows the dividend in Blocks, the divisor in Python.
 * - Mixing numbers and truth values: `true = 1` is false in Blocks and true in Python, and
 *   `3 and 5` is `true` in Blocks and `5` in Python. As a condition both mean the same. This
 *   includes a variable that was never set: it is 0, which only Python considers equal to `False`.
 * - Scripts running at the same time: Blocks interleaves several start scripts, and a sender with its
 *   receivers, block by block. Python runs one start script after the other, and a function call
 *   finishes before the sender goes on. The results are the same if a script ends with its broadcast
 *   and only one script receives it, or if all receivers have a single step. Two receivers of
 *   `a1 a2` and `b1 b2` give `a1 b1 a2 b2` in Blocks and `a1 a2 b1 b2` in Python.
 * - Key handlers are defined, but nothing calls them, as in a Blocks run without key presses.
 * - Limits: Blocks stops after 2000 steps and enforces `MAX_CALL_DEPTH = 32` for procedure
 *   recursion; Python has its own step, nesting and recursion limits.
 * - Invalid/orphaned procedure references (`call_procedure` to a missing procedure or `param_ref`
 *   used outside its defining procedure): Blocks stops with a German runtime error, while Python
 *   emits a safe fallback (`pass` comment / `0`) so X-Ray preview never crashes.
 */
export function emitBlocksToPython(doc: BlockProgramDocument): XRayEmissionResult {
  const lines: string[] = [];
  const lineToBlockId: Record<number, string> = Object.create(null) as Record<number, string>;
  const scope: PythonScope = analyzePythonScope(
    doc,
    PYTHON_RESERVED_NAMES[doc.mode],
    sanitizePythonIdentifier,
  );
  const startFibers = doc.fibers.filter((fiber) => fiber.trigger === "on_start");
  const eventFibers = doc.fibers.filter((fiber) => fiber.trigger !== "on_start");
  const procedures = doc.procedures ?? [];

  const pushLine = (text: string, blockId?: string): void => {
    lines.push(text);
    if (blockId !== undefined) {
      lineToBlockId[lines.length] = blockId;
    }
  };

  const usedConversions = new Set<string>();
  const convert = (name: (typeof PYTHON_CONVERSIONS)[number], ...args: readonly string[]): string => {
    usedConversions.add(name);
    return `${name}(${args.join(", ")})`;
  };

  /** Adds parentheses if the code binds less tightly than its place in the expression requires. */
  const emitExpr = (expr: ExprNode, currentProcId: string | null, minPrecedence = 0): string => {
    const { code, precedence = Infinity } = emitBareExpr(expr, currentProcId);
    return precedence < minPrecedence ? `(${code})` : code;
  };
  const emitNumber = (expr: ExprNode, currentProcId: string | null, minPrecedence = 0): string =>
    scope.mayBeText(expr)
      ? convert("to_number", emitExpr(expr, currentProcId))
      : emitExpr(expr, currentProcId, minPrecedence);
  const emitCondition = (expr: ExprNode, currentProcId: string | null, minPrecedence = 0): string =>
    scope.mayBeText(expr)
      ? convert("is_true", emitExpr(expr, currentProcId))
      : emitExpr(expr, currentProcId, minPrecedence);

  const emitBareExpr = (expr: ExprNode, currentProcId: string | null): PythonCode => {
    switch (expr.kind) {
      case "number":
        return {
          code: String(expr.value),
          ...(expr.value < 0 ? { precedence: SIGN_PRECEDENCE } : {}),
        };
      case "string":
        return { code: `"${escapeQuotedString(expr.value)}"` };
      case "boolean":
        return { code: expr.value ? "True" : "False" };
      case "var":
        return { code: scope.nameOf(expr.name) };
      case "param_ref": {
        if (currentProcId === null) {
          return { code: "0" };
        }
        const proc = scope.procedureById(currentProcId);
        if (proc === undefined || !proc.params.some((p) => p.id === expr.paramId)) {
          return { code: "0" };
        }
        return { code: scope.paramNameOf(currentProcId, expr.paramId) };
      }
      case "sensor":
        return { code: emitPythonSensor(expr.sensor, doc.mode) };
      case "unary":
        // `-(-x)` instead of `--x`, which looks like a decrement.
        return expr.op === "not"
          ? {
              code: `not ${emitCondition(expr.arg, currentProcId, NOT_PRECEDENCE)}`,
              precedence: NOT_PRECEDENCE,
            }
          : {
              code: `-${emitNumber(expr.arg, currentProcId, SIGN_PRECEDENCE + 1)}`,
              precedence: SIGN_PRECEDENCE,
            };
      case "binary": {
        const { op, left, right } = expr;
        const precedence = PYTHON_BINARY_PRECEDENCE[op];
        const infix = (leftCode: string, rightCode: string): PythonCode => ({
          code: `${leftCode} ${op} ${rightCode}`,
          precedence,
        });
        switch (op) {
          case "and":
          case "or":
            // `a and (b and c)` means the same as `a and b and c`.
            return infix(
              emitCondition(left, currentProcId, precedence),
              emitCondition(right, currentProcId, precedence),
            );
          case "==":
          case "!=":
            // Without parentheses `a == b == c` would be a chain with another meaning.
            return infix(
              emitExpr(left, currentProcId, precedence + 1),
              emitExpr(right, currentProcId, precedence + 1),
            );
          case "<":
          case "<=":
          case ">":
          case ">=":
            return infix(
              emitNumber(left, currentProcId, precedence + 1),
              emitNumber(right, currentProcId, precedence + 1),
            );
          case "+": {
            if (!scope.mayBeText(left) && !scope.mayBeText(right)) break;
            if (!scope.isText(left) && !scope.isText(right)) {
              return {
                code: convert("add", emitExpr(left, currentProcId), emitExpr(right, currentProcId)),
              };
            }
            const emitText = (operand: ExprNode, minPrecedence: number): string =>
              scope.isText(operand)
                ? emitExpr(operand, currentProcId, minPrecedence)
                : `str(${emitExpr(operand, currentProcId)})`;
            return infix(emitText(left, precedence), emitText(right, precedence + 1));
          }
          default:
            break;
        }
        // `a - b - c` groups from the left.
        return infix(
          emitNumber(left, currentProcId, precedence),
          emitNumber(right, currentProcId, precedence + 1),
        );
      }
    }
  };

  if (doc.mode === "turtle") {
    const { width, height, penWidth } = BLOCKS_TURTLE_START;
    pushLine("from werkstatt import Turtle");
    pushLine("");
    pushLine(`t = Turtle(width=${width}, height=${height})`);
    if (!startsWithPenWidth(startFibers)) {
      pushLine(`t.set_width(${penWidth})`);
    }
  } else {
    pushLine("from werkstatt import GridWorld");
    pushLine("");
    pushLine(`world = GridWorld.load("${LEVEL_FILE_NAME}")`);
    pushLine("bot = world.robot()");
  }
  for (const variable of scope.variablesStartingAtZero) {
    pushLine(`${scope.nameOf(variable)} = 0`);
  }

  const emitBlocks = (
    blocks: readonly BlockNode[],
    indent: number,
    currentProcId: string | null,
  ): void => {
    const pad = "    ".repeat(indent);
    for (const block of blocks) {
      if (block.disabled === true) {
        for (const { comment, blockId } of describeDisabledBlock(block, doc)) {
          pushLine(`${pad}# ${comment}`, blockId);
        }
        continue;
      }
      if (isForeignBlock(block, doc.mode)) {
        const note =
          doc.mode === "turtle"
            ? "Roboter-Baustein: wirkt auf der Turtle-Bühne nicht"
            : "Turtle-Baustein: wirkt in der Gitterwelt nicht";
        pushLine(`${pad}pass  # ${note}`, block.id);
        continue;
      }
      switch (block.kind) {
        case "repeat": {
          const times = emitNumber(block.times, currentProcId);
          const count = scope.isWholeNumber(block.times) ? times : `int(${times})`;
          pushLine(`${pad}for _ in range(${count}):`, block.id);
          emitBlocks(block.body, indent + 1, currentProcId);
          break;
        }
        case "if_else":
          pushLine(`${pad}if ${emitCondition(block.cond, currentProcId)}:`, block.id);
          emitBlocks(block.thenBody, indent + 1, currentProcId);
          if (block.elseBody.length > 0) {
            pushLine(`${pad}else:`, block.id);
            emitBlocks(block.elseBody, indent + 1, currentProcId);
          }
          break;
        case "while_do":
          pushLine(`${pad}while ${emitCondition(block.cond, currentProcId)}:`, block.id);
          emitBlocks(block.body, indent + 1, currentProcId);
          break;
        case "set_var":
          pushLine(
            `${pad}${scope.nameOf(block.name)} = ${emitExpr(block.value, currentProcId)}`,
            block.id,
          );
          break;
        case "change_var": {
          const name = scope.nameOf(block.name);
          const change = scope.mayBeText(block)
            ? `= ${convert("to_number", name)} + ${emitNumber(block.delta, currentProcId, PYTHON_BINARY_PRECEDENCE["+"] + 1)}`
            : `+= ${emitNumber(block.delta, currentProcId)}`;
          pushLine(`${pad}${name} ${change}`, block.id);
          break;
        }
        case "say":
          pushLine(`${pad}print(${emitExpr(block.text, currentProcId)})`, block.id);
          break;
        case "broadcast": {
          const receivers = scope.receiversOf(block.eventName);
          for (const receiver of receivers) {
            pushLine(`${pad}${scope.functionNameOf(receiver)}()`, block.id);
          }
          if (receivers.length === 0) {
            const eventName = sanitizeSingleLineComment(block.eventName);
            pushLine(`${pad}pass  # Nachricht „${eventName}“: kein Skript reagiert darauf`, block.id);
          }
          break;
        }
        case "call_procedure": {
          const proc = scope.procedureById(block.procedureId);
          if (proc === undefined) {
            const procId = sanitizeSingleLineComment(block.procedureId);
            pushLine(`${pad}pass  # Eigener Baustein „${procId}“ existiert nicht`, block.id);
            break;
          }
          const args = proc.params.map((param) => {
            const argExpr = Object.hasOwn(block.args, param.id)
              ? block.args[param.id]!
              : defaultExprForParamType(param.type);
            return emitExpr(argExpr, currentProcId);
          });
          pushLine(`${pad}${scope.procedureNameOf(proc.id)}(${args.join(", ")})`, block.id);
          break;
        }
        case "turtle_forward":
          pushLine(`${pad}t.forward(${emitNumber(block.steps, currentProcId)})`, block.id);
          break;
        case "turtle_backward":
          pushLine(`${pad}t.backward(${emitNumber(block.steps, currentProcId)})`, block.id);
          break;
        case "turtle_turn_right":
          pushLine(`${pad}t.right(${emitNumber(block.deg, currentProcId)})`, block.id);
          break;
        case "turtle_turn_left":
          pushLine(`${pad}t.left(${emitNumber(block.deg, currentProcId)})`, block.id);
          break;
        case "turtle_pen":
          pushLine(`${pad}${block.down ? "t.pen_down()" : "t.pen_up()"}`, block.id);
          break;
        case "turtle_color":
          pushLine(`${pad}t.set_color("${escapeQuotedString(block.color)}")`, block.id);
          break;
        case "turtle_width":
          pushLine(`${pad}t.set_width(${emitNumber(block.width, currentProcId)})`, block.id);
          break;
        case "turtle_fill":
          pushLine(`${pad}with t.fill("${escapeQuotedString(block.color)}"):`, block.id);
          emitBlocks(block.body, indent + 1, currentProcId);
          break;
        case "grid_move":
          pushLine(`${pad}bot.move()`, block.id);
          break;
        case "grid_turn_left":
          pushLine(`${pad}bot.turn_left()`, block.id);
          break;
        case "grid_turn_right":
          pushLine(`${pad}bot.turn_right()`, block.id);
          break;
        case "grid_pick_up":
          pushLine(`${pad}bot.pick_up()`, block.id);
          break;
        case "grid_put_down":
          pushLine(`${pad}bot.put_down()`, block.id);
          break;
        case "grid_mark":
          pushLine(`${pad}bot.mark()`, block.id);
          break;
        case "grid_unmark":
          pushLine(`${pad}bot.unmark()`, block.id);
          break;
      }
    }
    if (blocks.every((block) => block.disabled === true)) {
      pushLine(`${pad}pass`);
    }
  };

  for (const proc of procedures) {
    pushLine("");
    const params = proc.params.map((param) => scope.paramNameOf(proc.id, param.id)).join(", ");
    pushLine(`def ${scope.procedureNameOf(proc.id)}(${params}):`);
    const changed = assignedVariables(proc.body, doc.mode);
    if (changed.size > 0) {
      pushLine(`    global ${[...changed].map(scope.nameOf).join(", ")}`);
    }
    emitBlocks(proc.body, 1, proc.id);
  }

  for (const fiber of eventFibers) {
    pushLine("");
    pushLine(`def ${scope.functionNameOf(fiber)}():`);
    const changed = assignedVariables(fiber.blocks, doc.mode);
    if (changed.size > 0) {
      pushLine(`    global ${[...changed].map(scope.nameOf).join(", ")}`);
    }
    emitBlocks(fiber.blocks, 1, null);
  }

  for (const fiber of startFibers) {
    pushLine("");
    if (startFibers.length > 1) {
      pushLine(`# Start-Strang: ${sanitizeSingleLineComment(fiber.id)}`);
    }
    emitBlocks(fiber.blocks, 0, null);
  }

  // The first line is the import from `werkstatt`; only now it is known what the program needs.
  lines[0] = [lines[0], ...[...usedConversions].sort()].join(", ");

  return {
    language: "python",
    code: `${lines.join("\n")}\n`,
    lineToBlockId,
  };
}

function emitJavaSensor(sensor: SensorKind): string {
  switch (sensor) {
    case "grid_front_clear":
      return "bot.isFrontClear()";
    case "grid_left_clear":
      return "bot.isLeftClear()";
    case "grid_right_clear":
      return "bot.isRightClear()";
    case "grid_on_item":
      return "bot.isOnItem()";
    case "grid_on_goal":
      return "bot.isOnGoal()";
    case "grid_is_marked":
      return "bot.isMarked()";
    case "turtle_x":
      return "t.getX()";
    case "turtle_y":
      return "t.getY()";
    case "turtle_heading":
      return "t.getHeading()";
  }
}

function javaParamType(type: ProcedureParamType): "double" | "String" | "boolean" {
  return type === "string" ? "String" : type === "boolean" ? "boolean" : "double";
}

function emitJavaExpr(
  expr: ExprNode,
  paramNames: ReadonlyMap<string, string>,
  parenthesize = false,
): string {
  switch (expr.kind) {
    case "number":
      return String(expr.value);
    case "string":
      return `"${escapeQuotedString(expr.value)}"`;
    case "boolean":
      return expr.value ? "true" : "false";
    case "var":
      return sanitizeJavaIdentifier(expr.name);
    case "param_ref":
      return paramNames.get(expr.paramId) ?? "0";
    case "sensor":
      return emitJavaSensor(expr.sensor);
    case "unary": {
      const inner = emitJavaExpr(expr.arg, paramNames, true);
      const rendered = expr.op === "not" ? `!${inner}` : `-${inner}`;
      return parenthesize ? `(${rendered})` : rendered;
    }
    case "binary": {
      const left = emitJavaExpr(expr.left, paramNames, true);
      const right = emitJavaExpr(expr.right, paramNames, true);
      const op = expr.op === "and" ? "&&" : expr.op === "or" ? "||" : expr.op;
      const rendered = `${left} ${op} ${right}`;
      return parenthesize ? `(${rendered})` : rendered;
    }
  }
}

function inferJavaType(
  expr: ExprNode,
  paramTypes?: ReadonlyMap<string, ProcedureParamType>,
): "double" | "String" | "boolean" {
  const type = inferExprType(expr, paramTypes);
  return type === "string" ? "String" : type === "boolean" ? "boolean" : "double";
}

function collectJavaVariablesInExpr(expr: ExprNode, out: Set<string>): void {
  switch (expr.kind) {
    case "var":
      out.add(sanitizeJavaIdentifier(expr.name));
      return;
    case "unary":
      collectJavaVariablesInExpr(expr.arg, out);
      return;
    case "binary":
      collectJavaVariablesInExpr(expr.left, out);
      collectJavaVariablesInExpr(expr.right, out);
      return;
    default:
      return;
  }
}

function collectJavaVariablesInBlocks(blocks: readonly BlockNode[], out: Set<string>): void {
  for (const block of blocks) {
    if (block.disabled === true) {
      continue;
    }
    switch (block.kind) {
      case "repeat":
        collectJavaVariablesInExpr(block.times, out);
        collectJavaVariablesInBlocks(block.body, out);
        break;
      case "if_else":
        collectJavaVariablesInExpr(block.cond, out);
        collectJavaVariablesInBlocks(block.thenBody, out);
        collectJavaVariablesInBlocks(block.elseBody, out);
        break;
      case "while_do":
        collectJavaVariablesInExpr(block.cond, out);
        collectJavaVariablesInBlocks(block.body, out);
        break;
      case "set_var":
        out.add(sanitizeJavaIdentifier(block.name));
        collectJavaVariablesInExpr(block.value, out);
        break;
      case "change_var":
        out.add(sanitizeJavaIdentifier(block.name));
        collectJavaVariablesInExpr(block.delta, out);
        break;
      case "say":
        collectJavaVariablesInExpr(block.text, out);
        break;
      case "turtle_forward":
      case "turtle_backward":
        collectJavaVariablesInExpr(block.steps, out);
        break;
      case "turtle_turn_right":
      case "turtle_turn_left":
        collectJavaVariablesInExpr(block.deg, out);
        break;
      case "turtle_width":
        collectJavaVariablesInExpr(block.width, out);
        break;
      case "turtle_fill":
        collectJavaVariablesInBlocks(block.body, out);
        break;
      case "call_procedure":
        for (const expr of Object.values(block.args)) {
          collectJavaVariablesInExpr(expr, out);
        }
        break;
      default:
        break;
    }
  }
}

/**
 * Emits clean Sek II Java (`Turtle t = new Turtle();` / `GridWorld` style)
 * with proper braces, 4-space indentation, valid identifiers, and 1-based `lineToBlockId`.
 */
export function emitBlocksToJava(doc: BlockProgramDocument): XRayEmissionResult {
  const lines: string[] = [];
  const lineToBlockId: Record<number, string> = Object.create(null) as Record<number, string>;
  let loopCounter = 0;

  const startFibers = doc.fibers.filter((f) => f.trigger === "on_start");
  const eventFibers = doc.fibers.filter((f) => f.trigger !== "on_start");
  const procedures = doc.procedures ?? [];
  const proceduresById = new Map<string, ProcedureDefinition>(procedures.map((p) => [p.id, p]));
  const usedJavaMethods = new Set<string>(["main"]);
  const javaEventMethodNames = new Map<string, string>();
  for (const fiber of eventFibers) {
    const base =
      fiber.trigger === "on_broadcast"
        ? `onEvent_${sanitizeJavaIdentifier(fiber.eventName ?? fiber.id)}`
        : `onKey_${sanitizeJavaIdentifier(fiber.key ?? fiber.id)}`;
    let name = base;
    for (let n = 2; usedJavaMethods.has(name); n += 1) name = `${base}_${n}`;
    usedJavaMethods.add(name);
    javaEventMethodNames.set(fiber.id, name);
  }
  const javaProcNames = new Map<string, string>();
  for (const proc of procedures) {
    const base = sanitizeJavaIdentifier(proc.name);
    let name = base;
    for (let n = 2; usedJavaMethods.has(name); n += 1) name = `${base}_${n}`;
    usedJavaMethods.add(name);
    javaProcNames.set(proc.id, name);
  }
  const javaParamNamesByProc = new Map<string, ReadonlyMap<string, string>>();
  const javaParamTypesByProc = new Map<string, ReadonlyMap<string, ProcedureParamType>>();
  const javaBodyVarsByProc = new Map<string, ReadonlySet<string>>();
  const stageVarName = doc.mode === "turtle" ? "t" : "bot";
  for (const proc of procedures) {
    const bodyVars = new Set<string>();
    collectJavaVariablesInBlocks(proc.body, bodyVars);
    javaBodyVarsByProc.set(proc.id, bodyVars);
    const usedLocal = new Set<string>([stageVarName, ...bodyVars, ...usedJavaMethods]);
    const names = new Map<string, string>();
    const types = new Map<string, ProcedureParamType>();
    for (const param of proc.params) {
      const base = sanitizeJavaIdentifier(param.name);
      let name = usedLocal.has(base) ? `${base}Param` : base;
      for (let n = 2; usedLocal.has(name); n += 1) name = `${base}Param${n}`;
      usedLocal.add(name);
      names.set(param.id, name);
      types.set(param.id, param.type);
    }
    javaParamNamesByProc.set(proc.id, names);
    javaParamTypesByProc.set(proc.id, types);
  }
  const emptyParamNames: ReadonlyMap<string, string> = new Map();

  const nextLoopVar = (reserved: ReadonlySet<string>): string => {
    for (;;) {
      loopCounter += 1;
      const candidate = loopCounter === 1 ? "i" : `i${loopCounter}`;
      if (!reserved.has(candidate)) {
        return candidate;
      }
    }
  };

  const pushLine = (text: string, blockId?: string): void => {
    lines.push(text);
    if (blockId !== undefined) {
      lineToBlockId[lines.length] = blockId;
    }
  };

  if (doc.mode === "turtle") {
    pushLine("import oide.turtle.Turtle;");
  } else {
    pushLine("import oide.grid.GridRobot;");
    pushLine("import oide.grid.GridWorld;");
  }
  pushLine("");
  pushLine("public class BlocksProgram {");

  const emitBlocks = (
    blocks: readonly BlockNode[],
    indent: number,
    declaredVars: Set<string>,
    paramNames: ReadonlyMap<string, string>,
    methodVars: ReadonlySet<string>,
    paramTypes?: ReadonlyMap<string, ProcedureParamType>,
  ): void => {
    const pad = "    ".repeat(indent);
    for (const block of blocks) {
      if (block.disabled === true) {
        for (const { comment, blockId } of describeDisabledBlock(block, doc)) {
          pushLine(`${pad}// ${comment}`, blockId);
        }
        continue;
      }
      switch (block.kind) {
        case "repeat": {
          const reservedForLoop = new Set<string>([
            stageVarName,
            ...declaredVars,
            ...paramNames.values(),
            ...methodVars,
          ]);
          const idxVar = nextLoopVar(reservedForLoop);
          pushLine(
            `${pad}for (int ${idxVar} = 0; ${idxVar} < (int) (${emitJavaExpr(block.times, paramNames)}); ${idxVar}++) {`,
            block.id,
          );
          const innerDeclared = new Set(declaredVars);
          innerDeclared.add(idxVar);
          emitBlocks(block.body, indent + 1, innerDeclared, paramNames, methodVars, paramTypes);
          pushLine(`${pad}}`);
          break;
        }
        case "if_else":
          pushLine(`${pad}if (${emitJavaExpr(block.cond, paramNames)}) {`, block.id);
          emitBlocks(block.thenBody, indent + 1, new Set(declaredVars), paramNames, methodVars, paramTypes);
          if (block.elseBody.length > 0) {
            pushLine(`${pad}} else {`, block.id);
            emitBlocks(block.elseBody, indent + 1, new Set(declaredVars), paramNames, methodVars, paramTypes);
          }
          pushLine(`${pad}}`);
          break;
        case "while_do":
          pushLine(`${pad}while (${emitJavaExpr(block.cond, paramNames)}) {`, block.id);
          emitBlocks(block.body, indent + 1, new Set(declaredVars), paramNames, methodVars, paramTypes);
          pushLine(`${pad}}`);
          break;
        case "set_var": {
          const id = sanitizeJavaIdentifier(block.name);
          const exprCode = emitJavaExpr(block.value, paramNames);
          if (!declaredVars.has(id)) {
            declaredVars.add(id);
            pushLine(`${pad}${inferJavaType(block.value, paramTypes)} ${id} = ${exprCode};`, block.id);
          } else {
            pushLine(`${pad}${id} = ${exprCode};`, block.id);
          }
          break;
        }
        case "change_var": {
          const id = sanitizeJavaIdentifier(block.name);
          const deltaCode = emitJavaExpr(block.delta, paramNames);
          if (!declaredVars.has(id)) {
            declaredVars.add(id);
            pushLine(`${pad}double ${id} = ${deltaCode};`, block.id);
          } else {
            pushLine(`${pad}${id} += ${deltaCode};`, block.id);
          }
          break;
        }
        case "say":
          pushLine(`${pad}System.out.println(${emitJavaExpr(block.text, paramNames)});`, block.id);
          break;
        case "broadcast": {
          const methodName = `onEvent_${sanitizeJavaIdentifier(block.eventName)}`;
          const arg = doc.mode === "turtle" ? "t" : "bot";
          pushLine(`${pad}${methodName}(${arg});`, block.id);
          break;
        }
        case "call_procedure": {
          const proc = proceduresById.get(block.procedureId);
          if (proc === undefined) {
            const procId = sanitizeSingleLineComment(block.procedureId).replaceAll("\\", "\\\\");
            pushLine(`${pad}// Eigener Baustein ${procId} existiert nicht`, block.id);
            break;
          }
          const stageArg = doc.mode === "turtle" ? "t" : "bot";
          const callArgs = [
            stageArg,
            ...proc.params.map((param) => {
              const argExpr = Object.hasOwn(block.args, param.id)
                ? block.args[param.id]!
                : defaultExprForParamType(param.type);
              return emitJavaExpr(argExpr, paramNames);
            }),
          ];
          pushLine(`${pad}${javaProcNames.get(proc.id)}(${callArgs.join(", ")});`, block.id);
          break;
        }
        case "turtle_forward":
          pushLine(`${pad}t.forward(${emitJavaExpr(block.steps, paramNames)});`, block.id);
          break;
        case "turtle_backward":
          pushLine(`${pad}t.backward(${emitJavaExpr(block.steps, paramNames)});`, block.id);
          break;
        case "turtle_turn_right":
          pushLine(`${pad}t.right(${emitJavaExpr(block.deg, paramNames)});`, block.id);
          break;
        case "turtle_turn_left":
          pushLine(`${pad}t.left(${emitJavaExpr(block.deg, paramNames)});`, block.id);
          break;
        case "turtle_pen":
          pushLine(`${pad}${block.down ? "t.penDown();" : "t.penUp();"}`, block.id);
          break;
        case "turtle_color":
          pushLine(`${pad}t.setColor("${escapeQuotedString(block.color)}");`, block.id);
          break;
        case "turtle_width":
          pushLine(`${pad}t.setWidth(${emitJavaExpr(block.width, paramNames)});`, block.id);
          break;
        case "turtle_fill":
          pushLine(`${pad}t.setColor("${escapeQuotedString(block.color)}");`, block.id);
          pushLine(`${pad}t.beginFill();`, block.id);
          emitBlocks(block.body, indent, declaredVars, paramNames, methodVars, paramTypes);
          pushLine(`${pad}t.endFill();`, block.id);
          break;
        case "grid_move":
          pushLine(`${pad}bot.move();`, block.id);
          break;
        case "grid_turn_left":
          pushLine(`${pad}bot.turnLeft();`, block.id);
          break;
        case "grid_turn_right":
          pushLine(`${pad}bot.turnRight();`, block.id);
          break;
        case "grid_pick_up":
          pushLine(`${pad}bot.pickUp();`, block.id);
          break;
        case "grid_put_down":
          pushLine(`${pad}bot.putDown();`, block.id);
          break;
        case "grid_mark":
          pushLine(`${pad}bot.mark();`, block.id);
          break;
        case "grid_unmark":
          pushLine(`${pad}bot.unmark();`, block.id);
          break;
      }
    }
  };

  pushLine("    public static void main(String[] args) {");
  if (doc.mode === "turtle") {
    pushLine("        Turtle t = new Turtle();");
  } else {
    pushLine('        GridWorld world = GridWorld.load("level.grid.json");');
    pushLine("        GridRobot bot = world.robot();");
  }

  const mainDeclared = new Set<string>();
  const mainBodyVars = new Set<string>();
  for (const fiber of startFibers) {
    collectJavaVariablesInBlocks(fiber.blocks, mainBodyVars);
  }
  for (const fiber of startFibers) {
    emitBlocks(fiber.blocks, 2, mainDeclared, emptyParamNames, mainBodyVars);
  }
  pushLine("    }");

  const stageParam = doc.mode === "turtle" ? "Turtle t" : "GridRobot bot";
  for (const proc of procedures) {
    pushLine("");
    const paramNames = javaParamNamesByProc.get(proc.id) ?? emptyParamNames;
    const paramTypes = javaParamTypesByProc.get(proc.id);
    const bodyVars = javaBodyVarsByProc.get(proc.id) ?? new Set<string>();
    const paramList = [
      stageParam,
      ...proc.params.map(
        (param: ProcedureParam) => `${javaParamType(param.type)} ${paramNames.get(param.id)!}`,
      ),
    ];
    pushLine(`    private static void ${javaProcNames.get(proc.id)}(${paramList.join(", ")}) {`);
    emitBlocks(proc.body, 2, new Set(paramNames.values()), paramNames, bodyVars, paramTypes);
    pushLine("    }");
  }

  for (const fiber of eventFibers) {
    pushLine("");
    const methodName = javaEventMethodNames.get(fiber.id)!;
    const fiberVars = new Set<string>();
    collectJavaVariablesInBlocks(fiber.blocks, fiberVars);
    pushLine(`    private static void ${methodName}(${stageParam}) {`);
    emitBlocks(fiber.blocks, 2, new Set<string>(), emptyParamNames, fiberVars);
    pushLine("    }");
  }

  pushLine("}");

  return {
    language: "java",
    code: `${lines.join("\n")}\n`,
    lineToBlockId,
  };
}
