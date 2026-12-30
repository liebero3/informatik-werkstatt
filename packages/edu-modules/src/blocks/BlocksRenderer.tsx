import { Fragment } from "preact";
import { useMemo } from "preact/hooks";
import type { ThemeId } from "@oide/contracts";
import { PlayIcon } from "@oide/ui";
import {
  hasBlocksOptOut,
  parseBlockProgramReadOnly,
  type BlockFiber,
  type BlockNode,
} from "./ast-core.js";
import { BlockIcon, LoopBackIcon } from "./block-icons.js";
import {
  describeBlock,
  describeBranchDe,
  formatExprDe,
  getFiberTextDe,
  type BlockPart,
} from "./block-registry.js";
import { getTypeHintDe, inferExprType } from "./expr-types.js";
import { getBlockBranches } from "./selection.js";

export type BlocksRendererFontScale = "sm" | "md" | "lg" | "xl";

export interface BlocksReadOnlyRendererProps {
  /** Serialized `oide.blocks.v1` JSON string (or empty / `{}` starter). */
  readonly value: string;
  /** Active workbench or beamer theme (`light` | `dark` | `hc-light` | `hc-dark`). */
  readonly theme?: ThemeId;
  /** Font scale matching BeamerFontScale (`md` | `lg` | `xl`) or compact (`sm`). */
  readonly fontScale?: BlocksRendererFontScale;
  /** Compact density for Cockpit Beamer preview or SpeedGrader panes. */
  readonly compact?: boolean;
  /**
   * Defense-in-depth privacy guard for Zone 2 `/beamer`: immediately hides the program
   * when the serialized JSON carries `meta.showcaseOptOut === true`.
   * Keep false in private teacher views such as SpeedGrader.
   */
  readonly respectOptOut?: boolean;
  readonly className?: string;
}

const SAFE_HEX_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;

function ReadOnlyPart({ part }: { readonly part: BlockPart }) {
  switch (part.type) {
    case "text":
      return <span class={part.text.startsWith("°") ? "oide-blk-unit" : ""}>{part.text}</span>;
    case "name":
      return (
        <span class="oide-blk-value" data-shape="pill">
          <span>{part.text}</span>
        </span>
      );
    case "slot": {
      const { expr, expected } = part;
      const isCondition =
        expected === "boolean" || (expected !== "number" && inferExprType(expr) === "boolean");
      const hint = getTypeHintDe(expr, expected);
      return (
        <>
          <span class="oide-blk-value" data-shape={isCondition ? "hexagon" : "pill"}>
            <span>{formatExprDe(expr)}</span>
          </span>
          {hint !== null ? <span class="oide-blk-hint">{hint}</span> : null}
        </>
      );
    }
    case "choice": {
      const current = part.options.find((option) => option.value === part.value);
      return (
        <span class="oide-blk-choice">
          {SAFE_HEX_COLOR_RE.test(part.value) ? (
            <span class="oide-blk-swatch" style={{ background: part.value }} />
          ) : null}
          <span class="oide-blk-value" data-shape="choice">
            <span>{current?.labelDe ?? part.value}</span>
          </span>
        </span>
      );
    }
  }
}

function ReadOnlyBlockList({
  blocks,
  depth,
}: {
  readonly blocks: readonly BlockNode[];
  readonly depth: number;
}) {
  if (blocks.length === 0) {
    return <p class="oide-blk-empty">noch leer</p>;
  }
  return (
    <>
      {blocks.map((block, index) => (
        <ReadOnlyBlock key={`${block.id}-${index}`} block={block} depth={depth} />
      ))}
    </>
  );
}

