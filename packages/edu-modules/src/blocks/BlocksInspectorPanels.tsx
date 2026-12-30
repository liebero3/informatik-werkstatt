import type { CommandBatchPacket, SourceAnchor } from "@oide/contracts/stage-protocol";
import type { StageHitTestResult } from "@oide/stage/renderer";
import { PlayIcon, StepBackIcon, StepForwardIcon, StopIcon } from "@oide/ui";
import type { ComponentChildren } from "preact";
import { StageViewport } from "../stage/StageViewport.js";
import type { BlocksDiagnosticItem } from "./error-detective.js";
import {
  BLOCKS_PLAYBACK_SPEEDS,
  type BlocksExecutionMode,
  type BlocksPlaybackSpeed,
} from "./timeline.js";
import type { BlocksRunResult, BlocksTraceFrame, BlocksVarDiff } from "./vm.js";
import type { XRayEmissionResult } from "./xray.js";

/** Views next to the program: stage, generated code and variables, all on one O(1) timeline (#151). */

const EXECUTION_MODES: readonly {
  readonly id: BlocksExecutionMode;
  readonly labelDe: string;
}[] = [
  { id: "inspect", labelDe: "Untersuchen" },
  { id: "play", labelDe: "Abspielen" },
  { id: "instant", labelDe: "Sofort ansehen" },
];

export interface StageHudOverlayProps {
  readonly cursor: number;
  readonly stepCount: number;
  readonly hasRun: boolean;
  readonly activeFrame: BlocksTraceFrame | null;
  readonly varDiffs: readonly BlocksVarDiff[];
}

export function StageHudOverlay({
  cursor,
  stepCount,
  hasRun,
  activeFrame,
  varDiffs,
}: StageHudOverlayProps) {
  const loop = activeFrame?.loopProgress;
  const branch = activeFrame?.branchTaken;
  return (
    <aside class="oide-blk-hud" aria-label="Live-Werte auf der Bühne">
      <div class="oide-blk-hud-head">
        <span class="oide-code">
          {!hasRun ? "Start" : cursor === 0 ? `Start (0 / ${stepCount})` : `Schritt ${cursor} / ${stepCount}`}
        </span>
        {loop !== undefined ? (
          <span class="oide-blk-hud-pill oide-blk-hud-pill--loop">
            {loop.total !== undefined ? `${loop.current} / ${loop.total}` : `Durchlauf ${loop.current}`}
          </span>
        ) : null}
        {branch !== undefined ? (
          <span
            class={`oide-blk-hud-pill ${branch ? "oide-blk-hud-pill--yes" : "oide-blk-hud-pill--no"}`}
          >
            {branch ? "✓ JA" : "✗ NEIN"}
          </span>
        ) : null}
      </div>
      {varDiffs.length > 0 ? (
        <div class="oide-blk-hud-vars">
          {varDiffs.map((v) => (
            <span
              key={v.name}
              class="oide-blk-varchip"
              data-changed={v.changed}
            >
              <strong>{v.name}</strong>
              <span>{v.changed ? `: ${v.formattedDe}` : ` = ${v.formattedDe}`}</span>
            </span>
          ))}
        </div>
      ) : (
        <div class="oide-blk-hud-empty">Noch keine Variablen</div>
      )}
    </aside>
  );
}

export interface ErrorDetectivePanelProps {
  readonly diagnostics: readonly BlocksDiagnosticItem[];
  readonly runtimeError?: string;
  readonly onJumpToDiagnostic: (item: BlocksDiagnosticItem) => void;
}

