import type { ComponentChildren, ComponentType } from "preact";
import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import type { ThemeId } from "@oide/contracts";
import type { CommandBatchPacket, SourceAnchor } from "@oide/contracts/stage-protocol";
import { EyeIcon, EyeOffIcon, StepBackIcon, StepForwardIcon } from "@oide/ui";
import { StageViewport } from "../stage/StageViewport.js";
import type { StruktogrammRendererProps } from "../struktogramm/StruktogrammRenderer.js";
import type { BlockProgramDocument } from "./ast-core.js";
import { blocksToStruktogramm } from "./to-struktogramm.js";
import type { BlocksRunResult, BlocksTraceFrame } from "./vm.js";
import type { XRayEmissionResult } from "./xray.js";

/** Views next to the program: stage, generated code, variables, and lazy Struktogramm. */

export const DEFAULT_PREDICT_QUESTION_DE =
  "Was wird die Figur gleich tun? Erst vorhersagen, dann aufdecken!";

let cachedStruktogrammRenderer: ComponentType<StruktogrammRendererProps> | null = null;
let struktogrammRendererPromise: Promise<ComponentType<StruktogrammRendererProps>> | null = null;

/**
 * Loads `@oide/edu-modules/struktogramm/renderer` strictly on demand when the user opens
 * the „Struktogramm“ tab (#170), so `blocks-*.js` stays lean and `struktolab/editor`
 * never enters the module graph.
 */
