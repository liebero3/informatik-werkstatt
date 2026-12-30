import type {
  BlocksProcedureMode,
  BlocksRuntimeConfig,
  BlocksToolboxProfile,
} from "@oide/contracts";
import type {
  BinaryOp,
  BlockNode,
  BlockProgramDocument,
  ExprNode,
  UnaryOp,
} from "./ast.js";
import type { PaletteItem } from "./palette-items.js";
import { getBlockStacks } from "./selection.js";

/**
 * Isomorphic task toolbox & quota policy engine for Kl. 6 Blocks (#152).
 * Runs identically in the browser (server-backed or serverless #164) and in the hardened Node grader.
 * Zero DOM, zero Preact, zero `node:*` imports.
 */

export type { BlocksProcedureMode, BlocksToolboxProfile };
export type BlocksPolicyConfig = BlocksRuntimeConfig;

export type BlockKind = BlockNode["kind"];
export type BlocksOperator = BinaryOp | UnaryOp;

export interface BlocksToolboxPreset {
  readonly id: BlocksToolboxProfile;
  readonly labelDe: string;
  readonly allowedBlocks: readonly BlockKind[];
  readonly allowedOperators: readonly BlocksOperator[];
  readonly allowVariables: boolean;
  readonly allowProcedures: BlocksProcedureMode;
}

export const ALL_BLOCK_KINDS: readonly BlockKind[] = [
  "repeat",
  "if_else",
  "while_do",
  "set_var",
  "change_var",
  "say",
  "broadcast",
  "turtle_forward",
  "turtle_backward",
  "turtle_turn_right",
  "turtle_turn_left",
  "turtle_pen",
  "turtle_color",
  "turtle_width",
  "turtle_fill",
  "grid_move",
  "grid_turn_left",
  "grid_turn_right",
  "grid_pick_up",
  "grid_put_down",
  "grid_mark",
  "grid_unmark",
];

export const ALL_BLOCK_OPERATORS: readonly BlocksOperator[] = [
  "+",
  "-",
  "*",
  "/",
  "%",
  "==",
  "!=",
  "<",
  "<=",
  ">",
  ">=",
  "and",
  "or",
  "not",
];

const KNOWN_BLOCK_KIND_SET: ReadonlySet<string> = new Set(ALL_BLOCK_KINDS);
const KNOWN_BLOCK_OPERATOR_SET: ReadonlySet<string> = new Set(ALL_BLOCK_OPERATORS);
const POLICY_KEYS: ReadonlySet<string> = new Set([
  "toolboxProfile",
  "maxBlocks",
  "allowedBlocks",
  "allowedOperators",
  "allowVariables",
  "allowProcedures",
  "blockQuotas",
  "allowExtraBlocksToggle",
]);

const TURTLE_BASIC_BLOCKS: readonly BlockKind[] = [
  "turtle_forward",
  "turtle_backward",
  "turtle_turn_right",
  "turtle_turn_left",
  "turtle_pen",
  "turtle_color",
  "turtle_width",
  "turtle_fill",
  "repeat",
  "say",
];

const TURTLE_LOOPS_BLOCKS: readonly BlockKind[] = [
  ...TURTLE_BASIC_BLOCKS,
  "if_else",
  "while_do",
];

const TURTLE_VARS_BLOCKS: readonly BlockKind[] = [
  ...TURTLE_LOOPS_BLOCKS,
  "set_var",
  "change_var",
  "broadcast",
];

const GRID_BASIC_BLOCKS: readonly BlockKind[] = [
  "grid_move",
  "grid_turn_left",
  "grid_turn_right",
  "grid_pick_up",
  "grid_put_down",
  "grid_mark",
  "grid_unmark",
  "repeat",
  "say",
];

const GRID_SENSORS_BLOCKS: readonly BlockKind[] = [
  ...GRID_BASIC_BLOCKS,
  "if_else",
  "while_do",
];

const COMPARISON_LOGIC_OPERATORS: readonly BlocksOperator[] = [
  "==",
  "!=",
  "<",
  "<=",
  ">",
  ">=",
  "and",
  "or",
  "not",
];

const GRID_SENSOR_OPERATORS: readonly BlocksOperator[] = ["not", "and", "or", "==", "!="];

