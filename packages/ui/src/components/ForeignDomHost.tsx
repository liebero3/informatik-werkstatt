import { useEffect, useRef } from "preact/hooks";

export interface ForeignDomHostProps {
  /** Called once the isolated ShadowRoot and inner mount container are ready. Returns an optional cleanup function. */
  readonly onMount: (container: HTMLElement, shadowRoot: ShadowRoot) => void | (() => void);
  /** Optional CSS custom properties forwarded onto the shadow host element (e.g. `--oide-*` tokens). */
  readonly forwardedCssVars?: Readonly<Record<string, string>>;
  /** Optional stylesheet text injected via `CSSStyleSheet` (`adoptedStyleSheets`) into the shadow root. */
  readonly shadowStyles?: string;
  readonly className?: string;
  readonly ariaLabel?: string;
}

/**
 * Isolated `ShadowRoot` mount container for foreign DOM libraries such as `struktolab`.
 * Prevents CSS leakage into CodeMirror 6 or the workbench shell while forwarding
 * `--oide-*` custom properties cleanly across the shadow boundary.
 */
export function ForeignDomHost({
  onMount,
  forwardedCssVars,
  shadowStyles,
  className,
  ariaLabel,
}: ForeignDomHostProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const shadowRef = useRef<ShadowRoot | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (host === null) {
      return;
    }

    const shadow = host.shadowRoot ?? host.attachShadow({ mode: "open" });
    shadowRef.current = shadow;

    if (
      shadowStyles !== undefined &&
      typeof CSSStyleSheet !== "undefined" &&
      "adoptedStyleSheets" in shadow
    ) {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(shadowStyles);
      shadow.adoptedStyleSheets = [sheet];
    }

    const mountNode = document.createElement("div");
    mountNode.setAttribute("data-oide-foreign-mount", "true");
    mountNode.style.width = "100%";
    mountNode.style.height = "100%";
    shadow.replaceChildren(mountNode);

    const cleanup = onMount(mountNode, shadow);
    return () => {
      if (typeof cleanup === "function") {
        cleanup();
      }
      shadow.replaceChildren();
    };
  }, [onMount, shadowStyles]);

  useEffect(() => {
    const host = hostRef.current;
    if (host === null || forwardedCssVars === undefined) {
      return;
    }
    for (const [name, value] of Object.entries(forwardedCssVars)) {
      if (name.startsWith("--")) {
        host.style.setProperty(name, value);
      }
    }
  }, [forwardedCssVars]);

  return (
    <div
      ref={hostRef}
      class={className ? `oide-foreign-host ${className}` : "oide-foreign-host"}
      role={ariaLabel ? "region" : undefined}
      aria-label={ariaLabel}
      style={{ width: "100%", height: "100%" }}
    />
  );
}
