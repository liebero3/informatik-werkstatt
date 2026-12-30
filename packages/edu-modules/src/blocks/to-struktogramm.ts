import type { StruktolabNode, StruktogrammDocument } from "../struktogramm/struktogramm-doc.js";
import type { BlockFiber, BlockNode, BlockProgramDocument, ExprNode } from "./ast-core.js";
import {
  BINARY_OP_DE,
  COLOR_SWATCHES,
  SENSOR_DE,
  formatExprDe,
  getBlockTextDe,
} from "./block-registry.js";

/**
 * Pure isomorphic converter from `BlockProgramDocument` (`oide.blocks.v1`) to a valid
 * `StruktogrammDocument` (`struktolab/core` v2 tree) with clear German plain-text labels
 * for NRW-KLP Kl. 5/6 (#170).
 *
 * Strictly zero DOM, zero Preact, zero CSS, and zero runtime `struktolab` imports
 * so `@oide/edu-modules/blocks/core` remains Node-grader safe and the `blocks` lazy
 * chunk stays free of `struktolab/renderer` / `struktolab/editor`.
 */

const STRUKTOLAB_DOCUMENT_VERSION = 2;

/** Stays safely below `MAX_STRUKTOGRAMM_PATH_LENGTH` (300) in `struktogramm-doc.ts`. */
const MAX_SAFE_PATH_LENGTH = 280;

/** Stays safely below `MAX_STRUKTOGRAMM_AST_DEPTH` (128) in `struktogramm-doc.ts`. */
const MAX_SAFE_DEPTH = 64;

const MAX_LABEL_LENGTH = 180;

const CONTROL_AND_BREAK_RE = /[\r\n\u2028\u2029\u0000-\u001f\u007f]+/g;

