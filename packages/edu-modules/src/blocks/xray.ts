import type {
  BinaryOp,
  BlockFiber,
  BlockNode,
  BlockProgramDocument,
  ExprNode,
  SensorKind,
} from "./ast.js";
import {
  analyzePythonScope,
  assignedVariables,
  isForeignBlock,
  type PythonScope,
} from "./python-scope.js";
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

/** How tightly Python binds an expression; higher binds tighter (Python reference, section 6.17). */
function pythonPrecedence(expr: ExprNode): number {
  const sign = 7;
  switch (expr.kind) {
    case "binary":
      return PYTHON_BINARY_PRECEDENCE[expr.op];
    case "unary":
      return expr.op === "not" ? 3 : sign;
    case "number":
      return expr.value < 0 ? sign : sign + 1;
    default:
      return sign + 1;
  }
}

/** Names the generated program uses itself; a variable called `t` must not replace the turtle. */
const PYTHON_RESERVED_NAMES: Readonly<Record<BlockProgramDocument["mode"], readonly string[]>> = {
  turtle: ["Turtle", "t", "_", "print", "range", "int", "str", "round"],
  grid: ["GridWorld", "world", "bot", "_", "print", "range", "int", "str"],
};

/** True if the program picks a pen width itself before anything could be drawn. */
function startsWithPenWidth(fibers: readonly BlockFiber[]): boolean {
  for (const block of fibers[0]?.blocks ?? []) {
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
 * - A variable that may be read before it is set starts at 0.
 * - `turtle_fill` becomes `with t.fill(color):`, which restores the pen colour afterwards.
 * - A broadcast calls the functions of all receivers in order; without receivers it does nothing.
 *   Functions declare the variables they change as `global`.
 * - Blocks that belong to the other stage do nothing.
 *
 * Deliberately different, because matching them would need code no teacher would write:
 * - Number format: Blocks prints `2` and `3.333`, Python `2.0` and `3.3333333333333335`.
 *   Truth values print as `true` in Blocks and `True` in Python.
 * - Division and remainder by 0 give 0 in Blocks; Python stops with an error in that line.
 * - Remainder of negative numbers: the sign follows the dividend in Blocks, the divisor in Python.
 * - Calculating with texts, or keeping text and numbers in the same variable: Blocks converts
 *   silently (`"5" - 1` is 4, `"abc" - 1` is -1, `"0"` counts as false), Python stops with an error
 *   or compares as text.
 * - Mixing numbers and truth values: `true = 1` is false in Blocks and true in Python, and
 *   `3 and 5` is `true` in Blocks and `5` in Python. As a condition both mean the same.
 * - Scripts running at the same time: Blocks interleaves several start scripts, and a sender with its
 *   receivers, block by block. Python runs one start script after the other, and a function call
 *   finishes before the sender goes on. The results are the same if a script ends with its broadcast
 *   and only one script receives it: two receivers of `a1 a2` and `b1 b2` give `a1 b1 a2 b2` in
 *   Blocks and `a1 a2 b1 b2` in Python.
 * - Key handlers are defined, but nothing calls them, as in a Blocks run without key presses.
 * - Limits: Blocks stops after 2000 steps, Python has its own step, nesting and recursion limits.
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

  const pushLine = (text: string, blockId?: string): void => {
    lines.push(text);
    if (blockId !== undefined) {
      lineToBlockId[lines.length] = blockId;
    }
  };

  /** Adds parentheses if `expr` binds less tightly than its place in the expression requires. */
  const emitExpr = (expr: ExprNode, minPrecedence = 0): string => {
    const code = emitBareExpr(expr);
    return pythonPrecedence(expr) < minPrecedence ? `(${code})` : code;
  };

  const emitBareExpr = (expr: ExprNode): string => {
    switch (expr.kind) {
      case "number":
        return String(expr.value);
      case "string":
        return `"${escapeQuotedString(expr.value)}"`;
      case "boolean":
        return expr.value ? "True" : "False";
      case "var":
        return scope.nameOf(expr.name);
      case "sensor":
        return emitPythonSensor(expr.sensor, doc.mode);
      case "unary": {
        const precedence = pythonPrecedence(expr);
        // `-(-x)` instead of `--x`, which looks like a decrement.
        return expr.op === "not"
          ? `not ${emitExpr(expr.arg, precedence)}`
          : `-${emitExpr(expr.arg, precedence + 1)}`;
      }
      case "binary": {
        const isTextJoin = expr.op === "+" && scope.typeOf(expr) === "text";
        const emitOperand = (operand: ExprNode, minPrecedence: number): string =>
          isTextJoin && scope.typeOf(operand) !== "text"
            ? `str(${emitExpr(operand)})`
            : emitExpr(operand, minPrecedence);
        const precedence = pythonPrecedence(expr);
        const isLogic = expr.op === "and" || expr.op === "or";
        const isComparison = precedence === COMPARISON_PRECEDENCE;
        // `a - b - c` groups from the left. `a == b == c` would be a chain with another meaning.
        // For `and` and `or` the grouping makes no difference.
        const left = emitOperand(expr.left, isComparison ? precedence + 1 : precedence);
        const right = emitOperand(expr.right, isLogic ? precedence : precedence + 1);
        return `${left} ${expr.op} ${right}`;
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

  const emitBlocks = (blocks: readonly BlockNode[], indent: number): void => {
    const pad = "    ".repeat(indent);
    if (blocks.length === 0) {
      pushLine(`${pad}pass`);
      return;
    }
    for (const block of blocks) {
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
          const times = emitExpr(block.times);
          const count = scope.typeOf(block.times) === "int" ? times : `int(${times})`;
          pushLine(`${pad}for _ in range(${count}):`, block.id);
          emitBlocks(block.body, indent + 1);
          break;
        }
        case "if_else":
          pushLine(`${pad}if ${emitExpr(block.cond)}:`, block.id);
          emitBlocks(block.thenBody, indent + 1);
          if (block.elseBody.length > 0) {
            pushLine(`${pad}else:`, block.id);
            emitBlocks(block.elseBody, indent + 1);
          }
          break;
        case "while_do":
          pushLine(`${pad}while ${emitExpr(block.cond)}:`, block.id);
          emitBlocks(block.body, indent + 1);
          break;
        case "set_var":
          pushLine(`${pad}${scope.nameOf(block.name)} = ${emitExpr(block.value)}`, block.id);
          break;
        case "change_var":
          pushLine(`${pad}${scope.nameOf(block.name)} += ${emitExpr(block.delta)}`, block.id);
          break;
        case "say":
          pushLine(`${pad}print(${emitExpr(block.text)})`, block.id);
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
        case "turtle_forward":
          pushLine(`${pad}t.forward(${emitExpr(block.steps)})`, block.id);
          break;
        case "turtle_backward":
          pushLine(`${pad}t.backward(${emitExpr(block.steps)})`, block.id);
          break;
        case "turtle_turn_right":
          pushLine(`${pad}t.right(${emitExpr(block.deg)})`, block.id);
          break;
        case "turtle_turn_left":
          pushLine(`${pad}t.left(${emitExpr(block.deg)})`, block.id);
          break;
        case "turtle_pen":
          pushLine(`${pad}${block.down ? "t.pen_down()" : "t.pen_up()"}`, block.id);
          break;
        case "turtle_color":
          pushLine(`${pad}t.set_color("${escapeQuotedString(block.color)}")`, block.id);
          break;
        case "turtle_width":
          pushLine(`${pad}t.set_width(${emitExpr(block.width)})`, block.id);
          break;
        case "turtle_fill":
          pushLine(`${pad}with t.fill("${escapeQuotedString(block.color)}"):`, block.id);
          emitBlocks(block.body, indent + 1);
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
      }
    }
  };

  for (const fiber of eventFibers) {
    pushLine("");
    pushLine(`def ${scope.functionNameOf(fiber)}():`);
    const changed = assignedVariables(fiber.blocks, doc.mode);
    if (changed.size > 0) {
      pushLine(`    global ${[...changed].map(scope.nameOf).join(", ")}`);
    }
    emitBlocks(fiber.blocks, 1);
  }

  for (const fiber of startFibers) {
    pushLine("");
    if (startFibers.length > 1) {
      pushLine(`# Start-Strang: ${sanitizeSingleLineComment(fiber.id)}`);
    }
    emitBlocks(fiber.blocks, 0);
  }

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
    case "turtle_x":
      return "t.getX()";
    case "turtle_y":
      return "t.getY()";
    case "turtle_heading":
      return "t.getHeading()";
  }
}

function emitJavaExpr(expr: ExprNode, parenthesize = false): string {
  switch (expr.kind) {
    case "number":
      return String(expr.value);
    case "string":
      return `"${escapeQuotedString(expr.value)}"`;
    case "boolean":
      return expr.value ? "true" : "false";
    case "var":
      return sanitizeJavaIdentifier(expr.name);
    case "sensor":
      return emitJavaSensor(expr.sensor);
    case "unary": {
      const inner = emitJavaExpr(expr.arg, true);
      const rendered = expr.op === "not" ? `!${inner}` : `-${inner}`;
      return parenthesize ? `(${rendered})` : rendered;
    }
    case "binary": {
      const left = emitJavaExpr(expr.left, true);
      const right = emitJavaExpr(expr.right, true);
      const op = expr.op === "and" ? "&&" : expr.op === "or" ? "||" : expr.op;
      const rendered = `${left} ${op} ${right}`;
      return parenthesize ? `(${rendered})` : rendered;
    }
  }
}

function inferJavaType(expr: ExprNode): "double" | "String" | "boolean" {
  switch (expr.kind) {
    case "string":
      return "String";
    case "boolean":
      return "boolean";
    case "sensor":
      return expr.sensor.startsWith("grid_") ? "boolean" : "double";
    case "unary":
      return expr.op === "not" ? "boolean" : "double";
    case "binary":
      if (
        expr.op === "==" ||
        expr.op === "!=" ||
        expr.op === "<" ||
        expr.op === "<=" ||
        expr.op === ">" ||
        expr.op === ">=" ||
        expr.op === "and" ||
        expr.op === "or"
      ) {
        return "boolean";
      }
      if (
        expr.op === "+" &&
        (inferJavaType(expr.left) === "String" || inferJavaType(expr.right) === "String")
      ) {
        return "String";
      }
      return "double";
    default:
      return "double";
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
  ): void => {
    const pad = "    ".repeat(indent);
    for (const block of blocks) {
      switch (block.kind) {
        case "repeat": {
          loopCounter += 1;
          const idxVar = loopCounter === 1 ? "i" : `i${loopCounter}`;
          pushLine(
            `${pad}for (int ${idxVar} = 0; ${idxVar} < (int) (${emitJavaExpr(block.times)}); ${idxVar}++) {`,
            block.id,
          );
          emitBlocks(block.body, indent + 1, new Set(declaredVars));
          pushLine(`${pad}}`);
          break;
        }
        case "if_else":
          pushLine(`${pad}if (${emitJavaExpr(block.cond)}) {`, block.id);
          emitBlocks(block.thenBody, indent + 1, new Set(declaredVars));
          if (block.elseBody.length > 0) {
            pushLine(`${pad}} else {`, block.id);
            emitBlocks(block.elseBody, indent + 1, new Set(declaredVars));
          }
          pushLine(`${pad}}`);
          break;
        case "while_do":
          pushLine(`${pad}while (${emitJavaExpr(block.cond)}) {`, block.id);
          emitBlocks(block.body, indent + 1, new Set(declaredVars));
          pushLine(`${pad}}`);
          break;
        case "set_var": {
          const id = sanitizeJavaIdentifier(block.name);
          const exprCode = emitJavaExpr(block.value);
          if (!declaredVars.has(id)) {
            declaredVars.add(id);
            pushLine(`${pad}${inferJavaType(block.value)} ${id} = ${exprCode};`, block.id);
          } else {
            pushLine(`${pad}${id} = ${exprCode};`, block.id);
          }
          break;
        }
        case "change_var": {
          const id = sanitizeJavaIdentifier(block.name);
          const deltaCode = emitJavaExpr(block.delta);
          if (!declaredVars.has(id)) {
            declaredVars.add(id);
            pushLine(`${pad}double ${id} = ${deltaCode};`, block.id);
          } else {
            pushLine(`${pad}${id} += ${deltaCode};`, block.id);
          }
          break;
        }
        case "say":
          pushLine(`${pad}System.out.println(${emitJavaExpr(block.text)});`, block.id);
          break;
        case "broadcast": {
          const methodName = `onEvent_${sanitizeJavaIdentifier(block.eventName)}`;
          const arg = doc.mode === "turtle" ? "t" : "bot";
          pushLine(`${pad}${methodName}(${arg});`, block.id);
          break;
        }
        case "turtle_forward":
          pushLine(`${pad}t.forward(${emitJavaExpr(block.steps)});`, block.id);
          break;
        case "turtle_backward":
          pushLine(`${pad}t.backward(${emitJavaExpr(block.steps)});`, block.id);
          break;
        case "turtle_turn_right":
          pushLine(`${pad}t.right(${emitJavaExpr(block.deg)});`, block.id);
          break;
        case "turtle_turn_left":
          pushLine(`${pad}t.left(${emitJavaExpr(block.deg)});`, block.id);
          break;
        case "turtle_pen":
          pushLine(`${pad}${block.down ? "t.penDown();" : "t.penUp();"}`, block.id);
          break;
        case "turtle_color":
          pushLine(`${pad}t.setColor("${escapeQuotedString(block.color)}");`, block.id);
          break;
        case "turtle_width":
          pushLine(`${pad}t.setWidth(${emitJavaExpr(block.width)});`, block.id);
          break;
        case "turtle_fill":
          pushLine(`${pad}t.setColor("${escapeQuotedString(block.color)}");`, block.id);
          pushLine(`${pad}t.beginFill();`, block.id);
          emitBlocks(block.body, indent, declaredVars);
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

  const startFibers = doc.fibers.filter((f) => f.trigger === "on_start");
  const eventFibers = doc.fibers.filter((f) => f.trigger !== "on_start");

  const mainDeclared = new Set<string>();
  for (const fiber of startFibers) {
    emitBlocks(fiber.blocks, 2, mainDeclared);
  }
  pushLine("    }");

  for (const fiber of eventFibers) {
    pushLine("");
    const methodName =
      fiber.trigger === "on_broadcast"
        ? `onEvent_${sanitizeJavaIdentifier(fiber.eventName ?? fiber.id)}`
        : `onKey_${sanitizeJavaIdentifier(fiber.key ?? fiber.id)}`;
    const param = doc.mode === "turtle" ? "Turtle t" : "GridRobot bot";
    pushLine(`    private static void ${methodName}(${param}) {`);
    emitBlocks(fiber.blocks, 2, new Set<string>());
    pushLine("    }");
  }

  pushLine("}");

  return {
    language: "java",
    code: `${lines.join("\n")}\n`,
    lineToBlockId,
  };
}
