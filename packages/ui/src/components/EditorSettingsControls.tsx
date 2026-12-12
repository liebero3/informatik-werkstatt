export const MIN_EDITOR_FONT_SIZE_PX = 12;
export const MAX_EDITOR_FONT_SIZE_PX = 24;
export const DEFAULT_EDITOR_FONT_SIZE_PX = 14;
export const EDITOR_FONT_SIZE_STEP_PX = 2;
export const DEFAULT_EDITOR_WORD_WRAP = false;
export const DEFAULT_EDITOR_TAB_SIZE = 2 as const;

export type EditorTabSize = 2 | 4;

export function clampEditorFontSizePx(value: number): number {
  if (!Number.isFinite(value)) {
    return DEFAULT_EDITOR_FONT_SIZE_PX;
  }
  const rounded = Math.round(value);
  if (rounded < MIN_EDITOR_FONT_SIZE_PX) {
    return MIN_EDITOR_FONT_SIZE_PX;
  }
  if (rounded > MAX_EDITOR_FONT_SIZE_PX) {
    return MAX_EDITOR_FONT_SIZE_PX;
  }
  return rounded;
}

export function stepEditorFontSizePx(current: number, delta: number): number {
  const base = clampEditorFontSizePx(current);
  if (!Number.isFinite(delta)) {
    return base;
  }
  return clampEditorFontSizePx(base + delta);
}

export function normalizeEditorTabSize(
  value: unknown,
  fallback: EditorTabSize = DEFAULT_EDITOR_TAB_SIZE,
): EditorTabSize {
  if (value === 2 || value === 4) {
    return value;
  }
  return fallback;
}

export interface EditorSettingsControlsProps {
  readonly fontSizePx: number;
  readonly wordWrap: boolean;
  readonly tabSize: EditorTabSize;
  readonly defaultFontSizePx?: number;
  readonly onFontSizeChange: (nextPx: number) => void;
  readonly onWordWrapChange: (nextWrap: boolean) => void;
  readonly onTabSizeChange: (nextTabSize: EditorTabSize) => void;
}

const SECTION_LABEL_STYLE = {
  fontSize: "11px",
  fontWeight: 600,
  letterSpacing: "0.04em",
  textTransform: "uppercase" as const,
  color: "var(--oide-fg-muted)",
};

/**
 * Minimalist editor preferences block mounted inside the workbench overflow menu footer:
 * - Font size stepper (`A−` / `14 px` reset / `A+`, clamped to 12..24 px)
 * - Soft word wrap switch (`Zeilenumbruch`)
 * - Tab width segmented control (`2` / `4` Leerzeichen)
 */
export function EditorSettingsControls({
  fontSizePx,
  wordWrap,
  tabSize,
  defaultFontSizePx = DEFAULT_EDITOR_FONT_SIZE_PX,
  onFontSizeChange,
  onWordWrapChange,
  onTabSizeChange,
}: EditorSettingsControlsProps) {
  const clampedSize = clampEditorFontSizePx(fontSizePx);
  const resetSize = clampEditorFontSizePx(defaultFontSizePx);
  const canDecrease = clampedSize > MIN_EDITOR_FONT_SIZE_PX;
  const canIncrease = clampedSize < MAX_EDITOR_FONT_SIZE_PX;

  return (
    <div
      role="group"
      aria-label="Editor-Einstellungen"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "10px",
        paddingTop: "8px",
        borderTop: "1px solid var(--oide-border)",
      }}
    >
      {/* Font size stepper */}
      <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
        <span style={SECTION_LABEL_STYLE}>Schriftgröße</span>
        <div
          role="group"
          aria-label="Schriftgröße im Editor"
          style={{
            display: "grid",
            gridTemplateColumns: "1fr auto 1fr",
            alignItems: "center",
            gap: "4px",
          }}
        >
          <button
            type="button"
            class="oide-btn"
            aria-label="Schriftgröße verkleinern"
            disabled={!canDecrease}
            onClick={() =>
              onFontSizeChange(
                stepEditorFontSizePx(clampedSize, -EDITOR_FONT_SIZE_STEP_PX),
              )
            }
            style={{
              minHeight: "32px",
              justifyContent: "center",
              padding: "4px 8px",
            }}
          >
            A−
          </button>
          <button
            type="button"
            class="oide-btn"
            aria-label={`Schriftgröße zurücksetzen auf ${resetSize} px`}
            title={`Auf Standard (${resetSize} px) zurücksetzen`}
            onClick={() => onFontSizeChange(resetSize)}
            style={{
              minHeight: "32px",
              minWidth: "60px",
              justifyContent: "center",
              padding: "4px 8px",
              fontVariantNumeric: "tabular-nums",
              fontWeight: 600,
            }}
          >
            {clampedSize} px
          </button>
          <button
            type="button"
            class="oide-btn"
            aria-label="Schriftgröße vergrößern"
            disabled={!canIncrease}
            onClick={() =>
              onFontSizeChange(
                stepEditorFontSizePx(clampedSize, EDITOR_FONT_SIZE_STEP_PX),
              )
            }
            style={{
              minHeight: "32px",
              justifyContent: "center",
              padding: "4px 8px",
            }}
          >
            A+
          </button>
        </div>
      </div>

      {/* Word wrap toggle */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "8px",
        }}
      >
        <span style={SECTION_LABEL_STYLE}>Zeilenumbruch</span>
        <button
          type="button"
          role="switch"
          aria-checked={wordWrap}
          aria-label="Zeilenumbruch im Editor"
          class={wordWrap ? "oide-btn oide-btn--primary" : "oide-btn"}
          onClick={() => onWordWrapChange(!wordWrap)}
          style={{
            minHeight: "32px",
            minWidth: "56px",
            justifyContent: "center",
            padding: "4px 10px",
          }}
        >
          {wordWrap ? "Ein" : "Aus"}
        </button>
      </div>

      {/* Tab width segmented control */}
      <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
        <span style={SECTION_LABEL_STYLE}>Tabulatorbreite</span>
        <div
          role="group"
          aria-label="Tabulatorbreite in Leerzeichen"
          style={{
            display: "grid",
            gridTemplateColumns: "1fr 1fr",
            gap: "4px",
          }}
        >
          {([2, 4] as const).map((spaces) => {
            const active = tabSize === spaces;
            return (
              <button
                key={spaces}
                type="button"
                class={active ? "oide-btn oide-btn--primary" : "oide-btn"}
                aria-pressed={active}
                aria-label={`${spaces} Leerzeichen`}
                onClick={() => onTabSizeChange(spaces)}
                style={{
                  minHeight: "32px",
                  justifyContent: "center",
                  padding: "4px 8px",
                }}
              >
                {spaces} Leerzeichen
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