function sanitizeLabel(raw: string): string {
  const collapsed = raw.replace(CONTROL_AND_BREAK_RE, " ").replace(/\s+/g, " ").trim();
  if (collapsed.length <= MAX_LABEL_LENGTH) {
    return collapsed;
  }
  return `${collapsed.slice(0, MAX_LABEL_LENGTH - 1).trimEnd()}…`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const KNOWN_EXPR_KINDS = new Set([
  "number",
  "string",
  "boolean",
  "var",
  "binary",
  "unary",
  "sensor",
]);

function isStructurallyValidExpr(value: unknown, depth = 0): value is ExprNode {
  if (depth > MAX_SAFE_DEPTH || !isPlainRecord(value)) {
    return false;
  }
  const kind = value["kind"];
  if (typeof kind !== "string" || !KNOWN_EXPR_KINDS.has(kind)) {
    return false;
  }
  switch (kind) {
    case "number":
      return typeof value["value"] === "number" && Number.isFinite(value["value"]);
    case "string":
      return typeof value["value"] === "string";
    case "boolean":
      return typeof value["value"] === "boolean";
    case "var":
      return typeof value["name"] === "string" && value["name"].trim().length > 0;
    case "unary":
      return (
        (value["op"] === "-" || value["op"] === "not") &&
        isStructurallyValidExpr(value["arg"], depth + 1)
      );
    case "binary":
      return (
        typeof value["op"] === "string" &&
        Object.hasOwn(BINARY_OP_DE, value["op"]) &&
        isStructurallyValidExpr(value["left"], depth + 1) &&
        isStructurallyValidExpr(value["right"], depth + 1)
      );
    case "sensor":
      return typeof value["sensor"] === "string" && Object.hasOwn(SENSOR_DE, value["sensor"]);
    default:
      return false;
  }
}

function safeFormatExprDe(value: unknown): string {
  if (isStructurallyValidExpr(value)) {
    try {
      const formatted = formatExprDe(value);
      if (typeof formatted === "string") {
        return sanitizeLabel(formatted);
      }
    } catch {
      // Fall through to generic representation below.
    }
  }
  if (typeof value === "string") {
    return sanitizeLabel(value);
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value === "boolean") {
    return value ? "wahr" : "falsch";
  }
  return "?";
}

function formatColorLabelDe(color: unknown): string {
  if (typeof color !== "string" || color.trim().length === 0) {
    return "?";
  }
  const known = COLOR_SWATCHES.find((swatch) => swatch.value.toLowerCase() === color.toLowerCase());
  return known?.labelDe ?? sanitizeLabel(color);
}

function formatProcedureCallLabel(raw: Record<string, unknown>): string {
  const rawName =
    typeof raw["name"] === "string"
      ? raw["name"]
      : typeof raw["procedureName"] === "string"
        ? raw["procedureName"]
        : typeof raw["procName"] === "string"
          ? raw["procName"]
          : "Unterprogramm";
  const name = sanitizeLabel(rawName) || "Unterprogramm";

  const rawArgs = raw["args"] ?? raw["arguments"];
  let formattedArgs = "";
  if (Array.isArray(rawArgs) && rawArgs.length > 0) {
    formattedArgs = rawArgs.map((arg) => safeFormatExprDe(arg)).join(", ");
  } else if (isPlainRecord(rawArgs)) {
    const entries = Object.entries(rawArgs);
    if (entries.length > 0) {
      formattedArgs = entries
        .map(([key, val]) => `${sanitizeLabel(key)} = ${safeFormatExprDe(val)}`)
        .join(", ");
    }
  }
  return sanitizeLabel(`Unterprogramm ${name}(${formattedArgs})`);
}

function formatUnknownBlockLabel(raw: Record<string, unknown>): string {
  const kind =
    typeof raw["kind"] === "string" && raw["kind"].trim().length > 0 ? raw["kind"] : "unbekannt";
  return sanitizeLabel(`Baustein (${kind})`);
}

function hasValidKnownBlockShape(raw: Record<string, unknown>): boolean {
  switch (raw["kind"]) {
    case "repeat":
      return isStructurallyValidExpr(raw["times"]);
    case "while_do":
    case "if_else":
      return isStructurallyValidExpr(raw["cond"]);
    case "set_var":
      return typeof raw["name"] === "string" && isStructurallyValidExpr(raw["value"]);
    case "change_var":
      return typeof raw["name"] === "string" && isStructurallyValidExpr(raw["delta"]);
    case "say":
      return isStructurallyValidExpr(raw["text"]);
    case "broadcast":
      return typeof raw["eventName"] === "string";
    case "turtle_forward":
    case "turtle_backward":
      return isStructurallyValidExpr(raw["steps"]);
    case "turtle_turn_right":
    case "turtle_turn_left":
      return isStructurallyValidExpr(raw["deg"]);
    case "turtle_pen":
      return typeof raw["down"] === "boolean";
    case "turtle_color":
    case "turtle_fill":
      return typeof raw["color"] === "string" && raw["color"].trim().length > 0;
    case "turtle_width":
      return isStructurallyValidExpr(raw["width"]);
    case "grid_move":
    case "grid_turn_left":
    case "grid_turn_right":
    case "grid_pick_up":
    case "grid_put_down":
    case "grid_mark":
    case "grid_unmark":
      return true;
    default:
      return false;
  }
}

function getKnownOrFallbackLabel(raw: Record<string, unknown>): string {
  if (raw["kind"] === "call_procedure") {
    return formatProcedureCallLabel(raw);
  }
  if (hasValidKnownBlockShape(raw)) {
    try {
      const formatted = getBlockTextDe(raw as unknown as BlockNode);
      if (typeof formatted === "string" && formatted.trim().length > 0) {
        return sanitizeLabel(formatted);
      }
    } catch {
      // Fall through to safe fallback label below.
    }
  }
  return formatUnknownBlockLabel(raw);
}

interface MutableStruktolabNode {
  type: string;
  text?: string;
  parameters?: readonly { readonly pos: string; readonly parName: string }[];
  child?: MutableStruktolabNode | null;
  trueChild?: MutableStruktolabNode | null;
  falseChild?: MutableStruktolabNode | null;
  followElement: MutableStruktolabNode | null;
}

function makeTaskNode(text: string): MutableStruktolabNode {
  return {
    type: "TaskNode",
    text: sanitizeLabel(text),
    followElement: null,
  };
}

function makeOutputNode(text: string): MutableStruktolabNode {
  return {
    type: "OutputNode",
    text: sanitizeLabel(text),
    followElement: null,
  };
}

function chainNodes(nodes: readonly MutableStruktolabNode[]): MutableStruktolabNode | null {
  if (nodes.length === 0) {
    return null;
  }
  for (let i = 0; i < nodes.length - 1; i += 1) {
    nodes[i]!.followElement = nodes[i + 1]!;
  }
  nodes[nodes.length - 1]!.followElement = null;
  return nodes[0]!;
}

/** Counts linear `followElement` hops for a non-empty chain returned by `mapSingleBlock`. */
function tailOf(head: MutableStruktolabNode): {
  readonly tail: MutableStruktolabNode;
  readonly length: number;
} {
  let cursor = head;
  let length = 1;
  while (cursor.followElement !== null) {
    cursor = cursor.followElement;
    length += 1;
  }
  return { tail: cursor, length };
}

function mapSingleBlock(
  raw: Record<string, unknown>,
  depth: number,
  pathLength: number,
): MutableStruktolabNode {
  if (raw["disabled"] === true) {
    return makeTaskNode(`(pausiert) ${getKnownOrFallbackLabel(raw)}`);
  }

  const kind = raw["kind"];
  if (kind === "call_procedure") {
    return makeTaskNode(formatProcedureCallLabel(raw));
  }

  switch (kind) {
    case "repeat":
      return {
        type: "CountLoopNode",
        text: sanitizeLabel(`Wiederhole ${safeFormatExprDe(raw["times"])} mal`),
        child: mapBlockList(raw["body"], depth + 1, pathLength + 1),
        followElement: null,
      };
    case "while_do":
      return {
        type: "HeadLoopNode",
        text: sanitizeLabel(`Solange ${safeFormatExprDe(raw["cond"])}`),
        child: mapBlockList(raw["body"], depth + 1, pathLength + 1),
        followElement: null,
      };
    case "if_else":
      return {
        type: "BranchNode",
        text: sanitizeLabel(safeFormatExprDe(raw["cond"])),
        trueChild: mapBlockList(raw["thenBody"], depth + 1, pathLength + 1),
        falseChild: mapBlockList(raw["elseBody"], depth + 1, pathLength + 1),
        followElement: null,
      };
    case "say":
      return makeOutputNode(safeFormatExprDe(raw["text"]));
    case "turtle_fill": {
      const startNode = makeTaskNode(`Füllung starten (${formatColorLabelDe(raw["color"])})`);
      const innerHead = mapBlockList(raw["body"], depth, pathLength + 1);
      if (innerHead === null) {
        const endNode = makeTaskNode("Füllung beenden");
        startNode.followElement = endNode;
        return startNode;
      }
      const { tail: innerTail, length: innerLength } = tailOf(innerHead);
      startNode.followElement = innerHead;
      if (pathLength + 1 + innerLength + 1 <= MAX_SAFE_PATH_LENGTH) {
        innerTail.followElement = makeTaskNode("Füllung beenden");
      }
      return startNode;
    }
    case "set_var":
    case "change_var":
    case "broadcast":
    case "turtle_forward":
    case "turtle_backward":
    case "turtle_turn_right":
    case "turtle_turn_left":
    case "turtle_pen":
    case "turtle_color":
    case "turtle_width":
    case "grid_move":
    case "grid_turn_left":
    case "grid_turn_right":
    case "grid_pick_up":
    case "grid_put_down":
    case "grid_mark":
    case "grid_unmark":
      return makeTaskNode(getKnownOrFallbackLabel(raw));
    default:
      return makeTaskNode(formatUnknownBlockLabel(raw));
  }
}

function mapBlockList(
  rawBlocks: unknown,
  depth: number,
  startingPathLength: number,
): MutableStruktolabNode | null {
  if (!Array.isArray(rawBlocks) || rawBlocks.length === 0) {
    return null;
  }
  if (depth > MAX_SAFE_DEPTH) {
    return makeTaskNode("… (Verschachtelung gekürzt)");
  }

  let head: MutableStruktolabNode | null = null;
  let tail: MutableStruktolabNode | null = null;
  let currentPathLength = startingPathLength;

  for (const rawBlock of rawBlocks) {
    if (
      !isPlainRecord(rawBlock) ||
      typeof rawBlock["kind"] !== "string" ||
      rawBlock["kind"].trim().length === 0
    ) {
      continue;
    }

    if (currentPathLength + 1 >= MAX_SAFE_PATH_LENGTH) {
      const truncated = makeTaskNode("… (weitere Bausteine gekürzt)");
      if (tail === null) {
        head = truncated;
      } else {
        tail.followElement = truncated;
      }
      break;
    }

    const mapped = mapSingleBlock(rawBlock, depth, currentPathLength);
    const { tail: segmentTail, length: segmentLength } = tailOf(mapped);

    if (head === null || tail === null) {
      head = mapped;
      tail = segmentTail;
    } else {
      tail.followElement = mapped;
      tail = segmentTail;
    }
    currentPathLength += segmentLength;
  }

  return head;
}

function getFiberFunctionNameDe(fiber: BlockFiber): string {
  switch (fiber.trigger) {
    case "on_start":
      return "Start";
    case "on_broadcast":
      return sanitizeLabel(`Signal: ${typeof fiber.eventName === "string" ? fiber.eventName : ""}`);
    case "on_key_pressed":
      return sanitizeLabel(`Taste: ${typeof fiber.key === "string" ? fiber.key : ""}`);
    default:
      return "Skript";
  }
}

interface RawProcedureLike {
  readonly name: string;
  readonly params: readonly string[];
  readonly body: readonly Record<string, unknown>[];
}

function extractFutureProcedures(doc: BlockProgramDocument): readonly RawProcedureLike[] {
  if (!isPlainRecord(doc)) {
    return [];
  }
  const rawProcedures = (doc as unknown as Record<string, unknown>)["procedures"];
  if (!Array.isArray(rawProcedures)) {
    return [];
  }
  const result: RawProcedureLike[] = [];
  for (const entry of rawProcedures) {
    if (!isPlainRecord(entry)) {
      continue;
    }
    const rawName =
      typeof entry["name"] === "string" && entry["name"].trim().length > 0
        ? entry["name"]
        : "Unterprogramm";
    const rawParams = entry["params"] ?? entry["parameters"];
    const params: string[] = [];
    if (Array.isArray(rawParams)) {
      for (const p of rawParams) {
        if (typeof p === "string" && p.trim().length > 0) {
          params.push(sanitizeLabel(p));
        } else if (isPlainRecord(p) && typeof p["name"] === "string" && p["name"].trim().length > 0) {
          params.push(sanitizeLabel(p["name"]));
        }
      }
    }
    const rawBody = entry["body"] ?? entry["blocks"];
    const body = Array.isArray(rawBody)
      ? rawBody.filter(
          (candidate): candidate is Record<string, unknown> =>
            isPlainRecord(candidate) &&
            typeof candidate["kind"] === "string" &&
            candidate["kind"].trim().length > 0,
        )
      : [];
    result.push({ name: sanitizeLabel(rawName), params, body });
  }
  return result;
}

/**
 * Converts a `BlockProgramDocument` into a normalized, read-only `StruktogrammDocument`
 * (Nassi-Shneiderman diagram) with German plain-text labels.
 */
export function blocksToStruktogramm(doc: BlockProgramDocument): StruktogrammDocument {
  const fibers = Array.isArray(doc?.fibers)
    ? doc.fibers.filter((fiber): fiber is BlockFiber => isPlainRecord(fiber))
    : [];
  const procedures = extractFutureProcedures(doc);
  let model: MutableStruktolabNode | null;

  if (
    procedures.length === 0 &&
    fibers.length === 1 &&
    fibers[0]!.trigger === "on_start"
  ) {
    model =
      mapBlockList(fibers[0]!.blocks, 0, 0) ??
      makeTaskNode("Noch keine Bausteine vorhanden");
  } else {
    const topLevelNodes: MutableStruktolabNode[] = [];
    let currentPathLength = 0;

    for (const fiber of fibers) {
      if (currentPathLength + 1 >= MAX_SAFE_PATH_LENGTH) {
        topLevelNodes.push(makeTaskNode("… (weitere Skripte gekürzt)"));
        break;
      }
      topLevelNodes.push({
        type: "FunctionNode",
        text: getFiberFunctionNameDe(fiber),
        parameters: [],
        child: mapBlockList(fiber.blocks, 1, currentPathLength + 1),
        followElement: null,
      });
      currentPathLength += 1;
    }

    for (const proc of procedures) {
      if (currentPathLength + 1 >= MAX_SAFE_PATH_LENGTH) {
        topLevelNodes.push(makeTaskNode("… (weitere Unterprogramme gekürzt)"));
        break;
      }
      topLevelNodes.push({
        type: "FunctionNode",
        text: proc.name,
        parameters: proc.params.map((parName, idx) => ({ pos: String(idx), parName })),
        child: mapBlockList(proc.body, 1, currentPathLength + 1),
        followElement: null,
      });
      currentPathLength += 1;
    }

    model = chainNodes(topLevelNodes) ?? makeTaskNode("Noch keine Bausteine vorhanden");
  }

  return {
    version: STRUKTOLAB_DOCUMENT_VERSION,
    model: model as unknown as StruktolabNode,
    settings: {
      lang: "de",
      fontSize: "14",
      colorMode: "color",
      scale: "1",
      codeMode: "pseudocode",
      hideCode: true,
    },
    ...(doc?.meta?.showcaseOptOut === true ? { showcaseOptOut: true } : {}),
  };
}
