import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ThemeId } from "@oide/contracts";
import { ForeignDomHost } from "@oide/ui";
import "struktolab/editor";
import "struktolab/renderer";
import {
  applyDocument,
  serializeDocument,
  type StruktolabEditorElement,
} from "struktolab/editor";
import type { StruktolabRendererElement } from "struktolab/renderer";
import {
  parseStruktogrammDocument,
  serializeStruktogrammDocument,
  type StruktogrammDocument,
} from "./struktogramm-doc.js";

export interface StruktogrammViewProps {
  /** Serialized Struktogramm document JSON (or empty string / `{}` for starter). */
  readonly value: string;
  /** Active workbench theme (`light` | `dark` | `hc-light` | `hc-dark`). */
  readonly theme: ThemeId;
  /** Called with normalized JSON whenever the student edits the diagram. */
  readonly onChange?: (nextJson: string) => void;
  /** Read-only mode (renders `<struktolab-renderer>` instead of the interactive editor, e.g. for `/beamer`). */
  readonly readOnly?: boolean;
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
    min-height: 0;
    overflow: auto;
    box-sizing: border-box;
    background: var(--oide-bg, #ffffff);
    color: var(--oide-fg, #0f172a);
  }
  [data-oide-foreign-mount="true"] {
    width: 100%;
    height: 100%;
    min-height: 0;
    overflow: auto;
    -webkit-overflow-scrolling: touch;
    padding: 8px;
    box-sizing: border-box;
    background: var(--oide-surface, #ffffff);
    color: var(--oide-fg, #0f172a);
  }
  struktolab-editor,
  struktolab-renderer {
    display: block;
    width: 100%;
    min-height: 0;
  }
`;

/** Returns true when viewport dimensions are tight enough to hide secondary code pane by default (#104). */
export function isCompactStruktogrammViewport(widthPx: number, heightPx: number): boolean {
  return (heightPx > 0 && heightPx <= 520) || (widthPx > 0 && widthPx <= 420);
}

/** Computes initial visibility of the Struktogramm code pane from document settings and viewport size (#104). */
export function resolveInitialHideCodePane(
  docHideCode: boolean | undefined,
  widthPx: number,
  heightPx: number,
): boolean {
  return docHideCode === true || isCompactStruktogrammViewport(widthPx, heightPx);
}

/**
 * Computes effective `hide-code` state: `pseudocodeLock` always forces hiding,
 * otherwise the interactive `hideCodePane` state is authoritative so toggling
 * "Pseudocode anzeigen" works reliably even after `serializeDocument()` writes
 * `settings.hideCode: true` back into `value` (#104).
 */
export function resolveEffectiveHideCode(
  pseudocodeLock: boolean,
  hideCodePane: boolean,
): boolean {
  return pseudocodeLock || hideCodePane;
}

function syncHideCodeAttribute(
  el: HTMLElement,
  readOnly: boolean,
  effectiveHideCode: boolean,
): void {
  if (effectiveHideCode) {
    el.setAttribute("hide-code", "");
  } else {
    el.removeAttribute("hide-code");
  }
  if (!readOnly && "codeHidden" in el) {
    (el as StruktolabEditorElement).codeHidden = effectiveHideCode;
  }
}

function applyDocToElement(
  el: HTMLElement,
  doc: StruktogrammDocument,
  readOnly: boolean,
  theme: ThemeId,
  pseudocodeLock: boolean,
  hideCodeOverride: boolean,
): void {
  const colorMode = theme === "hc-light" || theme === "hc-dark" ? "bw" : doc.settings.colorMode;
  const effectiveHideCode = resolveEffectiveHideCode(pseudocodeLock, hideCodeOverride);
  el.setAttribute("lang", doc.settings.lang);
  el.setAttribute("font-size", doc.settings.fontSize);
  el.setAttribute("color-mode", colorMode);

  if (pseudocodeLock) {
    el.setAttribute("code-mode", "pseudocode");
  } else {
    el.setAttribute("code-mode", doc.settings.codeMode);
  }
  syncHideCodeAttribute(el, readOnly, effectiveHideCode);

  if (readOnly) {
    const renderer = el as StruktolabRendererElement;
    renderer.tree = doc.model;
  } else {
    const editor = el as StruktolabEditorElement;
    applyDocument(editor, {
      version: doc.version,
      model: doc.model,
      settings: {
        ...doc.settings,
        colorMode,
        hideCode: effectiveHideCode,
        ...(pseudocodeLock ? { codeMode: "pseudocode" as const, hideCode: true } : {}),
      },
      ...(doc.code !== undefined && !pseudocodeLock ? { code: doc.code } : {}),
    });
  }
}

/**
 * Preact wrapper mounting `struktolab` inside `@oide/ui`'s `<ForeignDomHost>`
 * with ShadowRoot isolation, 4-theme CSS variable forwarding, and clean teardown.
 */
export function StruktogrammView({
  value,
  theme,
  onChange,
  readOnly = false,
  pseudocodeLock = false,
  className,
}: StruktogrammViewProps) {
  const elementRef = useRef<HTMLElement | null>(null);
  const lastEmittedJsonRef = useRef<string | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const parsed = useMemo(() => parseStruktogrammDocument(value), [value]);
  const doc = parsed.ok ? parsed.doc : parsed.fallback;
  const docRef = useRef<StruktogrammDocument>(doc);
  docRef.current = doc;

  const themeRef = useRef<ThemeId>(theme);
  themeRef.current = theme;

  const pseudocodeLockRef = useRef<boolean>(pseudocodeLock);
  pseudocodeLockRef.current = pseudocodeLock;

  const [hideCodePane, setHideCodePane] = useState<boolean>(() =>
    resolveInitialHideCodePane(
      doc.settings.hideCode,
      typeof window !== "undefined" ? window.innerWidth : 0,
      typeof window !== "undefined" ? window.innerHeight : 0,
    ),
  );
  const hideCodePaneRef = useRef<boolean>(hideCodePane);
  hideCodePaneRef.current = hideCodePane;

  const forwardedCssVars = THEME_CSS_VARS[theme];

  const handleMount = useCallback(
    (container: HTMLElement) => {
      const tag = readOnly ? "struktolab-renderer" : "struktolab-editor";
      const el = document.createElement(tag);
      if (!readOnly) {
        el.setAttribute("embedded", "");
      }
      container.replaceChildren(el);
      elementRef.current = el;

      applyDocToElement(
        el,
        docRef.current,
        readOnly,
        themeRef.current,
        pseudocodeLockRef.current,
        hideCodePaneRef.current,
      );

      const handleChange = () => {
        if (readOnly) {
          return;
        }
        const editor = el as StruktolabEditorElement;
        const serialized = serializeDocument(editor);
        const merged: StruktogrammDocument = {
          ...serialized,
          ...(docRef.current.showcaseOptOut === true ? { showcaseOptOut: true } : {}),
        };
        const nextJson = serializeStruktogrammDocument(merged);
        lastEmittedJsonRef.current = nextJson;
        onChangeRef.current?.(nextJson);
      };

      if (!readOnly) {
        el.addEventListener("change", handleChange);
      }

      return () => {
        if (!readOnly) {
          el.removeEventListener("change", handleChange);
        }
        elementRef.current = null;
      };
    },
    [readOnly],
  );

  // Sync external prop changes (value, theme, pseudocodeLock) into the mounted element.
  useEffect(() => {
    const el = elementRef.current;
    if (el === null) {
      return;
    }
    if (lastEmittedJsonRef.current !== null && lastEmittedJsonRef.current === value) {
      lastEmittedJsonRef.current = null;
      return;
    }
    applyDocToElement(el, doc, readOnly, theme, pseudocodeLock, hideCodePaneRef.current);
  }, [doc, pseudocodeLock, readOnly, theme, value]);

  // Toggle the code pane attribute directly without re-running `applyDocument` / `loadJSON`
  // so `<struktolab-editor>` preserves its Undo/Redo stack across toggles (#104).
  useEffect(() => {
    const el = elementRef.current;
    if (el === null) {
      return;
    }
    syncHideCodeAttribute(el, readOnly, resolveEffectiveHideCode(pseudocodeLock, hideCodePane));
  }, [hideCodePane, pseudocodeLock, readOnly]);

  return (
    <div
      class={`oide-workspace-pane${className !== undefined ? ` ${className}` : ""}`}
      style={{ minHeight: 0 }}
    >
      {!readOnly && !pseudocodeLock ? (
        <div
          role="toolbar"
          aria-label="Struktogramm-Ansicht"
          class="oide-toolbar oide-toolbar--bar"
          style={{ padding: "4px 8px", flexShrink: 0 }}
        >
          <button
            type="button"
            class="oide-btn oide-btn--compact"
            aria-pressed={!hideCodePane}
            onClick={() => setHideCodePane((prev) => !prev)}
          >
            {hideCodePane ? "Pseudocode anzeigen" : "Pseudocode ausblenden"}
          </button>
          <span style={{ fontSize: "11.5px", color: "var(--oide-fg-muted)", marginLeft: "auto" }}>
            Diagramm scrollbar
          </span>
        </div>
      ) : null}
      <div style={{ flex: "1 1 auto", minHeight: 0, overflow: "auto" }}>
        <ForeignDomHost
          onMount={handleMount}
          forwardedCssVars={forwardedCssVars}
          shadowStyles={SHADOW_HOST_STYLES}
          ariaLabel={readOnly ? "Struktogramm-Ansicht" : "Struktogramm-Editor"}
        />
      </div>
    </div>
  );
}