function loadBlocksStruktogrammRenderer(): Promise<ComponentType<StruktogrammRendererProps>> {
  if (cachedStruktogrammRenderer !== null) {
    return Promise.resolve(cachedStruktogrammRenderer);
  }
  if (struktogrammRendererPromise === null) {
    struktogrammRendererPromise = import("../struktogramm/StruktogrammRenderer.js")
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

/** Test-only helper to clear the cached lazy Struktogramm renderer between test cases. */
export function resetBlocksStruktogrammRendererCacheForTests(): void {
  cachedStruktogrammRenderer = null;
  struktogrammRendererPromise = null;
}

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
  /** True when serverless Tafel-/Präsentationsmodus (#158) is active. */
  readonly boardMode?: boolean;
  /** True when the PRIMM Vorhersage-Stopp curtain conceals the stage (#158). */
  readonly stageCovered?: boolean;
  /** Optional lesson-specific prediction prompt (e.g. from `practice-catalog.ts`). */
  readonly predictQuestionDe?: string | undefined;
  /** Live variable values for the current step (shown large in Tafelmodus while uncovered). */
  readonly liveVars?: Readonly<Record<string, unknown>> | undefined;
  /** Toggles the PRIMM Vorhersage-Stopp curtain. */
  readonly onToggleStageCovered?: (() => void) | undefined;
}

export function StagePanel({
  packets,
  onSelectSourceAnchor,
  footer,
  boardMode = false,
  stageCovered = false,
  predictQuestionDe,
  liveVars,
  onToggleStageCovered,
}: StagePanelProps) {
  const promptText =
    predictQuestionDe !== undefined && predictQuestionDe.trim().length > 0
      ? predictQuestionDe.trim()
      : DEFAULT_PREDICT_QUESTION_DE;
  const liveVarEntries = liveVars !== undefined ? Object.entries(liveVars) : [];

  return (
    <div class="oide-workspace-pane" data-board-mode={boardMode ? "true" : undefined}>
      <div class="oide-workspace-editor-slot oide-blk-stage-wrap">
        <div
          class="oide-blk-stage-viewport-host"
          aria-hidden={stageCovered ? "true" : undefined}
          data-covered={stageCovered ? "true" : undefined}
        >
          <StageViewport
            packets={packets}
            showDemoPicker={false}
            onSelectSourceAnchor={onSelectSourceAnchor}
            ariaLabel="Kl.-6-Blöcke-Bühne"
          />
        </div>
        {stageCovered ? (
          <section
            class="oide-blk-predict-curtain"
            aria-label="PRIMM Vorhersage-Stopp"
          >
            <div class="oide-blk-predict-card">
              <span class="oide-blk-predict-badge">
                <EyeOffIcon size={16} />
                <span>PRIMM · Vorhersage-Stopp</span>
              </span>
              <p class="oide-blk-predict-question">{promptText}</p>
              <p class="oide-blk-predict-hint">
                Schaut euch zuerst die Blöcke an und haltet eure Vermutung fest, bevor ihr das
                Ergebnis aufdeckt.
              </p>
              {onToggleStageCovered !== undefined ? (
                <button
                  type="button"
                  class="oide-btn oide-btn--primary oide-blk-predict-reveal"
                  onClick={onToggleStageCovered}
                >
                  <EyeIcon size={18} />
                  <span>Bühne aufdecken</span>
                </button>
              ) : null}
            </div>
          </section>
        ) : null}
      </div>
      {boardMode && !stageCovered && liveVarEntries.length > 0 ? (
        <div
          class="oide-blk-live-vars"
          role="region"
          aria-label="Live-Variablen im Tafelmodus"
        >
          <span class="oide-blk-live-vars-label">Variablen:</span>
          {liveVarEntries.map(([name, value]) => (
            <span key={name} class="oide-blk-live-var-pill oide-code">
              <strong>{name}</strong> = {String(value)}
            </span>
          ))}
        </div>
      ) : null}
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
  readonly onSelectLanguage: (language: XRayEmissionResult["language"]) => void;
  readonly onSelectBlock: (blockId: string) => void;
  readonly footer: ComponentChildren;
}

export function XRayPanel({
  emission,
  highlightedBlockId,
  onSelectLanguage,
  onSelectBlock,
  footer,
}: XRayPanelProps) {
  return (
    <div class="oide-workspace-pane">
      <div class="oide-stack" style={{ flex: "1 1 auto", overflow: "auto" }}>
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
        <div class="oide-code oide-console-pre" style={{ padding: "8px" }}>
          {emission.code
            .trimEnd()
            .split("\n")
            .map((line, idx) => {
              const lineNum = idx + 1;
              const mappedBlockId = emission.lineToBlockId[lineNum];
              const isActive = highlightedBlockId !== null && mappedBlockId === highlightedBlockId;
              return (
                <div
                  key={lineNum}
                  onClick={() => {
                    if (mappedBlockId !== undefined) {
                      onSelectBlock(mappedBlockId);
                    }
                  }}
                  style={{
                    display: "flex",
                    gap: "10px",
                    padding: "1px 6px",
                    borderRadius: "4px",
                    background: isActive ? "var(--oide-accent-soft)" : "transparent",
                    cursor: mappedBlockId !== undefined ? "pointer" : "default",
                    whiteSpace: "pre",
                  }}
                >
                  <span style={{ opacity: 0.5, minWidth: "24px", textAlign: "right" }}>
                    {lineNum}
                  </span>
                  <span>{line}</span>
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

export interface BlocksStruktogrammPanelProps {
  readonly doc: BlockProgramDocument;
  readonly theme: ThemeId;
}

/**
 * Strictly lazy-loaded, read-only Nassi-Shneiderman Struktogramm preview for Kl. 5/6
 * block programs (#170). Loads `StruktogrammRenderer` only when mounted (tab opened).
 */
export function BlocksStruktogrammPanel({ doc, theme }: BlocksStruktogrammPanelProps) {
  const [RendererComp, setRendererComp] = useState<ComponentType<StruktogrammRendererProps> | null>(
    () => cachedStruktogrammRenderer,
  );
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState<number>(0);

  const serialized = useMemo(() => JSON.stringify(blocksToStruktogramm(doc)), [doc]);

  const handleRetry = useCallback(() => {
    setLoadError(null);
    setRetryTick((tick) => tick + 1);
  }, []);

  useEffect(() => {
    if (RendererComp !== null) {
      return;
    }
    let cancelled = false;
    setLoadError(null);
    void loadBlocksStruktogrammRenderer()
      .then((comp) => {
        if (!cancelled) {
          setRendererComp(() => comp);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setLoadError("Struktogramm-Ansicht konnte nicht geladen werden.");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [RendererComp, retryTick]);

  return (
    <div class="oide-workspace-pane oide-blk-struktogramm-pane">
      {RendererComp !== null ? (
        <RendererComp value={serialized} theme={theme} pseudocodeLock={true} />
      ) : loadError !== null ? (
        <div role="alert" class="oide-card oide-card--error" style={{ margin: "12px" }}>
          <p style={{ margin: "0 0 8px 0" }}>{loadError}</p>
          <button
            type="button"
            class="oide-btn oide-btn--compact"
            onClick={handleRetry}
          >
            Erneut versuchen
          </button>
        </div>
      ) : (
        <p role="status" aria-busy="true" style={{ padding: "16px", margin: 0 }}>
          Struktogramm-Ansicht wird geladen…
        </p>
      )}
    </div>
  );
}