export function ErrorDetectivePanel({
  diagnostics,
  runtimeError,
  onJumpToDiagnostic,
}: ErrorDetectivePanelProps) {
  if (diagnostics.length === 0 && runtimeError === undefined) {
    return null;
  }
  return (
    <section
      class="oide-blk-detective"
      role="region"
      aria-label="Fehlerdetektiv"
    >
      <div class="oide-blk-detective-head">
        <strong>Fehlerdetektiv</strong>
        {diagnostics.length > 0 ? (
          <span class="oide-blk-detective-count">
            {diagnostics.length === 1 ? "1 Hinweis" : `${diagnostics.length} Hinweise`}
          </span>
        ) : runtimeError !== undefined ? (
          <span class="oide-blk-detective-count">1 Fehler</span>
        ) : null}
      </div>
      {runtimeError !== undefined ? (
        <p role="alert" class="oide-blk-detective-error">
          {runtimeError}
        </p>
      ) : null}
      {diagnostics.length > 0 ? (
      <ul class="oide-blk-detective-list">
        {diagnostics.map((item) => (
          <li
            key={item.id}
            class="oide-blk-detective-item"
            data-severity={item.severity}
          >
            <div class="oide-blk-detective-copy">
              <div class="oide-blk-detective-title-row">
                <span class="oide-blk-detective-tag" data-severity={item.severity}>
                  {item.severity === "error" ? "! Stopp" : "⚠ Hinweis"}
                </span>
                <strong>{item.titleDe}</strong>
                {item.occurrences > 1 ? (
                  <span class="oide-blk-detective-occ">{item.occurrences}×</span>
                ) : null}
              </div>
              <p class="oide-blk-detective-msg">{item.messageDe}</p>
              <p class="oide-blk-detective-hint">{item.hintDe}</p>
            </div>
            <button
              type="button"
              class="oide-btn oide-btn--compact oide-blk-detective-jump"
              onClick={() => onJumpToDiagnostic(item)}
            >
              Zeig mir die Stelle
            </button>
          </li>
        ))}
      </ul>
      ) : null}
    </section>
  );
}

export interface TimeTravelBarProps {
  readonly mode: BlocksExecutionMode;
  readonly onSelectMode: (mode: BlocksExecutionMode) => void;
  readonly speed: BlocksPlaybackSpeed;
  readonly onSelectSpeed: (speed: BlocksPlaybackSpeed) => void;
  readonly isPlaying: boolean;
  readonly onTogglePlay: () => void;
  readonly cursor: number;
  readonly stepCount: number;
  readonly hasRun: boolean;
  readonly isStale: boolean;
  readonly activeFrame: BlocksTraceFrame | null;
  readonly varDiffs: readonly BlocksVarDiff[];
  readonly pinStageHud: boolean;
  readonly onTogglePinStageHud: () => void;
  readonly backJumpLabelDe: string | null;
  readonly onDismissBackJump: () => void;
  readonly onStepBack: () => void;
  readonly onStepForward: () => void;
  readonly onSeekCursor: (cursor: number) => void;
  readonly onRunNow: () => void;
}

