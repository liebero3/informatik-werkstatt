import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ThemeId } from "@oide/contracts";
import { ForeignDomHost } from "@oide/ui";
import "struktolab/renderer";
import type { StruktolabRendererElement } from "struktolab/renderer";
import { UnreadableStruktogramm } from "./UnreadableStruktogramm.js";
import {
  parseStruktogrammDocument,
  type StruktogrammDocument,
} from "./struktogramm-doc.js";

export interface StruktogrammRendererProps {
  /** Serialized Struktogramm document JSON (or empty string / `{}` for starter). */
  readonly value: string;
  /** Active workbench theme (`light` | `dark` | `hc-light` | `hc-dark`). */
  readonly theme: ThemeId;
  /** Locks code mode to German pseudocode and hides code-language switching when true. */
  readonly pseudocodeLock?: boolean;
  readonly className?: string;
}

const THEME_CSS_VARS: Readonly<Record<ThemeId, Readonly<Record<string, string>>>> = {
  light: {
    "--oide-bg": "#f8fafc",
    "--oide-surface": "#ffffff",
    "--oide-fg": "#0f172a",
    "--oide-border": "#cbd5e1",
    "--oide-accent": "#2563eb",
  },
  dark: {
    "--oide-bg": "#0f172a",
    "--oide-surface": "#1e293b",
    "--oide-fg": "#f1f5f9",
    "--oide-border": "#475569",
    "--oide-accent": "#60a5fa",
  },
  "hc-light": {
    "--oide-bg": "#ffffff",
    "--oide-surface": "#ffffff",
    "--oide-fg": "#000000",
    "--oide-border": "#000000",
    "--oide-accent": "#0000ee",
  },
  "hc-dark": {
    "--oide-bg": "#000000",
    "--oide-surface": "#0b0b0b",
    "--oide-fg": "#ffffff",
    "--oide-border": "#ffffff",
    "--oide-accent": "#ffdd00",
  },
};

const SHADOW_HOST_STYLES = `
  :host {
    display: block;
    width: 100%;
    height: 100%;
    box-sizing: border-box;
    background: var(--oide-bg, #ffffff);
    color: var(--oide-fg, #0f172a);
  }
  [data-oide-foreign-mount="true"] {
    width: 100%;
    height: 100%;
    overflow: auto;
    padding: 12px;
    box-sizing: border-box;
    background: var(--oide-surface, #ffffff);
    color: var(--oide-fg, #0f172a);
  }
  struktolab-renderer {
    display: block;
    width: 100%;
    min-height: 320px;
  }
`;

function applyDocToRenderer(
  el: StruktolabRendererElement,
  doc: StruktogrammDocument,
  theme: ThemeId,
  pseudocodeLock: boolean,
): void {
  const colorMode = theme === "hc-light" || theme === "hc-dark" ? "bw" : doc.settings.colorMode;
  el.setAttribute("lang", doc.settings.lang);
  el.setAttribute("font-size", doc.settings.fontSize);
  el.setAttribute("color-mode", colorMode);

  if (pseudocodeLock) {
    el.setAttribute("code-mode", "pseudocode");
    el.setAttribute("hide-code", "");
  } else {
    el.setAttribute("code-mode", doc.settings.codeMode);
    if (doc.settings.hideCode === true) {
      el.setAttribute("hide-code", "");
    } else {
      el.removeAttribute("hide-code");
    }
  }

  el.tree = doc.model;
}

/**
 * Lightweight read-only Struktogramm renderer importing ONLY `struktolab/renderer`
 * (zero `struktolab/editor` overhead) for `/beamer` and read-only previews.
 */
export function StruktogrammRenderer({
  value,
  theme,
  pseudocodeLock = false,
  className,
}: StruktogrammRendererProps) {
  const elementRef = useRef<StruktolabRendererElement | null>(null);

  const parsed = useMemo(() => parseStruktogrammDocument(value), [value]);
  const doc = parsed.ok ? parsed.doc : parsed.fallback;
  /** A valid `value` that `struktolab` still could not draw. */
  const [failedValue, setFailedValue] = useState<string | null>(null);

  const forwardedCssVars = THEME_CSS_VARS[theme];

  const handleMount = useCallback((container: HTMLElement) => {
    const el = document.createElement("struktolab-renderer") as StruktolabRendererElement;
    container.replaceChildren(el);
    elementRef.current = el;

    return () => {
      elementRef.current = null;
    };
  }, []);

  // Also draws the first document: the host has mounted the element by then.
  useEffect(() => {
    const el = elementRef.current;
    if (el === null) {
      return;
    }
    try {
      applyDocToRenderer(el, doc, theme, pseudocodeLock);
    } catch (err: unknown) {
      console.error("Struktogramm could not be loaded", err);
      // The element still draws its tree once more when it initializes itself.
      el.tree = null;
      setFailedValue(value);
    }
  }, [doc, pseudocodeLock, theme, value]);

  if (!parsed.ok || value === failedValue) {
    return (
      <UnreadableStruktogramm
        value={value}
        {...(className !== undefined ? { className } : {})}
      />
    );
  }

  return (
    <ForeignDomHost
      onMount={handleMount}
      forwardedCssVars={forwardedCssVars}
      shadowStyles={SHADOW_HOST_STYLES}
      ariaLabel="Struktogramm-Ansicht"
      {...(className !== undefined ? { className } : {})}
    />
  );
}
