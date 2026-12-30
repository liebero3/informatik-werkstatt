import type { BlockFiber, BlockNode, ExprNode, SensorKind } from "./ast.js";
import {
  describeBlock,
  formatExprDe,
  getBlockTextDe,
  getFiberTextDe,
  type BlockDescription,
  type BlockPart,
} from "./block-registry.js";
import { assertNever } from "./selection.js";
import { sanitizePythonIdentifier } from "./xray.js";

/**
 * Pure, Node-isomorphic formatter for hybrid block headers ("Syntax-Brille": Deutsch | Python).
 * Swaps only the visual text labels on puzzle blocks while keeping every editable slot intact.
 * Zero DOM, zero Preact, zero `node:*` imports.
 */

export type BlockSyntaxMode = "de" | "python";

const text = (value: string): BlockPart => ({ type: "text", text: value });

function escapePythonString(raw: string): string {
  return raw
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r")
    .replaceAll("\t", "\\t");
}

function formatSensorPython(sensor: SensorKind): string {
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
    case "turtle_x":
      return "t.x";
    case "turtle_y":
      return "t.y";
    case "turtle_heading":
      return "t.heading";
    default:
      return assertNever(sensor);
  }
}

/** Readable Python syntax for any expression inside a hybrid block slot. */
export function formatExprPython(expr: ExprNode): string {
  const nested = (child: ExprNode): string =>
    child.kind === "binary" ? `(${formatExprPython(child)})` : formatExprPython(child);
  switch (expr.kind) {
    case "number":
      return String(expr.value);
    case "string":
      return `"${escapePythonString(expr.value)}"`;
    case "boolean":
      return expr.value ? "True" : "False";
    case "var":
      return sanitizePythonIdentifier(expr.name);
    case "unary":
      return expr.op === "not" ? `not ${nested(expr.arg)}` : `-${nested(expr.arg)}`;
    case "binary":
      return `${nested(expr.left)} ${expr.op} ${nested(expr.right)}`;
    case "sensor":
      return formatSensorPython(expr.sensor);
    default:
      return assertNever(expr);
  }
}

export function formatExprForSyntaxMode(
  expr: ExprNode,
  syntaxMode: BlockSyntaxMode,
): string {
  return syntaxMode === "python" ? formatExprPython(expr) : formatExprDe(expr);
}

function firstEditablePart(
  parts: readonly BlockPart[],
  kind: "slot" | "choice",
): BlockPart {
  const found = parts.find((part) => part.type === kind);
  if (found === undefined) {
    throw new Error(`Expected ${kind} part in block description.`);
  }
  return found;
}

/**
 * Returns the block description with German or Python header labels while reusing the
 * exact same editable slot/choice bindings from `describeBlock`.
 */
export function describeBlockForSyntaxMode(
  block: BlockNode,
  syntaxMode: BlockSyntaxMode,
): BlockDescription {
  const base = describeBlock(block);
  if (syntaxMode === "de") {
    return base;
  }

  const slotPart = () => firstEditablePart(base.parts, "slot");
  const choicePart = () => firstEditablePart(base.parts, "choice");

  switch (block.kind) {
    case "repeat":
      return {
        category: base.category,
        parts: [text("for _ in range("), slotPart(), text("):")],
      };
    case "if_else":
      return {
        category: base.category,
        parts: [text("if"), slotPart(), text(":")],
      };
    case "while_do":
      return {
        category: base.category,
        parts: [text("while"), slotPart(), text(":")],
      };
    case "broadcast":
      return {
        category: base.category,
        parts: [text(`${sanitizePythonIdentifier(`on_event_${block.eventName}`)}()`)],
      };
    case "set_var":
      return {
        category: base.category,
        parts: [text(sanitizePythonIdentifier(block.name)), text("="), slotPart()],
      };
    case "change_var":
      return {
        category: base.category,
        parts: [text(sanitizePythonIdentifier(block.name)), text("+="), slotPart()],
      };
    case "say":
      return {
        category: base.category,
        parts: [text("print("), slotPart(), text(")")],
      };
    case "turtle_forward":
      return {
        category: base.category,
        parts: [text("t.forward("), slotPart(), text(")")],
      };
    case "turtle_backward":
      return {
        category: base.category,
        parts: [text("t.backward("), slotPart(), text(")")],
      };
    case "turtle_turn_right":
      return {
        category: base.category,
        parts: [text("t.right("), slotPart(), text(")")],
      };
    case "turtle_turn_left":
      return {
        category: base.category,
        parts: [text("t.left("), slotPart(), text(")")],
      };
    case "turtle_pen": {
      const choice = choicePart();
      if (choice.type !== "choice") {
        return base;
      }
      return {
        category: base.category,
        parts: [
          text("t."),
          {
            ...choice,
            options: [
              { value: "down", labelDe: "pen_down()" },
              { value: "up", labelDe: "pen_up()" },
            ],
          },
        ],
      };
    }
    case "turtle_color":
      return {
        category: base.category,
        parts: [text("t.set_color("), choicePart(), text(")")],
      };
    case "turtle_width":
      return {
        category: base.category,
        parts: [text("t.set_width("), slotPart(), text(")")],
      };
    case "turtle_fill":
      return {
        category: base.category,
        parts: [text("with t.fill("), choicePart(), text("):")],
      };
    case "grid_move":
      return { category: base.category, parts: [text("bot.move()")] };
    case "grid_turn_left":
      return { category: base.category, parts: [text("bot.turn_left()")] };
    case "grid_turn_right":
      return { category: base.category, parts: [text("bot.turn_right()")] };
    case "grid_pick_up":
      return { category: base.category, parts: [text("bot.pick_up()")] };
    case "grid_put_down":
      return { category: base.category, parts: [text("bot.put_down()")] };
    case "grid_mark":
      return { category: base.category, parts: [text("bot.mark()")] };
    case "grid_unmark":
      return { category: base.category, parts: [text("bot.unmark()")] };
    default:
      return assertNever(block);
  }
}

