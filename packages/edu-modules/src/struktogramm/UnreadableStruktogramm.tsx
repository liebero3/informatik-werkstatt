export interface UnreadableStruktogrammProps {
  /** File content exactly as stored. */
  readonly value: string;
  readonly className?: string;
}

/** Read-only stand-in for files that cannot be shown as a Struktogramm. */
export function UnreadableStruktogramm({ value, className }: UnreadableStruktogrammProps) {
  return (
    <div
      class={`oide-workspace-pane${className !== undefined ? ` ${className}` : ""}`}
      style={{ minHeight: 0, overflow: "auto", padding: "12px" }}
    >
      <div role="alert" class="oide-card oide-card--error" style={{ flexShrink: 0 }}>
        Diese Datei enthält kein lesbares Struktogramm. Sie bleibt unverändert und wird hier nur
        als Text angezeigt.
      </div>
      <pre
        role="region"
        aria-label="Dateiinhalt"
        tabIndex={0}
        class="oide-code"
        style={{ margin: "12px 0 0", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
      >
        {value}
      </pre>
    </div>
  );
}
