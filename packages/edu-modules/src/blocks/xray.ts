import type {
  BlockFiber,
  BlockNode,
  BlockProgramDocument,
  ExprNode,
  SensorKind,
} from "./ast.js";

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

function emitPythonSensor(sensor: SensorKind): string {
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
    case "turtle_x":
      return "t.x";
    case "turtle_y":
      return "t.y";
    case "turtle_heading":
      return "t.heading";
  }
}

function emitPythonExpr(expr: ExprNode, parenthesize = false): string {
  switch (expr.kind) {
    case "number":
      return String(expr.value);
    case "string":
      return `"${escapeQuotedString(expr.value)}"`;
    case "boolean":
      return expr.value ? "True" : "False";
    case "var":
      return sanitizePythonIdentifier(expr.name);
    case "sensor":
      return emitPythonSensor(expr.sensor);
    case "unary": {
      const inner = emitPythonExpr(expr.arg, true);
      const rendered = expr.op === "not" ? `not ${inner}` : `-${inner}`;
      return parenthesize ? `(${rendered})` : rendered;
    }
    case "binary": {
      const left = emitPythonExpr(expr.left, true);
      const right = emitPythonExpr(expr.right, true);
      const rendered = `${left} ${expr.op} ${right}`;
      return parenthesize ? `(${rendered})` : rendered;
    }
  }
}

/**
 * Emits idiomatic Diffkurs Python (`from werkstatt import Turtle` / `GridWorld`)
 * with 4-space indentation and an accurate 1-based `lineToBlockId` source map.
 */
export function emitBlocksToPython(doc: BlockProgramDocument): XRayEmissionResult {
  const lines: string[] = [];
  const lineToBlockId: Record<number, string> = Object.create(null) as Record<number, string>;

  const pushLine = (text: string, blockId?: string): void => {
    lines.push(text);
    if (blockId !== undefined) {
      lineToBlockId[lines.length] = blockId;
    }
  };

  if (doc.mode === "turtle") {
    pushLine("from werkstatt import Turtle");
    pushLine("");
    pushLine("t = Turtle()");
  } else {
    pushLine("from werkstatt import GridWorld");
    pushLine("");
    pushLine('world = GridWorld.load("level.grid.json")');
    pushLine("bot = world.robot()");
  }

  const emitBlocks = (blocks: readonly BlockNode[], indent: number): void => {
    const pad = "    ".repeat(indent);
    if (blocks.length === 0) {
      pushLine(`${pad}pass`);
      return;
    }
    for (const block of blocks) {
      switch (block.kind) {
        case "repeat":
          pushLine(`${pad}for _ in range(int(${emitPythonExpr(block.times)})):`, block.id);
          emitBlocks(block.body, indent + 1);
          break;
        case "if_else":
          pushLine(`${pad}if ${emitPythonExpr(block.cond)}:`, block.id);
          emitBlocks(block.thenBody, indent + 1);
          if (block.elseBody.length > 0) {
            pushLine(`${pad}else:`, block.id);
            emitBlocks(block.elseBody, indent + 1);
          }
          break;
        case "while_do":
          pushLine(`${pad}while ${emitPythonExpr(block.cond)}:`, block.id);
          emitBlocks(block.body, indent + 1);
          break;
        case "set_var":
          pushLine(
            `${pad}${sanitizePythonIdentifier(block.name)} = ${emitPythonExpr(block.value)}`,
            block.id,
          );
          break;
        case "change_var":
          pushLine(
            `${pad}${sanitizePythonIdentifier(block.name)} += ${emitPythonExpr(block.delta)}`,
            block.id,
          );
          break;
        case "say":
          pushLine(`${pad}print(${emitPythonExpr(block.text)})`, block.id);
          break;
        case "broadcast":
          pushLine(`${pad}on_event_${sanitizePythonIdentifier(block.eventName)}()`, block.id);
          break;
        case "turtle_forward":
          pushLine(`${pad}t.forward(${emitPythonExpr(block.steps)})`, block.id);
          break;
        case "turtle_backward":
          pushLine(`${pad}t.backward(${emitPythonExpr(block.steps)})`, block.id);
          break;
        case "turtle_turn_right":
          pushLine(`${pad}t.right(${emitPythonExpr(block.deg)})`, block.id);
          break;
        case "turtle_turn_left":
          pushLine(`${pad}t.left(${emitPythonExpr(block.deg)})`, block.id);
          break;
        case "turtle_pen":
          pushLine(`${pad}${block.down ? "t.pen_down()" : "t.pen_up()"}`, block.id);
          break;
        case "turtle_color":
          pushLine(`${pad}t.set_color("${escapeQuotedString(block.color)}")`, block.id);
          break;
        case "turtle_width":
          pushLine(`${pad}t.set_width(${emitPythonExpr(block.width)})`, block.id);
          break;
        case "turtle_fill":
          pushLine(`${pad}t.set_color("${escapeQuotedString(block.color)}")`, block.id);
          pushLine(`${pad}with t.fill():`, block.id);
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

  const eventFibers: BlockFiber[] = [];
  const startFibers: BlockFiber[] = [];
  for (const fiber of doc.fibers) {
    if (fiber.trigger === "on_start") {
      startFibers.push(fiber);
    } else {
      eventFibers.push(fiber);
    }
  }

  for (const fiber of eventFibers) {
    pushLine("");
    const fnName =
      fiber.trigger === "on_broadcast"
        ? `on_event_${sanitizePythonIdentifier(fiber.eventName ?? fiber.id)}`
        : `on_key_${sanitizePythonIdentifier(fiber.key ?? fiber.id)}`;
    pushLine(`def ${fnName}():`);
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
