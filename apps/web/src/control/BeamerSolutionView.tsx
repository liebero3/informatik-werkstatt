import type { ComponentType } from "preact";
import { useEffect, useMemo, useState } from "preact/hooks";
import type { BeamerWorkspaceView } from "@oide/contracts";
import type { StruktogrammRendererProps } from "@oide/edu-modules/struktogramm/renderer";
import {
  sliceBeamerCodeLines,
  type BeamerFontScale,
  type BeamerPaneOptions,
} from "./beamer-view-helpers.js";
import { getModuleKindLabelDe } from "./cockpit-nav-helpers.js";

let cachedStruktogrammRenderer: ComponentType<StruktogrammRendererProps> | null =
  null;
let struktogrammRendererPromise: Promise<
  ComponentType<StruktogrammRendererProps>
> | null = null;

function loadStruktogrammRenderer(): Promise<
  ComponentType<StruktogrammRendererProps>
> {
  if (cachedStruktogrammRenderer !== null) {
    return Promise.resolve(cachedStruktogrammRenderer);
  }
  if (struktogrammRendererPromise === null) {
    struktogrammRendererPromise = import(
      "@oide/edu-modules/struktogramm/renderer"
    )
      .then((mod) => {
        cachedStruktogrammRenderer = mod.StruktogrammRenderer;
        return mod.StruktogrammRenderer;
      })
      .catch((err: unknown) => {
        struktogrammRendererPromise = null;
        throw err;
      });
  }
  return struktogrammRendererPromise;
}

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
 * Zero code execution, zero `innerHTML`, lazy-loaded Struktogramm renderer.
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
  const [StruktogrammRendererComp, setStruktogrammRendererComp] = useState<
    ComponentType<StruktogrammRendererProps> | null
  >(() => cachedStruktogrammRenderer);
  const [rendererError, setRendererError] = useState<string | null>(null);

  const primaryFile = workspace.files[0] ?? null;
  const isStruktogramm = workspace.moduleKind === "struktogramm";

  useEffect(() => {
    if (!isStruktogramm || StruktogrammRendererComp !== null) {
      return;
    }
    let cancelled = false;
    setRendererError(null);
    void loadStruktogrammRenderer()
      .then((comp) => {
        if (!cancelled) {
          setStruktogrammRendererComp(() => comp);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setRendererError("Struktogramm-Ansicht konnte nicht geladen werden.");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [isStruktogramm, StruktogrammRendererComp]);

  const sliced = useMemo(() => {
    if (primaryFile === null) {
      return null;
    }
    return sliceBeamerCodeLines(
      primaryFile.content,
      options.excerptStartLine,
      options.excerptEndLine,
      options.highlightLines,
    );
  }, [
    primaryFile,
    options.excerptStartLine,
    options.excerptEndLine,
    options.highlightLines,
  ]);

  if (primaryFile === null || sliced === null) {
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

  const codeClasses = [
    "oide-beamer-code",
    `oide-beamer-code--${fontScale}`,
    lineWrap ? "oide-beamer-code--wrap" : "",
    compact ? "oide-beamer-code--compact" : "",
  ]
    .filter((c) => c.length > 0)
    .join(" ");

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
          {sliced.isExcerpt ? (
            <span class="oide-beamer-pill">
              Zeilen {sliced.effectiveStart}–{sliced.effectiveEnd}
            </span>
          ) : null}
          {options.highlightLines.length > 0 ? (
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
          ) : rendererError !== null ? (
            <p role="alert" style={{ padding: "16px", margin: 0 }}>
              {rendererError}
            </p>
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
      ) : (
        <div class="oide-beamer-code-frame">
          <pre class={codeClasses}>
            {sliced.lines.map((line) => {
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
