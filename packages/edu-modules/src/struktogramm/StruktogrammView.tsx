import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "preact/hooks";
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
import { setModuleOptOut } from "../meta/index.js";
import { UnreadableStruktogramm } from "./UnreadableStruktogramm.js";
import { trackEditorChanges, type EditorChangeTracker } from "./editor-changes.js";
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

function resolveColorMode(doc: StruktogrammDocument, theme: ThemeId): "color" | "bw" {
  return theme === "hc-light" || theme === "hc-dark" ? "bw" : doc.settings.colorMode;
}

function applyDocToElement(
  el: HTMLElement,
  doc: StruktogrammDocument,
  readOnly: boolean,
  theme: ThemeId,
  pseudocodeLock: boolean,
  hideCodeOverride: boolean,
): void {
  const colorMode = resolveColorMode(doc, theme);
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

/** Returns whether two stored documents differ at most in their Beamer opt-out marker. */
function isSameDiagram(a: string, b: string): boolean {
  return (
    a === b ||
    setModuleOptOut("struktogramm", a, false) === setModuleOptOut("struktogramm", b, false)
  );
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
  const containerRef = useRef<HTMLElement | null>(null);
  const teardownRef = useRef<(() => void) | null>(null);
  const trackerRef = useRef<EditorChangeTracker | null>(null);
  /** The `value` the mounted element currently stands for. */
  const syncedValueRef = useRef(value);
  const valueRef = useRef(value);
  valueRef.current = value;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const parsed = useMemo(() => parseStruktogrammDocument(value), [value]);
  const parsedRef = useRef(parsed);
  parsedRef.current = parsed;
  /** The last readable document. */
  const docRef = useRef<StruktogrammDocument>(parsed.ok ? parsed.doc : parsed.fallback);
  if (parsed.ok) {
    docRef.current = parsed.doc;
  }

  const themeRef = useRef<ThemeId>(theme);
  themeRef.current = theme;

  const [hideCodePane, setHideCodePane] = useState<boolean>(() =>
    resolveInitialHideCodePane(
      docRef.current.settings.hideCode,
      typeof window !== "undefined" ? window.innerWidth : 0,
      typeof window !== "undefined" ? window.innerHeight : 0,
    ),
  );
  const hideCodePaneRef = useRef<boolean>(hideCodePane);
  hideCodePaneRef.current = hideCodePane;

  const forwardedCssVars = THEME_CSS_VARS[theme];

  /** A valid `value` that `struktolab` still could not load. */
  const [failedValue, setFailedValue] = useState<string | null>(null);

  /** Updates the mounted element without that counting as an edit. */
  const updateElement = useCallback((update: (el: HTMLElement) => void) => {
    const el = elementRef.current;
    if (el === null) {
      return;
    }
    if (trackerRef.current !== null) {
      trackerRef.current.applyFromHost(() => update(el));
    } else {
      update(el);
    }
  }, []);

  const mountElement = useCallback(
    (container: HTMLElement): (() => void) => {
      if (!parsedRef.current.ok) {
        // An edited diagram beyond the limits stays open only in its own editor.
        setFailedValue(valueRef.current);
        return () => undefined;
      }
      const el = document.createElement(readOnly ? "struktolab-renderer" : "struktolab-editor");
      if (!readOnly) {
        el.setAttribute("embedded", "");
      }
      container.replaceChildren(el);
      elementRef.current = el;
      syncedValueRef.current = valueRef.current;

      const trackEdits = () => {
        const editor = el as StruktolabEditorElement;
        trackerRef.current = trackEditorChanges(editor, () => {
          const current = parsedRef.current;
          const { showcaseOptOut } = current.ok ? current.doc : current.fallback;
          const nextJson = serializeStruktogrammDocument({
            ...serializeDocument(editor),
            ...(showcaseOptOut === true ? { showcaseOptOut } : {}),
          });
          syncedValueRef.current = nextJson;
          onChangeRef.current?.(nextJson);
        });
      };
      let loadFrame = 0;
      const teardown = () => {
        cancelAnimationFrame(loadFrame);
        trackerRef.current?.dispose();
        trackerRef.current = null;
        elementRef.current = null;
      };

      const load = () => {
        try {
          applyDocToElement(
            el,
            docRef.current,
            readOnly,
            themeRef.current,
            pseudocodeLock,
            hideCodePaneRef.current,
          );
        } catch (err: unknown) {
          // An editor left without the document would replace it with the next edit.
          console.error("Struktogramm could not be loaded", err);
          teardown();
          setFailedValue(valueRef.current);
          return;
        }
        if (!readOnly) {
          trackEdits();
        }
      };
      // Both elements initialize themselves in an animation frame requested when they were
      // attached. That step discards the editor's code loaded before it while the pane is hidden,
      // and draws a document again that could not be drawn, outside the try block above.
      // So the document is loaded right after it, still within the same frame.
      loadFrame = requestAnimationFrame(load);
      return teardown;
    },
    [pseudocodeLock, readOnly],
  );

  const handleMount = useCallback(
    (container: HTMLElement) => {
      containerRef.current = container;
      teardownRef.current = mountElement(container);
      return () => {
        teardownRef.current?.();
        teardownRef.current = null;
        containerRef.current = null;
      };
    },
    [mountElement],
  );

  // While editing, a diagram can outgrow the limits that apply to opening it.
  const outgrown =
    !parsed.ok && elementRef.current !== null && isSameDiagram(value, syncedValueRef.current);
  const unreadable = (!parsed.ok && !outgrown) || value === failedValue;

  // A `value` that did not come from this editor is another document (e.g. a different file).
  // Toggling the Beamer opt-out leaves the diagram as it is, so the editor stays.
  // Any other document gets a fresh element, because the old one keeps its tree when the new
  // document has none and may still have a parse timer running. This is a layout effect so that
  // no edit of the old document can reach the new `onChange` in between.
  useLayoutEffect(() => {
    if (unreadable) {
      // The host is gone from the page, but its cleanup only runs after the next paint.
      teardownRef.current?.();
      teardownRef.current = null;
      containerRef.current = null;
      return;
    }
    const container = containerRef.current;
    if (container === null || value === syncedValueRef.current) {
      return;
    }
    if (elementRef.current !== null && isSameDiagram(value, syncedValueRef.current)) {
      syncedValueRef.current = value;
      return;
    }
    teardownRef.current?.();
    teardownRef.current = mountElement(container);
  }, [mountElement, unreadable, value]);

  // View settings are changed in place, so the editor keeps its Undo/Redo stack (#104).
  useEffect(() => {
    updateElement((el) => el.setAttribute("color-mode", resolveColorMode(docRef.current, theme)));
  }, [theme, updateElement]);

  useEffect(() => {
    updateElement((el) =>
      syncHideCodeAttribute(el, readOnly, resolveEffectiveHideCode(pseudocodeLock, hideCodePane)),
    );
  }, [hideCodePane, pseudocodeLock, readOnly, updateElement]);

  if (unreadable) {
    return (
      <UnreadableStruktogramm
        value={value}
        {...(className !== undefined ? { className } : {})}
      />
    );
  }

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
      {outgrown ? (
        <div role="alert" class="oide-card oide-card--warning" style={{ flexShrink: 0 }}>
          Dieses Struktogramm ist zu groß. Es wird noch gespeichert, lässt sich nach dem Schließen
          aber nicht mehr bearbeiten. Bitte kürze es jetzt.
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