export const BLOCKS_TOOLBOX_PRESETS: Readonly<Record<BlocksToolboxProfile, BlocksToolboxPreset>> = {
  "turtle-basic": {
    id: "turtle-basic",
    labelDe: "Turtle-Einstieg",
    allowedBlocks: TURTLE_BASIC_BLOCKS,
    allowedOperators: [],
    allowVariables: false,
    allowProcedures: "none",
  },
  "turtle-loops": {
    id: "turtle-loops",
    labelDe: "Turtle mit Schleifen & Bedingungen",
    allowedBlocks: TURTLE_LOOPS_BLOCKS,
    allowedOperators: COMPARISON_LOGIC_OPERATORS,
    allowVariables: false,
    allowProcedures: "none",
  },
  "turtle-vars": {
    id: "turtle-vars",
    labelDe: "Turtle mit Variablen",
    allowedBlocks: TURTLE_VARS_BLOCKS,
    allowedOperators: ALL_BLOCK_OPERATORS,
    allowVariables: true,
    allowProcedures: "simple",
  },
  "grid-basic": {
    id: "grid-basic",
    labelDe: "Gitterwelt-Einstieg",
    allowedBlocks: GRID_BASIC_BLOCKS,
    allowedOperators: [],
    allowVariables: false,
    allowProcedures: "none",
  },
  "grid-sensors": {
    id: "grid-sensors",
    labelDe: "Gitterwelt mit Sensoren",
    allowedBlocks: GRID_SENSORS_BLOCKS,
    allowedOperators: GRID_SENSOR_OPERATORS,
    allowVariables: false,
    allowProcedures: "none",
  },
  full: {
    id: "full",
    labelDe: "Alle Bausteine",
    allowedBlocks: ALL_BLOCK_KINDS,
    allowedOperators: ALL_BLOCK_OPERATORS,
    allowVariables: true,
    allowProcedures: "params",
  },
};

const BLOCK_KIND_LABELS_DE: Readonly<Record<string, string>> = {
  repeat: "Wiederhole",
  if_else: "Wenn / Sonst",
  while_do: "Solange",
  set_var: "Setze Variable",
  change_var: "Ändere Variable",
  say: "Sage",
  broadcast: "Sende Signal",
  turtle_forward: "Gehe vor",
  turtle_backward: "Gehe zurück",
  turtle_turn_right: "Drehe rechts",
  turtle_turn_left: "Drehe links",
  turtle_pen: "Stift auf/ab",
  turtle_color: "Stiftfarbe",
  turtle_width: "Stiftdicke",
  turtle_fill: "Fülle mit Farbe",
  grid_move: "Schritt vor",
  grid_turn_left: "Links drehen",
  grid_turn_right: "Rechts drehen",
  grid_pick_up: "Aufheben",
  grid_put_down: "Ablegen",
  grid_mark: "Feld markieren",
  grid_unmark: "Markierung entfernen",
};

const OPERATOR_LABELS_DE: Readonly<Record<string, string>> = {
  "+": "+",
  "-": "−",
  "*": "×",
  "/": "÷",
  "%": "Rest bei ÷",
  "==": "=",
  "!=": "≠",
  "<": "<",
  "<=": "≤",
  ">": ">",
  ">=": "≥",
  and: "und",
  or: "oder",
  not: "nicht",
};

const VARIABLE_BLOCK_KINDS: ReadonlySet<string> = new Set(["set_var", "change_var"]);
const VALID_PROCEDURE_MODES: ReadonlySet<string> = new Set(["none", "simple", "params"]);
const MAX_POLICY_BLOCKS = 512;

export function getBlockKindLabelDe(kind: string): string {
  return BLOCK_KIND_LABELS_DE[kind] ?? kind;
}

export function isKnownToolboxProfile(value: unknown): value is BlocksToolboxProfile {
  return typeof value === "string" && Object.hasOwn(BLOCKS_TOOLBOX_PRESETS, value);
}

export function isKnownBlockKind(value: unknown): value is BlockKind {
  return typeof value === "string" && KNOWN_BLOCK_KIND_SET.has(value);
}