export function TimeTravelBar({
  mode,
  onSelectMode,
  speed,
  onSelectSpeed,
  isPlaying,
  onTogglePlay,
  cursor,
  stepCount,
  hasRun,
  isStale,
  activeFrame,
  varDiffs,
  pinStageHud,
  onTogglePinStageHud,
  backJumpLabelDe,
  onDismissBackJump,
  onStepBack,
  onStepForward,
  onSeekCursor,
  onRunNow,
}: TimeTravelBarProps) {
  const loop = activeFrame?.loopProgress;
  const canStepBack = hasRun && !isStale && cursor > 0;
  const canStepForward = !hasRun || isStale || cursor < stepCount;

  return (
    <div class="oide-blk-timeline">
      {isStale ? (
        <div role="status" class="oide-blk-timeline-banner oide-blk-timeline-banner--stale">
          <span>Programm geändert — noch nicht neu ausgeführt.</span>
          <button type="button" class="oide-btn oide-btn--compact oide-btn--primary" onClick={onRunNow}>
            Neu ausführen
          </button>
        </div>
      ) : null}

      {backJumpLabelDe !== null ? (
        <div role="status" class="oide-blk-timeline-banner oide-blk-timeline-banner--jump">
          <span>Bühnen-Rücksprung: {backJumpLabelDe}</span>
          <button
            type="button"
            class="oide-btn oide-btn--compact"
            aria-label="Rücksprung-Hinweis schließen"
            onClick={onDismissBackJump}
          >
            ×
          </button>
        </div>
      ) : null}

      {varDiffs.length > 0 ? (
        <div class="oide-blk-varstrip" role="region" aria-label="Live-Variablen">
          <div class="oide-blk-varstrip-chips">
            {varDiffs.map((v) => (
              <span key={v.name} class="oide-blk-varchip" data-changed={v.changed}>
                <strong>{v.name}</strong>
                <span>{v.changed ? `: ${v.formattedDe}` : ` = ${v.formattedDe}`}</span>
              </span>
            ))}
          </div>
          <button
            type="button"
            class={`oide-btn oide-btn--compact${pinStageHud ? " oide-btn--primary" : ""}`}
            aria-pressed={pinStageHud}
            onClick={onTogglePinStageHud}
          >
            {pinStageHud ? "HUD lösen" : "HUD anpinnen"}
          </button>
        </div>
      ) : null}

      <div class="oide-blk-timeline-modes">
        <div class="oide-segmented" role="group" aria-label="Ausführungsmodus">
          {EXECUTION_MODES.map((item) => (
            <button
              key={item.id}
              type="button"
              class="oide-tab"
              aria-pressed={mode === item.id}
              data-mode={item.id}
              onClick={() => onSelectMode(item.id)}
            >
              {item.labelDe}
            </button>
          ))}
        </div>

        {mode === "play" ? (
          <div class="oide-blk-speeds" role="group" aria-label="Abspielgeschwindigkeit">
            {BLOCKS_PLAYBACK_SPEEDS.map((s) => (
              <button
                key={s}
                type="button"
                class={`oide-btn oide-btn--compact${speed === s ? " oide-btn--primary" : ""}`}
                aria-pressed={speed === s}
                onClick={() => onSelectSpeed(s)}
              >
                {s === 0.25 ? "0.25×" : s === 0.5 ? "0.5×" : "1×"}
              </button>
            ))}
          </div>
        ) : null}

        {varDiffs.length === 0 ? (
          <button
            type="button"
            class={`oide-btn oide-btn--compact${pinStageHud ? " oide-btn--primary" : ""}`}
            aria-pressed={pinStageHud}
            style={{ marginLeft: "auto" }}
            onClick={onTogglePinStageHud}
          >
            {pinStageHud ? "HUD lösen" : "HUD anpinnen"}
          </button>
        ) : null}
      </div>

      <div
        role="toolbar"
        aria-label="Zeitreise-Steuerung für Blöcke"
        class="oide-toolbar oide-toolbar--footer oide-blk-timeline-scrub"
      >
        {mode === "play" ? (
          <button
            type="button"
            class="oide-btn oide-btn--compact oide-btn--primary"
            aria-label={isPlaying ? "Abspielen pausieren" : "Abspielen starten"}
            onClick={onTogglePlay}
          >
            {isPlaying ? <StopIcon size={12} /> : <PlayIcon size={12} />}
            <span>{isPlaying ? "Pause" : "Start"}</span>
          </button>
        ) : null}

        <button
          type="button"
          class="oide-btn oide-btn--compact"
          aria-label="Einen Block-Schritt zurück"
          disabled={!canStepBack}
          onClick={onStepBack}
        >
          <StepBackIcon size={13} />
          <span>Zurück</span>
        </button>

        <button
          type="button"
          class="oide-btn oide-btn--compact"
          aria-label="Einen Block-Schritt vor"
          disabled={!canStepForward}
          onClick={onStepForward}
        >
          <span>Vor</span>
          <StepForwardIcon size={13} />
        </button>

        <input
          type="range"
          aria-label="Block-Zeitreise"
          min={0}
          max={Math.max(0, stepCount)}
          value={hasRun && !isStale ? cursor : 0}
          disabled={!hasRun || isStale || stepCount === 0}
          onInput={(e) => onSeekCursor(Number(e.currentTarget.value))}
          style={{ flex: "1 1 90px", minWidth: "70px" }}
        />

        <span
          class="oide-code"
          data-timeline-counter
          style={{
            whiteSpace: "nowrap",
            color: "var(--oide-fg-muted)",
            fontVariantNumeric: "tabular-nums",
          }}
        >
          {!hasRun
            ? "Start"
            : isStale
              ? "Geändert"
              : cursor === 0
                ? `Start · 0 / ${stepCount}`
                : `${cursor} / ${stepCount}`}
          {!isStale && loop !== undefined
            ? loop.total !== undefined
              ? ` · ${loop.current}/${loop.total}`
              : ` · #${loop.current}`
            : ""}
        </span>
      </div>
    </div>
  );
}

export interface StagePanelProps {
  readonly packets: readonly CommandBatchPacket[];
  readonly seekSeq: number;
  readonly showGhostPath: boolean;
  readonly onShowGhostPathChange: (next: boolean) => void;
  readonly showProtractor: boolean;
  readonly onShowProtractorChange: (next: boolean) => void;
  readonly hudOverlay?: ComponentChildren;
  readonly diagnostics: readonly BlocksDiagnosticItem[];
  readonly runtimeError?: string;
  readonly onJumpToDiagnostic: (item: BlocksDiagnosticItem) => void;
  readonly onSelectSourceAnchor: (anchor: SourceAnchor, detail?: StageHitTestResult) => void;
  readonly footer: ComponentChildren;
}

