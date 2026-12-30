import type { CommandBatchPacket, SourceAnchor } from "@oide/contracts/stage-protocol";
import { StepBackIcon, StepForwardIcon } from "@oide/ui";
import type { ComponentChildren } from "preact";
import { useEffect, useRef } from "preact/hooks";
import { StageViewport } from "../stage/StageViewport.js";
import type { BlocksRunResult, BlocksTraceFrame } from "./vm.js";
import type { XRayEmissionResult } from "./xray.js";

/** Views next to the program: stage, generated code and variables, all on one timeline. */

export interface TimeTravelBarProps {
  readonly stepIndex: number;
  readonly stepCount: number;
  readonly onSeek: (stepIndex: number) => void;
}

export function TimeTravelBar({ stepIndex, stepCount, onSeek }: TimeTravelBarProps) {
  return (
    <div
      role="toolbar"
      aria-label="Zeitreise-Steuerung für Blöcke"
      class="oide-toolbar oide-toolbar--footer"
      style={{ fontSize: "12px" }}
    >
      <button
        type="button"
        class="oide-btn oide-btn--compact"
        aria-label="Einen Block-Schritt zurück"
        disabled={stepIndex <= 0}
        onClick={() => onSeek(Math.max(0, stepIndex - 1))}
      >
        <StepBackIcon size={13} />
        <span>Zurück</span>
      </button>
      <button
        type="button"
        class="oide-btn oide-btn--compact"
        aria-label="Einen Block-Schritt vor"
        disabled={stepIndex >= stepCount - 1}
        onClick={() => onSeek(Math.min(stepCount - 1, stepIndex + 1))}
      >
        <span>Vor</span>
        <StepForwardIcon size={13} />
      </button>
      <input
        type="range"
        aria-label="Block-Zeitreise"
        min={0}
        max={Math.max(0, stepCount - 1)}
        value={Math.max(0, stepIndex)}
        disabled={stepCount === 0}
        onInput={(e) => onSeek(Number(e.currentTarget.value))}
        style={{ flex: "1 1 100px", minWidth: "80px" }}
      />
      <span class="oide-code" style={{ whiteSpace: "nowrap", color: "var(--oide-fg-muted)" }}>
        {stepCount === 0 ? 0 : stepIndex + 1} / {stepCount}
      </span>
    </div>
  );
}

export interface StagePanelProps {
  readonly packets: readonly CommandBatchPacket[];
  readonly onSelectSourceAnchor: (anchor: SourceAnchor) => void;
  readonly footer: ComponentChildren;
}

export function StagePanel({ packets, onSelectSourceAnchor, footer }: StagePanelProps) {
  return (
    <div class="oide-workspace-pane">
      <div class="oide-workspace-editor-slot">
        <StageViewport
          packets={packets}
          showDemoPicker={false}
          onSelectSourceAnchor={onSelectSourceAnchor}
          ariaLabel="Kl.-6-Blöcke-Bühne"
        />
      </div>
      {footer}
    </div>
  );
}

const XRAY_LANGUAGES = [
  { id: "python", labelDe: "Python (Diffkurs)" },
  { id: "java", labelDe: "Java (Sek II)" },
] as const;

export interface XRayPanelProps {
  readonly emission: XRayEmissionResult;
  readonly highlightedBlockId: string | null;
  readonly hoveredBlockId?: string | null;
  /** 1-based line numbers briefly highlighted after an edit (~1.5 s line flash). */
  readonly flashedLines?: ReadonlySet<number>;
  /** Only enabled in profile `sek2`; outside Sek II Java X-Ray stays hidden. */
  readonly allowJava?: boolean;
  readonly onSelectLanguage: (language: XRayEmissionResult["language"]) => void;
  readonly onSelectBlock: (blockId: string) => void;
  readonly onHoverBlock?: (blockId: string | null) => void;
  /** Optional bridge actions (e.g. Auto-Parsons, one-way Python handoff). */
  readonly actions?: ComponentChildren;
  readonly footer: ComponentChildren;
}