export function isKnownBlockOperator(value: unknown): value is BlocksOperator {
  return typeof value === "string" && KNOWN_BLOCK_OPERATOR_SET.has(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type ValidateBlocksPolicyResult =
  | { readonly ok: true; readonly policy: BlocksPolicyConfig }
  | { readonly ok: false; readonly reasonDe: string };

/**
 * Strict, fail-closed validator for `BlocksPolicyConfig` (used by hidden tests & `oide verify`).
 * Rejects typos in `toolboxProfile`, unknown block kinds or operators, invalid number/boolean
 * field types, negative quotas, and unknown keys (unless `allowUnknownKeys: true`).
 */
export function validateBlocksPolicyConfig(
  raw: unknown,
  options: { readonly allowUnknownKeys?: boolean } = {},
): ValidateBlocksPolicyResult {
  if (!isPlainObject(raw)) {
    return { ok: false, reasonDe: "blocksPolicy muss ein JSON-Objekt sein." };
  }

  if (options.allowUnknownKeys !== true) {
    for (const key of Object.keys(raw)) {
      if (!POLICY_KEYS.has(key)) {
        return {
          ok: false,
          reasonDe: `Unbekannte Policy-Angabe „${key}“ in blocksPolicy.`,
        };
      }
    }
  }

  const out: {
    toolboxProfile?: BlocksToolboxProfile;
    maxBlocks?: number;
    allowedBlocks?: string[];
    allowedOperators?: string[];
    allowVariables?: boolean;
    allowProcedures?: BlocksProcedureMode;
    blockQuotas?: Record<string, number>;
    allowExtraBlocksToggle?: boolean;
  } = {};

  if (Object.hasOwn(raw, "toolboxProfile") && raw["toolboxProfile"] !== undefined) {
    const profile = raw["toolboxProfile"];
    if (!isKnownToolboxProfile(profile)) {
      return {
        ok: false,
        reasonDe: `Unbekanntes toolboxProfile „${String(raw["toolboxProfile"])}“. Erlaubt sind: ${Object.keys(BLOCKS_TOOLBOX_PRESETS).join(", ")}.`,
      };
    }
    out.toolboxProfile = profile;
  }

  if (Object.hasOwn(raw, "maxBlocks") && raw["maxBlocks"] !== undefined) {
    const maxBlocks = raw["maxBlocks"];
    if (
      typeof maxBlocks !== "number" ||
      !Number.isInteger(maxBlocks) ||
      maxBlocks < 1 ||
      maxBlocks > MAX_POLICY_BLOCKS
    ) {
      return {
        ok: false,
        reasonDe: `maxBlocks muss eine ganze Zahl zwischen 1 und ${MAX_POLICY_BLOCKS} sein.`,
      };
    }
    out.maxBlocks = maxBlocks;
  }

  if (Object.hasOwn(raw, "allowedBlocks") && raw["allowedBlocks"] !== undefined) {
    const allowedBlocks = raw["allowedBlocks"];
    if (!Array.isArray(allowedBlocks)) {
      return { ok: false, reasonDe: "allowedBlocks muss eine Liste von Blockarten sein." };
    }
    const cleaned: string[] = [];
    for (const entry of allowedBlocks) {
      if (!isKnownBlockKind(entry)) {
        return {
          ok: false,
          reasonDe: `Unbekannte Blockart „${String(entry)}“ in allowedBlocks.`,
        };
      }
      if (!cleaned.includes(entry)) {
        cleaned.push(entry);
      }
    }
    cleaned.sort();
    out.allowedBlocks = cleaned;
  }

  if (Object.hasOwn(raw, "allowedOperators") && raw["allowedOperators"] !== undefined) {
    const allowedOperators = raw["allowedOperators"];
    if (!Array.isArray(allowedOperators)) {
      return { ok: false, reasonDe: "allowedOperators muss eine Liste von Operatoren sein." };
    }
    const cleaned: string[] = [];
    for (const entry of allowedOperators) {
      if (!isKnownBlockOperator(entry)) {
        return {
          ok: false,
          reasonDe: `Unbekannter Operator „${String(entry)}“ in allowedOperators.`,
        };
      }
      if (!cleaned.includes(entry)) {
        cleaned.push(entry);
      }
    }
    cleaned.sort();
    out.allowedOperators = cleaned;
  }

  if (Object.hasOwn(raw, "allowVariables") && raw["allowVariables"] !== undefined) {
    if (typeof raw["allowVariables"] !== "boolean") {
      return { ok: false, reasonDe: "allowVariables muss true oder false sein." };
    }
    out.allowVariables = raw["allowVariables"];
  }

  if (Object.hasOwn(raw, "allowProcedures") && raw["allowProcedures"] !== undefined) {
    if (
      typeof raw["allowProcedures"] !== "string" ||
      !VALID_PROCEDURE_MODES.has(raw["allowProcedures"])
    ) {
      return {
        ok: false,
        reasonDe: "allowProcedures muss „none“, „simple“ oder „params“ sein.",
      };
    }
    out.allowProcedures = raw["allowProcedures"] as BlocksProcedureMode;
  }

  if (Object.hasOwn(raw, "blockQuotas") && raw["blockQuotas"] !== undefined) {
    const rawQuotas = raw["blockQuotas"];
    if (!isPlainObject(rawQuotas)) {
      return { ok: false, reasonDe: "blockQuotas muss ein Objekt aus Blockart und Anzahl sein." };
    }
    const quotas: Record<string, number> = {};
    for (const key of Object.keys(rawQuotas).sort()) {
      const value = rawQuotas[key];
      if (!isKnownBlockKind(key)) {
        return {
          ok: false,
          reasonDe: `Unbekannte Blockart „${key}“ in blockQuotas.`,
        };
      }
      if (
        typeof value !== "number" ||
        !Number.isInteger(value) ||
        value < 0 ||
        value > MAX_POLICY_BLOCKS
      ) {
        return {
          ok: false,
          reasonDe: `Kontingent für „${key}“ muss eine ganze Zahl zwischen 0 und ${MAX_POLICY_BLOCKS} sein.`,
        };
      }
      quotas[key] = value;
    }
    if (Object.keys(quotas).length === 0) {
      return { ok: false, reasonDe: "blockQuotas darf nicht leer sein." };
    }
    out.blockQuotas = quotas;
  }

  if (Object.hasOwn(raw, "allowExtraBlocksToggle") && raw["allowExtraBlocksToggle"] !== undefined) {
    if (typeof raw["allowExtraBlocksToggle"] !== "boolean") {
      return { ok: false, reasonDe: "allowExtraBlocksToggle muss true oder false sein." };
    }
    out.allowExtraBlocksToggle = raw["allowExtraBlocksToggle"];
  }

  if (Object.keys(out).length === 0) {
    return { ok: false, reasonDe: "blocksPolicy enthält keine gültigen Angaben." };
  }

  return { ok: true, policy: out };
}

/**
 * Safely parses and normalizes a lenient policy object (e.g. from `config_json` or `doc.meta`).
 * Drops unrecognized or invalid values so older documents always stay readable; for strict
 * fail-closed validation (hidden tests / `oide verify`), use `validateBlocksPolicyConfig`.
 */
export function normalizeBlocksPolicy(raw: unknown): BlocksPolicyConfig | undefined {
  if (!isPlainObject(raw)) {
    return undefined;
  }

  const out: {
    toolboxProfile?: BlocksToolboxProfile;
    maxBlocks?: number;
    allowedBlocks?: string[];
    allowedOperators?: string[];
    allowVariables?: boolean;
    allowProcedures?: BlocksProcedureMode;
    blockQuotas?: Record<string, number>;
    allowExtraBlocksToggle?: boolean;
  } = {};

  if (typeof raw["toolboxProfile"] === "string") {
    const trimmed = raw["toolboxProfile"].trim();
    if (isKnownToolboxProfile(trimmed)) {
      out.toolboxProfile = trimmed;
    }
  }
  if (
    typeof raw["maxBlocks"] === "number" &&
    Number.isInteger(raw["maxBlocks"]) &&
    raw["maxBlocks"] >= 1 &&
    raw["maxBlocks"] <= MAX_POLICY_BLOCKS
  ) {
    out.maxBlocks = raw["maxBlocks"];
  }
  if (Array.isArray(raw["allowedBlocks"])) {
    const cleaned = [
      ...new Set(
        raw["allowedBlocks"]
          .filter((entry): entry is string => typeof entry === "string")
          .map((entry) => entry.trim())
          .filter(isKnownBlockKind),
      ),
    ];
    out.allowedBlocks = cleaned;
  }
  if (Array.isArray(raw["allowedOperators"])) {
    const cleaned = [
      ...new Set(
        raw["allowedOperators"]
          .filter((entry): entry is string => typeof entry === "string")
          .map((entry) => entry.trim())
          .filter(isKnownBlockOperator),
      ),
    ];
    out.allowedOperators = cleaned;
  }
  if (typeof raw["allowVariables"] === "boolean") {
    out.allowVariables = raw["allowVariables"];
  }
  if (
    typeof raw["allowProcedures"] === "string" &&
    VALID_PROCEDURE_MODES.has(raw["allowProcedures"])
  ) {
    out.allowProcedures = raw["allowProcedures"] as BlocksProcedureMode;
  }
  if (isPlainObject(raw["blockQuotas"])) {
    const quotas: Record<string, number> = {};
    for (const key of Object.keys(raw["blockQuotas"]).sort()) {
      const trimmed = key.trim();
      const value = raw["blockQuotas"][key];
      if (
        isKnownBlockKind(trimmed) &&
        typeof value === "number" &&
        Number.isInteger(value) &&
        value >= 0 &&
        value <= MAX_POLICY_BLOCKS
      ) {
        quotas[trimmed] = value;
      }
    }
    if (Object.keys(quotas).length > 0) {
      out.blockQuotas = quotas;
    }
  }
  if (typeof raw["allowExtraBlocksToggle"] === "boolean") {
    out.allowExtraBlocksToggle = raw["allowExtraBlocksToggle"];
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

export interface ResolvedBlocksPolicy {
  readonly toolboxProfile: BlocksToolboxProfile | null;
  readonly allowedBlocks: ReadonlySet<string>;
  readonly allowedOperators: ReadonlySet<string>;
  readonly allowVariables: boolean;
  readonly allowProcedures: BlocksProcedureMode;
  readonly blockQuotas: Readonly<Record<string, number>>;
  readonly maxBlocks: number | null;
  readonly allowExtraBlocksToggle: boolean;
}

/** True when `policy` imposes at least one toolbox, variable, operator, quota or size rule. */
export function isBlocksPolicyActive(policy?: BlocksPolicyConfig | null): boolean {
  if (policy == null) {
    return false;
  }
  const hasRestrictedProfile =
    policy.toolboxProfile !== undefined &&
    isKnownToolboxProfile(policy.toolboxProfile) &&
    policy.toolboxProfile !== "full";
  const hasQuotas =
    policy.blockQuotas !== undefined && Object.keys(policy.blockQuotas).length > 0;
  return (
    hasRestrictedProfile ||
    policy.maxBlocks !== undefined ||
    policy.allowedBlocks !== undefined ||
    policy.allowedOperators !== undefined ||
    policy.allowVariables === false ||
    (policy.allowProcedures !== undefined && policy.allowProcedures !== "params") ||
    hasQuotas
  );
}

/** Expands a declarative `BlocksPolicyConfig` (preset + fine-grained overrides) into concrete sets. */
export function resolveBlocksPolicy(policy?: BlocksPolicyConfig | null): ResolvedBlocksPolicy {
  const presetKey =
    policy?.toolboxProfile !== undefined && isKnownToolboxProfile(policy.toolboxProfile)
      ? policy.toolboxProfile
      : null;
  const base = presetKey !== null ? BLOCKS_TOOLBOX_PRESETS[presetKey] : BLOCKS_TOOLBOX_PRESETS.full;

  const allowVariables = policy?.allowVariables ?? base.allowVariables;
  const allowProcedures = policy?.allowProcedures ?? base.allowProcedures;

  const allowedBlocks = new Set<string>(
    policy?.allowedBlocks !== undefined ? policy.allowedBlocks : base.allowedBlocks,
  );
  if (policy?.allowedBlocks === undefined && policy?.allowVariables === true) {
    allowedBlocks.add("set_var");
    allowedBlocks.add("change_var");
  }
  if (!allowVariables) {
    allowedBlocks.delete("set_var");
    allowedBlocks.delete("change_var");
  }

  const allowedOperators = new Set<string>(
    policy?.allowedOperators !== undefined ? policy.allowedOperators : base.allowedOperators,
  );

  const blockQuotas: Record<string, number> = {};
  if (policy?.blockQuotas !== undefined) {
    for (const [kind, limit] of Object.entries(policy.blockQuotas)) {
      if (typeof limit === "number" && Number.isInteger(limit) && limit >= 0) {
        blockQuotas[kind] = limit;
      }
    }
  }

  const maxBlocks =
    typeof policy?.maxBlocks === "number" &&
    Number.isInteger(policy.maxBlocks) &&
    policy.maxBlocks >= 1
      ? policy.maxBlocks
      : null;

  return {
    toolboxProfile: presetKey,
    allowedBlocks,
    allowedOperators,
    allowVariables,
    allowProcedures,
    blockQuotas,
    maxBlocks,
    allowExtraBlocksToggle: policy?.allowExtraBlocksToggle === true,
  };
}

export interface BlockCounts {
  readonly total: number;
  readonly byKind: Readonly<Record<string, number>>;
}

/** Safe child-list accessor that tolerates future/unknown block kinds without throwing. */
function getPolicyChildLists(block: BlockNode): readonly (readonly BlockNode[])[] {
  const raw = block as unknown as Record<string, unknown>;
  const lists: (readonly BlockNode[])[] = [];
  if (Array.isArray(raw["body"])) {
    lists.push(raw["body"] as readonly BlockNode[]);
  }
  if (Array.isArray(raw["thenBody"])) {
    lists.push(raw["thenBody"] as readonly BlockNode[]);
  }
  if (Array.isArray(raw["elseBody"])) {
    lists.push(raw["elseBody"] as readonly BlockNode[]);
  }
  return lists;
}

function collectSubtreeCounts(block: BlockNode, counts: Record<string, number>): number {
  let total = 1;
  counts[block.kind] = (counts[block.kind] ?? 0) + 1;
  for (const blocks of getPolicyChildLists(block)) {
    for (const child of blocks) {
      total += collectSubtreeCounts(child, counts);
    }
  }
  return total;
}

/** Counts every block in the document (including nested branches across all fibers). */
export function countBlocksInDoc(doc: BlockProgramDocument): BlockCounts {
  const byKind: Record<string, number> = {};
  let total = 0;
  for (const stack of getBlockStacks(doc)) {
    for (const block of stack.blocks) {
      total += collectSubtreeCounts(block, byKind);
    }
  }
  return { total, byKind };
}

export type BlocksPolicyViolationCode =
  | "max_blocks_exceeded"
  | "disallowed_block"
  | "quota_exceeded"
  | "variables_disallowed"
  | "disallowed_operator"
  | "procedures_disallowed"
  | "procedure_params_disallowed";

export interface BlocksPolicyViolation {
  readonly code: BlocksPolicyViolationCode;
  readonly messageDe: string;
  readonly blockId?: string;
  readonly blockKind?: string;
  readonly operator?: string;
}

export interface BlocksPolicyEvaluation {
  readonly passed: boolean;
  readonly blockCount: number;
  readonly maxBlocks: number | null;
  readonly remainingBlocks: number | null;
  readonly countsByKind: Readonly<Record<string, number>>;
  readonly remainingQuotas: Readonly<Record<string, number>>;
  readonly violations: readonly BlocksPolicyViolation[];
  readonly messagesDe: readonly string[];
}

function getDirectExprs(block: BlockNode): readonly ExprNode[] {
  switch (block.kind) {
    case "repeat":
      return [block.times];
    case "if_else":
    case "while_do":
      return [block.cond];
    case "set_var":
      return [block.value];
    case "change_var":
      return [block.delta];
    case "say":
      return [block.text];
    case "turtle_forward":
    case "turtle_backward":
      return [block.steps];
    case "turtle_turn_right":
    case "turtle_turn_left":
      return [block.deg];
    case "turtle_width":
      return [block.width];
    case "broadcast":
    case "turtle_pen":
    case "turtle_color":
    case "turtle_fill":
    case "grid_move":
    case "grid_turn_left":
    case "grid_turn_right":
    case "grid_pick_up":
    case "grid_put_down":
    case "grid_mark":
    case "grid_unmark":
      return [];
    default:
      return [];
  }
}

function checkExprPolicy(
  expr: ExprNode,
  blockId: string,
  resolved: ResolvedBlocksPolicy,
  violations: BlocksPolicyViolation[],
): void {
  switch (expr.kind) {
    case "var":
      if (!resolved.allowVariables) {
        violations.push({
          code: "variables_disallowed",
          blockId,
          messageDe: "Variablen sind in dieser Aufgabe nicht freigeschaltet.",
        });
      }
      return;
    case "unary":
      if (!resolved.allowedOperators.has(expr.op)) {
        const label = OPERATOR_LABELS_DE[expr.op] ?? expr.op;
        violations.push({
          code: "disallowed_operator",
          blockId,
          operator: expr.op,
          messageDe: `Operator „${label}“ ist in dieser Aufgabe nicht erlaubt.`,
        });
      }
      checkExprPolicy(expr.arg, blockId, resolved, violations);
      return;
    case "binary":
      if (!resolved.allowedOperators.has(expr.op)) {
        const label = OPERATOR_LABELS_DE[expr.op] ?? expr.op;
        violations.push({
          code: "disallowed_operator",
          blockId,
          operator: expr.op,
          messageDe: `Operator „${label}“ ist in dieser Aufgabe nicht erlaubt.`,
        });
      }
      checkExprPolicy(expr.left, blockId, resolved, violations);
      checkExprPolicy(expr.right, blockId, resolved, violations);
      return;
    case "number":
    case "string":
    case "boolean":
    case "sensor":
      return;
  }
}

function checkBlockSubtreePolicy(
  block: BlockNode,
  resolved: ResolvedBlocksPolicy,
  violations: BlocksPolicyViolation[],
): void {
  const rawKind = block.kind as string;
  const rawRecord = block as unknown as Record<string, unknown>;

  // Forward-compatible procedure checks (ready for future procedure blocks in oide.blocks.v1)
  if (rawKind === "proc_def" || rawKind === "proc_call") {
    if (resolved.allowProcedures === "none") {
      violations.push({
        code: "procedures_disallowed",
        blockId: block.id,
        blockKind: rawKind,
        messageDe: "Eigene Befehle (Prozeduren) sind in dieser Aufgabe nicht freigeschaltet.",
      });
    } else if (
      resolved.allowProcedures === "simple" &&
      ((Array.isArray(rawRecord["params"]) && rawRecord["params"].length > 0) ||
        (Array.isArray(rawRecord["args"]) && rawRecord["args"].length > 0))
    ) {
      violations.push({
        code: "procedure_params_disallowed",
        blockId: block.id,
        blockKind: rawKind,
        messageDe: "Eigene Befehle mit Parametern sind in dieser Aufgabe nicht freigeschaltet.",
      });
    }
  } else if (!resolved.allowVariables && VARIABLE_BLOCK_KINDS.has(rawKind)) {
    violations.push({
      code: "variables_disallowed",
      blockId: block.id,
      blockKind: rawKind,
      messageDe: "Variablen sind in dieser Aufgabe nicht freigeschaltet.",
    });
  } else if (!resolved.allowedBlocks.has(rawKind)) {
    violations.push({
      code: "disallowed_block",
      blockId: block.id,
      blockKind: rawKind,
      messageDe: `Baustein „${getBlockKindLabelDe(rawKind)}“ ist in dieser Aufgabe nicht erlaubt.`,
    });
  }

  for (const expr of getDirectExprs(block)) {
    checkExprPolicy(expr, block.id, resolved, violations);
  }

  for (const blocks of getPolicyChildLists(block)) {
    for (const child of blocks) {
      checkBlockSubtreePolicy(child, resolved, violations);
    }
  }
}

/**
 * Evaluates a block program against a task's `BlocksPolicyConfig`.
 * Never rejects readability — existing programs with extra blocks are always inspected cleanly
 * and produce clear German feedback messages.
 */
export function evaluateBlocksPolicy(
  doc: BlockProgramDocument,
  policy?: BlocksPolicyConfig | null,
): BlocksPolicyEvaluation {
  const resolved = resolveBlocksPolicy(policy);
  const { total: blockCount, byKind: countsByKind } = countBlocksInDoc(doc);
  const violations: BlocksPolicyViolation[] = [];

  for (const stack of getBlockStacks(doc)) {
    for (const block of stack.blocks) {
      checkBlockSubtreePolicy(block, resolved, violations);
    }
  }

  const remainingQuotas: Record<string, number> = {};
  for (const [kind, limit] of Object.entries(resolved.blockQuotas)) {
    const used = countsByKind[kind] ?? 0;
    remainingQuotas[kind] = Math.max(0, limit - used);
    if (used > limit) {
      violations.push({
        code: "quota_exceeded",
        blockKind: kind,
        messageDe: `Kontingent für „${getBlockKindLabelDe(kind)}“ überschritten (${used} von maximal ${limit} erlaubt).`,
      });
    }
  }

  if (resolved.maxBlocks !== null && blockCount > resolved.maxBlocks) {
    violations.push({
      code: "max_blocks_exceeded",
      messageDe: `Zu viele Bausteine verwendet (${blockCount} von maximal ${resolved.maxBlocks}).`,
    });
  }

  const messagesDe = [...new Set(violations.map((v) => v.messageDe))];
  const remainingBlocks =
    resolved.maxBlocks !== null ? Math.max(0, resolved.maxBlocks - blockCount) : null;

  return {
    passed: violations.length === 0,
    blockCount,
    maxBlocks: resolved.maxBlocks,
    remainingBlocks,
    countsByKind,
    remainingQuotas,
    violations,
    messagesDe,
  };
}

export interface PolicyFilterOptions {
  /** Only takes effect when `policy.allowExtraBlocksToggle === true`. */
  readonly extraBlocksUnlocked?: boolean;
}

export interface PolicyPaletteEntry {
  readonly item: PaletteItem;
  readonly remainingQuota: number | null;
  readonly quotaLimit: number | null;
  readonly isQuotaExhausted: boolean;
  readonly isMaxBlocksReached: boolean;
  readonly isExtraBlock: boolean;
  readonly disabled: boolean;
  readonly disabledReasonDe?: string;
}

/**
 * Adapts a palette item's default expression when the active policy forbids `not`
 * (e.g. `while_do` in grid mode starts with `grid_front_clear` instead of `not(grid_on_goal)`).
 */
function adaptPaletteItemToPolicy(
  item: PaletteItem,
  mode: BlockProgramDocument["mode"],
  resolved: ResolvedBlocksPolicy,
  unlockActive: boolean,
): PaletteItem {
  if (unlockActive || resolved.allowedOperators.has("not")) {
    return item;
  }
  if (
    item.block.kind === "while_do" &&
    item.block.cond.kind === "unary" &&
    item.block.cond.op === "not"
  ) {
    return {
      ...item,
      block: {
        ...item.block,
        cond:
          mode === "grid"
            ? { kind: "sensor", sensor: "grid_front_clear" }
            : { kind: "boolean", value: false },
      },
    };
  }
  return item;
}

/**
 * Pure palette filter & quota annotator for `BlockPalette`.
 * Keeps disallowed blocks hidden unless the optional differentiation toggle is permitted and active.
 */
export function filterPaletteItemsByPolicy(
  items: readonly PaletteItem[],
  doc: BlockProgramDocument,
  policy?: BlocksPolicyConfig | null,
  options: PolicyFilterOptions = {},
): readonly PolicyPaletteEntry[] {
  const resolved = resolveBlocksPolicy(policy);
  const unlockActive =
    options.extraBlocksUnlocked === true && resolved.allowExtraBlocksToggle === true;
  const { total: blockCount, byKind } = countBlocksInDoc(doc);
  const isMaxBlocksReached =
    !unlockActive && resolved.maxBlocks !== null && blockCount >= resolved.maxBlocks;

  const entries: PolicyPaletteEntry[] = [];
  for (const rawItem of items) {
    const item = adaptPaletteItemToPolicy(rawItem, doc.mode, resolved, unlockActive);
    const kind = item.block.kind;
    const quotaLimit = Object.hasOwn(resolved.blockQuotas, kind) ? resolved.blockQuotas[kind]! : null;
    const allowedInPolicy =
      resolved.allowedBlocks.has(kind) && (quotaLimit === null || quotaLimit > 0);

    if (!allowedInPolicy && !unlockActive) {
      continue;
    }

    const used = byKind[kind] ?? 0;
    const remainingQuota =
      !unlockActive && quotaLimit !== null ? Math.max(0, quotaLimit - used) : null;
    const isQuotaExhausted = remainingQuota !== null && remainingQuota <= 0;
    const disabled = isQuotaExhausted || isMaxBlocksReached;
    const disabledReasonDe = isQuotaExhausted
      ? `Kontingent für „${getBlockKindLabelDe(kind)}“ aufgebraucht (max. ${quotaLimit}×).`
      : isMaxBlocksReached
        ? `Höchstzahl von ${resolved.maxBlocks} Bausteinen erreicht.`
        : undefined;

    entries.push({
      item,
      remainingQuota,
      quotaLimit: unlockActive ? null : quotaLimit,
      isQuotaExhausted,
      isMaxBlocksReached,
      isExtraBlock: !allowedInPolicy && unlockActive,
      disabled,
      ...(disabledReasonDe !== undefined ? { disabledReasonDe } : {}),
    });
  }

  return entries;
}

export type BlockInsertPolicyResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reasonDe: string };

/**
 * Checks whether inserting `block` (including any nested subtree & expressions, e.g. via
 * insert, duplicate, or wrap) is allowed under the active policy.
 */
export function canInsertBlockUnderPolicy(
  doc: BlockProgramDocument,
  block: BlockNode,
  policy?: BlocksPolicyConfig | null,
  options: PolicyFilterOptions = {},
): BlockInsertPolicyResult {
  if (!isBlocksPolicyActive(policy)) {
    return { allowed: true };
  }
  const resolved = resolveBlocksPolicy(policy);
  if (options.extraBlocksUnlocked === true && resolved.allowExtraBlocksToggle === true) {
    return { allowed: true };
  }

  const current = countBlocksInDoc(doc);
  const addedCounts: Record<string, number> = {};
  const addedTotal = collectSubtreeCounts(block, addedCounts);

  if (resolved.maxBlocks !== null && current.total + addedTotal > resolved.maxBlocks) {
    return {
      allowed: false,
      reasonDe: `Höchstzahl von ${resolved.maxBlocks} Bausteinen erreicht. Lösche zuerst einen anderen Baustein.`,
    };
  }

  const subtreeViolations: BlocksPolicyViolation[] = [];
  checkBlockSubtreePolicy(block, resolved, subtreeViolations);
  if (subtreeViolations.length > 0) {
    return {
      allowed: false,
      reasonDe: subtreeViolations[0]!.messageDe,
    };
  }

  for (const [kind, added] of Object.entries(addedCounts)) {
    if (Object.hasOwn(resolved.blockQuotas, kind)) {
      const limit = resolved.blockQuotas[kind]!;
      const nextCount = (current.byKind[kind] ?? 0) + added;
      if (nextCount > limit) {
        return {
          allowed: false,
          reasonDe: `Kontingent für „${getBlockKindLabelDe(kind)}“ aufgebraucht (max. ${limit}×).`,
        };
      }
    }
  }

  return { allowed: true };
}

export interface AllowedConditionOperators {
  readonly allowNot: boolean;
  readonly allowVariables: boolean;
}

/** Pure SlotPopover / ExprSlot helper for condition & operator filtering. */
export function getAllowedConditionOperators(
  policy?: BlocksPolicyConfig | null,
  options: PolicyFilterOptions = {},
): AllowedConditionOperators {
  if (!isBlocksPolicyActive(policy)) {
    return { allowNot: true, allowVariables: true };
  }
  const resolved = resolveBlocksPolicy(policy);
  if (options.extraBlocksUnlocked === true && resolved.allowExtraBlocksToggle === true) {
    return { allowNot: true, allowVariables: true };
  }
  return {
    allowNot: resolved.allowedOperators.has("not"),
    allowVariables: resolved.allowVariables,
  };
}