export function StagePanel({
  packets,
  seekSeq,
  showGhostPath,
  onShowGhostPathChange,
  showProtractor,
  onShowProtractorChange,
  hudOverlay,
  diagnostics,
  runtimeError,
  onJumpToDiagnostic,
  onSelectSourceAnchor,
  footer,
}: StagePanelProps) {
  return (
    <div class="oide-workspace-pane">
      <div class="oide-workspace-editor-slot">
        <StageViewport
          packets={packets}
          seekSeq={seekSeq}
          hideTimeline
          showDemoPicker={false}
          showGhostPath={showGhostPath}
          onShowGhostPathChange={onShowGhostPathChange}
          showProtractor={showProtractor}
          onShowProtractorChange={onShowProtractorChange}
          hudOverlay={hudOverlay}
          onSelectSourceAnchor={onSelectSourceAnchor}
          ariaLabel="Kl.-6-Blöcke-Bühne"
        />
      </div>
      <ErrorDetectivePanel
        diagnostics={diagnostics}
        {...(runtimeError !== undefined ? { runtimeError } : {})}
        onJumpToDiagnostic={onJumpToDiagnostic}
      />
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
  readonly run: BlocksRunResult | null;
  readonly frame: BlocksTraceFrame | null;
  readonly cursor: number;
  readonly varDiffs: readonly BlocksVarDiff[];
  readonly diagnostics: readonly BlocksDiagnosticItem[];
  readonly pinStageHud: boolean;
  readonly onTogglePinStageHud: () => void;
  readonly onJumpToDiagnostic: (item: BlocksDiagnosticItem) => void;
  readonly footer: ComponentChildren;
}

export function VariablesPanel({
  run,
  frame,
  cursor,
  varDiffs,
  diagnostics,
  pinStageHud,
  onTogglePinStageHud,
  onJumpToDiagnostic,
  footer,
}: VariablesPanelProps) {
  const stdout = frame?.stdout ?? (cursor === 0 ? [] : (run?.stdout ?? []));
  return (
    <div class="oide-workspace-pane">
      <div class="oide-stack" style={{ flex: "1 1 auto", overflow: "auto", padding: "8px" }}>
        <section>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", marginBottom: "6px" }}>
            <h4 style={{ margin: 0, fontSize: "13px" }}>
              {run === null
                ? "Variablen (noch nicht gestartet)"
                : cursor === 0
                  ? "Variablen (Startzustand)"
                  : `Variablen (Schritt ${cursor})`}
            </h4>
            <button
              type="button"
              class={`oide-btn oide-btn--compact${pinStageHud ? " oide-btn--primary" : ""}`}
              aria-pressed={pinStageHud}
              onClick={onTogglePinStageHud}
            >
              {pinStageHud ? "HUD lösen" : "Auf Bühne anpinnen"}
            </button>
          </div>
          {varDiffs.length > 0 ? (
            <div class="oide-table-wrap">
              <table class="oide-table">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Wert</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {varDiffs.map((v) => (
                    <tr key={v.name} data-changed={v.changed}>
                      <td class="oide-code">{v.name}</td>
                      <td class="oide-code">{v.formattedDe}</td>
                      <td>
                        {v.changed ? (
                          <span class="oide-blk-varchip" data-changed="true">
                            Geändert
                          </span>
                        ) : (
                          <span style={{ color: "var(--oide-fg-muted)", fontSize: "12px" }}>
                            unverändert
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p class="oide-empty-state" style={{ margin: 0, padding: 0 }}>
              {run === null
                ? "Starte das Programm, um Live-Werte zu sehen."
                : cursor === 0
                  ? "Startzustand vor dem ersten Baustein — noch keine Variablen gesetzt."
                  : "Keine Variablen gesetzt."}
            </p>
          )}
        </section>

        <section>
          <h4 style={{ margin: "0 0 6px 0", fontSize: "13px" }}>Ausgabe (Sage-Blöcke)</h4>
          <pre class="oide-code oide-console-pre">
            {stdout.length > 0 ? stdout.join("\n") : "(Keine Ausgabe)"}
          </pre>
        </section>

        <ErrorDetectivePanel
          diagnostics={diagnostics}
          {...(run?.error !== undefined ? { runtimeError: run.error } : {})}
          onJumpToDiagnostic={onJumpToDiagnostic}
        />
      </div>
      {footer}
    </div>
  );
}
