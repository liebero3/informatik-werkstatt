export const CODE_SYMBOLS = [
  "{",
  "}",
  "[",
  "]",
  "(",
  ")",
  ";",
  "=",
  "!",
  "<",
  ">",
  '"',
  "'",
  "Tab",
] as const;

export type CodeSymbol = (typeof CODE_SYMBOLS)[number];

export interface CodeSymbolBarProps {
  /** Current virtual keyboard inset in px (shown only when > 120px). */
  readonly keyboardInsetPx: number;
  /** True when the native iPadOS thin-app provides its own `inputAccessoryView`. */
  readonly hasNativeAccessoryBar?: boolean;
  /** Profile toggle (enabled in `workshop` and `sek2`). */
  readonly enabled?: boolean;
  /** Inserts the selected character (or two spaces for `Tab`) into the active editor. */
  readonly onInsertSymbol: (text: string) => void;
}

/**
 * 44px iPad quick-symbol bar shown when the virtual keyboard inset exceeds 120px
 * and no native iPadOS accessory bar is active.
 */
export function CodeSymbolBar({
  keyboardInsetPx,
  hasNativeAccessoryBar = false,
  enabled = true,
  onInsertSymbol,
}: CodeSymbolBarProps) {
  if (!enabled || hasNativeAccessoryBar || keyboardInsetPx <= 120) {
    return null;
  }

  return (
    <div
      class="oide-symbol-bar"
      role="toolbar"
      aria-label="Programmiersymbole einfügen"
    >
      {CODE_SYMBOLS.map((symbol) => (
        <button
          key={symbol}
          type="button"
          class="oide-symbol-btn"
          onMouseDown={(event) => {
            // Keep editor focus intact on touch/mouse tap
            event.preventDefault();
          }}
          onClick={() => onInsertSymbol(symbol === "Tab" ? "  " : symbol)}
        >
          {symbol}
        </button>
      ))}
    </div>
  );
}