/** Formats a single block's header as one clean line in German or Python syntax. */
export function formatBlockHeader(
  block: BlockNode,
  syntaxMode: BlockSyntaxMode,
): string {
  if (syntaxMode === "de") {
    return getBlockTextDe(block);
  }
  switch (block.kind) {
    case "repeat":
      return `for _ in range(${formatExprPython(block.times)}):`;
    case "if_else":
      return `if ${formatExprPython(block.cond)}:`;
    case "while_do":
      return `while ${formatExprPython(block.cond)}:`;
    case "broadcast":
      return `${sanitizePythonIdentifier(`on_event_${block.eventName}`)}()`;
    case "set_var":
      return `${sanitizePythonIdentifier(block.name)} = ${formatExprPython(block.value)}`;
    case "change_var":
      return `${sanitizePythonIdentifier(block.name)} += ${formatExprPython(block.delta)}`;
    case "say":
      return `print(${formatExprPython(block.text)})`;
    case "turtle_forward":
      return `t.forward(${formatExprPython(block.steps)})`;
    case "turtle_backward":
      return `t.backward(${formatExprPython(block.steps)})`;
    case "turtle_turn_right":
      return `t.right(${formatExprPython(block.deg)})`;
    case "turtle_turn_left":
      return `t.left(${formatExprPython(block.deg)})`;
    case "turtle_pen":
      return block.down ? "t.pen_down()" : "t.pen_up()";
    case "turtle_color":
      return `t.set_color("${escapePythonString(block.color)}")`;
    case "turtle_width":
      return `t.set_width(${formatExprPython(block.width)})`;
    case "turtle_fill":
      return `with t.fill("${escapePythonString(block.color)}"):`;
    case "grid_move":
      return "bot.move()";
    case "grid_turn_left":
      return "bot.turn_left()";
    case "grid_turn_right":
      return "bot.turn_right()";
    case "grid_pick_up":
      return "bot.pick_up()";
    case "grid_put_down":
      return "bot.put_down()";
    case "grid_mark":
      return "bot.mark()";
    case "grid_unmark":
      return "bot.unmark()";
    default:
      return assertNever(block);
  }
}

export function formatElseLabel(syntaxMode: BlockSyntaxMode): string {
  return syntaxMode === "python" ? "else:" : "Sonst";
}

export function formatFiberHeader(
  fiber: BlockFiber,
  syntaxMode: BlockSyntaxMode,
): string {
  if (syntaxMode === "de") {
    return getFiberTextDe(fiber);
  }
  switch (fiber.trigger) {
    case "on_start":
      return "# Start";
    case "on_broadcast":
      return `def ${sanitizePythonIdentifier(`on_event_${fiber.eventName ?? fiber.id}`)}():`;
    case "on_key_pressed":
      return `def ${sanitizePythonIdentifier(`on_key_${fiber.key ?? fiber.id}`)}():`;
    default:
      return assertNever(fiber.trigger);
  }
}
