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
  /** Indentation width used when tapping `Tab` (default 2 spaces, #103). */
  readonly tabSize?: number;
  /** Inserts the selected character (or configured spaces for `Tab`) into the active editor. */
  readonly onInsertSymbol: (text: string) => void;
}

/**
 * Compact touch quick-symbol bar shown when the virtual keyboard inset exceeds 120px
 * and no native iPadOS accessory bar is active (#103).
 */
export function CodeSymbolBar({
  keyboardInsetPx,
  hasNativeAccessoryBar = false,
  enabled = true,
  tabSize = 2,
  onInsertSymbol,
}: CodeSymbolBarProps) {
  if (!enabled || hasNativeAccessoryBar || keyboardInsetPx <= 120) {
    return null;
  }

  const normalizedTabSize = Math.max(1, Math.min(8, Math.round(tabSize)));
  const tabSpaces = " ".repeat(normalizedTabSize);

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
          aria-label={symbol === "Tab" ? "Einrücken" : `Symbol ${symbol} einfügen`}
          onMouseDown={(event) => {
            // Keep editor focus intact on touch/mouse tap
            event.preventDefault();
          }}
          onClick={() => onInsertSymbol(symbol === "Tab" ? tabSpaces : symbol)}
        >
          {symbol}
        </button>
      ))}
    </div>
  );
}