function ReadOnlyBlock({
  block,
  depth,
}: {
  readonly block: BlockNode;
  readonly depth: number;
}) {
  const description = describeBlock(block);
  const [first, ...rest] = description.parts;
  const branches = getBlockBranches(block);
  const isPaused = block.disabled === true;
  const isElseFolded = block.kind === "if_else" && block.elseBody.length === 0;

  return (
    <div
      class="oide-blk"
      data-block-id={block.id}
      data-category={description.category}
      data-bracket={branches.length > 0}
      data-level={depth % 2 === 0 ? "even" : "odd"}
      data-paused={isPaused}
    >
      <div class="oide-blk-row">
        <span class="oide-blk-name">
          <BlockIcon kind={block.kind} />
          <span>{first?.type === "text" ? first.text : ""}</span>
        </span>
        {rest.map((part, index) => (
          <ReadOnlyPart key={index} part={part} />
        ))}
        {isPaused ? <span class="oide-blk-badge">Pausiert</span> : null}
      </div>
      {branches
        .filter(({ branch }) => branch !== "elseBody" || !isElseFolded)
        .map(({ branch, blocks }) => (
          <Fragment key={branch}>
            {branch === "elseBody" ? (
              <div class="oide-blk-row oide-blk-else">Sonst</div>
            ) : null}
            <div class="oide-blk-mouth" role="group" aria-label={describeBranchDe(block, branch)}>
              <ReadOnlyBlockList blocks={blocks} depth={depth + 1} />
            </div>
          </Fragment>
        ))}
      {branches.length > 0 ? (
        <div class="oide-blk-foot">
          {block.kind === "repeat" || block.kind === "while_do" ? <LoopBackIcon /> : null}
        </div>
      ) : null}
    </div>
  );
}

function ReadOnlyFiber({ fiber }: { readonly fiber: BlockFiber }) {
  const label = getFiberTextDe(fiber);
  return (
    <section class="oide-blk-script" aria-label={label}>
      <div class="oide-blk-hat">
        {fiber.trigger === "on_start" ? <PlayIcon size={18} /> : null}
        <span>{label}</span>
      </div>
      <ReadOnlyBlockList blocks={fiber.blocks} depth={0} />
    </section>
  );
}

/**
 * Slim, strictly read-only puzzle-block renderer for Zone 2 (`/beamer`, Cockpit preview,
 * SpeedGrader). Imports ONLY pure AST parsing and block descriptions:
 * - ZERO code execution (no `vm.ts`, no `@oide/stage` engines)
 * - ZERO interactive editing widgets (no `BlockPalette`, `SlotPopover`, `AngleDial`, drag/drop)
 * - ZERO PII and strict opt-out enforcement when `respectOptOut` is enabled.
 */
export function BlocksReadOnlyRenderer({
  value,
  theme = "hc-light",
  fontScale = "lg",
  compact = false,
  respectOptOut = false,
  className,
}: BlocksReadOnlyRendererProps) {
  const optedOut = useMemo(
    () => respectOptOut && hasBlocksOptOut(value),
    [respectOptOut, value],
  );

  const parsed = useMemo(
    () => (optedOut ? null : parseBlockProgramReadOnly(value)),
    [optedOut, value],
  );

  const rootClass = [
    "oide-blk-readonly",
    `oide-blk-readonly--${fontScale}`,
    compact ? "oide-blk-readonly--compact" : "",
    className ?? "",
  ]
    .filter((entry) => entry.length > 0)
    .join(" ");

  if (optedOut) {
    return (
      <div
        class={rootClass}
        data-theme={theme}
        data-compact={compact ? "true" : undefined}
      >
        <div role="status" class="oide-blk-readonly-optout">
          Projektion ausgeblendet (Beamer-Schutz aktiviert).
        </div>
      </div>
    );
  }

  if (parsed === null || !parsed.ok) {
    return (
      <div
        class={rootClass}
        data-theme={theme}
        data-compact={compact ? "true" : undefined}
      >
        <div role="alert" class="oide-blk-readonly-error oide-card oide-card--error">
          <p>
            <strong>Diese Datei enthält kein lesbares Blockprogramm.</strong>
          </p>
          <p>
            Die Datei bleibt unverändert und kann hier nicht als Blöcke dargestellt werden.
          </p>
          {parsed !== null && !parsed.ok ? (
            <p class="oide-blk-readonly-error-detail">
              <code>{parsed.error}</code>
            </p>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div
      class={rootClass}
      data-theme={theme}
      data-compact={compact ? "true" : undefined}
    >
      <div
        class="oide-blk-tree oide-blk-tree--readonly"
        role="group"
        aria-label="Blockprogramm (schreibgeschützt)"
        data-editable="false"
      >
        {parsed.doc.fibers.map((fiber, index) => (
          <ReadOnlyFiber key={`${fiber.id}-${index}`} fiber={fiber} />
        ))}
      </div>
    </div>
  );
}
