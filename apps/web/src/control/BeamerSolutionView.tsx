import { useMemo } from "preact/hooks";
import {
  isProgramFile,
  pickMainProgram,
  type BeamerWorkspaceView,
} from "@oide/contracts";
import {
  sliceBeamerCodeLines,
  type BeamerFontScale,
  type BeamerPaneOptions,
} from "./beamer-view-helpers.js";
import { getModuleKindLabelDe } from "./cockpit-nav-helpers.js";
import {
  hasInlineBeamerOptOut,
  useLazyBlocksRenderer,
  useLazyStruktogrammRenderer,
} from "./lazy-diagram-renderers.js";

export interface BeamerSolutionViewProps {
  readonly workspace: BeamerWorkspaceView;
  readonly displayLabel: string;
  readonly fontScale: BeamerFontScale;
  readonly lineWrap: boolean;
  readonly options: BeamerPaneOptions;
  readonly compact?: boolean;
  readonly onLineClick?: (lineNumber: number) => void;
}

/**
 * Strictly PII-free, read-only classroom solution surface shared between
 * Zone 2 `/beamer` and the Cockpit's anonymous Beamer preview.
 * Zero code execution, zero `innerHTML`, lazy-loaded Struktogramm & Blocks renderers,
 * and defense-in-depth `showcaseOptOut` enforcement.
 */