export function XRayPanel({
  emission,
  highlightedBlockId,
  hoveredBlockId = null,
  flashedLines,
  allowJava = false,
  onSelectLanguage,
  onSelectBlock,
  onHoverBlock,
  actions,
  footer,
}: XRayPanelProps) {
  const codeContainerRef = useRef<HTMLDivElement | null>(null);
  const activeSpan =
    highlightedBlockId !== null ? emission.blockSpans[highlightedBlockId] : undefined;
  const hoverSpan = hoveredBlockId !== null ? emission.blockSpans[hoveredBlockId] : undefined;

  useEffect(() => {
    if (activeSpan === undefined) {
      return;
    }
    const target = codeContainerRef.current?.querySelector<HTMLElement>(
      `[data-line="${activeSpan.startLine}"]`,
    );
    target?.scrollIntoView?.({ block: "nearest" });
  }, [activeSpan?.startLine, activeSpan?.endLine, emission.language]);

  const codeLines = emission.code.trimEnd().split("\n");

  return (
    <div class="oide-workspace-pane">
      <div class="oide-stack" style={{ flex: "1 1 auto", overflow: "auto" }}>
        <div class="oide-blk-xray-bar">
          {allowJava ? (
            <div
              class="oide-segmented"
              role="group"
              aria-label="Röntgenblick-Sprache"
              style={{ maxWidth: "280px" }}
            >
              {XRAY_LANGUAGES.map((language) => (
                <button
                  key={language.id}
                  type="button"
                  class="oide-tab"
                  aria-selected={emission.language === language.id}
                  aria-pressed={emission.language === language.id}
                  style={{ flex: "1 0 auto" }}
                  onClick={() => onSelectLanguage(language.id)}
                >
                  {language.labelDe}
                </button>
              ))}
            </div>
          ) : (
            <span class="oide-blk-xray-lang-badge">Python</span>
          )}
          {actions !== undefined ? <div class="oide-blk-xray-actions">{actions}</div> : null}
        </div>
        <div
          ref={codeContainerRef}
          class="oide-code oide-console-pre oide-blk-xray-code"
          role="region"
          aria-label={emission.language === "java" ? "Java-Röntgenblick" : "Python-Röntgenblick"}
          onMouseLeave={onHoverBlock !== undefined ? () => onHoverBlock(null) : undefined}
        >
          {codeLines.map((line, idx) => {
            const lineNum = idx + 1;
            const mappedBlockId = emission.lineToBlockId[lineNum];
            const isActive =
              activeSpan !== undefined
                ? lineNum >= activeSpan.startLine && lineNum <= activeSpan.endLine
                : highlightedBlockId !== null && mappedBlockId === highlightedBlockId;
            const isHovered =
              hoverSpan !== undefined &&
              lineNum >= hoverSpan.startLine &&
              lineNum <= hoverSpan.endLine;
            const isFlashed = flashedLines?.has(lineNum) === true;
            const isInteractive = mappedBlockId !== undefined;
            return (
              <div
                key={lineNum}
                class="oide-blk-xray-line"
                data-line={lineNum}
                data-block-id={mappedBlockId}
                data-active={isActive}
                data-hovered={isHovered}
                data-flashed={isFlashed}
                data-interactive={isInteractive}
                tabIndex={isInteractive ? 0 : undefined}
                role={isInteractive ? "button" : undefined}
                onMouseEnter={
                  onHoverBlock !== undefined ? () => onHoverBlock(mappedBlockId ?? null) : undefined
                }
                onClick={() => {
                  if (mappedBlockId !== undefined) {
                    onSelectBlock(mappedBlockId);
                  }
                }}
                onKeyDown={
                  isInteractive
                    ? (e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onSelectBlock(mappedBlockId);
                        }
                      }
                    : undefined
                }
              >
                <span class="oide-blk-xray-lineno" aria-hidden="true">
                  {lineNum}
                </span>
                <span class="oide-blk-xray-text">{line}</span>
              </div>
            );
          })}
        </div>
      </div>
      {footer}
    </div>
  );
}

export interface VariablesPanelProps {
  readonly run: BlocksRunResult;
  readonly frame: BlocksTraceFrame | null;
  readonly stepIndex: number;
  readonly footer: ComponentChildren;
}

export function VariablesPanel({ run, frame, stepIndex, footer }: VariablesPanelProps) {
  const variables = Object.entries(frame?.vars ?? {});
  const stdout = frame?.stdout ?? run.stdout;
  return (
    <div class="oide-workspace-pane">
      <div class="oide-stack" style={{ flex: "1 1 auto", overflow: "auto" }}>
        <section>
          <h4 style={{ margin: "0 0 6px 0", fontSize: "13px" }}>
            Variablen (Schritt {stepIndex + 1})
          </h4>
          {variables.length > 0 ? (
            <div class="oide-table-wrap">
              <table class="oide-table">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Wert</th>
                  </tr>
                </thead>
                <tbody>
                  {variables.map(([name, value]) => (
                    <tr key={name}>
                      <td class="oide-code">{name}</td>
                      <td class="oide-code">{String(value)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p class="oide-empty-state" style={{ margin: 0, padding: 0 }}>
              Keine Variablen gesetzt.
            </p>
          )}
        </section>
        <section>
          <h4 style={{ margin: "0 0 6px 0", fontSize: "13px" }}>Ausgabe (Sage-Blöcke)</h4>
          <pre class="oide-code oide-console-pre">
            {stdout.length > 0 ? stdout.join("\n") : "(Keine Ausgabe)"}
          </pre>
        </section>
        {run.terminatedReason === "max_steps" ? (
          <p role="status" class="oide-card oide-card--warning" style={{ margin: 0 }}>
            Hinweis: Maximale Schrittzahl (2000) erreicht — Programm sicher angehalten.
          </p>
        ) : null}
      </div>
      {footer}
    </div>
  );
}
