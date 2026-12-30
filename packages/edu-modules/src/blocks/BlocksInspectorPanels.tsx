import type { CommandBatchPacket, SourceAnchor } from "@oide/contracts/stage-protocol";
import { StepBackIcon, StepForwardIcon } from "@oide/ui";
import type { ComponentChildren } from "preact";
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
  const callStack = frame?.callStack ?? [];
  const activeLocals = Object.entries(frame?.activeFrameLocals ?? {});
  const stdout = frame?.stdout ?? run.stdout;
  return (
    <div class="oide-workspace-pane">
      <div class="oide-stack" style={{ flex: "1 1 auto", overflow: "auto" }}>
        {callStack.length > 0 ? (
          <section aria-label="Aktiver Aufruf-Stapel">
            <h4 style={{ margin: "0 0 6px 0", fontSize: "13px" }}>
              Aufruf-Stapel ({callStack.length})
            </h4>
            <ol class="oide-blk-callstack">
              {callStack.map((entry, idx) => {
                const isActive = idx === callStack.length - 1;
                const localEntries = Object.entries(entry.locals);
                return (
                  <li
                    key={`${entry.callBlockId}-${idx}`}
                    class="oide-blk-callstack-frame"
                    data-active={isActive}
                  >
                    <strong>{entry.procedureName}</strong>
                    {localEntries.length > 0 ? (
                      <span class="oide-code">
                        ({localEntries.map(([k, v]) => `${k} = ${String(v)}`).join(", ")})
                      </span>
                    ) : (
                      <span class="oide-code">()</span>
                    )}
                  </li>
                );
              })}
            </ol>
          </section>
        ) : null}
        {activeLocals.length > 0 ? (
          <section aria-label="Lokale Parameter">
            <h4 style={{ margin: "0 0 6px 0", fontSize: "13px" }}>
              Lokale Parameter ({callStack[callStack.length - 1]?.procedureName ?? "Baustein"})
            </h4>
            <div class="oide-table-wrap">
              <table class="oide-table">
                <thead>
                  <tr>
                    <th>Parameter</th>
                    <th>Wert</th>
                  </tr>
                </thead>
                <tbody>
                  {activeLocals.map(([name, value]) => (
                    <tr key={name}>
                      <td class="oide-code">{name}</td>
                      <td class="oide-code">{String(value)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        ) : null}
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
        {run.terminatedReason === "error" && run.error !== undefined ? (
          <p role="alert" class="oide-card oide-card--error" style={{ margin: 0 }}>
            {run.error}
          </p>
        ) : null}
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