export function BeamerSolutionView({
  workspace,
  displayLabel,
  fontScale,
  lineWrap,
  options,
  compact = false,
  onLineClick,
}: BeamerSolutionViewProps) {
  const primaryFile = useMemo(
    () => pickMainProgram(workspace.moduleKind, workspace.files) ?? workspace.files[0] ?? null,
    [workspace.files, workspace.moduleKind],
  );

  const isOptedOut = useMemo(
    () =>
      primaryFile !== null &&
      hasInlineBeamerOptOut(workspace.moduleKind, primaryFile.content),
    [primaryFile, workspace.moduleKind],
  );

  const isStruktogramm =
    !isOptedOut &&
    workspace.moduleKind === "struktogramm" &&
    primaryFile !== null &&
    !primaryFile.path.toLowerCase().endsWith(".txt") &&
    !primaryFile.path.toLowerCase().endsWith(".md");

  const isBlocks =
    !isOptedOut &&
    workspace.moduleKind === "blocks" &&
    primaryFile !== null &&
    isProgramFile("blocks", primaryFile.path);

  const struktogramm = useLazyStruktogrammRenderer(isStruktogramm);
  const blocks = useLazyBlocksRenderer(isBlocks);

  const sliced = useMemo(() => {
    if (primaryFile === null || isOptedOut) {
      return null;
    }
    return sliceBeamerCodeLines(
      primaryFile.content,
      options.excerptStartLine,
      options.excerptEndLine,
      options.highlightLines,
    );
  }, [
    isOptedOut,
    primaryFile,
    options.excerptStartLine,
    options.excerptEndLine,
    options.highlightLines,
  ]);

  if (primaryFile === null) {
    return (
      <section aria-label={displayLabel} class="oide-beamer-pane">
        <div class="oide-beamer-pane-header">
          <strong class="oide-beamer-pane-title">{displayLabel}</strong>
        </div>
        <div class="oide-beamer-empty" style={{ margin: "16px auto" }}>
          <p class="oide-beamer-empty-desc">Keine Datei zum Anzeigen vorhanden.</p>
        </div>
      </section>
    );
  }

  if (isOptedOut) {
    return (
      <section aria-label={displayLabel} class="oide-beamer-pane">
        <div class="oide-beamer-pane-header">
          <div class="oide-beamer-pane-heading">
            <span class="oide-beamer-pill oide-beamer-pill--accent">
              {displayLabel}
            </span>
          </div>
          <div class="oide-beamer-pane-badges">
            <span class="oide-beamer-pill">
              {getModuleKindLabelDe(workspace.moduleKind)}
            </span>
          </div>
        </div>
        <div role="status" class="oide-beamer-empty" style={{ margin: "16px auto" }}>
          <p class="oide-beamer-empty-desc">
            Projektion ausgeblendet (Beamer-Schutz aktiviert).
          </p>
        </div>
      </section>
    );
  }

  const codeClasses = [
    "oide-beamer-code",
    `oide-beamer-code--${fontScale}`,
    lineWrap ? "oide-beamer-code--wrap" : "",
    compact ? "oide-beamer-code--compact" : "",
  ]
    .filter((c) => c.length > 0)
    .join(" ");

  const isVisualDiagram = isStruktogramm || isBlocks;
  const StruktogrammRendererComp = struktogramm.Component;
  const BlocksRendererComp = blocks.Component;

  return (
    <section aria-label={displayLabel} class="oide-beamer-pane">
      <div class="oide-beamer-pane-header">
        <div class="oide-beamer-pane-heading">
          <span class="oide-beamer-pill oide-beamer-pill--accent">
            {displayLabel}
          </span>
          <span class="oide-beamer-pane-file">{primaryFile.path}</span>
        </div>
        <div class="oide-beamer-pane-badges">
          {!isVisualDiagram && sliced !== null && sliced.isExcerpt ? (
            <span class="oide-beamer-pill">
              Zeilen {sliced.effectiveStart}–{sliced.effectiveEnd}
            </span>
          ) : null}
          {!isVisualDiagram && options.highlightLines.length > 0 ? (
            <span class="oide-beamer-pill oide-beamer-pill--highlight">
              Markiert: {options.highlightLines.length}
            </span>
          ) : null}
          <span class="oide-beamer-pill">
            {getModuleKindLabelDe(workspace.moduleKind)}
          </span>
        </div>
      </div>

      {isStruktogramm ? (
        <div
          class={`oide-beamer-diagram-frame${compact ? " oide-beamer-diagram-frame--compact" : ""}`}
        >
          {StruktogrammRendererComp !== null ? (
            <StruktogrammRendererComp
              value={primaryFile.content}
              theme="hc-light"
            />
          ) : struktogramm.error !== null ? (
            <div role="alert" style={{ padding: "16px" }}>
              <p style={{ margin: "0 0 8px 0" }}>{struktogramm.error}</p>
              <button
                type="button"
                class="oide-btn oide-btn--compact"
                onClick={struktogramm.retry}
              >
                Erneut versuchen
              </button>
            </div>
          ) : (
            <p
              role="status"
              aria-busy="true"
              style={{ padding: "16px", margin: 0 }}
            >
              Struktogramm-Ansicht wird geladen…
            </p>
          )}
        </div>
      ) : isBlocks ? (
        <div
          class={`oide-beamer-diagram-frame oide-beamer-diagram-frame--blocks${compact ? " oide-beamer-diagram-frame--compact" : ""}`}
        >
          {BlocksRendererComp !== null ? (
            <BlocksRendererComp
              value={primaryFile.content}
              theme="hc-light"
              fontScale={fontScale}
              compact={compact}
              respectOptOut={true}
            />
          ) : blocks.error !== null ? (
            <div role="alert" style={{ padding: "16px" }}>
              <p style={{ margin: "0 0 8px 0" }}>{blocks.error}</p>
              <button
                type="button"
                class="oide-btn oide-btn--compact"
                onClick={blocks.retry}
              >
                Erneut versuchen
              </button>
            </div>
          ) : (
            <p
              role="status"
              aria-busy="true"
              style={{ padding: "16px", margin: 0 }}
            >
              Block-Ansicht wird geladen…
            </p>
          )}
        </div>
      ) : (
        <div class="oide-beamer-code-frame">
          <pre class={codeClasses}>
            {(sliced?.lines ?? []).map((line) => {
              const lineClass = [
                "oide-beamer-code-line",
                line.highlighted ? "oide-beamer-code-line--highlighted" : "",
                lineWrap ? "oide-beamer-code-line--wrap" : "",
                onLineClick !== undefined ? "oide-beamer-code-line--interactive" : "",
              ]
                .filter((c) => c.length > 0)
                .join(" ");
              return (
                <div
                  key={line.lineNumber}
                  class={lineClass}
                  data-line={line.lineNumber}
                  data-highlighted={line.highlighted ? "true" : undefined}
                  onClick={
                    onLineClick !== undefined
                      ? () => onLineClick(line.lineNumber)
                      : undefined
                  }
                >
                  <span class="oide-beamer-code-ln">{line.lineNumber}</span>
                  <span class="oide-beamer-code-text">{line.text}</span>
                </div>
              );
            })}
          </pre>
        </div>
      )}
    </section>
  );
}
